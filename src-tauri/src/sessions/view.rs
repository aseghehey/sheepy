//! What runs, as herdr-core says (docs/design/sessions.md, "herdr-core is
//! the truth"): every session that has a terminal is that terminal, live
//! or finished, and its labels. Nothing here is written anywhere; it's
//! read again from herdr-core's own picture each time.
//!
//! `Picture` is herdr-core's picture of every terminal on every machine,
//! kept from its `events --json` stream: the snapshot it starts with,
//! then each change applied to it (`apply`). `sessions` reads the
//! sessions from it, the helpers' states and the archive (record.rs).
//!
//! A live session is its terminal: its address, with herdr-core's
//! `created_ms` so a reused address isn't taken for the old terminal.
//! Across terminals (the archive, Resume, the one-copy check, forks) it's
//! its agent's own conversation id: (machine, agent, agent_session_id).

use super::record::{Archived, Fork};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};

/// The conversation a Sheepy terminal runs, once its helper or its command
/// line says.
pub const CONVERSATION_LABEL: &str = "sheepy.agent_session_id";
/// The same, as Sheepy before 0.3 labelled it: read, not written.
pub const OLD_CONVERSATION_LABEL: &str = "sheepy.session";
pub const TITLE_LABEL: &str = "sheepy.title";
pub const GROUP_LABEL: &str = "sheepy.group";
/// A fork's parent conversation (its id), and the point it was forked at.
pub const FORKED_FROM_LABEL: &str = "sheepy.forked_from";
pub const FORKED_AT_LABEL: &str = "sheepy.forked_at";
pub const HELPER_LABEL: &str = crate::agentd::KEY_LABEL;
pub const AGENT_LABEL: &str = crate::agentd::AGENT_LABEL;

/// herdr-core's picture of its terminals, by address.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Picture {
    pub terminals: BTreeMap<String, Value>,
    /// The last change applied (herdr-core's `seq`).
    pub seq: i64,
    /// Whether a snapshot came: before one, nothing is known.
    pub whole: bool,
}

/// What a line of the stream did to the picture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// A snapshot: everything is new.
    Whole,
    /// Terminal `address` changed (`kind`: created, finished, lost, labels …).
    Terminal { address: String, kind: String },
    /// A machine's state changed (connected, lost, …).
    Machine,
    /// Nothing the picture keeps (a heartbeat).
    Nothing,
}

impl Picture {
    /// A snapshot from a fresh `events --json` of its own (the window's
    /// refresh, lib.rs `refresh_now`), not the stream this picture follows:
    /// applied only if it's at least as new as what's here. One taken
    /// before a change the stream has applied since would take that change
    /// back. Anything that isn't a snapshot isn't applied.
    pub fn apply_aside(&mut self, v: &Value) -> Change {
        let snapshot = if v["method"] == "missed" {
            &v["params"]
        } else {
            v
        };
        if snapshot
            .get("terminals")
            .and_then(Value::as_array)
            .is_none()
        {
            return Change::Nothing;
        }
        if self.whole && snapshot["seq"].as_i64().is_none_or(|seq| seq < self.seq) {
            return Change::Nothing;
        }
        self.apply(v)
    }

    /// The stream this picture follows ended: herdr-core may have
    /// restarted, its count of changes with it, so the next snapshot is
    /// taken whatever its `seq`.
    pub fn ended(&mut self) {
        self.whole = false;
    }

    /// Applies one line of `events --json`, of the stream this picture
    /// follows: a snapshot there is herdr-core's picture now.
    pub fn apply(&mut self, v: &Value) -> Change {
        let snapshot = if v["method"] == "missed" {
            &v["params"]
        } else {
            v
        };
        if let Some(list) = snapshot.get("terminals").and_then(Value::as_array) {
            self.terminals = list
                .iter()
                .filter_map(|t| Some((t["address"].as_str()?.to_string(), t.clone())))
                .collect();
            self.seq = snapshot["seq"].as_i64().unwrap_or(self.seq);
            self.whole = true;
            return Change::Whole;
        }
        if v["method"] != "event" {
            return Change::Nothing;
        }
        let p = &v["params"];
        let kind = p["type"].as_str().unwrap_or("").to_string();
        if let Some(seq) = p["seq"].as_i64() {
            // herdr-core counts every change once, for every subscriber: one
            // a snapshot taken since has in it already (the window's fresh
            // picture, lib.rs) isn't applied again.
            if self.whole && seq <= self.seq {
                return Change::Nothing;
            }
            self.seq = seq;
        }
        if kind.starts_with("machine") {
            return Change::Machine;
        }
        let Some(address) = p["terminal"]
            .as_str()
            .or(p["data"]["address"].as_str())
            .map(String::from)
        else {
            return Change::Nothing;
        };
        let data = &p["data"];
        match kind.as_str() {
            "created" | "restarted" => {
                self.terminals.insert(address.clone(), data.clone());
            }
            "removed" => {
                self.terminals.remove(&address);
            }
            _ => {
                let t = self
                    .terminals
                    .entry(address.clone())
                    .or_insert_with(|| serde_json::json!({ "address": address }));
                let Some(t) = t.as_object_mut() else {
                    return Change::Nothing;
                };
                match kind.as_str() {
                    "foreground" => {
                        t.insert("foreground".into(), data.clone());
                    }
                    "finished" => {
                        merge(t, data);
                        t.insert("state".into(), "finished".into());
                        t.insert("pid".into(), Value::Null);
                    }
                    "lost" => {
                        merge(t, data);
                        t.insert("pid".into(), Value::Null);
                    }
                    // `{turn, state}`: `state` is the word the turn ended
                    // on (idle, blocked …), not the terminal's: only `turn`
                    // is set (herdr-core's schema/README.md).
                    "turn" => {
                        t.insert("turn".into(), data["turn"].clone());
                    }
                    // `{labels}`, and `record` (the whole terminal) when it
                    // newly matches a filter: labels are replaced, the
                    // record taken as it is.
                    "labels" => match data.get("record").filter(|r| r.is_object()) {
                        Some(r) => *t = r.as_object().cloned().unwrap_or_default(),
                        None => {
                            t.insert("labels".into(), data["labels"].clone());
                        }
                    },
                    _ => merge(t, data),
                }
            }
        }
        Change::Terminal { address, kind }
    }

    /// The terminals on `machine` (`""`: this computer).
    pub fn on<'a>(&'a self, machine: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
        self.terminals
            .iter()
            .filter(move |(a, _)| machine_of(a) == machine)
            .map(|(_, t)| t)
    }
}

fn merge(t: &mut Map<String, Value>, data: &Value) {
    if let Some(d) = data.as_object() {
        for (k, v) in d {
            t.insert(k.clone(), v.clone());
        }
    }
}

/// The machine of an address (`devdesk/t3`: devdesk; `t3`: `""`).
pub fn machine_of(address: &str) -> &str {
    address.rsplit_once('/').map_or("", |(m, _)| m)
}

/// What a session is doing now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "now", rename_all = "snake_case")]
pub enum Now {
    /// Its terminal is live: `status` as its helper reports it to
    /// herdr-core (OSC 7501: idle, working, blocked, error), `kind` why
    /// blocked (question, permission).
    Running {
        status: Option<String>,
        kind: Option<String>,
    },
    /// herdr-core lost its program and is starting it again in place
    /// (a kept terminal: `reason` as herdr-core says, holder_lost …).
    Recovering { reason: String },
    /// Its terminal finished, for `reason` (herdr-core's: exited, killed,
    /// holder_lost, …), at `at`; `error` its helper's, if it failed.
    Ended {
        reason: String,
        exit_code: Option<i64>,
        at: i64,
        error: Option<String>,
    },
    /// No terminal any more: from the archive.
    Archived { closed: bool, why: String, at: i64 },
}

/// One session as Sheepy shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Session {
    /// Its terminal (None: archived only).
    pub address: Option<String>,
    /// herdr-core's `created_ms` of that terminal.
    pub created_ms: Option<i64>,
    pub machine: String,
    pub agent: String,
    /// The agent's own conversation id, once known (never shown).
    pub agent_session_id: Option<String>,
    pub cwd: String,
    pub title: Option<String>,
    pub grp: Option<String>,
    pub forked_from: Option<String>,
    pub forked_at: Option<String>,
    /// Its helper (Sheepy's chat): its key, version and state.
    pub helper_key: Option<String>,
    pub helper_version: Option<i64>,
    pub helper_state: Option<String>,
    /// Started by Sheepy (it carries Sheepy's labels).
    pub sheepys: bool,
    /// herdr-core recovers it in place when it's lost (`--keep`).
    pub keep: bool,
    /// Its terminal's label for its conversation, as it is now.
    pub labelled: Option<String>,
    #[serde(flatten)]
    pub now: Now,
}

impl Session {
    pub fn live(&self) -> bool {
        matches!(self.now, Now::Running { .. } | Now::Recovering { .. })
    }
    /// The conversation's key, when it has one.
    pub fn key(&self) -> Option<(&str, &str, &str)> {
        Some((
            self.machine.as_str(),
            self.agent.as_str(),
            self.agent_session_id.as_deref()?,
        ))
    }
    /// What `actions` and `events` name it by: its conversation, else its
    /// terminal's address.
    pub fn name_key(&self) -> String {
        self.agent_session_id
            .clone()
            .or_else(|| self.address.clone())
            .unwrap_or_default()
    }
    /// Its name for people (`name_of`), when it has one.
    pub fn named(&self) -> Option<String> {
        name_of(self.title.as_deref(), &self.cwd)
    }
    /// `named`, else "a session".
    pub fn name(&self) -> String {
        self.named().unwrap_or_else(|| "a session".into())
    }
}

/// A session's name for people: its title, else its folder's name; None
/// when it has neither.
pub fn name_of(title: Option<&str>, cwd: &str) -> Option<String> {
    title
        .filter(|t| !t.trim().is_empty())
        .or_else(|| cwd.rsplit('/').find(|p| !p.is_empty()))
        .map(String::from)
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

pub fn agent_of_program(p: &str) -> Option<&'static str> {
    let base = p.rsplit('/').next().unwrap_or(p);
    if base == "claude" || base.starts_with("claude-") || base == "claude-code" {
        Some("claude")
    } else if base == "codex" || base.starts_with("codex-") {
        Some("codex")
    } else {
        None
    }
}

/// The helpers' last states, by (machine, key).
pub type Helpers = HashMap<(String, String), Value>;

/// The conversation terminal record `t`'s labels tie it to: today's label,
/// else the one Sheepy wrote before (a terminal relabelled since has both,
/// and today's says).
pub fn labelled_conversation(t: &Value) -> Option<&str> {
    [CONVERSATION_LABEL, OLD_CONVERSATION_LABEL]
        .iter()
        .find_map(|k| t["labels"][*k].as_str().filter(|s| !s.is_empty()))
}

/// Whether terminal record `t` is a chat readied for a move, not begun
/// (its helper started held, `agentd::HOLD`; labelled with its
/// conversation once it begins: lib.rs `begin`). The conversation still
/// runs where it's moved from, so this is no session of its own, and holds
/// nothing of it.
pub fn unbegun(t: &Value) -> bool {
    labelled_conversation(t).is_none() && started_held(t)
}

/// Whether terminal record `t`'s helper was started held, for a move
/// (`agentd::HOLD`): herdr-core keeps the command it was started with, so
/// this stays true once it has begun.
pub fn started_held(t: &Value) -> bool {
    words(&t["argv"])
        .windows(2)
        .any(|w| w == crate::agentd::HOLD)
}

/// herdr-core's own test that terminal `t` is at its shell's prompt
/// (foreground.rs:246-247): what's in front is its own program (no job
/// has the terminal), and that's a shell (`shell_root`). Where the
/// foreground can't tell jobs apart (Windows' pseudo console), herdr-core
/// never says so; Sheepy's machines are Linux and macOS.
pub fn at_its_shell(t: &Value) -> bool {
    let front = &t["foreground"];
    front["pid"].as_u64().is_some() && front["pid"] == t["pid"] && shell_root(front)
}

/// Whether the program in front (a record's `foreground`) is a shell with
/// nothing to run: a shell's name, and no command, script or `-c` among
/// its arguments, as herdr-core tells it (foreground.rs:168-183).
pub fn shell_root(front: &Value) -> bool {
    let argv: Vec<&str> = front["argv"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let runs_something = argv.iter().skip(1).any(|arg| {
        (!arg.starts_with('-') && !arg.starts_with('+'))
            || matches!(arg.split('=').next(), Some("--command" | "--commands"))
            || (arg.starts_with('-') && !arg.starts_with("--") && arg[1..].contains('c'))
    });
    if runs_something {
        return false;
    }
    let program = match front["name"].as_str().unwrap_or("") {
        "" => argv.first().copied().unwrap_or(""),
        name => name,
    };
    is_a_shell(program.rsplit(['/', '\\']).next().unwrap_or(program))
}

/// Whether program `name` (no folder) is a shell's (`SHELLS`).
pub fn is_a_shell(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SHELLS.contains(&lower.strip_suffix(".exe").unwrap_or(&lower))
}

/// The shells herdr-core knows by name (foreground.rs:182).
const SHELLS: [&str; 11] = [
    "sh",
    "bash",
    "zsh",
    "fish",
    "nu",
    "dash",
    "ksh",
    "tcsh",
    "pwsh",
    "powershell",
    "cmd",
];

/// The session in terminal record `t`, if it's one: a terminal Sheepy
/// started (its labels), or one an agent runs in.
pub fn session_of(t: &Value, helpers: &Helpers) -> Option<Session> {
    if unbegun(t) {
        return None;
    }
    let address = t["address"].as_str()?.to_string();
    let machine = machine_of(&address).to_string();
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
    let helper_key = label(HELPER_LABEL);
    let helper = helper_key
        .as_ref()
        .and_then(|k| helpers.get(&(machine.clone(), k.clone())));
    let argv = words(&t["argv"]);
    let front = words(&t["foreground"]["argv"]);
    let herdr_agent = t["agent"].as_str().unwrap_or("");
    let program_agent = [front.first(), argv.first()]
        .into_iter()
        .flatten()
        .find_map(|p| agent_of_program(p))
        .or_else(|| agent_of_program(t["foreground"]["name"].as_str().unwrap_or("")))
        .or_else(|| agent_of_program(herdr_agent));
    let agent = label(AGENT_LABEL)
        .or_else(|| helper.and_then(|h| h["agent"].as_str().map(String::from)))
        .or_else(|| program_agent.map(String::from));
    // A terminal that isn't Sheepy's and runs no agent isn't a session.
    let agent = match agent {
        Some(a) => a,
        None if sheepys && labelled_conversation(t).is_some() => "claude".into(),
        None => return None,
    };
    let labelled = label(CONVERSATION_LABEL);
    let from_helper = helper
        .and_then(|h| h["session"].as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let agent_session_id = from_helper
        .clone()
        .or_else(|| labelled_conversation(t).map(String::from))
        .or_else(|| resumed(&argv))
        .or_else(|| resumed(&front));
    let cwd = t["cwd"]
        .as_str()
        .or(t["foreground"]["cwd"].as_str())
        .unwrap_or("")
        .to_string();
    let live = t["state"] == "live";
    let reason = t["reason"].as_str().map(String::from);
    let at = t["finished_ms"].as_i64().unwrap_or(0);
    let helper_error = helper
        .filter(|h| h["state"] == "exited")
        .and_then(|h| h["error"].as_str().map(String::from));
    let now = if live {
        let shell_now = at_its_shell(t);
        if t["pid"].is_null()
            && let Some(r) = &reason
        {
            Now::Recovering { reason: r.clone() }
        } else if helper_key.is_some() && shell_now {
            // A kept helper herdr-core couldn't start again (lost again at
            // once, killed by a signal, its folder gone): a shell in its
            // place, at its prompt. One still reading its startup files
            // before it starts the helper (`-ic`) isn't one yet.
            Now::Ended {
                reason: "not_recovered".into(),
                exit_code: None,
                at: t["status_ms"].as_i64().unwrap_or(0),
                error: helper_error.clone(),
            }
        } else if !sheepys && shell_now {
            return None;
        } else {
            let st = &t["status"];
            Now::Running {
                status: st["state"].as_str().map(String::from),
                kind: st["kind"]
                    .as_str()
                    .filter(|k| !k.is_empty())
                    .map(String::from),
            }
        }
    } else {
        Now::Ended {
            reason: reason.unwrap_or_else(|| "exited".into()),
            exit_code: t["exit_code"].as_i64(),
            at,
            error: helper_error,
        }
    };
    Some(Session {
        address: Some(address),
        created_ms: t["created_ms"].as_i64(),
        machine,
        agent,
        agent_session_id,
        cwd,
        title: label(TITLE_LABEL)
            .or_else(|| helper.and_then(|h| h["title"].as_str().map(String::from))),
        grp: label(GROUP_LABEL),
        forked_from: label(FORKED_FROM_LABEL)
            .or_else(|| helper.and_then(|h| h["fork"].as_str().map(String::from))),
        forked_at: label(FORKED_AT_LABEL),
        helper_version: helper.map(|h| h["version"].as_i64().unwrap_or(1)),
        helper_state: helper.and_then(|h| h["state"].as_str()).map(String::from),
        helper_key,
        sheepys,
        keep: t["keep"].as_bool().unwrap_or(false),
        labelled,
        now,
    })
}

/// Every session: each terminal's (one per conversation: the live one,
/// else the one that finished last), then the archived ones that have no
/// terminal. A fork's parent is the record's (`forks`), else its label's.
pub fn sessions(
    picture: &Picture,
    helpers: &Helpers,
    archive: &[Archived],
    forks: &[Fork],
) -> Vec<Session> {
    let mut out = sessions_alone(picture, helpers, archive);
    let by: HashMap<(&str, &str, &str), &Fork> = forks
        .iter()
        .map(|f| {
            (
                (
                    f.machine.as_str(),
                    f.agent.as_str(),
                    f.agent_session_id.as_str(),
                ),
                f,
            )
        })
        .collect();
    for s in &mut out {
        let link = s
            .key()
            .and_then(|k| by.get(&k))
            .map(|f| (f.parent.clone(), f.at.clone()));
        if let Some((parent, at)) = link {
            s.forked_from = Some(parent);
            s.forked_at = at;
        }
    }
    out
}

fn sessions_alone(picture: &Picture, helpers: &Helpers, archive: &[Archived]) -> Vec<Session> {
    let mut out: Vec<Session> = vec![];
    let mut by_key: HashMap<(String, String, String), usize> = HashMap::new();
    for t in picture.terminals.values() {
        let Some(s) = session_of(t, helpers) else {
            continue;
        };
        let Some((m, a, c)) = s
            .key()
            .map(|(m, a, c)| (m.to_string(), a.to_string(), c.to_string()))
        else {
            out.push(s);
            continue;
        };
        match by_key.get(&(m.clone(), a.clone(), c.clone())) {
            Some(&i) => {
                if better(&s, &out[i]) {
                    out[i] = s;
                }
            }
            None => {
                by_key.insert((m, a, c), out.len());
                out.push(s);
            }
        }
    }
    for a in archive {
        let key = (
            a.machine.clone(),
            a.agent.clone(),
            a.agent_session_id.clone(),
        );
        let at = by_key.get(&key).copied();
        // A finished terminal the archive wrote of since is the archive's:
        // its why is the end's (a close, a helper that came back as a
        // shell), not how the terminal finished (`killed`, by Sheepy).
        if let Some(i) = at
            && (out[i].live() || !matches!(out[i].now, Now::Ended { at, .. } if a.ended >= at))
        {
            continue;
        }
        let s = Session {
            address: None,
            created_ms: None,
            machine: a.machine.clone(),
            agent: a.agent.clone(),
            agent_session_id: Some(a.agent_session_id.clone()),
            cwd: a.cwd.clone(),
            title: a.title.clone(),
            grp: a.grp.clone(),
            forked_from: None,
            forked_at: None,
            helper_key: None,
            helper_version: None,
            helper_state: None,
            sheepys: true,
            keep: false,
            labelled: None,
            now: Now::Archived {
                closed: a.closed,
                why: a.why.clone(),
                at: a.ended,
            },
        };
        match at {
            Some(i) => out[i] = s,
            None => out.push(s),
        }
    }
    out
}

/// Which of two terminals of one conversation is the session's: a live
/// one over a finished one, else the later.
fn better(a: &Session, b: &Session) -> bool {
    match (a.live(), b.live()) {
        (true, false) => true,
        (false, true) => false,
        _ => a.created_ms > b.created_ms,
    }
}

/// Live terminals whose `sheepy.forked_from` label says another parent
/// than the record: (address, label, record's).
pub fn fork_mismatches(picture: &Picture, forks: &[Fork]) -> Vec<(String, String, String)> {
    let by: HashMap<(&str, &str, &str), &Fork> = forks
        .iter()
        .map(|f| {
            (
                (
                    f.machine.as_str(),
                    f.agent.as_str(),
                    f.agent_session_id.as_str(),
                ),
                f,
            )
        })
        .collect();
    let mut out = vec![];
    for t in picture.terminals.values() {
        let Some(s) = session_of(t, &Helpers::new()) else {
            continue;
        };
        let label = t["labels"][FORKED_FROM_LABEL]
            .as_str()
            .filter(|l| !l.is_empty());
        if let (Some(label), Some(f)) = (label, s.key().and_then(|k| by.get(&k)))
            && label != f.parent
        {
            out.push((
                s.address.clone().unwrap_or_default(),
                label.to_string(),
                f.parent.clone(),
            ));
        }
    }
    out
}

/// Every live terminal of a conversation (machine, agent, id) beyond the
/// first: a second copy. Each conversation's live sessions, oldest first.
pub fn copies(picture: &Picture, helpers: &Helpers) -> Vec<Vec<Session>> {
    let mut by: BTreeMap<(String, String, String), Vec<Session>> = BTreeMap::new();
    for t in picture.terminals.values() {
        if let Some(s) = session_of(t, helpers)
            && s.live()
            && let Some((m, a, c)) = s.key()
        {
            by.entry((m.into(), a.into(), c.into()))
                .or_default()
                .push(s.clone());
        }
    }
    by.into_values()
        .filter(|v| v.len() > 1)
        .map(|mut v| {
            v.sort_by_key(|s| s.created_ms);
            v
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// A terminal record as `events --json` gives it (no `agent`: only
    /// `hc ls` has that), running the helper as Sheepy starts it.
    pub(crate) fn terminal(address: &str, labels: Value, state: &str) -> Value {
        let live = state == "live";
        json!({
            "address": address, "argv": ["python3", "-I", "-c", "…"], "cwd": "/srv/shop",
            "created_ms": 100, "state": state, "keep": true, "labels": labels,
            "pid": if live { json!(42) } else { Value::Null },
            "foreground": if live {
                json!({"pid": 42, "name": "python3", "argv": ["python3", "-I", "-c", "…"], "cwd": "/srv/shop"})
            } else {
                Value::Null
            },
            "reason": if live { Value::Null } else { json!("exited") },
            "exit_code": if live { Value::Null } else { json!(0) },
            "finished_ms": if live { Value::Null } else { json!(200) },
            "status": {"state": "idle"}
        })
    }

    /// Kept terminal `t` as herdr-core has it once it started it again as a
    /// shell, at its prompt (it had no command for it, or lost it again at once).
    pub(crate) fn back_as_a_shell(t: Value) -> Value {
        started_again(t, 43, json!(["/bin/bash"]))
    }

    /// Terminal `t` as herdr-core has it once it started a kept terminal
    /// again (kept.rs: its argv the shell), with `front` in front, `pid` its
    /// process (the terminal's own when it's `t`'s pid).
    fn started_again(mut t: Value, pid: i64, front: Value) -> Value {
        t["argv"] = json!(["/bin/zsh", "-l"]);
        t["pid"] = json!(43);
        t["reason"] = json!("holder_lost");
        t["foreground"] = json!({"pid": pid, "name": front[0], "argv": front, "cwd": "/srv/shop"});
        t
    }

    pub(crate) fn helper_labels(key: &str) -> Value {
        json!({"sheepy.helper": key, "sheepy.agent": "claude", "sheepy.title": "Fix the build"})
    }

    fn picture(ts: Vec<Value>) -> Picture {
        let mut p = Picture::default();
        p.apply(&json!({"seq": 1, "terminals": ts}));
        p
    }

    fn helpers(machine: &str, key: &str, state: Value) -> Helpers {
        HashMap::from([((machine.to_string(), key.to_string()), state)])
    }

    #[test]
    fn the_stream_keeps_the_picture() {
        let mut p = Picture::default();
        assert_eq!(
            p.apply(&json!({"seq": 1, "terminals": [terminal("t1", json!({}), "live")]})),
            Change::Whole
        );
        let seq = std::cell::Cell::new(1);
        let ev = |kind: &str, t: &str, data: Value| {
            seq.set(seq.get() + 1);
            json!({"jsonrpc": "2.0", "method": "event", "params": {"type": kind, "terminal": t, "seq": seq.get(), "data": data}})
        };
        p.apply(&ev(
            "created",
            "devdesk/t2",
            terminal("devdesk/t2", json!({}), "live"),
        ));
        p.apply(&ev(
            "labels",
            "t1",
            json!({"labels": {"sheepy.title": "A"}}),
        ));
        p.apply(&ev("status", "t1", json!({"status": {"state": "working"}})));
        p.apply(&ev("lost", "devdesk/t2", json!({"reason": "holder_lost"})));
        assert_eq!(p.terminals["t1"]["labels"]["sheepy.title"], "A");
        assert_eq!(p.terminals["t1"]["status"]["state"], "working");
        assert_eq!(
            p.terminals["devdesk/t2"]["state"], "live",
            "lost isn't finished"
        );
        assert_eq!(p.terminals["devdesk/t2"]["pid"], Value::Null);
        p.apply(&ev(
            "finished",
            "t1",
            json!({"reason": "killed", "exit_code": null, "finished_ms": 9}),
        ));
        assert_eq!(p.terminals["t1"]["state"], "finished");
        p.apply(&ev("removed", "t1", json!({})));
        assert!(!p.terminals.contains_key("t1"));
        assert_eq!(
            p.apply(&json!({"jsonrpc": "2.0", "method": "event", "params": {"type": "machine", "seq": 30, "data": {}}})),
            Change::Machine
        );
        // A change older than what's applied (a snapshot taken since had it).
        assert_eq!(
            p.apply(&ev("removed", "devdesk/t2", json!({}))),
            Change::Nothing,
            "seq 8, after 30"
        );
        assert!(p.terminals.contains_key("devdesk/t2"));
        p.apply(&json!({"seq": 50, "terminals": [terminal("t7", json!({}), "live")]}));
        let old = json!({"jsonrpc": "2.0", "method": "event", "params": {"type": "removed", "terminal": "t7", "seq": 50, "data": {}}});
        assert_eq!(p.apply(&old), Change::Nothing);
        assert!(p.terminals.contains_key("t7"));
        p.apply(&json!({"seq": 9, "terminals": [terminal("devdesk/t1", json!({}), "live")]}));
        assert_eq!(
            p.apply(&json!({"jsonrpc": "2.0", "method": "heartbeat"})),
            Change::Nothing
        );
        assert_eq!(p.on("devdesk").count(), 1);
        assert_eq!(p.on("").count(), 0);
        // A subscriber that fell behind gets everything again.
        p.apply(
            &json!({"jsonrpc": "2.0", "method": "missed", "params": {"seq": 9, "terminals": []}}),
        );
        assert!(p.terminals.is_empty());
        assert_eq!(p.seq, 9);
    }

    /// A snapshot taken aside (the window's refresh) before a change the
    /// stream applied since doesn't take that change back; one at least as
    /// new does apply, and after the stream ended (herdr-core may have
    /// restarted, its `seq` from 0) any does.
    #[test]
    fn a_snapshot_taken_aside_never_takes_the_picture_back() {
        let mut p = Picture::default();
        p.apply(&json!({"seq": 100, "terminals": []}));
        p.apply(&json!({"jsonrpc": "2.0", "method": "event", "params": {
            "type": "created", "terminal": "vps/t5", "seq": 101,
            "data": terminal("vps/t5", json!({}), "live")}}));
        let before = json!({"seq": 100, "terminals": []});
        assert_eq!(
            p.apply_aside(&before),
            Change::Nothing,
            "older than seq 101"
        );
        assert!(
            p.terminals.contains_key("vps/t5"),
            "the new chat is still there"
        );
        assert_eq!(p.seq, 101);
        assert_eq!(
            p.apply_aside(&json!({"jsonrpc": "2.0", "method": "event", "params": {
                "type": "removed", "terminal": "vps/t5", "seq": 102, "data": {}}})),
            Change::Nothing,
            "only snapshots are taken aside"
        );
        assert!(p.terminals.contains_key("vps/t5"));
        assert_eq!(
            p.apply_aside(&json!({"seq": 101, "terminals": [terminal("vps/t5", json!({}), "live"), terminal("t1", json!({}), "live")]})),
            Change::Whole
        );
        assert!(p.terminals.contains_key("t1"));
        assert_eq!(
            p.apply_aside(&json!({"terminals": []})),
            Change::Nothing,
            "no seq: no telling"
        );
        p.ended();
        assert_eq!(
            p.apply_aside(&json!({"seq": 3, "terminals": []})),
            Change::Whole
        );
        assert!(p.terminals.is_empty());
        assert_eq!(p.seq, 3);
    }

    #[test]
    fn a_helpers_terminal_is_its_session_its_conversation_from_the_helper() {
        let p = picture(vec![terminal("devdesk/t3", helper_labels("k1"), "live")]);
        let h = helpers(
            "devdesk",
            "k1",
            json!({"agent": "claude", "session": "c-1", "state": "idle", "version": 8}),
        );
        let s = &sessions(&p, &h, &[], &[])[0];
        assert_eq!(s.agent_session_id.as_deref(), Some("c-1"));
        assert_eq!(s.labelled, None, "not labelled yet");
        assert_eq!(
            (s.machine.as_str(), s.helper_version, s.keep),
            ("devdesk", Some(8), true)
        );
        assert_eq!(
            s.now,
            Now::Running {
                status: Some("idle".into()),
                kind: None
            }
        );
        assert_eq!(s.name(), "Fix the build");
    }

    /// A chat readied for a move (its helper held, `agentd::HOLD`) is no
    /// session till it begins, labelled with its conversation: that runs
    /// where it's moved from meanwhile. Its helper's state doesn't make it
    /// one, nor `--hold` anywhere but as its own two words.
    #[test]
    fn a_held_chat_is_no_session_till_it_begins() {
        let mut held = terminal("vps/t4", helper_labels("k4"), "live");
        held["argv"] = json!([
            "python3",
            "-I",
            "-c",
            "…",
            "…",
            "~/.sheepy/agents/k4",
            "claude",
            ".",
            "/usr/bin/claude",
            "--resume",
            "c-1",
            "--hold",
            "1"
        ]);
        let h = helpers(
            "vps",
            "k4",
            json!({"agent": "claude", "session": null, "state": "held", "held": true}),
        );
        assert!(unbegun(&held));
        assert!(sessions(&picture(vec![held.clone()]), &h, &[], &[]).is_empty());
        let mut begun = held.clone();
        begun["labels"][CONVERSATION_LABEL] = json!("c-1");
        assert!(!unbegun(&begun));
        let s = &sessions(&picture(vec![begun]), &h, &[], &[])[0];
        assert_eq!(s.agent_session_id.as_deref(), Some("c-1"));
        let mut named = held;
        named["argv"] = json!(["python3", "-I", "-c", "…", "--hold", "0", "--resume", "c-1"]);
        assert!(!unbegun(&named), "not held");
    }

    /// A turn's end says the word it ended on (`{turn, state}`): the
    /// terminal stays live, its session running (a chat answered once
    /// showed as ended, "exited", until the next snapshot).
    #[test]
    fn the_end_of_a_turn_leaves_the_terminal_live() {
        let mut p = picture(vec![terminal(
            "vps/t5",
            json!({"sheepy.agent_session_id": "c-5", "sheepy.agent": "claude", "sheepy.title": "A"}),
            "live",
        )]);
        let ev = |seq: i64, kind: &str, data: Value| json!({"jsonrpc": "2.0", "method": "event", "params": {"type": kind, "terminal": "vps/t5", "seq": seq, "data": data}});
        for (seq, word) in [(2, "idle"), (3, "blocked"), (4, "error")] {
            assert_eq!(
                p.apply(&ev(seq, "turn", json!({"turn": seq, "state": word}))),
                Change::Terminal {
                    address: "vps/t5".into(),
                    kind: "turn".into()
                }
            );
            let t = &p.terminals["vps/t5"];
            assert_eq!((&t["state"], &t["turn"]), (&json!("live"), &json!(seq)));
            assert_eq!(t["status"]["state"], "idle", "status says how it is");
            let all = sessions(&p, &HashMap::new(), &[], &[]);
            assert!(
                matches!(all[0].now, Now::Running { .. }),
                "after a turn ended {word}: {:?}",
                all[0].now
            );
        }
        // Labels are replaced: one taken off goes.
        p.apply(&ev(
            5,
            "labels",
            json!({"labels": {"sheepy.agent_session_id": "c-5", "sheepy.agent": "claude"}}),
        ));
        let t = &p.terminals["vps/t5"];
        assert_eq!(t["labels"].get("sheepy.title"), None);
        assert_eq!((&t["state"], &t["turn"]), (&json!("live"), &json!(4)));
        assert_eq!(t.get("record"), None);
        // One that newly matches a filter comes with its whole record.
        let mut whole = terminal("vps/t5", json!({"sheepy.title": "B"}), "live");
        whole["turn"] = json!(9);
        p.apply(&ev(
            6,
            "labels",
            json!({"labels": {"sheepy.title": "B"}, "record": whole.clone()}),
        ));
        assert_eq!(p.terminals["vps/t5"], whole);
    }

    #[test]
    fn herdr_cores_words_say_how_it_is() {
        let mut lost = terminal("t1", helper_labels("k1"), "live");
        lost["pid"] = Value::Null;
        lost["reason"] = json!("holder_lost");
        // Lost, then started again as a shell at its prompt (herdr-core had
        // no command for it, or lost it again at once).
        let shell = started_again(
            terminal("t2", helper_labels("k2"), "live"),
            43,
            json!(["/bin/zsh", "-l"]),
        );
        let mut killed = terminal(
            "t3",
            json!({"sheepy.agent_session_id": "c-3", "sheepy.agent": "claude"}),
            "finished",
        );
        killed["reason"] = json!("killed");
        killed["exit_code"] = Value::Null;
        let mut blocked = terminal("t4", json!({"sheepy.agent_session_id": "c-4"}), "live");
        blocked["status"] = json!({"state": "blocked", "kind": "question"});
        // Being started again: its shell reading its startup files before it
        // runs the command the helper reported (kept.rs, unix_resume.rs).
        let starting = started_again(
            terminal("t5", helper_labels("k5"), "live"),
            43,
            json!([
                "/bin/zsh",
                "-lic",
                "exec \"$1\" __resume \"$2\" --first",
                "/bin/zsh"
            ]),
        );
        // Back: the helper again, from its copy.
        let back = started_again(
            terminal("t6", helper_labels("k6"), "live"),
            43,
            json!(["python3", "-I", "/home/me/.sheepy/agents/k6/helper.py"]),
        );
        // A command its startup files run, in front of it.
        let job = started_again(
            terminal("t7", helper_labels("k7"), "live"),
            44,
            json!(["git", "status"]),
        );
        let p = picture(vec![lost, shell, killed, blocked, starting, back, job]);
        let mut h = helpers(
            "",
            "k2",
            json!({"state": "exited", "error": "boom", "session": "c-2"}),
        );
        for k in ["k5", "k6", "k7"] {
            h.insert(
                ("".into(), k.into()),
                json!({"state": "idle", "session": format!("c-{k}")}),
            );
        }
        let all = sessions(&p, &h, &[], &[]);
        let now = |a: &str| {
            all.iter()
                .find(|s| s.address.as_deref() == Some(a))
                .unwrap()
                .now
                .clone()
        };
        assert_eq!(
            now("t1"),
            Now::Recovering {
                reason: "holder_lost".into()
            }
        );
        assert!(
            matches!(now("t2"), Now::Ended { reason, error: Some(e), .. } if reason == "not_recovered" && e == "boom")
        );
        assert_eq!(
            now("t3"),
            Now::Ended {
                reason: "killed".into(),
                exit_code: None,
                at: 200,
                error: None
            }
        );
        assert_eq!(
            now("t4"),
            Now::Running {
                status: Some("blocked".into()),
                kind: Some("question".into())
            }
        );
        for a in ["t5", "t6", "t7"] {
            assert!(matches!(now(a), Now::Running { .. }), "{a}: {:?}", now(a));
        }
    }

    #[test]
    fn a_shell_isnt_a_session_and_a_plain_agent_is() {
        let mut sh = terminal("t1", json!({}), "live");
        sh["argv"] = json!(["zsh"]);
        sh["foreground"] = json!({"pid": 42, "name": "zsh", "argv": ["zsh"], "cwd": "/srv/shop"});
        let mut claude = terminal("t2", json!({}), "live");
        claude["argv"] = json!(["/usr/local/bin/claude", "--resume", "0b1c2d3e-aaaa"]);
        claude["foreground"] =
            json!({"pid": 42, "name": "claude", "argv": claude["argv"], "cwd": "/srv/shop"});
        let p = picture(vec![sh, claude]);
        let all = sessions(&p, &Helpers::new(), &[], &[]);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].agent_session_id.as_deref(), Some("0b1c2d3e-aaaa"));
        assert!(!all[0].sheepys);
    }

    #[test]
    fn one_session_per_conversation_the_live_terminal_then_the_archive() {
        let old = terminal(
            "t1",
            json!({"sheepy.agent_session_id": "c-1", "sheepy.agent": "claude"}),
            "finished",
        );
        let mut new = terminal(
            "t5",
            json!({"sheepy.agent_session_id": "c-1", "sheepy.agent": "claude"}),
            "live",
        );
        new["created_ms"] = json!(300);
        let p = picture(vec![old.clone(), new]);
        let archive = vec![
            crate::sessions::record::tests::archived("c-1", true),
            Archived {
                machine: "".into(),
                ..crate::sessions::record::tests::archived("c-1", false)
            },
            crate::sessions::record::tests::archived("c-9", false),
        ];
        let all = sessions(&p, &Helpers::new(), &archive, &[]);
        let got: Vec<(Option<&str>, &str, bool)> = all
            .iter()
            .map(|s| (s.address.as_deref(), s.machine.as_str(), s.live()))
            .collect();
        // This computer's c-1 is its live terminal; devdesk's c-1 and c-9
        // are archived (a conversation is its machine's).
        assert_eq!(
            got,
            [
                (Some("t5"), "", true),
                (None, "devdesk", false),
                (None, "devdesk", false)
            ]
        );
        // Only the finished one: it's the session, not the archive row.
        let p = picture(vec![old]);
        let archive = vec![Archived {
            machine: "".into(),
            ..crate::sessions::record::tests::archived("c-1", true)
        }];
        let all = sessions(&p, &Helpers::new(), &archive, &[]);
        assert_eq!(all.len(), 1);
        assert!(matches!(all[0].now, Now::Ended { .. }));
        // Archived since it finished (a close whose terminal is still
        // there): the archive's word, not the kill's.
        let archive = vec![Archived {
            machine: "".into(),
            ended: 200,
            ..crate::sessions::record::tests::archived("c-1", true)
        }];
        let all = sessions(&p, &Helpers::new(), &archive, &[]);
        assert_eq!(all.len(), 1);
        assert!(
            matches!(&all[0].now, Now::Archived { closed: true, .. }),
            "{:?}",
            all[0].now
        );
        assert_eq!(all[0].address, None);
    }

    #[test]
    fn a_forks_parent_is_the_records_and_a_label_that_differs_is_found() {
        let t = terminal(
            "t1",
            json!({"sheepy.agent_session_id": "child", "sheepy.agent": "claude", "sheepy.forked_from": "wrong"}),
            "live",
        );
        let p = picture(vec![t]);
        let forks = vec![Fork {
            machine: "".into(),
            agent: "claude".into(),
            agent_session_id: "child".into(),
            parent: "parent".into(),
            at: Some("m1".into()),
            made: 1,
        }];
        let s = &sessions(&p, &Helpers::new(), &[], &forks)[0];
        assert_eq!(
            (s.forked_from.as_deref(), s.forked_at.as_deref()),
            (Some("parent"), Some("m1"))
        );
        assert_eq!(
            fork_mismatches(&p, &forks),
            [("t1".to_string(), "wrong".to_string(), "parent".to_string())]
        );
        let archived = vec![Archived {
            machine: "".into(),
            ..crate::sessions::record::tests::archived("child", true)
        }];
        let s = &sessions(&Picture::default(), &Helpers::new(), &archived, &forks)[0];
        assert_eq!(
            s.forked_from.as_deref(),
            Some("parent"),
            "an archived fork keeps its parent"
        );
    }

    #[test]
    fn second_copies_are_found_oldest_first() {
        let a = terminal(
            "t1",
            json!({"sheepy.agent_session_id": "c-1", "sheepy.agent": "claude"}),
            "live",
        );
        let mut b = a.clone();
        b["address"] = json!("t2");
        b["created_ms"] = json!(50);
        let other = terminal(
            "devdesk/t1",
            json!({"sheepy.agent_session_id": "c-1", "sheepy.agent": "claude"}),
            "live",
        );
        let c = copies(&picture(vec![a, b, other]), &Helpers::new());
        assert_eq!(c.len(), 1, "another machine's is another conversation");
        let order: Vec<&str> = c[0].iter().map(|s| s.address.as_deref().unwrap()).collect();
        assert_eq!(order, ["t2", "t1"]);
    }

    #[test]
    fn the_old_label_is_read_and_a_command_line_tells_the_conversation() {
        assert_eq!(
            resumed(&["claude", "--resume", "abcdef12-3"]),
            Some("abcdef12-3".into())
        );
        assert_eq!(
            resumed(&["codex", "resume", "abcdef12-3"]),
            Some("abcdef12-3".into())
        );
        assert_eq!(
            resumed(&["claude", "--resume=abcdef12-3"]),
            Some("abcdef12-3".into())
        );
        assert_eq!(
            resumed(&["claude", "--resume", "abcdef12-3", "--fork-session"]),
            None
        );
        assert_eq!(resumed(&["claude", "-r", "short"]), None);
        let p = picture(vec![terminal(
            "t1",
            json!({"sheepy.session": "c-old", "sheepy.title": "x"}),
            "live",
        )]);
        let s = &sessions(&p, &Helpers::new(), &[], &[])[0];
        assert_eq!(s.agent_session_id.as_deref(), Some("c-old"));
    }

    /// herdr-core's test that a shell is at its prompt, case by case
    /// (foreground.rs:168-183): a shell's name, by the system's name for
    /// the process or else its argv[0], any folder or `.exe` off, any case;
    /// and no command, script or `-c` among its arguments.
    #[test]
    fn a_shell_at_its_prompt_is_told_as_herdr_core_tells_it() {
        let front = |name: &str, argv: &[&str]| json!({"name": name, "argv": argv, "pid": 1});
        for (name, argv) in [
            ("sh", &["sh"][..]),
            ("bash", &["-bash"]),
            ("zsh", &["zsh", "-l", "-i"]),
            ("", &["/usr/local/bin/fish"]),
            ("", &["C:\\Windows\\System32\\cmd.exe"]),
            ("PowerShell.exe", &["pwsh", "-NoLogo"]),
            ("bash", &["bash", "+x"]),
            ("nu", &["nu", "--login"]),
        ] {
            assert!(shell_root(&front(name, argv)), "{name} {argv:?}");
        }
        for (name, argv) in [
            ("sh", &["sh", "-c", "npm run dev"][..]),
            ("bash", &["bash", "-ec"]),
            ("bash", &["bash", "--command"]),
            ("nu", &["nu", "--commands=ls"]),
            ("zsh", &["zsh", "./serve.zsh"]),
            ("node", &["node", "/w/vite"]),
            ("", &["claude"]),
            ("", &[]),
            ("python3", &["python3"]),
        ] {
            assert!(!shell_root(&front(name, argv)), "{name} {argv:?}");
        }
        // At its own prompt: the shell herdr-core started is what's in front.
        let t = |front: Value| json!({"pid": 7, "foreground": front});
        assert!(at_its_shell(&t(
            json!({"pid": 7, "name": "sh", "argv": ["sh"]})
        )));
        assert!(!at_its_shell(&t(
            json!({"pid": 8, "name": "sh", "argv": ["sh"]})
        )));
        assert!(!at_its_shell(&t(Value::Null)));
        assert!(!at_its_shell(
            &json!({"foreground": {"name": "sh", "argv": ["sh"]}})
        ));
    }
}
