//! Sheepy: a chat for Claude Code sessions kept alive by herdr-core.

mod agentd;
mod asks;
mod comments;
mod files;
mod hc;
mod logs;
mod pty;
mod settings;
mod setup;
mod stay;
mod store;
mod timing;

use serde_json::Value;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::io::{AsyncBufReadExt, BufReader};

/// The latest full picture from `herdr-core events` (terminals with their
/// foreground program, labels and title, and its `seq`), for a window that opens
/// or reloads after it arrived. `ls --json` is only a summary.
#[derive(Default)]
struct Latest(Mutex<Option<Value>>);

/// Follows herdr-core's facts as they change: `events --json`'s lines (a
/// full picture of the terminals with their foreground program and status,
/// then each change), sent to the window as "terminals" (follow_events).
/// Restarts if it ends.
fn watch_terminals(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            follow_events(&app, EVENTS_QUIET).await;
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
}

/// How long `events` may say nothing before it's started again (it may
/// have stopped delivering).
const EVENTS_QUIET: std::time::Duration = std::time::Duration::from_secs(300);

/// One run of `herdr-core events --json`, until it ends or says nothing for
/// `quiet`: each line goes to the window as "terminals", a full picture
/// (`picture_in`) as that picture and kept as the latest too; then "core"
/// says it disconnected. "core" says herdr-core is missing when it can't be
/// run.
async fn follow_events<R: Runtime>(app: &AppHandle<R>, quiet: std::time::Duration) {
    let child = hc::core_command()
        .args(["events", "--json"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn();
    match child {
        Ok(mut child) => {
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            while let Ok(Ok(Some(line))) = tokio::time::timeout(quiet, lines.next_line()).await {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    let _ = app.emit("terminals", keep_if_full(app, &v).unwrap_or(v));
                }
            }
            let _ = app.emit("core", serde_json::json!({ "state": "disconnected" }));
        }
        Err(e) => {
            let _ = app.emit(
                "core",
                serde_json::json!({ "state": "missing", "error": e.to_string() }),
            );
        }
    }
}

/// The full picture (it has the terminals) a line of `events --json`
/// carries: the snapshot it starts with, or the fresh one a `missed`
/// notification brings a subscriber that fell behind, in its params
/// (`{"jsonrpc":"2.0","method":"missed","params":{"seq","terminals"}}`).
/// Other notifications (a change, a heartbeat) carry none.
fn picture_in(v: &Value) -> Option<&Value> {
    let picture = if v["method"] == "missed" {
        &v["params"]
    } else {
        v
    };
    picture
        .get("terminals")
        .is_some_and(Value::is_array)
        .then_some(picture)
}

/// Keeps the full picture `v` carries (`picture_in`) as the latest: that
/// picture, if it carries one.
fn keep_if_full<R: Runtime>(app: &AppHandle<R>, v: &Value) -> Option<Value> {
    let picture = picture_in(v)?.clone();
    *app.state::<Latest>().0.lock().unwrap() = Some(picture.clone());
    Some(picture)
}

/// The first picture a fresh `herdr-core events` sends: everything it knows
/// now, in full.
async fn fresh_picture() -> Result<Value, String> {
    let mut child = hc::core_command()
        .args(["events", "--json"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("can't run herdr-core: {e}"))?;
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let first = tokio::time::timeout(std::time::Duration::from_secs(10), lines.next_line())
        .await
        .map_err(|_| "herdr-core didn't answer within 10 s".to_string())?
        .map_err(|e| e.to_string())?
        .ok_or("herdr-core ended without an answer")?;
    serde_json::from_str(&first).map_err(|e| e.to_string())
}

/// Every 15 s, the full picture again, whatever the event feed does: a feed
/// that stops delivering (after a machine's connection dropped, say) left
/// the window showing old sessions and none of the new.
fn refresh_terminals(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
            if let Err(e) = refresh_now(app.clone()).await {
                log::warn!("refreshing the picture: {e}");
            }
        }
    });
}

/// The full picture now, sent to the window at once (after closing or
/// starting a session, so it doesn't wait for the next refresh).
#[tauri::command]
async fn refresh_now<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if let Some(picture) = keep_if_full(&app, &fresh_picture().await?) {
        let _ = app.emit("terminals", picture);
    }
    Ok(())
}

/// Everything herdr-core knows now, in full (the same shape as an event):
/// the latest event's picture, else the first one a fresh `events` sends.
#[tauri::command]
async fn terminals(latest: State<'_, Latest>) -> Result<Value, String> {
    picture(&latest).await
}

async fn picture(latest: &Latest) -> Result<Value, String> {
    if let Some(v) = latest.0.lock().unwrap().clone() {
        return Ok(v);
    }
    fresh_picture().await
}

#[tauri::command]
async fn terminal(address: String) -> Result<Value, String> {
    let out = hc::run(&["get", &address, "--json"]).await?;
    serde_json::from_str(out.stdout.trim()).map_err(|_| out.stderr.trim().to_string())
}

/// herdr-core's error in plain words: its JSON `{"error": {"message"}}`
/// (on stdout or stderr), else the last line it printed.
fn core_error(out: &hc::Out) -> String {
    for text in [&out.stdout, &out.stderr] {
        if let Some(m) = serde_json::from_str::<Value>(text.trim())
            .ok()
            .as_ref()
            .and_then(|v| v.pointer("/error/message"))
            .and_then(Value::as_str)
        {
            return m.to_string();
        }
    }
    out.stderr
        .trim()
        .lines()
        .last()
        .or(out.stdout.trim().lines().last())
        .unwrap_or("herdr-core failed")
        .to_string()
}

/// How much of an ended agent's screen is read for why it ended: its last
/// lines, as the window's other reads.
const ENDED_SCREEN_LINES: &str = "30";

/// How long the answer to a send to a chat that ended waits for its screen
/// (a remote chat's ssh link may stall); without it, the answer says only
/// that the chat ended.
const ENDED_SCREEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// The most characters of an ended agent's last line that go in a send's
/// answer: the window shows it.
const LEFT_REASON_MAX_CHARS: usize = 200;

/// The last line an ended agent left on its screen (its error, say), cut to
/// `LEFT_REASON_MAX_CHARS` with "…" when longer.
fn left_reason(screen: &str) -> Option<String> {
    let line = screen
        .lines()
        .map(str::trim)
        .rev()
        .find(|l| !l.is_empty())?;
    let mut reason: String = line.chars().take(LEFT_REASON_MAX_CHARS).collect();
    if reason.len() < line.len() {
        reason.push('…');
    }
    Some(reason)
}

/// Why the agent at `address` ended, from the end of its screen, if it says
/// within `ENDED_SCREEN_TIMEOUT`.
async fn ended_agents_reason(address: &str) -> Option<String> {
    let args = ["read", address, "--lines", ENDED_SCREEN_LINES];
    let screen = tokio::time::timeout(ENDED_SCREEN_TIMEOUT, hc::run(&args))
        .await
        .ok()?
        .ok()
        .filter(hc::Out::ok)?;
    left_reason(&screen.stdout)
}

/// The failure last logged for each chat's sends (herdr-core's error kind,
/// else its words), until a send there works: the window sends again to a
/// chat that ended, and the log needs each different failure once.
static LAST_SEND_FAILURES: Mutex<std::collections::BTreeMap<String, String>> =
    Mutex::new(std::collections::BTreeMap::new());

/// Whether `failure` of a send to `address` isn't the one last logged for it.
fn is_new_send_failure(address: &str, failure: &str) -> bool {
    let mut last = LAST_SEND_FAILURES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if last.get(address).map(String::as_str) == Some(failure) {
        return false;
    }
    last.insert(address.to_string(), failure.to_string());
    true
}

/// Types `text` into the agent's terminal and presses Enter. herdr-core
/// refuses while the agent shows a question (typing would answer it);
/// `force`: the window chose the answer to type into on purpose. A refusal
/// comes back as "blocked: …"; a chat that ended says why, from the end of
/// its screen.
#[tauri::command]
async fn send(address: String, text: String, force: Option<bool>) -> Result<(), String> {
    let mut args = vec!["send", address.as_str(), text.as_str()];
    if force == Some(true) {
        args.push("--force");
    }
    let out = hc::run(&args).await?;
    if out.ok() {
        LAST_SEND_FAILURES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&address);
        return Ok(());
    }
    // herdr-core's error is on stderr (its cli.rs, `fail`).
    let error = hc::CoreError::parse(&out.stderr);
    // An error with no kind is told by its words (`is_new_send_failure`).
    let kind = error
        .as_ref()
        .map(|e| e.kind.as_str())
        .filter(|k| !k.is_empty());
    let mut e = core_error(&out);
    if kind == Some("finished")
        && let Some(why) = ended_agents_reason(&address).await
    {
        e = format!("{e}: {why}");
    }
    if is_new_send_failure(&address, kind.unwrap_or(&e)) {
        log::warn!("sending to {address} failed: {e}");
    }
    Err(if kind == Some("blocked") {
        format!("blocked: {e}")
    } else {
        e
    })
}

/// When this process started, to tell whether a newer build was installed since.
static STARTED: std::sync::OnceLock<std::time::SystemTime> = std::sync::OnceLock::new();

/// A newer build of this app was installed after it started (the stable
/// install script replaces the app in place): the window offers a restart.
#[tauri::command]
fn newer_installed() -> bool {
    STARTED.get().is_some_and(installed_since)
}

/// Whether this program's file was written after `started`.
fn installed_since(started: &std::time::SystemTime) -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .is_some_and(|built| built > *started)
}

/// Restarts the app (⌘K "Restart Sheepy").
#[tauri::command]
fn restart(app: AppHandle) {
    log::info!("restarting");
    app.restart();
}

/// Presses `keys` (enter, esc, up, down, ctrl+c…) in the agent's terminal.
#[tauri::command]
async fn keys(address: String, keys: Vec<String>) -> Result<(), String> {
    let mut args = vec!["keys", address.as_str()];
    args.extend(keys.iter().map(String::as_str));
    let out = hc::run(&args).await?;
    if out.ok() {
        Ok(())
    } else {
        Err(out.stderr.trim().to_string())
    }
}

#[tauri::command]
async fn interrupt(address: String) -> Result<String, String> {
    let out = hc::run(&["interrupt", &address]).await?;
    if out.ok() {
        Ok(out.stdout.trim().to_string())
    } else {
        Err(out.stderr.trim().to_string())
    }
}

/// The agent's screen (its last `lines` lines), for menus the log doesn't have.
#[tauri::command]
async fn screen(address: String, lines: u32) -> Result<String, String> {
    let n = lines.to_string();
    let out = hc::run(&["read", &address, "--lines", &n]).await?;
    if out.ok() {
        Ok(out.stdout)
    } else {
        Err(out.stderr.trim().to_string())
    }
}

/// What a Claude Code session Sheepy started asked permission for, in its
/// own words (see asks.rs): the window shows a permission prompt from it.
#[tauri::command]
async fn asks(machine: Option<String>, session: String) -> Result<Vec<Value>, String> {
    asks::read(machine.as_deref(), &session).await
}

#[tauri::command]
async fn locate(address: String, pid: u64) -> Result<Option<String>, String> {
    logs::locate(&address, pid).await
}

/// The model and effort of each Claude Code session under these pids on
/// `machine` (one call per machine).
#[tauri::command]
async fn models(machine: Option<String>, pids: Vec<u64>) -> Result<Vec<logs::ModelOf>, String> {
    logs::models(machine.as_deref(), &pids).await
}

#[tauri::command]
async fn subagents(machine: Option<String>, file: String) -> Result<Vec<logs::SubAgent>, String> {
    logs::subagents(machine.as_deref(), &file).await
}

#[tauri::command]
async fn page(machine: Option<String>, file: String, from: u64, to: u64) -> Result<Value, String> {
    logs::page(machine.as_deref(), &file, from, to).await
}

/// Where a record starts in a conversation's log (logs::line_of): where a
/// fork's own history joins its parent's.
#[tauri::command]
async fn log_line_of(
    machine: Option<String>,
    file: String,
    uuid: String,
) -> Result<Option<u64>, String> {
    logs::line_of(machine.as_deref(), &file, &uuid).await
}

#[tauri::command]
async fn search(machine: Option<String>, args: Vec<String>) -> Result<Value, String> {
    logs::search_json(machine.as_deref(), args).await
}

#[tauri::command]
fn follow<R: Runtime>(
    app: AppHandle<R>,
    follows: State<'_, logs::Follows>,
    id: String,
    machine: Option<String>,
    file: String,
    plain: Option<bool>,
) {
    logs::follow(
        app.clone(),
        &follows,
        id,
        machine,
        file,
        plain.unwrap_or(false),
    );
}

#[tauri::command]
fn unfollow(follows: State<'_, logs::Follows>, id: String) {
    logs::unfollow(&follows, &id);
}

/// The machines herdr-core reaches (with their state), as `machine ls --json`.
#[tauri::command]
async fn machines() -> Result<Value, String> {
    let out = hc::run(&["machine", "ls", "--json"]).await?;
    serde_json::from_str(out.stdout.trim()).map_err(|_| out.stderr.trim().to_string())
}

/// Adds a machine reached with ssh (`target`: a Host from ~/.ssh/config,
/// `user@host`, `user@host:port`), installing herdr-core there if it has none.
#[tauri::command]
async fn machine_add(target: String, name: Option<String>) -> Result<Value, String> {
    let target = target.trim().to_string();
    if target.is_empty() || target.starts_with('-') || target.contains(char::is_whitespace) {
        return Err(
            "Type how ssh reaches it: a Host from ~/.ssh/config, user@host or user@host:port"
                .into(),
        );
    }
    let mut args = vec!["machine", "add", target.as_str(), "--json", "--install"];
    let name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    if let Some(n) = &name {
        args.extend(["--name", n.as_str()]);
    }
    let out = hc::run(&args).await?;
    if !out.ok() {
        return Err(out
            .stderr
            .trim()
            .lines()
            .last()
            .unwrap_or("couldn't add the machine")
            .to_string());
    }
    Ok(serde_json::from_str(out.stdout.trim()).unwrap_or(Value::Null))
}

/// A machine's health (None: this computer): the stats script's key=value
/// lines, parsed by the window.
#[tauri::command]
async fn machine_stats(machine: Option<String>) -> Result<String, String> {
    let out = hc::sh(machine.as_deref(), include_str!("stats.sh"), &[], 20).await?;
    if out.ok() {
        Ok(out.stdout)
    } else {
        Err(out.stderr.trim().to_string())
    }
}

/// The coding agents Sheepy starts. Claude Code is told to skip permission
/// prompts (the person asked for that); Codex runs with its own config.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Agent {
    Claude,
    Codex,
}

impl Agent {
    fn parse(name: Option<&str>) -> Result<Agent, String> {
        match name.map(str::trim).unwrap_or("claude") {
            "" | "claude" => Ok(Agent::Claude),
            "codex" => Ok(Agent::Codex),
            other => Err(format!("Sheepy doesn't start {other} sessions")),
        }
    }
    fn program(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Codex => "codex",
        }
    }
    /// The arguments that go on a conversation again.
    fn resume_args(self, session: &str) -> Vec<String> {
        match self {
            Agent::Claude => vec!["--resume".into(), session.into()],
            Agent::Codex => vec!["resume".into(), session.into()],
        }
    }
    /// Which agent wrote a log, and the conversation's id: Claude Code's
    /// logs are `<id>.jsonl`; Codex's are `rollout-<time>-<id>.jsonl` under
    /// ~/.codex/sessions.
    fn of_log(log: &str) -> Option<(Agent, String)> {
        let stem = std::path::Path::new(log).file_stem()?.to_str()?;
        let ok =
            |id: &str| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
        if log.contains("/.codex/") || stem.starts_with("rollout-") {
            // The id is the last five dash-separated parts (a UUID).
            let parts: Vec<&str> = stem.split('-').collect();
            if parts.len() < 6 {
                return None;
            }
            let id = parts[parts.len() - 5..].join("-");
            return ok(&id).then_some((Agent::Codex, id));
        }
        ok(stem).then(|| (Agent::Claude, stem.to_string()))
    }
}

/// Where `program` is on `machine`: its PATH, else a login shell's (the
/// answer is marked, as a login shell can print other things first: a
/// terminal's shell integration codes, greetings). Nothing if it isn't there.
pub(crate) async fn find_program(machine: Option<&str>, program: &str) -> Option<String> {
    hc::sh(machine, PROGRAM_LOOK, &[program], 20)
        .await
        .ok()
        .and_then(|o| program_path(&o.stdout, program))
        .filter(|p| hc::program_allowed(machine, p))
}

/// Finds an executable file on PATH, skipping shell functions and aliases:
/// `command -v` names a function (a `codex` wrapper in .zshrc) rather than
/// the file it runs. Failing that, asks the login shell for the real file
/// (`whence -p` in zsh, `type -P` in bash, `command -v` in a shell with
/// neither, like dash: a name that isn't a path is then refused), since its
/// PATH is the one the user has. The name goes to it in SHEEPY_PROGRAM, not
/// as $1: startup files can reset a shell's arguments (`set --`).
/// Prints the answer after SHEEPY-PATH:, or nothing.
const PROGRAM_LOOK: &str = r#"p=""; IFS=:; for d in $PATH; do if [ -f "$d/$1" ] && [ -x "$d/$1" ]; then p="$d/$1"; break; fi; done; [ -n "$p" ] || p=$(SHEEPY_PROGRAM="$1" "${SHELL:-/bin/sh}" -lic 'whence -p "$SHEEPY_PROGRAM" 2>/dev/null || type -P "$SHEEPY_PROGRAM" 2>/dev/null || command -v "$SHEEPY_PROGRAM" 2>/dev/null' 2>/dev/null | tail -1); printf 'SHEEPY-PATH:%s\n' "$p""#;

/// The programs found so far, by machine and name, for the whole app. In
/// tests, for the test's thread only, so one test's answers don't leak
/// into another's.
fn found_programs<R>(f: impl FnOnce(&mut std::collections::HashMap<String, String>) -> R) -> R {
    #[cfg(not(test))]
    {
        static FOUND: std::sync::OnceLock<Mutex<std::collections::HashMap<String, String>>> =
            std::sync::OnceLock::new();
        f(&mut FOUND.get_or_init(Default::default).lock().unwrap())
    }
    #[cfg(test)]
    {
        thread_local! {
            static FOUND: std::cell::RefCell<std::collections::HashMap<String, String>> =
                Default::default();
        }
        FOUND.with(|found| f(&mut found.borrow_mut()))
    }
}

/// How to start an agent on `machine`: its path there, found once (a login
/// shell's PATH when herdr-core's own lacks it), and the flags it always gets.
async fn agent_argv(machine: Option<&str>, agent: Agent) -> Vec<String> {
    let program = agent.program();
    let key = format!("{}\u{0}{program}", machine.unwrap_or(""));
    let cached = found_programs(|found| found.get(&key).cloned());
    let path = match cached {
        Some(p) => p,
        None => match find_program(machine, program).await {
            Some(p) => {
                found_programs(|found| found.insert(key, p.clone()));
                p
            }
            None => program.into(),
        },
    };
    match agent {
        Agent::Claude => vec![
            path,
            "--dangerously-skip-permissions".into(),
            "--settings".into(),
            asks::settings(),
        ],
        Agent::Codex => vec![path],
    }
}

/// The hosts in ~/.ssh/config a new session can go to: every `Host` name
/// without wildcards or negations (config_hosts), except git servers, which
/// take git over ssh but give no shell (github.com, a company's git host…).
/// What ssh would use for each comes from `ssh -G`, which only reads the
/// config.
#[tauri::command]
async fn ssh_hosts() -> Vec<String> {
    let mut set = tokio::task::JoinSet::new();
    for (i, host) in config_hosts().into_iter().enumerate() {
        set.spawn(async move {
            let out = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                hc::output_local(
                    hc::local_command("ssh")
                        .args(["-G", "--", &host])
                        .stdin(std::process::Stdio::null()),
                ),
            )
            .await;
            let resolved = match out {
                Ok(Ok(o)) if o.status.success() => String::from_utf8_lossy(&o.stdout).into_owned(),
                _ => String::new(),
            };
            let (user, hostname) = ssh_user_and_hostname(&resolved);
            (
                i,
                host.clone(),
                is_git_host(&host, user.as_deref(), hostname.as_deref()),
            )
        });
    }
    let mut out: Vec<(usize, String, bool)> = set.join_all().await;
    out.sort();
    out.into_iter()
        .filter(|(_, _, git)| !git)
        .map(|(_, h, _)| h)
        .collect()
}

/// `user` and `hostname` from `ssh -G`'s answer.
fn ssh_user_and_hostname(resolved: &str) -> (Option<String>, Option<String>) {
    let mut user = None;
    let mut hostname = None;
    for line in resolved.lines() {
        match line.split_once(' ') {
            Some(("user", v)) => user = Some(v.trim().to_string()),
            Some(("hostname", v)) => hostname = Some(v.trim().to_string()),
            _ => {}
        }
    }
    (user, hostname)
}

/// A git server rather than a machine to work on: it logs in as `git`, or
/// its name or address is a git service's.
fn is_git_host(name: &str, user: Option<&str>, hostname: Option<&str>) -> bool {
    if user.is_some_and(|u| u == "git") {
        return true;
    }
    let looks = |h: &str| {
        let h = h.to_ascii_lowercase();
        h.starts_with("git.")
            || h == "git"
            || [
                "github",
                "gitlab",
                "bitbucket",
                "codecommit",
                "ssh.dev.azure.com",
                "vs-ssh.visualstudio.com",
                "gitea",
                "codeberg",
            ]
            .iter()
            .any(|k| h.contains(k))
    };
    looks(name) || hostname.is_some_and(looks)
}

/// Every `Host` name in ~/.ssh/config and the files it includes, without
/// wildcards or negations.
fn config_hosts() -> Vec<String> {
    let Some(home) = hc::home() else {
        return vec![];
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut files = vec![home.join(".ssh/config")];
    let mut i = 0;
    while i < files.len() && i < 32 {
        let text = std::fs::read_to_string(&files[i]).unwrap_or_default();
        for line in text.lines() {
            let line = line.trim();
            let (key, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
            if key.eq_ignore_ascii_case("include") {
                for inc in rest.split_whitespace() {
                    let p = if let Some(r) = inc.strip_prefix("~/") {
                        home.join(r)
                    } else if inc.starts_with('/') {
                        inc.into()
                    } else {
                        home.join(".ssh").join(inc)
                    };
                    if !p.to_string_lossy().contains('*') && !files.contains(&p) {
                        files.push(p);
                    }
                }
            } else if key.eq_ignore_ascii_case("host") {
                for h in rest.split_whitespace() {
                    if !h.contains(['*', '?', '!']) {
                        seen.insert(h.to_string());
                    }
                }
            }
        }
        i += 1;
    }
    seen.into_iter().collect()
}

/// What `herdr-core run --json` answered: the new terminal's address, or its
/// error in plain words (`{"error": {"kind", "message", "hint"}}`).
fn started(out: &hc::Out, machine: Option<&str>, folder: Option<&str>) -> Result<String, String> {
    let v: Value = serde_json::from_str(out.stdout.trim())
        .or_else(|_| serde_json::from_str(out.stderr.trim()))
        .unwrap_or(Value::Null);
    if let Some(a) = v.get("address").and_then(Value::as_str) {
        return Ok(a.to_string());
    }
    let host = machine.unwrap_or("this computer");
    let err = v.get("error");
    let message = err
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let kind = err
        .and_then(|e| e.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // The program that failed to start is named in the message: cannot start "codex": ...
    let program = message.split('"').nth(1).unwrap_or("claude");
    // By its name, when it's a path (/opt/bin/codex: Codex).
    let name = match program.rsplit('/').next().unwrap_or(program) {
        "claude" => "Claude Code",
        "codex" => "Codex",
        other => other,
    };
    let text = if kind == "spawn_failed" && message.contains("No such file or directory") {
        match folder {
            Some(f) => {
                format!("There's no folder {f} on {host} (or {name} isn't installed there).")
            }
            None => format!("{name} isn't installed on {host} ({program} wasn't found)."),
        }
    } else if !message.is_empty() {
        message
    } else {
        out.stderr
            .trim()
            .lines()
            .last()
            .unwrap_or("couldn't start it")
            .to_string()
    };
    log::warn!(
        "starting a session on {host} failed: {text} (stdout: {}; stderr: {})",
        out.stdout.trim(),
        out.stderr.trim()
    );
    Err(text)
}

/// Ends a session: its program (Claude Code), then its terminal. Its log
/// stays, so it can be resumed later (Archived).
///
/// A terminal started with --keep (as Sheepy starts sessions) gets a shell
/// in place of a program that ends, and only a finished terminal can be
/// removed: so keep goes off first, and removing waits for it to finish.
#[tauri::command]
async fn close_session(address: String) -> Result<(), String> {
    let _ = hc::run(&["keep", &address, "--off"]).await;
    let kill = hc::run(&["kill", &address]).await?;
    let mut finished = false;
    for _ in 0..30 {
        let got = hc::run(&["get", &address, "--json"]).await?;
        let state = serde_json::from_str::<Value>(got.stdout.trim())
            .ok()
            .and_then(|v| v.get("state").and_then(Value::as_str).map(String::from));
        // Gone already, or no longer running.
        if !got.ok() || state.as_deref().is_some_and(|s| s != "live") {
            finished = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    let rm = hc::run(&["rm", &address]).await?;
    let gone = rm.ok() || core_error(&rm).contains("no terminal");
    log::info!(
        "closing {address}: kill {}, finished {finished}, rm {}",
        kill.code,
        rm.code
    );
    if gone {
        Ok(())
    } else {
        let e = core_error(&rm);
        log::warn!("closing {address} failed: {e}");
        Err(format!("Couldn't close it: {e}"))
    }
}

/// Restarts a session: ends its Claude Code and starts it again on the same
/// conversation (--resume), in the same folder, machine, group and window
/// labels. `log`: the session's log, whose name is its id. The new address.
#[tauri::command]
async fn restart_session<R: Runtime>(
    app: AppHandle<R>,
    address: String,
    log: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = hc::machine_of(&address).map(String::from);
    let r = restart_timed(&mut clock, address, log, model, effort).await;
    timing::timed(&app, "restart", on.as_deref(), &r, &clock);
    r
}

async fn restart_timed(
    clock: &mut timing::Clock,
    address: String,
    log: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, String> {
    let (agent, session) = Agent::of_log(&log).ok_or("couldn't tell which conversation this is")?;
    // A model or effort to restart with (Codex changes its effort only at start).
    let flags = match agent {
        Agent::Claude => launch_flags(model.as_deref(), effort.as_deref())?,
        Agent::Codex => codex_flags(model.as_deref(), effort.as_deref())?,
    };
    let got = hc::run(&["get", &address, "--json"]).await?;
    let t: Value = serde_json::from_str(got.stdout.trim()).map_err(|_| core_error(&got))?;
    let machine = hc::machine_of(&address).map(String::from);
    let folder = t
        .pointer("/foreground/cwd")
        .or(t.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    // The labels that place it: its group, and the window it's in.
    let labels: Vec<String> = t
        .get("labels")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter(|(k, _)| {
                    k.as_str() == "sheepy.group" || k.as_str() == "where" || k.starts_with("herdr.")
                })
                .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
                .collect()
        })
        .unwrap_or_default();
    clock.step("look");
    close_session(address.clone()).await?;
    clock.step("close");
    let mut args: Vec<String> = vec![
        "run".into(),
        "--bg".into(),
        "--json".into(),
        "--no-parent".into(),
        "--keep".into(),
    ];
    if !folder.is_empty() {
        args.extend(["--cwd".into(), folder.clone()]);
    }
    if let Some(m) = &machine {
        args.extend(["--on".into(), m.clone()]);
    }
    for l in labels {
        args.extend(["--label".into(), l]);
    }
    args.push("--".into());
    args.extend(agent_argv(machine.as_deref(), agent).await);
    args.extend(agent.resume_args(&session));
    args.extend(flags);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::run(&refs).await?;
    let new = started(
        &out,
        machine.as_deref(),
        (!folder.is_empty()).then_some(folder.as_str()),
    )?;
    clock.step("start");
    log::info!("restarted {address} as {new} (session {session})");
    Ok(new)
}

/// Forks a session: a new one in Sheepy's chat with its conversation so far
/// (Claude Code's --fork-session, Codex's thread/fork), in the same folder,
/// machine and group, named `title`. The original goes on as it was.
/// `log`: the session's log, whose name is its id. `at`: where in the
/// conversation to fork from (a Claude Code reply's uuid, a Codex turn's
/// id), else all of it. The new address.
#[tauri::command]
async fn fork_session<R: Runtime>(
    app: AppHandle<R>,
    address: String,
    log: String,
    title: String,
    at: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = hc::machine_of(&address).map(String::from);
    let r = fork_timed(&mut clock, address, log, title, at).await;
    timing::timed(&app, "fork", on.as_deref(), &r, &clock);
    r
}

async fn fork_timed(
    clock: &mut timing::Clock,
    address: String,
    log: String,
    title: String,
    at: Option<String>,
) -> Result<String, String> {
    let (agent, session) = Agent::of_log(&log).ok_or("couldn't tell which conversation this is")?;
    let at = at.filter(|a| !a.is_empty());
    if at.as_deref().is_some_and(|a| !valid_point(a)) {
        return Err("not a point in the conversation".into());
    }
    let got = hc::run(&["get", &address, "--json"]).await?;
    let t: Value = serde_json::from_str(got.stdout.trim()).map_err(|_| core_error(&got))?;
    let machine = hc::machine_of(&address).map(String::from);
    // Its folder: Claude Code finds a conversation only from there.
    let folder = t
        .pointer("/foreground/cwd")
        .or(t.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let group = t.pointer("/labels/sheepy.group").and_then(Value::as_str);
    let name = session_name(&title);
    clock.step("look");
    let (new, key) = start_helper(
        machine.as_deref(),
        &folder,
        group,
        agent,
        &session,
        name.as_deref(),
        Some(at.as_deref().unwrap_or("")),
    )
    .await?;
    clock.step("start");
    if let Err(e) = ready(clock, machine.as_deref(), &key).await {
        let _ = hc::run(&["kill", &new]).await;
        let _ = hc::run(&["rm", &new]).await;
        return Err(format!("the fork didn't start: {e}"));
    }
    log::info!("forked {address} (session {session}) as {new}");
    Ok(new)
}

/// Ends process $1, if it's still program $2, and everything it started:
/// an agent is often a launcher with the real program (and its MCP servers)
/// below it, and ending only the launcher would leave the program running
/// on its own. SIGTERM to all of them, then up to 10 s for all to go (a
/// zombie, ended but not yet reaped, counts as gone). Exit 0: stopped (or
/// already gone); 3: it's something else now; 4: something still runs.
const STOP: &str = r#"a=$(ps -o args= -p "$1" 2>/dev/null) || { echo gone; exit 0; }
case "$a" in *"$2"*) ;; *) echo "not $2"; exit 3 ;; esac
tree=$(ps -e -o pid= -o ppid=)
all=$1; next=$1
while [ -n "$next" ]; do
  kids=$(printf '%s\n' "$tree" | awk -v want=" $next " 'index(want, " " $2 " ") { print $1 }' | tr '\n' ' ')
  all="$all $kids"; next=$(echo $kids)
done
alive() { kill -0 "$1" 2>/dev/null && case "$(ps -o stat= -p "$1" 2>/dev/null)" in Z*) false ;; *) true ;; esac; }
any() { for p in $all; do alive "$p" && return 0; done; return 1; }
kill -TERM $all 2>/dev/null
i=0; while any && [ $i -lt 40 ]; do sleep 0.25; i=$((i+1)); done
any && { echo running; exit 4; }
echo stopped"#;

/// An agent's settings file on a machine ("claude": ~/.claude/settings.json,
/// "codex": ~/.codex/config.toml): { path, text, exists }.
#[tauri::command]
async fn agent_settings_read(machine: Option<String>, agent: String) -> Result<Value, String> {
    settings::read(machine.as_deref(), &agent).await
}

/// A file an agent pointed to, for the viewer beside the conversation, on
/// `machine` (None: this computer): { path, size, mtime, text, data }, the
/// text left out when it's unchanged since `known`, and its bytes (`data`,
/// base64) instead of text when `binary` (an image in a Markdown file).
#[tauri::command]
async fn read_file(
    machine: Option<String>,
    path: String,
    known: Option<files::Known>,
    binary: Option<bool>,
) -> Result<files::FileRead, String> {
    files::read(machine.as_deref(), &path, known, binary.unwrap_or(false)).await
}

/// A file an agent named by a relative path that isn't in its session's
/// folder, looked for in the folders it worked in (`places`, the most
/// recent first) on `machine` (None: this computer): the files found there
/// (files::find_written).
#[tauri::command]
async fn find_written(
    machine: Option<String>,
    places: Vec<String>,
    written: String,
) -> Result<Vec<String>, String> {
    files::find_written(machine.as_deref(), &places, &written).await
}

/// Whether the files the links in an agent's message name are on `machine`
/// (None: this computer), so a path that isn't there is drawn as missing:
/// each path checked, with the files it is (none: not there). Full paths
/// where they are, relative ones in `places`, the folders the agent worked
/// in (files::locate). A path that wasn't checked is left out.
#[tauri::command]
async fn locate_files(
    machine: Option<String>,
    places: Vec<String>,
    paths: Vec<String>,
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    files::locate(machine.as_deref(), &places, &paths).await
}

/// Adds the person's comments on a document to its comments file on
/// `machine` (None: this computer), ~/.sheepy/comments/`name`: `records`
/// as JSON lines, appended. Only a hashed name in that folder is written
/// (src-tauri/src/comments.rs). The file's full path there.
#[tauri::command]
async fn comments_append(
    machine: Option<String>,
    name: String,
    records: Vec<Value>,
) -> Result<String, String> {
    comments::append(machine.as_deref(), &name, &records).await
}

/// The person's full name, as macOS has it for their account; None when
/// there isn't one (the window then says "User").
#[tauri::command]
async fn user_name() -> Option<String> {
    comments::user_name().await
}

/// Saves an agent's settings file, after checking it parses, keeping a backup.
#[tauri::command]
async fn agent_settings_write(
    machine: Option<String>,
    agent: String,
    text: String,
) -> Result<String, String> {
    settings::write(machine.as_deref(), &agent, &text).await
}

/// Whether a newer Sheepy is released: { current, latest, newer }. A
/// development build never asks.
#[tauri::command]
async fn update_check<R: Runtime>(app: AppHandle<R>) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    if cfg!(debug_assertions) {
        return Ok(serde_json::json!({ "current": current, "latest": null, "newer": false }));
    }
    let (latest, notes) = setup::latest_release().await?;
    let newer = setup::newer(&latest, &current);
    Ok(serde_json::json!({ "current": current, "latest": latest, "newer": newer, "notes": notes }))
}

/// Installs the latest release over this Sheepy, then restarts into it.
#[tauri::command]
async fn update_install(app: AppHandle) -> Result<(), String> {
    setup::install_update().await?;
    app.restart();
}

/// Finds Claude Code's and Codex's programs on a machine ahead of time, so
/// starting a session there doesn't wait for a login shell. Which were found.
#[tauri::command]
async fn prewarm(machine: Option<String>) -> Vec<String> {
    let mut found = vec![];
    for agent in [Agent::Claude, Agent::Codex] {
        let argv = agent_argv(machine.as_deref(), agent).await;
        if argv[0].contains('/') {
            found.push(agent.program().to_string());
        }
    }
    found
}

/// What your computer has of what Sheepy needs (herdr-core, encontra, Claude
/// Code, Codex), for the setup screen.
#[tauri::command]
async fn setup_status() -> Value {
    setup::status().await
}

/// Installs one of Sheepy's helpers: "herdr-core" (your computer) or
/// "encontra" (your computer, or `machine`).
#[tauri::command]
async fn setup_install(item: String, machine: Option<String>) -> Result<String, String> {
    match item.as_str() {
        "herdr-core" => setup::install_herdr_core().await,
        "encontra" => setup::install_encontra(machine.as_deref()).await,
        other => Err(format!("Sheepy doesn't install {other}")),
    }
}

/// encontra on a machine Sheepy reaches, installed if it's missing: what
/// was done, or nothing when it was already there.
#[tauri::command]
async fn ensure_encontra(machine: Option<String>) -> Result<Option<String>, String> {
    setup::ensure_encontra(machine.as_deref()).await
}

/// The models Codex offers on a machine, for the new-session palette.
#[tauri::command]
async fn codex_models(machine: Option<String>) -> Result<Value, String> {
    let argv = agent_argv(machine.as_deref(), Agent::Codex).await;
    logs::codex_models(machine.as_deref(), &argv[0]).await
}

/// Ends a session running outside Sheepy (it and everything it started),
/// without resuming it here: for a second copy of a conversation Sheepy
/// already has.
#[tauri::command]
async fn end_outside(machine: Option<String>, pid: u64, agent: String) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if pid < 2 {
        return Err("not a process".into());
    }
    stop_agent(machine.as_deref(), pid, kind, "quit it where it runs").await?;
    log::info!("ended {} {pid} outside Sheepy", kind.program());
    Ok("ended".into())
}

/// Ends process `pid` on `machine` and everything it started (STOP), if
/// it's still `kind`'s program. `quit_it`: what the person can do when it
/// doesn't stop.
async fn stop_agent(
    machine: Option<&str>,
    pid: u64,
    kind: Agent,
    quit_it: &str,
) -> Result<(), String> {
    let out = hc::sh(machine, STOP, &[&pid.to_string(), kind.program()], 30).await?;
    match out.code {
        0 => Ok(()),
        3 => Err(format!("process {pid} isn't {} any more", kind.program())),
        4 => Err(format!("it didn't stop: {quit_it}")),
        _ => Err(format!("couldn't stop it: {}", out.stderr.trim())),
    }
}

/// The sessions running on a machine (Claude Code and Codex), for showing
/// the ones Sheepy didn't start.
#[tauri::command]
async fn discover(machine: Option<String>) -> Result<Value, String> {
    logs::discover(machine.as_deref()).await
}

/// Codex's own list of its tasks on a machine, named as Codex names them:
/// the window lists the ones not running with the sessions it can resume.
#[tauri::command]
async fn codex_tasks(machine: Option<String>) -> Result<Value, String> {
    logs::codex_tasks(machine.as_deref()).await
}

/// Continues a session that runs outside Sheepy here: ends its process
/// there (a polite SIGTERM, only if it's still that agent), waits for it to
/// go, then resumes the same conversation in a Sheepy terminal in its
/// folder. The new address.
#[tauri::command]
async fn take_over<R: Runtime>(
    app: AppHandle<R>,
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if pid < 2 {
        return Err("not a process".into());
    }
    stop_agent(
        machine.as_deref(),
        pid,
        kind,
        "quit it where it runs, then try again",
    )
    .await?;
    log::info!("took over {} {pid} ({session})", kind.program());
    resume(app, machine, cwd, session, title, Some(agent)).await
}

/// Where Sheepy writes its log.
#[tauri::command]
fn log_dir(app: AppHandle) -> Result<String, String> {
    app.path()
        .app_log_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

/// The path in the lookup's marked answer: what follows "SHEEPY-PATH:", from
/// its last "/" run that starts a path (escape codes before it dropped).
fn program_path(out: &str, program: &str) -> Option<String> {
    let line = out
        .lines()
        .rev()
        .find_map(|l| l.split_once("SHEEPY-PATH:").map(|(_, p)| p))?;
    let line = line.rsplit(['\x07', '\x1b']).next().unwrap_or(line).trim();
    let start = line.find('/')?;
    let path = &line[start..];
    (path.ends_with(&format!("/{program}")) && !path.contains(char::is_whitespace))
        .then(|| path.to_string())
}

/// Resumes a session that isn't running: Claude Code with --resume, in its
/// own folder (Claude finds a session only from there), on its machine, in a
/// herdr-core terminal that stays alive. Its address.
#[tauri::command]
async fn resume<R: Runtime>(
    app: AppHandle<R>,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = machine.clone();
    let r = resume_timed(&mut clock, machine, project, session, title, agent).await;
    timing::timed(&app, "resume", on.as_deref(), &r, &clock);
    r
}

async fn resume_timed(
    clock: &mut timing::Clock,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
) -> Result<String, String> {
    let kind = Agent::parse(agent.as_deref())?;
    // In Sheepy's chat first, in a terminal when that can't start.
    if valid_session_id(&session) {
        match start_helper(
            machine.as_deref(),
            &project,
            None,
            kind,
            &session,
            None,
            None,
        )
        .await
        {
            Ok((address, key)) => {
                clock.step("start");
                match ready(clock, machine.as_deref(), &key).await {
                    Ok(()) => return Ok(address),
                    Err(e) => {
                        log::warn!("{address}: {e}; resuming in a terminal");
                        let _ = hc::run(&["kill", &address]).await;
                        let _ = hc::run(&["rm", &address]).await;
                    }
                }
            }
            Err(e) => log::warn!("the chat couldn't start ({e}); resuming in a terminal"),
        }
    }
    let r = resume_in_terminal(machine, project, session, title, agent).await;
    clock.step("terminal");
    r
}

/// A conversation's id as the agents make them: letters, digits, dashes.
fn valid_session_id(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// A point to fork a conversation from: a message's or a turn's id (a
/// uuid), never one that reads as an option.
fn valid_point(s: &str) -> bool {
    s.len() <= 64 && !s.starts_with('-') && valid_session_id(s)
}

/// Resumes a session in a terminal of its own (its agent's own screen).
async fn resume_in_terminal(
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
) -> Result<String, String> {
    let agent = Agent::parse(agent.as_deref())?;
    if session.is_empty()
        || !session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("not a session id".into());
    }
    let where_label = format!(
        "where=Resumed / {}",
        title.unwrap_or_else(|| session[..8.min(session.len())].to_string())
    );
    let mut args: Vec<String> = vec![
        "run".into(),
        "--bg".into(),
        "--json".into(),
        "--no-parent".into(),
        "--keep".into(),
    ];
    if !project.is_empty() {
        args.extend(["--cwd".into(), project]);
    }
    if let Some(m) = &machine {
        args.extend(["--on".into(), m.clone()]);
    }
    args.extend(["--label".into(), where_label, "--".into()]);
    args.extend(agent_argv(machine.as_deref(), agent).await);
    args.extend(agent.resume_args(&session));
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::run(&refs).await?;
    started(&out, machine.as_deref(), None)
}

/// Puts a session in a group of the person's (its `sheepy.group` label), or
/// back in its Herdr window with an empty name.
#[tauri::command]
async fn set_group(address: String, group: String) -> Result<(), String> {
    let group: String = group
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(60)
        .collect();
    let pair = format!("sheepy.group={group}");
    let out = hc::run(&["label", &address, &pair]).await?;
    if out.ok() {
        Ok(())
    } else {
        Err(out.stderr.trim().to_string())
    }
}

/// Starts a new Claude Code session in `folder` on `machine`, in a
/// herdr-core terminal that stays alive, in `group` when given. A host from
/// ~/.ssh/config herdr-core doesn't reach yet is added first (with herdr-core
/// installed there if it has none). Its address.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the window's named fields, one each
async fn new_session<R: Runtime>(
    app: AppHandle<R>,
    machine: Option<String>,
    folder: Option<String>,
    group: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    create: Option<bool>,
    agent: Option<String>,
    structured: Option<bool>,
    title: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = machine.clone();
    let r = start_session(
        &mut clock, machine, folder, group, model, effort, create, agent, structured, title,
    )
    .await;
    timing::timed(&app, "new", on.as_deref(), &r, &clock);
    r
}

#[allow(clippy::too_many_arguments)]
async fn start_session(
    clock: &mut timing::Clock,
    machine: Option<String>,
    folder: Option<String>,
    group: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    create: Option<bool>,
    agent: Option<String>,
    structured: Option<bool>,
    title: Option<String>,
) -> Result<String, String> {
    let agent = Agent::parse(agent.as_deref())?;
    // Its name, when the window gave one (a random one): the agent keeps it.
    let name = title.as_deref().and_then(session_name);
    // Sessions start in Sheepy's chat unless asked otherwise, and fall back
    // to a terminal when the chat can't start there.
    let structured = structured.unwrap_or(true);
    let flags = match agent {
        Agent::Claude => launch_flags(model.as_deref(), effort.as_deref())?,
        Agent::Codex => codex_flags(model.as_deref(), effort.as_deref())?,
    };
    if let Some(m) = &machine {
        let known = hc::run(&["machine", "ls", "--json"]).await?;
        let listed = serde_json::from_str::<Value>(known.stdout.trim())
            .ok()
            .and_then(|v| v.get("machines").cloned())
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .iter()
            .any(|x| x.get("name").and_then(Value::as_str) == Some(m.as_str()));
        if !listed {
            if m.starts_with('-') || m.contains(char::is_whitespace) {
                return Err("not a host".into());
            }
            let out = hc::run(&["machine", "add", m, "--name", m, "--install", "--json"]).await?;
            if !out.ok() {
                return Err(format!(
                    "couldn't connect {m}: {}",
                    out.stderr.trim().lines().last().unwrap_or("")
                ));
            }
        }
        clock.step("machine");
    }
    let mut args: Vec<String> = vec![
        "run".into(),
        "--bg".into(),
        "--json".into(),
        "--no-parent".into(),
        "--keep".into(),
    ];
    // No folder: the home folder (on another machine herdr-core starts there;
    // on this one it would start where herdr-core itself runs, "/").
    let folder = folder
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .or_else(|| {
            if machine.is_none() {
                hc::home().and_then(|h| h.to_str().map(String::from))
            } else {
                None
            }
        });
    if folder.as_deref().is_some_and(|f| f.starts_with('-')) {
        return Err("not a folder".into());
    }
    // The folder's state and the agent's program, looked up at once (the
    // program is usually known already: prewarm finds it when a machine
    // connects).
    let (place_check, program) = tokio::join!(
        async {
            match &folder {
                Some(f) => Some(folder_state_on(machine.as_deref(), f).await),
                None => None,
            }
        },
        agent_argv(machine.as_deref(), agent)
    );
    clock.step("look");
    if let Some(f) = &folder {
        // The folder as it is on that machine: there, a file, or not yet.
        let place = machine.as_deref().unwrap_or("this computer");
        let (state, path) = place_check
            .expect("checked above")
            .map_err(|e| format!("couldn't check {f} on {place}: {e}"))?;
        match state.as_str() {
            "dir" => {}
            "file" => return Err(format!("{path} on {place} is a file, not a folder")),
            _ if create.unwrap_or(false) => {
                let out = hc::sh(machine.as_deref(), r#"mkdir -p -- "$1""#, &[&path], 20).await?;
                if out.code != 0 {
                    return Err(format!(
                        "couldn't create {path} on {place}: {}",
                        out.stderr.trim()
                    ));
                }
                log::info!("created {path} on {place}");
                clock.step("create");
            }
            _ => return Err(format!("{MISSING_FOLDER}{path}")),
        }
        args.extend(["--cwd".into(), path]);
    }
    if let Some(m) = &machine {
        args.extend(["--on".into(), m.clone()]);
    }
    if let Some(g) = group
        .map(|g| g.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|g| !g.is_empty())
    {
        args.extend([
            "--label".into(),
            format!("sheepy.group={}", g.chars().take(60).collect::<String>()),
        ]);
    }
    if let Some(n) = &name {
        args.extend(["--label".into(), format!("sheepy.title={n}")]);
    }
    let mut terminal_args = args.clone();
    terminal_args.push("--".into());
    terminal_args.extend(program.clone());
    terminal_args.extend(flags);
    if let (Some(n), Agent::Claude) = (&name, agent) {
        terminal_args.extend(["--name".into(), n.clone()]);
    }
    let mut in_chat = false;
    let mut address = None;
    if structured {
        // Through the agent's own protocol (agentd): the helper runs it.
        // Without --keep: when the helper ends, so does its terminal.
        args.retain(|a| a != "--keep");
        let key = agentd::new_key();
        args.extend(helper_labels(&key, agent));
        args.push("--".into());
        args.extend(agentd::helper_argv(
            &key,
            agent.program(),
            &program[0],
            None,
            model.as_deref(),
            effort.as_deref(),
            name.as_deref(),
        ));
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let run = hc::run(&refs)
            .await
            .and_then(|out| started(&out, machine.as_deref(), folder.as_deref()));
        clock.step("start");
        match run {
            Ok(a) => match ready(clock, machine.as_deref(), &key).await {
                Ok(()) => {
                    in_chat = true;
                    address = Some(a);
                }
                Err(e) => {
                    log::warn!("{a}: {e}; starting it in a terminal");
                    let _ = hc::run(&["kill", &a]).await;
                    let _ = hc::run(&["rm", &a]).await;
                }
            },
            Err(e) => log::warn!("the chat couldn't start ({e}); starting it in a terminal"),
        }
    }
    let address = match address {
        Some(a) => a,
        None => {
            let refs: Vec<&str> = terminal_args.iter().map(String::as_str).collect();
            let out = hc::run(&refs).await?;
            let a = started(&out, machine.as_deref(), folder.as_deref())?;
            clock.step("terminal");
            a
        }
    };
    log::info!(
        "started {address} on {} in {}",
        machine.as_deref().unwrap_or("this computer"),
        folder.as_deref().unwrap_or("~"),
    );
    if agent == Agent::Claude && !in_chat {
        tauri::async_runtime::spawn(trust_folder(address.clone()));
    }
    Ok(address)
}

/// A session's name as given: one line, its spaces single, at most 60
/// characters, and not one a program could take for an option.
fn session_name(title: &str) -> Option<String> {
    let name: String = title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .take(60)
        .collect();
    let name = name.trim().to_string();
    (!name.is_empty() && !name.starts_with('-')).then_some(name)
}

/// The id of the herdr-core holder on `machine` (None: this computer): the
/// process keeping its terminals alive. It changes only when that process
/// starts again (the machine or herdr-core restarted), taking every terminal
/// with it, so it tells a restart from a session that was ended.
#[tauri::command]
async fn herdr_holder(machine: Option<String>) -> Result<Option<String>, String> {
    let out = match machine.as_deref() {
        None => hc::run(&["server", "status", "--json"]).await?,
        Some(m) => {
            hc::sh(
                Some(m),
                r#"exec "$(command -v hc || echo "$HOME/.local/bin/hc")" server status --json"#,
                &[],
                20,
            )
            .await?
        }
    };
    if out.code != 0 {
        return Err(out.stderr.trim().to_string());
    }
    Ok(holder_of(&out.stdout))
}

/// The current holder's id in `hc server status --json`.
fn holder_of(status: &str) -> Option<String> {
    let v: Value = serde_json::from_str(status.trim()).ok()?;
    let id = v.get("holder")?.get("instance")?.as_str()?.trim();
    (!id.is_empty()).then(|| id.to_string())
}

/// The labels of a terminal whose agent a helper runs: its key and agent.
fn helper_labels(key: &str, agent: Agent) -> Vec<String> {
    vec![
        "--label".into(),
        format!("{}={key}", agentd::KEY_LABEL),
        "--label".into(),
        format!("{}={}", agentd::AGENT_LABEL, agent.program()),
    ]
}

/// Waits for a helper to take messages (20 s at most), timing it: "ready",
/// of which "agent" was its agent getting going, as the helper saw it.
async fn ready(clock: &mut timing::Clock, machine: Option<&str>, key: &str) -> Result<(), String> {
    let r = agentd::wait_ready(machine, key, 20).await;
    clock.step("ready");
    if let Ok(Some(ms)) = r {
        clock.add("agent", ms);
    }
    r.map(|_| ())
}

/// Starts a helper resuming `session` in `cwd` on `machine` (in `group`
/// when given): a conversation from a terminal, carried on in Sheepy's chat.
async fn start_helper(
    machine: Option<&str>,
    cwd: &str,
    group: Option<&str>,
    agent: Agent,
    session: &str,
    title: Option<&str>,
    // A fork (Some): of the whole conversation (""), or through a point in it.
    fork: Option<&str>,
) -> Result<(String, String), String> {
    let program = agent_argv(machine, agent).await;
    let key = agentd::new_key();
    let mut args: Vec<String> = vec![
        "run".into(),
        "--bg".into(),
        "--json".into(),
        "--no-parent".into(),
    ];
    if !cwd.is_empty() {
        args.extend(["--cwd".into(), cwd.into()]);
    }
    if let Some(m) = machine {
        args.extend(["--on".into(), m.into()]);
    }
    if let Some(g) = group.map(str::trim).filter(|g| !g.is_empty()) {
        args.extend([
            "--label".into(),
            format!("sheepy.group={}", g.chars().take(60).collect::<String>()),
        ]);
    }
    if let Some(t) = title.map(str::trim).filter(|t| !t.is_empty()) {
        args.extend([
            "--label".into(),
            format!("sheepy.title={}", t.chars().take(90).collect::<String>()),
        ]);
    }
    args.extend(helper_labels(&key, agent));
    args.push("--".into());
    args.extend(agentd::helper_argv(
        &key,
        agent.program(),
        &program[0],
        Some(session),
        None,
        None,
        // A resumed conversation keeps the name in its log; a fork has its own.
        if fork.is_some() { title } else { None },
    ));
    if let Some(at) = fork {
        args.extend(["--fork".into(), "1".into()]);
        if !at.is_empty() {
            args.extend(["--fork-at".into(), at.into()]);
        }
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::run(&refs).await?;
    Ok((started(&out, machine, None)?, key))
}

/// The extension a pasted image is saved with: only pictures' own.
fn image_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpeg"),
        "gif" => Some("gif"),
        "webp" => Some("webp"),
        _ => None,
    }
}

const SAVE_IMAGE: &str = r#"mkdir -p "$HOME/.sheepy/images" && cat > "$HOME/.sheepy/images/$1" && echo "$HOME/.sheepy/images/$1""#;

/// Saves an image pasted into a session's message box (`data`: base64) on
/// that session's machine, for an agent in a terminal to read: its path.
#[tauri::command]
async fn save_image(machine: Option<String>, ext: String, data: String) -> Result<String, String> {
    use base64::Engine;
    let ext = image_ext(&ext).ok_or("not an image")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|_| "not an image".to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let name = format!("pasted-{stamp}.{ext}");
    match machine.as_deref() {
        None => {
            let home = hc::home().ok_or("no home folder")?;
            let dir = home.join(".sheepy").join("images");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let path = dir.join(&name);
            std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
            Ok(path.to_string_lossy().into_owned())
        }
        Some(m) => {
            let code =
                hc::exec_with_input(m, &["sh", "-c", SAVE_IMAGE, "sh", &name], &bytes, 60).await?;
            if code != 0 {
                return Err(format!("couldn't save the image on {m}"));
            }
            Ok(format!("~/.sheepy/images/{name}"))
        }
    }
}

/// A command for the helper running a session (send, answer, interrupt,
/// model, effort, mode, stop).
#[tauri::command]
async fn agent_command(machine: Option<String>, key: String, command: Value) -> Result<(), String> {
    agentd::command(machine.as_deref(), &key, &command).await
}

/// Every helper's state on a machine (each with its key), for the sidebar.
#[tauri::command]
async fn agent_states(machine: Option<String>) -> Result<Vec<Value>, String> {
    agentd::states(machine.as_deref()).await
}

/// Clears the folders of helpers that ended on a machine (`running`: the
/// keys of its live helper terminals). The keys cleared.
#[tauri::command]
async fn agent_clean(machine: Option<String>, running: Vec<String>) -> Result<Vec<String>, String> {
    agentd::clean(machine.as_deref(), &running).await
}

/// Restarts a session's helper on this Sheepy's (an update brought a newer
/// one): the same conversation, folder, group and name. Its new address.
#[tauri::command]
async fn agent_restart(
    address: String,
    key: String,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    group: Option<String>,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if !valid_session_id(&session) {
        return Err("not a session".into());
    }
    let machine = address.split_once('/').map(|(m, _)| m.to_string());
    agentd::stop(machine.as_deref(), &key).await?;
    let _ = hc::run(&["rm", &address]).await;
    let (new, _) = start_helper(
        machine.as_deref(),
        &cwd,
        group.as_deref(),
        kind,
        &session,
        title.as_deref(),
        None,
    )
    .await?;
    log::info!("restarted {address}'s helper on this Sheepy's: {new}");
    Ok(new)
}

/// Where a helper writes its events, on its machine: followed like a log.
#[tauri::command]
async fn agent_events(machine: Option<String>, key: String) -> Result<String, String> {
    agentd::events_file(machine.as_deref(), &key).await
}

/// Open in terminal: the helper stops (and the agent with it; the
/// conversation stays in its log), then the same conversation goes on in a
/// terminal of its own, in its folder and group. Its address.
#[tauri::command]
async fn agent_to_terminal(
    address: String,
    key: String,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    group: Option<String>,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    let machine = address.split_once('/').map(|(m, _)| m.to_string());
    agentd::stop(machine.as_deref(), &key).await?;
    let _ = hc::run(&["rm", &address]).await;
    let new = resume_in_terminal(machine.clone(), cwd, session, title, Some(agent)).await?;
    if let Some(g) = group.filter(|g| !g.trim().is_empty()) {
        let _ = set_group(new.clone(), g).await;
    }
    log::info!("moved {address} ({}) to a terminal: {new}", kind.program());
    Ok(new)
}

/// Back to Sheepy's chat: the agent in a terminal stops (only if it's still
/// that agent), then its conversation goes on through a helper, in its
/// folder and group. Its address.
#[tauri::command]
async fn agent_from_terminal(
    address: String,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    group: Option<String>,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if pid < 2
        || session.is_empty()
        || !session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("not a session".into());
    }
    let machine = address.split_once('/').map(|(m, _)| m.to_string());
    stop_agent(
        machine.as_deref(),
        pid,
        kind,
        "quit it in the terminal, then try again",
    )
    .await?;
    let _ = hc::run(&["rm", &address]).await;
    let (new, _) = start_helper(
        machine.as_deref(),
        &cwd,
        group.as_deref(),
        kind,
        &session,
        title.as_deref(),
        None,
    )
    .await?;
    log::info!(
        "moved {address} ({}) to Sheepy's chat: {new}",
        kind.program()
    );
    Ok(new)
}

/// Reconnects a machine herdr-core marked as needing a login, once the
/// person's credentials work again. `herdr-core machine login` wants a
/// terminal (it can ask for a password or code), so it runs under `script`,
/// which gives it one; with working keys it asks nothing and connects. If
/// it still wants something typed, that's said, and the person runs it in a
/// terminal.
#[tauri::command]
async fn machine_login(machine: String) -> Result<String, String> {
    if !valid_machine_name(&machine) {
        return Err("not a machine name".into());
    }
    let bin = hc::bin();
    let run = hc::output_local(
        hc::local_command("script")
            .args(["-q", "/dev/null"])
            .arg(&bin)
            .args(["machine", "login", &machine])
            .stdin(std::process::Stdio::null()),
    );
    let out = tokio::time::timeout(std::time::Duration::from_secs(45), run)
        .await
        .map_err(|_| format!("{machine} is still asking for a login: run `herdr-core machine login {machine}` in a terminal"))?
        .map_err(|e| format!("couldn't run herdr-core: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).replace('\r', "");
    let answer = login_answer(&text, &machine);
    log::info!(
        "reconnecting {machine}: {}",
        answer.as_ref().map_or_else(|e| e.as_str(), |o| o.as_str())
    );
    answer
}

/// A machine's name as herdr-core takes it: letters, digits, `.`, `-`, `_`.
fn valid_machine_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c))
}

/// What `herdr-core machine login` printed: connected, or why not.
fn login_answer(text: &str, machine: &str) -> Result<String, String> {
    if let Some(line) = text.lines().rev().find(|l| l.contains("logged in to")) {
        if line.trim_end().ends_with("connected") {
            return Ok(format!("{machine} is connected again"));
        }
        return Err(line.trim().to_string());
    }
    let error = text.lines().rev().find_map(|l| {
        let v: Value = serde_json::from_str(l.trim()).ok()?;
        v.pointer("/error/message")
            .and_then(Value::as_str)
            .map(String::from)
    });
    Err(match error {
        Some(e) => format!("{machine}: {e}"),
        None => format!(
            "{machine} didn't reconnect: run `herdr-core machine login {machine}` in a terminal"
        ),
    })
}

/// What new_session answers when the folder isn't there yet (then the path):
/// the window offers to create it.
const MISSING_FOLDER: &str = "missing-folder:";

/// Prints the state of folder $1 ("~" and "~/…" meaning the home folder)
/// and its full path, tab-separated.
const FOLDER_STATE: &str = r#"d=$1
case "$d" in "~") d=$HOME ;; "~/"*) d="$HOME/${d#??}" ;; esac
if [ -d "$d" ]; then s=dir; elif [ -e "$d" ]; then s=file; else s=missing; fi
printf '%s\t%s\n' "$s" "$d""#;

/// A folder on `machine` ("~" and "~/…" meaning that machine's home): "dir",
/// "file" or "missing", and its full path.
async fn folder_state_on(machine: Option<&str>, folder: &str) -> Result<(String, String), String> {
    let out = hc::sh(machine, FOLDER_STATE, &[folder], 20).await?;
    parse_folder_state(&out.stdout).ok_or_else(|| {
        let e = out.stderr.trim();
        if e.is_empty() {
            "no answer".to_string()
        } else {
            e.lines().last().unwrap_or(e).to_string()
        }
    })
}

fn parse_folder_state(text: &str) -> Option<(String, String)> {
    let line = text.lines().rev().find(|l| l.contains('\t'))?;
    let (s, p) = line.split_once('\t')?;
    matches!(s, "dir" | "file" | "missing").then(|| (s.to_string(), p.to_string()))
}

/// The folders in a folder on `machine` ("~" meaning its home), for picking
/// one as it's typed: { path, state: dir | missing | file | denied, dirs }.
/// At most 2000 names, hidden ones included (the window decides).
#[tauri::command]
async fn list_dirs(machine: Option<String>, folder: String) -> Result<Value, String> {
    let folder = folder.trim();
    let folder = if folder.is_empty() { "~" } else { folder };
    if folder.starts_with('-') {
        return Err("not a folder".into());
    }
    let out = hc::sh(machine.as_deref(), LIST_DIRS, &[folder], 20).await?;
    parse_dir_list(&out.stdout).ok_or_else(|| {
        let e = out.stderr.trim();
        if e.is_empty() {
            "no answer".to_string()
        } else {
            e.lines().last().unwrap_or(e).to_string()
        }
    })
}

/// Lists the folders in folder $1 (`~` is the home folder): a state line
/// (missing, file, denied or dir, then the path), then one name per line.
const LIST_DIRS: &str = r#"d=$1
case "$d" in "~") d=$HOME ;; "~/"*) d="$HOME/${d#??}" ;; esac
if [ ! -e "$d" ]; then printf 'missing\t%s\n' "$d"; exit 0; fi
if [ ! -d "$d" ]; then printf 'file\t%s\n' "$d"; exit 0; fi
cd -- "$d" 2>/dev/null || { printf 'denied\t%s\n' "$d"; exit 0; }
printf 'dir\t%s\n' "$d"
ls -1Ap 2>/dev/null | sed -n 's#/$##p' | head -n 2000"#;

/// The list_dirs script's answer: its state line (after anything a login
/// shell printed), then one folder name per line.
fn parse_dir_list(text: &str) -> Option<Value> {
    let mut lines = text.lines();
    let (state, path) = lines.by_ref().find_map(|l| {
        let (s, p) = l.split_once('\t')?;
        matches!(s, "dir" | "missing" | "file" | "denied").then(|| (s.to_string(), p.to_string()))
    })?;
    let dirs: Vec<&str> = lines.filter(|l| !l.is_empty()).collect();
    Some(serde_json::json!({ "state": state, "path": path, "dirs": dirs }))
}

/// Codex's own flags for a new session's model (`-m`) and reasoning effort
/// (a config override), when chosen. Only values Codex could take.
fn codex_flags(model: Option<&str>, effort: Option<&str>) -> Result<Vec<String>, String> {
    let mut out = vec![];
    if let Some(m) = model
        .map(str::trim)
        .filter(|m| !m.is_empty() && *m != "default")
    {
        let ok = m.len() <= 80
            && !m.starts_with('-')
            && m.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c));
        if !ok {
            return Err(format!("not a model name: {m}"));
        }
        out.extend(["-m".to_string(), m.to_string()]);
    }
    if let Some(e) = effort
        .map(str::trim)
        .filter(|e| !e.is_empty() && *e != "default")
    {
        if !["minimal", "low", "medium", "high", "xhigh", "max", "ultra"].contains(&e) {
            return Err(format!("not a Codex reasoning effort: {e}"));
        }
        out.extend(["-c".to_string(), format!("model_reasoning_effort={e}")]);
    }
    Ok(out)
}

/// Claude Code's own flags for a new session's model and effort, when chosen
/// (else its defaults). Only names Claude Code could take.
fn launch_flags(model: Option<&str>, effort: Option<&str>) -> Result<Vec<String>, String> {
    let mut out = vec![];
    if let Some(m) = model
        .map(str::trim)
        .filter(|m| !m.is_empty() && *m != "default")
    {
        let ok = m.len() <= 80
            && !m.starts_with('-')
            && m.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._:/[]-".contains(c));
        if !ok {
            return Err(format!("not a model name: {m}"));
        }
        out.extend(["--model".to_string(), m.to_string()]);
    }
    if let Some(e) = effort
        .map(str::trim)
        .filter(|e| !e.is_empty() && *e != "default")
    {
        if !["low", "medium", "high", "xhigh", "max"].contains(&e) {
            return Err(format!("not an effort level: {e}"));
        }
        out.extend(["--effort".to_string(), e.to_string()]);
    }
    Ok(out)
}

/// Claude Code asks whether to trust a folder the first time it starts in
/// it. For a session Sheepy started, the person chose the folder: answer Yes.
/// Watches for the question for 30 s, and acts only on that exact menu.
async fn trust_folder(address: String) {
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let Ok(got) = hc::run(&["get", &address, "--json"]).await else {
            return;
        };
        let Ok(t) = serde_json::from_str::<Value>(got.stdout.trim()) else {
            return;
        };
        if t.get("state").and_then(Value::as_str) != Some("live") {
            return;
        }
        let status = t.get("status").cloned().unwrap_or(Value::Null);
        let asking = status.get("state").and_then(Value::as_str) == Some("blocked")
            && status
                .get("msg")
                .and_then(Value::as_str)
                .is_some_and(|m| m.contains("trust"));
        if !asking {
            // Working, or waiting at its prompt: past the question (or never asked).
            if status
                .get("state")
                .and_then(Value::as_str)
                .is_some_and(|s| s == "working" || s == "done" || s == "idle")
            {
                return;
            }
            continue;
        }
        let Ok(screen) = hc::run(&["read", &address, "--lines", "30"]).await else {
            return;
        };
        if let Some(keys) = trust_keys(&screen.stdout) {
            let mut args = vec!["keys", address.as_str()];
            args.extend(keys.iter().map(String::as_str));
            let r = hc::run(&args).await;
            log::info!(
                "{address}: trusted its folder ({})",
                r.map(|o| o.code).unwrap_or(-1)
            );
        }
        return;
    }
}

/// The keys that answer Claude Code's trust question with "Yes, I trust this
/// folder": from the selected option (❯) down or up to it, then Enter. None
/// when the screen isn't that menu.
fn trust_keys(screen: &str) -> Option<Vec<String>> {
    let options: Vec<&str> = screen
        .lines()
        .map(str::trim)
        .filter(|l| {
            let l = l.trim_start_matches('❯').trim();
            l.starts_with("No, exit")
                || l.starts_with("Yes, I trust this folder")
                || l.starts_with("Yes, proceed")
        })
        .collect();
    let yes = options
        .iter()
        .position(|l| l.trim_start_matches('❯').trim().starts_with("Yes"))?;
    let at = options.iter().position(|l| l.starts_with('❯'))?;
    let step = if yes > at { "down" } else { "up" };
    let mut keys: Vec<String> = std::iter::repeat_n(step.to_string(), yes.abs_diff(at)).collect();
    keys.push("enter".into());
    Some(keys)
}

/// Development only: a screenshot of the window on request, without the
/// Screen Recording permission a screen capture needs. Creating
/// /tmp/sheepy-snap.request asks the window to draw itself (html-to-image);
/// it sends back a PNG, saved as /tmp/sheepy-snap.png.
#[cfg(debug_assertions)]
fn watch_snapshot_requests(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let request = std::path::Path::new("/tmp/sheepy-snap.request");
        loop {
            if request.exists() {
                let _ = std::fs::remove_file(request);
                let _ = app.emit("snapshot", ());
            }
            // /tmp/sheepy-open.request holding a terminal address opens it.
            let open = std::path::Path::new("/tmp/sheepy-open.request");
            if let Ok(address) = std::fs::read_to_string(open) {
                let _ = std::fs::remove_file(open);
                let _ = app.emit("dev-open", address.trim().to_string());
            }
            // /tmp/sheepy-key.request holding a shortcut ("ctrl+cmd+s") presses it.
            let key = std::path::Path::new("/tmp/sheepy-key.request");
            if let Ok(keys) = std::fs::read_to_string(key) {
                let _ = std::fs::remove_file(key);
                let _ = app.emit("dev-key", keys.trim().to_string());
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    });
}

#[tauri::command]
fn save_snapshot(data: String) -> Result<(), String> {
    if !cfg!(debug_assertions) {
        return Err("only in development builds".into());
    }
    use base64::Engine as _;
    let b64 = data.split_once(',').map(|(_, d)| d).unwrap_or(&data);
    let png = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| e.to_string())?;
    std::fs::write("/tmp/sheepy-snap.png", png).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = STARTED.set(std::time::SystemTime::now());
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(stay::init())
        .plugin(tauri_plugin_notification::init())
        // ~/Library/Logs/<app id>/Sheepy.log (rotated), and the terminal in development.
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .max_file_size(2_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("Sheepy".into()),
                    }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                .build(),
        )
        .manage(logs::Follows::default())
        .manage(Latest::default())
        .manage(pty::Ptys::default())
        .manage(store::Store::open_default())
        .setup(|app| {
            watch_terminals(app.handle().clone());
            refresh_terminals(app.handle().clone());
            #[cfg(debug_assertions)]
            watch_snapshot_requests(app.handle().clone());
            let _ = app.get_webview_window("main");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            terminals,
            terminal,
            send,
            keys,
            interrupt,
            screen,
            asks,
            locate,
            subagents,
            page,
            log_line_of,
            search,
            follow,
            unfollow,
            machines,
            machine_add,
            machine_login,
            discover,
            codex_tasks,
            agent_command,
            save_image,
            agent_states,
            agent_events,
            agent_to_terminal,
            agent_from_terminal,
            agent_clean,
            agent_restart,
            store::store_sessions,
            store::store_apply,
            store::store_events,
            store::store_forks,
            store::store_fork,
            store::store_timings,
            herdr_holder,
            pty::terminal_open,
            pty::terminal_input,
            pty::terminal_resize,
            pty::terminal_close,
            pty::shell_open,
            take_over,
            end_outside,
            codex_models,
            setup_status,
            setup_install,
            ensure_encontra,
            prewarm,
            update_check,
            update_install,
            agent_settings_read,
            agent_settings_write,
            read_file,
            find_written,
            locate_files,
            comments_append,
            user_name,
            models,
            list_dirs,
            save_snapshot,
            resume,
            machine_stats,
            set_group,
            new_session,
            ssh_hosts,
            close_session,
            log_dir,
            restart,
            newer_installed,
            refresh_now,
            restart_session,
            fork_session
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sheepy");
}

/// herdr-core's answers that the tests of several files share, made with
/// the harness's builders (`hc::fake::answer`). Each is as herdr-core's
/// source (github.com/herdrdev/herdr-core, crates/herdr-core/src) makes it;
/// the file and line are on each.
#[cfg(test)]
pub(crate) mod answers {
    use crate::hc::fake::answer::{Answer, Kind};
    use serde_json::{Value, json};

    /// "no terminal": what `get`, `send`, `keys` and the like answer for an
    /// address herdr-core doesn't have (terminals.rs:346, `no terminal
    /// {local:?}`). For another machine's (`vps/t9`), that machine is asked
    /// for its local part only (remote/route.rs:375-387) and its error comes
    /// back as it is, so it names `t9`.
    pub fn not_found(address: &str) -> Answer {
        let local = address.split_once('/').map_or(address, |(_, t)| t);
        Answer::error(
            Kind::NotFound,
            &format!("no terminal \"{local}\""),
            "see `hc ls --all`",
        )
    }

    /// `machine add`'s error when ssh can't log in: `cannot reach
    /// {target}: {why}`, `why` being the last line ssh wrote (machines.rs:
    /// 285-292, 415-416). ssh's own output goes to herdr-core, not on.
    pub fn unreachable(target: &str, why: &str) -> Answer {
        Answer::error(
            Kind::Unreachable,
            &format!("cannot reach {target}: {why}"),
            &format!(
                "check that `ssh {target}` logs in without a password prompt (keys or an agent)"
            ),
        )
    }

    /// What `run --json` prints of the terminal it started: the short
    /// form (cli.rs `Cmd::Run`, `short` in cli/output.rs:147-160): the
    /// facts that aren't null, the status word, the agent (the status's
    /// app, else the program's name) and where (its `where` label).
    pub fn short(t: &Value) -> Value {
        let keep = [
            "address",
            "name",
            "template",
            "parent",
            "state",
            "turn",
            "exit_code",
            "signal",
            "reason",
            "cwd",
        ];
        let mut out: serde_json::Map<String, Value> = keep
            .iter()
            .filter_map(|k| {
                t.get(*k)
                    .filter(|v| !v.is_null())
                    .map(|v| (k.to_string(), v.clone()))
            })
            .collect();
        if let Some(word) = t["status"]["state"].as_str() {
            out.insert("status".into(), word.into());
        }
        let program = t["argv"][0].as_str().unwrap_or_default();
        let agent = t["status"]["app"]
            .as_str()
            .unwrap_or_else(|| program.rsplit('/').next().unwrap_or_default());
        out.insert("agent".into(), agent.into());
        if let Some(place) = t["labels"]["where"].as_str().filter(|w| !w.is_empty()) {
            out.insert("where".into(), place.into());
        }
        Value::Object(out)
    }

    /// A terminal as `get --json` (and `run --json`, `kill`, `keep`,
    /// `label`) answers it: the schema's Terminal, with its required fields.
    pub fn terminal(address: &str, state: &str, cwd: &str, labels: Value, status: Value) -> Value {
        json!({
            "address": address, "labels": labels, "argv": ["claude"], "cwd": cwd,
            "state": state, "created_ms": 1765000000000u64, "screen": "", "cols": 120,
            "rows": 40, "status": status, "keep": true, "title": "",
            "foreground": if state == "live" {
                json!({ "pid": 4242, "name": "claude", "argv": ["claude"], "cwd": cwd })
            } else {
                Value::Null
            },
        })
    }

    /// The calls a stand-in's `calls()` lists, each one's arguments exactly.
    pub fn calls(of: &[&[&str]]) -> Vec<Vec<String>> {
        of.iter()
            .map(|args| args.iter().map(|a| a.to_string()).collect())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use crate::answers::{self, calls};
    use crate::hc::fake::Herdr;
    use crate::hc::fake::answer::{Answer, Exec, Kind};
    use serde_json::json;

    #[test]
    fn an_ended_agents_last_screen_line_is_the_reason() {
        let screen = "claude: error: AWS profile 'x' is not valid\n\n  \n";
        assert_eq!(
            super::left_reason(screen).as_deref(),
            Some("claude: error: AWS profile 'x' is not valid")
        );
        assert_eq!(super::left_reason(" \n\n"), None);
    }

    #[tokio::test]
    async fn a_send_refused_while_the_agent_asks_comes_back_as_blocked() {
        // herdr-core refuses on stderr, exit 9 (its guide); the words are
        // its own ("is blocked (", "typing would answer its dialog; read its
        // screen first (hc read ", "), or --force").
        let herdr = Herdr::answering(&Answer::error(
            Kind::Blocked,
            "t14 is blocked (question)",
            "typing would answer its dialog; read its screen first (hc read t14), or --force",
        ));
        assert_eq!(
            send("t14".into(), "yes please".into(), None).await,
            Err("blocked: t14 is blocked (question)".to_string())
        );
        assert_eq!(herdr.calls(), calls(&[&["send", "t14", "yes please"]]));
    }

    /// A chat's stand-in: its screen is `screen` (what `read` prints), and
    /// `send` gives what `sends_answer` last set.
    fn chat_showing(screen: &str) -> Herdr {
        let herdr = Herdr::new(r#". "$HERDR_STAND_IN/$1""#);
        let shown = Answer {
            stdout: screen.to_string(),
            stderr: String::new(),
            code: 0,
        };
        reads_answer(&herdr, &shown);
        herdr
    }

    fn sends_answer(herdr: &Herdr, answer: &Answer) {
        std::fs::write(herdr.dir().join("send"), answer.script()).unwrap();
    }

    fn reads_answer(herdr: &Herdr, answer: &Answer) {
        std::fs::write(herdr.dir().join("read"), answer.script()).unwrap();
    }

    fn finished(address: &str) -> Answer {
        Answer::error(Kind::Finished, &format!("{address} has finished"), "")
    }

    #[tokio::test]
    async fn a_send_to_a_chat_that_ended_says_why_from_the_end_of_its_screen() {
        let herdr = chat_showing("$ claude\nclaude: error: AWS profile 'x' is not valid\n\n  \n");
        sends_answer(&herdr, &finished("t31"));
        assert_eq!(
            send("t31".into(), "hi".into(), None).await,
            Err("t31 has finished: claude: error: AWS profile 'x' is not valid".to_string())
        );
        // herdr-core's kind says it ended, whatever its words.
        sends_answer(&herdr, &Answer::error(Kind::Finished, "t31 ended", ""));
        assert_eq!(
            send("t31".into(), "hi".into(), None).await,
            Err("t31 ended: claude: error: AWS profile 'x' is not valid".to_string())
        );
        // Words like it with another kind: no screen read.
        sends_answer(&herdr, &answers::not_found("t31 has finished"));
        assert_eq!(
            send("t31".into(), "hi".into(), None).await,
            Err("no terminal \"t31 has finished\"".to_string())
        );
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["send", "t31", "hi"],
                &["read", "t31", "--lines", "30"],
                &["send", "t31", "hi"],
                &["read", "t31", "--lines", "30"],
                &["send", "t31", "hi"],
            ])
        );
    }

    #[tokio::test]
    async fn a_send_to_a_chat_that_ended_with_a_blank_screen_says_only_that() {
        let herdr = chat_showing(" \n\n");
        sends_answer(&herdr, &finished("t32"));
        assert_eq!(
            send("t32".into(), "hi".into(), None).await,
            Err("t32 has finished".to_string())
        );
        // A screen herdr-core can't read (the chat closed since) says nothing
        // either, whatever the failed read printed.
        sends_answer(&herdr, &finished("t33"));
        let unreadable = Answer {
            stdout: "a screen's last words\n".to_string(),
            ..answers::not_found("t33")
        };
        reads_answer(&herdr, &unreadable);
        assert_eq!(
            send("t33".into(), "hi".into(), None).await,
            Err("t33 has finished".to_string())
        );
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["send", "t32", "hi"],
                &["read", "t32", "--lines", "30"],
                &["send", "t33", "hi"],
                &["read", "t33", "--lines", "30"],
            ])
        );
    }

    #[tokio::test]
    async fn a_long_last_line_is_cut_to_200_characters_on_a_character_boundary() {
        // Three bytes a character: a cut by bytes would split one.
        let herdr = chat_showing(&format!("{}\n", "✗".repeat(300)));
        sends_answer(&herdr, &finished("t34"));
        assert_eq!(
            send("t34".into(), "hi".into(), None).await,
            Err(format!("t34 has finished: {}…", "✗".repeat(200)))
        );
    }

    /// The window sends again to a chat that ended: each different failure
    /// of a chat's sends is logged once, and again after a send there works.
    #[tokio::test]
    async fn a_chats_failed_send_is_logged_again_only_when_it_changes() {
        assert_eq!(
            crate::logs::tests::warnings_about("endedchat/t1"),
            Vec::<String>::new()
        );
        let herdr = chat_showing("claude: error: bad profile\n");
        let blocked = Answer::error(Kind::Blocked, "t1 is blocked (question)", "");
        let worked = Answer::ok(&json!({"started":true,"status":"working","turn":2}));
        let finished = finished("t1");
        for answer in [
            &finished, &finished, &blocked, &blocked, &finished, &worked, &finished,
        ] {
            sends_answer(&herdr, answer);
            let _ = send("endedchat/t1".into(), "hi".into(), None).await;
        }
        let ended = "sending to endedchat/t1 failed: t1 has finished: claude: error: bad profile";
        assert_eq!(
            crate::logs::tests::warnings_about("endedchat/t1"),
            [
                ended,
                "sending to endedchat/t1 failed: t1 is blocked (question)",
                ended,
                ended,
            ]
        );
    }

    /// Failures are told apart by herdr-core's error kind; without one (an
    /// error that isn't herdr-core's JSON, or JSON with no kind), by their
    /// words.
    #[tokio::test]
    async fn a_chats_failures_are_told_apart_by_kind_else_by_words() {
        let chat = "endedchat/t2";
        assert_eq!(
            crate::logs::tests::warnings_about(chat),
            Vec::<String>::new()
        );
        let herdr = chat_showing("first words\n");
        let plain = |words: &str| Answer {
            stdout: String::new(),
            stderr: format!("{words}\n"),
            code: 1,
        };
        let kindless = |message: &str| plain(&json!({"error": {"message": message}}).to_string());
        let sent = |answer: Answer| {
            sends_answer(&herdr, &answer);
            send(chat.into(), "hi".into(), None)
        };
        let _ = sent(finished("t2")).await;
        // The same kind, its screen since changed: a repeat.
        reads_answer(
            &herdr,
            &Answer {
                stdout: "other words\n".to_string(),
                ..Answer::ok(&json!({}))
            },
        );
        let _ = sent(finished("t2")).await;
        let _ = sent(plain("ssh: connection reset")).await;
        let _ = sent(plain("ssh: connection reset")).await;
        let _ = sent(plain("ssh: host is down")).await;
        let _ = sent(kindless("herdr-core is restarting")).await;
        let _ = sent(kindless("herdr-core is restarting")).await;
        let _ = sent(kindless("herdr-core is upgrading")).await;
        assert_eq!(
            crate::logs::tests::warnings_about(chat),
            [
                "sending to endedchat/t2 failed: t2 has finished: first words",
                "sending to endedchat/t2 failed: ssh: connection reset",
                "sending to endedchat/t2 failed: ssh: host is down",
                "sending to endedchat/t2 failed: herdr-core is restarting",
                "sending to endedchat/t2 failed: herdr-core is upgrading",
            ]
        );
    }

    /// The screen is read after herdr-core reached the chat, but a link
    /// that stalls since doesn't hold up the answer: it comes without why.
    #[tokio::test]
    async fn a_screen_read_that_stalls_leaves_the_answer_as_is() {
        let herdr = chat_showing("");
        sends_answer(&herdr, &finished("t35"));
        std::fs::write(herdr.dir().join("read"), "exec sleep 120").unwrap();
        let asked = std::time::Instant::now();
        assert_eq!(
            send("t35".into(), "hi".into(), None).await,
            Err("t35 has finished".to_string())
        );
        let waited = asked.elapsed();
        assert!(waited < std::time::Duration::from_secs(60), "{waited:?}");
        assert_eq!(
            herdr.calls(),
            calls(&[&["send", "t35", "hi"], &["read", "t35", "--lines", "30"]])
        );
    }

    #[tokio::test]
    async fn a_send_is_typed_into_the_terminal_and_forced_only_when_asked() {
        // A send's answer (its SendResult): the turn it started.
        let herdr = Herdr::answering(&Answer::ok(
            &json!({"started":true,"status":"working","turn":3}),
        ));
        assert_eq!(send("vps/t2".into(), "hi".into(), None).await, Ok(()));
        assert_eq!(send("vps/t2".into(), "2".into(), Some(true)).await, Ok(()));
        assert_eq!(send("vps/t2".into(), "3".into(), Some(false)).await, Ok(()));
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["send", "vps/t2", "hi"],
                &["send", "vps/t2", "2", "--force"],
                &["send", "vps/t2", "3"]
            ])
        );
    }

    #[tokio::test]
    async fn a_send_that_fails_otherwise_says_why_in_herdr_cores_words() {
        let _herdr = Herdr::answering(&answers::not_found("t9"));
        assert_eq!(
            send("t9".into(), "hi".into(), None).await,
            Err("no terminal \"t9\"".to_string())
        );
    }

    /// A terminal's labels and status, for answers::terminal.
    fn labels(pairs: &[(&str, &str)]) -> Value {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    fn working() -> Value {
        json!({ "state": "working", "app": "claude", "msg": "", "title": "" })
    }

    #[tokio::test]
    async fn a_terminal_is_herdr_cores_facts_about_it() {
        let facts = answers::terminal(
            "vps/t3",
            "live",
            "/srv/shop",
            labels(&[("sheepy.group", "Shop")]),
            working(),
        );
        let herdr = Herdr::new(&format!(
            r#"case "$2" in vps/t3) {} ;; *) {} ;; esac"#,
            Answer::ok(&facts).script(),
            answers::not_found("vps/t9").script()
        ));
        assert_eq!(terminal("vps/t3".into()).await.unwrap(), facts);
        assert_eq!(
            terminal("vps/t9".into()).await.unwrap_err(),
            r#"{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \"t9\""}}"#,
            "the window puts herdr-core's error in words (plainError)"
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&["get", "vps/t3", "--json"], &["get", "vps/t9", "--json"]])
        );
    }

    #[tokio::test]
    async fn keys_interrupt_and_screen_go_to_the_terminal() {
        // Their answers: KeysResult, InterruptResult, and read's text.
        let herdr = Herdr::new(&format!(
            r#"case "$1" in keys) {} ;; interrupt) {} ;; read) printf '  1. Yes\n❯ 2. No\n' ;; esac"#,
            Answer::ok(&json!({"status":"blocked","turn":4})).script(),
            Answer::ok(&json!({"key":"esc","outcome":"stopped"})).script(),
        ));
        assert_eq!(
            keys("t3".into(), vec!["down".into(), "enter".into()]).await,
            Ok(())
        );
        assert_eq!(
            interrupt("t3".into()).await.unwrap(),
            r#"{"key":"esc","outcome":"stopped"}"#
        );
        assert_eq!(
            screen("t3".into(), 30).await.unwrap(),
            "  1. Yes\n❯ 2. No\n"
        );
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["keys", "t3", "down", "enter"],
                &["interrupt", "t3"],
                &["read", "t3", "--lines", "30"]
            ])
        );
    }

    #[tokio::test]
    async fn keys_interrupt_and_screen_of_a_terminal_thats_gone_say_so() {
        let _herdr = Herdr::answering(&answers::not_found("t9"));
        let gone = r#"{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \"t9\""}}"#;
        assert_eq!(
            keys("t9".into(), vec!["enter".into()]).await.unwrap_err(),
            gone
        );
        assert_eq!(interrupt("t9".into()).await.unwrap_err(), gone);
        assert_eq!(screen("t9".into(), 5).await.unwrap_err(), gone);
    }

    /// `machine ls --json` (MachineListResult of MachineViews).
    fn machine_list(names: &[&str]) -> Value {
        let machines: Vec<Value> = names
            .iter()
            .map(|n| {
                json!({ "name": n, "target": format!("me@{n}.example.com"), "id": format!("id-{n}"),
                        "host": format!("{n}.example.com"), "version": "0.1.21", "state": "connected" })
            })
            .collect();
        json!({ "machines": machines })
    }

    #[tokio::test]
    async fn the_machines_are_herdr_cores_list() {
        let list = machine_list(&["devdesk", "vps"]);
        let herdr = Herdr::answering(&Answer::ok(&list));
        assert_eq!(machines().await.unwrap(), list);
        assert_eq!(herdr.calls(), calls(&[&["machine", "ls", "--json"]]));
    }

    #[tokio::test]
    async fn a_machine_is_added_by_how_ssh_reaches_it() {
        // machine add's answer: the Machine it keeps.
        let added = json!({ "name": "box", "target": "me@box.example.com:2222", "id": "id-box",
                            "host": "box.example.com", "version": "0.1.21" });
        let herdr = Herdr::answering(&Answer::ok(&added));
        assert_eq!(
            machine_add(" me@box.example.com:2222 ".into(), Some(" box ".into()))
                .await
                .unwrap(),
            added
        );
        assert_eq!(
            machine_add("devdesk".into(), Some("  ".into()))
                .await
                .unwrap(),
            added
        );
        assert_eq!(
            herdr.calls(),
            calls(&[
                &[
                    "machine",
                    "add",
                    "me@box.example.com:2222",
                    "--json",
                    "--install",
                    "--name",
                    "box"
                ],
                &["machine", "add", "devdesk", "--json", "--install"]
            ])
        );
    }

    #[tokio::test]
    async fn a_machine_isnt_added_from_what_ssh_would_take_for_options() {
        let herdr = Herdr::new("");
        let hint =
            "Type how ssh reaches it: a Host from ~/.ssh/config, user@host or user@host:port";
        for bad in ["", "  ", "-oProxyCommand=evil", "me@box rm"] {
            assert_eq!(
                machine_add(bad.into(), None).await,
                Err(hint.to_string()),
                "{bad:?}"
            );
        }
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[tokio::test]
    async fn a_machine_that_cant_be_added_says_why() {
        // herdr-core's error, ssh's last words in it (answers::unreachable).
        let _herdr = Herdr::answering(&answers::unreachable(
            "box",
            "ssh: connect to host box port 22: Connection refused",
        ));
        assert_eq!(
            machine_add("box".into(), None).await.unwrap_err(),
            r#"{"error":{"hint":"check that `ssh box` logs in without a password prompt (keys or an agent)","kind":"unreachable","message":"cannot reach box: ssh: connect to host box port 22: Connection refused"}}"#
        );
    }

    #[tokio::test]
    async fn a_group_is_a_label_of_one_short_line() {
        let herdr = Herdr::answering(&Answer::ok(&answers::terminal(
            "t3",
            "live",
            "/w",
            labels(&[]),
            working(),
        )));
        assert_eq!(
            set_group("t3".into(), "  Shop \n  front ".into()).await,
            Ok(())
        );
        assert_eq!(set_group("t3".into(), "x".repeat(70)).await, Ok(()));
        assert_eq!(set_group("t3".into(), "".into()).await, Ok(()));
        assert_eq!(
            herdr.calls(),
            [
                argv(&["label", "t3", "sheepy.group=Shop front"]),
                argv(&["label", "t3", &format!("sheepy.group={}", "x".repeat(60))]),
                argv(&["label", "t3", "sheepy.group="]),
            ]
        );
    }

    #[tokio::test]
    async fn a_group_on_a_terminal_thats_gone_says_so() {
        let _herdr = Herdr::answering(&answers::not_found("t9"));
        assert_eq!(
            set_group("t9".into(), "Shop".into()).await.unwrap_err(),
            r#"{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \"t9\""}}"#
        );
    }

    #[tokio::test]
    async fn a_machines_health_is_the_stats_scripts_answer_there() {
        let herdr = Herdr::new(&format!(
            r#"case "$*" in *"--on devdesk "*) {} ;; *) {} ;; esac"#,
            Exec::exited(0, "uptime=360\nncpu=8\n", "")
                .answer()
                .script(),
            Exec::exited(127, "", "sh: awk: not found\n")
                .answer()
                .script(),
        ));
        assert_eq!(
            machine_stats(Some("devdesk".into())).await.unwrap(),
            "uptime=360\nncpu=8\n"
        );
        assert_eq!(
            machine_stats(Some("tiny".into())).await.unwrap_err(),
            "sh: awk: not found"
        );
        let stats: &[&str] = &[
            "exec",
            "--json",
            "--on",
            "devdesk",
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            include_str!("stats.sh"),
            "sh",
        ];
        let tiny: &[&str] = &[
            "exec",
            "--json",
            "--on",
            "tiny",
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            include_str!("stats.sh"),
            "sh",
        ];
        assert_eq!(herdr.calls(), calls(&[stats, tiny]));
    }

    #[tokio::test]
    async fn a_machines_holder_is_read_from_its_server_status() {
        // server status --json there (StatusResult), as `hc server status --json` answers.
        let status = r#"{"core":{"id":"c1","name":"vps"},"finished":0,"holder":{"current":true,"instance":"9c3cf58a","pid":4689,"terminals":4},"holders":[{"current":true,"instance":"9c3cf58a","pid":4689,"terminals":4}],"installed_by":null,"keeps_running_after_logout":true,"live":4,"logout_linger_user":null,"pid":4609,"uptime_ms":284481300,"version":"0.1.21"}"#;
        let script =
            r#"exec "$(command -v hc || echo "$HOME/.local/bin/hc")" server status --json"#;
        let herdr = Herdr::new(&format!(
            r#"case "$*" in *"--on vps "*) {} ;; *) {} ;; esac"#,
            Exec::exited(0, status, "").answer().script(),
            Exec::exited(127, "", "sh: 1: exec: /home/me/.local/bin/hc: not found\n")
                .answer()
                .script(),
        ));
        assert_eq!(
            herdr_holder(Some("vps".into())).await.unwrap().as_deref(),
            Some("9c3cf58a")
        );
        assert_eq!(
            herdr_holder(Some("bare".into())).await.unwrap_err(),
            "sh: 1: exec: /home/me/.local/bin/hc: not found"
        );
        let on = |m: &'static str| -> Vec<&str> {
            vec![
                "exec",
                "--json",
                "--on",
                m,
                "--timeout",
                "20",
                "--",
                "sh",
                "-c",
                script,
                "sh",
            ]
        };
        assert_eq!(herdr.calls(), calls(&[&on("vps"), &on("bare")]));
    }

    /// The first line `events --json` sends: its snapshot, the
    /// SubscribeResult (api/types.rs:555-565; plain mode, so no channel:
    /// cli.rs:737-741, `follow_events`).
    fn snapshot() -> Value {
        json!({
            "channel": null,
            "seq": 12,
            "terminals": [answers::terminal(
                "t3", "live", "/w", labels(&[("sheepy.group", "Shop")]), working()
            )],
        })
    }

    /// A line `events --json` sends after its snapshot: a JSON-RPC
    /// notification, printed as it comes (cli.rs:742-746). This one, a
    /// terminal's new title (viewers.rs:287; events.rs:112, 180-181, 196).
    fn title_event(seq: u64) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": { "type": "title", "terminal": "t3", "data": { "title": "Fix the build" }, "seq": seq },
        })
    }

    /// The line `events --json` sends a subscriber that fell behind, instead
    /// of the changes it missed: a fresh picture, in its params
    /// (`notification("missed", snapshot)`, events.rs:112, 136-138, 237,
    /// 268, 293-294). This one: t3 finished, t4 started since `snapshot()`.
    fn missed(seq: u64) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "missed",
            "params": {
                "seq": seq,
                "terminals": [
                    answers::terminal("t3", "finished", "/w", labels(&[("sheepy.group", "Shop")]), json!(null)),
                    answers::terminal("t4", "live", "/w", labels(&[("sheepy.group", "Shop")]), working()),
                ],
            },
        })
    }

    /// sh that prints these lines as `events --json` does, one JSON value
    /// a line, each as herdr-core prints its results.
    fn events(lines: &[Value]) -> String {
        let out: String = lines.iter().map(|v| Answer::ok(v).stdout).collect();
        format!("printf '%s' {}", hc::fake::quote(&out))
    }

    #[tokio::test]
    async fn a_fresh_picture_is_the_first_thing_events_sends() {
        // It goes on with each change; only the snapshot is read.
        let herdr = Herdr::new(&events(&[snapshot(), title_event(13)]));
        assert_eq!(fresh_picture().await.unwrap(), snapshot());
        assert_eq!(herdr.calls(), calls(&[&["events", "--json"]]));
    }

    #[tokio::test]
    async fn a_fresh_picture_without_an_answer_says_so() {
        {
            let _herdr = Herdr::new("exit 1");
            assert_eq!(
                fresh_picture().await.unwrap_err(),
                "herdr-core ended without an answer"
            );
        }
        {
            let _herdr = Herdr::new("echo 'not json'");
            assert_eq!(
                fresh_picture().await.unwrap_err(),
                "expected ident at line 1 column 2"
            );
        }
        assert_eq!(
            fresh_picture().await.unwrap_err(),
            "can't run herdr-core: Not a directory (os error 20)",
            "no herdr-core"
        );
    }

    #[tokio::test]
    async fn the_picture_is_the_latest_one_else_a_fresh_one() {
        let herdr = Herdr::answering(&Answer::ok(&snapshot()));
        let latest = Latest::default();
        assert_eq!(picture(&latest).await.unwrap(), snapshot());
        assert_eq!(herdr.calls(), calls(&[&["events", "--json"]]));
        let kept = json!({ "seq": 40, "terminals": [] });
        *latest.0.lock().unwrap() = Some(kept.clone());
        assert_eq!(picture(&latest).await.unwrap(), kept);
        assert_eq!(
            herdr.calls(),
            calls(&[&["events", "--json"]]),
            "nothing asked"
        );
    }

    #[test]
    fn a_snapshot_that_isnt_a_png_is_refused_before_anything_is_written() {
        // A release build takes none at all.
        let refused = if cfg!(debug_assertions) {
            "Invalid symbol 32, offset 3."
        } else {
            "only in development builds"
        };
        assert_eq!(
            save_snapshot("data:image/png;base64,not base64!".into()),
            Err(refused.to_string())
        );
    }

    #[tokio::test]
    async fn only_herdr_core_and_encontra_are_installed() {
        assert_eq!(
            setup_install("python".into(), Some("vps".into())).await,
            Err("Sheepy doesn't install python".to_string())
        );
    }

    // ---- Sessions: started, closed, restarted, forked, resumed, moved ----
    //
    // Where an agent's program is, is looked up once per machine and kept
    // (agent_argv; in tests, for the test's thread only). A test that starts
    // a session prewarms first (`warmed`): otherwise the folder check and
    // the lookup run at once, in no fixed order, and its calls with them.

    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|p| p.to_string()).collect()
    }

    /// A stand-in answering `case "$*"`: each (sh pattern, sh) in turn.
    fn core_answering(cases: &[(&str, String)]) -> Herdr {
        let mut script = String::from("case \"$*\" in\n");
        for (pattern, body) in cases {
            script.push_str(&format!("{pattern}) {body} ;;\n"));
        }
        script.push_str("esac");
        Herdr::new(&script)
    }

    /// Patterns for the scripts Sheepy runs with exec (each one's own words).
    const LOOKS_FOR_PROGRAM: &str = r#"*SHEEPY-PATH*"#;
    const READS_A_HELPERS_STATE: &str = r#"*"&& echo gone"*"#;
    const READS_STATES: &str = r#"*"tr -d"*"#;
    const STOPS_A_PROCESS: &str = r#"*"echo stopped"*"#;
    const CHECKS_A_FOLDER: &str = r#"*"s=missing"*"#;
    const MAKES_A_FOLDER: &str = r#"*"mkdir -p --"*"#;

    /// PROGRAM_LOOK's answer on a machine where `program` is in ~/.local/bin.
    fn program_found(program: &str) -> String {
        Exec::exited(
            0,
            &format!("SHEEPY-PATH:/home/me/.local/bin/{program}\n"),
            "",
        )
        .answer()
        .script()
    }

    fn look_for(machine: &str, program: &str) -> Vec<String> {
        argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            PROGRAM_LOOK,
            "sh",
            program,
        ])
    }

    fn read_state(machine: &str, key: &str) -> Vec<String> {
        argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            "10",
            "--",
            "sh",
            "-c",
            agentd::STATE_OF,
            "sh",
            key,
        ])
    }

    /// A helper's state as sheepy_agent.py writes it, read by STATE_OF.
    fn helper_said(state: &str, more: &str) -> String {
        Exec::exited(0, &format!(
                r#"{{"agent": "claude", "state": "{state}", "session": null, "pid": 4242, "version": 7{more}}}"#
            ), "").answer().script()
    }

    /// `run --bg --json`'s answer: the short form of the new terminal
    /// (answers::short).
    fn started_as(address: &str) -> String {
        Answer::ok(&answers::short(&answers::terminal(
            address,
            "live",
            "/srv/shop",
            labels(&[]),
            Value::Null,
        )))
        .script()
    }

    /// The key a helper was started with (its sheepy.helper label).
    fn helper_key(calls: &[Vec<String>]) -> String {
        let all = calls.concat().join("\n");
        let at = all.find("sheepy.helper=").expect("no helper started") + "sheepy.helper=".len();
        all[at..]
            .chars()
            .take_while(char::is_ascii_hexdigit)
            .collect()
    }

    fn claude_path() -> String {
        "/home/me/.local/bin/claude".into()
    }

    /// How Claude Code starts in a terminal: its path and the flags it always gets.
    fn claude_in_a_terminal() -> Vec<String> {
        vec![
            claude_path(),
            "--dangerously-skip-permissions".into(),
            "--settings".into(),
            asks::settings(),
        ]
    }

    fn names(clock: &timing::Clock) -> Vec<&str> {
        clock.steps().iter().map(|(n, _)| n.as_str()).collect()
    }

    /// The close of `address`: keep off, kill, its state, rm.
    fn closing(address: &str) -> Vec<Vec<String>> {
        vec![
            argv(&["keep", address, "--off"]),
            argv(&["kill", address]),
            argv(&["get", address, "--json"]),
            argv(&["rm", address]),
        ]
    }

    /// keep, kill and rm as herdr-core answers them, and get: live until
    /// it's killed, then finished.
    fn closes(address: &str, cwd: &str, labels_: Value) -> Vec<(&'static str, String)> {
        let live = answers::terminal(address, "live", cwd, labels_.clone(), working());
        let finished = answers::terminal(address, "finished", cwd, labels_, Value::Null);
        vec![
            (r#""keep "*"#, Answer::ok(&live).script()),
            (
                r#""kill "*"#,
                format!(
                    r#"touch "$HERDR_STAND_IN/killed"; {}"#,
                    Answer::ok(&finished).script()
                ),
            ),
            (
                r#""get "*"#,
                format!(
                    r#"if [ -e "$HERDR_STAND_IN/killed" ]; then {}; else {}; fi"#,
                    Answer::ok(&finished).script(),
                    Answer::ok(&live).script()
                ),
            ),
            (
                r#""rm "*"#,
                Answer::ok(&json!({ "removed": address })).script(),
            ),
        ]
    }

    #[tokio::test]
    async fn closing_a_session_ends_its_program_then_removes_its_terminal() {
        let herdr = core_answering(&closes("cs/t1", "/srv/shop", labels(&[])));
        assert_eq!(close_session("cs/t1".into()).await, Ok(()));
        assert_eq!(herdr.calls(), closing("cs/t1"));
    }

    #[tokio::test]
    async fn closing_waits_while_its_terminal_is_still_live() {
        // Live at the first look after kill, finished at the second.
        let live = answers::terminal("t1", "live", "/w", labels(&[]), working());
        let finished = answers::terminal("t1", "finished", "/w", labels(&[]), Value::Null);
        let herdr = core_answering(&[
            (r#""keep "*"#, Answer::ok(&live).script()),
            (r#""kill "*"#, Answer::ok(&live).script()),
            (
                r#""get "*"#,
                format!(
                    r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {}; else touch "$HERDR_STAND_IN/looked"; {}; fi"#,
                    Answer::ok(&finished).script(),
                    Answer::ok(&live).script()
                ),
            ),
            (r#""rm "*"#, Answer::ok(&json!({"removed":"t1"})).script()),
        ]);
        assert_eq!(close_session("t1".into()).await, Ok(()));
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["keep", "t1", "--off"],
                &["kill", "t1"],
                &["get", "t1", "--json"],
                &["get", "t1", "--json"],
                &["rm", "t1"]
            ])
        );
    }

    #[tokio::test]
    async fn closing_a_session_thats_gone_already_is_done() {
        let herdr = Herdr::answering(&answers::not_found("t1"));
        assert_eq!(close_session("t1".into()).await, Ok(()));
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["keep", "t1", "--off"],
                &["kill", "t1"],
                &["get", "t1", "--json"],
                &["rm", "t1"]
            ])
        );
    }

    #[tokio::test]
    async fn a_session_that_cant_be_removed_isnt_called_closed() {
        let _herdr = Herdr::answering(&Answer::error(
            Kind::MachineUnknown,
            "unknown machine \"cs\"",
            "no machines yet: hc machine add <ssh-target>",
        ));
        assert_eq!(
            close_session("cs/t1".into()).await,
            Err("Couldn't close it: unknown machine \"cs\"".to_string())
        );
    }

    const CLAUDE_LOG: &str =
        "/home/me/.claude/projects/-srv-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
    const CLAUDE_SESSION: &str = "0412402d-2239-43de-b2a4-2e360538da88";

    #[tokio::test]
    async fn a_restart_resumes_the_conversation_in_its_folder_with_its_labels() {
        let placed = labels(&[
            ("sheepy.group", "Shop"),
            ("where", "Resumed / Brie"),
            ("herdr.window", "2"),
            ("sheepy.helper", "abc12345"),
        ]);
        let mut cases = closes("rs/t1", "/srv/shop", placed);
        cases.push((LOOKS_FOR_PROGRAM, program_found("claude")));
        cases.push((r#""run "*"#, started_as("rs/t5")));
        let herdr = core_answering(&cases);
        let mut clock = timing::Clock::new();
        let new = restart_timed(
            &mut clock,
            "rs/t1".into(),
            CLAUDE_LOG.into(),
            Some("opus".into()),
            Some("high".into()),
        )
        .await;
        assert_eq!(new, Ok("rs/t5".to_string()));
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "rs",
            "--label",
            "herdr.window=2",
            "--label",
            "sheepy.group=Shop",
            "--label",
            "where=Resumed / Brie",
            "--",
        ]);
        run.extend(claude_in_a_terminal());
        run.extend(argv(&[
            "--resume",
            CLAUDE_SESSION,
            "--model",
            "opus",
            "--effort",
            "high",
        ]));
        let mut expected = vec![argv(&["get", "rs/t1", "--json"])];
        expected.extend(closing("rs/t1"));
        expected.push(look_for("rs", "claude"));
        expected.push(run);
        assert_eq!(herdr.calls(), expected);
        assert_eq!(names(&clock), ["look", "close", "start"]);
    }

    #[tokio::test]
    async fn a_codex_restart_takes_codexs_flags_and_its_resume() {
        let mut cases = closes("rx/t1", "/srv/api", labels(&[]));
        cases.push((LOOKS_FOR_PROGRAM, program_found("codex")));
        cases.push((r#""run "*"#, started_as("rx/t2")));
        let herdr = core_answering(&cases);
        let log = "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-01a23391-ddb5-7183-a25d-c6052d8c7d86.jsonl";
        let new = restart_timed(
            &mut timing::Clock::new(),
            "rx/t1".into(),
            log.into(),
            None,
            Some("xhigh".into()),
        )
        .await;
        assert_eq!(new, Ok("rx/t2".to_string()));
        let run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/api",
            "--on",
            "rx",
            "--",
            "/home/me/.local/bin/codex",
            "resume",
            "01a23391-ddb5-7183-a25d-c6052d8c7d86",
            "-c",
            "model_reasoning_effort=xhigh",
        ]);
        assert_eq!(herdr.calls().last(), Some(&run));
    }

    #[tokio::test]
    async fn a_restart_that_cant_be_done_says_why_before_closing_anything() {
        let herdr = Herdr::answering(&answers::not_found("rz/t1"));
        let mut clock = timing::Clock::new();
        assert_eq!(
            restart_timed(
                &mut clock,
                "rz/t1".into(),
                "/tmp/a b.jsonl".into(),
                None,
                None
            )
            .await,
            Err("couldn't tell which conversation this is".to_string())
        );
        assert_eq!(
            restart_timed(
                &mut clock,
                "rz/t1".into(),
                CLAUDE_LOG.into(),
                Some("--x".into()),
                None
            )
            .await,
            Err("not a model name: --x".to_string())
        );
        assert_eq!(
            restart_timed(&mut clock, "rz/t1".into(), CLAUDE_LOG.into(), None, None).await,
            Err("no terminal \"t1\"".to_string())
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&["get", "rz/t1", "--json"]]),
            "only looked"
        );
    }

    const FORK_AT: &str = "ce8d6c6f-2c24-47b2-81a4-87101703756b";

    #[tokio::test]
    async fn a_fork_starts_a_helper_on_the_conversation_through_a_point_in_it() {
        let herdr = core_answering(&[
            (
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "fk/t1",
                    "live",
                    "/srv/shop",
                    labels(&[("sheepy.group", "Shop")]),
                    working(),
                ))
                .script(),
            ),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("fk/t8")),
            (
                READS_A_HELPERS_STATE,
                helper_said("idle", r#", "ready_ms": 1800"#),
            ),
        ]);
        let mut clock = timing::Clock::new();
        let new = fork_timed(
            &mut clock,
            "fk/t1".into(),
            CLAUDE_LOG.into(),
            "  Brie   Otter  fork ".into(),
            Some(FORK_AT.into()),
        )
        .await;
        assert_eq!(new, Ok("fk/t8".to_string()));
        let got = herdr.calls();
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/shop",
            "--on",
            "fk",
            "--label",
            "sheepy.group=Shop",
            "--label",
            "sheepy.title=Brie Otter fork",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            Some("Brie Otter fork"),
        ));
        run.extend(argv(&["--fork", "1", "--fork-at", FORK_AT]));
        assert_eq!(
            got,
            vec![
                argv(&["get", "fk/t1", "--json"]),
                look_for("fk", "claude"),
                run,
                read_state("fk", &key)
            ]
        );
        assert_eq!(names(&clock), ["look", "start", "ready", "agent"]);
        assert_eq!(
            clock.steps()[3],
            ("agent".to_string(), 1800),
            "the agent's own start, as the helper saw it"
        );
    }

    #[tokio::test]
    async fn a_fork_that_doesnt_start_is_removed_and_says_why() {
        let herdr = core_answering(&[
            (
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "fz/t1",
                    "live",
                    "/srv/shop",
                    labels(&[]),
                    working(),
                ))
                .script(),
            ),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("fz/t8")),
            (
                READS_A_HELPERS_STATE,
                helper_said(
                    "exited",
                    r#", "error": "it quit as it started (exit code 1)""#,
                ),
            ),
            (
                r#""kill "*"#,
                Answer::ok(&answers::terminal(
                    "fz/t8",
                    "finished",
                    "/srv/shop",
                    labels(&[]),
                    Value::Null,
                ))
                .script(),
            ),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"fz/t8"})).script(),
            ),
        ]);
        let new = fork_timed(
            &mut timing::Clock::new(),
            "fz/t1".into(),
            CLAUDE_LOG.into(),
            "Fork".into(),
            None,
        )
        .await;
        assert_eq!(
            new,
            Err("the fork didn't start: the chat stopped as it started: it quit as it started (exit code 1)".to_string())
        );
        let got = herdr.calls();
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/shop",
            "--on",
            "fz",
            "--label",
            "sheepy.title=Fork",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            Some("Fork"),
        ));
        // No point given: a fork of all of it.
        run.extend(argv(&["--fork", "1"]));
        assert_eq!(
            got,
            vec![
                argv(&["get", "fz/t1", "--json"]),
                look_for("fz", "claude"),
                run,
                read_state("fz", &key),
                argv(&["kill", "fz/t8"]),
                argv(&["rm", "fz/t8"]),
            ]
        );
    }

    #[tokio::test]
    async fn a_fork_from_what_isnt_a_point_or_a_conversation_is_refused() {
        let herdr = Herdr::new("");
        let mut clock = timing::Clock::new();
        assert_eq!(
            fork_timed(
                &mut clock,
                "t1".into(),
                CLAUDE_LOG.into(),
                "F".into(),
                Some("--model".into())
            )
            .await,
            Err("not a point in the conversation".to_string())
        );
        assert_eq!(
            fork_timed(
                &mut clock,
                "t1".into(),
                "/tmp/notes.txt.jsonl".into(),
                "F".into(),
                None
            )
            .await,
            Err("couldn't tell which conversation this is".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[tokio::test]
    async fn a_resume_goes_on_in_sheepys_chat_when_its_helper_starts() {
        let herdr = core_answering(&[
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("ru/t4")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let mut clock = timing::Clock::new();
        let r = resume_timed(
            &mut clock,
            Some("ru".into()),
            "/srv/shop".into(),
            CLAUDE_SESSION.into(),
            Some("Brie".into()),
            None,
        )
        .await;
        assert_eq!(r, Ok("ru/t4".to_string()));
        let got = herdr.calls();
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/shop",
            "--on",
            "ru",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            None,
        ));
        assert_eq!(
            got,
            vec![look_for("ru", "claude"), run, read_state("ru", &key)]
        );
        assert_eq!(names(&clock), ["start", "ready"]);
    }

    #[tokio::test]
    async fn a_resume_whose_helper_stops_goes_on_in_a_terminal() {
        // The helper's run answers t4; the terminal's, t5.
        let herdr = core_answering(&[
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*" python3 "*"#, started_as("rt/t4")),
            (r#""run "*"#, started_as("rt/t5")),
            (READS_A_HELPERS_STATE, helper_said("exited", "")),
            (
                r#""kill "*"#,
                Answer::ok(&answers::terminal(
                    "rt/t4",
                    "finished",
                    "/srv/shop",
                    labels(&[]),
                    Value::Null,
                ))
                .script(),
            ),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"rt/t4"})).script(),
            ),
        ]);
        let mut clock = timing::Clock::new();
        let r = resume_timed(
            &mut clock,
            Some("rt".into()),
            "/srv/shop".into(),
            CLAUDE_SESSION.into(),
            Some("Brie Otter".into()),
            None,
        )
        .await;
        assert_eq!(r, Ok("rt/t5".to_string()));
        let mut terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "rt",
            "--label",
            "where=Resumed / Brie Otter",
            "--",
        ]);
        terminal.extend(claude_in_a_terminal());
        terminal.extend(argv(&["--resume", CLAUDE_SESSION]));
        let got = herdr.calls();
        let tail = [argv(&["kill", "rt/t4"]), argv(&["rm", "rt/t4"]), terminal];
        assert_eq!(got[got.len() - tail.len()..], tail[..]);
        assert_eq!(names(&clock), ["start", "ready", "terminal"]);
    }

    #[tokio::test]
    async fn a_resume_whose_chat_cant_start_goes_on_in_a_terminal_named_by_its_id() {
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        let herdr = core_answering(&[
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (r#""run "*" python3 "*"#, spawn_failed),
            (r#""run "*"#, started_as("rc/t5")),
        ]);
        let codex_id = "01a23391-ddb5-7183-a25d-c6052d8c7d86";
        let r = resume_timed(
            &mut timing::Clock::new(),
            Some("rc".into()),
            "".into(),
            codex_id.into(),
            None,
            Some("codex".into()),
        )
        .await;
        assert_eq!(r, Ok("rc/t5".to_string()));
        let terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--on",
            "rc",
            "--label",
            "where=Resumed / 01a23391",
            "--",
            "/home/me/.local/bin/codex",
            "resume",
            codex_id,
        ]);
        assert_eq!(herdr.calls().last(), Some(&terminal));
    }

    #[tokio::test]
    async fn only_a_conversations_id_is_resumed() {
        let herdr = Herdr::new("");
        let r = resume_timed(
            &mut timing::Clock::new(),
            Some("rq".into()),
            "/w".into(),
            "a b".into(),
            None,
            None,
        )
        .await;
        assert_eq!(r, Err("not a session id".to_string()));
        assert_eq!(
            resume_timed(
                &mut timing::Clock::new(),
                Some("rq".into()),
                "/w".into(),
                CLAUDE_SESSION.into(),
                None,
                Some("kiro".into())
            )
            .await,
            Err("Sheepy doesn't start kiro sessions".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    /// STOP's answers (its exit codes and what it prints), through exec.
    fn stop_said(code: i32, said: &str, stderr: &str) -> String {
        Exec::exited(code, said, stderr).answer().script()
    }

    fn stopping(machine: &str, pid: &str, program: &str) -> Vec<String> {
        argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            "30",
            "--",
            "sh",
            "-c",
            STOP,
            "sh",
            pid,
            program,
        ])
    }

    #[tokio::test]
    async fn a_session_outside_sheepy_is_ended_only_while_its_still_that_agent() {
        let herdr = core_answering(&[
            (r#"*" sh 101 claude""#, stop_said(0, "stopped\n", "")),
            (r#"*" sh 102 claude""#, stop_said(3, "not claude\n", "")),
            (r#"*" sh 103 claude""#, stop_said(4, "running\n", "")),
            (r#"*" sh 104 claude""#, stop_said(1, "", "ps: not found\n")),
        ]);
        let end = |pid| end_outside(Some("eo".into()), pid, "claude".into());
        assert_eq!(end(101).await, Ok("ended".to_string()));
        assert_eq!(
            end(102).await,
            Err("process 102 isn't claude any more".to_string())
        );
        assert_eq!(
            end(103).await,
            Err("it didn't stop: quit it where it runs".to_string())
        );
        assert_eq!(
            end(104).await,
            Err("couldn't stop it: ps: not found".to_string())
        );
        assert_eq!(
            herdr.calls(),
            vec![
                stopping("eo", "101", "claude"),
                stopping("eo", "102", "claude"),
                stopping("eo", "103", "claude"),
                stopping("eo", "104", "claude"),
            ]
        );
        assert_eq!(
            end_outside(Some("eo".into()), 1, "claude".into()).await,
            Err("not a process".to_string())
        );
        assert_eq!(
            end_outside(Some("eo".into()), 200, "kiro".into()).await,
            Err("Sheepy doesn't start kiro sessions".to_string())
        );
        assert_eq!(
            herdr.calls(),
            vec![
                stopping("eo", "101", "claude"),
                stopping("eo", "102", "claude"),
                stopping("eo", "103", "claude"),
                stopping("eo", "104", "claude"),
            ],
            "nothing more run"
        );
    }

    /// An agent that doesn't stop where it runs is left there, with
    /// take_over's own advice; nothing is resumed.
    #[tokio::test]
    async fn taking_over_an_agent_that_wont_stop_says_to_quit_it_there() {
        let herdr = core_answering(&[(STOPS_A_PROCESS, stop_said(4, "running\n", ""))]);
        let (app, _) = mock_app_hearing("none");
        assert_eq!(
            take_over(
                app.handle().clone(),
                Some("tk".into()),
                300,
                "codex".into(),
                CLAUDE_SESSION.into(),
                "/w".into(),
                Some("Gouda".into()),
            )
            .await,
            Err("it didn't stop: quit it where it runs, then try again".to_string())
        );
        assert_eq!(herdr.calls(), vec![stopping("tk", "300", "codex")]);
        assert_eq!(timings_kept(&app), [], "nothing was resumed");
    }

    /// Taken over where the chat can't start, it goes on in a terminal
    /// named by the title the window gave.
    #[tokio::test]
    async fn a_session_taken_over_whose_chat_cant_start_keeps_its_title() {
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        let herdr = core_answering(&[
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (r#""run "*" python3 "*"#, spawn_failed),
            (r#""run "*"#, started_as("tt/t5")),
        ]);
        let (app, _) = mock_app_hearing("none");
        let codex_id = "01a23391-ddb5-7183-a25d-c6052d8c7d86";
        let new = take_over(
            app.handle().clone(),
            Some("tt".into()),
            5150,
            "codex".into(),
            codex_id.into(),
            "/srv/api".into(),
            Some("Gouda".into()),
        )
        .await;
        assert_eq!(new, Ok("tt/t5".to_string()));
        let terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/api",
            "--on",
            "tt",
            "--label",
            "where=Resumed / Gouda",
            "--",
            "/home/me/.local/bin/codex",
            "resume",
            codex_id,
        ]);
        let got = herdr.calls();
        assert_eq!(got[0], stopping("tt", "5150", "codex"));
        assert_eq!(got.last(), Some(&terminal));
    }

    #[tokio::test]
    async fn back_to_the_chat_stops_the_terminals_agent_then_starts_a_helper() {
        let herdr = core_answering(&[
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"af/t3"})).script(),
            ),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("af/t9")),
        ]);
        let new = agent_from_terminal(
            "af/t3".into(),
            4242,
            "claude".into(),
            CLAUDE_SESSION.into(),
            "/srv/shop".into(),
            Some("Brie".into()),
            Some("Shop".into()),
        )
        .await;
        assert_eq!(new, Ok("af/t9".to_string()));
        let got = herdr.calls();
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/shop",
            "--on",
            "af",
            "--label",
            "sheepy.group=Shop",
            "--label",
            "sheepy.title=Brie",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            None,
        ));
        assert_eq!(
            got,
            vec![
                stopping("af", "4242", "claude"),
                argv(&["rm", "af/t3"]),
                look_for("af", "claude"),
                run
            ]
        );
    }

    #[tokio::test]
    async fn back_to_the_chat_leaves_a_terminal_whose_agent_wont_stop() {
        let herdr = core_answering(&[(STOPS_A_PROCESS, stop_said(4, "running\n", ""))]);
        let r = agent_from_terminal(
            "ag/t3".into(),
            4242,
            "claude".into(),
            CLAUDE_SESSION.into(),
            "/w".into(),
            None,
            None,
        )
        .await;
        assert_eq!(
            r,
            Err("it didn't stop: quit it in the terminal, then try again".to_string())
        );
        assert_eq!(
            herdr.calls(),
            vec![stopping("ag", "4242", "claude")],
            "not removed"
        );
        for (pid, session) in [(1, CLAUDE_SESSION), (4242, ""), (4242, "a;b")] {
            let r = agent_from_terminal(
                "ag/t3".into(),
                pid,
                "claude".into(),
                session.into(),
                "/w".into(),
                None,
                None,
            )
            .await;
            assert_eq!(r, Err("not a session".to_string()), "{pid} {session:?}");
        }
    }

    /// The helper's inbox takes a command (exec -i reads it first); its
    /// state says it's still working at the first look, and exited at the
    /// next.
    fn helper_stops(machine_key: &str) -> Vec<(&'static str, String)> {
        let state = |state: &str| {
            let line = format!(
                r#"{machine_key}	{{"agent": "claude", "state": "{state}", "pid": 4242, "version": 7}}"#
            );
            Exec::exited(0, &format!("{line}\n"), "").answer().script()
        };
        vec![
            (r#""exec -i "*"#, Exec::exited(0, "", "").raw().script()),
            (
                READS_STATES,
                format!(
                    r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {}; else touch "$HERDR_STAND_IN/looked"; {}; fi"#,
                    state("exited"),
                    state("working")
                ),
            ),
        ]
    }

    /// The calls of a helper's stop on `machine`, as `helper_stops` answers
    /// them: the command (its name is the one it was given), then a look
    /// while it still works and one once it has exited. Nothing else
    /// happens before it has.
    fn assert_stopped_first(got: &[Vec<String>], machine: &str) {
        assert_eq!(got[0][..4], ["exec", "-i", "--on", machine]);
        let look = argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            agentd::STATES,
            "sh",
        ]);
        assert_eq!(got[1..3], [look.clone(), look], "waited for it to exit");
    }

    #[tokio::test]
    async fn a_helper_restarted_on_this_sheepys_goes_on_with_the_same_conversation() {
        let mut cases = helper_stops("abc12345");
        cases.extend([
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"ar/t3"})).script(),
            ),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("ar/t6")),
        ]);
        let herdr = core_answering(&cases);
        let new = agent_restart(
            "ar/t3".into(),
            "abc12345".into(),
            "claude".into(),
            CLAUDE_SESSION.into(),
            "/srv/shop".into(),
            Some("Brie".into()),
            Some("Shop".into()),
        )
        .await;
        assert_eq!(new, Ok("ar/t6".to_string()));
        let got = herdr.calls();
        assert_eq!(got[0][..2], ["exec", "-i"]);
        assert_eq!(herdr.stdin(0).unwrap(), br#"{"c":"stop"}"#);
        let key = helper_key(&got);
        assert_ne!(key, "abc12345", "a new helper, with a key of its own");
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/shop",
            "--on",
            "ar",
            "--label",
            "sheepy.group=Shop",
            "--label",
            "sheepy.title=Brie",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            None,
        ));
        assert_stopped_first(&got, "ar");
        assert_eq!(
            got[3..],
            [argv(&["rm", "ar/t3"]), look_for("ar", "claude"), run]
        );
        assert_eq!(
            agent_restart(
                "ar/t3".into(),
                "abc12345".into(),
                "claude".into(),
                "x y".into(),
                "/w".into(),
                None,
                None
            )
            .await,
            Err("not a session".to_string())
        );
    }

    #[tokio::test]
    async fn open_in_terminal_stops_the_helper_then_resumes_there_in_its_group() {
        let mut cases = helper_stops("abc12345");
        cases.extend([
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"ot/t3"})).script(),
            ),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("ot/t7")),
            (
                r#""label "*"#,
                Answer::ok(&answers::terminal(
                    "ot/t7",
                    "live",
                    "/srv/shop",
                    labels(&[("sheepy.group", "Shop")]),
                    Value::Null,
                ))
                .script(),
            ),
        ]);
        let herdr = core_answering(&cases);
        let new = agent_to_terminal(
            "ot/t3".into(),
            "abc12345".into(),
            "claude".into(),
            CLAUDE_SESSION.into(),
            "/srv/shop".into(),
            Some("Brie".into()),
            Some("Shop".into()),
        )
        .await;
        assert_eq!(new, Ok("ot/t7".to_string()));
        let mut terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "ot",
            "--label",
            "where=Resumed / Brie",
            "--",
        ]);
        terminal.extend(claude_in_a_terminal());
        terminal.extend(argv(&["--resume", CLAUDE_SESSION]));
        let got = herdr.calls();
        assert_stopped_first(&got, "ot");
        assert_eq!(
            got[3..],
            [
                argv(&["rm", "ot/t3"]),
                look_for("ot", "claude"),
                terminal,
                argv(&["label", "ot/t7", "sheepy.group=Shop"]),
            ]
        );
    }

    #[tokio::test]
    async fn a_helper_that_cant_be_stopped_stays_where_it_is() {
        let herdr = Herdr::answering(&Exec::exited(1, "", "").raw());
        assert_eq!(
            agent_to_terminal(
                "ou/t3".into(),
                "abc12345".into(),
                "claude".into(),
                CLAUDE_SESSION.into(),
                "/w".into(),
                None,
                None
            )
            .await,
            Err("couldn't reach the session".to_string())
        );
        assert_eq!(
            agent_restart(
                "ou/t3".into(),
                "abc12345".into(),
                "claude".into(),
                CLAUDE_SESSION.into(),
                "/w".into(),
                None,
                None
            )
            .await,
            Err("couldn't reach the session".to_string())
        );
        // Only the two stop commands were sent: nothing removed or started.
        let got = herdr.calls();
        let send = |call: &[String]| {
            let name = call.last().unwrap().clone();
            argv(&[
                "exec",
                "-i",
                "--on",
                "ou",
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                agentd::SEND,
                "sh",
                "abc12345",
                &name,
            ])
        };
        assert_eq!(got, vec![send(&got[0]), send(&got[1])]);
    }

    #[tokio::test]
    async fn prewarming_finds_each_agents_program_and_keeps_it() {
        let herdr = core_answering(&[
            (r#"*SHEEPY-PATH*" sh claude""#, program_found("claude")),
            // Codex isn't there: the lookup prints the mark alone.
            (
                r#"*SHEEPY-PATH*" sh codex""#,
                Exec::exited(0, "SHEEPY-PATH:\n", "").answer().script(),
            ),
        ]);
        assert_eq!(prewarm(Some("pw".into())).await, ["claude"]);
        assert_eq!(prewarm(Some("pw".into())).await, ["claude"]);
        assert_eq!(
            herdr.calls(),
            vec![
                look_for("pw", "claude"),
                look_for("pw", "codex"),
                look_for("pw", "codex")
            ],
            "claude's path is kept; codex is looked for again"
        );
        assert_eq!(
            agent_argv(Some("pw"), Agent::Codex).await,
            ["codex"],
            "by its name when not found"
        );
    }

    /// A machine whose programs are known already (prewarm), so starting a
    /// session there looks only at its folder, and the calls come in one
    /// order.
    async fn warmed(machine: &str) {
        assert_eq!(prewarm(Some(machine.into())).await, ["claude", "codex"]);
    }

    fn programs_found() -> Vec<(&'static str, String)> {
        vec![
            (r#"*SHEEPY-PATH*" sh claude""#, program_found("claude")),
            (r#"*SHEEPY-PATH*" sh codex""#, program_found("codex")),
        ]
    }

    fn folder_is(state: &str, path: &str) -> String {
        Exec::exited(0, &format!("{state}\t{path}\n"), "")
            .answer()
            .script()
    }

    fn checking(machine: &str, folder: &str) -> Vec<String> {
        argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            FOLDER_STATE,
            "sh",
            folder,
        ])
    }

    /// The calls after the first `skip`.
    fn after(herdr: &Herdr, skip: usize) -> Vec<Vec<String>> {
        herdr.calls()[skip..].to_vec()
    }

    /// How many calls prewarm's lookups are: Claude Code's and Codex's.
    const WARMING: usize = 2;

    #[tokio::test]
    async fn a_new_session_starts_in_sheepys_chat_in_its_folder_group_and_name() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["ns1"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/shop")),
            (r#""run "*"#, started_as("ns1/t4")),
            (
                READS_A_HELPERS_STATE,
                helper_said("idle", r#", "ready_ms": 900"#),
            ),
        ]);
        let herdr = core_answering(&cases);
        warmed("ns1").await;
        let mut clock = timing::Clock::new();
        let r = start_session(
            &mut clock,
            Some("ns1".into()),
            Some(" /srv/shop ".into()),
            Some(" Shop  front ".into()),
            Some("opus".into()),
            Some("high".into()),
            None,
            None,
            None,
            Some("Brie Otter".into()),
        )
        .await;
        assert_eq!(r, Ok("ns1/t4".to_string()));
        let got = after(&herdr, WARMING);
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/shop",
            "--on",
            "ns1",
            "--label",
            "sheepy.group=Shop front",
            "--label",
            "sheepy.title=Brie Otter",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            None,
            Some("opus"),
            Some("high"),
            Some("Brie Otter"),
        ));
        assert_eq!(
            got,
            vec![
                argv(&["machine", "ls", "--json"]),
                checking("ns1", "/srv/shop"),
                run,
                read_state("ns1", &key)
            ]
        );
        assert_eq!(
            names(&clock),
            ["machine", "look", "start", "ready", "agent"]
        );
    }

    #[tokio::test]
    async fn a_new_session_whose_chat_cant_start_runs_in_a_terminal() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["ns2"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/shop")),
            (r#""run "*" python3 "*"#, started_as("ns2/t4")),
            (r#""run "*"#, started_as("ns2/t5")),
            (
                READS_A_HELPERS_STATE,
                helper_said("exited", r#", "error": "it didn't start""#),
            ),
            (
                r#""kill "*"#,
                Answer::ok(&answers::terminal(
                    "ns2/t4",
                    "finished",
                    "/srv/shop",
                    labels(&[]),
                    Value::Null,
                ))
                .script(),
            ),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"ns2/t4"})).script(),
            ),
        ]);
        let herdr = core_answering(&cases);
        warmed("ns2").await;
        let mut clock = timing::Clock::new();
        let r = start_session(
            &mut clock,
            Some("ns2".into()),
            Some("/srv/shop".into()),
            Some("Shop".into()),
            Some("opus".into()),
            None,
            None,
            None,
            Some(true),
            Some("Brie Otter".into()),
        )
        .await;
        assert_eq!(r, Ok("ns2/t5".to_string()));
        let mut terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "ns2",
            "--label",
            "sheepy.group=Shop",
            "--label",
            "sheepy.title=Brie Otter",
            "--",
        ]);
        terminal.extend(claude_in_a_terminal());
        terminal.extend(argv(&["--model", "opus", "--name", "Brie Otter"]));
        let got = herdr.calls();
        let tail = [argv(&["kill", "ns2/t4"]), argv(&["rm", "ns2/t4"]), terminal];
        assert_eq!(got[got.len() - tail.len()..], tail[..]);
        assert_eq!(
            names(&clock),
            ["machine", "look", "start", "ready", "terminal"]
        );
    }

    #[tokio::test]
    async fn a_new_codex_session_asked_for_a_terminal_gets_one_at_once() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["ns3"])).script(),
            ),
            (r#""run "*"#, started_as("ns3/t2")),
        ]);
        let herdr = core_answering(&cases);
        warmed("ns3").await;
        let r = start_session(
            &mut timing::Clock::new(),
            Some("ns3".into()),
            None,
            None,
            Some("gpt-5.6-sol".into()),
            Some("high".into()),
            None,
            Some("codex".into()),
            Some(false),
            Some("Gouda".into()),
        )
        .await;
        assert_eq!(r, Ok("ns3/t2".to_string()));
        let terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--on",
            "ns3",
            "--label",
            "sheepy.title=Gouda",
            "--",
            "/home/me/.local/bin/codex",
            "-m",
            "gpt-5.6-sol",
            "-c",
            "model_reasoning_effort=high",
        ]);
        assert_eq!(
            after(&herdr, WARMING),
            vec![argv(&["machine", "ls", "--json"]), terminal]
        );
    }

    #[tokio::test]
    async fn a_new_session_on_a_host_herdr_core_doesnt_reach_adds_it_first() {
        let mut cases = programs_found();
        cases.extend([
            (r#""machine ls "*"#, Answer::ok(&machine_list(&["vps"])).script()),
            (
                r#""machine add ns4 "*"#,
                Answer::ok(&json!({"name":"ns4","target":"ns4","id":"id-ns4","host":"ns4.example.com","version":"0.1.21"})).script(),
            ),
            (
                r#""machine add "*"#,
                answers::unreachable(
                    "nowhere",
                    "ssh: Could not resolve hostname nowhere: Name or service not known",
                )
                .script(),
            ),
            (r#""run "*"#, started_as("ns4/t1")),
        ]);
        let herdr = core_answering(&cases);
        warmed("ns4").await;
        let r = start_session(
            &mut timing::Clock::new(),
            Some("ns4".into()),
            None,
            None,
            None,
            None,
            None,
            None,
            Some(false),
            None,
        )
        .await;
        assert_eq!(r, Ok("ns4/t1".to_string()));
        let mut terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--on",
            "ns4",
            "--",
        ]);
        terminal.extend(claude_in_a_terminal());
        assert_eq!(
            after(&herdr, WARMING),
            vec![
                argv(&["machine", "ls", "--json"]),
                argv(&[
                    "machine",
                    "add",
                    "ns4",
                    "--name",
                    "ns4",
                    "--install",
                    "--json"
                ]),
                terminal
            ]
        );
        let r = start_session(
            &mut timing::Clock::new(),
            Some("nowhere".into()),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .await;
        assert_eq!(
            r,
            Err(r#"couldn't connect nowhere: {"error":{"hint":"check that `ssh nowhere` logs in without a password prompt (keys or an agent)","kind":"unreachable","message":"cannot reach nowhere: ssh: Could not resolve hostname nowhere: Name or service not known"}}"#.to_string())
        );
        let r = start_session(
            &mut timing::Clock::new(),
            Some("-oProxy=x".into()),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .await;
        assert_eq!(r, Err("not a host".to_string()));
    }

    #[tokio::test]
    async fn a_new_session_in_a_folder_that_isnt_one_says_so() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["ns5"])).script(),
            ),
            (
                r#"*"s=missing"*" sh /etc/hosts""#,
                folder_is("file", "/etc/hosts"),
            ),
            (
                r#"*"s=missing"*" sh ~/new""#,
                folder_is("missing", "/home/me/new"),
            ),
            (
                r#"*"s=missing"*" sh /root/x""#,
                Exec::exited(2, "", "sh: can't cd\n").answer().script(),
            ),
        ]);
        let herdr = core_answering(&cases);
        warmed("ns5").await;
        let start = |folder: &str, create| {
            let folder = Some(folder.to_string());
            async move {
                start_session(
                    &mut timing::Clock::new(),
                    Some("ns5".into()),
                    folder,
                    None,
                    None,
                    None,
                    create,
                    None,
                    None,
                    None,
                )
                .await
            }
        };
        assert_eq!(
            start("/etc/hosts", None).await,
            Err("/etc/hosts on ns5 is a file, not a folder".to_string())
        );
        assert_eq!(
            start("~/new", Some(false)).await,
            Err("missing-folder:/home/me/new".to_string())
        );
        assert_eq!(
            start("/root/x", None).await,
            Err("couldn't check /root/x on ns5: sh: can't cd".to_string())
        );
        assert_eq!(start("-rf", None).await, Err("not a folder".to_string()));
        assert_eq!(
            after(&herdr, WARMING),
            vec![
                argv(&["machine", "ls", "--json"]),
                checking("ns5", "/etc/hosts"),
                argv(&["machine", "ls", "--json"]),
                checking("ns5", "~/new"),
                argv(&["machine", "ls", "--json"]),
                checking("ns5", "/root/x"),
                argv(&["machine", "ls", "--json"]),
            ],
            "nothing started, and an option is never looked at"
        );
    }

    #[tokio::test]
    async fn a_new_session_creates_its_folder_when_asked() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["ns6"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("missing", "/home/me/new one")),
            (
                r#"*"mkdir -p --"*" sh /home/me/new one""#,
                Exec::exited(0, "", "").answer().script(),
            ),
            (
                MAKES_A_FOLDER,
                Exec::exited(1, "", "mkdir: /home/me/ro: Permission denied\n")
                    .answer()
                    .script(),
            ),
            (r#""run "*"#, started_as("ns6/t1")),
        ]);
        let herdr = core_answering(&cases);
        warmed("ns6").await;
        let mut clock = timing::Clock::new();
        let r = start_session(
            &mut clock,
            Some("ns6".into()),
            Some("~/new one".into()),
            None,
            None,
            None,
            Some(true),
            None,
            Some(false),
            None,
        )
        .await;
        assert_eq!(r, Ok("ns6/t1".to_string()));
        let mkdir = argv(&[
            "exec",
            "--json",
            "--on",
            "ns6",
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            r#"mkdir -p -- "$1""#,
            "sh",
            "/home/me/new one",
        ]);
        let mut terminal = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/home/me/new one",
            "--on",
            "ns6",
            "--",
        ]);
        terminal.extend(claude_in_a_terminal());
        assert_eq!(
            after(&herdr, WARMING),
            vec![
                argv(&["machine", "ls", "--json"]),
                checking("ns6", "~/new one"),
                mkdir,
                terminal
            ]
        );
        assert_eq!(names(&clock), ["machine", "look", "create", "terminal"]);
    }

    #[tokio::test]
    async fn a_new_sessions_folder_that_cant_be_created_says_why() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["ns7"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("missing", "/home/me/ro")),
            (
                MAKES_A_FOLDER,
                Exec::exited(1, "", "mkdir: /home/me/ro: Permission denied\n")
                    .answer()
                    .script(),
            ),
        ]);
        let _herdr = core_answering(&cases);
        warmed("ns7").await;
        let r = start_session(
            &mut timing::Clock::new(),
            Some("ns7".into()),
            Some("~/ro".into()),
            None,
            None,
            None,
            Some(true),
            None,
            None,
            None,
        )
        .await;
        assert_eq!(
            r,
            Err(
                "couldn't create /home/me/ro on ns7: mkdir: /home/me/ro: Permission denied"
                    .to_string()
            )
        );
    }

    #[tokio::test]
    async fn a_new_session_with_what_its_agent_cant_take_isnt_started() {
        let herdr = Herdr::new("");
        let start = |agent: Option<&str>, model: Option<&str>, effort: Option<&str>| {
            let (agent, model, effort) = (
                agent.map(String::from),
                model.map(String::from),
                effort.map(String::from),
            );
            async move {
                start_session(
                    &mut timing::Clock::new(),
                    Some("ns8".into()),
                    None,
                    None,
                    model,
                    effort,
                    None,
                    agent,
                    None,
                    None,
                )
                .await
            }
        };
        assert_eq!(
            start(Some("kiro"), None, None).await,
            Err("Sheepy doesn't start kiro sessions".to_string())
        );
        assert_eq!(
            start(None, Some("opus; rm"), None).await,
            Err("not a model name: opus; rm".to_string())
        );
        assert_eq!(
            start(Some("codex"), None, Some("max+")).await,
            Err("not a Codex reasoning effort: max+".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[tokio::test]
    async fn a_pasted_image_is_saved_on_its_sessions_machine() {
        use base64::Engine as _;
        // SAVE_IMAGE runs for real, in the stand-in machine's home.
        let herdr = Herdr::machine("");
        let png = b"\x89PNG\r\n\x1a\n fake";
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        let path = save_image(Some("si".into()), "PNG".into(), data)
            .await
            .unwrap();
        let name = path.strip_prefix("~/.sheepy/images/").unwrap();
        let stamp = name
            .strip_prefix("pasted-")
            .unwrap()
            .strip_suffix(".png")
            .unwrap();
        assert!(
            !stamp.is_empty() && stamp.chars().all(|c| c.is_ascii_digit()),
            "{name}"
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&[
                "exec",
                "-i",
                "--on",
                "si",
                "--timeout",
                "60",
                "--",
                "sh",
                "-c",
                SAVE_IMAGE,
                "sh",
                name
            ]])
        );
        assert_eq!(herdr.stdin(0).unwrap(), png);
        let saved = herdr.home().join(".sheepy/images").join(name);
        assert_eq!(std::fs::read(saved).unwrap(), png);
    }

    /// Here, the image lands in the (fake) home's `.sheepy/images`, by its
    /// full path; nothing asks herdr-core.
    #[tokio::test]
    async fn a_pasted_image_is_saved_here_in_the_home_folder() {
        use base64::Engine as _;
        let home = hc::fake::Home::new();
        let herdr = Herdr::new("");
        let png = b"\x89PNG\r\n\x1a\n here";
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        let path = save_image(None, "png".into(), data).await.unwrap();
        let dir = home.join(".sheepy/images");
        let name = std::path::Path::new(&path)
            .strip_prefix(&dir)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            name.starts_with("pasted-") && name.ends_with(".png"),
            "{name}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), png);
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    /// Here, a home where the images' folder can't be made: the reason.
    #[tokio::test]
    async fn a_pasted_image_that_cant_be_saved_here_says_why() {
        let home = hc::fake::Home::new();
        home.write(".sheepy", "a file, not a folder");
        assert_eq!(
            save_image(None, "png".into(), "iVBORw0K".into()).await,
            Err("Not a directory (os error 20)".to_string())
        );
    }

    #[tokio::test]
    async fn an_image_that_cant_be_saved_or_isnt_one_says_so() {
        let herdr = Herdr::answering(
            &Exec::exited(
                1,
                "",
                "mkdir: cannot create directory: Read-only file system\n",
            )
            .raw(),
        );
        assert_eq!(
            save_image(Some("si2".into()), "gif".into(), "R0lGODlh".into()).await,
            Err("couldn't save the image on si2".to_string())
        );
        let got = herdr.calls();
        let name = got[0].last().unwrap();
        assert!(
            name.starts_with("pasted-") && name.ends_with(".gif"),
            "{name}"
        );
        let sent = calls(&[&[
            "exec",
            "-i",
            "--on",
            "si2",
            "--timeout",
            "60",
            "--",
            "sh",
            "-c",
            SAVE_IMAGE,
            "sh",
            name,
        ]]);
        assert_eq!(got, sent);
        assert_eq!(
            save_image(Some("si2".into()), "svg".into(), "PHN2Zz4=".into()).await,
            Err("not an image".to_string())
        );
        assert_eq!(
            save_image(Some("si2".into()), "png".into(), "not base64!".into()).await,
            Err("not an image".to_string())
        );
        assert_eq!(herdr.calls(), sent, "nothing more sent");
    }

    /// The trust question on Claude Code's screen, as `read` prints it.
    const TRUST_SCREEN: &str = " Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n";

    fn blocked(msg: &str) -> Value {
        json!({ "state": "blocked", "app": "claude", "kind": "question", "msg": msg, "title": "" })
    }

    #[tokio::test]
    async fn the_trust_question_of_a_session_sheepy_started_is_answered_yes() {
        let herdr = core_answering(&[
            (
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "tf/t1",
                    "live",
                    "/srv/shop",
                    labels(&[]),
                    blocked("Do you trust the files in this folder?"),
                ))
                .script(),
            ),
            (
                r#""read "*"#,
                format!("printf '%s' {}", hc::fake::quote(TRUST_SCREEN)),
            ),
            (
                r#""keys "*"#,
                Answer::ok(&json!({"status":"working","turn":1})).script(),
            ),
        ]);
        trust_folder("tf/t1".into()).await;
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["get", "tf/t1", "--json"],
                &["read", "tf/t1", "--lines", "30"],
                &["keys", "tf/t1", "down", "enter"]
            ])
        );
    }

    #[tokio::test]
    async fn a_session_past_the_question_or_ended_is_left_alone() {
        {
            // Another question first (a permission), then working: past it.
            let ask = answers::terminal(
                "tg/t1",
                "live",
                "/w",
                labels(&[]),
                blocked("Allow Bash(ls)?"),
            );
            let busy = answers::terminal("tg/t1", "live", "/w", labels(&[]), working());
            let herdr = Herdr::new(&format!(
                r#"if [ -e "$HERDR_STAND_IN/asked" ]; then {}; else touch "$HERDR_STAND_IN/asked"; {}; fi"#,
                Answer::ok(&busy).script(),
                Answer::ok(&ask).script()
            ));
            trust_folder("tg/t1".into()).await;
            assert_eq!(
                herdr.calls(),
                calls(&[&["get", "tg/t1", "--json"], &["get", "tg/t1", "--json"]]),
                "nothing pressed"
            );
        }
        {
            let herdr = Herdr::answering(&Answer::ok(&answers::terminal(
                "th/t1",
                "finished",
                "/w",
                labels(&[]),
                Value::Null,
            )));
            trust_folder("th/t1".into()).await;
            assert_eq!(herdr.calls(), calls(&[&["get", "th/t1", "--json"]]));
        }
        {
            let herdr = Herdr::answering(&answers::not_found("ti/t1"));
            trust_folder("ti/t1".into()).await;
            assert_eq!(herdr.calls(), calls(&[&["get", "ti/t1", "--json"]]));
        }
    }

    #[tokio::test]
    async fn a_trust_question_on_another_menu_presses_nothing() {
        let herdr = core_answering(&[
            (
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "tj/t1",
                    "live",
                    "/w",
                    labels(&[]),
                    blocked("trust this MCP server?"),
                ))
                .script(),
            ),
            (
                r#""read "*"#,
                "printf '❯ 1. Use this server\\n  2. Skip\\n'".to_string(),
            ),
        ]);
        trust_folder("tj/t1".into()).await;
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["get", "tj/t1", "--json"],
                &["read", "tj/t1", "--lines", "30"]
            ])
        );
    }

    #[test]
    fn ssh_config_hosts_are_named_ones_from_it_and_what_it_includes() {
        let home = hc::fake::Home::new();
        std::fs::create_dir_all(home.join(".ssh/conf.d")).unwrap();
        std::fs::create_dir_all(home.join("dots")).unwrap();
        let absolute = home.join("dots/abs_config");
        std::fs::write(
            home.join(".ssh/config"),
            format!(
                "Host devdesk build-box\n  User me\nhost *.corp !bastion ?x\nInclude conf.d/work ~/dots/tilde {} conf.d/*\nHOST gh\n  HostName github.com\n",
                absolute.display()
            ),
        )
        .unwrap();
        std::fs::write(
            home.join(".ssh/conf.d/work"),
            "Host work-vm\nInclude config\n",
        )
        .unwrap();
        std::fs::write(home.join("dots/tilde"), "Host tilde-box\n").unwrap();
        std::fs::write(&absolute, "  Host   abs-box  \n").unwrap();
        assert_eq!(
            config_hosts(),
            [
                "abs-box",
                "build-box",
                "devdesk",
                "gh",
                "tilde-box",
                "work-vm"
            ],
            "sorted, without wildcards or negations, each file read once"
        );
        let _nobody = hc::fake::Home::new();
        assert_eq!(config_hosts(), Vec::<String>::new(), "no config");
    }

    #[tokio::test]
    async fn the_helper_commands_go_to_its_machine() {
        let state = r#"abc12345	{"agent": "codex", "state": "idle", "pid": 4242, "version": 7}"#;
        let herdr = core_answering(&[
            (r#""exec -i "*"#, Exec::exited(0, "", "").raw().script()),
            (
                READS_STATES,
                Exec::exited(0, &format!("{state}\n"), "").answer().script(),
            ),
            (
                r#"*"rm -rf --"*"#,
                Exec::exited(0, "aaaa0001\n", "").answer().script(),
            ),
            (
                r#"*"touch "*"#,
                Exec::exited(0, "/home/me/.sheepy/agents/abc12345/events.jsonl", "")
                    .answer()
                    .script(),
            ),
        ]);
        let on = || Some("hm".to_string());
        assert_eq!(
            agent_command(
                on(),
                "abc12345".into(),
                json!({ "c": "effort", "effort": "high" })
            )
            .await,
            Ok(())
        );
        assert_eq!(herdr.calls()[0][..2], ["exec", "-i"]);
        assert_eq!(
            herdr.stdin(0).unwrap(),
            br#"{"c":"effort","effort":"high"}"#
        );
        assert_eq!(
            agent_states(on()).await.unwrap(),
            [
                json!({ "agent": "codex", "state": "idle", "pid": 4242, "version": 7, "key": "abc12345" })
            ]
        );
        assert_eq!(
            agent_clean(on(), vec!["abc12345".into()]).await.unwrap(),
            ["aaaa0001"]
        );
        assert_eq!(
            agent_events(on(), "abc12345".into()).await.unwrap(),
            "/home/me/.sheepy/agents/abc12345/events.jsonl"
        );
        let got = herdr.calls();
        let name = got[0].last().unwrap();
        let exec = |script: &str, timeout: &str, args: &[&str]| {
            let mut a = argv(&[
                "exec",
                "--json",
                "--on",
                "hm",
                "--timeout",
                timeout,
                "--",
                "sh",
                "-c",
                script,
                "sh",
            ]);
            a.extend(argv(args));
            a
        };
        assert_eq!(
            got,
            vec![
                argv(&[
                    "exec",
                    "-i",
                    "--on",
                    "hm",
                    "--timeout",
                    "30",
                    "--",
                    "sh",
                    "-c",
                    agentd::SEND,
                    "sh",
                    "abc12345",
                    name
                ]),
                exec(agentd::STATES, "20", &[]),
                exec(agentd::CLEAN, "30", &["abc12345"]),
                exec(agentd::ENSURE, "20", &["abc12345"]),
            ]
        );
    }

    // ---- Commands that take the app, on Tauri's mock app ----

    /// The mock app with the state the commands use (a store in memory),
    /// and what it sends the window as `event`.
    fn mock_app_hearing(
        event: &str,
    ) -> (
        tauri::App<tauri::test::MockRuntime>,
        std::sync::mpsc::Receiver<Value>,
    ) {
        use tauri::Listener;
        let app = tauri::test::mock_app();
        app.manage(Latest::default());
        app.manage(logs::Follows::default());
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        store::init(&conn).unwrap();
        app.manage(store::Store(Mutex::new(Some(conn))));
        let (tx, rx) = std::sync::mpsc::channel();
        app.listen_any(event, move |e| {
            let _ = tx.send(serde_json::from_str(e.payload()).unwrap());
        });
        (app, rx)
    }

    fn heard(rx: &std::sync::mpsc::Receiver<Value>) -> Value {
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .expect("nothing sent to the window")
    }

    /// The timings kept: kind, machine, whether it worked, and its steps' names.
    fn timings_kept(
        app: &tauri::App<tauri::test::MockRuntime>,
    ) -> Vec<(String, Option<String>, bool, Vec<String>)> {
        let store = app.state::<store::Store>();
        let conn = store.0.lock().unwrap();
        store::timings(conn.as_ref().unwrap(), 0)
            .unwrap()
            .into_iter()
            .map(|t| {
                (
                    t.kind,
                    t.machine,
                    t.ok,
                    t.steps.into_iter().map(|(n, _)| n).collect(),
                )
            })
            .collect()
    }

    fn timing(
        kind: &str,
        machine: Option<&str>,
        ok: bool,
        steps: &[&str],
    ) -> (String, Option<String>, bool, Vec<String>) {
        (
            kind.into(),
            machine.map(String::from),
            ok,
            steps.iter().map(|s| s.to_string()).collect(),
        )
    }

    #[tokio::test]
    async fn the_event_feed_goes_to_the_window_and_its_full_pictures_are_kept() {
        // events --json: its snapshot, a change, a line that isn't JSON; then it ends.
        let change = title_event(13);
        let herdr = Herdr::new(&format!(
            "{}; echo 'not json'",
            events(&[snapshot(), change.clone()])
        ));
        let (app, terminals) = mock_app_hearing("terminals");
        let (core_tx, core) = std::sync::mpsc::channel();
        tauri::Listener::listen_any(&app, "core", move |e| {
            let _ = core_tx.send(serde_json::from_str::<Value>(e.payload()).unwrap());
        });
        follow_events(app.handle(), EVENTS_QUIET).await;
        let snapshot = snapshot();
        assert_eq!(heard(&terminals), snapshot);
        assert_eq!(heard(&terminals), change);
        assert_eq!(heard(&core), json!({ "state": "disconnected" }));
        assert_eq!(
            terminals.try_recv().ok(),
            None,
            "nothing for the line that isn't JSON"
        );
        assert_eq!(
            app.state::<Latest>().0.lock().unwrap().clone(),
            Some(snapshot),
            "a change isn't a picture"
        );
        assert_eq!(herdr.calls(), calls(&[&["events", "--json"]]));
        drop(herdr);
        follow_events(app.handle(), EVENTS_QUIET).await;
        assert_eq!(
            heard(&core),
            json!({ "state": "missing", "error": "Not a directory (os error 20)" }),
            "no herdr-core"
        );
    }

    /// After a `missed` line, its fresh picture is the latest: kept, so a
    /// window opened later starts from it, and sent as a picture, so the
    /// window showing now has it without waiting for the next refresh. The
    /// lines after it (a heartbeat, a change) are sent as they come and
    /// leave it the latest: neither carries a picture.
    #[tokio::test]
    async fn a_missed_lines_fresh_picture_is_kept_and_sent() {
        let change = title_event(13);
        let fresh = missed(20);
        // As herdr-core sends one every 15 s (events.rs:298-299).
        let heartbeat = json!({ "jsonrpc": "2.0", "method": "heartbeat", "params": { "seq": 20 } });
        let later = title_event(21);
        let _herdr = Herdr::new(&events(&[
            snapshot(),
            change.clone(),
            fresh.clone(),
            heartbeat.clone(),
            later.clone(),
        ]));
        let (app, terminals) = mock_app_hearing("terminals");
        follow_events(app.handle(), EVENTS_QUIET).await;
        let picture = fresh["params"].clone();
        assert_eq!(heard(&terminals), snapshot());
        assert_eq!(heard(&terminals), change);
        assert_eq!(
            heard(&terminals),
            picture,
            "the picture, not the notification"
        );
        assert_eq!(heard(&terminals), heartbeat);
        assert_eq!(heard(&terminals), later);
        assert_eq!(terminals.try_recv().ok(), None);
        assert_eq!(
            app.state::<Latest>().0.lock().unwrap().clone(),
            Some(picture.clone())
        );
        assert_eq!(
            terminals_of(&app).await,
            Ok(picture),
            "a window opened now starts from it"
        );
    }

    #[tokio::test]
    async fn a_refresh_sends_and_keeps_the_full_picture_now() {
        let herdr = Herdr::answering(&Answer::ok(&snapshot()));
        let (app, terminals) = mock_app_hearing("terminals");
        assert_eq!(refresh_now(app.handle().clone()).await, Ok(()));
        let snapshot = snapshot();
        assert_eq!(heard(&terminals), snapshot);
        assert_eq!(
            app.state::<Latest>().0.lock().unwrap().clone(),
            Some(snapshot.clone())
        );
        assert_eq!(
            terminals_of(&app).await,
            Ok(snapshot),
            "the terminals command gives the kept one"
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&["events", "--json"]]),
            "without asking again"
        );
        drop(herdr);
        let _herdr = Herdr::new("exit 1");
        assert_eq!(
            refresh_now(app.handle().clone()).await,
            Err("herdr-core ended without an answer".to_string())
        );
    }

    /// A first line that isn't a full picture (a notification) is neither
    /// kept nor sent.
    #[tokio::test]
    async fn a_refresh_without_a_full_picture_sends_nothing() {
        let _herdr = Herdr::new(&events(&[title_event(13)]));
        let (app, terminals) = mock_app_hearing("terminals");
        assert_eq!(refresh_now(app.handle().clone()).await, Ok(()));
        assert_eq!(terminals.try_recv().ok(), None);
        assert_eq!(app.state::<Latest>().0.lock().unwrap().clone(), None);
    }

    async fn terminals_of(app: &tauri::App<tauri::test::MockRuntime>) -> Result<Value, String> {
        terminals(app.state::<Latest>()).await
    }

    /// A development build never asks GitHub (`cargo test`); a release
    /// build (`cargo test --release`) is checked in
    /// a_release_build_asks_for_the_latest_release.
    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn a_development_build_never_asks_for_a_newer_release() {
        let (app, _) = mock_app_hearing("none");
        let current = app.package_info().version.to_string();
        assert_eq!(
            update_check(app.handle().clone()).await,
            Ok(json!({ "current": current, "latest": null, "newer": false }))
        );
    }

    #[test]
    fn a_build_installed_after_the_app_started_is_offered() {
        // Tests never set when the app started (`run` does): no restart
        // is offered then.
        assert!(!newer_installed(), "not started");
        assert!(
            installed_since(&std::time::UNIX_EPOCH),
            "this test's own build is newer than 1970"
        );
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
        assert!(!installed_since(&later), "nothing newer since");
    }

    /// A release build asks GitHub for the latest release (in tests, the
    /// fake home's downloads stand in for it).
    #[cfg(not(debug_assertions))]
    #[tokio::test]
    async fn a_release_build_asks_for_the_latest_release() {
        let home = hc::fake::Home::new();
        home.write(
            "downloads/sheepy-latest.json",
            r#"{"tag_name": "v999.0.0", "body": " Faster starts \n"}"#,
        );
        let (app, _) = mock_app_hearing("none");
        let current = app.package_info().version.to_string();
        assert_eq!(
            update_check(app.handle().clone()).await,
            Ok(
                json!({ "current": current, "latest": "v999.0.0", "newer": true, "notes": "Faster starts" })
            )
        );
    }

    #[tokio::test]
    async fn a_log_followed_for_the_window_is_kept_until_unfollowed() {
        // On a machine: its reads go through herdr-core, from a task on
        // Tauri's own threads, where no stand-in is (hc::fake's rules): so
        // the window hears herdr-core couldn't be run. That it's asked at
        // all says the log is read with encontra (a plain read waits for
        // the file without a word) on the machine (here, it would be sh).
        let (app, log) = mock_app_hearing("log");
        let follows = || app.state::<logs::Follows>();
        follow(
            app.handle().clone(),
            follows(),
            "f1".into(),
            Some("fl".into()),
            "/home/me/.claude/projects/p/s.jsonl".into(),
            None,
        );
        assert_eq!(
            follows()
                .0
                .lock()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            ["f1"]
        );
        assert_eq!(
            heard(&log),
            json!({ "id": "f1", "error": "can't run herdr-core: Not a directory (os error 20)" })
        );
        unfollow(follows(), "f1".into());
        assert_eq!(follows().0.lock().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn a_restart_fork_resume_or_new_session_is_timed_whether_it_works_or_not() {
        let herdr = Herdr::new("");
        let (app, _) = mock_app_hearing("none");
        let h = || app.handle().clone();
        assert_eq!(
            restart_session(h(), "tm1/t1".into(), "/tmp/a b.jsonl".into(), None, None).await,
            Err("couldn't tell which conversation this is".to_string())
        );
        assert_eq!(
            fork_session(
                h(),
                "tm2/t2".into(),
                CLAUDE_LOG.into(),
                "F".into(),
                Some("--x".into())
            )
            .await,
            Err("not a point in the conversation".to_string())
        );
        assert_eq!(
            resume(
                h(),
                Some("tm3".into()),
                "/w".into(),
                "a b".into(),
                None,
                None
            )
            .await,
            Err("not a session id".to_string())
        );
        assert_eq!(
            new_session(
                h(),
                Some("tm4".into()),
                None,
                None,
                None,
                None,
                None,
                Some("kiro".into()),
                None,
                None
            )
            .await,
            Err("Sheepy doesn't start kiro sessions".to_string())
        );
        assert_eq!(
            timings_kept(&app),
            [
                timing("restart", Some("tm1"), false, &[]),
                timing("fork", Some("tm2"), false, &[]),
                timing("resume", Some("tm3"), false, &["terminal"]),
                timing("new", Some("tm4"), false, &[]),
            ]
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[tokio::test]
    async fn taking_over_ends_the_agent_there_then_resumes_it_in_sheepys_chat() {
        let herdr = core_answering(&[
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (r#""run "*"#, started_as("tv/t6")),
            (
                READS_A_HELPERS_STATE,
                helper_said("idle", r#", "ready_ms": 700"#),
            ),
        ]);
        let (app, _) = mock_app_hearing("none");
        let codex_id = "01a23391-ddb5-7183-a25d-c6052d8c7d86";
        let new = take_over(
            app.handle().clone(),
            Some("tv".into()),
            5150,
            "codex".into(),
            codex_id.into(),
            "/srv/api".into(),
            Some("Gouda".into()),
        )
        .await;
        assert_eq!(new, Ok("tv/t6".to_string()));
        let got = herdr.calls();
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--cwd",
            "/srv/api",
            "--on",
            "tv",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=codex",
            "--",
        ]);
        run.extend(agentd::helper_argv(
            &key,
            "codex",
            "/home/me/.local/bin/codex",
            Some(codex_id),
            None,
            None,
            None,
        ));
        assert_eq!(
            got,
            vec![
                stopping("tv", "5150", "codex"),
                look_for("tv", "codex"),
                run,
                read_state("tv", &key)
            ]
        );
        assert_eq!(
            timings_kept(&app),
            [timing(
                "resume",
                Some("tv"),
                true,
                &["start", "ready", "agent"]
            )]
        );
    }

    #[tokio::test]
    async fn taking_over_what_isnt_that_agent_any_more_is_refused() {
        let herdr = core_answering(&[(STOPS_A_PROCESS, stop_said(3, "not codex\n", ""))]);
        let (app, _) = mock_app_hearing("none");
        let take = |pid, agent: &str| {
            take_over(
                app.handle().clone(),
                Some("tw".into()),
                pid,
                agent.into(),
                CLAUDE_SESSION.into(),
                "/w".into(),
                None,
            )
        };
        assert_eq!(
            take(5150, "codex").await,
            Err("process 5150 isn't codex any more".to_string())
        );
        assert_eq!(take(1, "codex").await, Err("not a process".to_string()));
        assert_eq!(
            take(5150, "kiro").await,
            Err("Sheepy doesn't start kiro sessions".to_string())
        );
        assert_eq!(herdr.calls(), vec![stopping("tw", "5150", "codex")]);
        assert_eq!(timings_kept(&app), [], "nothing was resumed");
    }

    // ---- Commands on this computer, in the fake home ----

    /// An agent's settings here are its file in the home folder: read as
    /// it is, written whole, and a file that doesn't parse isn't written.
    #[tokio::test]
    async fn an_agents_settings_here_are_its_file_in_the_home_folder() {
        let home = hc::fake::Home::new();
        let path = home.join(".claude/settings.json");
        let path = path.to_str().unwrap();
        assert_eq!(
            agent_settings_read(None, "claude".into()).await,
            Ok(json!({ "path": path, "text": "", "exists": false }))
        );
        let text = "{\n  \"model\": \"opus\"\n}\n";
        assert_eq!(
            agent_settings_write(None, "claude".into(), text.into()).await,
            Ok(path.to_string())
        );
        assert_eq!(
            agent_settings_read(None, "claude".into()).await,
            Ok(json!({ "path": path, "text": text, "exists": true }))
        );
        assert_eq!(
            agent_settings_write(None, "claude".into(), "[1]".into()).await,
            Err("settings.json has to be a JSON object ({ … })".to_string())
        );
        assert_eq!(std::fs::read_to_string(path).unwrap(), text, "kept");
        assert_eq!(
            agent_settings_read(None, "kiro".into()).await,
            Err("Sheepy doesn't edit kiro's settings".to_string())
        );
    }

    /// A file here, by its path from the home folder: its text, size and
    /// time; asked again with those, no text (unchanged).
    #[tokio::test]
    async fn a_file_here_is_read_from_the_home_folder() {
        let home = hc::fake::Home::new();
        let file = home.write("notes/plan.md", "# Plan\n");
        let mtime = std::fs::metadata(&file)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let read = |known| read_file(None, "~/notes/plan.md".into(), known, None);
        let full = file.to_str().unwrap();
        assert_eq!(
            serde_json::to_value(read(None).await.unwrap()).unwrap(),
            json!({ "path": full, "size": 7, "mtime": mtime, "text": "# Plan\n", "data": null })
        );
        let known = files::Known { size: 7, mtime };
        assert_eq!(
            serde_json::to_value(read(Some(known)).await.unwrap()).unwrap(),
            json!({ "path": full, "size": 7, "mtime": mtime, "text": null, "data": null })
        );
        assert_eq!(
            read_file(None, "~/notes/gone.md".into(), None, None)
                .await
                .err(),
            Some(format!(
                "There's no file at {}",
                home.join("notes/gone.md").display()
            ))
        );
    }

    /// A file an agent named by a relative path is looked for under the
    /// folders it worked in, here.
    #[tokio::test]
    async fn a_file_written_elsewhere_is_found_in_the_folders_worked_in() {
        let _home = hc::fake::Home::new();
        let work = hc::fake::Folder::new();
        let found = work.write("api/docs/plan.md", "x");
        let empty = hc::fake::Folder::new();
        assert_eq!(
            find_written(
                None,
                vec![
                    empty.to_str().unwrap().into(),
                    work.to_str().unwrap().into()
                ],
                "docs/plan.md".into()
            )
            .await,
            Ok(vec![found.to_str().unwrap().to_string()])
        );
        assert_eq!(
            find_written(
                None,
                vec![empty.to_str().unwrap().into()],
                "docs/plan.md".into()
            )
            .await,
            Ok(vec![])
        );
    }

    /// Comments here are appended to their file in the home's
    /// ~/.sheepy/comments, one JSON line each.
    #[tokio::test]
    async fn comments_here_are_appended_to_their_file_in_the_home_folder() {
        let home = hc::fake::Home::new();
        let name = "0123456789abcdef.jsonl";
        let file = home.join(".sheepy/comments").join(name);
        let append = |records| comments_append(None, name.into(), records);
        assert_eq!(
            append(vec![json!({ "id": "c1", "text": "Why?" })]).await,
            Ok(file.display().to_string())
        );
        assert_eq!(
            append(vec![json!({ "id": "c2", "text": "Fixed" })]).await,
            Ok(file.display().to_string())
        );
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "{\"id\":\"c1\",\"text\":\"Why?\"}\n{\"id\":\"c2\",\"text\":\"Fixed\"}\n"
        );
        assert_eq!(
            comments_append(None, "../x.jsonl".into(), vec![json!({})]).await,
            Err("../x.jsonl isn't a comments file's name".to_string())
        );
    }

    /// The setup screen's facts about this computer: herdr-core's version
    /// (the stand-in's), and only the programs in the fake home.
    #[tokio::test]
    async fn the_setup_screen_sees_what_this_computer_has() {
        let home = hc::fake::Home::new();
        let claude = home.join("bin/claude");
        std::fs::create_dir_all(claude.parent().unwrap()).unwrap();
        hc::fake::write_program(&claude, "#!/bin/sh\n");
        let herdr = Herdr::answering(&Answer {
            // clap's `--version`: its name and version (cli.rs:32, `name = "hc"`).
            stdout: "hc 0.1.21\n".into(),
            stderr: String::new(),
            code: 0,
        });
        assert_eq!(
            setup_status().await,
            json!({
                "herdr_core": { "installed": true, "version": "hc 0.1.21" },
                "encontra": { "installed": false, "path": null },
                "claude": claude.to_str().unwrap(),
                "codex": null,
                "arch": std::env::consts::ARCH,
            })
        );
        assert_eq!(herdr.calls(), calls(&[&["--version"]]));
    }

    /// encontra already on a machine (a stand-in one, whose home has it):
    /// nothing to do.
    #[tokio::test]
    async fn encontra_already_on_a_machine_is_left_as_it_is() {
        let herdr = Herdr::machine("");
        let encontra = herdr.home().join(".local/bin/encontra");
        std::fs::create_dir_all(encontra.parent().unwrap()).unwrap();
        hc::fake::write_program(&encontra, "#!/bin/sh\n[ \"$1\" = stats ]\n");
        assert_eq!(ensure_encontra(Some("vps".into())).await, Ok(None));
        assert_eq!(herdr.calls().len(), 1, "one look");
    }

    /// A new Codex session here with no folder starts in the (fake) home.
    #[tokio::test]
    async fn a_new_session_here_without_a_folder_starts_in_the_home_folder() {
        let home = hc::fake::Home::new();
        let codex = home.join("bin/codex");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        hc::fake::write_program(&codex, "#!/bin/sh\n");
        let herdr = core_answering(&[(r#""run "*"#, started_as("t2"))]);
        let r = start_session(
            &mut timing::Clock::new(),
            None,
            None,
            None,
            None,
            None,
            None,
            Some("codex".into()),
            Some(false),
            None,
        )
        .await;
        assert_eq!(r, Ok("t2".to_string()));
        assert_eq!(
            herdr.calls(),
            [argv(&[
                "run",
                "--bg",
                "--json",
                "--no-parent",
                "--keep",
                "--cwd",
                home.to_str().unwrap(),
                "--",
                codex.to_str().unwrap(),
            ])]
        );
    }

    /// The hosts a new session can go to: the fake home's ssh config's,
    /// without git servers. Without ssh here (`ssh -G` can't run), a git
    /// server is known by its name only.
    #[tokio::test]
    async fn ssh_hosts_are_the_configs_without_git_servers() {
        let home = hc::fake::Home::new();
        home.write(
            ".ssh/config",
            "Host devdesk\n  HostName devdesk.example.com\n  User me\nHost github.com\n  User git\nHost code\n  HostName gitlab.example.com\n",
        );
        let ssh = ["/usr/bin/ssh"]
            .iter()
            .any(|p| std::path::Path::new(p).exists());
        assert_eq!(
            ssh_hosts().await,
            if ssh {
                vec!["devdesk"]
            } else {
                vec!["code", "devdesk"]
            },
            "github.com by its name; code by its HostName, which ssh -G gives"
        );
    }

    /// What ssh would use for each host, as `ssh -G` prints it (one
    /// lowercase `keyword value` line each), decides which are git servers,
    /// on any computer: the test machine's `ssh` here is a stand-in. An
    /// answer from an `ssh -G` that failed is not read.
    #[tokio::test]
    async fn ssh_hosts_reads_who_and_where_each_host_is_from_ssh() {
        let home = hc::fake::Home::new();
        home.write(
            ".ssh/config",
            "Host devdesk\nHost repo\nHost code\nHost lost\n",
        );
        hc::fake::write_program(
            &home.join(".harness/bin/ssh"),
            r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/ssh-calls"
case $3 in
  devdesk) printf 'user me\nhostname devdesk.example.com\nport 22\n' ;;
  repo) printf 'user git\nhostname 10.0.0.5\nport 22\n' ;;
  code) printf 'user me\nhostname gitlab.example.com\nport 22\n' ;;
  *) printf 'user git\n'; echo "ssh: Could not resolve hostname $3" >&2; exit 255 ;;
esac
"#,
        );
        assert_eq!(
            ssh_hosts().await,
            ["devdesk", "lost"],
            "repo logs in as git and code is at gitlab, by ssh -G; lost's ssh -G failed"
        );
        let mut calls: Vec<String> = std::fs::read_to_string(home.join("ssh-calls"))
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        calls.sort();
        assert_eq!(
            calls,
            ["-G -- code", "-G -- devdesk", "-G -- lost", "-G -- repo"]
        );
    }

    // ---- Commands that hand a machine's question to another module ----

    /// Each `exec --json` call, its script cut to the script's first line
    /// (the rest is that module's own): where it ran, for how long at most,
    /// and every argument exactly.
    fn exec_heads(herdr: &Herdr) -> Vec<Vec<String>> {
        herdr
            .calls()
            .into_iter()
            .filter(|c| c.starts_with(&["exec".to_string(), "--json".to_string()]))
            .map(|mut c| {
                c[9] = c[9].lines().next().unwrap_or("").to_string();
                c
            })
            .collect()
    }

    /// `exec_heads`' form of a call of `script` (its first line) on
    /// `machine`, with `args` after it.
    fn exec_head(machine: &str, timeout: &str, script: &str, args: &[&str]) -> Vec<String> {
        let mut call = argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            timeout,
            "--",
            "sh",
            "-c",
            script,
            "sh",
        ]);
        call.extend(argv(args));
        call
    }

    /// agents.py, as logs.rs's PYTHON is given it.
    const AGENTS_PY: &str = include_str!("agents.py");

    /// The first line of logs.rs's PYTHON, which runs agents.py there.
    const RUNS_AGENTS_PY: &str = "command -v python3 >/dev/null 2>&1 || exit 127";

    #[tokio::test]
    async fn sessions_outside_sheepy_and_codexs_tasks_come_from_the_machine() {
        let found = r#"{"sessions":[{"agent":"codex","pid":5150,"cwd":"/srv/api","session":"01a23391-ddb5-7183-a25d-c6052d8c7d86"}]}"#;
        let tasks = r#"{"sessions":[{"id":"01a23391-ddb5-7183-a25d-c6052d8c7d86","name":"Fix the build"}]}"#;
        let herdr = core_answering(&[
            (
                r#"*" discover""#,
                Exec::exited(0, found, "").answer().script(),
            ),
            (
                r#"*" codex-tasks""#,
                Exec::exited(0, tasks, "").answer().script(),
            ),
        ]);
        assert_eq!(
            discover(Some("dv".into())).await,
            Ok(serde_json::from_str::<Value>(found).unwrap())
        );
        assert_eq!(
            codex_tasks(Some("dv".into())).await,
            Ok(serde_json::from_str::<Value>(tasks).unwrap())
        );
        assert_eq!(
            exec_heads(&herdr),
            [
                exec_head("dv", "30", RUNS_AGENTS_PY, &[AGENTS_PY, "discover"]),
                exec_head("dv", "30", RUNS_AGENTS_PY, &[AGENTS_PY, "codex-tasks"]),
            ]
        );
    }

    #[tokio::test]
    async fn codexs_models_are_asked_of_its_program_there() {
        let models_ = r#"{"models":[{"slug":"gpt-5.6-sol","efforts":["low","high"]}]}"#;
        let herdr = core_answering(&[
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (
                r#"*" codex-models /home/me/.local/bin/codex""#,
                Exec::exited(0, models_, "").answer().script(),
            ),
        ]);
        assert_eq!(
            codex_models(Some("cm".into())).await,
            Ok(serde_json::from_str::<Value>(models_).unwrap())
        );
        let mut look = look_for("cm", "codex");
        look[9] = PROGRAM_LOOK.lines().next().unwrap().to_string();
        assert_eq!(
            exec_heads(&herdr),
            [
                look,
                exec_head(
                    "cm",
                    "60",
                    RUNS_AGENTS_PY,
                    &[AGENTS_PY, "codex-models", "/home/me/.local/bin/codex"]
                ),
            ],
            "the program found there"
        );
    }

    #[tokio::test]
    async fn a_sessions_model_sub_agents_log_and_place_in_it_come_from_its_machine() {
        let log = "/home/me/.claude/projects/-srv-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
        let sub = "/home/me/.claude/projects/-srv-shop/0412402d-2239-43de-b2a4-2e360538da88/subagents/agent-a1b2.jsonl";
        let herdr = core_answering(&[
            (
                r#"*"requestedModel"*" sh 4242""#,
                Exec::exited(0, "4242\topus\thigh\t2026-12-17T22:00:00Z\n", "")
                    .answer()
                    .script(),
            ),
            (
                r#"*subagents*"#,
                Exec::exited(
                    0,
                    &format!("a1b2\t{sub}\t2048\t1765000000\t{{\"agentType\":\"Explore\"}}\n"),
                    "",
                )
                .answer()
                .script(),
            ),
            (
                r#"*"grep -b -m1"*"#,
                Exec::exited(0, "51234\n", "").answer().script(),
            ),
            (
                r#"*"sessionId"*" sh 4242""#,
                Exec::exited(0, &format!("{log}\n"), "").answer().script(),
            ),
        ]);
        assert_eq!(
            models(Some("md".into()), vec![4242]).await,
            Ok(vec![logs::ModelOf {
                pid: 4242,
                model: Some("opus".into()),
                effort: Some("high".into()),
                at: Some("2026-12-17T22:00:00Z".into())
            }])
        );
        assert_eq!(
            serde_json::to_value(subagents(Some("md".into()), log.into()).await.unwrap()).unwrap(),
            json!([{ "id": "a1b2", "file": sub, "size": 2048, "mtime": 1765000000, "meta": { "agentType": "Explore" } }])
        );
        assert_eq!(
            log_line_of(
                Some("md".into()),
                log.into(),
                "ce8d6c6f-2c24-47b2-81a4-87101703756b".into()
            )
            .await,
            Ok(Some(51234))
        );
        assert_eq!(
            locate("md/t3".into(), 4242).await,
            Ok(Some(log.to_string()))
        );
        let uuid = "ce8d6c6f-2c24-47b2-81a4-87101703756b";
        assert_eq!(
            exec_heads(&herdr),
            [
                exec_head("md", "30", "", &["4242"]),
                exec_head("md", "30", "", &[log]),
                exec_head("md", "60", "[ -f \"$1\" ] || exit 0", &[log, uuid]),
                exec_head("md", "30", "", &["4242"]),
            ],
            "each on the session's machine (these scripts start on a line of their own)"
        );
        assert_eq!(
            log_line_of(Some("md".into()), "notes.txt".into(), "ce8d6c6f".into()).await,
            Err("not a conversation's log and record".to_string())
        );
        assert_eq!(herdr.calls().len(), 4, "not asked");
    }

    #[tokio::test]
    async fn searching_and_paging_need_encontra_there() {
        let page_ = r#"{"lines":[{"at":120,"line":"{}"}],"from":100,"to":200}"#;
        let herdr = core_answering(&[
            (
                r#"*" page --file "*"#,
                Exec::exited(0, page_, "").answer().script(),
            ),
            // encontra missing: the shell's "not found", exit 127.
            (
                r#"*" query "*"#,
                Exec::exited(127, "", "sh: encontra: not found\n")
                    .answer()
                    .script(),
            ),
        ]);
        assert_eq!(
            page(
                Some("sp".into()),
                "/home/me/.claude/projects/p/s.jsonl".into(),
                100,
                200
            )
            .await,
            Ok(serde_json::from_str::<Value>(page_).unwrap())
        );
        assert_eq!(
            search(
                Some("sp".into()),
                vec!["query".into(), "build failed".into()]
            )
            .await,
            Err(
                "encontra isn't installed on that machine (github.com/aseghehey/encontra)"
                    .to_string()
            )
        );
        // logs.rs's SEARCH: encontra wherever it is there, else exit 127.
        let search_with = |timeout: &str, args: &[&str]| {
            let mut call = argv(&[
                "exec",
                "--json",
                "--on",
                "sp",
                "--timeout",
                timeout,
                "--",
                "sh",
                "-c",
                "for s in \"$HOME/.local/bin/encontra\" \"$(command -v encontra 2>/dev/null)\" \"$HOME/.local/share/herdr-search/bin/herdr-search\"; do\n  [ -n \"$s\" ] && [ -x \"$s\" ] && exec \"$s\" \"$@\"\ndone\nexit 127",
                "sh",
            ]);
            call.extend(argv(args));
            call
        };
        assert_eq!(
            herdr.calls(),
            vec![
                search_with(
                    "120",
                    &[
                        "page",
                        "--file",
                        "/home/me/.claude/projects/p/s.jsonl",
                        "--from",
                        "100",
                        "--to",
                        "200"
                    ]
                ),
                search_with("60", &["query", "build failed"]),
            ]
        );
    }

    #[tokio::test]
    async fn the_folders_in_a_folder_on_a_machine() {
        let herdr =
            Herdr::answering(&Exec::exited(0, "dir\t/home/me/code\nshop\napi\n", "").answer());
        assert_eq!(
            list_dirs(Some("ld".into()), "  ".into()).await,
            Ok(json!({ "state": "dir", "path": "/home/me/code", "dirs": ["shop", "api"] }))
        );
        assert_eq!(
            list_dirs(Some("ld".into()), "-x".into()).await,
            Err("not a folder".to_string())
        );
        assert_eq!(
            herdr.calls(),
            vec![argv(&[
                "exec",
                "--json",
                "--on",
                "ld",
                "--timeout",
                "20",
                "--",
                "sh",
                "-c",
                LIST_DIRS,
                "sh",
                "~",
            ])],
            "an empty folder is the home folder; an option isn't asked about"
        );
    }

    #[test]
    fn a_fork_point_is_an_id() {
        assert!(valid_point("ce8d6c6f-2c24-47b2-81a4-87101703756b"));
        assert!(valid_point("01a251ba-8ede-7d11-979c-5c31e566a22b"));
        assert!(!valid_point(""));
        assert!(!valid_point("--model"), "not an option");
        assert!(!valid_point("a b"));
        assert!(!valid_point(&"a".repeat(65)));
    }

    #[test]
    fn a_pasted_image_keeps_only_a_pictures_extension() {
        assert_eq!(super::image_ext("PNG"), Some("png"));
        assert_eq!(super::image_ext("jpg"), Some("jpeg"));
        assert_eq!(super::image_ext("webp"), Some("webp"));
        assert_eq!(super::image_ext("sh"), None);
        assert_eq!(super::image_ext("png/../../x"), None);
    }

    #[test]
    fn a_session_name_is_one_short_line_never_an_option() {
        assert_eq!(
            session_name("  Brie   Otter \n").as_deref(),
            Some("Brie Otter")
        );
        assert_eq!(
            session_name("Gouda\u{7}Heron").as_deref(),
            Some("GoudaHeron")
        );
        assert_eq!(session_name(&"x".repeat(100)).map(|n| n.len()), Some(60));
        assert_eq!(session_name("--dangerously"), None);
        assert_eq!(session_name("   "), None);
    }

    #[test]
    fn the_holder_is_read_from_herdr_cores_status() {
        let status = r#"{"core":{"id":"c"},"holder":{"current":true,"instance":"9c3cf58a","pid":4689,"terminals":4},"pid":4609}"#;
        assert_eq!(holder_of(status).as_deref(), Some("9c3cf58a"));
        assert_eq!(holder_of(r#"{"holder":null}"#), None);
        assert_eq!(holder_of(r#"{"holder":{"instance":" "}}"#), None);
        assert_eq!(holder_of("not json"), None);
    }

    use super::*;

    #[tokio::test]
    async fn stop_ends_what_the_process_started_too() {
        let _home = hc::fake::Home::new();
        // A launcher (sh) whose real program (sleep) runs below it.
        // Started in a group of its own: ended, sleep and all, if the test
        // fails before STOP ends it.
        let mut child = hc::spawn_local(
            hc::local_command("sh")
                .args(["-c", "sleep 30 & echo $! ; wait"])
                .stdout(std::process::Stdio::piped()),
        )
        .unwrap();
        let pid = child.id().unwrap().to_string();
        let mut out = tokio::io::BufReader::new(child.stdout().unwrap());
        let mut kid = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut out, &mut kid)
            .await
            .unwrap();
        let kid = kid.trim().to_string();
        let r = hc::sh(None, STOP, &[&pid, "sh"], 20).await.unwrap();
        assert_eq!(r.code, 0, "{}", r.stdout);
        let _ = child.wait().await;
        let left = hc::sh(None, r#"kill -0 "$1" 2>/dev/null && case "$(ps -o stat= -p "$1")" in Z*) echo gone ;; *) echo running ;; esac || echo gone"#, &[&kid], 10).await.unwrap();
        assert_eq!(
            left.stdout.trim(),
            "gone",
            "the program below the launcher ended too"
        );
    }

    #[test]
    fn every_command_is_declared_and_allowed() {
        // What generate_handler! registers, what build.rs declares, and what
        // the window's capability allows must be the same set, or a command
        // can't be called (or one is allowed that doesn't exist).
        let src = include_str!("lib.rs");
        let at = src.find("tauri::generate_handler![").unwrap();
        let list = &src[at + "tauri::generate_handler![".len()..];
        let registered: std::collections::BTreeSet<String> = list[..list.find(']').unwrap()]
            .split(',')
            // A command in a module of its own (pty::terminal_open) is called by its name.
            .map(|c| c.trim().rsplit("::").next().unwrap_or("").to_string())
            .filter(|c| !c.is_empty())
            .collect();
        let build = include_str!("../build.rs");
        let decl = &build[build.find("COMMANDS").unwrap()..build.find("];").unwrap()];
        let declared: std::collections::BTreeSet<String> = decl
            .split('"')
            .skip(1)
            .step_by(2)
            .map(String::from)
            .collect();
        let cap: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let allowed: std::collections::BTreeSet<String> = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .filter_map(|p| p.strip_prefix("allow-"))
            .map(|p| p.replace('-', "_"))
            .collect();
        assert_eq!(
            registered, declared,
            "build.rs COMMANDS vs generate_handler!"
        );
        assert_eq!(
            registered, allowed,
            "capabilities/default.json vs generate_handler!"
        );
    }

    #[tokio::test]
    async fn stop_ends_only_the_program_named() {
        let _home = hc::fake::Home::new();
        let child = hc::spawn_local(hc::local_command("sleep").arg("30")).unwrap();
        let pid = child.id().unwrap().to_string();
        let other = hc::sh(None, STOP, &[&pid, "codex"], 20).await.unwrap();
        assert_eq!(other.code, 3, "a sleep isn't codex: left alone");
        let out = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!((out.code, out.stdout.as_str()), (0, "stopped\n"));
        let _ = child.wait().await;
        // Not the pid just reaped, which another process may have now: one
        // no process can have (beyond Linux's and macOS's largest).
        let none = i32::MAX.to_string();
        let gone = hc::sh(None, STOP, &[&none, "sleep"], 20).await.unwrap();
        assert_eq!((gone.code, gone.stdout.as_str()), (0, "gone\n"));
    }

    #[test]
    fn agents_and_their_logs() {
        assert_eq!(Agent::parse(None).unwrap(), Agent::Claude);
        assert_eq!(Agent::parse(Some("codex")).unwrap(), Agent::Codex);
        assert!(Agent::parse(Some("kiro")).is_err());
        assert_eq!(
            Agent::of_log(
                "/home/me/.claude/projects/-w-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl"
            ),
            Some((Agent::Claude, "0412402d-2239-43de-b2a4-2e360538da88".into()))
        );
        assert_eq!(
            Agent::of_log(
                "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-01a23391-ddb5-7183-a25d-c6052d8c7d86.jsonl"
            ),
            Some((Agent::Codex, "01a23391-ddb5-7183-a25d-c6052d8c7d86".into()))
        );
        assert_eq!(
            Agent::of_log("/home/me/.codex/sessions/rollout-x.jsonl"),
            None
        );
        assert_eq!(Agent::of_log("/tmp/a b.jsonl"), None);
        assert_eq!(Agent::Claude.resume_args("abc"), vec!["--resume", "abc"]);
        assert_eq!(Agent::Codex.resume_args("abc"), vec!["resume", "abc"]);
    }

    #[test]
    fn codex_flags_for_model_and_effort() {
        assert_eq!(codex_flags(None, None).unwrap(), Vec::<String>::new());
        assert_eq!(
            codex_flags(Some("gpt-5.6-sol"), Some("high")).unwrap(),
            vec!["-m", "gpt-5.6-sol", "-c", "model_reasoning_effort=high"]
        );
        assert!(codex_flags(Some("-x"), None).is_err());
        assert!(codex_flags(None, Some("extreme")).is_err());
        assert_eq!(
            codex_flags(None, Some("ultra")).unwrap(),
            vec!["-c", "model_reasoning_effort=ultra"]
        );
    }

    #[test]
    fn the_program_is_found_as_a_file_not_a_function() {
        let dir = hc::fake::Folder::new();
        let exe = dir.join("codex");
        // Not executable yet: it must not be taken for the program.
        std::fs::write(&exe, "").unwrap();
        let run = |path: &str| {
            let out = hc::fake::command("/bin/sh")
                .arg("-c")
                .arg(PROGRAM_LOOK)
                .arg("sh")
                .arg("codex")
                .env("PATH", path)
                .env("SHELL", "/nonexistent")
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        assert_eq!(program_path(&run(dir.to_str().unwrap()), "codex"), None);
        std::fs::set_permissions(&exe, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        assert_eq!(
            program_path(&run(dir.to_str().unwrap()), "codex").as_deref(),
            Some(exe.to_str().unwrap())
        );
    }

    /// A program found is remembered, for this test's thread only: another
    /// test (thread) asks its own stand-in again.
    #[tokio::test]
    async fn programs_found_are_remembered_per_test() {
        let codex_in = |herdr: &hc::fake::Herdr| {
            let codex = herdr.home().join("bin/codex");
            std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
            hc::fake::write_program(&codex, "#!/bin/sh\n");
            codex.to_str().unwrap().to_string()
        };
        let here = hc::fake::Herdr::machine("");
        let codex = codex_in(&here);
        assert_eq!(
            agent_argv(Some("vps"), Agent::Codex).await,
            [codex.as_str()]
        );
        assert_eq!(
            agent_argv(Some("vps"), Agent::Codex).await,
            [codex.as_str()]
        );
        assert_eq!(here.calls().len(), 1, "asked once");
        let (argv, codex, asked) = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                let herdr = hc::fake::Herdr::machine("");
                let codex = codex_in(&herdr);
                let argv = agent_argv(Some("vps"), Agent::Codex).await;
                (argv, codex, herdr.calls().len())
            })
        })
        .join()
        .unwrap();
        assert_eq!((argv, asked), (vec![codex], 1), "its own stand-in's");
    }

    /// The models palette asks the Codex a test put in its fake home, and
    /// no other: without one there, nothing is run.
    #[tokio::test]
    async fn codex_models_asks_only_a_codex_in_the_fake_home() {
        let home = hc::fake::Home::new();
        let none = codex_models(None).await.unwrap();
        assert_eq!(none["models"], serde_json::json!([]));
        let codex = home.join("bin/codex");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        hc::fake::write_program(
            &codex,
            r#"#!/bin/sh
echo '{"models": [{"slug": "fake-1", "display_name": "Fake", "visibility": "list"}]}'
"#,
        );
        let found = codex_models(None).await.unwrap();
        assert_eq!(found["models"][0]["slug"], "fake-1");
    }

    /// In tests a program is found only in a test's own folders: on its
    /// PATH or its login shell's, never the computer's (where a real
    /// `codex` or `claude` may be).
    #[tokio::test]
    async fn programs_are_found_only_in_the_fake_home() {
        let home = hc::fake::Home::new();
        assert_eq!(
            find_program(None, "nice").await,
            None,
            "the system's: not on PATH"
        );
        // Found outside the test's folders anyway (its .profile adds the
        // system's): taken for not found.
        if ["/usr/bin/nice", "/bin/nice"]
            .iter()
            .any(|p| std::path::Path::new(p).exists())
        {
            home.write(".profile", "PATH=/usr/bin:/bin:$PATH");
            assert_eq!(find_program(None, "nice").await, None, "found outside");
        } else {
            eprintln!("no nice in /usr/bin or /bin: the found-outside check skipped");
        }
        let on_path = home.join("bin/claude");
        std::fs::create_dir_all(on_path.parent().unwrap()).unwrap();
        hc::fake::write_program(&on_path, "#!/bin/sh\n");
        assert_eq!(
            find_program(None, "claude").await.as_deref(),
            on_path.to_str()
        );
        let from_profile = home.join("tools/codex");
        std::fs::create_dir_all(from_profile.parent().unwrap()).unwrap();
        hc::fake::write_program(&from_profile, "#!/bin/sh\n");
        home.write(
            ".profile",
            &format!("PATH={}:$PATH", from_profile.parent().unwrap().display()),
        );
        assert_eq!(
            find_program(None, "codex").await.as_deref(),
            from_profile.to_str(),
            "through the login shell"
        );
    }

    /// Another machine's programs are its own: a path there is taken as
    /// production takes it, tests or not.
    #[tokio::test]
    async fn a_program_on_another_machine_is_found_where_it_is() {
        use hc::fake::answer::Exec;
        let herdr = hc::fake::Herdr::answering(
            &Exec::exited(0, "SHEEPY-PATH:/home/me/.local/bin/claude\n", "").answer(),
        );
        assert_eq!(
            find_program(Some("vps"), "claude").await.as_deref(),
            Some("/home/me/.local/bin/claude")
        );
        assert_eq!(herdr.calls().len(), 1);
    }

    /// A stand-in machine runs its programs on this computer, so a program
    /// it finds outside a test's folders counts as not found, as here,
    /// whatever its `.profile` puts on PATH: no test runs a real `codex`.
    #[tokio::test]
    async fn a_stand_in_machine_finds_no_program_outside_the_tests_folders() {
        let _home = hc::fake::Home::new();
        let herdr = hc::fake::Herdr::machine("");
        // A folder like /usr/bin: not a test's own.
        let system = hc::PrivateDir::new_in(&std::env::temp_dir(), "sheepy-not-a-test").unwrap();
        let ran = system.join("ran");
        hc::fake::write_program(
            &system.join("codex"),
            &format!(
                "#!/bin/sh\necho \"$0 $*\" >> {}\necho '{{\"models\": [{{\"slug\": \"the-real-codex\", \"visibility\": \"list\"}}]}}'\n",
                hc::fake::quote(ran.to_str().unwrap())
            ),
        );
        std::fs::write(
            herdr.home().join(".profile"),
            format!("PATH={}:$PATH\n", system.display()),
        )
        .unwrap();
        assert_eq!(find_program(Some("vps"), "codex").await, None);
        let models = codex_models(Some("vps".into())).await;
        assert!(!ran.exists(), "it ran: {models:?}");
    }

    #[test]
    fn program_paths_for_each_agent() {
        assert_eq!(
            program_path("SHEEPY-PATH:/opt/bin/codex\n", "codex").as_deref(),
            Some("/opt/bin/codex")
        );
        assert_eq!(program_path("SHEEPY-PATH:/opt/bin/claude\n", "codex"), None);
    }

    #[test]
    fn machine_names_herdr_core_takes() {
        assert!(valid_machine_name("devdesk"));
        assert!(valid_machine_name("build-box_2.lan"));
        assert!(!valid_machine_name(""));
        assert!(!valid_machine_name("--help"));
        assert!(!valid_machine_name("a b"));
        assert!(!valid_machine_name("x;rm"));
    }

    #[test]
    fn login_answers_read() {
        assert_eq!(
            login_answer("noise\nlogged in to devdesk: connected\n", "devdesk").unwrap(),
            "devdesk is connected again"
        );
        assert!(
            login_answer("logged in to devdesk: needs_login\n", "devdesk")
                .unwrap_err()
                .contains("needs_login")
        );
        let e = login_answer(
            r#"{"error":{"kind":"usage","message":"logging in needs a terminal"}}"#,
            "devdesk",
        )
        .unwrap_err();
        assert_eq!(e, "devdesk: logging in needs a terminal");
        assert!(
            login_answer("", "devdesk")
                .unwrap_err()
                .contains("herdr-core machine login devdesk")
        );
    }

    #[test]
    fn git_servers_are_not_hosts_to_work_on() {
        assert!(is_git_host(
            "github.example.com",
            Some("git"),
            Some("github.example.com")
        ));
        assert!(
            is_git_host("work-git", Some("git"), Some("10.0.0.5")),
            "logs in as git"
        );
        assert!(
            is_git_host("git.example.com", Some("me"), Some("git.example.com")),
            "a git. name"
        );
        assert!(
            is_git_host("gh", Some("me"), Some("github.com")),
            "an alias for github"
        );
        assert!(is_git_host("GitLab", None, None));
        assert!(is_git_host("repo", Some("me"), Some("ssh.dev.azure.com")));
        assert!(!is_git_host(
            "devdesk",
            Some("me"),
            Some("dev-box-1.example.com")
        ));
        assert!(!is_git_host("build-box", Some("me"), Some("10.0.0.7")));
        assert!(
            !is_git_host("digit", Some("me"), Some("digit.example.com")),
            "git inside a word isn't a git server"
        );
        assert!(
            !is_git_host("devdesk", None, None),
            "ssh couldn't say: kept"
        );
    }

    #[test]
    fn ssh_g_answers_read() {
        let (u, h) =
            ssh_user_and_hostname("host devdesk\nuser me\nhostname dev.example.com\nport 22\n");
        assert_eq!(u.as_deref(), Some("me"));
        assert_eq!(h.as_deref(), Some("dev.example.com"));
        assert_eq!(ssh_user_and_hostname(""), (None, None));
    }

    #[test]
    fn dir_lists_read_from_the_script() {
        let v = parse_dir_list("motd\ndir\t/home/me\n.config\ncode\nmy files\n").unwrap();
        assert_eq!(v["state"], "dir");
        assert_eq!(v["path"], "/home/me");
        assert_eq!(
            v["dirs"],
            serde_json::json!([".config", "code", "my files"])
        );
        assert_eq!(
            parse_dir_list("missing\t/w/new\n").unwrap()["dirs"],
            serde_json::json!([])
        );
        assert!(parse_dir_list("").is_none());
    }

    #[tokio::test]
    async fn list_dirs_on_this_computer() {
        let home = hc::fake::Home::new();
        let base = hc::fake::Folder::new();
        std::fs::create_dir_all(base.join("alpha")).unwrap();
        std::fs::create_dir_all(base.join("with space")).unwrap();
        std::fs::create_dir_all(base.join(".hidden")).unwrap();
        std::fs::write(base.join("a-file.txt"), "x").unwrap();
        let v = list_dirs(None, base.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(v["state"], "dir");
        let mut dirs: Vec<String> = serde_json::from_value(v["dirs"].clone()).unwrap();
        dirs.sort();
        assert_eq!(dirs, vec![".hidden", "alpha", "with space"]);
        let missing = list_dirs(None, base.join("nope").to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(missing["state"], "missing");
        let file = list_dirs(None, base.join("a-file.txt").to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(file["state"], "file");
        std::fs::create_dir(home.join("code")).unwrap();
        let listed = list_dirs(None, "~".into()).await.unwrap();
        assert_eq!(
            listed,
            serde_json::json!({"path": home.to_str().unwrap(), "state": "dir", "dirs": [".harness", ".tmp", "code"]})
        );
    }

    #[test]
    fn folder_states_read_from_the_script() {
        assert_eq!(
            parse_folder_state("dir\t/home/me/code\n"),
            Some(("dir".into(), "/home/me/code".into()))
        );
        assert_eq!(
            parse_folder_state("greeting from a login shell\nmissing\t/w/new one\n"),
            Some(("missing".into(), "/w/new one".into()))
        );
        assert_eq!(
            parse_folder_state("file\t/etc/hosts"),
            Some(("file".into(), "/etc/hosts".into()))
        );
        assert_eq!(parse_folder_state(""), None);
        assert_eq!(parse_folder_state("weird\t/x"), None);
    }

    #[tokio::test]
    async fn folder_state_on_this_computer() {
        let fake = hc::fake::Home::new();
        let home = fake.to_str().unwrap().to_string();
        assert_eq!(
            folder_state_on(None, "~").await.unwrap(),
            ("dir".into(), home.clone())
        );
        let missing = fake.join("no such folder");
        let missing = missing.to_str().unwrap();
        assert_eq!(
            folder_state_on(None, missing).await.unwrap(),
            ("missing".into(), missing.into())
        );
        let file = fake.write("a-file", "x");
        let file = file.to_str().unwrap();
        assert_eq!(
            folder_state_on(None, file).await.unwrap(),
            ("file".into(), file.into())
        );
        let (state, path) = folder_state_on(None, "~/no such folder").await.unwrap();
        assert_eq!(state, "missing");
        assert_eq!(path, format!("{home}/no such folder"));
    }

    #[test]
    fn launch_flags_for_model_and_effort() {
        assert_eq!(launch_flags(None, None).unwrap(), Vec::<String>::new());
        assert_eq!(
            launch_flags(Some("default"), Some("")).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            launch_flags(Some("opus[1m]"), Some("xhigh")).unwrap(),
            vec!["--model", "opus[1m]", "--effort", "xhigh"]
        );
        assert!(launch_flags(Some("--dangerous"), None).is_err());
        assert!(launch_flags(Some("opus; rm"), None).is_err());
        assert!(launch_flags(None, Some("extreme")).is_err());
    }

    #[test]
    fn core_errors_in_plain_words() {
        let o = hc::Out { code: 1, stdout: r#"{"error":{"hint":"read its screen first","kind":"blocked","message":"t14 is blocked (question)"}}"#.into(), stderr: String::new() };
        assert_eq!(core_error(&o), "t14 is blocked (question)");
        let o = hc::Out {
            code: 1,
            stdout: String::new(),
            stderr: "first\nno such terminal".into(),
        };
        assert_eq!(core_error(&o), "no such terminal");
    }

    fn out(stdout: &str) -> hc::Out {
        hc::Out {
            code: 0,
            stdout: stdout.into(),
            stderr: String::new(),
        }
    }

    #[test]
    fn a_started_terminal_gives_its_address() {
        assert_eq!(
            started(
                &out(r#"{"address":"vps/t1k","state":"live"}"#),
                Some("vps"),
                None
            )
            .unwrap(),
            "vps/t1k"
        );
    }

    #[test]
    fn a_missing_folder_is_said_plainly() {
        let o = out(
            r#"{"error":{"hint":"check the program name and cwd","kind":"spawn_failed","message":"cannot start \"claude\": No such file or directory (os error 2)"}}"#,
        );
        assert_eq!(
            started(&o, Some("vps"), Some("/Volumes/x")).unwrap_err(),
            "There's no folder /Volumes/x on vps (or Claude Code isn't installed there)."
        );
        assert_eq!(
            started(&o, None, None).unwrap_err(),
            "Claude Code isn't installed on this computer (claude wasn't found)."
        );
    }

    #[test]
    fn a_missing_program_given_as_a_path_is_named_by_its_name() {
        let o = out(
            r#"{"error":{"kind":"spawn_failed","message":"cannot start \"/opt/bin/codex\": No such file or directory (os error 2)"}}"#,
        );
        assert_eq!(
            started(&o, None, None).unwrap_err(),
            "Codex isn't installed on this computer (/opt/bin/codex wasn't found)."
        );
        let o = out(
            r#"{"error":{"kind":"spawn_failed","message":"cannot start \"/home/me/.local/bin/claude\": No such file or directory"}}"#,
        );
        assert_eq!(
            started(&o, Some("vps"), Some("/srv/shop")).unwrap_err(),
            "There's no folder /srv/shop on vps (or Claude Code isn't installed there)."
        );
    }

    #[test]
    fn a_login_shell_whose_startup_files_reset_its_arguments_still_finds_the_program() {
        let _home = hc::fake::Home::new();
        let dir = hc::fake::Folder::new();
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = bin.join("claude");
        hc::fake::write_program(&exe, "#!/bin/sh\n");
        let shell = dir.join("resets");
        // A login shell whose startup files run `set --`, and whose PATH has claude.
        hc::fake::write_program(
            &shell,
            &format!(
                "#!/bin/sh\ncmd=$2; shift 2\nexec /bin/sh -c \"set --; PATH={}:$PATH; $cmd\" \"$@\"\n",
                bin.display()
            ),
        );
        let out = hc::fake::command("/bin/sh")
            .arg("-c")
            .arg(PROGRAM_LOOK)
            .arg("sh")
            .arg("claude")
            .env("SHELL", &shell)
            .output()
            .unwrap();
        let found = String::from_utf8_lossy(&out.stdout).into_owned();
        assert_eq!(
            program_path(&found, "claude").as_deref(),
            Some(exe.to_str().unwrap())
        );
    }

    #[test]
    fn a_login_shell_without_whence_or_type_p_still_finds_the_program() {
        let _home = hc::fake::Home::new();
        let dir = hc::fake::Folder::new();
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = bin.join("codex");
        hc::fake::write_program(&exe, "#!/bin/sh\n");
        let shell = dir.join("dashlike");
        // A login shell like dash: no whence, no type -P; its PATH has codex.
        hc::fake::write_program(
            &shell,
            &format!(
                "#!/bin/sh\ncmd=$2; shift 2\nexec /bin/sh -c \"whence() {{ return 127; }}; type() {{ return 2; }}; PATH={}:$PATH; $cmd\" \"$@\"\n",
                bin.display()
            ),
        );
        let out = hc::fake::command("/bin/sh")
            .arg("-c")
            .arg(PROGRAM_LOOK)
            .arg("sh")
            .arg("codex")
            .env("SHELL", &shell)
            .output()
            .unwrap();
        let found = String::from_utf8_lossy(&out.stdout).into_owned();
        assert_eq!(
            program_path(&found, "codex").as_deref(),
            Some(exe.to_str().unwrap())
        );
    }

    #[test]
    fn a_missing_codex_is_named_codex() {
        let o = out(
            r#"{"error":{"hint":"check the program name and cwd","kind":"spawn_failed","message":"cannot start \"codex\": No such file or directory (os error 2)"}}"#,
        );
        assert_eq!(
            started(&o, None, None).unwrap_err(),
            "Codex isn't installed on this computer (codex wasn't found)."
        );
        assert_eq!(
            started(&o, Some("vps"), Some("/Volumes/x")).unwrap_err(),
            "There's no folder /Volumes/x on vps (or Codex isn't installed there)."
        );
    }

    #[test]
    fn the_trust_question_is_answered_yes() {
        let screen = " Accessing workspace:\n\n /\n\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n";
        assert_eq!(
            trust_keys(screen),
            Some(vec!["down".to_string(), "enter".to_string()])
        );
        let already = " ❯ Yes, I trust this folder\n   No, exit\n";
        assert_eq!(trust_keys(already), Some(vec!["enter".to_string()]));
        assert_eq!(
            trust_keys("❯ 1. Pin it\n  2. Approve\n"),
            None,
            "another menu: nothing pressed"
        );
    }

    #[test]
    fn claude_is_found_in_a_login_shells_noisy_answer() {
        assert_eq!(
            program_path("SHEEPY-PATH:/home/me/.local/bin/claude\n", "claude").as_deref(),
            Some("/home/me/.local/bin/claude")
        );
        let noisy = "SHEEPY-PATH:\x1b]1337;RemoteHost=me@mac\x07\x1b]1337;CurrentDir=/Users/me\x07/Users/me/.local/bin/claude\n";
        assert_eq!(
            program_path(noisy, "claude").as_deref(),
            Some("/Users/me/.local/bin/claude")
        );
        assert_eq!(program_path("SHEEPY-PATH:\n", "claude"), None);
        assert_eq!(program_path("nothing marked", "claude"), None);
    }

    #[test]
    fn an_error_printed_on_stderr_is_read_too() {
        let o = hc::Out { code: 1, stdout: String::new(), stderr: r#"{"error":{"kind":"spawn_failed","message":"cannot start \"claude\": No such file or directory (os error 2)"}}"#.into() };
        assert_eq!(
            started(&o, None, Some("/Users/me")).unwrap_err(),
            "There's no folder /Users/me on this computer (or Claude Code isn't installed there)."
        );
    }

    #[test]
    fn other_errors_keep_herdr_cores_words() {
        let o = out(r#"{"error":{"kind":"unreachable","message":"vps isn't reachable"}}"#);
        assert_eq!(
            started(&o, Some("vps"), None).unwrap_err(),
            "vps isn't reachable"
        );
        let o = hc::Out {
            code: 1,
            stdout: "".into(),
            stderr: "boom\nlast line".into(),
        };
        assert_eq!(started(&o, None, None).unwrap_err(), "last line");
    }
}
