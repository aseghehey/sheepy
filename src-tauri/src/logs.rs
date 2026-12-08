//! Claude Code's session logs: finding the one an agent terminal is writing,
//! reading it from its end and following it as it grows (through encontra
//! on the agent's machine, with a plain `tail` when that isn't installed), its
//! sub-agents' logs, and searching every session.

use crate::hc;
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
    // Not Claude Code: a Codex session, found by codex.py.
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "locate", &pid], 30).await?;
    Ok(first_line(&out))
}

/// Every Claude Code and Codex session running on `on`, wherever it was
/// started: { sessions: [{ agent, pid, ancestors, cwd, session, log, title,
/// status, app }] } (agents.py discover). Nothing without python3.
pub async fn discover(on: Option<&str>) -> Result<Value, String> {
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "discover"], 30).await?;
    if out.code == 1 && out.stdout.trim().is_empty() {
        return Ok(serde_json::json!({ "sessions": [], "note": "python3 isn't installed there" }));
    }
    serde_json::from_str(out.stdout.trim()).map_err(|_| {
        out.stderr
            .trim()
            .lines()
            .last()
            .unwrap_or("couldn't look for sessions")
            .to_string()
    })
}

/// Codex's own list of its tasks on `on` (src/agents.py codex_tasks), as
/// encontra lists sessions: { sessions: [{ session, name, project, last_ts,
/// file, live, agent: "codex" }] }. No Codex there: none.
pub async fn codex_tasks(on: Option<&str>) -> Result<Value, String> {
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "codex-tasks"], 30).await?;
    if out.code == 1 && out.stdout.trim().is_empty() {
        return Ok(serde_json::json!({ "sessions": [] }));
    }
    serde_json::from_str(out.stdout.trim()).map_err(|_| {
        out.stderr
            .trim()
            .lines()
            .last()
            .unwrap_or("couldn't read Codex's tasks")
            .to_string()
    })
}

/// The models Codex offers on `on` (its program at `codex`), with their
/// reasoning efforts: { models: [{ slug, name, efforts, effort }] }.
pub async fn codex_models(on: Option<&str>, codex: &str) -> Result<Value, String> {
    let out = hc::sh(on, PYTHON, &[AGENTS_PY, "codex-models", codex], 60).await?;
    serde_json::from_str(out.stdout.trim()).map_err(|_| {
        out.stderr
            .trim()
            .lines()
            .last()
            .unwrap_or("couldn't ask Codex for its models")
            .to_string()
    })
}

/// src/agents.py: finding a running Codex's log and its model, and
/// discovering sessions Sheepy didn't start. Run with python3 on the
/// agent's machine; nothing without it.
const AGENTS_PY: &str = include_str!("agents.py");
const PYTHON: &str = r#"command -v python3 >/dev/null 2>&1 || exit 1
py=$1; shift; exec python3 -c "$py" "$@""#;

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
pub fn follow(
    app: AppHandle,
    follows: &Follows,
    id: String,
    on: Option<String>,
    file: String,
    plain: bool,
) {
    let task_id = id.clone();
    let handle = tauri::async_runtime::spawn(async move {
        // After an error, the first good read says so ("ok"), so the window
        // takes the error away even when there's nothing new to show.
        let failed = std::sync::atomic::AtomicBool::new(false);
        let emit = |v: Value| {
            if let Some(e) = v.get("error") {
                log::warn!("reading {}: {}", task_id, e);
                failed.store(true, std::sync::atomic::Ordering::Relaxed);
            } else {
                failed.store(false, std::sync::atomic::Ordering::Relaxed);
            }
            let _ = app.emit("log", v);
        };
        let ok = || {
            if failed.load(std::sync::atomic::Ordering::Relaxed) {
                emit(json!({ "id": task_id, "ok": true }));
            }
        };
        let on = on.as_deref();
        if plain {
            return plain_tail(&emit, &task_id, on, &file).await;
        }
        let tail = TAIL_BYTES.to_string();
        loop {
            // The end of the log first.
            let first = match search(on, &["page", "--file", &file, "--tail", &tail], 120).await {
                Ok(Some(p)) if p.get("lines").is_some() => p,
                Ok(Some(p)) => {
                    emit(
                        json!({ "id": task_id, "error": p.get("error").cloned().unwrap_or(json!("can't read the log")) }),
                    );
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    continue;
                }
                Ok(None) => return plain_tail(&emit, &task_id, on, &file).await,
                Err(e) => {
                    emit(json!({ "id": task_id, "error": e }));
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    continue;
                }
            };
            let mut offset = first["to"].as_u64().unwrap_or(0);
            emit(json!({
                "id": task_id, "first": true, "lines": first["lines"], "from": first["from"], "to": offset,
                "truncated": first["from"].as_u64().unwrap_or(0) > 0,
            }));
            // Then whatever is written next, as soon as it is.
            loop {
                let from = offset.to_string();
                match search(
                    on,
                    &["follow", "--file", &file, "--from", &from, "--wait", "20"],
                    45,
                )
                .await
                {
                    Ok(Some(f)) if f.get("reset").and_then(Value::as_bool) == Some(true) => {
                        emit(json!({ "id": task_id, "reset": true }));
                        break;
                    }
                    Ok(Some(f)) if f.get("lines").is_some() => {
                        ok();
                        let to = f["to"].as_u64().unwrap_or(offset);
                        if f["lines"].as_array().is_some_and(|l| !l.is_empty()) {
                            emit(
                                json!({ "id": task_id, "lines": f["lines"], "from": offset, "to": to }),
                            );
                        }
                        offset = to;
                    }
                    Ok(other) => {
                        let e = other
                            .and_then(|f| f.get("error").cloned())
                            .unwrap_or(json!("can't follow the log"));
                        emit(json!({ "id": task_id, "error": e }));
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    }
                    Err(e) => {
                        emit(json!({ "id": task_id, "error": e }));
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    }
                }
            }
        }
    });
    if let Some(old) = follows.0.lock().unwrap().insert(id, handle) {
        old.abort();
    }
}

pub fn unfollow(follows: &Follows, id: &str) {
    if let Some(h) = follows.0.lock().unwrap().remove(id) {
        h.abort();
    }
}

/// Without encontra: the last few megabytes, then new bytes every two seconds.
async fn plain_tail(emit: &impl Fn(Value), id: &str, on: Option<&str>, file: &str) {
    const START: u64 = 4 * 1024 * 1024;
    let size = |out: &hc::Out| out.stdout.trim().parse::<u64>().unwrap_or(0);
    // A file that isn't there yet (a session's helper starting) is waited for.
    let out = loop {
        match hc::sh(on, r#"wc -c < "$1""#, &[file], 30).await {
            Ok(out) if out.ok() => break out,
            Ok(_) | Err(_) => tokio::time::sleep(std::time::Duration::from_secs(2)).await,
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
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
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
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_codex_helper_runs_and_finds_nothing_without_codex() {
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
        use std::process::Command;
        let home = std::env::temp_dir().join(format!("sheepy-codex-tasks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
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
        let made = Command::new("python3")
            .args([
                "-c",
                make,
                home.join(".codex/state_5.sqlite").to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(made.success());
        let out = Command::new("python3")
            .args(["-c", AGENTS_PY, "codex-tasks"])
            .env("HOME", &home)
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
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Where Codex's database can't be read (an old SQLite, here a file that
    /// isn't one), its tasks come from its session index and session files:
    /// named ones by their latest name, unnamed ones too, never its helpers.
    #[test]
    fn codex_tasks_without_its_database() {
        let home = std::env::temp_dir().join(format!("sheepy-codex-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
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
        let out = std::process::Command::new("python3")
            .args(["-c", AGENTS_PY, "codex-tasks"])
            .env("HOME", &home)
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
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Running Codex sessions get Codex's names: from its database, or from
    /// its session index where an older Codex has no database.
    #[test]
    fn codex_names_fall_back_to_its_session_index() {
        let home = std::env::temp_dir().join(format!("sheepy-codex-names-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(
            home.join(".codex/session_index.jsonl"),
            "{\"id\":\"t-1\",\"thread_name\":\"Review the test plan\"}\nnot json\n{\"id\":\"t-2\"}\n",
        )
        .unwrap();
        let call = "import json,sys\ng={'__name__':'agents'}\nexec(sys.argv[1],g)\nprint(json.dumps(g['codex_names']()))";
        let out = std::process::Command::new("python3")
            .args(["-c", call, AGENTS_PY])
            .env("HOME", &home)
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
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_home_without_codex_has_no_tasks() {
        let home = std::env::temp_dir().join(format!("sheepy-no-codex-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let out = std::process::Command::new("python3")
            .args(["-c", AGENTS_PY, "codex-tasks"])
            .env("HOME", &home)
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            r#"{"sessions": []}"#
        );
        let _ = std::fs::remove_dir_all(&home);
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
        // This test's own process has no Claude Code session file.
        let found = locate("local", std::process::id() as u64).await.unwrap();
        assert_eq!(found, None);
    }
}
