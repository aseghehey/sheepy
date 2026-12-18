//! Sheepy: a chat for Claude Code sessions kept alive by herdr-core.

mod agentd;
mod asks;
mod comments;
mod files;
mod hc;
mod logs;
mod notify;
mod pty;
mod settings;
mod setup;
mod stay;
mod store;
mod timing;

use serde_json::Value;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, BufReader};

/// The latest full picture from `herdr-core events` (terminals with their
/// foreground program, labels and title; machines), for a window that opens
/// or reloads after it arrived. `ls --json` is only a summary.
#[derive(Default)]
struct Latest(Mutex<Option<Value>>);

/// Follows herdr-core's facts as they change: every line of `events --json`
/// is the full picture (terminals with their foreground program and status,
/// machines), sent to the window as "terminals". Restarts if it ends.
fn watch_terminals(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let child = tokio::process::Command::new(hc::bin())
                .args(["events", "--json"])
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn();
            match child {
                Ok(mut child) => {
                    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
                    // Silent for five minutes: start it again (it may have stopped delivering).
                    while let Ok(Ok(Some(line))) =
                        tokio::time::timeout(std::time::Duration::from_secs(300), lines.next_line())
                            .await
                    {
                        if let Ok(v) = serde_json::from_str::<Value>(&line) {
                            if v.get("terminals").is_some_and(Value::is_array) {
                                *app.state::<Latest>().0.lock().unwrap() = Some(v.clone());
                            }
                            let _ = app.emit("terminals", v);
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
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
}

/// The first picture a fresh `herdr-core events` sends: everything it knows
/// now, in full.
async fn fresh_picture() -> Result<Value, String> {
    let mut child = tokio::process::Command::new(hc::bin())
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
            match fresh_picture().await {
                Ok(v) if v.get("terminals").is_some_and(Value::is_array) => {
                    *app.state::<Latest>().0.lock().unwrap() = Some(v.clone());
                    let _ = app.emit("terminals", v);
                }
                Ok(_) => {}
                Err(e) => log::warn!("refreshing the picture: {e}"),
            }
        }
    });
}

/// The full picture now, sent to the window at once (after closing or
/// starting a session, so it doesn't wait for the next refresh).
#[tauri::command]
async fn refresh_now(app: AppHandle) -> Result<(), String> {
    let v = fresh_picture().await?;
    if v.get("terminals").is_some_and(Value::is_array) {
        *app.state::<Latest>().0.lock().unwrap() = Some(v.clone());
        let _ = app.emit("terminals", v);
    }
    Ok(())
}

/// Everything herdr-core knows now, in full (the same shape as an event):
/// the latest event's picture, else the first one a fresh `events` sends.
#[tauri::command]
async fn terminals(latest: State<'_, Latest>) -> Result<Value, String> {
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

/// Types `text` into the agent's terminal and presses Enter. herdr-core
/// refuses while the agent shows a question (typing would answer it);
/// `force`: the window chose the answer to type into on purpose. A refusal
/// comes back as "blocked: …".
#[tauri::command]
async fn send(address: String, text: String, force: Option<bool>) -> Result<(), String> {
    let mut args = vec!["send", address.as_str(), text.as_str()];
    if force == Some(true) {
        args.push("--force");
    }
    let out = hc::run(&args).await?;
    if out.ok() {
        return Ok(());
    }
    let blocked = serde_json::from_str::<Value>(out.stdout.trim())
        .ok()
        .and_then(|v| {
            v.pointer("/error/kind")
                .and_then(Value::as_str)
                .map(|k| k == "blocked")
        })
        .unwrap_or(false);
    let e = core_error(&out);
    log::warn!("sending to {address} failed: {e}");
    Err(if blocked { format!("blocked: {e}") } else { e })
}

/// When this process started, to tell whether a newer build was installed since.
static STARTED: std::sync::OnceLock<std::time::SystemTime> = std::sync::OnceLock::new();

/// A newer build of this app was installed after it started (the stable
/// install script replaces the app in place): the window offers a restart.
#[tauri::command]
fn newer_installed() -> bool {
    let Some(started) = STARTED.get() else {
        return false;
    };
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
fn follow(
    app: AppHandle,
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

/// How to start an agent on `machine`: its path there, found once (a login
/// shell's PATH when herdr-core's own lacks it), and the flags it always gets.
async fn agent_argv(machine: Option<&str>, agent: Agent) -> Vec<String> {
    static FOUND: std::sync::OnceLock<Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    let cache = FOUND.get_or_init(Default::default);
    let program = agent.program();
    let key = format!("{}\u{0}{program}", machine.unwrap_or(""));
    let cached = cache.lock().unwrap().get(&key).cloned();
    let path = match cached {
        Some(p) => p,
        None => match find_program(machine, program).await {
            Some(p) => {
                cache.lock().unwrap().insert(key, p.clone());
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
                tokio::process::Command::new("ssh")
                    .args(["-G", "--", &host])
                    .stdin(std::process::Stdio::null())
                    .output(),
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
    let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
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
async fn restart_session(
    app: AppHandle,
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
async fn fork_session(
    app: AppHandle,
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
async fn update_check(app: AppHandle) -> Result<Value, String> {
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
    let out = hc::sh(
        machine.as_deref(),
        STOP,
        &[&pid.to_string(), kind.program()],
        30,
    )
    .await?;
    match out.code {
        0 => {
            log::info!("ended {} {pid} outside Sheepy", kind.program());
            Ok("ended".into())
        }
        3 => Err(format!("process {pid} isn't {} any more", kind.program())),
        4 => Err("it didn't stop: quit it where it runs".into()),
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
async fn take_over(
    app: AppHandle,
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
    let pid_s = pid.to_string();
    let out = hc::sh(machine.as_deref(), STOP, &[&pid_s, kind.program()], 30).await?;
    match out.code {
        0 => {}
        3 => return Err(format!("process {pid} isn't {} any more", kind.program())),
        4 => return Err("it didn't stop: quit it where it runs, then try again".into()),
        _ => return Err(format!("couldn't stop it: {}", out.stderr.trim())),
    }
    log::info!("took over {} {pid} ({session})", kind.program());
    resume(app, machine, cwd, session, title, Some(agent)).await
}

/// Where Sheepy writes its log./// Where Sheepy writes its log.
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
async fn resume(
    app: AppHandle,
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
async fn new_session(
    app: AppHandle,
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
                std::env::var("HOME").ok()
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
            let home = std::env::var("HOME").map_err(|_| "no home folder".to_string())?;
            let dir = std::path::Path::new(&home).join(".sheepy").join("images");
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
    let pid_s = pid.to_string();
    let out = hc::sh(machine.as_deref(), STOP, &[&pid_s, kind.program()], 30).await?;
    match out.code {
        0 => {}
        3 => return Err(format!("process {pid} isn't {} any more", kind.program())),
        4 => return Err("it didn't stop: quit it in the terminal, then try again".into()),
        _ => return Err(format!("couldn't stop it: {}", out.stderr.trim())),
    }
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
    let run = tokio::process::Command::new("script")
        .args(["-q", "/dev/null"])
        .arg(&bin)
        .args(["machine", "login", &machine])
        .stdin(std::process::Stdio::null())
        .output();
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

/// A folder on `machine` ("~" and "~/…" meaning that machine's home): "dir",
/// "file" or "missing", and its full path.
async fn folder_state_on(machine: Option<&str>, folder: &str) -> Result<(String, String), String> {
    let script = r#"d=$1
case "$d" in "~") d=$HOME ;; "~/"*) d="$HOME/${d#??}" ;; esac
if [ -d "$d" ]; then s=dir; elif [ -e "$d" ]; then s=file; else s=missing; fi
printf '%s\t%s\n' "$s" "$d""#;
    let out = hc::sh(machine, script, &[folder], 20).await?;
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
    let script = r#"d=$1
case "$d" in "~") d=$HOME ;; "~/"*) d="$HOME/${d#??}" ;; esac
if [ ! -e "$d" ]; then printf 'missing\t%s\n' "$d"; exit 0; fi
if [ ! -d "$d" ]; then printf 'file\t%s\n' "$d"; exit 0; fi
cd -- "$d" 2>/dev/null || { printf 'denied\t%s\n' "$d"; exit 0; }
printf 'dir\t%s\n' "$d"
ls -1Ap 2>/dev/null | sed -n 's#/$##p' | head -n 2000"#;
    let out = hc::sh(machine.as_deref(), script, &[folder], 20).await?;
    parse_dir_list(&out.stdout).ok_or_else(|| {
        let e = out.stderr.trim();
        if e.is_empty() {
            "no answer".to_string()
        } else {
            e.lines().last().unwrap_or(e).to_string()
        }
    })
}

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
            notify::init(app.handle());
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
            notify::notify_native,
            notify::notify_send,
            notify::notify_withdraw,
            notify::notify_status,
            notify::notify_request,
            notify::notify_open_settings,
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

#[cfg(test)]
mod tests {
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
        // A launcher (sh) whose real program (sleep) runs below it.
        let mut child = tokio::process::Command::new("sh")
            .args(["-c", "sleep 30 & echo $! ; wait"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id().unwrap().to_string();
        let mut out = tokio::io::BufReader::new(child.stdout.take().unwrap());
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
        let mut child = tokio::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id().unwrap().to_string();
        let other = hc::sh(None, STOP, &[&pid, "codex"], 20).await.unwrap();
        assert_eq!(other.code, 3, "a sleep isn't codex: left alone");
        let out = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!(out.code, 0, "{}", out.stdout);
        let _ = child.wait().await;
        let gone = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!((gone.code, gone.stdout.trim()), (0, "gone"));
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
        let dir = std::env::temp_dir().join(format!("sheepy-look-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("codex");
        // Not executable yet: it must not be taken for the program.
        std::fs::write(&exe, "").unwrap();
        let run = |path: &str| {
            let out = std::process::Command::new("/bin/sh")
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
        let _ = std::fs::remove_dir_all(&dir);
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
        let base = std::env::temp_dir().join(format!("sheepy-dirs-{}", std::process::id()));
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
        let home = list_dirs(None, "~".into()).await.unwrap();
        assert_eq!(home["path"], std::env::var("HOME").unwrap());
        let _ = std::fs::remove_dir_all(&base);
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
        let home = std::env::var("HOME").unwrap();
        assert_eq!(
            folder_state_on(None, "~").await.unwrap(),
            ("dir".into(), home.clone())
        );
        let missing = format!("/tmp/sheepy-no-such-folder-{}", std::process::id());
        assert_eq!(folder_state_on(None, &missing).await.unwrap().0, "missing");
        let file = format!("/tmp/sheepy-a-file-{}", std::process::id());
        std::fs::write(&file, "x").unwrap();
        assert_eq!(folder_state_on(None, &file).await.unwrap().0, "file");
        let _ = std::fs::remove_file(&file);
        let spaced = format!("~/sheepy no such folder {}", std::process::id());
        let (state, path) = folder_state_on(None, &spaced).await.unwrap();
        assert_eq!(state, "missing");
        assert_eq!(
            path,
            format!("{home}/sheepy no such folder {}", std::process::id())
        );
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
        let dir = std::env::temp_dir().join(format!("sheepy-look-set-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = bin.join("claude");
        std::fs::write(&exe, "#!/bin/sh\n").unwrap();
        let shell = dir.join("resets");
        // A login shell whose startup files run `set --`, and whose PATH has claude.
        std::fs::write(
            &shell,
            format!(
                "#!/bin/sh\ncmd=$2; shift 2\nexec /bin/sh -c \"set --; PATH={}:/usr/bin:/bin; $cmd\" \"$@\"\n",
                bin.display()
            ),
        )
        .unwrap();
        for f in [&exe, &shell] {
            std::fs::set_permissions(f, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
        }
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(PROGRAM_LOOK)
            .arg("sh")
            .arg("claude")
            .env("PATH", "/usr/bin:/bin")
            .env("SHELL", &shell)
            .output()
            .unwrap();
        let found = String::from_utf8_lossy(&out.stdout).into_owned();
        assert_eq!(
            program_path(&found, "claude").as_deref(),
            Some(exe.to_str().unwrap())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_login_shell_without_whence_or_type_p_still_finds_the_program() {
        let dir = std::env::temp_dir().join(format!("sheepy-look-dash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = bin.join("codex");
        std::fs::write(&exe, "#!/bin/sh\n").unwrap();
        let shell = dir.join("dashlike");
        // A login shell like dash: no whence, no type -P; its PATH has codex.
        std::fs::write(
            &shell,
            format!(
                "#!/bin/sh\ncmd=$2; shift 2\nexec /bin/sh -c \"whence() {{ return 127; }}; type() {{ return 2; }}; PATH={}:/usr/bin:/bin; $cmd\" \"$@\"\n",
                bin.display()
            ),
        )
        .unwrap();
        for f in [&exe, &shell] {
            std::fs::set_permissions(f, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
        }
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(PROGRAM_LOOK)
            .arg("sh")
            .arg("codex")
            .env("PATH", "/usr/bin:/bin")
            .env("SHELL", &shell)
            .output()
            .unwrap();
        let found = String::from_utf8_lossy(&out.stdout).into_owned();
        assert_eq!(
            program_path(&found, "codex").as_deref(),
            Some(exe.to_str().unwrap())
        );
        let _ = std::fs::remove_dir_all(&dir);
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
