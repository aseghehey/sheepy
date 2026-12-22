//! The observer (docs/design/sessions.md, "Who acts"): what runs, from
//! herdr-core and the helpers, into the record's `runs` and `machines`.
//! It only reads herdr-core: its machines (`machine ls`), each machine's
//! terminals asked of that machine alone (`list_alone`), the record of each
//! terminal an agent may run in (`get`), each machine's holders (`server
//! status`) and helpers' states (`agentd::states`). Nothing is started,
//! stopped, sent, labelled or removed.
//!
//! `gather` reads (at most `BUDGET` calls at once to a machine; herdr-core
//! runs 16 there); `apply` writes what was read, with no reading of its own,
//! so it's tested on its own. A run's end is decided from evidence
//! ("How a run's end is known"): the helper's last state; Sheepy's close; its
//! holder gone (lost) or still running (quit), once the machine has settled.
//! Without evidence it stays unended, undecided.

use super::record::{By, EndKind, Intent, NewRun, NewSession, Record, Result, Run, StartedBy};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Semaphore;

/// Calls at once to one machine: a quarter of herdr-core's 16 execs.
pub const BUDGET: usize = 4;

/// How long a machine's facts take to settle after it came back or a holder
/// appeared, before a run's end is told from its holder.
pub const SETTLE_MS: i64 = 30_000;

/// Programs that are a shell at its prompt: what runs there isn't an agent
/// (herdr-core names the agent it finds in front: `claude-code`, `codex`;
/// a helper's terminal runs `python3`).
const SHELLS: [&str; 9] = [
    "zsh", "bash", "sh", "dash", "fish", "ksh", "tcsh", "nu", "login",
];

/// One terminal an agent runs in, as observed.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Seen {
    pub terminal_id: String,
    pub agent: Option<String>,
    pub agent_session_id: Option<String>,
    pub helper_key: Option<String>,
    pub helper_version: Option<i64>,
    pub sheepys: bool,
    pub status: Option<String>,
    pub cwd: String,
    pub title: Option<String>,
    pub grp: Option<String>,
}

/// One machine (`""`: this computer), as observed in one pass.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct MachineFacts {
    pub name: String,
    pub state: String,
    /// Its holders running now; None when they couldn't be read.
    pub holders: Option<Vec<String>>,
    /// The holder new terminals start under (None right after an update,
    /// until the next terminal starts one).
    pub current_holder: Option<String>,
    /// Its terminals were listed: `terminals` is all of them.
    pub listed: bool,
    pub terminals: Vec<Seen>,
    /// Helpers' last states by key (`exited`, why).
    pub helpers: HashMap<String, Value>,
    /// Agents running where no conversation could be told (a plain
    /// `claude` started in a shell): addresses.
    pub untold: Vec<String>,
    pub errors: Vec<String>,
}

fn budget(machine: &str) -> Arc<Semaphore> {
    static BUDGETS: OnceLock<Mutex<HashMap<String, Arc<Semaphore>>>> = OnceLock::new();
    BUDGETS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .entry(machine.to_string())
        .or_insert_with(|| Arc::new(Semaphore::new(BUDGET)))
        .clone()
}

/// herdr-core is running its 16 execs on that machine: busy, not failed.
fn busy(words: &str) -> bool {
    words.contains("running already")
}

/// `f`, within `machine`'s budget; tried again (three times, waiting a
/// little longer each time) while herdr-core says it's busy there.
async fn within<T, F, Fut>(machine: &str, f: F) -> std::result::Result<T, String>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = std::result::Result<T, String>>,
{
    let permits = budget(machine);
    let mut tries = 0;
    loop {
        let permit = permits.acquire().await.map_err(|e| e.to_string())?;
        let out = f().await;
        drop(permit);
        match out {
            Err(e) if busy(&e) && tries < 3 => {
                tries += 1;
                tokio::time::sleep(std::time::Duration::from_millis(250 * tries)).await;
            }
            out => return out,
        }
    }
}

/// herdr-core's answer `out`, or its error when it failed for being busy
/// (so it's tried again).
fn unless_busy(out: crate::hc::Out) -> std::result::Result<crate::hc::Out, String> {
    if !out.ok() && busy(&crate::core_error(&out)) {
        Err(crate::core_error(&out))
    } else {
        Ok(out)
    }
}

/// Every machine's facts: this computer's, then each machine herdr-core
/// has (`machine ls`) but those shared over the network, asked at once.
pub async fn gather_all() -> Vec<MachineFacts> {
    let mut names: Vec<(String, String)> = vec![];
    let mut errors = vec![];
    match crate::hc::run(&["machine", "ls", "--json"]).await {
        Ok(out) if out.ok() => {
            let v: Value = serde_json::from_str(out.stdout.trim()).unwrap_or(Value::Null);
            for m in v["machines"].as_array().into_iter().flatten() {
                if let Some(name) = m["name"].as_str() {
                    names.push((
                        name.to_string(),
                        m["state"].as_str().unwrap_or("unknown").to_string(),
                    ));
                }
            }
        }
        Ok(out) => errors.push(crate::core_error(&out)),
        Err(e) => errors.push(e),
    }
    let mut set = tokio::task::JoinSet::new();
    set.spawn(async { gather("", "connected").await });
    for (name, state) in names {
        set.spawn(async move { gather(&name, &state).await });
    }
    let mut out = vec![];
    while let Some(f) = set.join_next().await {
        if let Ok(f) = f {
            out.push(f);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    if let Some(here) = out.iter_mut().find(|m| m.name.is_empty()) {
        here.errors.extend(errors);
    }
    out
}

/// One machine's facts (`""`: this computer), its state as `machine ls`
/// says. A machine that isn't connected isn't asked anything.
pub async fn gather(name: &str, state: &str) -> MachineFacts {
    let mut f = MachineFacts {
        name: name.into(),
        state: state.into(),
        ..Default::default()
    };
    if state != "connected" {
        return f;
    }
    let machine = (!name.is_empty()).then_some(name);
    let (status, list, helpers) = tokio::join!(
        within(name, || holders_of(machine)),
        within(name, || async {
            match crate::list_alone(machine).await {
                Err(crate::NotKnown::Unanswered(e)) if busy(&e) => Err(e),
                other => Ok(other),
            }
        }),
        within(name, || async {
            crate::agentd::states(machine).await.or_else(|_| Ok(vec![]))
        }),
    );
    match status {
        Ok((holders, current)) => {
            f.holders = Some(holders);
            f.current_holder = current;
        }
        Err(e) => f.errors.push(format!("its holders: {e}")),
    }
    // This computer's own state is herdr-core answering at all.
    if machine.is_none() && f.holders.is_none() {
        f.state = "unreachable".into();
    }
    for h in helpers.unwrap_or_default() {
        if let Some(k) = h["key"].as_str() {
            f.helpers.insert(k.to_string(), h.clone());
        }
    }
    let list = match list {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => {
            f.errors
                .push(format!("its terminals: {}", not_known_words(&e)));
            return f;
        }
        Err(e) => {
            f.errors.push(format!("its terminals: {e}"));
            return f;
        }
    };
    let v: Value = match serde_json::from_str(list.stdout.trim()) {
        Ok(v) => v,
        Err(_) => {
            f.errors
                .push("its terminals: an answer that isn't a list".into());
            return f;
        }
    };
    let addresses: Vec<String> = v["terminals"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["state"] == "live")
        .filter(|t| {
            t["address"]
                .as_str()
                .is_some_and(|a| crate::hc::machine_of(a).unwrap_or("") == name)
        })
        .filter(|t| !t["agent"].as_str().is_some_and(|a| SHELLS.contains(&a)))
        .filter_map(|t| t["address"].as_str().map(String::from))
        .collect();
    let mut records = tokio::task::JoinSet::new();
    for address in addresses.clone() {
        let name = name.to_string();
        records.spawn(async move {
            let a = address.clone();
            (
                address,
                within(&name, move || {
                    let a = a.clone();
                    async move {
                        crate::hc::run(&["get", &a, "--json"])
                            .await
                            .and_then(unless_busy)
                    }
                })
                .await,
            )
        });
    }
    let mut complete = true;
    let mut seen = vec![];
    while let Some(r) = records.join_next().await {
        let Ok((address, got)) = r else {
            complete = false;
            continue;
        };
        let got = match got {
            Ok(out) if out.ok() => out,
            // Ended since the list: no longer there.
            Ok(out) if crate::is_not_found(&out) => continue,
            Ok(out) => {
                f.errors
                    .push(format!("{address}: {}", crate::core_error(&out)));
                complete = false;
                continue;
            }
            Err(e) => {
                f.errors.push(format!("{address}: {e}"));
                complete = false;
                continue;
            }
        };
        let Ok(t) = serde_json::from_str::<Value>(got.stdout.trim()) else {
            complete = false;
            continue;
        };
        if t["state"] != "live" {
            continue;
        }
        match read_terminal(&t, &f.helpers) {
            Some(s) => seen.push(s),
            None if agent_in_front(&t) => f.untold.push(address),
            None => {}
        }
    }
    seen.sort_by(|a, b| a.terminal_id.cmp(&b.terminal_id));
    f.terminals = seen;
    // A terminal whose record didn't come: the list isn't whole, so no run
    // is called ended from it.
    f.listed = complete;
    f
}

fn not_known_words(e: &crate::NotKnown) -> String {
    match e {
        crate::NotKnown::Unanswered(w)
        | crate::NotKnown::Unreadable(w)
        | crate::NotKnown::Unlisted(w)
        | crate::NotKnown::NoXargs(w)
        | crate::NotKnown::FilesUnread(w) => w.clone(),
    }
}

/// A machine's own herdr-core's status, run there: found by the name
/// `herdr-core`, as `OWN_LIST` (lib.rs) finds it, not `hc`, which its
/// installer adds only where no other `hc` is on the PATH.
const OWN_STATUS: &str =
    r#"exec "$(command -v herdr-core || echo "$HOME/.local/bin/herdr-core")" server status --json"#;

/// A machine's holders: every one running now, and the current one.
async fn holders_of(
    machine: Option<&str>,
) -> std::result::Result<(Vec<String>, Option<String>), String> {
    let out = match machine {
        None => crate::hc::run(&["server", "status", "--json"]).await?,
        Some(m) => crate::hc::sh(Some(m), OWN_STATUS, &[], 20).await?,
    };
    if !out.ok() {
        let e = crate::core_error(&out);
        return Err(if e.is_empty() {
            format!("exit {}", out.code)
        } else {
            e
        });
    }
    parse_holders(&out.stdout).ok_or_else(|| "its status couldn't be read".into())
}

/// `server status --json`'s holders: each one's instance, and the current
/// one's (`holder`, null right after an update).
pub fn parse_holders(status: &str) -> Option<(Vec<String>, Option<String>)> {
    let v: Value = serde_json::from_str(status.trim()).ok()?;
    if !v.is_object() {
        return None;
    }
    let current = v["holder"]["instance"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut all: Vec<String> = v["holders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|h| h["instance"].as_str().map(String::from))
        .collect();
    if let Some(c) = &current
        && !all.contains(c)
    {
        all.push(c.clone());
    }
    Some((all, current))
}

/// Whether what's in front of terminal record `t` is an agent (herdr-core's
/// name for it, or its program).
fn agent_in_front(t: &Value) -> bool {
    let name = t["foreground"]["name"].as_str().unwrap_or("");
    let prog = t["argv"][0].as_str().unwrap_or("");
    [name, prog].iter().any(|p| agent_of_program(p).is_some())
}

fn agent_of_program(p: &str) -> Option<&'static str> {
    let base = p.rsplit('/').next().unwrap_or(p);
    if base == "claude" || base.starts_with("claude-") || base == "claude-code" {
        Some("claude")
    } else if base == "codex" || base.starts_with("codex-") {
        Some("codex")
    } else {
        None
    }
}

/// The conversation `words` (a command line) resume: `claude --resume <id>`
/// (`-r`, `--resume=<id>`), `codex resume <id>`. Not a fork of it.
pub fn resumed(words: &[&str]) -> Option<String> {
    if words.iter().any(|w| w.starts_with("--fork")) {
        return None;
    }
    let looks = |s: &str| s.len() >= 8 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    for (i, w) in words.iter().enumerate() {
        if let Some(id) = w.strip_prefix("--resume=")
            && looks(id)
        {
            return Some(id.to_string());
        }
        if matches!(*w, "--resume" | "-r" | "resume")
            && let Some(next) = words.get(i + 1)
            && looks(next)
        {
            return Some(next.to_string());
        }
    }
    None
}

fn words(v: &Value) -> Vec<&str> {
    v.as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// One live terminal's record (`hc get`): the conversation it runs, if it
/// can be told, from a helper's state (its key on the terminal), Sheepy's
/// label, or a command line that resumes one.
pub fn read_terminal(t: &Value, helpers: &HashMap<String, Value>) -> Option<Seen> {
    let address = t["address"].as_str()?;
    let terminal_id = address.rsplit('/').next().unwrap_or(address).to_string();
    let labels = &t["labels"];
    let label = |k: &str| {
        labels[k]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    let sheepys = labels
        .as_object()
        .is_some_and(|m| m.keys().any(|k| k.starts_with("sheepy.")));
    let cwd = t["foreground"]["cwd"]
        .as_str()
        .or(t["cwd"].as_str())
        .unwrap_or("")
        .to_string();
    let mut seen = Seen {
        terminal_id,
        sheepys,
        cwd,
        title: label("sheepy.title"),
        grp: label("sheepy.group"),
        ..Default::default()
    };
    if let Some(key) = label("sheepy.helper") {
        let state = helpers.get(&key);
        seen.agent = label("sheepy.agent")
            .or_else(|| state.and_then(|s| s["agent"].as_str().map(String::from)));
        seen.agent_session_id = state
            .and_then(|s| s["session"].as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        seen.helper_version = state.map(|s| s["version"].as_i64().unwrap_or(1));
        seen.status = state.and_then(|s| s["state"].as_str()).map(String::from);
        seen.helper_key = Some(key);
        if seen.title.is_none() {
            seen.title = state.and_then(|s| s["title"].as_str()).map(String::from);
        }
        return seen.agent_session_id.is_some().then_some(seen);
    }
    let argv = words(&t["argv"]);
    let front = words(&t["foreground"]["argv"]);
    let id = label("sheepy.session")
        .or_else(|| resumed(&argv))
        .or_else(|| resumed(&front))?;
    let agent = [front.first(), argv.first()]
        .into_iter()
        .flatten()
        .find_map(|p| agent_of_program(p))
        .or_else(|| agent_of_program(t["foreground"]["name"].as_str().unwrap_or("")))
        .unwrap_or("claude");
    seen.agent = Some(agent.into());
    seen.agent_session_id = Some(id);
    let st = &t["status"];
    seen.status = st["state"].as_str().map(|s| match st["kind"].as_str() {
        Some(k) if !k.is_empty() => format!("{s}:{k}"),
        _ => s.to_string(),
    });
    Some(seen)
}

/// What `apply` did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Applied {
    pub adopted: usize,
    pub started: usize,
    pub ended: usize,
    pub undecided: usize,
}

/// Writes one pass's `facts` into `record`, now.
pub fn apply(record: &mut Record, facts: &[MachineFacts], now: i64) -> Result<Applied> {
    let mut done = Applied::default();
    for m in facts {
        record.machine_seen(
            &m.name,
            &m.state,
            m.holders.as_deref(),
            m.listed && m.state == "connected",
            now,
        )?;
        if !m.listed || m.state != "connected" {
            continue;
        }
        let settled = record
            .machines()?
            .into_iter()
            .find(|x| x.name == m.name)
            .and_then(|x| x.settled)
            .is_some_and(|s| now - s >= SETTLE_MS);
        let runs = record.runs()?;
        let mut matched: HashSet<i64> = HashSet::new();
        let mut live_sessions: HashSet<String> = HashSet::new();
        for t in &m.terminals {
            let (Some(agent), Some(asid)) = (&t.agent, &t.agent_session_id) else {
                continue;
            };
            let session = match record.find(agent, &m.name, asid)? {
                Some(s) => s,
                None => {
                    let id = record.create(
                        &NewSession {
                            agent: agent.clone(),
                            machine: m.name.clone(),
                            cwd: t.cwd.clone(),
                            agent_session_id: Some(asid.clone()),
                            title: t.title.clone(),
                            grp: t.grp.clone(),
                            ..Default::default()
                        },
                        By::Observer,
                        now,
                    )?;
                    record.note(
                        Some(&id),
                        &m.name,
                        "adopted",
                        &json!({"terminal": t.terminal_id, "sheepys": t.sheepys}),
                        By::Observer,
                        now,
                    )?;
                    done.adopted += 1;
                    record.session(&id)?.expect("just made")
                }
            };
            live_sessions.insert(session.id.clone());
            let here = runs.iter().find(|r| {
                r.ended.is_none()
                    && r.machine == m.name
                    && r.terminal_id.as_deref() == Some(&t.terminal_id)
            });
            match here {
                Some(r) if r.session_id == session.id => {
                    record.run_seen(r.id, t.status.as_deref(), t.helper_version, now)?;
                    matched.insert(r.id);
                }
                other => {
                    // Its terminal runs another conversation now: the one
                    // that was there ended in it.
                    if let Some(r) = other {
                        record.run_ended(
                            r.id,
                            EndKind::Quit,
                            "its terminal runs another conversation now",
                            By::Observer,
                            now,
                        )?;
                        matched.insert(r.id);
                        done.ended += 1;
                    }
                    let id = record.run_started(
                        &NewRun {
                            session_id: session.id.clone(),
                            machine: m.name.clone(),
                            terminal_id: Some(t.terminal_id.clone()),
                            holder_id: m.current_holder.clone(),
                            helper_key: t.helper_key.clone(),
                            helper_version: t.helper_version,
                            started_by: if t.sheepys {
                                StartedBy::Sheepy
                            } else {
                                StartedBy::Outside
                            },
                            started: now,
                            status: t.status.clone(),
                            ended: None,
                        },
                        By::Observer,
                        now,
                    )?;
                    matched.insert(id);
                    done.started += 1;
                }
            }
        }
        // Runs this machine had that weren't seen: how each ended.
        let sessions: HashMap<String, Intent> = record
            .sessions()?
            .into_iter()
            .map(|s| (s.id, s.intent))
            .collect();
        for r in record
            .runs()?
            .iter()
            .filter(|r| r.ended.is_none() && r.machine == m.name && !matched.contains(&r.id))
        {
            match end_of(
                r,
                m,
                sessions.get(&r.session_id).copied(),
                live_sessions.contains(&r.session_id),
                settled,
            ) {
                Some((kind, why)) => {
                    record.run_ended(r.id, kind, &why, By::Observer, now)?;
                    done.ended += 1;
                }
                None => done.undecided += 1,
            }
        }
    }
    Ok(done)
}

/// How run `r`, no longer seen on machine `m`, ended, from evidence; None
/// when there's none yet (it's decided in a later pass).
pub fn end_of(
    r: &Run,
    m: &MachineFacts,
    intent: Option<Intent>,
    seen_elsewhere: bool,
    settled: bool,
) -> Option<(EndKind, String)> {
    if seen_elsewhere {
        return Some((EndKind::Replaced, "it runs in another terminal now".into()));
    }
    if let Some(state) = r.helper_key.as_ref().and_then(|k| m.helpers.get(k))
        && state["state"] == "exited"
    {
        let why = state["why"].as_str().unwrap_or("its agent ended");
        return Some((EndKind::Quit, format!("its helper says: {why}")));
    }
    if intent == Some(Intent::Closed) {
        return Some((EndKind::Closed, "closed in Sheepy".into()));
    }
    if !settled {
        return None;
    }
    let holder = r.holder_id.as_ref()?;
    let holders = m.holders.as_ref()?;
    if holders.contains(holder) {
        Some((
            EndKind::Quit,
            "its terminal ended while its holder kept running".into(),
        ))
    } else {
        Some((
            EndKind::Lost,
            "its holder is gone: herdr-core or its machine started again".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::record::Machine;

    fn seen(t: &str, asid: &str) -> Seen {
        Seen {
            terminal_id: t.into(),
            agent: Some("claude".into()),
            agent_session_id: Some(asid.into()),
            sheepys: true,
            status: Some("idle".into()),
            cwd: "/srv/shop".into(),
            ..Default::default()
        }
    }

    fn machine(
        name: &str,
        holders: &[&str],
        current: Option<&str>,
        terminals: Vec<Seen>,
    ) -> MachineFacts {
        MachineFacts {
            name: name.into(),
            state: "connected".into(),
            holders: Some(holders.iter().map(|h| h.to_string()).collect()),
            current_holder: current.map(String::from),
            listed: true,
            terminals,
            ..Default::default()
        }
    }

    fn live(r: &Record) -> Vec<(String, Option<String>)> {
        let sessions: HashMap<String, String> = r
            .sessions()
            .unwrap()
            .into_iter()
            .map(|s| (s.id, s.agent_session_id.unwrap_or_default()))
            .collect();
        let mut out: Vec<(String, Option<String>)> = r
            .runs()
            .unwrap()
            .into_iter()
            .filter(|x| x.ended.is_none())
            .map(|x| (sessions[&x.session_id].clone(), x.terminal_id))
            .collect();
        out.sort();
        out
    }

    fn ends(r: &Record) -> Vec<(String, EndKind)> {
        let sessions: HashMap<String, String> = r
            .sessions()
            .unwrap()
            .into_iter()
            .map(|s| (s.id, s.agent_session_id.unwrap_or_default()))
            .collect();
        let mut out: Vec<(String, EndKind)> = r
            .runs()
            .unwrap()
            .into_iter()
            .filter_map(|x| x.end_kind.map(|k| (sessions[&x.session_id].clone(), k)))
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    #[test]
    fn terminals_are_adopted_and_seen_again() {
        let mut r = Record::in_memory("t").unwrap();
        let m = machine(
            "devdesk",
            &["h1"],
            Some("h1"),
            vec![seen("t1", "a1"), seen("t2", "b2")],
        );
        assert_eq!(
            apply(&mut r, std::slice::from_ref(&m), 1_000).unwrap(),
            Applied {
                adopted: 2,
                started: 2,
                ended: 0,
                undecided: 0
            }
        );
        assert_eq!(apply(&mut r, &[m], 2_000).unwrap(), Applied::default());
        assert_eq!(
            live(&r),
            [
                ("a1".into(), Some("t1".into())),
                ("b2".into(), Some("t2".into()))
            ]
        );
        let run = &r.runs().unwrap()[0];
        assert_eq!(
            (run.seen, run.holder_id.as_deref(), run.started_by),
            (2_000, Some("h1"), StartedBy::Sheepy)
        );
        assert_eq!(r.events(None, Some("adopted"), 10).unwrap().len(), 2);
    }

    /// The incident: herdr-core updated keeps the holder from before; the
    /// first new terminal starts a new one. Sessions that ended meanwhile
    /// ended while their holder kept running: quit, not lost.
    #[test]
    fn after_an_update_a_new_holder_doesnt_make_what_quit_lost() {
        let mut r = Record::in_memory("t").unwrap();
        let before = machine(
            "",
            &["old"],
            Some("old"),
            vec![seen("t1", "a1"), seen("t2", "b2"), seen("t3", "c3")],
        );
        apply(&mut r, &[before], 0).unwrap();
        // Updated: the old holder keeps t1..t3, none is current.
        apply(
            &mut r,
            &[machine(
                "",
                &["old"],
                None,
                vec![seen("t1", "a1"), seen("t2", "b2"), seen("t3", "c3")],
            )],
            40_000,
        )
        .unwrap();
        // t2 and t3 stopped (a helper move); a new terminal starts a new holder.
        let after = machine(
            "",
            &["old", "new"],
            Some("new"),
            vec![seen("t1", "a1"), seen("t4", "d4")],
        );
        let done = apply(&mut r, std::slice::from_ref(&after), 80_000).unwrap();
        assert_eq!(
            done.undecided, 2,
            "a holder appeared: not settled yet, so nothing is told from holders"
        );
        let done = apply(&mut r, &[after], 120_000).unwrap();
        assert_eq!(done.ended, 2);
        assert_eq!(
            ends(&r),
            [("b2".into(), EndKind::Quit), ("c3".into(), EndKind::Quit)]
        );
        // The old holder goes (its last terminal ended with it gone): lost.
        apply(
            &mut r,
            &[machine("", &["new"], Some("new"), vec![seen("t4", "d4")])],
            200_000,
        )
        .unwrap();
        assert!(
            ends(&r).contains(&("a1".into(), EndKind::Lost)),
            "{:?}",
            ends(&r)
        );
    }

    #[test]
    fn a_machine_out_of_reach_or_half_listed_ends_nothing() {
        let mut r = Record::in_memory("t").unwrap();
        apply(
            &mut r,
            &[machine(
                "devdesk",
                &["h1"],
                Some("h1"),
                vec![seen("t1", "a1")],
            )],
            0,
        )
        .unwrap();
        let mut away = machine("devdesk", &[], None, vec![]);
        away.state = "unreachable".into();
        away.listed = false;
        away.holders = None;
        apply(&mut r, &[away], 100_000).unwrap();
        let mut half = machine("devdesk", &["h1"], Some("h1"), vec![]);
        half.listed = false;
        apply(&mut r, &[half], 200_000).unwrap();
        assert_eq!(live(&r), [("a1".into(), Some("t1".into()))]);
        let m: Machine = r.machines().unwrap().remove(0);
        assert_eq!(
            (m.state.as_str(), m.seen),
            ("connected", 0),
            "its facts are as old as the last whole list"
        );
    }

    #[test]
    fn a_helpers_last_state_says_it_quit_at_once() {
        let mut r = Record::in_memory("t").unwrap();
        let mut t = seen("t1", "a1");
        t.helper_key = Some("k1".into());
        apply(&mut r, &[machine("", &["h1"], Some("h1"), vec![t])], 0).unwrap();
        let mut m = machine("", &["h1"], Some("h1"), vec![]);
        m.helpers.insert(
            "k1".into(),
            json!({"state": "exited", "why": "the agent ended"}),
        );
        // Not settled (it came back at 0, 10 s ago): the helper's word is enough.
        apply(&mut r, &[m], 10_000).unwrap();
        assert_eq!(ends(&r), [("a1".into(), EndKind::Quit)]);
        let ev = r.events(None, Some("run_ended"), 1).unwrap();
        assert_eq!(ev[0].detail["why"], "its helper says: the agent ended");
    }

    #[test]
    fn a_closed_sessions_run_that_ends_is_closed() {
        let mut r = Record::in_memory("t").unwrap();
        apply(
            &mut r,
            &[machine("", &["h1"], Some("h1"), vec![seen("t1", "a1")])],
            0,
        )
        .unwrap();
        let s = r.find("claude", "", "a1").unwrap().unwrap();
        r.set_intent(
            &s.id,
            s.rev,
            Intent::Closed,
            "closed in Sheepy",
            By::Person,
            1,
        )
        .unwrap();
        apply(&mut r, &[machine("", &["h1"], Some("h1"), vec![])], 5_000).unwrap();
        assert_eq!(ends(&r), [("a1".into(), EndKind::Closed)]);
    }

    #[test]
    fn a_reused_terminal_ends_the_conversation_that_was_in_it() {
        let mut r = Record::in_memory("t").unwrap();
        apply(
            &mut r,
            &[machine("", &["h1"], Some("h1"), vec![seen("t1", "a1")])],
            0,
        )
        .unwrap();
        apply(
            &mut r,
            &[machine("", &["h1"], Some("h1"), vec![seen("t1", "b2")])],
            60_000,
        )
        .unwrap();
        assert_eq!(live(&r), [("b2".into(), Some("t1".into()))]);
        assert_eq!(ends(&r), [("a1".into(), EndKind::Quit)]);
    }

    #[test]
    fn a_run_seen_in_another_terminal_is_replaced_not_lost() {
        let mut r = Record::in_memory("t").unwrap();
        apply(
            &mut r,
            &[machine("", &["h1"], Some("h1"), vec![seen("t1", "a1")])],
            0,
        )
        .unwrap();
        // Moved to a new helper: t1 gone, t9 runs it.
        apply(
            &mut r,
            &[machine("", &["h2"], Some("h2"), vec![seen("t9", "a1")])],
            1_000,
        )
        .unwrap();
        assert_eq!(live(&r), [("a1".into(), Some("t9".into()))]);
        assert_eq!(ends(&r), [("a1".into(), EndKind::Replaced)]);
    }

    #[test]
    fn a_blocked_status_is_recorded_with_its_kind() {
        let t = json!({
            "address": "devdesk/t73", "state": "live", "cwd": "/srv/shop",
            "labels": {"sheepy.group": "WIP"},
            "argv": ["/home/me/bin/claude", "--settings", "{}", "--resume", "397141d8-d6b6-4d32-9675-e2b43b47980e"],
            "foreground": {"argv": ["/home/me/bin/claude"], "cwd": "/srv/shop/wt", "name": "claude"},
            "status": {"app": "claude-code", "kind": "auth", "state": "blocked"}
        });
        let s = read_terminal(&t, &HashMap::new()).unwrap();
        assert_eq!(s.terminal_id, "t73");
        assert_eq!(
            s.agent_session_id.as_deref(),
            Some("397141d8-d6b6-4d32-9675-e2b43b47980e")
        );
        assert_eq!(
            (s.status.as_deref(), s.sheepys, s.cwd.as_str()),
            (Some("blocked:auth"), true, "/srv/shop/wt")
        );
        let mut r = Record::in_memory("t").unwrap();
        apply(
            &mut r,
            &[machine("devdesk", &["h1"], Some("h1"), vec![s])],
            0,
        )
        .unwrap();
        assert_eq!(r.runs().unwrap()[0].status.as_deref(), Some("blocked:auth"));
    }

    #[test]
    fn a_helpers_terminal_is_told_from_its_state() {
        let t = json!({"address": "t5", "state": "live", "labels": {"sheepy.helper": "abc123", "sheepy.agent": "claude", "sheepy.title": "Fix"},
                       "argv": ["python3", "-I", "-c", "…"], "cwd": "/srv/shop", "foreground": {}});
        let mut helpers = HashMap::new();
        assert_eq!(
            read_terminal(&t, &helpers),
            None,
            "no state yet: a fork before its first message"
        );
        helpers.insert(
            "abc123".into(),
            json!({"session": "a1", "state": "working", "version": 7}),
        );
        let s = read_terminal(&t, &helpers).unwrap();
        assert_eq!(
            (
                s.agent_session_id.as_deref(),
                s.helper_version,
                s.status.as_deref(),
                s.title.as_deref()
            ),
            (Some("a1"), Some(7), Some("working"), Some("Fix"))
        );
        // A helper from before versions: 1.
        helpers.insert("abc123".into(), json!({"session": "a1", "state": "idle"}));
        assert_eq!(read_terminal(&t, &helpers).unwrap().helper_version, Some(1));
    }

    #[test]
    fn a_command_line_tells_the_conversation_it_resumes() {
        assert_eq!(
            resumed(&["claude", "--resume", "abcdef12-0000"]).as_deref(),
            Some("abcdef12-0000")
        );
        assert_eq!(
            resumed(&["claude", "--resume=abcdef12"]).as_deref(),
            Some("abcdef12")
        );
        assert_eq!(
            resumed(&["codex", "resume", "0199aaaa-bbbb"]).as_deref(),
            Some("0199aaaa-bbbb")
        );
        assert_eq!(
            resumed(&["claude", "-r", "abcdef12", "--fork-session"]),
            None,
            "a fork is a conversation of its own"
        );
        assert_eq!(resumed(&["claude", "--resume"]), None);
        assert_eq!(
            resumed(&["claude", "--agent", "x"]),
            None,
            "a new conversation: not told by its command line"
        );
        // A plain agent with nothing to tell it by.
        let t = json!({"address": "devdesk/t9", "state": "live", "labels": {}, "argv": ["claude"], "foreground": {"name": "claude"}});
        assert_eq!(read_terminal(&t, &HashMap::new()), None);
        assert!(agent_in_front(&t));
    }

    #[test]
    fn holders_are_read_from_the_status() {
        let status = r#"{"holder":{"current":true,"instance":"22e6"},"holders":[{"current":false,"instance":"9c3c"},{"current":true,"instance":"22e6"}]}"#;
        assert_eq!(
            parse_holders(status),
            Some((vec!["9c3c".into(), "22e6".into()], Some("22e6".into())))
        );
        // Right after an update: none current.
        assert_eq!(
            parse_holders(r#"{"holder":null,"holders":[{"current":false,"instance":"9c3c"}]}"#),
            Some((vec!["9c3c".into()], None))
        );
        assert_eq!(parse_holders("nope"), None);
    }

    #[test]
    fn evidence_order() {
        let run = Run {
            id: 1,
            session_id: "s".into(),
            machine: "".into(),
            terminal_id: Some("t1".into()),
            holder_id: None,
            helper_key: None,
            helper_version: None,
            started_by: StartedBy::Sheepy,
            started: 0,
            ended: None,
            end_kind: None,
            status: None,
            seen: 0,
        };
        let m = machine("", &["h1"], Some("h1"), vec![]);
        assert_eq!(
            end_of(&run, &m, Some(Intent::Open), false, true),
            None,
            "no holder known: undecided"
        );
        let with = Run {
            holder_id: Some("h0".into()),
            ..run.clone()
        };
        assert_eq!(
            end_of(&with, &m, Some(Intent::Open), false, true)
                .unwrap()
                .0,
            EndKind::Lost
        );
        let unread = MachineFacts {
            holders: None,
            ..m.clone()
        };
        assert_eq!(
            end_of(&with, &unread, Some(Intent::Open), false, true),
            None,
            "holders unread: undecided"
        );
    }

    #[tokio::test]
    async fn the_budget_holds_calls_to_a_machine_to_four_at_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let now = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..20 {
            let (now, most) = (now.clone(), most.clone());
            set.spawn(async move {
                within("budget-test", move || {
                    let (now, most) = (now.clone(), most.clone());
                    async move {
                        let n = now.fetch_add(1, Ordering::SeqCst) + 1;
                        most.fetch_max(n, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        now.fetch_sub(1, Ordering::SeqCst);
                        Ok::<Vec<Value>, String>(vec![])
                    }
                })
                .await
            });
        }
        while set.join_next().await.is_some() {}
        assert_eq!(most.load(Ordering::SeqCst), BUDGET);
    }

    #[tokio::test]
    async fn busy_is_tried_again_and_other_errors_arent() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let tries = Arc::new(AtomicUsize::new(0));
        let t = tries.clone();
        let out = within("busy-test", move || {
            let t = t.clone();
            async move {
                if t.fetch_add(1, Ordering::SeqCst) < 2 {
                    Err::<Vec<Value>, _>("16 execs are running already on devdesk".to_string())
                } else {
                    Ok(vec![])
                }
            }
        })
        .await;
        assert_eq!((out, tries.load(Ordering::SeqCst)), (Ok(vec![]), 3));
        let tries = Arc::new(AtomicUsize::new(0));
        let t = tries.clone();
        let out = within("busy-test", move || {
            let t = t.clone();
            async move {
                t.fetch_add(1, Ordering::SeqCst);
                Err::<Vec<Value>, _>("devdesk is unreachable".to_string())
            }
        })
        .await;
        assert_eq!(
            (out, tries.load(Ordering::SeqCst)),
            (Err("devdesk is unreachable".into()), 1)
        );
    }
}
