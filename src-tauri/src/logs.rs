//! Claude Code's session logs: finding the one an agent terminal is writing,
//! reading it from its end and following it as it grows (through encontra
//! on the agent's machine, with a plain `tail` when that isn't installed), its
//! sub-agents' logs, and searching every session.

use crate::{agent::Agent, hc};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter};

/// encontra (https://github.com/aseghehey/encontra) on the agent's machine;
/// herdr-search, its earlier name, where it isn't installed yet.
const SEARCH: &str = r#"for s in "$HOME/.local/bin/encontra" "$(command -v encontra 2>/dev/null)" "$HOME/.local/share/herdr-search/bin/herdr-search"; do
  [ -n "$s" ] && [ -x "$s" ] && exec "$s" "$@"
done
exit 127"#;

/// How much of a log's end to read first.
const TAIL_BYTES: u64 = 24 * 1024 * 1024;

/// Every process under pid $1, nearest first, four levels at most (a launcher
/// or wrapper can start the real CLI a few levels down). For each, Claude
/// Code's ~/.claude/sessions/<pid>.json names the live session; its log is the
/// newest copy of <session>.jsonl in the projects folder.
const LOCATE: &str = r#"
desc=$(ps -e -o pid= -o ppid= | awk -v root="$1" '
  { kids[$2] = kids[$2] " " $1 }
  END { q = root; for (d = 0; d < 4 && q != ""; d++) { n = split(q, a, " "); q = "";
        for (i = 1; i <= n; i++) { print a[i]; q = q " " kids[a[i]] } } }' | tr '\n' ' ')
for p in $desc; do
  f="$HOME/.claude/sessions/$p.json"
  [ -f "$f" ] || continue
  id=$(sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' "$f")
  [ -n "$id" ] || continue
  log=$(ls -t "$HOME"/.claude/projects/*/"$id".jsonl 2>/dev/null | head -1)
  [ -n "$log" ] && echo "$log" && exit 0
done
exit 1"#;

/// A session's sub-agents: each agent-<id>.jsonl beside <session>/, with its
/// size, last change and the .meta.json Claude Code writes next to it.
const SUBAGENTS: &str = r#"
dir="${1%.jsonl}/subagents"
[ -d "$dir" ] || exit 0
for f in "$dir"/agent-*.jsonl; do
  [ -f "$f" ] || continue
  id=$(basename "$f" .jsonl); id=${id#agent-}
  size=$(wc -c < "$f" | tr -d ' ')
  mtime=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")
  meta=$(tr -d '\n\t' < "${f%.jsonl}.meta.json" 2>/dev/null)
  printf '%s\t%s\t%s\t%s\t%s\n' "$id" "$f" "$size" "$mtime" "${meta:-{\}}"
done"#;

async fn search(on: Option<&str>, args: &[&str], timeout: u64) -> Result<Option<Value>, String> {
    let out = hc::sh(on, SEARCH, args, timeout).await?;
    if out.code == 127 {
        return Ok(None);
    }
    serde_json::from_str(out.stdout.trim())
        .map(Some)
        .map_err(|_| {
            out.stderr
                .trim()
                .lines()
                .last()
                .unwrap_or("encontra failed")
                .to_string()
        })
}

/// The log an agent terminal's Claude Code is writing, from its foreground pid.
pub async fn locate(address: &str, pid: u64) -> Result<Option<String>, String> {
    let pid = pid.to_string();
    let on = hc::machine_of(address);
    let first_line = |out: &hc::Out| {
        out.stdout
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    let out = hc::sh(on, LOCATE, &[&pid], 30).await?;
    if let Some(log) = first_line(&out) {
        return Ok(Some(log));
    }
    // Resolve a resumed Claude session without a PID record, or a Codex session.
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "locate", &pid], 30).await?;
    Ok(first_line(&out))
}

/// Every agent's session running on `on`, wherever it was
/// started: { sessions: [{ agent, pid, ancestors, cwd, session, log, title,
/// status, app }] } (agents.py discover). Nothing without python3.
pub async fn discover(on: Option<&str>) -> Result<Value, String> {
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "discover"], 30).await?;
    if out.code == PYTHON_MISSING {
        return Ok(serde_json::json!({ "sessions": [], "note": "python3 isn't installed there" }));
    }
    agents_answer("discover", on, &out, "couldn't look for sessions")
}

/// The conversations `agent` keeps on `on` (its finder's `saved`), as
/// encontra lists sessions: { sessions: [{ session, name, project, last_ts,
/// file, live, agent }] }. Without that agent there: none.
pub async fn saved_sessions(on: Option<&str>, agent: Agent) -> Result<Value, String> {
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "saved", agent.id()], 30).await?;
    if out.code == PYTHON_MISSING {
        return Ok(serde_json::json!({ "sessions": [] }));
    }
    let otherwise = format!("couldn't read {}'s sessions", agent.name());
    agents_answer(&format!("saved {}", agent.id()), on, &out, &otherwise)
}

/// The models `agent` offers on `on` (its program at `program`), with their
/// reasoning efforts and its version's stamp: { models: [{ slug, name,
/// efforts, effort }], default, stamp }. Given the stamp the window has a
/// list for, only { stamp, same: true } while that's still its version's
/// (agents.py `offers`). A stamp that isn't one is left out.
pub async fn agent_models(
    on: Option<&str>,
    agent: Agent,
    program: &str,
    stamp: Option<&str>,
) -> Result<Value, String> {
    let mut args = vec![AGENTS_PY, "offers", agent.id(), program];
    args.extend(stamp.filter(|s| is_stamp(s)));
    let out = hc::sh(on, PYTHON, &args, 60).await?;
    let otherwise = format!("couldn't ask {} for its models", agent.name());
    agents_answer(&format!("offers {}", agent.id()), on, &out, &otherwise)
}

/// Claude Code's agents on `on` for a session in `folder` (src/agents.py
/// claude_agents): { agents: [{ name, description, source, plugin, path }],
/// skipped: [{ path, why }], partial }. Read-only, and quick: agents.py stops
/// looking after a few seconds, and Sheepy waits 20 s for it all.
pub async fn claude_agents(on: Option<&str>, folder: &str) -> Result<Value, String> {
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "claude-agents", folder], 20).await?;
    if out.code == PYTHON_MISSING {
        return Err("python3 isn't installed there, so Sheepy can't read its agents".into());
    }
    agents_answer(
        "claude-agents",
        on,
        &out,
        "couldn't read Claude Code's agents",
    )
}

/// The first message of a session that takes over Claude Code conversation
/// `session` (its log at `log` on `on`, run as agent `was`, empty: none) as
/// agent `to` (empty: none): what was said in it so far, each tool call on
/// a line, its newest part when it's long (src/agents.py handoff): { text,
/// messages, left_out, end }. Read-only.
pub async fn handoff(
    on: Option<&str>,
    log: &str,
    session: &str,
    (was, to): (&str, &str),
) -> Result<Value, String> {
    let out = hc::sh(
        on,
        PYTHON,
        &[AGENTS_PY, "handoff", log, session, was, to],
        30,
    )
    .await?;
    if out.code == PYTHON_MISSING {
        return Err("python3 isn't installed there, so Sheepy can't read the conversation".into());
    }
    agents_answer("handoff", on, &out, "couldn't read the conversation")
}

/// Whether `s` is a stamp agents.py gives a version: 16 lowercase hex digits.
fn is_stamp(s: &str) -> bool {
    s.len() == 16
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// What was last logged of each agents.py call that failed ("agents.py
/// discover on vps"), until it answers again. Sessions are looked for every
/// few seconds, and the log is kept to 2 MB.
static LAST_FAILURES: Mutex<std::collections::BTreeMap<String, String>> =
    Mutex::new(std::collections::BTreeMap::new());

/// agents.py `what`'s JSON answer on `on`, or why it gave none: the last
/// line of what it said (a traceback's error), or `otherwise`. All it said
/// is logged, so a crash's traceback is kept, once: again only when it
/// changes, or after an answer.
fn agents_answer(
    what: &str,
    on: Option<&str>,
    out: &hc::Out,
    otherwise: &str,
) -> Result<Value, String> {
    let call = format!("agents.py {what} on {}", on.unwrap_or("this computer"));
    let mut failures = LAST_FAILURES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Ok(answer) = serde_json::from_str(out.stdout.trim()) else {
        let said = out.stderr.trim();
        let words = if said.is_empty() { otherwise } else { said };
        if failures.get(&call).map(String::as_str) == Some(words) {
            log::debug!("{call}: as before");
        } else {
            log::warn!("{call}: {words}");
            failures.insert(call, words.to_string());
        }
        return Err(said.lines().last().unwrap_or(otherwise).to_string());
    };
    failures.remove(&call);
    Ok(answer)
}

/// src/agents.py: finding a running agent's log and its model, and
/// discovering sessions Sheepy didn't start; then each agent's part of it
/// (agents/<agent>/find.py), and agents/find.py, which starts it. Run with python3 on the
/// agent's machine (isolated, `-I`: nothing imported from the folder it's
/// run in); without one that runs Python, exit 127 as a shell's for a
/// program it can't find, told from agents.py failing (1). A python3 that
/// can't run a line of Python (macOS's stand-in without the Command Line
/// Tools, which asks for them and fails) counts as none.
pub(crate) const AGENTS_PY: &str = concat!(
    include_str!("agents.py"),
    include_str!("agents/claude/find.py"),
    include_str!("agents/claude/agents.py"),
    include_str!("agents/codex/find.py"),
    include_str!("agents/kiro/find.py"),
    include_str!("agents/find.py"),
);
const PYTHON_MISSING: i32 = 127;
const PYTHON: &str = r#"command -v python3 >/dev/null 2>&1 || exit 127
python3 -I -c pass >/dev/null 2>&1 || exit 127
py=$1; shift; exec python3 -I -c "$py" "$@""#;

/// For each Claude Code process under the pids given (as LOCATE finds them):
/// the model and effort of its session's latest reply, and when it was.
/// Claude Code logs both on every reply (`requestedModel`, `effort`); before
/// the first one there's nothing to show.
const MODELS: &str = r#"
tree=$(ps -e -o pid= -o ppid=)
for root in "$@"; do
  desc=$(printf '%s\n' "$tree" | awk -v root="$root" '
    { kids[$2] = kids[$2] " " $1 }
    END { q = root; for (d = 0; d < 4 && q != ""; d++) { n = split(q, a, " "); q = "";
          for (i = 1; i <= n; i++) { print a[i]; q = q " " kids[a[i]] } } }' | tr '\n' ' ')
  for p in $desc; do
    f="$HOME/.claude/sessions/$p.json"
    [ -f "$f" ] || continue
    id=$(sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' "$f")
    [ -n "$id" ] || continue
    log=$(ls -t "$HOME"/.claude/projects/*/"$id".jsonl 2>/dev/null | head -1)
    line=""
    [ -n "$log" ] && line=$(tail -c 3000000 "$log" | grep '"requestedModel"' | tail -1)
    m=$(printf '%s' "$line" | grep -o '"requestedModel":"[^"]*"' | tail -1 | cut -d'"' -f4)
    e=$(printf '%s' "$line" | grep -o '"effort":"[^"]*"' | tail -1 | cut -d'"' -f4)
    t=$(printf '%s' "$line" | grep -o '"timestamp":"[^"]*"' | tail -1 | cut -d'"' -f4)
    printf '%s\t%s\t%s\t%s\n' "$root" "$m" "$e" "$t"
    break
  done
done"#;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModelOf {
    pub pid: u64,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub at: Option<String>,
}

pub async fn models(on: Option<&str>, pids: &[u64]) -> Result<Vec<ModelOf>, String> {
    if pids.is_empty() {
        return Ok(vec![]);
    }
    let args: Vec<String> = pids.iter().map(u64::to_string).collect();
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::sh(on, MODELS, &refs, 30).await?;
    let mut found = parse_models(&out.stdout);
    // The ones that aren't Claude Code (no model found): Codex, maybe.
    let rest: Vec<String> = found
        .iter()
        .filter(|m| m.model.is_none())
        .map(|m| m.pid.to_string())
        .chain(
            pids.iter()
                .filter(|p| !found.iter().any(|m| m.pid == **p))
                .map(u64::to_string),
        )
        .collect();
    if !rest.is_empty() {
        let mut args: Vec<&str> = vec![AGENTS_PY, "models"];
        args.extend(rest.iter().map(String::as_str));
        if let Ok(out) = hc::sh(on, PYTHON, &args, 30).await {
            for m in parse_models(&out.stdout) {
                found.retain(|f| f.pid != m.pid);
                found.push(m);
            }
        }
    }
    Ok(found)
}

pub fn parse_models(text: &str) -> Vec<ModelOf> {
    let some = |s: Option<&str>| s.map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    text.lines()
        .filter_map(|l| {
            let mut p = l.split('\t');
            let pid = p.next()?.trim().parse().ok()?;
            Some(ModelOf {
                pid,
                model: some(p.next()),
                effort: some(p.next()),
                at: some(p.next()),
            })
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct SubAgent {
    pub id: String,
    pub file: String,
    pub size: u64,
    pub mtime: u64,
    pub meta: Value,
}

pub async fn subagents(on: Option<&str>, file: &str) -> Result<Vec<SubAgent>, String> {
    let out = hc::sh(on, SUBAGENTS, &[file], 30).await?;
    Ok(parse_subagents(&out.stdout))
}

pub fn parse_subagents(text: &str) -> Vec<SubAgent> {
    let mut list: Vec<SubAgent> = text
        .lines()
        .filter_map(|l| {
            let mut p = l.splitn(5, '\t');
            let id = p.next()?.to_string();
            let file = p.next()?.to_string();
            let size = p.next()?.parse().unwrap_or(0);
            let mtime = p.next()?.parse().unwrap_or(0);
            let meta = serde_json::from_str(p.next().unwrap_or("{}")).unwrap_or(json!({}));
            Some(SubAgent {
                id,
                file,
                size,
                mtime,
                meta,
            })
        })
        .collect();
    list.sort_by_key(|s| s.mtime);
    list
}

/// A page of a log, [from, to), without its bookkeeping lines.
pub async fn page(on: Option<&str>, file: &str, from: u64, to: u64) -> Result<Value, String> {
    let (f, t) = (from.to_string(), to.to_string());
    search(on, &["page", "--file", file, "--from", &f, "--to", &t], 120)
        .await?
        .ok_or_else(|| {
            "Reading earlier history needs encontra on that machine (github.com/aseghehey/encontra)"
                .into()
        })
}

/// Where a record starts in a Claude Code log: the byte offset of the first
/// line whose record is `uuid` (not one naming it as a parent), or None when
/// it isn't there or the log is gone. A fork's log begins at its parent's
/// last compaction with a record copied from the parent's log: its offset
/// there is where the fork's own history joins its parent's.
const LINE_OF: &str = r#"[ -f "$1" ] || exit 0
LC_ALL=C grep -b -m1 -F "\"uuid\":\"$2\"" "$1" | cut -d: -f1
exit 0"#;

/// A record's id (a uuid) and a log's path as Sheepy is given them; nothing
/// else is looked up.
pub fn line_of_ok(file: &str, uuid: &str) -> bool {
    (8..=64).contains(&uuid.len())
        && !uuid.starts_with('-')
        && uuid.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
        && file.starts_with('/')
        && file.ends_with(".jsonl")
        && !file.contains(['\n', '\0'])
}

pub async fn line_of(on: Option<&str>, file: &str, uuid: &str) -> Result<Option<u64>, String> {
    if !line_of_ok(file, uuid) {
        return Err("not a conversation's log and record".into());
    }
    let out = hc::sh(on, LINE_OF, &[file, uuid], 60).await?;
    Ok(out.stdout.trim().parse().ok())
}

/// encontra with `args` on `on` (query, sessions, rename, …).
pub async fn search_json(on: Option<&str>, args: Vec<String>) -> Result<Value, String> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    search(on, &args, 60).await?.ok_or_else(|| {
        "encontra isn't installed on that machine (github.com/aseghehey/encontra)".into()
    })
}

/// The logs being followed, by the id the window gave each.
#[derive(Default)]
pub struct Follows(pub Mutex<HashMap<String, JoinHandle<()>>>);

/// Reads `file` from its end, then follows it: "log" events carry
/// { id, lines: [{ at, line }], from, to, first, reset, truncated, error }.
/// `plain`: read the file itself, not through encontra, whose pages leave
/// out side-chain lines — every line of a sub-agent's own log is one.
pub fn follow<R: tauri::Runtime>(
    app: AppHandle<R>,
    follows: &Follows,
    id: String,
    on: Option<String>,
    file: String,
    plain: bool,
) {
    let task_id = id.clone();
    let handle = tauri::async_runtime::spawn(async move {
        // How long a conversation's first page took to read (not a helper's
        // events or a sub-agent's log, read as they are).
        let opened = std::sync::Mutex::new((!plain).then(crate::timing::Clock::new));
        let send = |v: Value| {
            if v.get("first").and_then(Value::as_bool) == Some(true)
                && let Some(mut clock) = opened.lock().ok().and_then(|mut c| c.take())
            {
                clock.step("read");
                let bytes = v["to"]
                    .as_u64()
                    .unwrap_or(0)
                    .saturating_sub(v["from"].as_u64().unwrap_or(0));
                log::info!("{task_id}: first page, {} KB", bytes / 1024);
                crate::timing::timed(&app, "open", on.as_deref(), &Ok::<(), String>(()), &clock);
            }
            let _ = app.emit("log", v);
        };
        read_log(&send, &task_id, on.as_deref(), &file, plain, Pace::LIVE).await
    });
    keep_following(follows, id, handle);
}

/// Keeps `handle` as the follow `id`, ending the one it replaces.
fn keep_following(follows: &Follows, id: String, handle: JoinHandle<()>) {
    if let Some(old) = follows.0.lock().unwrap().insert(id, handle) {
        old.abort();
    }
}

pub fn unfollow(follows: &Follows, id: &str) {
    if let Some(h) = follows.0.lock().unwrap().remove(id) {
        h.abort();
    }
}

/// How soon a follow reads again: a plain tail's wait between reads (and
/// for a file that isn't there yet), and the first wait before retrying a
/// read that failed, in seconds (it then backs off), waited by `rest`.
#[derive(Clone, Copy)]
struct Pace {
    poll: std::time::Duration,
    retry: u64,
    rest: fn(std::time::Duration) -> tokio::time::Sleep,
}

impl Pace {
    const LIVE: Pace = Pace {
        poll: std::time::Duration::from_secs(2),
        retry: 3,
        rest: tokio::time::sleep,
    };
}

/// `follow`'s reading: each event given to `send`.
async fn read_log(
    send: &impl Fn(Value),
    id: &str,
    on: Option<&str>,
    file: &str,
    plain: bool,
    pace: Pace,
) {
    // After an error, the first good read says so ("ok"), so the window
    // takes the error away even when there's nothing new to show.
    let failed = std::sync::atomic::AtomicBool::new(false);
    let emit = |v: Value| {
        if let Some(e) = v.get("error") {
            // Log the start of a failure, not each retry of it: a machine
            // that stays unreachable would otherwise log every few seconds.
            if !failed.swap(true, std::sync::atomic::Ordering::Relaxed) {
                log::warn!("reading {}: {}", id, e);
            }
        } else {
            failed.store(false, std::sync::atomic::Ordering::Relaxed);
        }
        send(v);
    };
    let ok = || {
        if failed.load(std::sync::atomic::Ordering::Relaxed) {
            emit(json!({ "id": id, "ok": true }));
        }
    };
    if plain {
        return plain_tail(&emit, id, on, file, pace).await;
    }
    let tail = TAIL_BYTES.to_string();
    let mut backoff = Backoff::new(pace.retry);
    loop {
        // The end of the log first.
        let first = match search(on, &["page", "--file", file, "--tail", &tail], 120).await {
            Ok(Some(p)) if p.get("lines").is_some() => p,
            Ok(Some(p)) => {
                emit(
                    json!({ "id": id, "error": p.get("error").cloned().unwrap_or(json!("can't read the log")) }),
                );
                (pace.rest)(backoff.next_wait()).await;
                continue;
            }
            Ok(None) => return plain_tail(&emit, id, on, file, pace).await,
            Err(e) => {
                emit(json!({ "id": id, "error": e }));
                (pace.rest)(backoff.next_wait()).await;
                continue;
            }
        };
        backoff.reset();
        let mut offset = first["to"].as_u64().unwrap_or(0);
        emit(json!({
            "id": id, "first": true, "lines": first["lines"], "from": first["from"], "to": offset,
            "truncated": first["from"].as_u64().unwrap_or(0) > 0,
        }));
        // Then whatever is written next, as soon as it is.
        loop {
            let from = offset.to_string();
            match search(
                on,
                &["follow", "--file", file, "--from", &from, "--wait", "20"],
                45,
            )
            .await
            {
                Ok(Some(f)) if f.get("reset").and_then(Value::as_bool) == Some(true) => {
                    emit(json!({ "id": id, "reset": true }));
                    break;
                }
                Ok(Some(f)) if f.get("lines").is_some() => {
                    ok();
                    backoff.reset();
                    let to = f["to"].as_u64().unwrap_or(offset);
                    if f["lines"].as_array().is_some_and(|l| !l.is_empty()) {
                        emit(json!({ "id": id, "lines": f["lines"], "from": offset, "to": to }));
                    }
                    offset = to;
                }
                Ok(other) => {
                    let e = other
                        .and_then(|f| f.get("error").cloned())
                        .unwrap_or(json!("can't follow the log"));
                    emit(json!({ "id": id, "error": e }));
                    (pace.rest)(backoff.next_wait()).await;
                }
                Err(e) => {
                    emit(json!({ "id": id, "error": e }));
                    (pace.rest)(backoff.next_wait()).await;
                }
            }
        }
    }
}

/// How long a follow waits before it retries a failed read: doubles from
/// `first` up to `CAP`, and starts over after a read that works. A machine
/// that stays unreachable is then tried about once a minute, not every few seconds.
struct Backoff {
    first: u64,
    next: u64,
}

impl Backoff {
    const CAP: u64 = 60;

    fn new(first: u64) -> Self {
        Backoff { first, next: first }
    }

    /// The wait for the next retry; the one after it is twice as long, up to the cap.
    fn next_wait(&mut self) -> std::time::Duration {
        let wait = self.next;
        self.next = (self.next * 2).min(Self::CAP);
        std::time::Duration::from_secs(wait)
    }

    fn reset(&mut self) {
        self.next = self.first;
    }
}

/// Without encontra: the last few megabytes, then new bytes every two seconds.
async fn plain_tail(emit: &impl Fn(Value), id: &str, on: Option<&str>, file: &str, pace: Pace) {
    const START: u64 = 4 * 1024 * 1024;
    let size = |out: &hc::Out| out.stdout.trim().parse::<u64>().unwrap_or(0);
    // A file that isn't there yet (a session's helper starting) is waited for.
    let out = loop {
        match hc::sh(on, r#"wc -c < "$1""#, &[file], 30).await {
            Ok(out) if out.ok() => break out,
            Ok(_) | Err(_) => tokio::time::sleep(pace.poll).await,
        }
    };
    let mut offset = size(&out).saturating_sub(START);
    let mut first = true;
    let mut failed = false;
    loop {
        let from = (offset + 1).to_string();
        match hc::sh(on, r#"tail -c "+$2" "$1""#, &[file, &from], 30).await {
            Ok(out) if out.ok() => {
                let (lines, next) = split_lines(&out.stdout, offset, first && offset > 0);
                if failed && !first && lines.is_empty() {
                    emit(json!({ "id": id, "ok": true }));
                }
                failed = false;
                if first || !lines.is_empty() {
                    emit(
                        json!({ "id": id, "first": first, "lines": lines, "from": offset, "to": next, "truncated": first && offset > 0 }),
                    );
                }
                first = false;
                offset = next;
            }
            Ok(out) => {
                failed = true;
                emit(json!({ "id": id, "error": out.stderr.trim() }))
            }
            Err(e) => {
                failed = true;
                emit(json!({ "id": id, "error": e }))
            }
        }
        tokio::time::sleep(pace.poll).await;
    }
}

/// Complete lines in `text` (read from byte `offset`), each with the offset it
/// starts at, and where the next read starts (after the last complete line).
/// `skip_first`: the read began mid-line.
pub fn split_lines(text: &str, offset: u64, skip_first: bool) -> (Vec<Value>, u64) {
    let Some(cut) = text.rfind('\n') else {
        return (vec![], offset);
    };
    let mut at = offset;
    let mut out = vec![];
    for (i, line) in text[..cut].split('\n').enumerate() {
        let start = at;
        at += line.len() as u64 + 1;
        if i == 0 && skip_first {
            continue;
        }
        if !line.is_empty() {
            out.push(json!({ "at": start, "line": line }));
        }
    }
    (out, at)
}

#[cfg(test)]
pub(crate) mod tests {
    #[test]
    fn line_of_takes_a_record_id_and_a_log_only() {
        let log = "/h/.claude/projects/-srv-shop/p1.jsonl";
        assert!(line_of_ok(log, "7f9ef299-73c1-4fbf-9953-a99535349db0"));
        assert!(!line_of_ok(log, "-rf"));
        assert!(!line_of_ok(log, "short"));
        assert!(!line_of_ok(log, "7f9ef299\"; rm -rf ~"));
        assert!(!line_of_ok(log, &"a".repeat(65)));
        assert!(!line_of_ok("relative/p1.jsonl", "7f9ef299-73c1"));
        assert!(!line_of_ok("/etc/passwd", "7f9ef299-73c1"));
        assert!(!line_of_ok("/h/a\n.jsonl", "7f9ef299-73c1"));
    }

    #[tokio::test]
    async fn line_of_finds_where_a_record_starts() {
        let dir = crate::hc::fake::Home::new();
        let log = dir.join("parent.jsonl");
        let a = r#"{"type":"user","uuid":"aaaa1111-0000","parentUuid":null}"#;
        // Names the record as its parent first: not the record.
        let b = r#"{"type":"assistant","parentUuid":"bbbb2222-0000","uuid":"cccc3333-0000"}"#;
        let c = r#"{"type":"system","subtype":"compact_boundary","logicalParentUuid":"cccc3333-0000","uuid":"bbbb2222-0000"}"#;
        std::fs::write(&log, format!("{a}\n{b}\n{c}\n{c}\n")).unwrap();
        let file = log.to_str().unwrap();
        assert_eq!(line_of(None, file, "aaaa1111-0000").await.unwrap(), Some(0));
        let at = (a.len() + 1 + b.len() + 1) as u64;
        assert_eq!(
            line_of(None, file, "bbbb2222-0000").await.unwrap(),
            Some(at),
            "the first line that is it"
        );
        assert_eq!(line_of(None, file, "dddd4444-0000").await.unwrap(), None);
        let gone = dir.join("gone.jsonl");
        assert_eq!(
            line_of(None, gone.to_str().unwrap(), "aaaa1111-0000")
                .await
                .unwrap(),
            None
        );
        assert!(line_of(None, file, "--help").await.is_err());
    }

    use super::*;

    /// agents.py may be run in any folder: none of that folder's modules
    /// is imported in its place.
    #[test]
    fn agents_py_never_imports_the_folders_modules() {
        let _home = crate::hc::fake::Home::new();
        let dir = crate::hc::fake::Folder::new();
        dir.write(
            "json.py",
            "raise SystemExit(\"the folder's json.py ran\")\n",
        );
        let out = crate::hc::fake::command("sh")
            .args([
                "-c",
                super::PYTHON,
                "sh",
                "import json, sys; sys.stdout.write(json.dumps('ok'))",
            ])
            .current_dir(&dir)
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stderr), "");
        assert_eq!(String::from_utf8_lossy(&out.stdout), "\"ok\"");
    }

    #[test]
    fn retries_back_off_to_a_cap_and_start_over_after_a_good_read() {
        let mut b = Backoff::new(3);
        let waits: Vec<u64> = (0..7).map(|_| b.next_wait().as_secs()).collect();
        assert_eq!(waits, vec![3, 6, 12, 24, 48, 60, 60]);
        b.reset();
        assert_eq!(b.next_wait().as_secs(), 3);
    }

    #[tokio::test]
    async fn the_codex_helper_runs_and_finds_nothing_without_codex() {
        let _home = crate::hc::fake::Home::new();
        // No such process: no model lines, and locating finds nothing.
        let out = hc::sh(None, PYTHON, &[AGENTS_PY, "models", "999999"], 30)
            .await
            .unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert_eq!(out.stdout, "");
        let out = hc::sh(None, PYTHON, &[AGENTS_PY, "locate", "999999"], 30)
            .await
            .unwrap();
        assert_eq!(out.code, 1, "{}", out.stderr);
    }

    /// agents.py's Codex task list from a Codex state database made in a
    /// temporary home: named tasks newest first, without archived ones or
    /// Codex's own helpers, a name from the title when it has none.
    #[test]
    fn codex_tasks_come_from_codex_own_list() {
        use crate::hc::fake::command;
        let home = crate::hc::fake::Home::new();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let make = r#"
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("create table threads (id text primary key, rollout_path text, updated_at integer, updated_at_ms integer, recency_at_ms integer, source text, cwd text, title text, name text, archived integer, first_user_message text, model text, reasoning_effort text)")
rows = [
  ("t-old", "/r/old.jsonl", 100, 100000, 100000, "cli", "/srv/a", "Old task", None, 0, "do the old thing", "m", "low"),
  ("t-new", "/r/new.jsonl", 300, 300000, 300500, "cli", "/srv/b", "Ignored title", "Run Rust tests", 0, "run them", "m", "high"),
  ("t-arch", "/r/arch.jsonl", 400, 400000, 400000, "cli", "/srv/c", "Archived", None, 1, "", "m", None),
  ("t-help", "/r/help.jsonl", 500, 500000, 500000, '{"subagent":{"other":"guardian"}}', "/srv/b", "Guardian review", None, 0, "", "m", None),
]
con.executemany("insert into threads values (?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
con.commit()
"#;
        let made = command("python3")
            .args([
                "-c",
                make,
                home.join(".codex/state_5.sqlite").to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(made.success());
        let out = command("python3")
            .args(["-c", AGENTS_PY, "saved", "codex"])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        let tasks = v["sessions"].as_array().unwrap();
        let got: Vec<(&str, &str, i64)> = tasks
            .iter()
            .map(|t| {
                (
                    t["session"].as_str().unwrap(),
                    t["name"].as_str().unwrap(),
                    t["last_ts"].as_i64().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                ("t-new", "Run Rust tests", 300500),
                ("t-old", "Old task", 100000)
            ]
        );
        assert_eq!(tasks[0]["agent"], "codex");
        assert_eq!(tasks[0]["project"], "/srv/b");
        assert_eq!(tasks[0]["file"], "/r/new.jsonl");
        assert!(tasks[0]["live"].is_null());
    }

    /// Where Codex's database can't be read (an old SQLite, here a file that
    /// isn't one), its tasks come from its session index and session files:
    /// named ones by their latest name, unnamed ones too, never its helpers.
    #[test]
    fn codex_tasks_without_its_database() {
        let home = crate::hc::fake::Home::new();
        let day = home.join(".codex/sessions/2026/12/03");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(home.join(".codex/state_5.sqlite"), "not a database").unwrap();
        let ids = [
            "01a20000-0000-7000-8000-000000000001",
            "01a20000-0000-7000-8000-000000000002",
            "01a20000-0000-7000-8000-000000000003",
        ];
        let meta = |id: &str, source: &str| {
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\",\"cwd\":\"/srv/{id}\",\"source\":{source}}}}}\n"
            )
        };
        std::fs::write(
            day.join(format!("rollout-a-{}.jsonl", ids[0])),
            meta(ids[0], "\"cli\""),
        )
        .unwrap();
        std::fs::write(
            day.join(format!("rollout-b-{}.jsonl", ids[1])),
            meta(ids[1], "{\"subagent\":\"guardian\"}"),
        )
        .unwrap();
        std::fs::write(
            day.join(format!("rollout-c-{}.jsonl", ids[2])),
            meta(ids[2], "\"cli\""),
        )
        .unwrap();
        std::fs::write(
            home.join(".codex/session_index.jsonl"),
            format!(
                "{{\"id\":\"{a}\",\"thread_name\":\"First name\",\"updated_at\":\"2030-01-01T00:00:00.5Z\"}}\n{{\"id\":\"{a}\",\"thread_name\":\"Run Rust tests\",\"updated_at\":\"2030-01-02T00:00:00.123456789Z\"}}\n{{\"id\":\"{b}\",\"thread_name\":\"Guardian review\"}}\n",
                a = ids[0],
                b = ids[1]
            ),
        )
        .unwrap();
        let out = crate::hc::fake::command("python3")
            .args(["-c", AGENTS_PY, "saved", "codex"])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        let tasks = v["sessions"].as_array().unwrap();
        assert_eq!(tasks.len(), 2, "{tasks:?}");
        assert_eq!(tasks[0]["session"], ids[0]);
        assert_eq!(tasks[0]["name"], "Run Rust tests");
        assert_eq!(tasks[0]["last_ts"], 1893542400000i64);
        assert_eq!(tasks[0]["project"], format!("/srv/{}", ids[0]));
        assert_eq!(tasks[1]["session"], ids[2]);
        assert!(tasks[1]["name"].is_null());
        assert_eq!(tasks[1]["first"], "Untitled task");
    }

    /// Running Codex sessions get Codex's names: from its database, or from
    /// its session index where an older Codex has no database.
    #[test]
    fn codex_names_fall_back_to_its_session_index() {
        let home = crate::hc::fake::Home::new();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex/session_index.jsonl"),
            "{\"id\":\"t-1\",\"thread_name\":\"Review the test plan\"}\nnot json\n{\"id\":\"t-2\"}\n",
        )
        .unwrap();
        let call = "import json,sys\ng={'__name__':'agents'}\nexec(sys.argv[1],g)\nprint(json.dumps(g['codex_names']()))";
        let out = crate::hc::fake::command("python3")
            .args(["-c", call, AGENTS_PY])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            r#"{"t-1": "Review the test plan"}"#
        );
    }

    #[test]
    fn a_home_without_codex_has_no_tasks() {
        let _home = crate::hc::fake::Home::new();
        let out = crate::hc::fake::command("python3")
            .args(["-c", AGENTS_PY, "saved", "codex"])
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            r#"{"sessions": []}"#
        );
    }

    #[test]
    fn models_read_from_the_script() {
        let got = parse_models(
            "101\tglobal.anthropic.claude-opus-5-5\thigh\t2026-11-25T14:19:49.117Z\n202\t\t\t\nnot a pid\tx\n",
        );
        assert_eq!(got.len(), 2);
        assert_eq!(
            got[0],
            ModelOf {
                pid: 101,
                model: Some("global.anthropic.claude-opus-5-5".into()),
                effort: Some("high".into()),
                at: Some("2026-11-25T14:19:49.117Z".into())
            }
        );
        assert_eq!(
            got[1],
            ModelOf {
                pid: 202,
                model: None,
                effort: None,
                at: None
            }
        );
    }

    #[test]
    fn complete_lines_with_their_offsets() {
        let (lines, next) = split_lines("ab\ncdé\npartial", 10, false);
        assert_eq!(
            lines,
            vec![
                json!({"at": 10, "line": "ab"}),
                json!({"at": 13, "line": "cdé"})
            ]
        );
        assert_eq!(next, 10 + 3 + 5, "bytes, not characters: é is two");
    }

    #[test]
    fn a_read_from_mid_line_skips_that_line() {
        let (lines, next) = split_lines("tail of one\nnext\n", 100, true);
        assert_eq!(lines, vec![json!({"at": 112, "line": "next"})]);
        assert_eq!(next, 117);
    }

    #[test]
    fn nothing_complete_yet() {
        assert_eq!(split_lines("no newline", 5, false), (vec![], 5));
        assert_eq!(split_lines("", 5, false), (vec![], 5));
    }

    #[test]
    fn subagent_rows() {
        let text = "a1\t/p/s/subagents/agent-a1.jsonl\t120\t1700000002\t{\"description\":\"Inventory\",\"finished\":true}\n\
                    b2\t/p/s/subagents/agent-b2.jsonl\t9\t1700000001\t{}\n\
                    broken line\n";
        let list = parse_subagents(text);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "b2", "oldest first");
        assert_eq!(list[1].meta["description"], "Inventory");
        assert_eq!(list[1].size, 120);
    }

    #[tokio::test]
    async fn locating_finds_nothing_for_a_process_without_a_session() {
        // A process this test started has no Claude Code session file (nor
        // has any other: the home is empty).
        let _home = crate::hc::fake::Home::new();
        let process = Running::start();
        let found = locate("local", process.pid().into()).await.unwrap();
        assert_eq!(found, None);
    }

    /// The pid of a process that has ended: none runs with it now.
    fn ended_pid() -> u32 {
        let mut child = crate::hc::fake::command("true").spawn().unwrap();
        child.wait().unwrap();
        child.id()
    }

    /// A process of this test's own, running until dropped, for a session's
    /// record to name: the harness's `ps` lists only what the test started,
    /// not the test's own process.
    struct Running(std::process::Child);

    impl Running {
        fn start() -> Running {
            Running(crate::hc::fake::command("sleep").arg("60").spawn().unwrap())
        }

        fn pid(&self) -> u32 {
            self.0.id()
        }
    }

    impl Drop for Running {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Claude Code's records as they are while sessions start and end: one
    /// being written, one of a session that ended, one that isn't a record,
    /// and a running session whose log went between listing and reading it
    /// (Claude Code deletes old logs; here a link to nothing, which reads
    /// the same). The running sessions are listed all the same, the one
    /// whose log went without a log.
    #[tokio::test]
    async fn records_half_written_or_gone_leave_the_running_sessions_listed() {
        let home = crate::hc::fake::Home::new();
        let session = Running::start();
        let me = session.pid();
        let kept = "00000000-0000-4000-8000-000000000011";
        let lost = "00000000-0000-4000-8000-000000000012";
        let record = |sid: &str, pid: u32| {
            format!(r#"{{"pid":{pid},"sessionId":"{sid}","cwd":"/w","kind":"interactive"}}"#)
        };
        home.write(&format!(".claude/sessions/{me}.json"), &record(kept, me));
        home.write(".claude/sessions/2.json", &record(lost, me));
        home.write(".claude/sessions/3.json", r#"{"pid": 12"#);
        home.write(".claude/sessions/4.json", "[1]");
        let ended = ended_pid();
        home.write(
            &format!(".claude/sessions/{ended}.json"),
            &record("00000000-0000-4000-8000-000000000013", ended),
        );
        let log = home.write(&format!(".claude/projects/-w/{kept}.jsonl"), "{}\n");
        std::os::unix::fs::symlink(
            home.join("deleted.jsonl"),
            home.join(format!(".claude/projects/-w/{lost}.jsonl")),
        )
        .unwrap();

        let found = discover(None).await.unwrap();
        assert_eq!(found.get("note"), None, "{found}");
        let mut got: Vec<(&str, &Value)> = found["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["agent"] == "claude")
            .map(|s| (s["session"].as_str().unwrap(), &s["log"]))
            .collect();
        got.sort_by_key(|(session, _)| *session);
        assert_eq!(
            got,
            [(kept, &json!(log.to_str().unwrap())), (lost, &Value::Null)]
        );
    }

    /// On a machine, its sessions come from its own records (the stand-in
    /// machine runs here, so a process this test started runs there too); a
    /// machine that can't be reached says why, which the window takes as
    /// nothing new.
    #[tokio::test]
    async fn sessions_on_a_machine_are_its_own_and_one_out_of_reach_says_why() {
        let _home = crate::hc::fake::Home::new();
        let herdr = crate::hc::fake::Herdr::machine("");
        let session = Running::start();
        let me = session.pid();
        let sid = "00000000-0000-4000-8000-000000000014";
        let record = herdr.home().join(format!(".claude/sessions/{me}.json"));
        std::fs::create_dir_all(record.parent().unwrap()).unwrap();
        std::fs::write(
            &record,
            format!(r#"{{"pid":{me},"sessionId":"{sid}","cwd":"/w"}}"#),
        )
        .unwrap();

        let found = discover(Some("vps")).await.unwrap();
        let sessions = found["sessions"].as_array().unwrap();
        let claude: Vec<_> = sessions.iter().filter(|s| s["agent"] == "claude").collect();
        assert_eq!(claude.len(), 1, "{found}");
        assert_eq!(
            (&claude[0]["session"], &claude[0]["pid"], &claude[0]["log"]),
            (&json!(sid), &json!(me), &Value::Null)
        );

        herdr.drop_at(herdr.calls().len());
        let away = discover(Some("vps")).await.unwrap_err();
        assert!(
            away.starts_with(
                "vps is unreachable: cannot reach vps: ssh: connect to host vps port 22"
            ),
            "{away}"
        );
    }

    /// A Codex running here as `codex …` with `args` after it (a stand-in:
    /// python3 named codex, sleeping), ended when dropped. Its script has no
    /// space: ps joins the words with spaces, and `-c`'s value is one word
    /// to agents.py, as it is to Codex.
    struct Codex(std::process::Child);

    impl Codex {
        fn start(args: &[&str]) -> Codex {
            use std::os::unix::process::CommandExt;
            let child = crate::hc::fake::command("python3")
                .arg0("codex")
                .args(["-c", "__import__('time').sleep(60)"])
                .args(args)
                .spawn()
                .unwrap();
            Codex(child)
        }

        fn pid(&self) -> String {
            self.0.id().to_string()
        }
    }

    impl Drop for Codex {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Codex's logs as they are while it archives some (it moves them out of
    /// sessions/) or writes a new one: a resumed session's newest log that's
    /// there is found though an older copy went, and a log whose first line
    /// isn't a session's record is passed over, not a crash.
    #[tokio::test]
    async fn codex_logs_gone_or_odd_are_passed_over() {
        let home = crate::hc::fake::Home::new();
        let tid = "01a20000-0000-7000-8000-000000000010";
        let day = ".codex/sessions/2026/12/18";
        let log = home.write(
            &format!("{day}/rollout-2026-12-18T10-00-00-{tid}.jsonl"),
            &format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{tid}\"}}}}\n"),
        );
        std::os::unix::fs::symlink(
            home.join("archived.jsonl"),
            home.join(format!("{day}/rollout-2026-12-17T10-00-00-{tid}.jsonl")),
        )
        .unwrap();
        let resumed = Codex::start(&["resume", tid]);
        let found = locate("local", resumed.0.id() as u64).await.unwrap();
        assert_eq!(found.as_deref(), log.to_str());

        home.write(
            &format!(
                "{day}/rollout-2026-12-18T11-00-00-01a20000-0000-7000-8000-000000000011.jsonl"
            ),
            "{\"type\":\"session_meta\",\"payload\":\"not a record\"}\n",
        );
        let new = Codex::start(&[]);
        let out = hc::sh(None, PYTHON, &[AGENTS_PY, "locate", &new.pid()], 30)
            .await
            .unwrap();
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (1, "", "")
        );
    }

    use crate::hc::fake;
    use crate::hc::fake::answer::{Answer, Exec, Kind};
    use std::cell::RefCell;
    use std::path::Path;

    /// The call herdr-core gets to run `script` on vps, `args` as its $1…
    fn on_vps(timeout: u64, script: &str, args: &[&str]) -> Vec<String> {
        let t = timeout.to_string();
        let mut argv = vec!["exec", "--json", "--on", "vps", "--timeout", &t, "--"];
        argv.extend(["sh", "-c", script, "sh"]);
        argv.extend(args);
        argv.into_iter().map(String::from).collect()
    }

    /// A stand-in that gives its calls `answers` in turn, the last one to
    /// every call after.
    fn answering_in_turn(answers: &[Answer]) -> fake::Herdr {
        let mut script = String::from(
            "n=$(( $(cat \"$HERDR_STAND_IN/n\" 2>/dev/null || echo 0) + 1 )); echo \"$n\" > \"$HERDR_STAND_IN/n\"\ncase $n in\n",
        );
        for (i, a) in answers.iter().enumerate() {
            let pattern = if i + 1 == answers.len() {
                "*".to_string()
            } else {
                (i + 1).to_string()
            };
            script.push_str(&format!("  {pattern}) {} ;;\n", a.script()));
        }
        script.push_str("esac");
        fake::Herdr::new(&script)
    }

    /// encontra on the stand-in machine whose home is `home`: it notes each
    /// call's arguments in ~/encontra.calls and gives `answers` in turn,
    /// each (stdout, stderr, exit code); then a follow with nothing new.
    fn encontra_at(home: &Path, place: &str, answers: &[(&str, &str, i32)]) {
        let dir = home.join("answers");
        std::fs::create_dir_all(&dir).unwrap();
        for (n, (out, err, code)) in answers.iter().enumerate() {
            std::fs::write(dir.join(format!("{}", n + 1)), out).unwrap();
            std::fs::write(dir.join(format!("{}.err", n + 1)), err).unwrap();
            std::fs::write(dir.join(format!("{}.code", n + 1)), code.to_string()).unwrap();
        }
        let program = home.join(place);
        std::fs::create_dir_all(program.parent().unwrap()).unwrap();
        fake::write_program(
            &program,
            &format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/encontra.calls"
n=$(( $(cat "$HOME/answered" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$HOME/answered"
f="$HOME/answers/$n"
[ -f "$f" ] || {{ echo '{NOTHING_NEW}'; exit 0; }}
cat "$f"; cat "$f.err" >&2; exit "$(cat "$f.code")""#
            ),
        );
    }

    fn encontra(home: &Path, answers: &[(&str, &str, i32)]) {
        encontra_at(home, ".local/bin/encontra", answers)
    }

    /// encontra follow's answer when nothing was written while it waited.
    const NOTHING_NEW: &str = r#"{"from":0,"to":0,"size":0,"lines":[],"reset":false}"#;

    fn encontra_calls(home: &Path) -> Vec<String> {
        std::fs::read_to_string(home.join("encontra.calls"))
            .unwrap_or_default()
            .lines()
            .map(String::from)
            .collect()
    }

    /// A follow's pace in tests: no waits between reads or retries.
    const NOW: Pace = Pace {
        poll: std::time::Duration::ZERO,
        retry: 0,
        rest: tokio::time::sleep,
    };

    thread_local! {
        /// The retry waits a follow asked for on this thread, in seconds.
        static WAITS: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
    }

    /// A retry's wait, noted and not waited.
    fn noted(wait: std::time::Duration) -> tokio::time::Sleep {
        WAITS.with(|w| w.borrow_mut().push(wait.as_secs()));
        tokio::time::sleep(std::time::Duration::ZERO)
    }

    /// The app's own pace really waits: the tests' doesn't.
    #[tokio::test]
    async fn the_live_pace_waits_as_long_as_its_told() {
        let three = std::time::Duration::from_secs(3);
        let before = tokio::time::Instant::now();
        let deadline = (Pace::LIVE.rest)(three).deadline();
        let after = tokio::time::Instant::now();
        // Three seconds from when it was asked: between the two clocks
        // read around it, however long the computer took in between.
        assert!(
            before + three <= deadline && deadline <= after + three,
            "{:?} after asking",
            deadline - before
        );
        assert_eq!(Pace::LIVE.poll, std::time::Duration::from_secs(2));
        assert_eq!(Pace::LIVE.retry, 3);
    }

    #[tokio::test]
    async fn retries_wait_less_again_after_a_read_that_works() {
        let herdr = fake::Herdr::machine("");
        let busy = ("", "encontra: busy\n", 2);
        // encontra's own error, as JSON: a wait after it too.
        let gone = (r#"{"error":"no such file"}"#, "", 1);
        encontra(
            &herdr.home(),
            &[
                gone,
                busy,
                (
                    r#"{"from":0,"to":10,"size":10,"lines":[{"at":0,"line":"L1"}]}"#,
                    "",
                    0,
                ),
                gone,
                busy,
                (
                    r#"{"from":10,"to":10,"size":10,"lines":[],"reset":false}"#,
                    "",
                    0,
                ),
                busy,
            ],
        );
        let pace = Pace {
            retry: 3,
            rest: noted,
            ..NOW
        };
        let send = |_: Value| {};
        let reading = std::pin::pin!(read_log(
            &send,
            "t4",
            Some("vps"),
            "/srv/s.jsonl",
            false,
            pace
        ));
        let waits = || WAITS.with(|w| w.borrow().clone());
        // Until encontra is asked past its 7 answers (then nothing new,
        // without a wait): each answer's wait has been noted by then.
        let answered = || {
            std::fs::read_to_string(herdr.home().join("answered"))
                .ok()
                .and_then(|n| n.trim().parse::<u32>().ok())
                .unwrap_or(0)
        };
        until(reading, || answered() > 7).await;
        // Doubling from 3 s, and from 3 s again after the first page and
        // after a follow that worked.
        assert_eq!(waits(), [3, 6, 3, 6, 3]);
    }

    /// Runs `reading` (which never ends by itself) until `done` holds,
    /// checked after each step it takes; a minute at most.
    async fn until(
        mut reading: std::pin::Pin<&mut impl std::future::Future<Output = ()>>,
        done: impl Fn() -> bool,
    ) {
        let run = std::future::poll_fn(|cx| {
            if reading.as_mut().poll(cx).is_ready() {
                panic!("a follow ended");
            }
            if done() {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        });
        tokio::time::timeout(std::time::Duration::from_secs(60), run)
            .await
            .expect("the follow didn't get there");
    }

    #[tokio::test]
    async fn a_followed_log_is_read_from_its_end_then_as_it_grows_through_encontra() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        let file = "/srv/p/s1.jsonl";
        let gone =
            format!(r#"{{"error":"can't open {file}: No such file or directory (os error 2)"}}"#);
        // encontra's own answers (its page, follow and error shapes).
        encontra(
            &home,
            &[
                (
                    r#"{"from":55,"to":115,"size":115,"lines":[{"at":55,"line":"L2"}]}"#,
                    "",
                    0,
                ),
                (
                    r#"{"from":115,"to":170,"size":170,"lines":[{"at":115,"line":"L3"}],"reset":false}"#,
                    "",
                    0,
                ),
                (
                    r#"{"from":170,"to":170,"size":170,"lines":[],"reset":false}"#,
                    "",
                    0,
                ),
                (&gone, "", 1),
                ("", "encontra: lost the file\n", 2),
                (
                    r#"{"from":170,"to":170,"size":170,"lines":[],"reset":false}"#,
                    "",
                    0,
                ),
                (
                    r#"{"from":170,"to":170,"size":60,"lines":[],"reset":true}"#,
                    "",
                    0,
                ),
                ("", "encontra: busy\n", 2),
                (&gone, "", 1),
                (
                    r#"{"from":0,"to":60,"size":60,"lines":[{"at":0,"line":"L1"}]}"#,
                    "",
                    0,
                ),
            ],
        );
        let got = RefCell::new(Vec::<Value>::new());
        let send = |v: Value| got.borrow_mut().push(v);
        let reading = std::pin::pin!(read_log(&send, "t1", Some("vps"), file, false, NOW));
        until(reading, || got.borrow().len() >= 9).await;
        let error = json!(format!(
            "can't open {file}: No such file or directory (os error 2)"
        ));
        assert_eq!(
            got.take(),
            vec![
                json!({"id": "t1", "first": true, "lines": [{"at": 55, "line": "L2"}], "from": 55, "to": 115, "truncated": true}),
                json!({"id": "t1", "lines": [{"at": 115, "line": "L3"}], "from": 115, "to": 170}),
                json!({"id": "t1", "error": error}),
                json!({"id": "t1", "error": "encontra: lost the file"}),
                json!({"id": "t1", "ok": true}),
                json!({"id": "t1", "reset": true}),
                json!({"id": "t1", "error": "encontra: busy"}),
                json!({"id": "t1", "error": error}),
                json!({"id": "t1", "first": true, "lines": [{"at": 0, "line": "L1"}], "from": 0, "to": 60, "truncated": false}),
            ]
        );
        let page = format!("page --file {file} --tail 25165824");
        let follow = |from: u64| format!("follow --file {file} --from {from} --wait 20");
        assert_eq!(
            encontra_calls(&home)[..10],
            [
                page.clone(),
                follow(115),
                follow(170),
                follow(170),
                follow(170),
                follow(170),
                follow(170),
                page.clone(),
                page.clone(),
                page
            ]
        );
        // Each through herdr-core on the machine, encontra found by SEARCH.
        assert_eq!(
            herdr.calls()[..2],
            [
                on_vps(120, SEARCH, &["page", "--file", file, "--tail", "25165824"]),
                on_vps(
                    45,
                    SEARCH,
                    &["follow", "--file", file, "--from", "115", "--wait", "20"]
                ),
            ]
        );
    }

    #[tokio::test]
    async fn without_encontra_a_log_is_followed_with_a_plain_tail() {
        let herdr = fake::Herdr::machine("");
        let log = herdr.home().join("s1.jsonl");
        let file = log.to_str().unwrap().to_string();
        let got = RefCell::new(Vec::<Value>::new());
        let send = |v: Value| got.borrow_mut().push(v);
        let mut reading = std::pin::pin!(read_log(&send, "t2", Some("vps"), &file, false, NOW));
        // Not there yet (a session's helper starting): waited for.
        let size = on_vps(30, r#"wc -c < "$1""#, &[&file]);
        let size_asked = |n: usize| herdr.calls().iter().filter(|c| **c == size).count() >= n;
        until(reading.as_mut(), || size_asked(2)).await;
        assert_eq!(got.borrow().len(), 0);
        std::fs::write(&log, "one\ntwo\npart").unwrap();
        until(reading.as_mut(), || got.borrow().len() == 1).await;
        std::fs::OpenOptions::new()
            .append(true)
            .open(&log)
            .and_then(|mut f| std::io::Write::write_all(&mut f, b"ial\nthree\n"))
            .unwrap();
        until(reading.as_mut(), || got.borrow().len() == 2).await;
        std::fs::remove_file(&log).unwrap();
        // What the machine's tail says of a file that isn't there: its own
        // words, which Sheepy passes on (they differ between systems).
        let _home = fake::Home::new();
        let tail = fake::command("tail")
            .args(["-c", "+23", &file])
            .output()
            .unwrap();
        assert!(!tail.status.success());
        let gone = String::from_utf8_lossy(&tail.stderr).trim().to_string();
        until(reading.as_mut(), || got.borrow().len() == 3).await;
        // Back, no longer than where the reading was: nothing new, but "ok".
        std::fs::write(&log, "one\ntwo\npartial\nthree\n").unwrap();
        let ok = json!({"id": "t2", "ok": true});
        until(reading.as_mut(), || got.borrow().last() == Some(&ok)).await;
        // A read already under way when the file came back failed too: each
        // failed read says so, the same words each time.
        let mut events = got.take();
        events.dedup();
        assert_eq!(
            events,
            vec![
                json!({"id": "t2", "first": true, "lines": [{"at": 0, "line": "one"}, {"at": 4, "line": "two"}], "from": 0, "to": 8, "truncated": false}),
                json!({"id": "t2", "first": false, "lines": [{"at": 8, "line": "partial"}, {"at": 16, "line": "three"}], "from": 8, "to": 22, "truncated": false}),
                json!({"id": "t2", "error": gone}),
                json!({"id": "t2", "ok": true}),
            ]
        );
        // encontra was looked for once, then the file read itself.
        let calls = herdr.calls();
        assert_eq!(
            calls[..2],
            [
                on_vps(
                    120,
                    SEARCH,
                    &["page", "--file", &file, "--tail", "25165824"]
                ),
                size,
            ]
        );
        assert!(
            calls.contains(&on_vps(30, r#"tail -c "+$2" "$1""#, &[&file, "9"])),
            "{calls:?}"
        );
    }

    #[test]
    fn a_new_follow_of_an_id_ends_the_one_before_and_unfollowing_ends_it() {
        /// Says its name when the follow it's in ends.
        struct Ended(&'static str, std::sync::mpsc::Sender<&'static str>);
        impl Drop for Ended {
            fn drop(&mut self) {
                let _ = self.1.send(self.0);
            }
        }
        let (tx, ended) = std::sync::mpsc::channel();
        let follow = |name: &'static str| {
            let guard = Ended(name, tx.clone());
            tauri::async_runtime::spawn(async move {
                let _guard = guard;
                std::future::pending::<()>().await
            })
        };
        let wait = std::time::Duration::from_secs(30);
        let follows = Follows::default();
        keep_following(&follows, "t1".into(), follow("first"));
        keep_following(&follows, "t1".into(), follow("second"));
        assert_eq!(ended.recv_timeout(wait), Ok("first"));
        keep_following(&follows, "t2".into(), follow("other"));
        unfollow(&follows, "t1");
        assert_eq!(ended.recv_timeout(wait), Ok("second"));
        unfollow(&follows, "never followed");
        let left: Vec<String> = follows.0.lock().unwrap().keys().cloned().collect();
        assert_eq!(left, ["t2"]);
        assert_eq!(
            ended.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Empty),
            "the other follow goes on"
        );
    }

    #[tokio::test]
    async fn pages_and_searches_go_to_encontra_on_the_machine() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        let file = "/srv/p/s1.jsonl";
        assert_eq!(
            page(Some("vps"), file, 0, 115).await.unwrap_err(),
            "Reading earlier history needs encontra on that machine (github.com/aseghehey/encontra)"
        );
        assert_eq!(
            search_json(Some("vps"), vec!["sessions".into()])
                .await
                .unwrap_err(),
            "encontra isn't installed on that machine (github.com/aseghehey/encontra)"
        );
        let a_page = r#"{"from":0,"to":55,"size":115,"lines":[{"at":0,"line":"L1"}]}"#;
        let found = r#"{"hits":[{"session":"s1","snippet":"hi"}]}"#;
        // Its earlier name's place: still found.
        encontra_at(
            &home,
            ".local/share/herdr-search/bin/herdr-search",
            &[
                (a_page, "", 0),
                (found, "", 0),
                ("", "encontra: no index yet\n", 2),
                ("", "", 2),
            ],
        );
        assert_eq!(
            page(Some("vps"), file, 0, 55).await.unwrap(),
            serde_json::from_str::<Value>(a_page).unwrap()
        );
        let query = vec!["query".to_string(), "--json".into(), "it's \"hi\"".into()];
        assert_eq!(
            search_json(Some("vps"), query.clone()).await.unwrap(),
            serde_json::from_str::<Value>(found).unwrap()
        );
        assert_eq!(
            search_json(Some("vps"), query.clone()).await.unwrap_err(),
            "encontra: no index yet"
        );
        assert_eq!(
            search_json(Some("vps"), query).await.unwrap_err(),
            "encontra failed"
        );
        assert_eq!(
            encontra_calls(&home),
            [
                format!("page --file {file} --from 0 --to 55"),
                "query --json it's \"hi\"".to_string(),
                "query --json it's \"hi\"".to_string(),
                "query --json it's \"hi\"".to_string(),
            ]
        );
    }

    /// Claude Code's files for a session run by process `pid` in `home`:
    /// ~/.claude/sessions/<pid>.json naming it, and its log, whose last
    /// reply is `reply` (a line of it).
    fn claude_session(home: &Path, pid: u32, session: &str, reply: &str) -> String {
        let sessions = home.join(".claude/sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(
            sessions.join(format!("{pid}.json")),
            format!(
                r#"{{"pid":{pid},"sessionId":"{session}","cwd":"/srv/shop","startedAt":1797544911481,"kind":"interactive"}}"#
            ),
        )
        .unwrap();
        let project = home.join(".claude/projects/-srv-shop");
        std::fs::create_dir_all(&project).unwrap();
        let log = project.join(format!("{session}.jsonl"));
        std::fs::write(
            &log,
            format!(
                "{{\"type\":\"user\",\"uuid\":\"u1\",\"timestamp\":\"2026-12-17T21:25:50.000Z\"}}\n{reply}\n"
            ),
        )
        .unwrap();
        log.display().to_string()
    }

    /// Above any pid a system gives (Linux's most is 4194304).
    const NO_PROCESS: u64 = 99_999_999;

    #[tokio::test]
    async fn a_claude_session_is_found_from_its_process_with_its_model() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        let me = std::process::id();
        let reply = r#"{"parentUuid":"u1","type":"assistant","requestedModel":"claude-opus-5-5","effort":"max","timestamp":"2026-12-17T21:25:53.967Z","uuid":"u2"}"#;
        let log = claude_session(&home, me, "02c4742b-72c1-450c-82d6-35cc5c51c559", reply);
        assert_eq!(locate("vps/t1", me as u64).await.unwrap(), Some(log));
        assert_eq!(
            models(Some("vps"), &[me as u64, NO_PROCESS]).await.unwrap(),
            vec![ModelOf {
                pid: me as u64,
                model: Some("claude-opus-5-5".into()),
                effort: Some("max".into()),
                at: Some("2026-12-17T21:25:53.967Z".into()),
            }],
            "a process that isn't there has nothing"
        );
        let (me, none) = (me.to_string(), NO_PROCESS.to_string());
        let calls = herdr.calls();
        assert_eq!(
            calls,
            [
                on_vps(30, LOCATE, &[&me]),
                on_vps(30, MODELS, &[&me, &none]),
                // What MODELS didn't find is asked of agents.py (Codex, maybe).
                on_vps(30, PYTHON, &[AGENTS_PY, "models", &none]),
            ]
        );
        assert_eq!(models(Some("vps"), &[]).await.unwrap(), vec![]);
        assert_eq!(herdr.calls(), calls, "no pids: nothing asked");
    }

    #[tokio::test]
    async fn before_its_first_reply_a_session_has_no_model_and_others_arent_located() {
        let herdr = fake::Herdr::machine("");
        let me = std::process::id();
        claude_session(
            &herdr.home(),
            me,
            "11111111-2222-4333-8444-555555555555",
            "",
        );
        assert_eq!(
            models(Some("vps"), &[me as u64]).await.unwrap(),
            vec![ModelOf {
                pid: me as u64,
                model: None,
                effort: None,
                at: None
            }]
        );
        assert_eq!(locate("vps/t2", NO_PROCESS).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_sessions_sub_agents_are_listed_oldest_first_with_their_meta() {
        let herdr = fake::Herdr::machine("");
        let home = herdr.home();
        let dir = home.join("p/s1/subagents");
        std::fs::create_dir_all(&dir).unwrap();
        let at = |secs: u64| std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs);
        let put = |name: &str, text: &str, secs: u64| {
            let f = dir.join(name);
            std::fs::write(&f, text).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&f)
                .unwrap()
                .set_modified(at(secs))
                .unwrap();
            f.display().to_string()
        };
        let a1 = put("agent-a1.jsonl", "{\"type\":\"user\"}\n", 1_700_000_002);
        let b2 = put("agent-b2.jsonl", "{}\n", 1_700_000_001);
        // Claude Code's .meta.json, written across lines.
        std::fs::write(
            dir.join("agent-a1.meta.json"),
            "{\n\t\"agentType\": \"Explore\",\n\t\"description\": \"Inventory\"\n}\n",
        )
        .unwrap();
        std::fs::write(dir.join("notes.txt"), "not an agent").unwrap();
        let file = format!("{}/p/s1.jsonl", home.display());
        let got = subagents(Some("vps"), &file).await.unwrap();
        let rows: Vec<(String, String, u64, u64, Value)> = got
            .into_iter()
            .map(|s| (s.id, s.file, s.size, s.mtime, s.meta))
            .collect();
        assert_eq!(
            rows,
            vec![
                ("b2".into(), b2, 3, 1_700_000_001, json!({})),
                (
                    "a1".into(),
                    a1,
                    16,
                    1_700_000_002,
                    json!({"agentType": "Explore", "description": "Inventory"})
                ),
            ]
        );
        assert_eq!(herdr.calls(), [on_vps(30, SUBAGENTS, &[&file])]);
        let none = format!("{}/p/s2.jsonl", home.display());
        assert_eq!(subagents(Some("vps"), &none).await.unwrap().len(), 0);
    }

    #[tokio::test]
    async fn a_process_that_isnt_claude_gets_its_model_from_agents_py() {
        // Two calls through herdr-core: MODELS finds a process without a
        // Claude session's model (its line has none), then agents.py
        // finds it's Codex, with its model.
        let herdr = answering_in_turn(&[
            Exec::exited(0, "4242\t\t\t\n", "").answer(),
            Exec::exited(0, "4242\tgpt-5.6\thigh\t2026-12-17T21:00:00.000Z\n", "").answer(),
        ]);
        assert_eq!(
            models(Some("vps"), &[4242]).await.unwrap(),
            vec![ModelOf {
                pid: 4242,
                model: Some("gpt-5.6".into()),
                effort: Some("high".into()),
                at: Some("2026-12-17T21:00:00.000Z".into()),
            }]
        );
        assert_eq!(
            herdr.calls(),
            [
                on_vps(30, MODELS, &["4242"]),
                agents_call(&["models", "4242"], 30),
            ]
        );
    }

    /// herdr-core's error for a machine over ssh it can't reach: `cannot
    /// reach <target>: <ssh's last words>`, with its hint (herdr-core's
    /// crates/herdr-core/src/machines.rs:285-292, from :415-416).
    const UNREACHABLE: &str =
        "cannot reach vps: ssh: connect to host vps port 22: Connection refused";
    const SSH_HINT: &str =
        "check that `ssh vps` logs in without a password prompt (keys or an agent)";

    fn unreachable() -> Answer {
        Answer::error(Kind::Unreachable, UNREACHABLE, SSH_HINT)
    }

    #[tokio::test]
    async fn a_model_agents_py_cant_be_asked_for_is_none() {
        // MODELS finds no model for 4242 and nothing for 77; agents.py then
        // can't be reached: what MODELS found stands.
        let herdr =
            answering_in_turn(&[Exec::exited(0, "4242\t\t\t\n", "").answer(), unreachable()]);
        assert_eq!(
            models(Some("vps"), &[4242, 77]).await.unwrap(),
            vec![ModelOf {
                pid: 4242,
                model: None,
                effort: None,
                at: None,
            }]
        );
        assert_eq!(
            herdr.calls(),
            [
                on_vps(30, MODELS, &["4242", "77"]),
                agents_call(&["models", "4242", "77"], 30),
            ]
        );
    }

    #[tokio::test]
    async fn a_codex_log_is_followed_with_a_plain_tail_through_what_fails() {
        let file = "/srv/rollout.jsonl";
        let herdr = answering_in_turn(&[
            Exec::exited(0, "4\n", "").answer(),
            unreachable(),
            Exec::exited(0, "one\n", "").answer(),
            Exec::exited(0, "", "").answer(),
        ]);
        let got = RefCell::new(Vec::<Value>::new());
        let send = |v: Value| got.borrow_mut().push(v);
        // Plain (a Codex log): encontra isn't asked.
        let reading = std::pin::pin!(read_log(&send, "t3", Some("vps"), file, true, NOW));
        until(reading, || herdr.calls().len() >= 6).await;
        // Nothing new after: nothing more said.
        assert_eq!(
            got.take(),
            [
                json!({"id": "t3", "error": format!("{UNREACHABLE}; {SSH_HINT}")}),
                json!({"id": "t3", "first": true, "lines": [{"at": 0, "line": "one"}], "from": 0, "to": 4, "truncated": false}),
            ]
        );
        let tail = |from: &str| on_vps(30, r#"tail -c "+$2" "$1""#, &[file, from]);
        assert_eq!(
            herdr.calls()[..5],
            [
                on_vps(30, r#"wc -c < "$1""#, &[file]),
                tail("1"),
                tail("1"),
                tail("5"),
                tail("5"),
            ]
        );
    }

    /// PYTHON on a machine without python3 ends with 127, a code of its
    /// own: a Python error exits 1.
    #[test]
    fn without_python3_the_helper_says_so_with_its_own_code() {
        let _home = crate::hc::fake::Home::new();
        let empty = crate::hc::fake::Folder::new();
        let out = crate::hc::fake::command("/bin/sh")
            .args(["-c", PYTHON, "sh", "print('ran')"])
            .env("PATH", empty.path())
            .output()
            .unwrap();
        assert_eq!(
            (
                out.status.code(),
                out.stdout.as_slice(),
                out.stderr.as_slice()
            ),
            (Some(127), &b""[..], &b""[..])
        );
        let crash = crate::hc::fake::command("sh")
            .args(["-c", PYTHON, "sh", "raise SystemExit('broken')"])
            .output()
            .unwrap();
        assert_eq!(crash.status.code(), Some(1));
        assert_eq!(String::from_utf8_lossy(&crash.stderr), "broken\n");
    }

    /// macOS's /usr/bin/python3 without the Command Line Tools: a stand-in
    /// for the real Python that asks for them and fails (its words and code
    /// inferred: there's no such Mac here). It can't run Python, so it's
    /// python3 missing, as on main (where its exit 1 with nothing printed
    /// read so).
    #[test]
    fn a_python3_that_cant_run_python_is_none() {
        let _home = crate::hc::fake::Home::new();
        let bin = crate::hc::fake::Folder::new();
        crate::hc::fake::write_program(
            &bin.join("python3"),
            "#!/bin/sh\necho 'xcode-select: note: No developer tools were found, requesting install.' >&2\nexit 1\n",
        );
        let out = crate::hc::fake::command("/bin/sh")
            .args(["-c", PYTHON, "sh", "print('ran')"])
            .env("PATH", bin.path())
            .output()
            .unwrap();
        assert_eq!(
            (
                out.status.code(),
                out.stdout.as_slice(),
                out.stderr.as_slice()
            ),
            (Some(127), &b""[..], &b""[..])
        );
    }

    /// What's logged at warn or above, by every test in this binary (the
    /// logger is the process's own, so other files' tests use this one
    /// too): a test looks for the lines naming its own machine or chat.
    struct Warnings(std::sync::Mutex<Vec<String>>);

    impl log::Log for Warnings {
        fn enabled(&self, metadata: &log::Metadata) -> bool {
            metadata.level() <= log::Level::Warn
        }
        fn log(&self, record: &log::Record) {
            if self.enabled(record.metadata()) {
                let mut kept = self.0.lock().unwrap_or_else(|p| p.into_inner());
                kept.push(record.args().to_string());
            }
        }
        fn flush(&self) {}
    }

    static WARNINGS: Warnings = Warnings(std::sync::Mutex::new(Vec::new()));

    /// The warnings logged so far that mention `text`, the logger set first.
    pub(crate) fn warnings_about(text: &str) -> Vec<String> {
        if log::set_logger(&WARNINGS).is_ok() {
            log::set_max_level(log::LevelFilter::Warn);
        }
        let kept = WARNINGS.0.lock().unwrap_or_else(|p| p.into_inner());
        kept.iter().filter(|w| w.contains(text)).cloned().collect()
    }

    #[tokio::test]
    async fn agents_pys_own_error_is_logged_whole() {
        assert_eq!(warnings_about("crashbox"), Vec::<String>::new());
        let _herdr = fake::Herdr::answering(&Exec::exited(1, "", TRACEBACK).answer());
        let last = "PermissionError: [Errno 13] Permission denied: '/proc/1/environ'";
        assert_eq!(discover(Some("crashbox-1")).await.unwrap_err(), last);
        assert_eq!(
            saved_sessions(Some("crashbox-2"), Agent::Codex)
                .await
                .unwrap_err(),
            last
        );
        assert_eq!(
            agent_models(Some("crashbox-3"), Agent::Codex, "codex", None)
                .await
                .unwrap_err(),
            last
        );
        let traceback = TRACEBACK.trim();
        assert_eq!(
            warnings_about("crashbox"),
            [
                format!("agents.py discover on crashbox-1: {traceback}"),
                format!("agents.py saved codex on crashbox-2: {traceback}"),
                format!("agents.py offers codex on crashbox-3: {traceback}"),
            ]
        );
    }

    /// Sessions are looked for every few seconds: a machine that keeps
    /// failing the same way is logged once, not until the log is full.
    #[tokio::test]
    async fn agents_pys_error_is_logged_again_only_when_it_changes() {
        assert_eq!(warnings_about("flakybox"), Vec::<String>::new());
        let other = "Traceback (most recent call last):\nOSError: [Errno 5] Input/output error";
        let crash = Exec::exited(1, "", TRACEBACK).answer();
        let _herdr = answering_in_turn(&[
            crash.clone(),
            crash.clone(),
            Exec::exited(0, r#"{"sessions": []}"#, "").answer(),
            crash.clone(),
            Exec::exited(1, "", other).answer(),
            Exec::exited(1, "", other).answer(),
            crash,
            Exec::exited(1, "", "").answer(),
        ]);
        let mut answered = Vec::new();
        for _ in 0..6 {
            answered.push(discover(Some("flakybox-1")).await.is_ok());
        }
        assert_eq!(answered, [false, false, true, false, false, false]);
        // The same words from another call there are its own.
        assert!(
            saved_sessions(Some("flakybox-1"), Agent::Codex)
                .await
                .is_err()
        );
        // Nothing said: the fallback's words are logged and given.
        assert_eq!(
            agent_models(Some("flakybox-2"), Agent::Codex, "codex", None)
                .await
                .unwrap_err(),
            "couldn't ask Codex for its models"
        );
        let traceback = TRACEBACK.trim();
        assert_eq!(
            warnings_about("flakybox"),
            [
                format!("agents.py discover on flakybox-1: {traceback}"),
                format!("agents.py discover on flakybox-1: {traceback}"),
                format!("agents.py discover on flakybox-1: {other}"),
                format!("agents.py saved codex on flakybox-1: {traceback}"),
                "agents.py offers codex on flakybox-2: couldn't ask Codex for its models"
                    .to_string(),
            ]
        );
    }

    /// agents.py's call for `what` (and its arguments) on vps.
    fn agents_call(what: &[&str], timeout: u64) -> Vec<String> {
        let mut args = vec![AGENTS_PY];
        args.extend(what);
        on_vps(timeout, PYTHON, &args)
    }

    // The answers below are herdr-core's (see fake::answer::Exec) for what
    // agents.py prints: its JSON, PYTHON's exit 1 without python3, and a
    // Python error's traceback on stderr.
    const TRACEBACK: &str = "Traceback (most recent call last):\n  File \"<string>\", line 9, in <module>\nPermissionError: [Errno 13] Permission denied: '/proc/1/environ'\n";

    #[tokio::test]
    async fn sessions_running_outside_sheepy_are_discovered_by_agents_py() {
        let found = r#"{"sessions": [{"agent": "codex", "pid": 4242, "ancestors": [4200], "cwd": "/srv/shop", "session": "01a2", "log": "/r/a.jsonl", "title": null, "status": "idle", "app": null}]}"#;
        let herdr = fake::Herdr::answering(&Exec::exited(0, found, "").answer());
        assert_eq!(
            discover(Some("vps")).await.unwrap(),
            serde_json::from_str::<Value>(found).unwrap()
        );
        assert_eq!(herdr.calls(), [agents_call(&["discover"], 30)]);
        drop(herdr);
        let _herdr = fake::Herdr::answering(&Exec::exited(127, "", "").answer());
        assert_eq!(
            discover(Some("vps")).await.unwrap(),
            json!({ "sessions": [], "note": "python3 isn't installed there" })
        );
        // A Python error (exit 1), with or without part of an answer, isn't
        // python3 missing: its last words are said.
        for printed in ["{\"sess", ""] {
            let _herdr = fake::Herdr::answering(&Exec::exited(1, printed, TRACEBACK).answer());
            assert_eq!(
                discover(Some("vps")).await.unwrap_err(),
                "PermissionError: [Errno 13] Permission denied: '/proc/1/environ'"
            );
        }
        let _herdr = fake::Herdr::answering(&Exec::exited(0, "not json", "").answer());
        assert_eq!(
            discover(Some("vps")).await.unwrap_err(),
            "couldn't look for sessions"
        );
    }

    #[tokio::test]
    async fn codexs_tasks_and_models_come_from_agents_py() {
        let tasks = r#"{"sessions": [{"session": "t-new", "name": "Run Rust tests", "project": "/srv/b", "last_ts": 300500, "file": "/r/new.jsonl", "live": null, "agent": "codex"}]}"#;
        let herdr = fake::Herdr::answering(&Exec::exited(0, tasks, "").answer());
        assert_eq!(
            saved_sessions(Some("vps"), Agent::Codex).await.unwrap(),
            serde_json::from_str::<Value>(tasks).unwrap()
        );
        assert_eq!(herdr.calls(), [agents_call(&["saved", "codex"], 30)]);
        drop(herdr);
        let _herdr = fake::Herdr::answering(&Exec::exited(127, "", "").answer());
        assert_eq!(
            saved_sessions(Some("vps"), Agent::Codex).await.unwrap(),
            json!({ "sessions": [] })
        );
        for printed in ["[", ""] {
            let _herdr = fake::Herdr::answering(&Exec::exited(1, printed, TRACEBACK).answer());
            assert_eq!(
                saved_sessions(Some("vps"), Agent::Codex).await.unwrap_err(),
                "PermissionError: [Errno 13] Permission denied: '/proc/1/environ'"
            );
        }
        let _herdr = fake::Herdr::answering(&Exec::exited(0, "", "").answer());
        assert_eq!(
            saved_sessions(Some("vps"), Agent::Codex).await.unwrap_err(),
            "couldn't read Codex's sessions"
        );

        let offered = r#"{"models": [{"slug": "gpt-5.6", "name": "GPT-5.6", "efforts": ["low", "high"], "effort": "high"}]}"#;
        let herdr = fake::Herdr::answering(&Exec::exited(0, offered, "").answer());
        assert_eq!(
            agent_models(Some("vps"), Agent::Codex, "/opt/bin/codex", None)
                .await
                .unwrap(),
            serde_json::from_str::<Value>(offered).unwrap()
        );
        assert_eq!(
            herdr.calls(),
            [agents_call(&["offers", "codex", "/opt/bin/codex"], 60)]
        );
        drop(herdr);
        let _herdr =
            fake::Herdr::answering(&Exec::exited(1, "", "codex: not signed in\n").answer());
        assert_eq!(
            agent_models(Some("vps"), Agent::Codex, "codex", None)
                .await
                .unwrap_err(),
            "codex: not signed in"
        );
        let _herdr = fake::Herdr::answering(&Exec::exited(1, "", "").answer());
        assert_eq!(
            agent_models(Some("vps"), Agent::Codex, "codex", None)
                .await
                .unwrap_err(),
            "couldn't ask Codex for its models"
        );
    }

    /// The window's stamp goes to agents.py, so it answers "the same" while
    /// the agent's version is; anything but a stamp is left out, never passed on.
    #[tokio::test]
    async fn agent_models_passes_on_only_a_stamp() {
        let same = r#"{"stamp": "0123456789abcdef", "same": true}"#;
        let herdr = fake::Herdr::answering(&Exec::exited(0, same, "").answer());
        let stamp = "0123456789abcdef";
        assert_eq!(
            agent_models(Some("vps"), Agent::Claude, "claude", Some(stamp))
                .await
                .unwrap(),
            serde_json::from_str::<Value>(same).unwrap()
        );
        for not_one in [
            "0123456789ABCDEF",
            "0123",
            "0123456789abcdef0",
            "; rm -rf ~ #12345",
            "",
        ] {
            agent_models(Some("vps"), Agent::Claude, "claude", Some(not_one))
                .await
                .unwrap();
        }
        let offers = |more: &[&str]| {
            agents_call(
                &[["offers", "claude", "claude"].as_slice(), more].concat(),
                60,
            )
        };
        assert_eq!(
            herdr.calls(),
            [vec![offers(&[stamp])], vec![offers(&[]); 5]].concat()
        );
    }
}
