//! Sheepy: a chat for Claude Code sessions kept alive by herdr-core.

mod agent;
mod agentd;
mod asks;
mod comments;
pub(crate) mod core_update;
mod files;
mod hc;
mod logs;
mod notify;
mod person;
mod pty;
pub mod sessions;
mod settings;
mod setup;
mod stay;
mod store;
/// Bringing sessions into Sheepy, end to end: discover, take over, resume.
#[cfg(test)]
mod tests_bring_in;
/// herdr-core's answers broken at each step of a close, a reopen and a fork.
#[cfg(test)]
mod tests_faults;
mod timing;

use agent::Agent;
use serde_json::Value;
use sessions::act;
use sessions::view::{
    CONVERSATION_LABEL, FORKED_AT_LABEL, FORKED_FROM_LABEL, GROUP_LABEL, OLD_CONVERSATION_LABEL,
    TITLE_LABEL, at_its_shell, is_a_shell,
};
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
    let followed = follow_core(quiet, |v| {
        let _ = app.emit("terminals", keep_if_full(app, &v).unwrap_or(v));
    })
    .await;
    let core = match followed {
        Ok(()) => serde_json::json!({ "state": "disconnected" }),
        Err(e) => serde_json::json!({ "state": "missing", "error": e }),
    };
    let _ = app.emit("core", core);
}

/// One run of `herdr-core events --json`, until it ends or says nothing for
/// `quiet`: each line that's JSON into the sessions' picture
/// (`sessions::watch::seen`), then to `each`; at its end the picture isn't
/// current (`unseen`). Why, when herdr-core can't be run.
async fn follow_core(
    quiet: std::time::Duration,
    mut each: impl FnMut(Value),
) -> Result<(), String> {
    let mut child = hc::core_command()
        .args(["events", "--json"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    while let Ok(Ok(Some(line))) = tokio::time::timeout(quiet, lines.next_line()).await {
        if let Ok(v) = serde_json::from_str::<Value>(&line) {
            sessions::watch::seen(&v);
            each(v);
        }
    }
    sessions::watch::unseen();
    Ok(())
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
    let first = tokio::time::timeout(
        hc::patience(std::time::Duration::from_secs(10)),
        lines.next_line(),
    )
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
    let fresh = fresh_picture().await?;
    sessions::watch::seen_aside(&fresh);
    if let Some(picture) = keep_if_full(&app, &fresh) {
        let _ = app.emit("terminals", picture);
    }
    Ok(())
}

/// herdr-core's picture now (the first line of a fresh `events --json`).
pub(crate) async fn picture_now() -> Result<Value, String> {
    fresh_picture().await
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
///
/// When the reconciler acts (sessions/act.rs), a terminal blocked by a
/// sign-in error (`blocked (auth)`: the agent is at its prompt, showing
/// the error) is sent to anyway, with `--force`: typing is what retries.
/// Never one blocked by a question or a permission dialog.
#[tauri::command]
async fn send(address: String, text: String, force: Option<bool>) -> Result<(), String> {
    send_as(address, text, force, act::acting()).await
}

/// Whether herdr-core refused a send for a sign-in error on the screen
/// (its words: "t73 is blocked (auth)"), not a question or a dialog.
fn blocked_by_auth(error: &hc::CoreError) -> bool {
    error.kind == "blocked" && error.message.trim_end().ends_with("is blocked (auth)")
}

/// `send`; `past_auth`: a send refused for a sign-in error goes again
/// with `--force`.
async fn send_as(
    address: String,
    text: String,
    force: Option<bool>,
    past_auth: bool,
) -> Result<(), String> {
    let mut args = vec!["send", address.as_str(), text.as_str()];
    if force == Some(true) {
        args.push("--force");
    }
    let mut out = hc::run(&args).await?;
    if !out.ok()
        && past_auth
        && force != Some(true)
        && hc::CoreError::parse(&out.stderr).is_some_and(|e| blocked_by_auth(&e))
    {
        log::info!("{address} is blocked by a sign-in error: sending anyway");
        args.push("--force");
        out = hc::run(&args).await?;
    }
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
/// as $1: startup files can reset a shell's arguments (`set --`). Without
/// $SHELL (a Sheepy or herdr-core started by launchd), the shell the account
/// database lists (getent on Linux, dscl on macOS), as the helper reads it,
/// else /bin/sh. Prints the answer after SHEEPY-PATH:, or nothing.
const PROGRAM_LOOK: &str = r#"p=""; IFS=:; for d in $PATH; do if [ -f "$d/$1" ] && [ -x "$d/$1" ]; then p="$d/$1"; break; fi; done; unset IFS; s=${SHELL:-}; [ -n "$s" ] || s=$( { getent passwd "$(id -un)" || dscl . -read "/Users/$(id -un)" UserShell; } 2>/dev/null | sed -n '1s/.*[: ]//p'); [ -x "$s" ] || s=/bin/sh; [ -n "$p" ] || p=$(SHEEPY_PROGRAM="$1" "$s" -lic 'whence -p "$SHEEPY_PROGRAM" 2>/dev/null || type -P "$SHEEPY_PROGRAM" 2>/dev/null || command -v "$SHEEPY_PROGRAM" 2>/dev/null' 2>/dev/null | tail -1); printf 'SHEEPY-PATH:%s\n' "$p""#;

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

/// Where `agent`'s program on `machine` is kept among the programs found.
fn program_key(machine: Option<&str>, agent: Agent) -> String {
    format!("{}\u{0}{}", machine.unwrap_or(""), agent.program())
}

/// Forgets where `agent`'s program on `machine` was found, so it's looked
/// up again: it may have moved since (an update through a version manager).
fn forget_program(machine: Option<&str>, agent: Agent) {
    found_programs(|found| found.remove(&program_key(machine, agent)));
}

/// How to start an agent on `machine`: its path there, found once (a login
/// shell's PATH when herdr-core's own lacks it), and the flags it always gets.
async fn agent_argv(machine: Option<&str>, agent: Agent) -> Vec<String> {
    let program = agent.program();
    let key = program_key(machine, agent);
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
    std::iter::once(path).chain(agent.start_flags()).collect()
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
                hc::patience(std::time::Duration::from_secs(5)),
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
    let command = program.rsplit('/').next().unwrap_or(program);
    let name = Agent::of_program(command).map_or_else(|| command.to_string(), |a| a.name().into());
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
/// Ended for good, then archived as closed, then removed (person.rs): a
/// close left part way is finished by the next one, or the reconciler.
#[tauri::command]
async fn close_session(address: String) -> Result<(), String> {
    person::close_here(&address).await.inspect_err(|e| {
        log::warn!("closing {address} failed: {e}");
    })
}

/// Ends terminal `address` and its program (`remove_terminal`), in words
/// for the person when it can't.
async fn close_terminal(address: String) -> Result<(), String> {
    remove_terminal(&address).await.map_err(|e| {
        log::warn!("closing {address} failed: {e}");
        format!("Couldn't close it: {e}")
    })
}

/// How often, and how far apart, `remove_terminal` looks whether a killed
/// terminal has finished: 6 s in all.
const FINISH_CHECKS: u32 = 30;
const FINISH_CHECK_GAP: std::time::Duration = std::time::Duration::from_millis(200);

/// Ends terminal `address` and removes it, confirmed: what's running there
/// has ended once this is Ok (a terminal that's gone already counts). Else
/// why not, and it may still run.
///
/// As herdr-core does it (crates/herdr-core/src): only a finished terminal
/// can be removed (api.rs terminal_rm); `kill` finishes one for good, kept
/// or not ("exit with a code and explicit kill close it", api.rs:101;
/// terminals.rs `keep_preserves_losses_without_retention_or_rm_but_exit_and_kill_are_final`,
/// since v0.1.15), and answers a finished one's record as it is.
pub(crate) async fn end_and_remove(address: &str) -> Result<(), String> {
    remove_terminal(address).await
}

/// Ends terminal `address` for good, confirmed (as `remove_terminal`,
/// without the remove): finished, or gone. One that couldn't be ended is
/// as it was: nothing but the kill was asked of it.
async fn end_terminal(address: &str) -> Result<(), String> {
    ended(address).await.map(|_| ())
}

/// Ends terminal `address`: how it is once it's not live (finished, or
/// gone), else why not.
async fn ended(address: &str) -> Result<TerminalNow, String> {
    let mut now = terminal_now(&hc::run(&["kill", address]).await?)?;
    // The kill may answer before the terminal has finished.
    for _ in 0..FINISH_CHECKS {
        if now != TerminalNow::Live {
            break;
        }
        tokio::time::sleep(FINISH_CHECK_GAP).await;
        now = terminal_now(&hc::run(&["get", address, "--json"]).await?)?;
    }
    match now {
        TerminalNow::Live => Err("it's still running".into()),
        now => Ok(now),
    }
}

async fn remove_terminal(address: &str) -> Result<(), String> {
    if ended(address).await? == TerminalNow::Gone {
        return Ok(());
    }
    let rm = hc::run(&["rm", address]).await?;
    log::info!("removed {address}: rm {}", rm.code);
    if rm.ok() || is_not_found(&rm) {
        Ok(())
    } else {
        Err(core_error(&rm))
    }
}

/// Terminal `address`'s record as herdr-core has it, checked to be helper
/// `key`'s chat, before anything of it is stopped:
/// the window's address is from its last look, and once that terminal was
/// removed, herdr-core may have given the address to another (decision
/// 10). Else why nothing was done.
async fn helpers_terminal(address: &str, key: &str) -> Result<Value, String> {
    let got = hc::run(&["get", address, "--json"]).await?;
    let gone = || "Its chat isn't there any more, so nothing was done: try again.".to_string();
    if is_not_found(&got) {
        return Err(gone());
    }
    if !got.ok() {
        return Err(format!(
            "Sheepy couldn't check its chat: {}",
            core_error(&got)
        ));
    }
    let t: Value = serde_json::from_str(got.stdout.trim()).map_err(|_| core_error(&got))?;
    if t["labels"][agentd::KEY_LABEL].as_str() != Some(key) || t["state"] != "live" {
        return Err(gone());
    }
    Ok(t)
}

/// Removes terminal `address` (`remove_terminal`) only while it's the one
/// started at `created` (`helpers_terminal`): another there now is left
/// alone, as is one that isn't there.
async fn remove_if_same(address: &str, created: Option<i64>) -> Result<(), String> {
    let got = hc::run(&["get", address, "--json"]).await?;
    if is_not_found(&got) {
        return Ok(());
    }
    let t: Value = serde_json::from_str(got.stdout.trim()).unwrap_or(Value::Null);
    if created.is_some() && t["created_ms"].as_i64() != created {
        log::info!("{address} is another terminal now: left alone");
        return Ok(());
    }
    remove_terminal(address).await
}

/// What herdr-core's answer with a terminal's record says of it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TerminalNow {
    /// Running, or not known to have ended.
    Live,
    Finished,
    /// There's no such terminal.
    Gone,
}

fn terminal_now(out: &hc::Out) -> Result<TerminalNow, String> {
    if is_not_found(out) {
        return Ok(TerminalNow::Gone);
    }
    if !out.ok() {
        return Err(core_error(out));
    }
    let state = serde_json::from_str::<Value>(out.stdout.trim())
        .ok()
        .and_then(|v| v.get("state").and_then(Value::as_str).map(String::from));
    Ok(match state {
        Some(s) if s != "live" => TerminalNow::Finished,
        _ => TerminalNow::Live,
    })
}

/// The kind of herdr-core's error in `out`, if it answered one.
fn error_kind(out: &hc::Out) -> Option<String> {
    hc::CoreError::parse(&out.stderr).map(|e| e.kind)
}

/// Whether herdr-core answered that there's no such terminal.
fn is_not_found(out: &hc::Out) -> bool {
    error_kind(out).as_deref() == Some("not_found")
}

/// Why nothing else was started: the agent in its terminal ended, but the
/// terminal couldn't be closed (`e`).
fn not_closed(e: &str) -> String {
    format!(
        "It ended, but Sheepy couldn't close its terminal ({e}), so nothing else was started: \
         resume it from Archived (⌘⇧F) to go on."
    )
}

/// What the person reads when a conversation that ended where it ran (a
/// session ended there, a chat stopped) couldn't go on (`e`).
fn after_it_ended(e: NotStarted) -> String {
    match e {
        NotStarted::Failed(e) => format!(
            "It ended there, but couldn't start here. {} The conversation is kept: \
             resume it from Archived (⌘⇧F).",
            sentence(&e)
        ),
        NotStarted::Held(e) => format!("It ended there. {e}"),
    }
}

/// `text` as a sentence of its own: a capital first, a full stop last.
fn sentence(text: &str) -> String {
    let text = text.trim();
    let mut chars = text.chars();
    let mut s: String = chars
        .next()
        .map(|c| c.to_uppercase().chain(chars).collect())
        .unwrap_or_default();
    if !s.ends_with(['.', '!', '?']) {
        s.push('.');
    }
    s
}

/// Restarts a session: ends its Claude Code and starts it again on the same
/// conversation (--resume), in the same folder, machine, group and window
/// labels. `log`: the session's log, whose name is its id. The new address.
/// Only an agent that's its terminal's own program is ended (closing the
/// terminal ends all that runs there), and it starts again only if nothing
/// else runs the conversation there.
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
    let machine = hc::machine_of(&address).map(String::from);
    // One move of it at a time: a restart beside "Move to Sheepy's chat"
    // would start it twice.
    let _moving = Moving::start(machine.as_deref(), &session)?;
    // A model or effort to restart with (Codex changes its effort only at start).
    let flags = agent.settings_flags(model.as_deref(), effort.as_deref())?;
    let got = hc::run(&["get", &address, "--json"]).await?;
    let t: Value = serde_json::from_str(got.stdout.trim()).map_err(|_| core_error(&got))?;
    // A session in Sheepy's chat starts again in its chat, through its
    // helper, whoever decides (decision 18; Dec 2026: restarted in a plain
    // terminal, its chat's messages were typed into it).
    if let Some(key) = t
        .pointer(&format!("/labels/{}", agentd::KEY_LABEL))
        .and_then(Value::as_str)
    {
        let doing = person::at(&address, act::MOVE_HELPER).await?;
        let r = restart_in_helper(
            clock,
            &address,
            key,
            agent,
            &session,
            &t,
            (model.as_deref(), effort.as_deref()),
        )
        .await;
        person::ended(doing, &r, ended_there(&r));
        return r;
    }
    // Closing the terminal ends all that runs there: only when that's the
    // agent alone.
    if !runs_as_its_program(&t, agent) {
        return Err(runs_under(&t, agent));
    }
    let folder = t
        .pointer("/foreground/cwd")
        .or(t.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let labels = carried_labels(&t);
    // Before anything ends: a refusal then leaves it running as it was. A
    // Codex started again as it was rejoins the conversation Codex's
    // shared background server runs; with another model or effort it
    // would meet the server's hold on it (pr-79-round10.md, defect 2).
    let served = if flags.is_empty() {
        IfServed::Rejoin
    } else {
        IfServed::Refuse
    };
    nothing_else_runs(
        machine.as_deref(),
        &session,
        &own_processes(&t),
        &LEFT_IN_ITS_TERMINAL,
        served,
    )
    .await?;
    clock.step("look");
    close_terminal(address.clone()).await?;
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
    args.extend(["--label".into(), format!("{CONVERSATION_LABEL}={session}")]);
    args.push("--".into());
    args.extend(agent_argv(machine.as_deref(), agent).await);
    args.extend(agent.resume_args(&session));
    if runs_with_of(&t, agent).trusts_all {
        args.extend(agent.trust_flags());
    }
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

/// Restarts a session in Sheepy's chat (terminal `t`, at `address`, its
/// helper `key`) in a new helper on the same conversation, folder, group
/// and name, with `flags` (a model, an effort; each one not given stays
/// what the helper ran with): its new address. As a move to a new helper
/// does (`agent_restart`); a start that fails once the old one ended says
/// so ("It ended…"), and the reconciler starts it again.
async fn restart_in_helper(
    clock: &mut timing::Clock,
    address: &str,
    key: &str,
    agent: Agent,
    session: &str,
    t: &Value,
    flags: (Option<&str>, Option<&str>),
) -> Result<String, String> {
    let machine = hc::machine_of(address);
    let cwd = t
        .pointer("/foreground/cwd")
        .or(t.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let label = |k: &str| t["labels"][k].as_str();
    let group = label(GROUP_LABEL).map(String::from);
    let title = label(TITLE_LABEL)
        .map(String::from)
        .or_else(|| t["title"].as_str().map(String::from));
    let link = Link::of(t);
    // Nothing else runs the conversation on its machine: checked before
    // anything ends.
    before_ending(machine, session, address).await?;
    let last = agentd::stop(machine, key).await?;
    let ran = settings_after(machine, key, agent, t, last.as_ref()).await;
    let with = RunsWith {
        model: flags.0.map(String::from).or(ran.model),
        effort: flags.1.map(String::from).or(ran.effort),
        ..ran
    };
    remove_terminal(address).await.map_err(|e| not_closed(&e))?;
    clock.step("close");
    let (new, new_key) = start_helper(
        machine,
        &cwd,
        group.as_deref(),
        agent,
        session,
        title.as_deref(),
        Start::Resume,
        link.as_ref(),
        &with,
    )
    .await
    .map_err(|e| after_it_ended(NotStarted::Failed(e)))?;
    clock.step("start");
    if let Err(e) = ready(clock, machine, &new_key, &new).await {
        // Gone, so the reconciler's start again finds nothing running.
        log::warn!("{new}: {e}");
        if let Err(x) = remove_terminal(&new).await {
            log::warn!("{new} may still run: {x}");
        }
        return Err(after_it_ended(NotStarted::Failed(e)));
    }
    log::info!("restarted {address} in a new helper: {new}");
    Ok(new)
}

/// Switches a session in Sheepy's chat (terminal `address`, its helper
/// `key`) to Claude Code's agent `agent_name` (None: none, Claude Code on
/// its own): its new address.
///
/// A switch is a handoff, not a restart. `claude --resume <id> --agent
/// <new>` (and `--fork-session`) keeps the system prompt the conversation
/// began with, the old agent's, while taking the new agent's tools: a
/// session that is neither agent. So the conversation isn't resumed as the
/// new agent. A fresh one starts as it instead, on the same machine and
/// folder, in the same group and by the same name, on the model and effort
/// this one has; its first message is this conversation so far (src/
/// agents.py `handoff`: what was said, in order, each tool call on a line,
/// its newest part when it's long), marked so the chat shows this one's
/// messages above it. Then this one ends, cleanly, and is archived as
/// switched (kept, and resumable later as the agent it ran as).
///
/// Only while it's idle: not while it works, waits on a question, runs
/// something in the background or has messages queued (`switch_refused`).
/// Until the new one has its first message, nothing of this one changes;
/// a new one that can't start is removed.
#[tauri::command]
async fn switch_agent(
    address: String,
    key: String,
    agent_name: Option<String>,
) -> Result<String, String> {
    switch_to(&address, &key, agent_name).await
}

async fn switch_to(address: &str, key: &str, agent_name: Option<String>) -> Result<String, String> {
    let to = agent_name
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());
    if let Some(a) = &to
        && !agentd::valid_agent_name(a)
    {
        return Err(format!(
            "not an agent's name: {}",
            a.chars().take(80).collect::<String>()
        ));
    }
    let machine = hc::machine_of(address);
    let t = helpers_terminal(address, key).await?;
    if t["labels"][agentd::AGENT_LABEL].as_str() != Some(Agent::Claude.id()) {
        return Err("only Claude Code has agents".into());
    }
    let states = agentd::states(machine).await?;
    let h = states
        .iter()
        .find(|s| s["key"].as_str() == Some(key))
        .ok_or("Sheepy couldn't read what its chat is doing, so nothing was changed: try again.")?;
    if let Some(why) = switch_refused(h) {
        return Err(why.into());
    }
    let was = h["agent_name"]
        .as_str()
        .filter(|a| agentd::valid_agent_name(a))
        .map(String::from);
    if was == to {
        return Err(match &to {
            Some(a) => format!("It runs as {a} already."),
            None => "It runs as Claude Code on its own already.".into(),
        });
    }
    let session = h["session"].as_str().filter(|s| valid_session_id(s));
    // Nothing else moves or switches it meanwhile.
    let _moving = match session {
        Some(s) => Some(Moving::start(machine, s)?),
        None => None,
    };
    let text = match (session, h["log"].as_str()) {
        (Some(s), Some(log)) => {
            if !log.ends_with(&format!("/{s}.jsonl")) {
                return Err(
                    "Sheepy couldn't tell where its conversation is, so nothing was changed."
                        .into(),
                );
            }
            let said = logs::handoff(
                machine,
                log,
                s,
                (was.as_deref().unwrap_or(""), to.as_deref().unwrap_or("")),
            )
            .await
            .map_err(|e| {
                format!(
                    "Sheepy couldn't read the conversation to pass on, so nothing was changed: {e}"
                )
            })?;
            (said["messages"].as_u64().unwrap_or(0) > 0)
                .then(|| said["text"].as_str().map(String::from))
                .flatten()
        }
        // Nothing said yet: nothing to pass on.
        _ => None,
    };
    let ran = settings_of(Some(h), Agent::Claude, &[], None);
    // On the model and effort it has, as the agent asked for.
    let with = RunsWith {
        model: ran.model,
        effort: ran.effort,
        agent_name: to.clone(),
        ..RunsWith::default()
    };
    let cwd = t
        .pointer("/foreground/cwd")
        .or(t.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let label = |k: &str| t["labels"][k].as_str();
    let group = label(GROUP_LABEL).map(String::from);
    let title = label(TITLE_LABEL)
        .map(String::from)
        .or_else(|| t["title"].as_str().map(String::from));
    let (new, new_key) = start_helper(
        machine,
        &cwd,
        group.as_deref(),
        Agent::Claude,
        "",
        title.as_deref(),
        Start::Fresh,
        None,
        &with,
    )
    .await?;
    let started = async {
        ready(&mut timing::Clock::new(), machine, &new_key, &new).await?;
        if let Some(text) = &text {
            agentd::command(
                machine,
                &new_key,
                &serde_json::json!({ "c": "send", "text": text }),
            )
            .await
            .map_err(|e| format!("couldn't pass the conversation on: {e}"))?;
        }
        Ok::<(), String>(())
    };
    if let Err(e) = started.await {
        log::warn!("{new}: {e}");
        if let Err(x) = remove_terminal(&new).await {
            log::warn!("{new} may still run: {x}");
        }
        return Err(format!("{e} This session goes on as it was."));
    }
    // This one ends now: its agent first, as it would itself, then its
    // terminal, archived as switched.
    if let Err(e) = agentd::stop(machine, key).await {
        log::info!("{address}: its helper didn't stop ({e}); closing it");
    }
    let why = match &to {
        Some(a) => format!("switched to the {a} agent"),
        None => "switched to Claude Code on its own".into(),
    };
    if let Err(e) = person::close_here_as(address, &why).await {
        log::warn!("{address} switched to {new}, but didn't close: {e}");
    }
    log::info!(
        "switched {address} ({}) to {new} ({})",
        was.as_deref().unwrap_or("no agent"),
        to.as_deref().unwrap_or("no agent")
    );
    Ok(new)
}

/// Why a session can't switch agents now, as its helper's state `h` says:
/// None while it's idle, with nothing asked, queued or running in the
/// background (what it does would be cut off, and isn't in what's passed
/// on).
fn switch_refused(h: &Value) -> Option<&'static str> {
    let any = |field: &str| h[field].as_array().is_some_and(|a| !a.is_empty());
    match h["state"].as_str() {
        Some("working") => Some(SWITCH_WORKING),
        Some("waiting") => Some(SWITCH_WAITING),
        Some("starting") => Some("It's still starting: switch once it's ready."),
        Some("idle") if any("asks") => Some(SWITCH_WAITING),
        Some("idle") if h["queued"].as_u64().unwrap_or(0) > 0 => {
            Some("Messages to it are still waiting: switch once it has answered them.")
        }
        Some("idle") if any("background") => {
            Some("Something it started still runs in the background: switch once that's finished.")
        }
        Some("idle") => None,
        _ => Some("It isn't running, so there's nothing to switch."),
    }
}

const SWITCH_WORKING: &str = "It's working, so it can't switch now: switching passes on what's been said, and what it's doing would be cut off. Switch once it's finished.";
const SWITCH_WAITING: &str =
    "It's waiting on your answer, so it can't switch now. Answer it, then switch.";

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
    if let Some(why) = agent.cant_fork(&session) {
        return Err(why.into());
    }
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
    let group = t["labels"][GROUP_LABEL].as_str();
    let name = session_name(&title);
    let place = machine.as_deref().unwrap_or("this computer");
    clock.step("look");
    let (new, key) = start_helper(
        machine.as_deref(),
        &folder,
        group,
        agent,
        &session,
        name.as_deref(),
        Start::Fork(at.as_deref().unwrap_or("")),
        None,
        &RunsWith::default(),
    )
    .await
    .map_err(|e| {
        if may_have_happened(&e) {
            format!(
                "The fork may still be starting on {place} ({e}): look for it in the sidebar \
                 before forking again."
            )
        } else {
            e
        }
    })?;
    clock.step("start");
    if let Err(e) = ready(clock, machine.as_deref(), &key, &new).await {
        if let Err(x) = remove_terminal(&new).await {
            log::warn!("{new} may still run: {x}");
            return Err(format!(
                "The fork may still be running on {place}, as Sheepy couldn't end it ({x}): \
                 look for it in the sidebar before forking again."
            ));
        }
        return Err(format!("the fork didn't start: {e}"));
    }
    log::info!("forked {address} (session {session}) as {new}");
    Ok(new)
}

/// Codex's options before a subcommand that take the next word as their
/// value (codex-rs at rust-v0.179.0: utils/cli/src/shared_options.rs,
/// config_override.rs and cloud_options.rs; cli/src/main.rs:1008-1030,
/// `--enable`, `--disable`, `--remote` and `--remote-auth-token-env`),
/// between spaces: for `codex_first_word`, and the shell's `app_servers`
/// (`process_tools`).
macro_rules! codex_options_with_value {
    () => {
        "--enable --disable --remote --remote-auth-token-env -c --config -i --image -m --model \
         --local-provider -p --profile -s --sandbox -a --ask-for-approval -C --cd --add-dir --env"
    };
}

/// Options of node and bun that take the next word as their value, so it
/// isn't the entry point (`node --require /x/hook.js /x/claude.js`). From
/// `node --help` (22) and `bun --help` (1.2): bun's `-c` is `--config`,
/// node's (`--check`) takes none and runs nothing either way. Between
/// spaces: for `program_at`, and the shell's `app_servers`
/// (`process_tools`).
macro_rules! runtime_options_with_value {
    () => {
        "-r --require --import --loader --experimental-loader --max-old-space-size --stack-size \
         --title --inspect-port -C --conditions --env-file --env-file-if-exists --input-type \
         --watch-path --disable-warning --redirect-warnings --preload --cwd -c --config -d \
         --define -l"
    };
}

/// Shell functions for scripts that read processes (STOP, RESUMERS).
///
/// `argv <args>`: a macOS command line, as ps joins its words with spaces,
/// split again (\037 between them). Its program comes first; a path to it
/// may hold spaces of its own (an app's folder), so it's the shortest start
/// of the line that is a file, and else its first word.
///
/// `app_servers`: the Codex app-servers among the processes of the `A <pid>
/// <uid> <argv>` lines on stdin (argv split by \037, else at spaces), each
/// once, as `codex_app_server` tells them: `<pid> <uid> shared` for Codex's
/// shared background server, `<pid> <uid> daemon` for one of its helpers,
/// `<pid> <uid> other` for another program's (an editor's, the desktop
/// app's, Sheepy's chats'). That is Codex's own program, or node or bun
/// running it, with `app-server` the first word past Codex's options.
/// With a uid (`$1`), only the pids of that account's.
macro_rules! process_tools {
    () => {
        concat!(
            "codex_takes='",
            codex_options_with_value!(),
            "'\nruntime_takes='",
            runtime_options_with_value!(),
            "'\n",
            r#"argv() {
  prog=${1%% *}
  case $1 in /*)
    part= left=$1
    while [ -n "$left" ]; do
      case $left in
      *' '*) part=$part${left%% *}; left=${left#* } ;;
      *) part=$part$left; left= ;;
      esac
      [ -f "$part" ] && { prog=$part; break; }
      part="$part "
    done ;;
  esac
  printf '%s\037' "$prog"
  printf '%s' "${1#"$prog"}" | tr ' ' '\037'
}
app_servers() {
  awk -v codex_takes="$codex_takes" -v runtime_takes="$runtime_takes" -v only="${1-}" '
  function name(w) { sub(/.*\//, "", w); w = tolower(w); sub(/\.(js|mjs|cjs)$/, "", w); return w }
  BEGIN {
    us = sprintf("%c", 31)
    k = split(codex_takes, t, " "); for (i = 1; i <= k; i++) ctakes[t[i]] = 1
    k = split(runtime_takes, t, " "); for (i = 1; i <= k; i++) rtakes[t[i]] = 1
  }
  /^A / {
    line = substr($0, 3)
    pid = line; sub(/ .*/, "", pid); line = substr(line, length(pid) + 2)
    uid = line; sub(/ .*/, "", uid); line = substr(line, length(uid) + 2)
    k = index(line, us) ? split(line, part, us) : split(line, part)
    n = 0
    for (i = 1; i <= k; i++) if (part[i] != "") w[++n] = part[i]
    if (n == 0) next
    at = 1; rt = name(w[1])
    if (rt == "node" || rt == "nodejs" || rt == "bun") {
      for (at = 2; at <= n; at++) {
        if (w[at] in rtakes) { at++; continue }
        if (w[at] !~ /^-/ && w[at] != "run") break
      }
      if (at > n) next
      if (rt == "bun" && w[at] !~ /\// && w[at] !~ /\.(js|mjs|cjs)$/) next
    }
    p = name(w[at])
    if (p != "codex" && p !~ /^codex-(x86_64|aarch64)-/) next
    for (i = at + 1; i <= n; i++) {
      if (w[i] in ctakes) { i++; continue }
      if (w[i] !~ /^-/) break
    }
    if (i > n || w[i] != "app-server") next
    kind = (i < n && w[i + 1] == "daemon") ? "daemon" : "other"
    for (i = 1; i <= n; i++)
      if (w[i] == "--managed-daemon" || (w[i] == "--listen" && i < n && index(w[i + 1], "unix://") == 1)) kind = "shared"
    if (seen[pid]++) next
    if (only == "") print pid, uid, kind
    else if (uid == only) print pid
  }'
}
"#
        )
    };
}

/// How long STOP waits, by default, for an agent it asked to quit (its $5),
/// in seconds: the first whole second past the longest Claude Code took to
/// end after SIGTERM with everything that holds it up at once (a tool and
/// an MCP server that ignore SIGTERM, a SessionEnd hook that ignores it
/// too, a telemetry collector that never answers): 5.6 to 5.8 s over 5
/// runs (2.1.358, macOS); idle, 0.4 s; Codex 0.180, 0.2 s at most.
macro_rules! quit_secs {
    () => {
        "6"
    };
}

/// How long STOP waits for what an ended agent left once it's sent
/// SIGKILL, in seconds: the first whole second past the 0.05 s at most a
/// process took to be gone after SIGKILL (reaped by its parent, or, its
/// parent gone, by init; 10 runs, macOS). One still there is in a wait
/// SIGKILL can't interrupt (a mount that doesn't answer), and waiting
/// longer wouldn't end it: nothing runs the conversation by then.
macro_rules! left_secs {
    () => {
        "1"
    };
}

/// Where STOP reads a Linux machine's processes (`$proc`): its /proc. In
/// tests, a folder of links made for this run to just the processes the
/// test itself started (the test binary's descendants, as the harness's
/// `ps` tells them), so STOP never reads, or signals, any other process of
/// the computer it runs on, whatever pid a test passes it.
#[cfg(not(test))]
macro_rules! stop_root {
    () => {
        "proc=/proc\n"
    };
}
#[cfg(test)]
macro_rules! stop_root {
    () => {
        r#"proc=$(mktemp -d "$HOME/.tmp/started.XXXXXX") || exit 5
trap 'rm -rf "$proc"' EXIT
ln -s /proc/self "$proc/self"
for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done
"$real" -e -o pid= -o ppid= | awk -v root="$SHEEPY_TEST_PROCESS" '
  { up[$1] = $2; pid[NR] = $1 }
  END {
    for (i = 1; i <= NR; i++) {
      q = up[pid[i]]; n = 0
      while (q != "" && q != root && q + 0 > 1 && n < 1000) { q = up[q]; n++ }
      if (q == root) print pid[i]
    }
  }' | while read -r p; do ln -s "/proc/$p" "$proc/$p"; done
"#
    };
}

/// Ends process $1, if it's still program $2, and everything it started:
/// an agent is often a launcher with the real program (and its MCP servers)
/// below it, and ending only the launcher would leave the program running
/// on its own. SIGTERM to all of them, then each looked at every quarter
/// of a second until all have gone (a zombie, ended but not yet reaped,
/// counts as gone): what it waits on is their state, not a time. A quarter
/// of a second, as an idle agent ends in about that (Claude Code 2.1.358:
/// 0.3 to 0.4 s; Codex 0.180: 0.1 to 0.2 s, measured), so its end is seen
/// within a look of it, and a look (a few reads of /proc or ps) is a small
/// part of it. Linux reads /proc, with no ps (BusyBox's has no `-p`, a slim
/// image has none); elsewhere (macOS) ps, once it's seen to list this
/// script's own process.
/// A process that can't be checked is never "gone": only a /proc folder
/// that isn't there (or a ps that lists nothing for it) is. $3, when given,
/// is the start time (/proc/<pid>/stat field 22) the look for copies saw
/// it with: another start is another process that got the pid since (exit
/// 3). $4, when given, is the same where there's no /proc (macOS): its
/// start as ps tells it (`lstart`, its spaces made single, as the look for
/// copies reads it: RESUMERS' `B` lines).
///
/// Everything below it is listed once, each with its start (Linux: stat
/// field 22; macOS: `lstart`), and each look drops what has ended since:
/// a pid that ends and is given to another process (Codex's restarted
/// shared server, say) is never signalled, as only a process still
/// running with the start it was listed with is (`sure`). One whose start
/// can't be read now is waited for, never signalled.
///
/// Before anything is signalled: an agent that's stopped (state T: Ctrl-Z,
/// a debugger) keeps SIGTERM pending until it's continued, so it's left as
/// it is (exit 9), not continued: it was stopped on purpose, and once
/// continued it would run on in the background if it didn't quit. And an
/// agent that, with its own program, ignores SIGTERM (Linux tells: SigIgn
/// in /proc/<pid>/status, proc(5); ps doesn't) wouldn't end by being
/// asked, so nothing of it is signalled (exit 8): what it started is still
/// all there.
///
/// While it quits, an agent may wait on what it started: a tool or an MCP
/// server that ignores SIGTERM keeps it from ending, and the two would wait
/// on each other. So what it started that's still there `GRACE` after the
/// SIGTERM is ended outright (SIGKILL), unless it's the agent's own program
/// (`selves`: a launcher's real program, the agent still, and quitting;
/// and what a JavaScript runtime runs of its own, a script named in $6,
/// such as Kiro's engine, `Agent::own_scripts`).
/// That's no sooner than the agent ends such a process itself (Claude Code
/// 2.1.358: 2.0 to 2.5 s after SIGTERM, measured). The same `GRACE` is
/// given to what an agent that has ended left (Codex 0.180 doesn't wait on
/// them at all: it ends in 0.15 s and leaves them, each to quit as asked
/// in its own time); nothing would end what's still there after it, so it
/// is then ended outright too, and waited for `LEFT` (`left_secs!()`)
/// more, no longer: one that's still there is in a wait SIGKILL can't
/// interrupt (exit 4). `GRACE`, `LEFT` and $5 are told by the clock, in
/// whole seconds, not by counting looks: a look takes as long as it
/// takes, and a `sleep` that can't sleep a fraction (BusyBox built
/// without it) sleeps a second instead. The agent's own processes are
/// never sent SIGKILL.
///
/// $6, when given: the file names, between spaces, of the scripts a
/// JavaScript runtime runs as the agent's own processes (`selves`).
///
/// $5: how long the agent itself is waited for, in seconds, at most
/// (`quit_secs!()` unless the caller says: a move says as long as its
/// chat holds, `quit_limit`); past it, it's still quitting, perhaps (exit
/// 7), and what of it had ended by then is told (`quitting <count>`): what
/// it started may have been ended outright.
/// Never Codex's shared background server or its helpers (`app_servers`:
/// `shared` and `daemon`), nor anything below one, whichever move ends a
/// process it's under: the server runs other terminals' conversations, its
/// update helper restarts it, and the terminal `codex` that started them is
/// their parent (codex-rs at rust-v0.179.0:
/// app-server-daemon/src/backend/pid_start.rs:130-241, a `setsid` and no
/// second fork; backend/pid.rs:414-418, the helper's `app-server daemon
/// pid-update-loop`; pr-79-round10.md, defect 1; pr-79-round11.md, defect
/// 1).
/// Exit 0: stopped (or already gone); 3: it's something else now; 4: the
/// agent ended, but what it started is still there `LEFT` after it was
/// ended outright (`left <pid>…`: in an uninterruptible wait, as on a
/// mount that doesn't answer); 5: its processes can't be read; 6: it's
/// Codex's shared background server or one of its helpers; 7: the agent
/// itself still runs after $5, told to quit (`quitting <count>`, the count
/// of its processes that have ended); 8: it ignores SIGTERM (`ignores`),
/// and nothing was signalled; 9: it's stopped (`suspended`), and nothing
/// was signalled.
const STOP: &str = concat!(
    stop_root!(),
    process_tools!(),
    r#"pid=$1 want=$2 started=${3-} born=${4-} limit=${5:-"#,
    quit_secs!(),
    r#"}
if [ "$(uname -s)" = Linux ]; then
  [ -r "$proc/self/stat" ] || { echo "/proc can't be read" >&2; exit 5; }
  statline() { s=$(cat "$proc/$1/stat" 2>/dev/null) || return 1; printf '%s' "${s##*) }"; }
  unreadable() { echo "process $1 can't be read" >&2; exit 5; }
  s=$(statline "$pid") || { [ -d "$proc/$pid" ] && unreadable "$pid"; echo gone; exit 0; }
  [ "${s%% *}" = Z ] && { echo gone; exit 0; }
  if [ -n "$started" ]; then
    set -- $s; shift 19
    [ "${1-}" = "$started" ] || { echo "not $want"; exit 3; }
  fi
  a=$(tr '\000' ' ' 2>/dev/null < "$proc/$pid/cmdline") || {
    [ -d "$proc/$pid" ] && unreadable "$pid"; echo gone; exit 0
  }
  # Read by xargs in batches: one argument list of every process may be
  # longer than a command can take.
  command -v xargs > /dev/null || { echo "xargs isn't installed (findutils has it)" >&2; exit 5; }
  tree=$(printf '%s\n' "$proc"/[0-9]*/stat | xargs cat 2>/dev/null)
  [ $? -lt 124 ] || { echo "/proc can't be read" >&2; exit 5; }
  # Each one's pid, parent and start (stat field 22).
  tree=$(printf '%s\n' "$tree" | sed -n 's/^\([0-9]*\) (.*) \(. .*\)$/\1 \2/p' | awk '{ print $1, $3, $21 }')
  found=$(printf '%s\n' "$proc"/[0-9]*/cmdline | xargs grep -lF -- app-server 2>/dev/null)
  [ $? -lt 124 ] || { echo "/proc can't be read" >&2; exit 5; }
  servers=$(printf '%s\n' "$found" | sed -n 's|^.*/\([0-9]*\)/cmdline$|\1|p' | while read -r p; do
    printf 'A %s - %s\n' "$p" "$(tr '\000\n' '\037 ' 2>/dev/null < "$proc/$p/cmdline")"
  done | app_servers)
  # Its start if it runs, `?` if it runs but that can't be read; it
  # fails if it's gone (a zombie is).
  now_of() {
    if s=$(statline "$1"); then
      [ "${s%% *}" != Z ] || return 1
      set -- $s; shift 19; printf '%s' "${1:-?}"
    else
      [ -d "$proc/$1" ] || return 1
      printf '?'
    fi
  }
  # Stopped (Ctrl-Z, a debugger): state T or t.
  stopped() { s=$(statline "$1") && case $s in [Tt]*) true ;; *) false ;; esac; }
  # Whether it ignores SIGTERM (bit 15 of SigIgn), so asking won't end it.
  ignores() {
    m=$(sed -n 's/^SigIgn:[[:space:]]*//p' "$proc/$1/status" 2>/dev/null)
    case $m in ''|*[!0-9a-fA-F]*) return 1 ;; esac
    [ ${#m} -ge 4 ] || return 1
    m=${m#"${m%????}"}
    [ $(( 0x$m & 0x4000 )) -ne 0 ]
  }
  commands() { for p in "$@"; do printf '%s %s\n' "$p" "$(tr '\000' ' ' 2>/dev/null < "$proc/$p/cmdline")"; done; }
else
  ps -o pid= -p $$ > /dev/null 2>&1 || { echo "ps can't list processes" >&2; exit 5; }
  a=$(ps -o args= -p "$pid" 2>/dev/null) || { echo gone; exit 0; }
  if [ -n "$born" ]; then
    [ "$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//')" = "$born" ] || { echo "not $want"; exit 3; }
  fi
  # Each one's pid, parent, start (lstart: five words) and command line.
  listed=$(ps -ww -A -o pid= -o ppid= -o lstart= -o args=) || { echo "ps can't list processes" >&2; exit 5; }
  tree=$(printf '%s\n' "$listed" | awk '{ print $1, $2, $3 "_" $4 "_" $5 "_" $6 "_" $7 }')
  servers=$(printf '%s\n' "$listed" | grep -F -- app-server | while read -r p _ _ _ _ _ _ args; do
    printf 'A %s - %s\n' "$p" "$(argv "$args")"
  done | app_servers)
  now_of() {
    kill -0 "$1" 2>/dev/null || return 1
    o=$(ps -o stat= -o lstart= -p "$1" 2>/dev/null)
    [ -n "$o" ] || { printf '?'; return 0; }
    set -- $o
    case $1 in Z*) return 1 ;; esac
    shift; printf '%s' "$*" | tr ' ' _
  }
  stopped() { case "$(ps -o stat= -p "$1" 2>/dev/null)" in T*) true ;; *) false ;; esac; }
  # ps doesn't tell what a process ignores.
  ignores() { return 1; }
  commands() {
    printf '%s\n' "$listed" | awk -v want=" $* " 'index(want, " " $1 " ") {
      s = $0; sub(/^ *[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ */, "", s); print $1, s }'
  }
fi
case "$a" in *"$want"*) ;; *) echo "not $want"; exit 3 ;; esac
# Codex's shared background servers and their helpers: never signalled,
# nor what's below one.
servers=" $(printf '%s\n' "$servers" | awk '$3 != "other" { printf "%s ", $1 }')"
case $servers in *" $pid "*)
  echo "process $pid is Codex's shared background server or one of its helpers, which serve other conversations too" >&2
  exit 6 ;;
esac
all=$pid; next=$pid
while [ -n "$next" ]; do
  kids=$(printf '%s\n' "$tree" | awk -v want=" $next " -v servers="$servers" 'index(want, " " $2 " ") && !index(servers, " " $1 " ") { print $1 }' | tr '\n' ' ')
  all="$all $kids"; next=$(echo $kids)
done
# Each one's start, as listed: a pid that's another process's by the time
# it would be signalled (one that ended, its pid given to a new one) is
# never signalled, and counts as gone.
born_of=" $(printf '%s\n' "$tree" | awk -v all=" $all " 'index(all, " " $1 " ") { printf "%s=%s ", $1, $3 }') "
case $born_of in *" $pid="*) ;; *) echo "process $pid can't be read" >&2; exit 5 ;; esac
# Of $all, those still running as listed (`sure`), and those too whose
# start can't be read now (`running`: waited for, never signalled); the
# rest have ended, and are dropped.
look() {
  running= sure=
  for p in $all; do
    s=$(now_of "$p") || continue
    case $s in
      '?') running="$running $p" ;;
      *) case $born_of in *" $p=$s "*) running="$running $p"; sure="$sure $p" ;; esac ;;
    esac
  done
  all=$running
}
# The agent, and its own program among what it started (a launcher's
# real one): the first word of its command line, or the script a
# JavaScript runtime runs, named $2 (its release binary's name too:
# codex-<platform>); and a script of its own ($6) that a runtime runs,
# such as Kiro's engine. While one of them runs, the conversation does.
selves=" $pid $(commands $all | awk -v want="$want" -v own=" ${6-} " '
  function base(w) { sub(/.*\//, "", w); return w }
  { w = base($2); rt = (w == "node" || w == "nodejs" || w == "bun"); if (rt) w = base($3)
    its = index(w, want) == 1
    if (rt && own != "  ") for (i = 3; i <= NF; i++) if (index(own, " " base($i) " ")) its = 1
    if (its) printf "%s ", $1 }') "
look
mine=
for p in $sure; do case $selves in *" $p "*) mine="$mine $p" ;; esac; done
case " $running " in *" $pid "*) ;; *) echo gone; exit 0 ;; esac
case " $sure " in *" $pid "*) ;; *) echo "process $pid can't be read" >&2; exit 5 ;; esac
# Before anything is signalled. Stopped (Ctrl-Z), it would only quit once
# continued, which is the person's to do: left as it is (exit 9). If it,
# and its own program, ignore SIGTERM, asking won't end it: left as it is
# (exit 8).
for p in $mine; do stopped "$p" && { echo suspended; exit 9; }; done
every=1
for p in $mine; do ignores "$p" || every=; done
[ -n "$every" ] && { echo ignores; exit 8; }
n=$(echo $all | wc -w)
kill -TERM $sure 2>/dev/null
# GRACE (3 s, the first whole second past the 2.5 s Claude Code took at
# most to end a tool that ignored SIGTERM itself: see the doc above), by
# the clock, whole seconds: past the second it was asked in and 3 more is
# 3 s at least, and less than one more. So is $5. And `LEFT` (1 s) after
# what's left was sent SIGKILL.
asked=$(date +%s)
graced=$((asked + 3)) until=$((asked + limit)) killed=
while :; do
  look
  [ -n "$running" ] || { echo stopped; exit 0; }
  now=$(date +%s)
  on= others=
  for p in $running; do case $selves in *" $p "*) on=1 ;; *) others="$others $p" ;; esac; done
  # What the agent may be waiting on as it quits, or what it left when it
  # ended (it would run on alone): ended outright once GRACE is past.
  if [ -n "$others" ] && [ "$now" -gt "$graced" ]; then
    k=
    for p in $others; do case " $sure " in *" $p "*) k="$k $p" ;; esac; done
    [ -n "$k" ] && { kill -KILL $k 2>/dev/null; killed=${killed:-$now}; }
  fi
  if [ -z "$on" ]; then
    [ "$now" -gt $((${killed:-$graced} + "#,
    left_secs!(),
    r#")) ] && { echo "left$others"; exit 4; }
  elif [ "$now" -gt "$until" ]; then
    echo "quitting $((n - $(echo $running | wc -w)))"; exit 7
  fi
  sleep 0.25 2>/dev/null || sleep 1
done"#
);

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
    if cfg!(debug_assertions) || hc::test_setup() {
        return Ok(serde_json::json!({ "current": current, "latest": null, "newer": false }));
    }
    let (latest, notes) = setup::latest_release().await?;
    let newer = setup::newer(&latest, &current);
    Ok(serde_json::json!({ "current": current, "latest": latest, "newer": newer, "notes": notes }))
}

/// Installs the latest release over this Sheepy, then restarts into it.
#[tauri::command]
async fn update_install(app: AppHandle) -> Result<(), String> {
    if hc::test_setup() {
        return Err("a test setup doesn't update itself".into());
    }
    setup::install_update().await?;
    app.restart();
}

/// Finds the agents' programs on a machine ahead of time, so
/// starting a session there doesn't wait for a login shell. Which were found.
#[tauri::command]
async fn prewarm(machine: Option<String>) -> Vec<String> {
    let mut found = vec![];
    for agent in Agent::ALL {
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
        // A test setup's herdr-core is its own (scripts/sheepy-test.sh);
        // the installer would put one in ~/.local/bin.
        "herdr-core" if hc::test_setup() => {
            Err("a test setup's herdr-core is installed by its setup script".into())
        }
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

/// Claude Code's agents on a machine for a session in `folder` (yours, the
/// folder's, the enabled plugins'), for the new-session palette:
/// { agents: [{ name, description, source, plugin, path }], skipped:
/// [{ path, why }], partial }. Read from their files there (agents.py
/// `claude-agents`), read-only.
#[tauri::command]
async fn claude_agents(machine: Option<String>, folder: String) -> Result<Value, String> {
    if folder.starts_with('-') || folder.chars().any(char::is_control) || folder.len() > 4096 {
        return Err("not a folder".into());
    }
    logs::claude_agents(machine.as_deref(), &folder).await
}

/// The models an agent offers on a machine, for picking one; with `stamp`,
/// the one its list is kept under, only whether its version is still that
/// (logs::agent_models).
#[tauri::command]
async fn agent_models(
    machine: Option<String>,
    agent: String,
    stamp: Option<String>,
) -> Result<Value, String> {
    let agent = Agent::parse(Some(&agent))?;
    let argv = agent_argv(machine.as_deref(), agent).await;
    logs::agent_models(machine.as_deref(), agent, &argv[0], stamp.as_deref()).await
}

/// Ends a session running outside Sheepy (it and everything it started),
/// without resuming it here: for a second copy of conversation `session`
/// Sheepy already has. Only once the look for copies sees `pid` still
/// running it (`still_runs_it`): the window's pid may be another
/// program's by now.
#[tauri::command]
async fn end_outside(
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if pid < 2 {
        return Err("not a process".into());
    }
    if !valid_session_id(&session) {
        return Err("not a session".into());
    }
    let machine = machine.as_deref();
    let place = machine.unwrap_or("this computer");
    let copies = look_for_copies(machine, &session, &[pid])
        .await
        .map_err(|e| {
            let whether = format!("it still runs on {place}");
            cant_tell_whether(machine, &whether, &e, &ENDING_IT)
        })?;
    let held = still_runs_it(machine, &copies, pid, kind, &ENDING_IT)?;
    let quit_it = "quit it where it runs";
    let seen = (held.started.as_deref(), held.born.as_deref());
    stop_agent(machine, pid, kind, seen, quit_it).await?;
    log::info!("ended {} {pid} outside Sheepy", kind.program());
    Ok("ended".into())
}

/// Ends process `pid` on `machine` and everything it started (STOP), if
/// it's still `kind`'s program, started as the look saw it, where it was
/// looked for (`seen`: its start time, its start as ps tells it).
/// `quit_it`: what the person can do when it doesn't stop. It's waited
/// for `quit_secs!()` at most: the longest Claude Code was seen to take.
async fn stop_agent(
    machine: Option<&str>,
    pid: u64,
    kind: Agent,
    seen: (Option<&str>, Option<&str>),
    quit_it: &str,
) -> Result<(), String> {
    let limit: u64 = quit_secs!().parse().unwrap_or(6);
    let args = stop_args(pid, kind, seen, limit);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::sh(machine, STOP, &args, limit + STOP_READ_SECS).await?;
    stop_said(&out, kind, limit).map_err(|e| match e {
        NotStopped::Quitting { secs, ended } => format!(
            "it hasn't quit yet, {secs} s after Sheepy asked it to{}: it may still be quitting; \
             if it still runs in a moment, {quit_it}",
            ended_of_it(ended)
        ),
        NotStopped::Ignores => format!(
            "it ignores Sheepy's request to quit, so nothing of it was signalled: {quit_it}"
        ),
        NotStopped::Suspended => format!(
            "it's suspended where it runs (as by Ctrl-Z), so nothing of it was signalled: \
             continue it there (`fg`), then try again, or {quit_it}"
        ),
        NotStopped::Not(e) => e,
    })
}

/// What a copy still quitting had started that ended meanwhile (`ended`
/// processes: its tools, its MCP servers), as said after "N s after Sheepy
/// asked it to".
fn ended_of_it(ended: u64) -> String {
    match ended {
        0 => String::new(),
        1 => " (one process it had started has ended)".into(),
        n => format!(" ({n} processes it had started have ended)"),
    }
}

/// How long STOP is given besides its wait for the agent to quit: what it
/// reads of the machine's processes before and after, the same as the look
/// for copies reads (`look_once`, RESUMERS, given 20 s).
const STOP_READ_SECS: u64 = 20;

/// STOP's arguments for process `pid` of `kind`, seen (`seen`) started at
/// its start time (empty: not known, as on macOS, or not looked for), and
/// born as ps tells it (RESUMERS' `B`), where it was looked for; waited for
/// `limit` seconds at most; and the scripts of its own a runtime runs, for
/// an agent that has them (`Agent::own_scripts`).
fn stop_args(pid: u64, kind: Agent, seen: (Option<&str>, Option<&str>), limit: u64) -> Vec<String> {
    let mut args = vec![
        pid.to_string(),
        kind.program().to_string(),
        seen.0.unwrap_or("").to_string(),
        seen.1.unwrap_or("").to_string(),
        limit.to_string(),
    ];
    let own = kind.own_scripts();
    if !own.is_empty() {
        args.push(own.join(" "));
    }
    args
}

/// Why STOP didn't end an agent (`stop_said`).
#[derive(Debug, PartialEq)]
enum NotStopped {
    /// Asked to quit, it still ran `secs` seconds after, and `ended` of the
    /// processes it had started have ended meanwhile (exit 7).
    Quitting { secs: u64, ended: u64 },
    /// It, and its own program, ignore SIGTERM: it won't quit when asked,
    /// and nothing was signalled (exit 8).
    Ignores,
    /// It's suspended (stopped, as by Ctrl-Z): nothing was signalled
    /// (exit 9).
    Suspended,
    /// Why not, in words: it's another process now, or its processes
    /// couldn't be read.
    Not(String),
}

/// What STOP's answer `out` says of process `pid`, waited for `limit`
/// seconds: stopped, or why not. The agent ended with something it started
/// still there though ended outright (4) is stopped: nothing runs the
/// conversation, and what's left can't be ended (it's in a wait the
/// system doesn't interrupt).
fn stop_said(out: &hc::Out, kind: Agent, limit: u64) -> Result<(), NotStopped> {
    match out.code {
        0 => Ok(()),
        3 => Err(NotStopped::Not(format!(
            "the process isn't {} any more",
            kind.name()
        ))),
        4 => {
            log::warn!(
                "{} ended; what it started can't be ended: {}",
                kind.program(),
                out.stdout.trim()
            );
            Ok(())
        }
        7 => Err(NotStopped::Quitting {
            secs: limit,
            ended: out
                .stdout
                .trim()
                .strip_prefix("quitting ")
                .and_then(|n| n.parse().ok())
                .unwrap_or(0),
        }),
        8 => Err(NotStopped::Ignores),
        9 => Err(NotStopped::Suspended),
        _ => Err(NotStopped::Not(format!(
            "couldn't stop it: {}",
            out.stderr.trim()
        ))),
    }
}

/// How long a move waits for the copy it moves from to quit (STOP's $5), in
/// seconds: as long as its chat, readied held (`ready_held`, which was
/// `asked` to start at), can still be begun. The helper waits for begin
/// `agentd::hold` from when it says it's held, which is after `asked`; and
/// begin may take `agentd::reach` to get there. For tests, as the test says
/// (`stop_watch`).
fn quit_limit(asked: std::time::Instant) -> u64 {
    #[cfg(test)]
    if let Some(secs) = stop_watch::SECS.with(std::cell::Cell::get) {
        return secs;
    }
    let quit = quit_secs!().parse().unwrap_or(6);
    let hold = agentd::hold().unwrap_or(std::time::Duration::from_secs(quit));
    quit_limit_of(hold, agentd::reach(), asked.elapsed(), quit)
}

/// `quit_limit` of a hold of `hold`, `reach` for begin to get there, and
/// `since` since the chat was asked to start; `quit` when that leaves less.
fn quit_limit_of(
    hold: std::time::Duration,
    reach: std::time::Duration,
    since: std::time::Duration,
    quit: u64,
) -> u64 {
    hold.saturating_sub(reach)
        .saturating_sub(since)
        .as_secs()
        .max(quit)
}

/// For tests, on the test's thread: how long a move waits for the copy it
/// moves from to quit (`quit_limit`); None: as it would.
#[cfg(test)]
mod stop_watch {
    thread_local! {
        pub static SECS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(Some(120)) };
    }
}

/// The sessions running on a machine (Claude Code and Codex), for showing
/// the ones Sheepy didn't start.
#[tauri::command]
async fn discover(machine: Option<String>) -> Result<Value, String> {
    if hc::own_core_only() {
        // The test setup: only its own herdr-core's sessions, which its
        // terminals show; none started elsewhere is offered to take over.
        return Ok(serde_json::json!({ "sessions": [] }));
    }
    logs::discover(machine.as_deref()).await
}

/// The conversations an agent keeps on a machine, named as it names them,
/// for one with a list of its own: the window lists the ones not running
/// with the sessions it can resume.
#[tauri::command]
async fn saved_sessions(machine: Option<String>, agent: String) -> Result<Value, String> {
    logs::saved_sessions(machine.as_deref(), Agent::parse(Some(&agent))?).await
}

/// Moves a session that runs outside Sheepy to Sheepy's chat (decision 7),
/// only when the person asks, and only while its agent is idle. Nothing
/// ends until everything is ready: it checks it can (`can_take_over`), and
/// readies the chat, held, while the copy there runs (its terminal, helper,
/// agent's program and sign-in: `ready_held`); any failure stops there,
/// the copy as it was. Then it ends that copy (a polite SIGTERM, only if
/// it's still that agent: `end_there`) and begins the chat on the same
/// conversation at once (`begin`); if that fails, it starts it again
/// (`chat_else_terminal`), and else says the exact command that goes on
/// with it. The new address.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn take_over<R: Runtime>(
    app: AppHandle<R>,
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    clear: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = machine.clone();
    let r = take_over_noted_through(
        &mut clock,
        machine,
        pid,
        agent,
        session,
        cwd,
        title,
        clear.as_deref(),
    )
    .await;
    timing::timed(&app, "resume", on.as_deref(), &r, &clock);
    r
}

#[cfg(test)]
/// `take_over_timed`, written to the session record's journal while it
/// runs (person.rs): one that ended the copy there and couldn't go on stays
/// in it, for the reconciler to finish.
async fn take_over_noted(
    clock: &mut timing::Clock,
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
) -> Result<String, String> {
    take_over_noted_through(clock, machine, pid, agent, session, cwd, title, None).await
}

/// `take_over_noted`, first ending helper `clear` when it holds the
/// conversation though nothing shows it (`clear_unseen`).
#[allow(clippy::too_many_arguments)]
async fn take_over_noted_through(
    clock: &mut timing::Clock,
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    clear: Option<&str>,
) -> Result<String, String> {
    let doing = person::conversation(
        act::TAKE_OVER,
        &act::Conversation {
            machine: machine.clone().unwrap_or_default(),
            agent: agent.clone(),
            agent_session_id: session.clone(),
            cwd: cwd.clone(),
            title: title.clone(),
            grp: None,
        },
    )?;
    let r = take_over_through(clock, machine, pid, agent, session, cwd, title, clear).await;
    person::ended(doing, &r, ended_there(&r));
    r
}

/// Whether a move that failed (`r`) had ended the copy it moved from, or
/// may have (`after_it_ended`, `not_closed`, `end_there`): the session is
/// then stopped, and the reconciler starts it again once nothing runs it.
/// Not one still quitting there (`end_there`, "It hasn't quit"): the person
/// is told to resume it once it has, and that resume waits for that
/// process itself to be gone (`quitting`); nothing else starts it.
fn ended_there<T>(r: &Result<T, String>) -> bool {
    r.as_ref()
        .err()
        .is_some_and(|e| e.starts_with("It ended") || e.starts_with("It may have ended"))
}

/// Whether herdr-core's error `e` leaves open whether its call happened
/// on the machine all the same: the line dropped during the call
/// (crates/herdr-core/src/remote.rs:143-147, its own `line_lost` at :983),
/// or the machine didn't answer in time (:160-168).
fn may_have_happened(e: &str) -> bool {
    e.starts_with("lost the line") || e.contains(" didn't answer within ")
}

/// Whether a start that failed with `e` may have started its chat all the
/// same, as `chat_else_terminal` says it ("Its chat may still be
/// starting", "… may still be running", "Sheepy can't tell whether its
/// chat started"): the person's action then waits for herdr-core's answer
/// (person.rs `end`, act.rs `UNSURE`).
pub(crate) fn may_have_started(e: &str) -> bool {
    e.contains("Its chat may still be") || e.contains("can't tell whether its chat started")
}

#[cfg(test)]
async fn take_over_timed(
    clock: &mut timing::Clock,
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
) -> Result<String, String> {
    take_over_through(clock, machine, pid, agent, session, cwd, title, None).await
}

/// Ends helper `key` on `machine` when it holds `session` though nothing
/// shows it (`Holder::Unseen`), at the person's word (the way through the
/// refusal `open_already` says); nothing when another holds it, or none.
async fn clear_unseen(
    machine: Option<&str>,
    session: &str,
    key: &str,
    taken_over: &[u64],
    then: &Then,
) -> Result<(), String> {
    let found = open_in(machine, session, taken_over)
        .await
        .map_err(|e| cant_tell(machine, &e, then))?;
    if let Some(Holder::Unseen(c)) = &found.open
        && c.key == key
    {
        agentd::retire(machine, c).await?;
        log::info!("ended helper {key}, which held {session} unseen");
    }
    Ok(())
}

/// `take_over_timed`, first ending helper `clear` when it holds the
/// conversation though nothing shows it (`clear_unseen`).
#[allow(clippy::too_many_arguments)]
async fn take_over_through(
    clock: &mut timing::Clock,
    machine: Option<String>,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    clear: Option<&str>,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if pid < 2 {
        return Err("not a process".into());
    }
    if !valid_session_id(&session) {
        return Err("not a session".into());
    }
    test_build_may_move(option_env!("SHEEPY_TEST_BUILD") == Some("1"), &cwd)?;
    let machine = machine.as_deref();
    let _moving = Moving::start(machine, &session)?;
    if let Some(key) = clear {
        clear_unseen(machine, &session, key, &[pid], &TAKING_OVER).await?;
    }
    let taking = can_take_over(machine, kind, &session, &cwd, pid).await?;
    // It goes ahead: before it ends anything there.
    untie(machine, &session, &taking.leftovers, &TAKING_OVER).await?;
    clock.step("look");
    let with = RunsWith {
        trusts_all: taking.trusts_all,
        ..RunsWith::default()
    };
    let (address, key, asked) = ready_held(clock, machine, &cwd, kind, &session, &with).await?;
    if let Err(e) = still_as_it_was(machine, kind, &session, pid, &taking).await {
        call_off(&address).await;
        return Err(e);
    }
    clock.step("again");
    let limit = quit_limit(asked);
    if let Err(e) = end_there(machine, pid, kind, &session, &cwd, &taking, limit).await {
        call_off(&address).await;
        return Err(e);
    }
    clock.step("stop");
    log::info!("took over {} {pid} ({session})", kind.program());
    let Err(e) = begin(clock, machine, &key, &address, &session).await else {
        return Ok(address);
    };
    // It ended there: it goes on here all the same, started again.
    log::warn!("{address}: {e}; starting it again");
    let place = machine.unwrap_or("this computer");
    let again = match remove_terminal(&address).await {
        Ok(()) => {
            chat_else_terminal(
                clock,
                machine,
                &cwd,
                None,
                kind,
                &session,
                Chat::Unnamed,
                title,
                &taking.left_out,
                &with,
            )
            .await
        }
        // Neither begun nor removed, it holds (it ends on its own): resuming
        // it begins it, once the machine answers (`resume_grouped`), as the
        // reconciler does (act.rs, a take-over left part way).
        Err(r) => {
            log::warn!("{address}, readied for a move, couldn't be removed: {r}");
            Err(NotStarted::Held(format!(
                "Its chat here couldn't begin ({e}). Once {place} answers, resume it from \
                 Archived (⌘⇧F), or run `{}` on {place}.",
                resume_command(&cwd, kind, &session)
            )))
        }
    };
    again.map_err(|e| match e {
        NotStarted::Failed(e) => format!(
            "It ended there, but couldn't start here. {} To go on with it, resume it from \
             Archived (⌘⇧F), or run `{}` on {place}.",
            sentence(&e),
            resume_command(&cwd, kind, &session)
        ),
        held => after_it_ended(held),
    })
}

/// A chat on conversation `session` in `cwd` on `machine`, readied while
/// the copy it moves from still runs: started held (`Start::Held`), and
/// ready to begin (`agentd::wait_held`: its agent's program runs there, and
/// the agent is signed in). Its address and helper's key. Else why not,
/// the copy left as it was, and nothing of the chat running (one that
/// can't be removed ends on its own: nothing comes to begin it). And when
/// it was asked to start: its helper's wait for begin started after.
async fn ready_held(
    clock: &mut timing::Clock,
    machine: Option<&str>,
    cwd: &str,
    agent: Agent,
    session: &str,
    with: &RunsWith,
) -> Result<(String, String, std::time::Instant), String> {
    let place = machine.unwrap_or("this computer");
    let left = |e: &str| {
        format!("Its chat couldn't get ready on {place} ({e}), so it was left running there.")
    };
    let asked = std::time::Instant::now();
    let (address, key) = start_helper(
        machine,
        cwd,
        None,
        agent,
        session,
        None,
        Start::Held,
        None,
        with,
    )
    .await
    .map_err(|e| left(&e))?;
    clock.step("start");
    let r = agentd::wait_held(machine, &key, &address, ready_secs()).await;
    clock.step("held");
    if let Err(e) = r {
        gave_up(&e);
        call_off(&address).await;
        return Err(left(&e));
    }
    Ok((address, key, asked))
}

/// Calls off a chat readied for a move (`ready_held`): removed, else it
/// ends on its own, as nothing comes to begin it; it started nothing of
/// its conversation either way.
async fn call_off(address: &str) {
    if let Err(e) = remove_terminal(address).await {
        log::warn!("{address}, readied for a move, ends on its own: {e}");
    }
}

/// Ends the copy of conversation `session` (in `cwd`) that a move takes
/// over, process `pid` (STOP, only if it's still `agent`, waited for
/// `limit` seconds at most): Ok once it has ended. Else why not: it runs
/// there still, as it was; it was still running at the end of the wait, or
/// still runs once a lost answer is looked at again, maybe quitting yet: an
/// error that begins "It hasn't quit", the copy noted as quitting
/// (`quitting`), so nothing starts the conversation until that process is
/// gone; or, a lost answer that can't be looked at again, an error that
/// begins "It may have ended there". With the command that goes on with
/// it once it has ended.
async fn end_there(
    machine: Option<&str>,
    pid: u64,
    agent: Agent,
    session: &str,
    cwd: &str,
    taking: &TakingOver,
    limit: u64,
) -> Result<(), String> {
    let place = machine.unwrap_or("this computer");
    let seen = (taking.started.as_deref(), taking.born.as_deref());
    let args = stop_args(pid, agent, seen, limit);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let copy = Quitting {
        pid,
        started: taking.started.clone(),
        born: taking.born.clone(),
    };
    let resume = resume_command(cwd, agent, session);
    let then = format!(
        "It may still be quitting: once it has, resume it from Archived (⌘⇧F), or run \
         `{resume}` on {place}; if it doesn't quit, quit it there first."
    );
    let e = match hc::sh(machine, STOP, &args, limit + STOP_READ_SECS).await {
        Ok(out) => {
            return stop_said(&out, agent, limit).map_err(|e| match e {
                NotStopped::Quitting { secs, ended } => {
                    quitting::note(machine, session, copy);
                    format!(
                        "It hasn't quit on {place} yet, {secs} s after Sheepy asked it to{}, so \
                         its chat here was called off. {then}",
                        ended_of_it(ended)
                    )
                }
                NotStopped::Ignores => format!(
                    "It ignores Sheepy's request to quit on {place}, so nothing of it was \
                     signalled and nothing was moved: quit it there, then move it to the chat \
                     again."
                ),
                NotStopped::Suspended => format!(
                    "It's suspended on {place} (as by Ctrl-Z), so nothing of it was signalled \
                     and nothing was moved: continue it there (`fg`), then move it to the chat \
                     again."
                ),
                NotStopped::Not(e) => e,
            });
        }
        Err(e) if !may_have_happened(&e) => {
            return Err(format!(
                "Sheepy couldn't reach {place} to end it ({e}), so it was left running there."
            ));
        }
        Err(e) => e,
    };
    // STOP may have asked it to quit, or ended it: whether that process
    // itself still runs says, then whether anything else does.
    let cant_tell = |why: &str| {
        format!(
            "It may have ended there: Sheepy lost touch with {place} while ending it ({e}), and \
             can't tell ({why}). If it no longer runs there, run `{resume}` on {place} to go on \
             with it."
        )
    };
    match runs_still(machine, &copy).await {
        Ok(true) => {}
        Ok(false) => match look_for_copies(machine, session, &[pid]).await {
            // Seen running it still, by its command line or its record.
            Ok(copies) if copies.held.iter().any(|h| h.pid == pid) => {}
            Ok(copies) => match copies.elsewhere() {
                Some(elsewhere) => {
                    return Err(format!(
                        "It ended there. {}",
                        runs_already(machine, elsewhere, &RESUMING)
                    ));
                }
                None => return Ok(()),
            },
            Err(not_known) => return Err(cant_tell(not_known.why())),
        },
        Err(why) => return Err(cant_tell(&why)),
    }
    quitting::note(machine, session, copy);
    Err(format!(
        "It hasn't quit on {place} yet: Sheepy lost touch with {place} while ending it ({e}), \
         and it still runs there, so its chat here was called off. {then}"
    ))
}

/// Begins held chat `key` in `address` on conversation `session`, the copy
/// it moves from ended: labelled with it first, so it's the conversation's
/// terminal from then on (`sessions::view::unbegun`), then told to resume
/// it, then waited for (`ready`).
async fn begin(
    clock: &mut timing::Clock,
    machine: Option<&str>,
    key: &str,
    address: &str,
    session: &str,
) -> Result<(), String> {
    let pair = format!("{CONVERSATION_LABEL}={session}");
    let out = hc::run(&["label", address, &pair]).await?;
    if !out.ok() {
        return Err(core_error(&out));
    }
    agentd::begin(machine, key).await?;
    ready(clock, machine, key, address).await
}

/// The command that goes on with conversation `session` of `agent` in a
/// terminal in its folder `cwd`: what the person runs when Sheepy couldn't
/// (decision 7).
fn resume_command(cwd: &str, agent: Agent, session: &str) -> String {
    let resume = std::iter::once(agent.program().to_string())
        .chain(agent.resume_args(session))
        .collect::<Vec<_>>()
        .join(" ");
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._-+".contains(c);
    match cwd {
        "" => resume,
        dir if dir.chars().all(plain) => format!("cd {dir} && {resume}"),
        dir => format!("cd {} && {resume}", pty::shell_quote(dir)),
    }
}

/// Whether conversation `session` of `agent`, running outside Sheepy in
/// `cwd` on `machine` as process `pid`, can go on here, checked before it's
/// ended there: it isn't open in Sheepy already, its folder is there (an
/// agent finds a conversation from its folder), and so is its agent's
/// program, looked up again. Sheepy's terminals on it to untie when it goes
/// ahead (`Found::leftovers`); else why not, the session left running.
async fn can_take_over(
    machine: Option<&str>,
    agent: Agent,
    session: &str,
    cwd: &str,
    pid: u64,
) -> Result<TakingOver, String> {
    let place = machine.unwrap_or("this computer");
    forget_program(machine, agent);
    let taken_over = [pid];
    let (found, folder, program, turn) = tokio::join!(
        open_in(machine, session, &taken_over),
        async {
            match cwd {
                "" => None,
                f => Some(folder_state_on(machine, f).await),
            }
        },
        agent_argv(machine, agent),
        doing(machine, agent, session)
    );
    let found = found.map_err(|e| cant_tell(machine, &e, &TAKING_OVER))?;
    if let Some(holder) = &found.open {
        return Err(open_already(
            machine,
            holder,
            Some("so it was left running there"),
            sessions::record::now_ms(),
        ));
    }
    // A chat that holds for it is in the sidebar too (a move before this
    // one that didn't begin).
    if found.held.is_some() {
        return Err("It's open in Sheepy already, so it was left running there.".into());
    }
    if let Some(elsewhere) = found.copies.elsewhere() {
        return Err(runs_already(machine, elsewhere, &TAKING_OVER));
    }
    let held = still_runs_it(machine, &found.copies, pid, agent, &TAKING_OVER)?;
    idle_now(turn, held, place)?;
    if let Some(state) = folder {
        let (state, path) = state.map_err(|e| {
            format!("Sheepy couldn't check {cwd} on {place} ({e}), so it was left running there.")
        })?;
        if state != "dir" {
            return Err(format!(
                "There's no folder {path} on {place}, so it was left running there."
            ));
        }
    }
    if !program[0].contains('/') {
        return Err(format!(
            "{} isn't installed on {place} ({} wasn't found), so it was left running there.",
            agent.name(),
            agent.program()
        ));
    }
    let (started, born) = told_by(held, place)?;
    Ok(TakingOver {
        started,
        born,
        trusts_all: held.trusts_all,
        leftovers: found.leftovers,
        left_out: found.copies.left_out,
    })
}

/// What tells process `held` from another given its pid later, for STOP
/// to end it and no other: its start time where the system tells (Linux),
/// else its start as ps tells it (macOS: `Held::born`). Else why nothing
/// ends, the copy left running: a pid alone may be another program's by
/// the time it's ended.
fn told_by(held: &Held, place: &str) -> Result<(Option<String>, Option<String>), String> {
    match (&held.started, &held.born) {
        (Some(started), _) => Ok((Some(started.clone()), None)),
        (None, Some(born)) => Ok((None, Some(born.clone()))),
        (None, None) => Err(format!(
            "Sheepy can't tell when the copy on {place} started, so it can't make sure it ends \
             that process and no other, and it was left running there."
        )),
    }
}

/// Whether the copy a move ends is idle (decision 7): what it's doing, as
/// its own record says (Claude Code, `held`), or its log's last `turn`
/// (`doing`). Else why it was left running.
fn idle_now(
    turn: Option<Result<Option<String>, String>>,
    held: &Held,
    place: &str,
) -> Result<(), String> {
    let doing = match turn {
        Some(t) => t.map_err(|e| {
            format!(
                "Sheepy can't tell whether it's working on {place} ({e}), so it was left \
                     running there."
            )
        })?,
        None => held.status.clone(),
    };
    match not_idle(doing.as_deref(), place) {
        Some(why) => Err(why),
        None => Ok(()),
    }
}

/// Just before a move ends the copy it takes over (decision 10): it's
/// still process `pid` as `can_take_over` saw it (`taking`: the same
/// start), still on `session`, still idle, and nothing else runs the
/// conversation. Readying the chat took seconds, and the person may have
/// typed there meanwhile, or started it again elsewhere. One look for
/// copies says it all (its start included: RESUMERS' `B`), with Codex's
/// last turn beside it. Else why not, the copy left running.
async fn still_as_it_was(
    machine: Option<&str>,
    agent: Agent,
    session: &str,
    pid: u64,
    taking: &TakingOver,
) -> Result<(), String> {
    let place = machine.unwrap_or("this computer");
    let taken_over = [pid];
    let (copies, turn) = tokio::join!(
        look_for_copies(machine, session, &taken_over),
        doing(machine, agent, session)
    );
    let copies = copies.map_err(|e| cant_tell(machine, &e, &TAKING_OVER))?;
    if let Some(elsewhere) = copies.elsewhere() {
        return Err(runs_already(machine, elsewhere, &TAKING_OVER));
    }
    let held = still_runs_it(machine, &copies, pid, agent, &TAKING_OVER)?;
    if told_by(held, place)? != (taking.started.clone(), taking.born.clone()) {
        return Err(format!(
            "It isn't the same process on {place} any more, so nothing was ended there: \
             try again."
        ));
    }
    idle_now(turn, held, place)
}

/// Why a session can't be moved to the chat now, by what it's doing
/// (`Held::status`, `doing`): it's working, or waiting for the person
/// to answer it there (decision 7: only while it's idle), or it says what
/// Sheepy can't tell (can't tell is not idle). None: it's idle, or nothing
/// says.
fn not_idle(doing: Option<&str>, place: &str) -> Option<String> {
    match doing? {
        "idle" => None,
        "busy" => Some(format!(
            "It's working on {place} now, so it was left running there: move it to the chat \
             once it's idle."
        )),
        "waiting" => Some(format!(
            "It's waiting for an answer on {place}, so it was left running there: answer it \
             there, then move it to the chat."
        )),
        other => Some(format!(
            "Sheepy can't tell whether it's working on {place} (it says \"{other}\"), so it \
             was left running there."
        )),
    }
}

/// What conversation `session` of `agent` is doing on `machine`, as its
/// log's end says (`Agent::doing`): "busy", "waiting", or None for idle.
/// None at all for an agent whose own record says (`Held::status`).
async fn doing(
    machine: Option<&str>,
    agent: Agent,
    session: &str,
) -> Option<Result<Option<String>, String>> {
    let script = agent.doing()?;
    let said = match hc::sh(machine, script, &[session], 20).await {
        Ok(out) if out.ok() => Ok(out.stdout.trim().to_string()),
        Ok(out) => Err(format!(
            "its log couldn't be read: {}",
            out.stderr.trim().lines().last().unwrap_or("it failed")
        )),
        Err(e) => Err(e),
    };
    Some(said.map(|doing| (!doing.is_empty()).then_some(doing)))
}

/// What a take-over that can go ahead (`can_take_over`) knows.
struct TakingOver {
    /// Sheepy's terminals on it to untie (`Found::leftovers`).
    leftovers: Vec<String>,
    /// The processes the look left out, for the look after it ended.
    left_out: Vec<u64>,
    /// Its start time, for STOP to check it's still that process.
    started: Option<String>,
    /// Its start as ps tells it (RESUMERS' `B`), where `started` isn't known
    /// (macOS): for the same.
    born: Option<String>,
    /// Whether it runs any tool without asking: its chat does too.
    trusts_all: bool,
}

/// The look's sighting of `pid` running the conversation as `agent`
/// (`Copies::held`), before a move ends it; else nothing ends, and the
/// person reads why: a Codex that runs other conversations too
/// (`Copies::busy`), one not written to yet (`Copies::unsent`), or work it
/// can't tie to one (`Copies::untied`), or
/// one whose conversation Codex's shared background server runs
/// (`Copies::served`); else that Sheepy can't confirm it (the
/// pid may have been given to another program since the window saw it, or
/// the agent gone on with another conversation). With what `then` left,
/// and the way on, which looking again isn't.
fn still_runs_it<'a>(
    machine: Option<&str>,
    copies: &'a Copies,
    pid: u64,
    agent: Agent,
    then: &Then,
) -> Result<&'a Held, String> {
    let place = machine.unwrap_or("this computer");
    let way = match then.after_quit {
        Some(next) => format!("quit it where it runs, then {next}"),
        None => "quit it where it runs".into(),
    };
    let codex = agent == Agent::Codex;
    copies
        .held
        .iter()
        .find(|h| h.pid == pid && h.agent == agent)
        .ok_or_else(|| {
            if codex && copies.busy.contains(&pid) {
                format!(
                    "The copy on {place} runs other Codex conversations besides this one \
                     (after /new or /resume in it), so Sheepy can't end just this one, and {}: \
                     {way}.",
                    then.left
                )
            } else if codex && copies.unsent.contains(&pid) {
                format!(
                    "The copy on {place} has a conversation besides this one that hasn't \
                     had a message yet (one /new started there), so Sheepy can't end just this \
                     one, and {}: {way}.",
                    then.left
                )
            } else if codex && copies.untied.contains(&pid) {
                format!(
                    "The copy on {place} has Codex work besides this conversation that \
                     Sheepy can't tie to it (a sub-agent of a conversation it hasn't loaded), \
                     so Sheepy can't end just this one, and {}: {way}.",
                    then.left
                )
            } else if codex && copies.served {
                in_codex_server(machine, then)
            } else {
                format!(
                    "Sheepy can't confirm that the copy on {place} still runs it, so {}: \
                     {way}.",
                    then.left
                )
            }
        })
}

/// How long to wait once a conversation was `left` ("quit") in what shows
/// it, before its Codex app-server lets go of it: a minute after its last
/// screen left it,
/// or after the turn it runs ends, whichever is later (codex-rs at
/// rust-v0.179.0: thread_unload_delay, 60 s by default,
/// core/src/config/mod.rs:4487-4488; the timer,
/// app-server/src/request_processors/thread_lifecycle.rs:75-91;
/// pr-79-round11.md, defect 4).
fn until_codex_lets_go(left: &str) -> String {
    format!(
        "wait until about a minute after its answer finishes, and a minute at least after it's {left}"
    )
}

/// Why a move stopped short of a conversation that Codex's shared
/// background server runs (`Elsewhere::CodexServer`), and the way on:
/// quit it in its terminal, wait, then what `then` says; the server lets go
/// of it a minute after its last terminal left it, or after the turn it
/// runs ends, whichever is later (codex-rs at rust-v0.179.0:
/// thread_unload_delay, 60 s by default, core/src/config/mod.rs:4487-4488;
/// the timer, app-server/src/request_processors/thread_lifecycle.rs:75-91).
fn in_codex_server(machine: Option<&str>, then: &Then) -> String {
    let quit = match then.after_quit {
        Some(next) => format!(
            "quit it in its terminal (/quit), {}, then {next}",
            until_codex_lets_go("quit")
        ),
        None => "quit it in its terminal (/quit)".into(),
    };
    format!(
        "It runs in Codex's shared background server on {}, which runs all of Codex's \
         conversations there, so Sheepy can't end just this one, and {}: {quit}.",
        machine.unwrap_or("this computer"),
        then.left
    )
}

// Sheepy labels every terminal it starts on a conversation (a chat's
// helper, or the agent's own screen) with the conversation's id
// (`CONVERSATION_LABEL`; before, `OLD_CONVERSATION_LABEL`, still read).
// herdr-core keeps labels for a terminal's life, also once a shell took
// its program's place, which changes its argv (kept.rs:116-123).

/// Why `open_in` couldn't say whether a conversation is open.
enum NotKnown {
    /// The machine's list, or a terminal's record, didn't come: herdr-core,
    /// or the machine, didn't answer.
    Unanswered(String),
    /// It came, but made no sense to Sheepy.
    Unreadable(String),
    /// The machine answered, but this account can't read its processes
    /// there (/proc, or ps on macOS): waiting won't help.
    Unlisted(String),
    /// The machine answered, but has no xargs, which the look reads its
    /// processes with on Linux.
    NoXargs(String),
    /// The machine answered, but the files its processes have open
    /// couldn't be read: lsof failed or didn't answer in time (macOS;
    /// pr-79-round11.md, defect 6).
    FilesUnread(String),
}

impl NotKnown {
    /// Why it can't be told, as said.
    fn why(&self) -> &str {
        match self {
            NotKnown::Unanswered(e)
            | NotKnown::Unreadable(e)
            | NotKnown::Unlisted(e)
            | NotKnown::NoXargs(e)
            | NotKnown::FilesUnread(e) => e,
        }
    }
}

/// How a move that stopped short says what it left, and how to go on.
struct Then {
    /// What it didn't do ("nothing was started").
    left: &'static str,
    /// What the person does once the way is clear ("resume it again").
    again: &'static str,
    /// What the person does once they quit what runs it where it runs
    /// ("resume it again"), if anything: ending it, that's all.
    after_quit: Option<&'static str>,
}

const RESUMING: Then = Then {
    left: "nothing was started",
    again: "resume it again",
    after_quit: Some("resume it again"),
};

const TAKING_OVER: Then = Then {
    left: "it was left running there",
    again: "take it over again",
    after_quit: Some("resume it from Archived (⌘⇧F)"),
};

/// A chat's move that would end it to start it again (Open in terminal, a
/// helper's restart), before it ends anything.
const LEFT_AS_IT_WAS: Then = Then {
    left: "it was left running as it was",
    again: "try again",
    after_quit: Some("try again"),
};

/// A move of a terminal's agent that would end it to start it again
/// (Restart, Back to Sheepy's chat), before it ends anything. Once it's
/// quit in that terminal the move can't be tried again, but the
/// conversation can be resumed (pr-79-round10.md, defect 2).
const LEFT_IN_ITS_TERMINAL: Then = Then {
    left: "it was left running as it was",
    again: "try again",
    after_quit: Some("resume it from Archived (⌘⇧F)"),
};

/// Ending a second copy outside Sheepy (`end_outside`), before it ends it.
const ENDING_IT: Then = Then {
    left: "it was left running",
    again: "end it again",
    after_quit: None,
};

/// A chat that couldn't start, about to go on in a terminal instead.
const FALLING_BACK: Then = Then {
    left: "nothing else was started",
    again: "resume it from Archived (⌘⇧F)",
    after_quit: Some("resume it from Archived (⌘⇧F)"),
};

/// Why it can't be told whether a conversation is open on `machine` (`e`),
/// what that left (`then`), and how the person goes on.
fn cant_tell(machine: Option<&str>, e: &NotKnown, then: &Then) -> String {
    let place = machine.unwrap_or("this computer");
    cant_tell_whether(machine, &format!("it's open on {place} already"), e, then)
}

/// Why Sheepy can't tell `whether` ("it's open on X already") on `machine`
/// (`e`), what that left (`then`), and how the person goes on.
fn cant_tell_whether(machine: Option<&str>, whether: &str, e: &NotKnown, then: &Then) -> String {
    let place = machine.unwrap_or("this computer");
    let (why, way) = match e {
        NotKnown::Unanswered(why) => (
            why,
            format!(
                "{} once {} answers",
                then.again,
                machine.unwrap_or("herdr-core")
            ),
        ),
        NotKnown::Unreadable(why) => (
            why,
            format!(
                "check that herdr-core on {place} is up to date for this Sheepy, then {}",
                then.again
            ),
        ),
        NotKnown::Unlisted(why) => (
            why,
            format!(
                "let this account read the processes on {place} (/proc on Linux, ps on a Mac), \
                 then {}",
                then.again
            ),
        ),
        NotKnown::NoXargs(why) => (
            why,
            format!("install findutils on {place}, then {}", then.again),
        ),
        NotKnown::FilesUnread(why) => (
            why,
            format!(
                "{} in a moment; if it says so again, a drive on {place} that doesn't answer \
                 may be holding lsof up: eject it, then {}",
                then.again, then.again
            ),
        ),
    };
    format!(
        "Sheepy can't tell whether {whether} ({why}), so {}: {way}.",
        then.left
    )
}

/// What a live terminal's record says of conversation `session`.
#[derive(PartialEq, Eq)]
enum Holds {
    /// What runs there goes on with it (or, in a terminal of Sheepy's on
    /// it, is an agent the person started again there).
    Open,
    /// A terminal of Sheepy's on it with its shell at its prompt in front:
    /// the agent was lost, and herdr-core kept the terminal with a shell in
    /// its place (terminals.rs:349-377, kept.rs:116-123). Nothing runs the
    /// conversation there, but the shell may run anything else (jobs in
    /// the background or stopped): it's only untied (`untie`).
    Leftover,
    Nothing,
}

/// What terminal record `t` (herdr-core's `get`, live) says of `session`.
/// What herdr-core started there (`argv`) runs there till it ends: a kept
/// terminal's program lost gives way to a shell, whose argv takes its place
/// (kept.rs:116-123). What's in front is the foreground process group's
/// leader, read about twice a second (foreground.rs:1-20, 225-231), so
/// there's none in a terminal's first moments (terminals.rs:321) or just
/// after a loss (terminals.rs:375): then only `argv` says. A chat readied
/// for a move, not begun, holds nothing (`sessions::view::unbegun`).
fn holds(t: &Value, session: &str) -> Holds {
    let front = &t["foreground"];
    let resumes_it = |argv: &Value| {
        argv.as_array().is_some_and(|a| {
            let words: Vec<&str> = a.iter().filter_map(Value::as_str).collect();
            resumes(&words, session)
        })
    };
    if sessions::view::unbegun(t) {
        return Holds::Nothing;
    }
    let sheepys = sessions::view::labelled_conversation(t) == Some(session);
    if resumes_it(&t["argv"]) || resumes_it(&front["argv"]) || (sheepys && agent_in_front(front)) {
        return Holds::Open;
    }
    if sheepys && at_its_shell(t) {
        return Holds::Leftover;
    }
    Holds::Nothing
}

/// Whether the program in front of a terminal (its record's `foreground`)
/// is one of the agents, by its name or its program's, as the window tells
/// them (src/lib/sessions.js `agentOf`).
fn agent_in_front(front: &Value) -> bool {
    let program = front["argv"][0].as_str().unwrap_or("");
    let names = [
        front["name"].as_str().unwrap_or(""),
        program.rsplit('/').next().unwrap_or(""),
    ];
    names.iter().any(|n| {
        let n = n.to_ascii_lowercase();
        Agent::ALL.iter().any(|a| a.is_program(&n))
    })
}

/// Whether `agent` is terminal record `t`'s own program: what herdr-core
/// started there (its argv), so ending the terminal ends that agent and
/// nothing else. A kept terminal whose program was lost has its shell's
/// argv in its place (kept.rs:116-123): an agent the person started in that
/// shell is one of its jobs.
fn runs_as_its_program(t: &Value, agent: Agent) -> bool {
    agent.is_program(&program_name(t).to_ascii_lowercase())
}

/// The processes of terminal record `t`: its own program's and the one in
/// front, which a move that ends it leaves out of its look for other
/// copies, with all under them.
fn own_processes(t: &Value) -> Vec<u64> {
    let mut pids: Vec<u64> = [&t["pid"], &t["foreground"]["pid"]]
        .iter()
        .filter_map(|p| p.as_u64())
        .collect();
    pids.dedup();
    pids
}

/// The processes of terminal `address` (`own_processes`), read before a
/// move ends it: none once it's gone.
async fn processes_of(address: &str) -> Result<Vec<u64>, String> {
    let got = hc::run(&["get", address, "--json"]).await?;
    if is_not_found(&got) {
        return Ok(vec![]);
    }
    if !got.ok() {
        return Err(format!("couldn't check its terminal: {}", core_error(&got)));
    }
    let t = serde_json::from_str::<Value>(got.stdout.trim()).map_err(|_| core_error(&got))?;
    Ok(own_processes(&t))
}

/// The name of the program herdr-core started in terminal record `t`.
fn program_name(t: &Value) -> &str {
    let program = t["argv"][0].as_str().unwrap_or("");
    program.rsplit(['/', '\\']).next().unwrap_or(program)
}

/// Why a move leaves terminal `address` (record `t`) as it is: `agent` runs
/// under another program there (a shell, with whatever else it runs), which
/// ending the terminal would end too. What the person does instead: once
/// they quit it, its shell is at its prompt, and a resume unties it
/// (`untie`) and goes on.
fn runs_under(t: &Value, agent: Agent) -> String {
    let name = program_name(t);
    // The terminal's own program is an agent too, but not this one.
    if let Some(outer) = Agent::ALL.into_iter().find(|&a| runs_as_its_program(t, a)) {
        if t["pid"].is_null() {
            return "Its terminal is still starting: try again in a moment.".into();
        }
        let quit = if outer == agent {
            agent.quit().to_string()
        } else {
            format!("{}, then {}", agent.quit(), outer.quit())
        };
        return format!(
            "{} runs inside another {} in its terminal: quit both there ({quit}), then resume \
             it from Archived (⌘⇧F).",
            agent.name(),
            outer.name()
        );
    }
    let under = if is_a_shell(name) {
        "in a shell".to_string()
    } else if name.is_empty() {
        "under another program".to_string()
    } else {
        format!("under {name}")
    };
    format!(
        "{} runs {under} in its terminal: quit it there ({}), then resume it from Archived \
         (⌘⇧F).",
        agent.name(),
        agent.quit()
    )
}

/// What holds a conversation open in Sheepy on a machine (`Found::open`).
#[derive(Debug, Clone, PartialEq, Eq)]
enum Holder {
    /// A live terminal there: Sheepy's sidebar shows it, by `name`.
    Shown { address: String, name: String },
    /// A chat's helper whose state says it runs the conversation, its
    /// process there and its own (`agentd::running_with`), with no live
    /// terminal there that carries its key: nothing Sheepy shows holds it.
    Unseen(agentd::Claim),
}

#[cfg(test)]
impl Holder {
    /// The terminal that holds it, when one does.
    fn address(&self) -> Option<&str> {
        match self {
            Holder::Shown { address, .. } => Some(address),
            Holder::Unseen(_) => None,
        }
    }
}

/// The name a terminal record `t` is shown by in the sidebar: its title,
/// else its folder's name (`sessions::view::name_of`), else "a session".
fn shown_name(t: &Value) -> String {
    let title = t["labels"][TITLE_LABEL]
        .as_str()
        .or_else(|| t["title"].as_str());
    let cwd = t["foreground"]["cwd"]
        .as_str()
        .or_else(|| t["cwd"].as_str())
        .unwrap_or("");
    sessions::view::name_of(title, cwd).unwrap_or_else(|| "a session".into())
}

/// What runs conversation `session` on a machine, as `open_in` found it.
struct Found {
    /// What holds it open in Sheepy, if anything does.
    open: Option<Holder>,
    /// A chat readied for a move of it and labelled with it, whose helper
    /// holds yet (the move's begin didn't come): its address and helper's
    /// key. It runs nothing of it, and isn't `open`: what goes on with it
    /// begins this one (`begin`), not another.
    held: Option<(String, String)>,
    /// Sheepy's terminals on it that only a shell runs now
    /// (`Holds::Leftover`), in the list's order: to untie (`untie`) once a
    /// move of it goes ahead, and not before.
    leftovers: Vec<String>,
    /// What the look for what runs it though nothing of Sheepy's shows it
    /// found (`look_for_copies`).
    copies: Copies,
}

/// Why a start of a conversation stops: `holder` holds it open in Sheepy on
/// `machine` already (`so`: what that left as it was). One the sidebar
/// shows, by its name there. One nothing shows (`Holder::Unseen`): which
/// helper on which machine, and since when, with the way through (end that
/// helper, then go on: `resume_through`), as an error the window reads
/// (`unseen_error`).
fn open_already(machine: Option<&str>, holder: &Holder, so: Option<&str>, now: i64) -> String {
    let place = machine.unwrap_or("this computer");
    let so = so.map(|s| format!(", {s}")).unwrap_or_default();
    match holder {
        Holder::Shown { name, .. } => {
            format!("It's open in Sheepy already: “{name}” on {place}, in the sidebar{so}.")
        }
        Holder::Unseen(c) => unseen_error(machine, c, &so, now),
    }
}

/// How the refusal of a session a hidden helper holds begins: the
/// reconciler waits on it (`act::held_unseen`) rather than count the
/// session open, as nothing shows it.
pub(crate) const HELD_UNSEEN: &str = "It's open in Sheepy already, but in nothing Sheepy shows";

/// The error for a conversation held by helper `c` on `machine`, which no
/// terminal there carries: in words (which helper, where, for how long),
/// and as JSON for the window (`{"error": {"message", "holder"}}`, as
/// herdr-core's own errors are: src/lib/errors.js `plainError`, `holderOf`),
/// so it can offer to end that helper and go on.
fn unseen_error(machine: Option<&str>, c: &agentd::Claim, so: &str, now: i64) -> String {
    let place = machine.unwrap_or("this computer");
    // From its start; else (a helper older than `started`) its state's last
    // change, said as that.
    let since = match (c.since, c.started) {
        (Some(at), true) => format!(", running for {}", for_how_long(now - at)),
        (Some(at), false) => format!(", its state last changed {} ago", for_how_long(now - at)),
        (None, _) => String::new(),
    };
    // Busy: ending it ends what it's doing, which the window asks about
    // first (`busy` in the JSON).
    let busy = match c.busy.as_deref() {
        Some("working") => " It's working on a turn now: ending it ends that turn.",
        Some("waiting") => " It's waiting on a question to you now: ending it drops that question.",
        _ => "",
    };
    let unsure = if c.sure {
        ""
    } else {
        " (ps can't be asked there, so Sheepy can't check that its process is that helper)"
    };
    let message = format!(
        "{HELD_UNSEEN}: chat helper {} on {place} has it{since}, with no terminal of its \
         own{unsure}{so}.{busy} End that helper to go on with it here",
        c.key
    );
    serde_json::json!({
        "error": {
            "message": message,
            "holder": {
                "machine": machine,
                "key": c.key,
                "since": c.since,
                "sure": c.sure,
                "busy": c.busy,
            },
        }
    })
    .to_string()
}

/// `ms` in words, to the unit people say it in: "a moment", "5 minutes",
/// "3 hours", "2 days".
fn for_how_long(ms: i64) -> String {
    let (n, unit) = match ms.max(0) / 60_000 {
        0 => return "a moment".into(),
        m if m < 60 => (m, "minute"),
        m if m < 48 * 60 => (m / 60, "hour"),
        m => (m / (24 * 60), "day"),
    };
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}

/// An error's words, when it's an error the window reads as JSON
/// (`unseen_error`); else the error as it is.
pub(crate) fn words_of(e: &str) -> String {
    serde_json::from_str::<Value>(e)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(|m| format!("{m}.")))
        .unwrap_or_else(|| e.to_string())
}

/// Where conversation `session` is open on `machine`, if it is: a live
/// terminal there whose program goes on with it (`holds`), or else a chat
/// whose helper's state says it runs it. `except`: processes being taken
/// over or that just ended, whose own terminals (and own processes) don't
/// count. With a process there that runs it though nothing of Sheepy's
/// shows it (`look_for_copies`), and the terminals Sheepy left on it that only a
/// shell runs now. Nothing is changed. An error when it can't be told: the
/// machine's list, a terminal's record, its helpers' states or its
/// processes didn't come or can't be read.
///
/// A machine is asked alone (`list_alone`), which answers its own list or
/// an error; the list of every machine leaves out one that's slow to answer
/// (api.rs terminal_list: 3 s each). `ls` sums each terminal up without its
/// labels or argv (cli/output.rs:147-160), so each live one's record is
/// read (`get`).
async fn open_in(machine: Option<&str>, session: &str, except: &[u64]) -> Result<Found, NotKnown> {
    let (helper, list, elsewhere) = tokio::join!(
        agentd::running_with(machine, session),
        list_alone(machine),
        look_for_copies(machine, session, except)
    );
    // herdr-core's own answers first: a machine whose herdr-core needs an
    // update fails every call there, and says so only to these.
    let list = list?;
    let unreadable =
        || NotKnown::Unreadable("herdr-core's list of terminals couldn't be read".into());
    let list: Value = serde_json::from_str(list.stdout.trim()).map_err(|_| unreadable())?;
    let live: Vec<String> = list["terminals"]
        .as_array()
        .ok_or_else(unreadable)?
        .iter()
        .filter(|t| t["state"] == "live")
        .filter_map(|t| t["address"].as_str())
        .filter(|a| hc::machine_of(a) == machine)
        .map(String::from)
        .collect();
    let mut records = tokio::task::JoinSet::new();
    for (i, address) in live.iter().cloned().enumerate() {
        records.spawn(async move { (i, hc::run(&["get", &address, "--json"]).await) });
    }
    let (mut opens, mut leftovers) = (vec![], vec![]);
    // Each live terminal's helper key, with its name: a helper there is one
    // the sidebar shows.
    let mut keyed: Vec<(usize, String, String)> = vec![];
    while let Some(got) = records.join_next().await {
        let (i, got) = got.map_err(|e| NotKnown::Unanswered(e.to_string()))?;
        let got = got.map_err(NotKnown::Unanswered)?;
        match terminal_now(&got).map_err(|_| not_known(&got))? {
            TerminalNow::Live => {}
            // It ended since the list.
            TerminalNow::Finished | TerminalNow::Gone => continue,
        }
        let t: Value = serde_json::from_str(got.stdout.trim())
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| {
                NotKnown::Unreadable(
                    "herdr-core's record of a terminal there couldn't be read".into(),
                )
            })?;
        if let Some(key) = t["labels"][agentd::KEY_LABEL].as_str() {
            keyed.push((i, key.to_string(), shown_name(&t)));
        }
        let theirs = [&t["pid"], &t["foreground"]["pid"]]
            .iter()
            .any(|p| p.as_u64().is_some_and(|p| except.contains(&p)));
        match holds(&t, session) {
            Holds::Open if !theirs => {
                let key = t["labels"][agentd::KEY_LABEL].as_str().map(String::from);
                opens.push((i, sessions::view::started_held(&t), key, shown_name(&t)));
            }
            Holds::Leftover => leftovers.push(i),
            Holds::Open | Holds::Nothing => {}
        }
    }
    let claims = helper.map_err(NotKnown::Unanswered)?;
    let copies = elsewhere?;
    leftovers.sort_unstable();
    keyed.sort_unstable();
    // The first listed, whichever answered first. A chat started held runs
    // it once it has begun: its helper's state has the conversation then
    // (`agentd::running_with`).
    opens.sort_unstable();
    let claimed = |key: &Option<String>| claims.iter().any(|c| Some(&c.key) == key.as_ref());
    let begun = |(_, held, key, _): &&(usize, bool, Option<String>, String)| !held || claimed(key);
    let open = opens
        .iter()
        .find(begun)
        .map(|(i, _, _, name)| Holder::Shown {
            address: live[*i].clone(),
            name: name.clone(),
        });
    let held = opens
        .iter()
        .find(|o| !begun(o))
        .and_then(|(i, _, key, _)| Some((live[*i].clone(), key.clone()?)));
    // Else a helper running it: in the terminal that carries its key, if
    // one does; else in nothing shown.
    let by_helper = || {
        claims.iter().find_map(|c| {
            keyed
                .iter()
                .find(|(_, key, _)| *key == c.key)
                .map(|(i, _, name)| Holder::Shown {
                    address: live[*i].clone(),
                    name: name.clone(),
                })
        })
    };
    let open = open
        .or_else(by_helper)
        .or_else(|| claims.first().cloned().map(Holder::Unseen));
    Ok(Found {
        open,
        held,
        leftovers: leftovers.into_iter().map(|i| live[i].clone()).collect(),
        copies,
    })
}

/// The live terminals of `machine` alone (None: this computer), as `ls
/// --json` lists them (`{"terminals": [...]}`, addresses `machine/t<n>`),
/// or why they can't be told. herdr-core lists a machine alone with `ls
/// --on`, from after 0.1.23; 0.1.23's `ls` has no `--on` (a `usage` error,
/// exit 2, before anything is asked), so then the machine's own herdr-core
/// is asked through `exec` (`OWN_LIST`): its terminals (not those of the
/// machines it has itself), each address with `machine/` before it.
async fn list_alone(machine: Option<&str>) -> Result<hc::Out, NotKnown> {
    let Some(m) = machine else {
        let out = hc::run(&["ls", "--json"])
            .await
            .map_err(NotKnown::Unanswered)?;
        return if out.ok() {
            Ok(out)
        } else {
            Err(not_known(&out))
        };
    };
    let out = hc::run(&["ls", "--json", "--on", m])
        .await
        .map_err(NotKnown::Unanswered)?;
    if out.ok() {
        return Ok(out);
    }
    if !no_ls_on(&out) {
        return Err(not_known(&out));
    }
    let own = hc::exec_raw(m, &hc::sh_argv(OWN_LIST, &[]), OWN_LIST_SECS)
        .await
        .map_err(NotKnown::Unanswered)?;
    // herdr-core's own error: the machine didn't answer, or needs an update.
    if !own.ok() && own.stdout.trim().is_empty() {
        return Err(not_known(&own));
    }
    let own = hc::exec_answer(m, OWN_LIST_SECS, &own).map_err(NotKnown::Unanswered)?;
    if own.code == 127 {
        return Err(NotKnown::Unreadable(format!(
            "herdr-core isn't on {m}'s PATH or in ~/.local/bin there"
        )));
    }
    if !own.ok() {
        return Err(not_known(&own));
    }
    let unreadable = || NotKnown::Unreadable(format!("{m}'s list of terminals couldn't be read"));
    let mut list: Value = serde_json::from_str(own.stdout.trim()).map_err(|_| unreadable())?;
    let terminals = list["terminals"].as_array().ok_or_else(unreadable)?;
    let ours: Vec<Value> = terminals
        .iter()
        .filter_map(|t| {
            let address = t["address"].as_str()?;
            // Its own machines' terminals (`x/t<n>`) are theirs, not its.
            if address.contains('/') {
                return None;
            }
            let mut t = t.clone();
            t["address"] = Value::String(format!("{m}/{address}"));
            Some(t)
        })
        .collect();
    list["terminals"] = Value::Array(ours);
    if let Some(o) = list.as_object_mut() {
        o.remove("machines");
    }
    Ok(hc::Out {
        code: 0,
        stdout: list.to_string(),
        stderr: String::new(),
    })
}

/// A machine's own herdr-core's list, run there (`list_alone`). Found as
/// herdr-core finds itself on a machine (machines.rs at v0.1.23:260): by
/// the name `herdr-core`, not `hc`, which its installer adds only where no
/// other `hc` is on the PATH (install.sh: some window managers ship one).
const OWN_LIST: &str =
    r#"exec "$(command -v herdr-core || echo "$HOME/.local/bin/herdr-core")" ls --json"#;

/// How long `OWN_LIST` may take on a machine, in seconds: as long as the
/// other looks `open_in` runs there at the same time (`look_for_copies`,
/// `agentd::running_with`).
const OWN_LIST_SECS: u64 = 20;

/// Whether herdr-core answered that its `ls` takes no `--on` (0.1.23: clap's
/// usage error, before anything is asked).
fn no_ls_on(out: &hc::Out) -> bool {
    error_kind(out).as_deref() == Some("usage") && core_error(out).contains("'--on'")
}

/// Why herdr-core's answer `out` (an error) says nothing of what runs: it
/// didn't come from where it was asked (`Unanswered`), or herdr-core there
/// speaks another generation of its protocol, which an update mends
/// (`needs_update`, remote/route.rs:430-434: `Unreadable`).
fn not_known(out: &hc::Out) -> NotKnown {
    match error_kind(out).as_deref() {
        Some(NEEDS_UPDATE) => NotKnown::Unreadable(core_error(out)),
        _ => NotKnown::Unanswered(core_error(out)),
    }
}

/// herdr-core's error for a machine whose herdr-core speaks another
/// generation of its protocol (remote/route.rs:430-434).
const NEEDS_UPDATE: &str = "needs_update";

/// Where the look for other copies (`RESUMERS`) reads a Linux machine's
/// processes: its /proc; in tests, the stand-in the test states
/// (`fake::processes`), so no test reads the real process table.
#[cfg(not(test))]
macro_rules! proc_root {
    () => {
        "/proc"
    };
}
#[cfg(test)]
macro_rules! proc_root {
    () => {
        "$HOME/.harness/proc"
    };
}

/// The processes on a machine that may run conversation `$1`, as discovery
/// finds sessions (agents.py: the command line, and Claude Code's record of
/// each session it runs, ~/.claude/sessions/<pid>.json), whatever has the
/// terminal: a job of a shell, stopped or in the background, or another
/// app's. herdr-core knows only what's in front of each of its terminals
/// (foreground.rs:1-20).
///
/// Linux reads /proc, with no ps: BusyBox's has no `-w` or `-p`, and a slim
/// image has none. Only the processes whose command line has the id (one
/// `grep -F` over every cmdline, not a read per process) and those of its
/// records are read; one that ended meanwhile, or a zombie (an empty
/// cmdline), isn't listed. Elsewhere (macOS) one `ps` listing, with each
/// process's age, read by a few programs for all the processes (awk, and
/// one stat for the records' times), never by programs for each: a look
/// that started dozens of programs took a second or more on a Mac, where
/// each program started is checked as it starts. macOS's ps prints whole
/// command lines when its output isn't a terminal, as here; `-ww`
/// (supported) makes sure of it where it is (adv_cmds ps/ps.c:453-458,
/// 484-487).
///
/// Lines: `U <uid>`, this account's; `R <pid> <record>`, each record of it;
/// `A <pid> <uid> <argv>` for each process with the id, a record or
/// `app-server` in its command line (on macOS, of those two only where it
/// may be an agent's program, `agent_of`) (Linux: argv split by \037).
/// Linux: `S <stat>` (/proc/<pid>/stat) for each of those; macOS: none, but
/// its arguments split again (`argv`), `O <pid>` for each whose record it
/// wrote itself (`own`), and `B <pid> <start>` for each process named
/// (`$3`), its start as ps tells it, which STOP checks it by. With `$2` (a
/// process to leave out), also `P <pid> <ppid>` for every process, which
/// `copies_in` follows to leave out the ones under it. For each process
/// named (`$3`), and each Codex app-server of this account's (`app_servers`:
/// Codex's shared background server, an editor's, the desktop app's), its
/// Codex writer locks (`locks`): `F <pid> <path>` for this conversation's;
/// for those named, `L <pid> <id> <parent>` for each other conversation's.
/// Only those are read: on macOS with one lsof for them all
/// (pr-79-round10.md, defect 3). `K <pid> <id>` for each Kiro process and
/// the session it runs, `E <pid> <id>` for an engine of Kiro's another
/// program runs, by Kiro's leases and v2 locks (Linux: `kiro_leases`; macOS: in the same
/// awk that reads the listing, `kiro_chains`, and builtins, `kiro_chain`);
/// the Kiro processes of this conversation are among those with `A` lines.
/// Exit 3: its processes couldn't be read; 4: xargs, which reads them on
/// Linux, isn't installed; 5: lsof, which reads open files on macOS, failed
/// or didn't answer in time (pr-79-round11.md, defect 6).
const RESUMERS: &str = concat!(
    "proc=",
    proc_root!(),
    "\n",
    process_tools!(),
    agent::kiro_leases!(),
    r#"sid=$1 tree=$2 named=${3-}
me=$(id -u) || exit 3
printf 'U %s\n' "$me"
# This conversation's records, read by one awk for them all, not
# programs for each (each program started costs, most on macOS): each
# that has the id in quotes, a line, its own lines joined by spaces.
recs=
set --
for f in "$HOME"/.claude/sessions/*.json; do
  [ -f "$f" ] || continue
  p=${f##*/}; p=${p%.json}
  case $p in ''|*[!0-9]*) continue ;; esac
  set -- "$@" "$f"
done
if [ $# -gt 0 ]; then
  found=$(awk -v sid="$sid" 'BEGIN {
    q = "\"" sid "\""
    for (i = 1; i < ARGC; i++) {
      f = ARGV[i]; s = ""; n = 0; has = 0
      while ((getline l < f) > 0) { s = n++ ? s " " l : l; if (index(l, q)) has = 1 }
      close(f)
      p = f; sub(/.*\//, "", p); sub(/\.json$/, "", p)
      if (has) print "R " p " " s
    } }' "$@")
  if [ -n "$found" ]; then
    printf '%s\n' "$found"
    set -f; IFS='
'
    for l in $found; do l=${l#R }; recs="$recs ${l%% *}"; done
    unset IFS; set +f
  fi
fi
# The record of process $1 (of whichever conversation), if it has one and
# it wasn't listed yet: what it runs now, whatever its command line says.
record() {
  case " $recs " in *" $1 "*) return ;; esac
  f="$HOME/.claude/sessions/$1.json"
  [ -f "$f" ] && printf 'R %s %s\n' "$1" "$(tr '\n' ' ' 2>/dev/null < "$f")"
}
# Process $1's Codex writer locks among the files on stdin, the ones it
# has open (a path a line; Linux notes one deleted since). Codex holds one
# open for each conversation it has loaded, from before the conversation's
# log is first written until it lets go of it, named by the conversation's
# id, which the new log of an edited prompt keeps (codex-rs at
# rust-v0.179.0: rollout/src/writer_lock.rs:81-101,
# thread-store/src/local/live_writer.rs:72-100). Any other file there
# (.coordination.lock, which Codex takes around a lock's changes) is no
# conversation's (pr-79-round10.md, defect 5). F <pid> <path> for this
# conversation's. With $2, L <pid> <id> <parent> for each other's, with
# the conversation it's a sub-agent of (session_meta's parent_thread_id,
# protocol/src/protocol.rs:3648) as the first line of its log says, if
# the process has that log open: `-` for none, a conversation of its own;
# `?` when its log isn't open (not written yet: a sub-agent starting, a
# conversation /new started).
locks() {
  files=
  while IFS= read -r t; do files="$files${t% (deleted)}
"; done
  printf '%s\n' "$files" | while read -r t; do
    case $t in */thread-writer-locks/*.lock) ;; *) continue ;; esac
    id=${t##*/}; id=${id%.lock}
    case $id in ''|*[!0-9A-Za-z-]*) continue ;; esac
    [ "$id" = "$sid" ] && { printf 'F %s %s\n' "$1" "$t"; continue; }
    [ -n "${2-}" ] || continue
    # Its log: rollout-<time>-<id>.jsonl, or after an edited prompt
    # rollout-<time>-<id>_<rollout>.jsonl (rollout/src/rollout_file_name.rs).
    log=$(printf '%s\n' "$files" | grep -e "/rollout-[^/]*-$id\.jsonl\$" -e "/rollout-[^/]*-${id}_[^/]*\.jsonl\$" | sed -n 1p)
    parent='?'
    if [ -f "$log" ]; then
      parent=$(head -n 1 "$log" 2>/dev/null | sed -n 's/.*"parent_thread_id":"\([0-9A-Za-z-]*\)".*/\1/p')
      parent=${parent:--}
    fi
    printf 'L %s %s %s\n' "$1" "$id" "$parent"
  done
}
# This account's Codex app-servers among the processes of the A lines on
# stdin (`app_servers`).
mine() { app_servers "$me"; }
# The Kiro processes that run this conversation, of the K lines on stdin
# (Linux: `kiro_leases`).
runs_it() { awk -v sid="$sid" '$3 == sid { print $2 }'; }
case $(uname -s) in
Linux)
  set -- "$proc"/[0-9]*/stat
  [ -r "$1" ] || { echo "$proc can't be read" >&2; exit 3; }
  command -v xargs > /dev/null || { echo "xargs isn't installed (findutils has it)" >&2; exit 4; }
  # Every process's file read by xargs, in batches: one argument list of
  # them all may be longer than a command can take. A batch's file gone
  # meanwhile is no error (below 124); xargs failing is.
  each() { f=$1; shift; printf '%s\n' "$proc"/[0-9]*/"$f" | xargs "$@" 2>/dev/null; }
  if [ -n "$tree" ]; then
    stats=$(each stat cat)
    [ $? -lt 124 ] || { echo "$proc can't be read" >&2; exit 3; }
    printf '%s\n' "$stats" | sed -n 's/^\([0-9]*\) (.*) . \([0-9]*\) .*/P \1 \2/p'
  fi
  parent_of() {
    { read -r s < "$proc/$1/stat"; } 2>/dev/null || return 0
    set -- ${s##*) }
    echo "${2-}"
  }
  words_of() { tr '\000\n' '\037 ' 2>/dev/null < "$proc/$1/cmdline"; }
  still_under() {
    while read -r id pid parent; do [ "$(parent_of "$pid")" = "$parent" ] && echo "$id $pid $parent"; done
  }
  # Process $1's age in whole seconds, by its start (stat field 22, in
  # clock ticks since boot) and the time since boot; nothing when either
  # can't be read.
  age() {
    { read -r s < "$proc/$1/stat" && read -r up _ < "$proc/uptime"; } 2>/dev/null || return 0
    set -- ${s##*) }
    hz=$(getconf CLK_TCK 2>/dev/null) || hz=100
    awk -v up="$up" -v t="${20-}" -v hz="${hz:-100}" 'BEGIN { if (t ~ /^[0-9]+$/ && hz > 0) printf "%d\n", up - t / hz }'
  }
  # Whether process $1 started after file $2 was last written (GNU's or
  # BusyBox's stat, else BSD's), beyond the 2 s a clock in whole seconds can
  # be off by; false when either can't be told. (macOS: `kiro_chains`.)
  younger() {
    up=$(age "$1") now=$(date +%s)
    at=$(stat -c %Y "$2" 2>/dev/null || stat -f %m "$2" 2>/dev/null)
    case $up in ''|*[!0-9]*) return 1 ;; esac
    case $at in ''|*[!0-9]*) return 1 ;; esac
    [ $((now - up)) -gt $((at + 2)) ]
  }
  leases=$(kiro_leases)
  [ -z "$leases" ] || printf '%s\n' "$leases"
  hits=$(each cmdline grep -lF -e "$sid" -e app-server)
  [ $? -lt 124 ] || { echo "$proc can't be read" >&2; exit 3; }
  hits=$(printf '%s\n' "$hits" | sed 's|/cmdline$||; s|.*/||')
  seen=$(for p in $recs $hits $named $(printf '%s\n' "$leases" | runs_it); do
    a=$(tr '\000\n' '\037 ' 2>/dev/null < "$proc/$p/cmdline") || continue
    s=$(cat "$proc/$p/stat" 2>/dev/null) || continue
    u=$(sed -n 's/^Uid:[[:space:]]*\([0-9]*\).*/\1/p' "$proc/$p/status" 2>/dev/null)
    printf 'S %s\n' "$s"
    printf 'A %s %s %s\n' "$p" "$u" "$a"
    record "$p"
  done)
  [ -z "$seen" ] || printf '%s\n' "$seen"
  servers=$(printf '%s\n' "$seen" | mine)
  opened() { ls -l "$proc/$1/fd" 2>/dev/null | sed -n 's/.* -> //p'; }
  for p in $named; do opened "$p" | locks "$p" others; done
  for p in $servers; do opened "$p" | locks "$p"; done ;;
*)
  # One ps listing, each process's age (etime) in it, and a few programs
  # for all the processes, never programs for each: a program started
  # costs, most on macOS (each is checked as it starts), and a look ran
  # dozens of them, seconds' worth.
  # And the time after it, which each process's age is told before
  # (`own`).
  all=$(ps -ww -A -o pid= -o ppid= -o uid= -o etime= -o args=) || exit 3
  now=$(date +%s)
  # The processes to read: those with the id or `app-server` in their
  # line that may be an agent's program (`agent_of`: all that `copies_in`
  # reads of any other is nothing, and Sheepy's chats' helpers have both
  # in theirs, in a hundred kilobytes of source), those with a record,
  # and those named, each once. Its program is the shortest start of its
  # line that is a file (`argv`), not known here: a line may be an
  # agent's if any start of it is. No path is longer than 4096 bytes (1024
  # on macOS), so no longer start is. A line `<pid> <uid> <how>`, `<uid>`
  # `-` for a process not listed; how to find its program: `=` its first
  # word (`=<word>`); `?<start>` the start of its line to look in, where
  # it's a path. Then the chains of Kiro's leases and v2 locks
  # (`kiro_chains`), read by this awk too, from $LEASES, the lease files
  # there are, found by the shell's own glob, and $LOCKS, the lock files
  # with when each was last written, by one stat for them all (BSD's, else
  # GNU's), where there are any.
  leased=
  for f in "$HOME"/.kiro/session-leases/*.lease; do [ -f "$f" ] && leased="$leased$f
"; done
  set --
  for f in "$HOME"/.kiro/sessions/cli/*.lock; do [ -f "$f" ] && set -- "$@" "$f"; done
  locked=
  [ $# -eq 0 ] || locked=$(stat -f '%m %N' "$@" 2>/dev/null || stat -c '%Y %n' "$@" 2>/dev/null)
  picked=$(printf '%s\n' "$all" | LEASES="$leased" LOCKS="$locked" LC_ALL=C awk -v sid="$sid" \
    -v named="$recs $named" -v self="$$" -v runtime_takes="$runtime_takes" -v now="$now" '
    function name(w) { sub(/.*\//, "", w); w = tolower(w); sub(/\.(js|mjs|cjs)$/, "", w); return w }
    function next_word(i) { for (i++; i <= N && T[i] == ""; i++) ; return i }
    # Each start of the line that may be its program, at most 4096 bytes:
    # its words split from those bytes and a byte more (no longer start
    # is one), all of them for a runtime whose entry point is looked for
    # after it. Its name is what follows its last slash, kept as each word
    # is added (tail), not looked for again in all of it each time.
    function agentish(a,   k, len, tail, rt, i, p, full) {
      N = split(substr(a, 1, 4097), T, / /); full = 0
      for (k = 1; k <= N; k++) {
        if (k == 1) { len = length(T[1]); tail = T[1] }
        else {
          len += 1 + length(T[k])
          if (substr(a, 1, 1) != "/" || len > 4096) return 0
          if (index(T[k], "/")) tail = T[k]; else tail = tail " " T[k]
        }
        rt = name(tail); i = k
        if (rt == "node" || rt == "nodejs" || rt == "bun") {
          if (!full++) N = split(a, T, / /)
          for (i = next_word(k); i <= N; i = next_word(i)) {
            if (T[i] in rtakes) { i = next_word(i); continue }
            if (T[i] !~ /^-/ && T[i] != "run") break
          }
          if (i > N) continue
          if (rt == "bun" && T[i] !~ /\// && T[i] !~ /\.(js|mjs|cjs)$/) continue
          p = name(T[i])
        } else p = rt
        if (p == "claude" || p == "claude-code" || p ~ /^codex/) return 1
        if (p == "kiro-cli" || p == "kiro-cli-chat") return 1
      }
      return 0
    }
    function args(l) {
      sub(/^[ \t]*[^ \t]+[ \t]+[^ \t]+[ \t]+[^ \t]+[ \t]+[^ \t]+[ \t]*/, "", l)
      sub(/[ \t]+$/, "", l)
      return l
    }
    BEGIN { k = split(runtime_takes, t, " "); for (i = 1; i <= k; i++) rtakes[t[i]] = 1 }
    { line[$1] = $0; up[$1] = $2 }
    $1 == self { next }
    (index($0, sid) || index($0, "app-server")) && agentish(args($0)) { first[++n] = $1 }
    END {
      if (NR == 0) exit 3
      k = split(named, by, " ")
      for (i = 1; i <= n; i++) each(first[i])
      for (i = 1; i <= k; i++) each(by[i])
      kiro_chains()
    }
    # How to find the program of a line whose arguments are `a`.
    function how(a,   c) {
      if (a ~ /^\// && index(a, " ")) {
        if (length(a) <= 4096) return "?" a
        for (c = 4096; c > 0 && substr(a, c, 1) != " "; c--) ;
        if (c > 1) return "?" substr(a, 1, c - 1)
      }
      sub(/ .*/, "", a)
      return "=" a
    }
    function each(p,   l) {
      if (p == self || done[p]++) return
      if (!(p in line)) { print p, "-", "-"; return }
      l = line[p]; split(l, f, " ")
      print p, f[3], how(args(l))
    }
"#,
    agent::kiro_chains!(),
    r#"') || exit 3
  # Each one's program, as `argv` finds it (a file's test is the shell's
  # own): `<pid> <uid>`, then ` <program>` where it isn't the first word.
  # And Kiro's: of the chains of its leases and locks (`kiro_chain`), the K
  # and E lines, and those of this conversation to be read as well.
  progs= listed= ours= leases=
  # The program of a line, as `how` says to find it: $prog.
  prog_of() {
    case $1 in
    =*) prog=${1#=} ;;
    *)
      left=${1#?} prog=${left%% *} part=
      while [ -n "$left" ]; do
        case $left in
        *' '*) part=$part${left%% *}; left=${left#* } ;;
        *) part=$part$left; left= ;;
        esac
        [ -f "$part" ] && { prog=$part; break; }
        part="$part "
      done ;;
    esac
  }
  # Process $1, of account $2, its program $3, to be read, once.
  pick() {
    case $listed in *" $1 "*) return ;; esac
    u=$2
    case $3 in *' '*) u="$u $3" ;; esac
    progs="$progs$1 $u
"
    listed="$listed $1 "
    [ "$2" != "$me" ] || ours="$ours $1 "
  }
  set -f; IFS='
'
  for l in $picked; do
    case $l in
    [kav]' '*) kiro_chain "$l" && pick "$kp" "$ku" "$prog"; continue ;;
    esac
    p=${l%% *}; l=${l#* }; u=${l%% *}; how=${l#* }
    case $how in
    -) progs="$progs$p -
"; continue ;;
    esac
    prog_of "$how"
    pick "$p" "$u" "$prog"
  done
  kiro_chain
  unset IFS; set +f
  [ -z "$leases" ] || printf '%s' "$leases"
  # When each record was written, with one stat for them all: BSD's
  # (macOS), else GNU's (whose -f fails on these words); and when each
  # process with a record, or named, started, as ps tells it (`lstart`),
  # with one ps for them all.
  set --
  asked=
  for p in $listed; do
    f="$HOME/.claude/sessions/$p.json"
    if [ -f "$f" ]; then set -- "$@" "$f"; asked="$asked,$p"; fi
  done
  for p in $named; do case $listed in *" $p "*) asked="$asked,$p" ;; esac; done
  marks= starts=
  [ $# -eq 0 ] || marks=$(stat -f '%m %N' "$@" 2>/dev/null || stat -c '%Y %n' "$@" 2>/dev/null)
  # One that has ended since isn't listed, the others are (ps fails).
  [ -z "$asked" ] || starts=$(ps -o pid= -o lstart= -p "${asked#,}" 2>/dev/null)
  # Their lines: `P` for every process, with `$2`; `A` for each listed,
  # its arguments split again (`argv`); the record of each not listed yet
  # (`record`); `O` for each whose record was written since it started, so
  # by that process: a pid used again leaves only an older one. Written in
  # a second after the one it started in, as their times tell (whole
  # seconds), so never one from before. That second: its age (ps's etime,
  # [[dd-]hh:]mm:ss, whole seconds) before the time after the listing,
  # less up to the 20 s a look may take and a second more each way
  # however ps rounds, 23 seconds to choose from; of those the one with
  # the seconds its start (`lstart`) has, as every timezone is whole
  # minutes off. Where that can't be told, none. (An age alone told it
  # only a second or more after that, and then by chance.) Then `B <pid>
  # <start>` for each named, its start, its spaces made single (STOP's
  # $4).
  seen=$(printf '%s\n' "$all" | PROGS="$progs" MARKS="$marks" STARTS="$starts" LC_ALL=C awk \
    -v tree="$tree" -v recs=" $recs " -v named="$named" -v now="$now" '
    BEGIN {
      us = sprintf("%c", 31)
      n = split(ENVIRON["PROGS"], l, "\n")
      for (i = 1; i <= n; i++) {
        if (l[i] == "") continue
        p = l[i]; sub(/ .*/, "", p); r = substr(l[i], length(p) + 2)
        u = r; sub(/ .*/, "", u)
        order[++k] = p; uid[p] = u; prog[p] = substr(r, length(u) + 2)
      }
      n = split(ENVIRON["MARKS"], l, "\n")
      for (i = 1; i <= n; i++)
        if (l[i] ~ /^[0-9]+ / && match(l[i], /\/[0-9]+\.json$/))
          at[substr(l[i], RSTART + 1, RLENGTH - 6)] = l[i] + 0
      n = split(ENVIRON["STARTS"], l, "\n")
      for (i = 1; i <= n; i++) {
        m = split(l[i], word, " ")
        if (m < 2 || word[1] !~ /^[0-9]+$/) continue
        b = word[2]
        for (j = 3; j <= m; j++) b = b " " word[j]
        for (j = 2; j <= m; j++)
          if (word[j] ~ /^[0-9]?[0-9]:[0-9][0-9]:[0-9][0-9]$/)
            sec[word[1]] = substr(word[j], length(word[j]) - 1) + 0
        born[word[1]] = b
      }
    }
    tree != "" { print "P " $1 " " $2 }
    ($1 in uid) && uid[$1] != "-" {
      age[$1] = $4; a = $0
      sub(/^[ \t]*[^ \t]+[ \t]+[^ \t]+[ \t]+[^ \t]+[ \t]+[^ \t]+[ \t]*/, "", a)
      sub(/[ \t]+$/, "", a); args[$1] = a
    }
    function secs(t,   n, f, s) {
      if (t !~ /^([0-9]+-)?([0-9]+:)?[0-9]+:[0-9]+$/) return -1
      n = split(t, f, /[-:]/)
      s = f[n] + 60 * f[n - 1]
      if (n > 2) s += 3600 * f[n - 2]
      if (n > 3) s += 86400 * f[n - 3]
      return s
    }
    END {
      if (NR == 0) exit 3
      for (i = 1; i <= k; i++) {
        p = order[i]
        if (uid[p] != "-") {
          if (!(p in args)) exit 3
          a = args[p]; w = prog[p]
          if (w == "") { w = a; sub(/ .*/, "", w) }
          r = substr(a, length(w) + 1); gsub(/ /, us, r)
          print "A " p " " uid[p] " " w us r
        }
        if (!index(recs, " " p " ")) {
          f = ENVIRON["HOME"] "/.claude/sessions/" p ".json"; s = ""; m = 0
          while ((getline x < f) > 0) s = m++ ? s " " x : x
          close(f)
          if (m) print "R " p " " s
        }
        if (uid[p] != "-" && (p in at) && (p in sec) && now ~ /^[0-9]+$/) {
          up = secs(age[p])
          if (up >= 0) {
            for (t = now - up - 21; t <= now - up + 1 && (t % 60) != sec[p]; t++) ;
            if (t <= now - up + 1 && at[p] > t) print "O " p
          }
        }
      }
      k = split(named, by, " ")
      for (i = 1; i <= k; i++)
        if ((by[i] in born) && !shown[by[i]]++) print "B " by[i] " " born[by[i]]
    }') || exit 3
  [ -z "$seen" ] || printf '%s\n' "$seen"
  # The files the processes $@ have open, as lsof names them (`p<pid>`
  # before each one's), with one lsof for them all, given 5 s (lsof can
  # hang on a mount that doesn't answer; it answers in about 0.1 s,
  # measured on a Mac with hundreds of processes). Only those listed as this
  # account's are asked: lsof fails for a process it can't find (one that
  # has ended) or read (another account's, its pid given to a root daemon:
  # pr-79-round12.md, defect 1), and neither runs this conversation for
  # this account. Lsof failing or cut short is no answer, never "none"
  # (exit 5).
  opened() {
    asked=
    for p in "$@"; do case $ours in *" $p "*) asked="$asked,$p" ;; esac; done
    [ -n "$asked" ] || return 0
    lsof -w -n -P -p "${asked#,}" -Fn & l=$!
    (sleep 5; kill "$l") > /dev/null 2>&1 & w=$!
    wait "$l"; s=$?
    kill "$w" 2>/dev/null
    [ $s -eq 0 ] && return 0
    [ $s -gt 128 ] && echo "lsof didn't answer in 5 s" >&2 || echo "lsof failed (exit $s)" >&2
    return 5
  }
  # Of those, process $1's.
  of() { printf '%s\n' "$open" | awk -v p="p$1" '/^p/ { on = ($0 == p); next } on && /^n/ { print substr($0, 2) }'; }
  servers=
  case $seen in *app-server*) servers=$(printf '%s\n' "$seen" | mine) ;; esac
  open=$(opened $named $servers) || exit 5
  # No Codex writer lock among them: none to tell (`locks`).
  case $open in */thread-writer-locks/*) ;; *) open= ;; esac
  if [ -n "$open" ]; then
    for p in $named; do of "$p" | locks "$p" others; done
    for p in $servers; do of "$p" | locks "$p"; done
  fi ;;
esac
exit 0"#
);

/// How long a look waits before it looks again at what may last only a
/// moment (`Copies::may_pass`).
const A_MOMENT: std::time::Duration = std::time::Duration::from_secs(1);

/// The look on `machine` for another copy of conversation `session`
/// (`RESUMERS`), the processes `except` (one about to end or be taken over)
/// and those above and below each left out; once more a moment later when
/// what it found may last only a moment (`Copies::may_pass`), which then
/// counts only if it's still there. A copy Sheepy asked to quit that was
/// still running when Sheepy stopped waiting (`quitting`) runs it until
/// that process itself is seen gone, though the look finds nothing (as it
/// quits it may drop its record before it ends), and is told as that copy
/// when the look finds that process. Else why it can't be told.
async fn look_for_copies(
    machine: Option<&str>,
    session: &str,
    except: &[u64],
) -> Result<Copies, NotKnown> {
    let mut copies = look_once(machine, session, except).await?;
    if copies.may_pass() {
        tokio::time::sleep(A_MOMENT).await;
        copies = look_once(machine, session, except).await?;
    }
    if let Some(q) = quitting::of(machine, session).filter(|q| !except.contains(&q.pid))
        && match copies.found {
            None => true,
            // Found by its command line still: the copy that's quitting.
            Some(Elsewhere::Process(p)) => p == q.pid,
            Some(_) => false,
        }
    {
        if runs_still(machine, &q)
            .await
            .map_err(NotKnown::Unanswered)?
        {
            copies.found = Some(Elsewhere::Quitting(q.pid));
        } else {
            quitting::gone(machine, session, q.pid);
        }
    }
    Ok(copies)
}

/// A copy of a conversation Sheepy asked to quit, and that was still
/// running when it stopped waiting for it: process `pid`, started at
/// `started` (Linux) or `born` (as ps tells it, macOS), as the look saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Quitting {
    pid: u64,
    started: Option<String>,
    born: Option<String>,
}

/// The copies Sheepy asked to quit that hadn't yet (`Quitting`), by
/// machine and conversation: whatever starts the conversation again waits
/// for that process itself to be gone (`look_for_copies`). For the whole
/// app; in tests, for the test's thread (as `moving`).
mod quitting {
    use super::Quitting;
    use std::collections::HashMap;

    fn with<R>(f: impl FnOnce(&mut HashMap<String, Quitting>) -> R) -> R {
        #[cfg(not(test))]
        {
            static ALL: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Quitting>>> =
                std::sync::OnceLock::new();
            f(&mut ALL.get_or_init(Default::default).lock().unwrap())
        }
        #[cfg(test)]
        {
            thread_local! {
                static ALL: std::cell::RefCell<HashMap<String, Quitting>> = Default::default();
            }
            ALL.with(|m| f(&mut m.borrow_mut()))
        }
    }

    fn id(machine: Option<&str>, session: &str) -> String {
        format!("{}\u{0}{session}", machine.unwrap_or(""))
    }

    /// Notes copy `q` of `session` on `machine` as quitting.
    pub fn note(machine: Option<&str>, session: &str, q: Quitting) {
        with(|m| m.insert(id(machine, session), q));
    }

    /// The copy of `session` on `machine` noted as quitting, if any.
    pub fn of(machine: Option<&str>, session: &str) -> Option<Quitting> {
        with(|m| m.get(&id(machine, session)).cloned())
    }

    /// Process `pid`, noted as quitting, is gone.
    pub fn gone(machine: Option<&str>, session: &str, pid: u64) {
        with(|m| {
            let k = id(machine, session);
            if m.get(&k).is_some_and(|q| q.pid == pid) {
                m.remove(&k);
            }
        });
    }
}

/// Whether copy `q` on `machine` still runs: its pid, started as it was
/// seen (`STILL`).
async fn runs_still(machine: Option<&str>, q: &Quitting) -> Result<bool, String> {
    let pid = q.pid.to_string();
    let args = [
        pid.as_str(),
        q.started.as_deref().unwrap_or(""),
        q.born.as_deref().unwrap_or(""),
    ];
    let out = hc::sh(machine, STILL, &args, STOP_READ_SECS).await?;
    match (out.code, out.stdout.trim()) {
        (0, "runs") => Ok(true),
        (0, "gone") => Ok(false),
        _ => Err(format!(
            "process {pid} couldn't be read: {}",
            out.stderr.trim()
        )),
    }
}

/// Whether process $1 still runs as the process it was: started at $2
/// (/proc/<pid>/stat field 22, Linux) or $3 (its start as ps tells it,
/// spaces made single: macOS), when given. "runs" or "gone" (a zombie is;
/// so is another start, or, on macOS, a process of another account's);
/// exit 5 when it can't be read. It signals nothing. Where it reads
/// processes is STOP's (`stop_root`).
const STILL: &str = concat!(
    stop_root!(),
    r#"pid=$1 started=${2-} born=${3-}
if [ "$(uname -s)" = Linux ]; then
  s=$(cat "$proc/$pid/stat" 2>/dev/null) || {
    [ -d "$proc/$pid" ] && { echo "process $pid can't be read" >&2; exit 5; }
    echo gone; exit 0
  }
  s=${s##*) }
  [ "${s%% *}" = Z ] && { echo gone; exit 0; }
  set -- $s; shift 19
  [ -z "$started" ] || [ "${1-}" = "$started" ] || { echo gone; exit 0; }
else
  kill -0 "$pid" 2>/dev/null || { echo gone; exit 0; }
  case "$(ps -o stat= -p "$pid" 2>/dev/null)" in Z*) echo gone; exit 0 ;; esac
  if [ -n "$born" ]; then
    [ "$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//')" = "$born" ] || { echo gone; exit 0; }
  fi
fi
echo runs"#
);

/// One look for copies (`look_for_copies`).
async fn look_once(
    machine: Option<&str>,
    session: &str,
    except: &[u64],
) -> Result<Copies, NotKnown> {
    let tree = if except.is_empty() { "" } else { "tree" };
    let named: Vec<String> = except.iter().map(u64::to_string).collect();
    let out = hc::sh(machine, RESUMERS, &[session, tree, &named.join(" ")], 20)
        .await
        .map_err(NotKnown::Unanswered)?;
    if !out.ok() {
        let said = out.stderr.trim().lines().last().unwrap_or("ps failed");
        let why = format!("its processes couldn't be listed: {said}");
        // The machine answered: it can't read its processes (exit 3).
        return Err(match out.code {
            3 => NotKnown::Unlisted(why),
            4 => NotKnown::NoXargs(why),
            5 => NotKnown::FilesUnread(
                out.stderr
                    .trim()
                    .lines()
                    .last()
                    .unwrap_or("lsof failed")
                    .into(),
            ),
            _ => NotKnown::Unanswered(why),
        });
    }
    Ok(copies_in(&out.stdout, session, except))
}

/// What a look for other copies found (`look_for_copies`).
#[derive(Debug, PartialEq, Eq)]
struct Copies {
    /// Another copy, the lowest pid's, if any: an agent that runs it
    /// (`Elsewhere::Process`), or another program's Codex app-server of
    /// this account's with it loaded (`Elsewhere::OtherProgram`: an
    /// editor's, the desktop app's; pr-79-round10.md, defect 4).
    found: Option<Elsewhere>,
    /// Whether Codex's shared background server (`AppServer::shared`)
    /// has the conversation loaded (its writer lock): the server runs it,
    /// not the terminal's `codex` that shows it, and is never ended for it.
    served: bool,
    /// The processes left out (`except`), those under them, and the copies
    /// above them (a launcher that resumes it too): for a later look, once
    /// they're ending, whose parent may be gone.
    left_out: Vec<u64>,
    /// Those of `except` seen running it themselves (`Held`).
    held: Vec<Held>,
    /// Those of `except`, interactive Codex with it loaded, that have
    /// another conversation loaded too that isn't one of its sub-agents
    /// (after /new or /resume in it): ending one would end that too.
    busy: Vec<u64>,
    /// Those of `except`, interactive Codex with it loaded, that have a
    /// conversation loaded too that hasn't been written to yet
    /// (`Besides::Unsent`).
    unsent: Vec<u64>,
    /// Those of `except`, interactive Codex with it loaded, that have
    /// other work loaded too that Sheepy can't tie to it or to another
    /// conversation (`Besides::Untied`; pr-79-round10.md, defect 7).
    untied: Vec<u64>,
}

impl Copies {
    /// What runs the conversation besides the processes left out, if
    /// anything: another copy; else Codex's shared background server.
    fn elsewhere(&self) -> Option<Elsewhere> {
        self.found.or(self.served.then_some(Elsewhere::CodexServer))
    }

    /// Whether what it found may last only a moment, so a look a moment
    /// later may find otherwise: another program's Codex app-server with
    /// the conversation's lock open, which a Codex starting opens for a
    /// moment, each conversation's (codex-rs at rust-v0.179.0:
    /// rollout/src/writer_lock.rs:46-63, 175-221; pr-79-round11.md, defect
    /// 2); or a conversation not written to yet beside it in a Codex to
    /// end, which a sub-agent starting is until its first write
    /// (rollout/src/recorder.rs:999, 1771-1800; defect 5).
    fn may_pass(&self) -> bool {
        matches!(self.found, Some(Elsewhere::OtherProgram(_))) || !self.unsent.is_empty()
    }
}

/// What runs a conversation though nothing of Sheepy's shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Elsewhere {
    /// Process `pid`, an agent the person can quit.
    Process(u64),
    /// Process `pid`, another program's Codex app-server with it loaded:
    /// an editor's, the desktop app's, where the person can close it.
    OtherProgram(u64),
    /// Kiro's engine with it open, run by another program (an editor).
    OtherKiro(u64),
    /// Codex's shared background server, which runs every Codex
    /// conversation of the terminals on it: never ended for one.
    CodexServer,
    /// Process `pid`, a copy Sheepy asked to quit that hadn't when it
    /// stopped waiting (`quitting`).
    Quitting(u64),
}

/// A process the look was asked about (`except`), seen running the
/// conversation: this account's Claude Code whose command line resumes it,
/// or whose record names it; or this account's interactive Codex
/// (`interactive_codex`) that has the conversation loaded, its writer lock
/// open (Codex keeps no record, and its command line names only what it
/// started with), and no other conversation but its sub-agents; or this
/// account's Kiro that holds its lease.
#[derive(Debug, PartialEq, Eq)]
struct Held {
    pid: u64,
    agent: Agent,
    /// Its start time (/proc/<pid>/stat field 22), where the system tells
    /// (Linux): for STOP to check it's still that process.
    started: Option<String>,
    /// Its start as ps tells it (RESUMERS' `B` line), where there's no
    /// /proc (macOS): for the same.
    born: Option<String>,
    /// What it's doing, as its own record says, where it keeps one it's
    /// proven to have written (Claude Code's `status`: "busy", "waiting"
    /// or "idle"); else None.
    status: Option<String>,
    /// Whether it runs any tool without asking (`Agent::trusts_all`).
    trusts_all: bool,
}

/// An agent of this account's that a look saw (an `A` line).
struct Running {
    pid: u64,
    agent: Agent,
    /// Whether its command line resumes the conversation looked for.
    resumes_it: bool,
    /// Whether it's Codex's own screen (`interactive_codex`).
    interactive: bool,
    trusts_all: bool,
}

/// The copies of `session` in `RESUMERS`' `listing`: this account's
/// processes whose program is an agent (`an_agents`) that resumes it
/// (`resumes`), not a wrapper or any other program with the id in its
/// arguments (a tmux server, `bash -c`, `grep -r`); or whose pid one of its
/// records names, while the same process runs it (`same_process`).
/// `except`, those under them and those above them left out.
fn copies_in(listing: &str, session: &str, except: &[u64]) -> Copies {
    let mut me = None;
    let mut parent = std::collections::HashMap::new();
    let mut start = std::collections::HashMap::new();
    let mut born = std::collections::HashMap::new();
    let (mut agents, mut records) = (vec![], vec![]);
    // Codex's shared background servers and their helpers, and other
    // programs' Codex app-servers (`AppServer`).
    let (mut servers, mut apps) = (vec![], vec![]);
    // Kiro's engine, run by another program, with this conversation open.
    let mut other_kiro = None;
    // Those whose record the look saw written since they started (macOS),
    // those with this conversation's Codex writer lock open, and the other
    // conversations each has loaded, with the one each is a sub-agent of.
    let (mut own, mut locks) = (
        std::collections::HashSet::new(),
        std::collections::HashSet::new(),
    );
    let mut others: std::collections::HashMap<u64, Vec<(&str, &str)>> =
        std::collections::HashMap::new();
    // The sessions each Kiro process runs, by their leases.
    let mut leased: std::collections::HashMap<u64, Vec<&str>> = std::collections::HashMap::new();
    for line in listing.lines() {
        let Some((kind, rest)) = line.split_once(' ') else {
            continue;
        };
        match kind {
            "U" => me = rest.trim().parse::<u64>().ok(),
            "S" => {
                if let Some((pid, ppid, started)) = stat_of(rest) {
                    parent.insert(pid, ppid);
                    start.insert(pid, started);
                }
            }
            "P" => {
                let mut w = rest.split_whitespace().map(|w| w.parse::<u64>().ok());
                if let (Some(Some(pid)), Some(Some(ppid))) = (w.next(), w.next()) {
                    parent.insert(pid, ppid);
                }
            }
            "A" => {
                let mut w = rest.trim_start().splitn(3, ' ');
                let pid = w.next().and_then(|p| p.parse::<u64>().ok());
                let uid = w.next().and_then(|u| u.parse::<u64>().ok());
                let (Some(pid), Some(uid)) = (pid, uid) else {
                    continue;
                };
                let argv = w.next().unwrap_or("");
                // Split by \037, as RESUMERS prints them; else at spaces.
                let args: Vec<&str> = if argv.contains('\x1f') {
                    argv.split('\x1f').filter(|a| !a.is_empty()).collect()
                } else {
                    argv.split_whitespace().collect()
                };
                if Some(uid) == me
                    && let Some(agent) = agent_of(&args)
                {
                    agents.push(Running {
                        pid,
                        agent,
                        resumes_it: resumes(&args, session),
                        interactive: interactive_codex(&args),
                        trusts_all: agent.trusts_all(&args),
                    });
                    match codex_app_server(&args) {
                        Some(kind) if kind.shared() => servers.push(pid),
                        Some(_) => apps.push(pid),
                        None => {}
                    }
                }
            }
            "O" => own.extend(rest.trim().parse::<u64>().ok()),
            "B" => {
                if let Some((pid, at)) = rest.split_once(' ')
                    && let Ok(pid) = pid.parse::<u64>()
                    && !at.trim().is_empty()
                {
                    born.insert(pid, at.trim().to_string());
                }
            }
            "F" => locks.extend(rest.split(' ').next().and_then(|p| p.parse::<u64>().ok())),
            "L" => {
                let mut w = rest.split(' ');
                if let (Some(Ok(pid)), Some(id)) = (w.next().map(str::parse::<u64>), w.next()) {
                    let parent = w.next().unwrap_or("");
                    others.entry(pid).or_default().push((id, parent));
                }
            }
            "K" => {
                if let Some((pid, id)) = rest.split_once(' ')
                    && let Ok(pid) = pid.parse::<u64>()
                {
                    leased.entry(pid).or_default().push(id);
                }
            }
            "E" => {
                if let Some((pid, id)) = rest.split_once(' ')
                    && id == session
                {
                    other_kiro = pid.parse::<u64>().ok().map(Elsewhere::OtherKiro);
                }
            }
            "R" => {
                let (pid, record) = rest.split_once(' ').unwrap_or((rest, ""));
                if let (Ok(pid), Ok(record)) =
                    (pid.parse::<u64>(), serde_json::from_str::<Value>(record))
                {
                    records.push((pid, record));
                }
            }
            _ => {}
        }
    }
    let started = |pid: &u64| start.get(pid).map(String::as_str);
    // A record outlives a process that crashed: it counts while an agent
    // of this account's runs as its pid, and is the process it was written
    // by, where its start time tells.
    let record_of = |pid: u64| {
        records
            .iter()
            .find(|(p, r)| *p == pid && same_process(r, started(&pid)))
            .map(|(_, r)| r)
    };
    // What a process runs: its record, when it's proven the same process's
    // (Claude Code's current state: after /clear or /resume inside it, its
    // command line names a conversation it has left); else what its
    // command line resumes. With no record that proves anything, the
    // command line counts, the safe side.
    let runs_it = |pid: u64, resumes_it: bool| match record_of(pid) {
        Some(r) if proven_same(r, started(&pid)) || own.contains(&pid) => r["sessionId"] == session,
        Some(r) => resumes_it || r["sessionId"] == session,
        None => resumes_it,
    };
    // The record that says what a process to end runs, if any: on Linux
    // one of the same start (`record_of`); on macOS, which tells no start,
    // one written since it started (`own`). One older than its process
    // was left by another (pr-79-round9.md, defect 4).
    let trusted =
        |pid: u64| record_of(pid).filter(|_| started(&pid).is_some() || own.contains(&pid));
    // Kiro takes a session's lease with its first message there, and gives
    // it up for another's (/chat new): with no lease yet, its command line
    // says what it's on.
    let holds_lease = |pid: u64, resumes_it: bool| {
        leased
            .get(&pid)
            .map_or(resumes_it, |ids| ids.contains(&session))
    };
    // One that runs others too isn't ended for this one.
    let holds_another = |pid: u64| leased.get(&pid).is_some_and(|ids| ids.len() > 1);
    // A Codex app-server's that has it loaded, the shared server's aside,
    // runs it too. Each agent named: a new one must say how it's told,
    // not be told as these are (clippy holds the match to that).
    #[deny(clippy::wildcard_enum_match_arm)]
    let runs: Vec<u64> = agents
        .iter()
        .filter(|a| match a.agent {
            Agent::Kiro => holds_lease(a.pid, a.resumes_it),
            Agent::Claude | Agent::Codex => {
                runs_it(a.pid, a.resumes_it)
                    || (locks.contains(&a.pid) && !servers.contains(&a.pid))
            }
        })
        .map(|a| a.pid)
        .collect();
    // An interactive Codex with it loaded, and what else it has loaded.
    let loaded = |a: &Running| a.interactive && locks.contains(&a.pid);
    let besides = |pid: u64| besides(others.get(&pid).map_or(&[][..], Vec::as_slice), session);
    let alone = |pid: u64| besides(pid) == Besides::SubAgents;
    let held = except
        .iter()
        .filter_map(|&e| {
            let a = agents.iter().find(|a| a.pid == e)?;
            let pid = a.pid;
            let runs = match a.agent {
                Agent::Claude => trusted(pid).map_or(a.resumes_it, |r| r["sessionId"] == session),
                // What it has loaded, not its command line: /new or
                // /resume in it leaves the conversation that names.
                Agent::Codex => loaded(a) && alone(pid),
                Agent::Kiro => holds_lease(pid, a.resumes_it) && !holds_another(pid),
            };
            runs.then(|| Held {
                pid,
                agent: a.agent,
                started: start.get(&pid).cloned(),
                born: born.get(&pid).cloned(),
                status: trusted(pid)
                    .and_then(|r| r["status"].as_str())
                    .map(String::from),
                trusts_all: a.trusts_all,
            })
        })
        .collect();
    // Those of `except` that have it loaded with `what` besides.
    let loaded_with = |what: Besides| -> Vec<u64> {
        except
            .iter()
            .copied()
            .filter(|&e| {
                agents.iter().any(|a| {
                    a.pid == e && a.agent == Agent::Codex && loaded(a) && besides(a.pid) == what
                })
            })
            .collect()
    };
    let (busy, unsent, untied) = (
        loaded_with(Besides::Others),
        loaded_with(Besides::Unsent),
        loaded_with(Besides::Untied),
    );
    let served = servers.iter().any(|pid| locks.contains(pid));
    // Whether `p` is `of` or below it, at most 64 levels.
    let under = |mut p: u64, of: u64| {
        for _ in 0..64 {
            if p == of {
                return true;
            }
            match parent.get(&p) {
                Some(&up) if up != p => p = up,
                _ => return false,
            }
        }
        false
    };
    let mut left_out: Vec<u64> = except.to_vec();
    left_out.extend(
        parent
            .keys()
            .filter(|&&p| !except.contains(&p) && except.iter().any(|&e| under(p, e))),
    );
    // The launchers above them that run it too: STOP ends what's below.
    left_out.extend(
        runs.iter()
            .filter(|&&p| except.iter().any(|&e| under(e, p))),
    );
    left_out.sort_unstable();
    left_out.dedup();
    let found = runs
        .into_iter()
        .filter(|&p| !except.iter().any(|&e| under(p, e) || under(e, p)))
        .min()
        .map(|p| {
            if apps.contains(&p) {
                Elsewhere::OtherProgram(p)
            } else {
                Elsewhere::Process(p)
            }
        })
        .or(other_kiro);
    Copies {
        found,
        served,
        left_out,
        held,
        busy,
        unsent,
        untied,
    }
}

/// What a Codex has loaded besides a conversation (`besides`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Besides {
    /// Nothing but its sub-agents, and theirs: what it runs for it.
    SubAgents,
    /// Another conversation of its own (after /new or /resume in it).
    Others,
    /// A conversation not written to yet, whose log isn't there (Codex
    /// writes it first with its first message: one /new started, a
    /// sub-agent starting), or a sub-agent of one.
    Unsent,
    /// Work Sheepy can't tie to it or to another: a sub-agent whose parent
    /// isn't loaded.
    Untied,
}

/// What `others` are besides conversation `session`: the other
/// conversations a Codex has loaded, each with the one it's a sub-agent
/// of, as RESUMERS' `L` lines give it (`-` for none, `?` for one whose log
/// isn't open, nothing for not known). `Others` when one descends from no
/// conversation, through sub-agents of sub-agents among them; else
/// `Unsent` when one descends from one not written to yet; else `Untied`
/// when one can't be tied; else `SubAgents`.
fn besides(others: &[(&str, &str)], session: &str) -> Besides {
    let each = others.iter().map(|&(id, _)| {
        let mut at = id;
        // At most one step per conversation: a loop never reaches it.
        for _ in 0..others.len() {
            match others.iter().find(|&&(o, _)| o == at) {
                Some(&(_, parent)) if parent == session => return Besides::SubAgents,
                Some(&(_, "-")) => return Besides::Others,
                Some(&(_, "?")) => return Besides::Unsent,
                Some(&(_, "")) | None => return Besides::Untied,
                Some(&(_, parent)) => at = parent,
            }
        }
        Besides::Untied
    });
    let each: Vec<Besides> = each.collect();
    [Besides::Others, Besides::Unsent, Besides::Untied]
        .into_iter()
        .find(|b| each.contains(b))
        .unwrap_or(Besides::SubAgents)
}

/// A process's pid, parent's pid and start time (field 22) from its
/// /proc/<pid>/stat line, whose name (field 2, in brackets) may hold
/// spaces and brackets of its own.
fn stat_of(stat: &str) -> Option<(u64, u64, String)> {
    let (pid, rest) = stat.trim_start().split_once(" (")?;
    let (_, fields) = rest.rsplit_once(") ")?;
    let fields: Vec<&str> = fields.split_whitespace().collect();
    // Field 3 is fields[0].
    let ppid = fields.get(1)?.parse().ok()?;
    let started = fields.get(19)?.to_string();
    Some((pid.parse().ok()?, ppid, started))
}

/// Whether Claude Code's `record` of a session was written by the process
/// that runs as its pid now, started at `started` (its stat's field 22):
/// it notes that start as `procStart`, to tell a pid used again from the
/// same process (pr-79-round6.md, defect 5). A record without it, or where
/// the start isn't known (macOS), can't tell, and counts.
fn same_process(record: &Value, started: Option<&str>) -> bool {
    let noted = match &record["procStart"] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return true,
    };
    match started {
        Some(s) if noted.chars().all(|c| c.is_ascii_digit()) => noted == s,
        _ => true,
    }
}

/// Whether Claude Code's `record` was written by the process now running
/// as its pid, started at `started`, as far as it can be proven: both its
/// `procStart` and that start are known, and they're the same.
fn proven_same(record: &Value, started: Option<&str>) -> bool {
    let noted = match &record["procStart"] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return false,
    };
    started.is_some_and(|s| noted.chars().all(|c| c.is_ascii_digit()) && noted == s)
}

/// The JavaScript runtimes an agent's npm install runs under.
const INTERPRETERS: &[&str] = &["node", "nodejs", "bun"];

/// Options of node and bun that take the next word as their value
/// (`runtime_options_with_value`).
const OPTIONS_WITH_VALUE: &str = runtime_options_with_value!();

/// The extensions of a JavaScript program's file.
const JS_EXTENSIONS: [&str; 3] = [".js", ".mjs", ".cjs"];

/// A command line word's program name: its base name, lowercase, without
/// a JavaScript extension (`/x/bin/codex.js`: `codex`).
fn command_name(word: &str) -> String {
    let base = word.rsplit('/').next().unwrap_or(word).to_ascii_lowercase();
    match JS_EXTENSIONS.iter().find_map(|x| base.strip_suffix(x)) {
        Some(stem) => stem.to_string(),
        None => base,
    }
}

/// Where command line `args`'s program is: argv[0], or for a JavaScript
/// runtime (`INTERPRETERS`) its entry point, past its options and their
/// values (and bun's `run`). Not a name bun looks up as a package's script
/// (`bun run claude`): an entry point is a file, a path or a `.js` one.
fn program_at(args: &[&str]) -> Option<usize> {
    let runtime = command_name(args.first()?);
    if !INTERPRETERS.contains(&runtime.as_str()) {
        return Some(0);
    }
    let mut i = 1;
    while let Some(w) = args.get(i) {
        if one_of(OPTIONS_WITH_VALUE, w) {
            i += 1;
        } else if !w.starts_with('-') && *w != "run" {
            let a_file = w.contains('/') || JS_EXTENSIONS.iter().any(|x| w.ends_with(x));
            return (runtime != "bun" || a_file).then_some(i);
        }
        i += 1;
    }
    None
}

/// Which agent command line `args` is the own program of, as discovery
/// tells them (agents.py `discover`: Codex by a name starting `codex`):
/// its program (`program_at`) is named as one (`node …/bin/codex.js`, from
/// npm, too). Never a wrapper (a shell's
/// `-c`, tmux, screen), whatever its arguments say.
fn agent_of(args: &[&str]) -> Option<Agent> {
    Agent::of_program(&command_name(args[program_at(args)?]))
}

/// Codex's subcommands that aren't its interactive terminal, which runs
/// one conversation in front: they run none, or many (`app-server`,
/// `mcp-server`, `agents`), or one on their own (`exec`). From `enum
/// Subcommand` in codex-rs/cli/src/main.rs at rust-v0.179.0, with older
/// releases' `mcp-server`, `apply`, `cloud` and `stdio-to-uds`.
const CODEX_NOT_INTERACTIVE: &[&str] = &[
    "agents",
    "tcp-tunnel",
    "exec",
    "e",
    "review",
    "login",
    "git-credential",
    "logout",
    "mcp",
    "mcp-server",
    "plugin",
    "app-server",
    "remote-control",
    "app",
    "completion",
    "update",
    "doctor",
    "sandbox",
    "debug",
    "execpolicy",
    "queue",
    "archive",
    "delete",
    "migrate-rollouts",
    "migrate-nfs-db",
    "unarchive",
    "responses-api-proxy",
    "exec-server",
    "features",
    "apply",
    "a",
    "cloud",
    "stdio-to-uds",
    "help",
];

/// Codex's options before a subcommand that take the next word as their
/// value (`codex_options_with_value`).
const CODEX_OPTIONS_WITH_VALUE: &str = codex_options_with_value!();

/// Whether `word` is one of `options` (words between spaces).
fn one_of(options: &str, word: &str) -> bool {
    options.split(' ').any(|o| o == word)
}

/// The architectures Codex's release binaries are built for, the start of
/// the target triple in their names (`codex-aarch64-apple-darwin`:
/// .github/workflows/rust-release.yml at rust-v0.179.0, and its Windows
/// builds').
const CODEX_ARCHITECTURES: [&str; 2] = ["x86_64-", "aarch64-"];

/// Command line `args` from its first word past Codex's options on, its
/// subcommand or prompt and what follows ([] for none), when it's Codex's
/// own program: named `codex`, or `codex-<target triple>` as its release
/// binaries are (cli/src/main.rs:119-122), never one of its helpers
/// (`codex-linux-sandbox` runs a command for it); or node or bun running
/// `codex.js`.
fn codex_words<'a, 'b>(args: &'b [&'a str]) -> Option<&'b [&'a str]> {
    let at = program_at(args)?;
    let name = command_name(args[at]);
    let platform = name
        .strip_prefix("codex-")
        .is_some_and(|triple| CODEX_ARCHITECTURES.iter().any(|a| triple.starts_with(a)));
    if name != "codex" && !platform {
        return None;
    }
    let mut i = at + 1;
    while let Some(w) = args.get(i) {
        if one_of(CODEX_OPTIONS_WITH_VALUE, w) {
            i += 2;
        } else if w.starts_with('-') {
            i += 1;
        } else {
            return Some(&args[i..]);
        }
    }
    Some(&[])
}

/// The first word of command line `args` past Codex's options, its
/// subcommand or prompt ("" for none), when it's Codex's own program
/// (`codex_words`).
fn codex_first_word<'a>(args: &[&'a str]) -> Option<&'a str> {
    codex_words(args).map(|w| w.first().copied().unwrap_or(""))
}

/// Whether command line `args` is Codex's interactive terminal: Codex's
/// own program (`codex_first_word`) with no subcommand of
/// `CODEX_NOT_INTERACTIVE` (a prompt, `resume` or `fork` are).
fn interactive_codex(args: &[&str]) -> bool {
    codex_first_word(args).is_some_and(|w| !CODEX_NOT_INTERACTIVE.contains(&w))
}

/// Which Codex app-server a process is (`codex_app_server`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AppServer {
    /// Codex's shared background server, which runs the conversations of
    /// every terminal `codex` on it: `codex app-server --listen unix://`,
    /// as Codex starts it (codex-rs at rust-v0.179.0:
    /// app-server-daemon/src/backend/pid.rs:401-413), with
    /// `--managed-daemon` where it knows it (pid_start.rs:147-165).
    Shared,
    /// One of that server's helpers, `codex app-server daemon …`: the
    /// update helper the server's starter starts beside it, which restarts
    /// it after an update (pid-update-loop, backend/pid.rs:414-418;
    /// app-server-daemon/src/lib.rs:1042-1080), or a `daemon` command of
    /// the person's.
    Daemon,
    /// Another program's, which talks to that one program alone: an
    /// editor's, the desktop app's, Sheepy's own chats'.
    Other,
}

impl AppServer {
    /// Whether it's of Codex's shared background server, which is never
    /// ended for one conversation: the server or one of its helpers.
    fn shared(self) -> bool {
        self != AppServer::Other
    }
}

/// Which Codex app-server command line `args` is, if it's one: Codex's own
/// program (`codex_words`) with `app-server` its first word past Codex's
/// options. The shell's `app_servers` (`process_tools`) tells them the same
/// way, for STOP and RESUMERS.
fn codex_app_server(args: &[&str]) -> Option<AppServer> {
    let words = codex_words(args)?;
    if words.first() != Some(&"app-server") {
        return None;
    }
    let listens_on_socket = args
        .windows(2)
        .any(|w| w[0] == "--listen" && w[1].starts_with("unix://"));
    Some(if listens_on_socket || args.contains(&"--managed-daemon") {
        AppServer::Shared
    } else if words.get(1) == Some(&"daemon") {
        AppServer::Daemon
    } else {
        AppServer::Other
    })
}

/// What a move does when Codex's shared background server has the
/// conversation loaded (`Copies::served`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IfServed {
    /// Stops short: what it starts would meet the server's hold on it.
    Refuse,
    /// Goes ahead: it starts a plain `codex resume`, which Codex hands to
    /// the conversation the server has loaded, so one agent runs it still
    /// (codex-rs at rust-v0.179.0:
    /// app-server/src/request_processors/thread_processor.rs:596-607).
    Rejoin,
}

/// That no process on `machine` runs conversation `session` before a move
/// starts it (`look_for_copies`), `except` and those under them left out,
/// Codex's shared background server as `served` says: the processes left
/// out, for a later look. Else why not, as `then` says.
async fn nothing_else_runs(
    machine: Option<&str>,
    session: &str,
    except: &[u64],
    then: &Then,
    served: IfServed,
) -> Result<Vec<u64>, String> {
    let copies = look_for_copies(machine, session, except)
        .await
        .map_err(|e| cant_tell(machine, &e, then))?;
    match copies.elsewhere() {
        Some(Elsewhere::CodexServer) if served == IfServed::Rejoin => Ok(copies.left_out),
        Some(elsewhere) => Err(runs_already(machine, elsewhere, then)),
        None => Ok(copies.left_out),
    }
}

/// Before a chat's move ends its terminal `address` on `machine` to start
/// conversation `session` again: that nothing else runs it there, that
/// terminal's processes left out (`processes_of`). The processes left out.
async fn before_ending(
    machine: Option<&str>,
    session: &str,
    address: &str,
) -> Result<Vec<u64>, String> {
    let mine = processes_of(address).await?;
    nothing_else_runs(machine, session, &mine, &LEFT_AS_IT_WAS, IfServed::Refuse).await
}

/// Why a move stopped short: something on `machine` runs the conversation
/// already, though nothing of Sheepy's shows it.
fn runs_already(machine: Option<&str>, elsewhere: Elsewhere, then: &Then) -> String {
    match elsewhere {
        Elsewhere::Process(_) => format!(
            "Another copy of it runs on {} already, outside Sheepy, so {}: quit that copy, \
             then {}.",
            machine.unwrap_or("this computer"),
            then.left,
            then.again
        ),
        Elsewhere::OtherProgram(_) => format!(
            "It's open in another program's Codex on {} (an editor's, or the Codex app's), so \
             {}: close it there, {}, then {}.",
            machine.unwrap_or("this computer"),
            then.left,
            until_codex_lets_go("closed"),
            then.again
        ),
        Elsewhere::OtherKiro(_) => format!(
            "It's open in another program's Kiro on {}, so {}: close it there, then {}.",
            machine.unwrap_or("this computer"),
            then.left,
            then.again
        ),
        Elsewhere::CodexServer => in_codex_server(machine, then),
        Elsewhere::Quitting(pid) => format!(
            "The copy of it Sheepy asked to quit on {} (process {pid}) hasn't quit yet, so {}: \
             once it has, {}; if it doesn't, quit it there first.",
            machine.unwrap_or("this computer"),
            then.left,
            then.again
        ),
    }
}

/// The label a terminal Sheepy untied (`untie`) gets: the conversation it
/// was on. It ties it to nothing (`holds` reads only the conversation's
/// labels); the
/// window lists it as a shell, in its group, for the person to close once
/// its work is done (src/lib/sessions.js `windows`).
const LEFT_LABEL: &str = "sheepy.left";

/// Unties each terminal in `leftovers` on `machine` (Sheepy's on
/// conversation `session`, that only a shell runs now) from it: its
/// conversation's labels go (today's and the one before), the only thing
/// that ties a terminal to a
/// conversation (`holds`; the window ties none without an agent in front,
/// src/lib/sessions.js `agentOf`), and it's marked as left (`LEFT_LABEL`).
/// Nothing is ended or changed in what runs there, keep included (off, the
/// shell's jobs would end at herdr-core's next restart, kept.rs:81-88): a
/// shell may run work of the person's. herdr-core's `label <t> key=`
/// removes a label (cli.rs:59; terminals.rs:381-395), on any terminal; one
/// gone already has nothing to untie. Else why not, `then` what the move
/// left, and how to go on.
async fn untie(
    machine: Option<&str>,
    session: &str,
    leftovers: &[String],
    then: &Then,
) -> Result<(), String> {
    let remove = format!("{CONVERSATION_LABEL}=");
    let remove_old = format!("{OLD_CONVERSATION_LABEL}=");
    let left = format!("{LEFT_LABEL}={session}");
    for address in leftovers {
        let out = hc::run(&["label", address, &remove, &remove_old, &left]).await;
        let place = machine.unwrap_or("this computer");
        let (e, way) = match &out {
            Ok(out) if out.ok() || is_not_found(out) => {
                log::info!("untied {address}: a shell Sheepy left on {session}");
                continue;
            }
            // herdr-core couldn't be run at all.
            Err(e) => (
                e.clone(),
                format!(
                    "set herdr-core up again with Check setup… (⌘K), then {}",
                    then.again
                ),
            ),
            Ok(out) => (
                core_error(out),
                match error_kind(out).as_deref() {
                    // The machine, or herdr-core here, didn't answer: it's
                    // untied once it does.
                    Some("unavailable") => format!(
                        "{} once {} answers",
                        then.again,
                        machine.unwrap_or("herdr-core")
                    ),
                    Some(NEEDS_UPDATE) => format!(
                        "check that herdr-core on {place} is up to date for this Sheepy, then {}",
                        then.again
                    ),
                    // Refused: the person unties it, with the herdr-core
                    // Sheepy runs (`hc` may not be on their PATH).
                    _ => format!(
                        "untie it with `{} label {address} {remove} {remove_old}` in a \
                         terminal, then {}",
                        shell_word(&hc::bin().to_string_lossy()),
                        then.again
                    ),
                },
            ),
        };
        return Err(format!(
            "{address} is a terminal of Sheepy's on this conversation that only a shell runs \
             now, and Sheepy couldn't untie it from the conversation ({e}), so {}: {way}.",
            then.left
        ));
    }
    Ok(())
}

/// `s` as one word for a shell the person types in: as it is when that's
/// one already (a path of letters, digits and `/._-`), else quoted.
fn shell_word(s: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._-".contains(c);
    if !s.is_empty() && s.chars().all(plain) {
        s.to_string()
    } else {
        pty::shell_quote(s)
    }
}

/// Whether a program's arguments `words` go on with conversation `session`
/// (`--resume <id>`, `--resume=<id>`, `-r <id>`; Codex's `resume <id>`;
/// Kiro's `--resume-id <id>`, `--resume-id=<id>`),
/// the id a whole argument, not as a fork of it. Whatever the program: a
/// terminal's is Sheepy's chat's helper (`agentd::helper_argv`) as well
/// as an agent, and one that says so wrongly is there to see.
fn resumes(words: &[&str], session: &str) -> bool {
    !words.iter().any(|w| w.starts_with("--fork"))
        && (words.iter().any(|w| {
            ["--resume=", "--resume-id="]
                .iter()
                .any(|o| w.strip_prefix(o) == Some(session))
        }) || words.windows(2).any(|w| {
            matches!(w[0], "--resume" | "-r" | "resume" | "--resume-id") && w[1] == session
        }))
}

/// A conversation being moved into Sheepy, by machine and id, for as long
/// as this is kept: a second move of it meanwhile (a double click, another
/// window) is refused, rather than two agents writing to it.
struct Moving(String);

/// The conversations being moved, for the whole app. In tests, for the
/// test's thread only: tests running at once move the same conversation
/// ids, each on a machine of its own.
fn moving<R>(f: impl FnOnce(&mut std::collections::HashSet<String>) -> R) -> R {
    #[cfg(not(test))]
    {
        static MOVING: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
            std::sync::OnceLock::new();
        f(&mut MOVING.get_or_init(Default::default).lock().unwrap())
    }
    #[cfg(test)]
    {
        thread_local! {
            static MOVING: std::cell::RefCell<std::collections::HashSet<String>> =
                Default::default();
        }
        MOVING.with(|m| f(&mut m.borrow_mut()))
    }
}

impl Moving {
    fn start(machine: Option<&str>, session: &str) -> Result<Moving, String> {
        let id = format!("{}\u{0}{session}", machine.unwrap_or(""));
        if !moving(|m| m.insert(id.clone())) {
            return Err("Sheepy is already continuing this conversation".into());
        }
        Ok(Moving(id))
    }
}

impl Drop for Moving {
    fn drop(&mut self) {
        let id = &self.0;
        moving(|m| m.remove(id));
    }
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
    clear: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = machine.clone();
    let r = reopen_clearing(&mut clock, machine, project, session, title, agent, clear).await;
    timing::timed(&app, "resume", on.as_deref(), &r, &clock);
    r
}

/// `resume_timed`, written to the session record's journal as the
/// person's reopen while it runs (person.rs).
async fn reopen(
    clock: &mut timing::Clock,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
) -> Result<String, String> {
    reopen_clearing(clock, machine, project, session, title, agent, None).await
}

/// `reopen`, ending first the helper with key `clear` when it holds the
/// conversation though nothing Sheepy shows does (`Holder::Unseen`): the
/// person's way through that refusal.
async fn reopen_clearing(
    clock: &mut timing::Clock,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
    clear: Option<String>,
) -> Result<String, String> {
    let doing = person::conversation(
        act::REOPEN,
        &act::Conversation {
            machine: machine.clone().unwrap_or_default(),
            agent: agent.clone().unwrap_or_else(|| "claude".into()),
            agent_session_id: session.clone(),
            cwd: project.clone(),
            title: title.clone(),
            grp: None,
        },
    )?;
    let r = resume_through(
        clock,
        machine,
        project,
        session,
        title,
        agent,
        None,
        clear.as_deref(),
    )
    .await;
    person::ended(doing, &r, false);
    r
}

#[cfg(test)]
async fn resume_timed(
    clock: &mut timing::Clock,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
) -> Result<String, String> {
    resume_grouped(clock, machine, project, session, title, agent, None).await
}

/// `resume_timed`, in `group`: as the reconciler starts a lost session again.
async fn resume_grouped(
    clock: &mut timing::Clock,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
    group: Option<&str>,
) -> Result<String, String> {
    resume_through(clock, machine, project, session, title, agent, group, None).await
}

/// `resume_grouped`, ending first the helper with key `clear` if that's
/// what holds the conversation, unseen (`Holder::Unseen`): read again,
/// ended (`agentd::retire`), and the conversation looked for again before
/// anything starts. A holder the sidebar shows is never ended here.
#[allow(clippy::too_many_arguments)] // what places the conversation, and the helper to clear
async fn resume_through(
    clock: &mut timing::Clock,
    machine: Option<String>,
    project: String,
    session: String,
    title: Option<String>,
    agent: Option<String>,
    group: Option<&str>,
    clear: Option<&str>,
) -> Result<String, String> {
    let kind = Agent::parse(agent.as_deref())?;
    if !valid_session_id(&session) {
        return Err("not a session id".into());
    }
    // One move of it at a time: two resumes at once (a reopen after a
    // restart and a click, two windows) would both find it not open.
    let _moving = Moving::start(machine.as_deref(), &session)?;
    let look = || async {
        open_in(machine.as_deref(), &session, &[])
            .await
            .map_err(|e| cant_tell(machine.as_deref(), &e, &RESUMING))
    };
    let mut found = look().await?;
    if let (Some(Holder::Unseen(c)), Some(key)) = (&found.open, clear)
        && c.key == key
    {
        agentd::retire(machine.as_deref(), c).await?;
        log::info!("ended helper {key}, which held {session} unseen");
        found = look().await?;
    }
    if let Some(holder) = &found.open {
        return Err(open_already(
            machine.as_deref(),
            holder,
            None,
            sessions::record::now_ms(),
        ));
    }
    if let Some(elsewhere) = found.copies.elsewhere() {
        return Err(runs_already(machine.as_deref(), elsewhere, &RESUMING));
    }
    // A move of it whose begin didn't come: it goes on in that chat. One
    // that can't begin (its helper gone) is removed, and it starts afresh
    // below, as a move does when its begin fails (`take_over_timed`).
    if let Some((at, key)) = &found.held {
        match begin(clock, machine.as_deref(), key, at, &session).await {
            Ok(()) => return Ok(at.clone()),
            Err(e) => {
                log::warn!("{at}, readied for a move, didn't begin ({e}): starting it afresh");
                remove_terminal(at).await.map_err(|r| {
                    format!(
                        "Its chat readied for a move on {} couldn't begin ({e}), and Sheepy \
                         couldn't end it ({r}): nothing else was started. Try again once it has \
                         ended.",
                        machine.as_deref().unwrap_or("this computer")
                    )
                })?;
            }
        }
    }
    untie(machine.as_deref(), &session, &found.leftovers, &RESUMING).await?;
    Ok(chat_else_terminal(
        clock,
        machine.as_deref(),
        &project,
        group,
        kind,
        &session,
        Chat::Unnamed,
        title,
        &[],
        &RunsWith::default(),
    )
    .await?)
}

/// Why a conversation didn't go on (`chat_else_terminal`), in words for the
/// person.
enum NotStarted {
    /// It couldn't start: nothing of it runs.
    Failed(String),
    /// Nothing else was started, for a reason that comes with its own way
    /// on: its chat may still be running, or one of Sheepy's terminals on it
    /// couldn't be untied.
    Held(String),
}

impl From<NotStarted> for String {
    fn from(e: NotStarted) -> String {
        match e {
            NotStarted::Failed(e) | NotStarted::Held(e) => e,
        }
    }
}

/// Whether a conversation resumed in Sheepy's chat has its terminal named
/// (the title label) or is named from its log.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Chat {
    Named,
    Unnamed,
}

/// Goes on with conversation `session` in Sheepy's chat, from `cwd` on
/// `machine` (in `group`), and when the chat can't start there (its helper
/// or agent stops as it starts), in a terminal of its own, its agent's own
/// screen, titled `title`: its address. So a conversation that was running
/// somewhere is never left with nothing, and never runs twice: the terminal
/// starts only once the chat's is confirmed gone, and nothing runs the
/// conversation there (herdr-core's list): a start whose reply was lost
/// may have started (remote.rs:165-170, remote/run.rs:9). `ended`: the
/// processes of the copy this move just ended (`Copies::left_out`), which
/// may still be on their way out then, and don't count.
#[allow(clippy::too_many_arguments)] // what places the conversation, each one
async fn chat_else_terminal(
    clock: &mut timing::Clock,
    machine: Option<&str>,
    cwd: &str,
    group: Option<&str>,
    agent: Agent,
    session: &str,
    chat: Chat,
    title: Option<String>,
    ended: &[u64],
    with: &RunsWith,
) -> Result<String, NotStarted> {
    if valid_session_id(session) {
        let label = title.as_deref().filter(|_| chat == Chat::Named);
        match start_helper(
            machine,
            cwd,
            group,
            agent,
            session,
            label,
            Start::Resume,
            None,
            with,
        )
        .await
        {
            Ok((address, key)) => {
                clock.step("start");
                match ready(clock, machine, &key, &address).await {
                    Ok(()) => return Ok(address),
                    // Not without its agent, in a terminal either: Claude
                    // Code would go on there as no agent.
                    Err(e) if agent_gone(&e) => {
                        if let Err(x) = remove_terminal(&address).await {
                            log::warn!("{address} may still run: {x}");
                        }
                        return Err(NotStarted::Failed(e));
                    }
                    Err(e) => {
                        log::warn!("{address}: {e}; resuming in a terminal once it's gone");
                        if let Err(e) = remove_terminal(&address).await {
                            log::warn!("{address} may still run: {e}");
                            let place = machine.unwrap_or("this computer");
                            return Err(NotStarted::Held(format!(
                                "Its chat may still be running on {place}, as Sheepy couldn't \
                                 end it ({e}): nothing else was started. Look for it in the \
                                 sidebar before starting it again."
                            )));
                        }
                    }
                }
            }
            Err(e) => log::warn!("the chat couldn't start ({e}); resuming in a terminal"),
        }
    }
    let place = machine.unwrap_or("this computer");
    match open_in(machine, session, ended).await {
        Ok(found) if found.open.is_some() || found.held.is_some() => {
            return Err(NotStarted::Held(format!(
                "Its chat may still be starting on {place}, so nothing else was started: look \
                 for it in the sidebar."
            )));
        }
        Ok(found) => {
            if let Some(elsewhere) = found.copies.elsewhere() {
                return Err(NotStarted::Held(runs_already(
                    machine,
                    elsewhere,
                    &FALLING_BACK,
                )));
            }
            untie(machine, session, &found.leftovers, &FALLING_BACK)
                .await
                .map_err(NotStarted::Held)?
        }
        Err(
            NotKnown::Unanswered(e)
            | NotKnown::Unreadable(e)
            | NotKnown::Unlisted(e)
            | NotKnown::NoXargs(e)
            | NotKnown::FilesUnread(e),
        ) => {
            return Err(NotStarted::Held(format!(
                "Sheepy can't tell whether its chat started on {place} ({e}), so nothing else \
                 was started: look for it in the sidebar before starting it again."
            )));
        }
    }
    let r = resume_in_terminal(
        machine.map(String::from),
        cwd.into(),
        session.into(),
        title,
        Some(agent.id().into()),
    )
    .await;
    clock.step("terminal");
    let address = r.map_err(NotStarted::Failed)?;
    if let Some(g) = group.filter(|g| !g.trim().is_empty()) {
        let _ = set_group(address.clone(), g.into()).await;
    }
    Ok(address)
}

/// The labels a session's terminal started again carries over from
/// terminal record `t`: Sheepy's own that say what the session is (its
/// name, group and fork link: decision 1; its conversation is written
/// afresh), and those that place it in Herdr (`where`, `herdr.*`).
fn carried_labels(t: &Value) -> Vec<String> {
    const SHEEPYS: [&str; 4] = [TITLE_LABEL, GROUP_LABEL, FORKED_FROM_LABEL, FORKED_AT_LABEL];
    t["labels"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter(|(k, _)| {
                    SHEEPYS.contains(&k.as_str())
                        || k.as_str() == "where"
                        || k.starts_with("herdr.")
                })
                .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
                .collect()
        })
        .unwrap_or_default()
}

/// A conversation's id as the agents make them: letters, digits, dashes, and
/// Kiro's `sess_` before them. Never one that reads as an option.
pub(crate) fn valid_session_id(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A point to fork a conversation from: a message's or a turn's id (a
/// uuid), never one that reads as an option.
fn valid_point(s: &str) -> bool {
    s.len() <= 64 && valid_session_id(s)
}

/// The name a resumed terminal goes by in herdr-core's window: its title,
/// else its folder's, else its agent's. Never the conversation's id, which
/// isn't shown to the person (decision 1).
fn resumed_name(title: Option<&str>, project: &str, agent: Agent) -> String {
    title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .or_else(|| project.rsplit('/').find(|p| !p.is_empty()))
        .unwrap_or(agent.name())
        .to_string()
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
    if !valid_session_id(&session) {
        return Err("not a session id".into());
    }
    let title = title.filter(|t| !t.trim().is_empty());
    let where_label = format!(
        "where=Resumed / {}",
        resumed_name(title.as_deref(), &project, agent)
    );
    let mut args: Vec<String> = vec![
        "run".into(),
        "--bg".into(),
        "--json".into(),
        "--no-parent".into(),
        "--keep".into(),
    ];
    if !project.is_empty() {
        args.extend(["--cwd".into(), project.clone()]);
    }
    if let Some(m) = &machine {
        args.extend(["--on".into(), m.clone()]);
    }
    args.extend(["--label".into(), where_label]);
    args.extend(name_labels(title.as_deref(), None));
    args.extend([
        "--label".into(),
        format!("{CONVERSATION_LABEL}={session}"),
        "--".into(),
    ]);
    args.extend(agent_argv(machine.as_deref(), agent).await);
    args.extend(agent.resume_args(&session));
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::run(&refs).await?;
    let mut folder = (!project.is_empty()).then_some(project.as_str());
    // It couldn't start: the program, or its folder? The folder says which,
    // and the program is looked up again next time.
    if hc::CoreError::parse(&out.stderr).is_some_and(|e| e.kind == "spawn_failed") {
        forget_program(machine.as_deref(), agent);
        if let Some(f) = folder
            && folder_state_on(machine.as_deref(), f)
                .await
                .is_ok_and(|(state, _)| state == "dir")
        {
            folder = None;
        }
    }
    started(&out, machine.as_deref(), folder)
}

/// Puts a session in a group of the person's (its `sheepy.group` label), or
/// back in its Herdr window with an empty name.
#[tauri::command]
async fn set_group(address: String, group: String) -> Result<(), String> {
    let pair = format!("{GROUP_LABEL}={}", group_name(&group));
    let out = hc::run(&["label", &address, &pair]).await?;
    if out.ok() {
        Ok(())
    } else {
        Err(out.stderr.trim().to_string())
    }
}

/// Starts a new Claude Code session in `folder` on `machine`, in a
/// herdr-core terminal that stays alive, in `group` when given, as Claude
/// Code's agent `agent_name` when given (`claude --agent`; Codex has none).
/// A host from ~/.ssh/config herdr-core doesn't reach yet is added first
/// (with herdr-core installed there if it has none). Its address.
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
    agent_name: Option<String>,
) -> Result<String, String> {
    let mut clock = timing::Clock::new();
    let on = machine.clone();
    let r = start_session(
        &mut clock, machine, folder, group, model, effort, create, agent, structured, title,
        agent_name,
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
    // Claude Code's agent (None: none).
    agent_name: Option<String>,
) -> Result<String, String> {
    let agent = Agent::parse(agent.as_deref())?;
    // Claude Code's agent, by a name that can only be one (empty: none).
    let agent_name = agent_name
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());
    if let Some(a) = &agent_name {
        if !agent.has_agents() {
            return Err("only Claude Code has agents".into());
        }
        if !agentd::valid_agent_name(a) {
            return Err(format!(
                "not an agent's name: {}",
                a.chars().take(80).collect::<String>()
            ));
        }
    }
    // Its name, when the window gave one (a random one): the agent keeps it.
    let name = title.as_deref().and_then(session_name);
    // Sessions start in Sheepy's chat unless asked otherwise, and fall back
    // to a terminal when the chat can't start there.
    let structured = structured.unwrap_or(true);
    let flags = agent.settings_flags(model.as_deref(), effort.as_deref())?;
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
    args.extend(name_labels(name.as_deref(), group.as_deref()));
    let mut terminal_args = args.clone();
    terminal_args.push("--".into());
    terminal_args.extend(program.clone());
    terminal_args.extend(flags);
    if let Some(a) = &agent_name {
        terminal_args.extend(agent.as_agent_flags(a));
    }
    if let Some(n) = &name {
        terminal_args.extend(agent.name_flags(n));
    }
    let mut in_chat = false;
    let mut address = None;
    if structured {
        // Through the agent's own protocol (agentd): the helper runs it.
        // Kept, as a terminal is: herdr-core starts the helper again where
        // it was when it loses it (OSC 7577); when the helper ends, so does
        // its terminal.
        let key = agentd::new_key();
        args.extend(helper_labels(&key, agent));
        args.push("--".into());
        args.extend(agentd::helper_argv(
            &key,
            agent.id(),
            &program[0],
            None,
            model.as_deref(),
            effort.as_deref(),
            agent_name.as_deref(),
            name.as_deref(),
        ));
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let run = hc::run(&refs)
            .await
            .and_then(|out| started(&out, machine.as_deref(), folder.as_deref()));
        clock.step("start");
        match run {
            Ok(a) => match ready(clock, machine.as_deref(), &key, &a).await {
                Ok(()) => {
                    in_chat = true;
                    address = Some(a);
                }
                // Not in a terminal without its agent either.
                Err(e) if agent_gone(&e) => {
                    let _ = hc::run(&["kill", &a]).await;
                    let _ = hc::run(&["rm", &a]).await;
                    return Err(e);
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
    if agent.asks_to_trust_folder() && !in_chat {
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
        format!("{}={}", agentd::AGENT_LABEL, agent.id()),
    ]
}

/// How long a chat's helper has to take messages before Sheepy gives up
/// on it (`ready`), or a held one to say it's ready to begin
/// (`ready_held`), and starts the session in a terminal instead. Twice the
/// slowest start seen through this wait that got there (`SLOWEST_START_MS`,
/// 29.5 s), because the ones that took longer aren't known: the old limit,
/// 20 s, cut them off. Measured on one computer, with the person's own
/// Claude Code and Codex configs, over 41 starts there: half were ready in
/// 7.2 s, nine in ten in 17.9 s; the agent itself took up to 17.5 s of it
/// (the helper's "agent" time); 12 more were given up on at 20 to 23 s, 6
/// of them at once among others that took 17 to 18 s. Sheepy's log keeps
/// no load average for those; the last one given up on came with the load
/// at 100 to 200. The helper's own parts before its agent: its limit on
/// the person's shell (sheepy_agent.py `shell_env`, 10 s) and Python
/// itself, up to 5.2 s at a load average of 314 (measured with a bare
/// Claude Code and Codex in a temporary HOME: ready within 0.5 s at a load
/// of 77, within 5.4 s at loads of 160 to 320; the slowness is the agents'
/// configs and the load, not the helper). Those parts at their
/// slowest add up to 32.7 s, under this limit too. A longer limit costs
/// only where a helper hangs without a word: one that fails or ends says
/// so, and Sheepy gives up at once (`wait_ready`); a limit that's short
/// starts a second copy of a session that was only slow. A held helper
/// first runs two checks (its program's `--version`, then its sign-in),
/// each ended after 15 s if it hangs (sheepy_agent.py `CHECK_SECS`): both
/// hanging, after the shell's 10 s and Python's 5.2 s, end by 45.2 s,
/// within this limit. So a hung check ends before Sheepy would give up: a
/// hung `--version` is told as why the chat can't start, a hung sign-in
/// check counts as not known and the helper goes on to be held. (Tests set
/// their own: `ready_watch`.)
#[cfg_attr(test, allow(dead_code))]
const READY_SECS: u64 = 60;

/// The slowest start seen through `ready` that got there (READY_SECS):
/// 29481 ms, ready, of which the agent took 16710 ms.
#[cfg(test)]
const SLOWEST_START_MS: u64 = 29_481;

/// Waits for a helper (in terminal `address`) to take messages
/// (`READY_SECS` at most), timing it: "ready", of which "agent" was its
/// agent getting going, as the helper saw it.
async fn ready(
    clock: &mut timing::Clock,
    machine: Option<&str>,
    key: &str,
    address: &str,
) -> Result<(), String> {
    let r = agentd::wait_ready(machine, key, address, ready_secs()).await;
    clock.step("ready");
    if let Ok(Some(ms)) = r {
        clock.add("agent", ms);
    }
    if let Err(e) = &r {
        gave_up(e);
    }
    r.map(|_| ()).map_err(|e| match agentd::missing_agent(&e) {
        Some(name) => agent_gone_text(name, machine),
        None => e,
    })
}

/// How a session that didn't start because Claude Code has no agent
/// `name` there any more says so: not started without it (decision: a
/// session never quietly goes on as another agent). `agent_gone` knows it.
fn agent_gone_text(name: &str, machine: Option<&str>) -> String {
    format!(
        "{AGENT_GONE}‘{name}’ on {}, so Sheepy didn't start the session without it. \
         Put the agent back (or pick another for a new session) and try again.",
        machine.unwrap_or("this computer")
    )
}

const AGENT_GONE: &str = "Claude Code has no agent ";

/// Whether `e` is `agent_gone_text`'s: nothing else is started instead.
fn agent_gone(e: &str) -> bool {
    e.starts_with(AGENT_GONE)
}

/// How long a chat starting is waited for (`ready`, `ready_held`): for
/// tests, as the test says (`ready_watch`).
fn ready_secs() -> u64 {
    #[cfg(not(test))]
    let secs = READY_SECS;
    #[cfg(test)]
    let secs = ready_watch::SECS.with(std::cell::Cell::get);
    secs
}

/// A chat given up on, as `e` says why: for tests, noted (`ready_watch`).
fn gave_up(e: &str) {
    #[cfg(test)]
    ready_watch::GAVE_UP.with(|g| g.borrow_mut().push(e.to_string()));
    #[cfg(not(test))]
    let _ = e;
}

/// For tests, on the test's thread: how long `ready` waits, and why it gave
/// up each time. The wait is long unless a test says, so a test that
/// expects Sheepy to give up on a chat at once checks why it did (an
/// event), never how long it took: no load can make that fail.
#[cfg(test)]
mod ready_watch {
    thread_local! {
        pub static SECS: std::cell::Cell<u64> = const { std::cell::Cell::new(120) };
        pub static GAVE_UP: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }
}

/// A fork's link to the conversation it came from (decision 6): its
/// parent's id, and the point it was forked at (a message's or a turn's
/// id; None: all of it). The record keeps it; a fork's terminals mirror it
/// in their labels.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Link {
    parent: String,
    at: Option<String>,
}

impl Link {
    /// The link terminal record `t`'s labels mirror, if it's a fork's.
    fn of(t: &Value) -> Option<Link> {
        let label = |k: &str| {
            t["labels"][k]
                .as_str()
                .filter(|v| !v.is_empty())
                .map(String::from)
        };
        Some(Link {
            parent: label(FORKED_FROM_LABEL)?,
            at: label(FORKED_AT_LABEL),
        })
    }

    /// The `--label`s that mirror it.
    fn labels(&self) -> Vec<String> {
        let mut out = vec![
            "--label".into(),
            format!("{FORKED_FROM_LABEL}={}", self.parent),
        ];
        if let Some(at) = &self.at {
            out.extend(["--label".into(), format!("{FORKED_AT_LABEL}={at}")]);
        }
        out
    }
}

/// A group's name as Sheepy labels it: its words, 60 characters at most.
fn group_name(group: &str) -> String {
    group
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(60)
        .collect()
}

/// The `--label`s that name a session's terminal (decision 1): its group
/// and its title (90 characters at most), those given.
fn name_labels(title: Option<&str>, group: Option<&str>) -> Vec<String> {
    let mut out = vec![];
    if let Some(g) = group.map(group_name).filter(|g| !g.is_empty()) {
        out.extend(["--label".into(), format!("{GROUP_LABEL}={g}")]);
    }
    if let Some(t) = title.map(str::trim).filter(|t| !t.is_empty()) {
        out.extend([
            "--label".into(),
            format!("{TITLE_LABEL}={}", t.chars().take(90).collect::<String>()),
        ]);
    }
    out
}

/// How a helper starts on its conversation (`start_helper`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Start<'a> {
    /// It resumes the conversation at once.
    Resume,
    /// It readies all it needs (its agent's program, the agent signed in),
    /// then waits for the word to resume it (`begin`): a move to the chat
    /// (decision 7), readied while the copy it moves from still runs. Not
    /// the conversation's terminal until then (`sessions::view::unbegun`).
    Held,
    /// A fork of it: of the whole conversation (""), or through a point in it.
    Fork(&'a str),
    /// A conversation of its own from the start, its id the agent's to
    /// give (labelled once known): a switch to another agent (`switch_to`),
    /// which isn't a resume of the one it leaves.
    Fresh,
}

/// What a chat's agent runs with, where not the agent's own choice.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct RunsWith {
    model: Option<String>,
    effort: Option<String>,
    /// It runs any tool without asking, as it did where it ran before
    /// (`Agent::trusts_all`).
    trusts_all: bool,
    /// The agent of its own it runs as (Claude Code's `--agent`); None for
    /// none given, and a resumed conversation runs as the one its log says.
    agent_name: Option<String>,
}

/// Starts a helper on `session` in `cwd` on `machine` (in `group` when
/// given), as `start` says: a conversation from a terminal, carried on in
/// Sheepy's chat. `link`: the session's own fork link, when it's a fork (a
/// fork made now links to `session`).
#[allow(clippy::too_many_arguments)] // what places and starts it, each one
async fn start_helper(
    machine: Option<&str>,
    cwd: &str,
    group: Option<&str>,
    agent: Agent,
    session: &str,
    title: Option<&str>,
    start: Start<'_>,
    link: Option<&Link>,
    with: &RunsWith,
) -> Result<(String, String), String> {
    let program = agent_argv(machine, agent).await;
    let key = agentd::new_key();
    // Kept: herdr-core starts it again where it was when it loses it, as
    // the helper says (OSC 7577); an end of its own is final.
    let mut args: Vec<String> = vec![
        "run".into(),
        "--bg".into(),
        "--json".into(),
        "--no-parent".into(),
        "--keep".into(),
    ];
    if !cwd.is_empty() {
        args.extend(["--cwd".into(), cwd.into()]);
    }
    if let Some(m) = machine {
        args.extend(["--on".into(), m.into()]);
    }
    args.extend(name_labels(title, group));
    args.extend(helper_labels(&key, agent));
    match start {
        // A fork is a conversation of its own, its id the agent's to give
        // (labelled once known): linked to the one it's made from.
        Start::Fork(at) => args.extend(
            Link {
                parent: session.into(),
                at: (!at.is_empty()).then(|| at.into()),
            }
            .labels(),
        ),
        // Labelled when it begins (`begin`), once the copy it moves from
        // has ended: till then the conversation runs there, not here.
        Start::Held => args.extend(link.map(Link::labels).unwrap_or_default()),
        Start::Resume => {
            args.extend(["--label".into(), format!("{CONVERSATION_LABEL}={session}")]);
            args.extend(link.map(Link::labels).unwrap_or_default());
        }
        Start::Fresh => {}
    }
    args.push("--".into());
    let fork = match start {
        Start::Fork(at) => Some(at),
        Start::Resume | Start::Held | Start::Fresh => None,
    };
    let fresh = start == Start::Fresh;
    args.extend(agentd::helper_argv(
        &key,
        agent.id(),
        &program[0],
        (!fresh).then_some(session),
        with.model.as_deref(),
        with.effort.as_deref(),
        with.agent_name.as_deref(),
        // A resumed conversation keeps the name in its log; a fork, or a
        // fresh one, has its own.
        if fork.is_some() || fresh { title } else { None },
    ));
    if let Some(at) = fork {
        args.extend(["--fork".into(), "1".into()]);
        if !at.is_empty() {
            args.extend(["--fork-at".into(), at.into()]);
        }
    }
    if with.trusts_all {
        args.extend(["--trust".into(), "1".into()]);
    }
    if start == Start::Held {
        args.extend(agentd::HOLD.map(String::from));
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = hc::run(&refs).await?;
    Ok((
        started(&out, machine, (!cwd.is_empty()).then_some(cwd))?,
        key,
    ))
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
            let dir = home.join(hc::dir_name()).join("images");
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
            Ok(format!("~/{}/images/{name}", hc::dir_name()))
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

/// The first helper whose state says the model a Codex chat's turns run on
/// (sheepy_agent.py VERSION 12). Before it, a Codex helper's state said the
/// model Codex answered with as the thread began (its config's for a new
/// thread, its last turn's for a resumed one), while each turn ran on the
/// model the helper was started with (`--model`), or the one chosen since.
const SAYS_CODEX_MODEL: i64 = 12;

/// Whether a restart of the helper whose last state is `state` must read
/// its `ready` event too (`settings_of`): a Codex helper from before
/// `SAYS_CODEX_MODEL`.
fn needs_ready(state: Option<&Value>, agent: Agent) -> bool {
    agent == Agent::Codex
        && state.and_then(|s| s["version"].as_i64()).unwrap_or(1) < SAYS_CODEX_MODEL
}

/// What a helper ran its agent with, as its last `state` says: its model,
/// effort and agent each only when it's one the agent takes at start. A Codex
/// helper's from before `SAYS_CODEX_MODEL` ran its turns on the model it
/// was started with (`argv`, its terminal's command line) unless one was
/// chosen since: its state's model then differs from the one its `ready`
/// event gave (Codex's own, which the state said until then). Read so, an
/// update's restart goes on with the person's model, not Codex's.
fn settings_of(
    state: Option<&Value>,
    agent: Agent,
    argv: &[String],
    ready: Option<&Value>,
) -> RunsWith {
    let takes =
        |model: Option<&str>, effort: Option<&str>| agent.settings_flags(model, effort).is_ok();
    let said =
        |of: Option<&Value>, field: &str| of.and_then(|h| h[field].as_str()).map(String::from);
    let model = said(state, "model");
    let model =
        if needs_ready(state, agent) && ready.is_none_or(|r| said(Some(r), "model") == model) {
            let started = argv
                .iter()
                .rposition(|a| a == "--model")
                .and_then(|i| argv.get(i + 1))
                .cloned();
            started.or(model)
        } else {
            model
        };
    RunsWith {
        model: model.filter(|m| takes(Some(m), None)),
        effort: said(state, "effort").filter(|e| takes(None, Some(e))),
        trusts_all: state.is_some_and(|h| h["trust"] == true),
        agent_name: said(state, "agent_name").filter(|a| agent.takes_agent(a)),
    }
}

/// A terminal's command line, as herdr-core gives it (`argv`).
fn argv_of(t: &Value) -> Vec<String> {
    t["argv"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

/// `settings_of` the helper of `key`, stopped, its last state `last`, in
/// terminal `t`: its `ready` event read when that's needed (`needs_ready`).
async fn settings_after(
    machine: Option<&str>,
    key: &str,
    agent: Agent,
    t: &Value,
    last: Option<&Value>,
) -> RunsWith {
    let ready = if needs_ready(last, agent) {
        agentd::ready_said(machine, key).await
    } else {
        None
    };
    settings_of(last, agent, &argv_of(t), ready.as_ref())
}

/// Restarts a session's helper on this Sheepy's (an update brought a newer
/// one): the same conversation, folder, group and name, on the model and
/// effort it has (decision 18). Its new address.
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
    let _moving = Moving::start(machine.as_deref(), &session)?;
    let t = helpers_terminal(&address, &key).await?;
    let ended = nothing_else_runs(
        machine.as_deref(),
        &session,
        &own_processes(&t),
        &LEFT_AS_IT_WAS,
        IfServed::Refuse,
    )
    .await?;
    let last = agentd::stop(machine.as_deref(), &key).await?;
    let with = settings_after(machine.as_deref(), &key, kind, &t, last.as_ref()).await;
    remove_if_same(&address, t["created_ms"].as_i64())
        .await
        .map_err(|e| not_closed(&e))?;
    let new = chat_else_terminal(
        &mut timing::Clock::new(),
        machine.as_deref(),
        &cwd,
        group.as_deref(),
        kind,
        &session,
        Chat::Named,
        title,
        &ended,
        &with,
    )
    .await
    .map_err(after_it_ended)?;
    log::info!("restarted {address}'s helper on this Sheepy's: {new}");
    Ok(new)
}

/// What the reconciler acts with (sessions/act.rs): the window's own
/// commands, with their checks that a conversation runs nowhere else on its
/// machine (`open_in`, the look for copies, which looks at every process
/// there, whichever herdr-core started it).
pub(crate) struct Hands;

fn machine_opt(machine: &str) -> Option<String> {
    (!machine.is_empty()).then(|| machine.to_string())
}

impl act::Hands for Hands {
    async fn get(&self, address: &str) -> Result<Option<Value>, String> {
        let machine = hc::machine_of(address).unwrap_or_default();
        let args = ["get", address, "--json"];
        let out = sessions::budget::within(machine, || hc::run(&args)).await?;
        if is_not_found(&out) {
            return Ok(None);
        }
        if !out.ok() {
            return Err(core_error(&out));
        }
        serde_json::from_str(out.stdout.trim())
            .map(Some)
            .map_err(|e| format!("herdr-core's record of its terminal: {e}"))
    }

    async fn label(&self, address: &str, pairs: &[(String, String)]) -> Result<(), String> {
        let mut args = vec!["label".to_string(), address.to_string()];
        args.extend(pairs.iter().map(|(k, v)| format!("{k}={v}")));
        let words: Vec<&str> = args.iter().map(String::as_str).collect();
        let machine = hc::machine_of(address).unwrap_or_default();
        let out = sessions::budget::within(machine, || hc::run(&words)).await?;
        if out.ok() {
            Ok(())
        } else {
            Err(core_error(&out))
        }
    }

    async fn end(&self, address: &str) -> Result<(), String> {
        end_terminal(address).await
    }

    async fn remove(&self, address: &str) -> Result<(), String> {
        let rm = hc::run(&["rm", address]).await?;
        if rm.ok() || is_not_found(&rm) {
            Ok(())
        } else {
            Err(core_error(&rm))
        }
    }

    async fn start(&self, c: &act::Conversation) -> Result<String, String> {
        resume_grouped(
            &mut timing::Clock::new(),
            machine_opt(&c.machine),
            c.cwd.clone(),
            c.agent_session_id.clone(),
            c.title.clone(),
            Some(c.agent.clone()),
            c.grp.as_deref(),
        )
        .await
        .map_err(|e| words_of(&e))
    }

    async fn start_in_terminal(&self, c: &act::Conversation) -> Result<String, String> {
        in_a_terminal(c).await
    }

    async fn runs(&self, c: &act::Conversation) -> Result<act::Runs, String> {
        let on = machine_opt(&c.machine);
        let found = open_in(on.as_deref(), &c.agent_session_id, &[])
            .await
            .map_err(|e| cant_tell(on.as_deref(), &e, &RESUMING))?;
        Ok(if found.open.is_some() {
            act::Runs::InSheepy
        } else if found.copies.elsewhere().is_some() {
            act::Runs::Outside
        } else {
            act::Runs::Nowhere
        })
    }

    async fn helper(&self, machine: &str, key: &str) -> Result<Option<Value>, String> {
        let on = machine_opt(machine);
        let states = sessions::budget::within(machine, || agentd::states(on.as_deref())).await?;
        Ok(states.into_iter().find(|h| h["key"] == key))
    }

    async fn move_helper(&self, s: &sessions::view::Session) -> Result<String, String> {
        agent_restart(
            s.address.clone().ok_or("its terminal isn't known")?,
            s.helper_key.clone().ok_or("it has no helper")?,
            s.agent.clone(),
            s.agent_session_id.clone().ok_or("it has no conversation")?,
            s.cwd.clone(),
            s.title.clone(),
            s.grp.clone(),
        )
        .await
    }
}

/// Who runs the loops on this Sheepy's folder (watch.rs `loops`): the
/// window decides only while no Sheepy acts, and only in the Sheepy that
/// holds the lock (or when none does and none waits for it), so two
/// Sheepys on one home never both decide (decision 13).
#[tauri::command]
fn sessions_acting() -> sessions::watch::Loops {
    hc::sheepy_dir()
        .map(|d| sessions::watch::loops(&d))
        .unwrap_or_default()
}

/// The reconciler as the window shows it: whether it acts, its heartbeat
/// (which Sheepy, since when, its last beat), each machine as its loop
/// last found it (with what's known of its sessions: `reach`, and the
/// violations its last check found), its unfinished actions, each with its
/// session's name (never its id), and every session, each with its
/// machine's `reach`. Nothing waits on herdr-core: what's known now, and
/// the record, read as it is.
#[tauri::command]
fn sessions_state() -> Result<Value, String> {
    sessions_state_of(&sessions::watch::now_known())
}

/// `sessions_state`, from what `known` says.
pub(crate) fn sessions_state_of(known: &sessions::watch::Known) -> Result<Value, String> {
    let path = hc::sheepy_dir().map(|d| d.join("sessions.db"));
    let Some(r) = path
        .filter(|p| p.exists())
        .map(|p| sessions::record::Record::reader(&p))
        .transpose()
        .map_err(|e| e.to_string())?
    else {
        let sessions = sessions::watch::shown(known, &[], &[]);
        return Ok(serde_json::json!({
            "acting": act::acting(), "machines": machines_shown(known, &sessions),
            "sessions": sessions,
        }));
    };
    let archive = r.archived().map_err(|e| e.to_string())?;
    let forks = r.forks().map_err(|e| e.to_string())?;
    let sessions = sessions::watch::shown(known, &archive, &forks);
    let actions: Vec<Value> = r
        .actions()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|a| {
            let name = act::conversation_of(&a).and_then(|c| c.named());
            serde_json::json!({
                "kind": a.kind, "state": a.state, "machine": a.machine,
                "attempts": a.attempts, "retry_at": a.retry_at, "error": a.error,
                "started": a.started, "session": name,
            })
        })
        .collect();
    Ok(serde_json::json!({
        "acting": act::acting(),
        "beat": r.heartbeat().map_err(|e| e.to_string())?,
        "machines": machines_shown(known, &sessions),
        "actions": actions,
        "sessions": sessions,
    }))
}

/// Each machine in `known` as its loop last found it, with what's known
/// of its sessions (`reach`) and its violations, named from `shown` (the
/// sessions `sessions_state` gives).
fn machines_shown(known: &sessions::watch::Known, shown: &[sessions::watch::Shown]) -> Vec<Value> {
    known
        .machines
        .values()
        .map(|m| {
            serde_json::json!({
                "machine": m.name, "state": m.state, "why": m.why, "error": m.error,
                "retry_at": m.retry_at,
                "settled": sessions::decide::settled(m, sessions::record::now_ms()),
                "reach": sessions::watch::reach(known, &m.name),
                "violations": violations_shown(known, &m.name, shown),
            })
        })
        .collect()
}

/// Machine `machine`'s violations, as its last settled pass found them
/// (decision 22), for the window to show under it: each one's kind, and
/// the name of its session (`view::Session::named`), found in `shown` by
/// its conversation. The name is null when the violation names no
/// conversation (`fork_mismatch`), when `shown` doesn't have that session
/// (a `lost` one has left herdr-core's picture and has no archive row), or
/// when it has no name. Never an id or an address (decision 1): `about`
/// stays in the record's `violation` events.
fn violations_shown(
    known: &sessions::watch::Known,
    machine: &str,
    shown: &[sessions::watch::Shown],
) -> Vec<Value> {
    let name_of = |conversation: &str| {
        shown
            .iter()
            .map(|s| &s.session)
            .find(|s| s.machine == machine && s.agent_session_id.as_deref() == Some(conversation))
            .and_then(sessions::view::Session::named)
    };
    known
        .violations
        .get(machine)
        .into_iter()
        .flatten()
        .map(|v| {
            let session = v.conversation.as_deref().and_then(name_of);
            serde_json::json!({"kind": v.kind, "session": session})
        })
        .collect()
}

/// Where a helper writes its events, on its machine: followed like a log.
#[tauri::command]
async fn agent_events(machine: Option<String>, key: String) -> Result<String, String> {
    agentd::events_file(machine.as_deref(), &key).await
}

/// Open in terminal: the helper stops (and the agent with it; the
/// conversation stays in its log), then the same conversation goes on in a
/// terminal of its own, in its folder and group. Its address. Written to
/// the session record's journal while it runs (person.rs): one that
/// stopped the chat and couldn't go on stays in it, for the reconciler to
/// finish in a terminal (act.rs `TO_TERMINAL`).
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
    if !valid_session_id(&session) {
        return Err("not a session".into());
    }
    let c = act::Conversation {
        machine: sessions::view::machine_of(&address).to_string(),
        agent,
        agent_session_id: session,
        cwd,
        title,
        grp: group,
    };
    let doing = person::conversation(act::TO_TERMINAL, &c)?;
    let r = to_terminal(&address, &key, &c).await;
    person::ended(doing, &r, ended_there(&r));
    if let Ok(new) = &r {
        log::info!("moved {address} ({}) to a terminal: {new}", kind.program());
    }
    r
}

/// `agent_to_terminal`'s steps, for conversation `c` in the chat of helper
/// `key` at `address`: once that chat stopped, an error says "It ended".
async fn to_terminal(address: &str, key: &str, c: &act::Conversation) -> Result<String, String> {
    let machine = machine_opt(&c.machine);
    let _moving = Moving::start(machine.as_deref(), &c.agent_session_id)?;
    let t = helpers_terminal(address, key).await?;
    nothing_else_runs(
        machine.as_deref(),
        &c.agent_session_id,
        &own_processes(&t),
        &LEFT_AS_IT_WAS,
        IfServed::Refuse,
    )
    .await?;
    agentd::stop(machine.as_deref(), key).await?;
    remove_if_same(address, t["created_ms"].as_i64())
        .await
        .map_err(|e| not_closed(&e))?;
    in_a_terminal(c).await.map_err(|e| {
        format!(
            "It ended in the chat, but couldn't go on in a terminal. {} The conversation is \
             kept: resume it from Archived (⌘⇧F).",
            sentence(&e)
        )
    })
}

/// Conversation `c` going on in a terminal of its own (its agent's own
/// screen), in its folder and group: the new terminal's address.
async fn in_a_terminal(c: &act::Conversation) -> Result<String, String> {
    let new = resume_in_terminal(
        machine_opt(&c.machine),
        c.cwd.clone(),
        c.agent_session_id.clone(),
        c.title.clone(),
        Some(c.agent.clone()),
    )
    .await?;
    if let Some(g) = c.grp.clone().filter(|g| !g.trim().is_empty()) {
        let _ = set_group(new.clone(), g).await;
    }
    Ok(new)
}

/// Back to Sheepy's chat: the agent in a terminal stops (only if it's still
/// that agent, process `pid` in front there, and the terminal's own
/// program: else what started it, a shell, would end with it), its
/// terminal is closed, then its conversation goes on through a helper, in
/// its folder and group. Its address. Nothing starts unless the terminal is
/// confirmed closed and nothing else runs the conversation there.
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
    let doing = person::conversation(
        act::TAKE_OVER,
        &act::Conversation {
            machine: hc::machine_of(&address).unwrap_or_default().to_string(),
            agent: agent.clone(),
            agent_session_id: session.clone(),
            cwd: cwd.clone(),
            title: title.clone(),
            grp: group.clone(),
        },
    )?;
    let r = from_terminal(address, pid, agent, session, cwd, title, group).await;
    person::ended(doing, &r, ended_there(&r));
    r
}

/// What the agent in front in terminal `t` was started with that isn't kept
/// with its conversation, for it to have where it goes on. In a terminal's
/// first moments there's none in front (`holds`): then its own program says.
fn runs_with_of(t: &Value, agent: Agent) -> RunsWith {
    let words = t["foreground"]["argv"].as_array().or(t["argv"].as_array());
    let words: Vec<&str> = words
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    RunsWith {
        trusts_all: agent.trusts_all(&words),
        ..RunsWith::default()
    }
}

async fn from_terminal(
    address: String,
    pid: u64,
    agent: String,
    session: String,
    cwd: String,
    title: Option<String>,
    group: Option<String>,
) -> Result<String, String> {
    let kind = Agent::parse(Some(&agent))?;
    if pid < 2 || !valid_session_id(&session) {
        return Err("not a session".into());
    }
    let machine = address.split_once('/').map(|(m, _)| m.to_string());
    let _moving = Moving::start(machine.as_deref(), &session)?;
    // The window's pid is from when it last looked: the person may have
    // quit that agent there and started another since.
    let got = hc::run(&["get", &address, "--json"]).await?;
    if !got.ok() && !is_not_found(&got) {
        return Err(format!("couldn't check its terminal: {}", core_error(&got)));
    }
    let t = serde_json::from_str::<Value>(got.stdout.trim()).unwrap_or(Value::Null);
    if !(t["state"] == "live" && t["foreground"]["pid"].as_u64() == Some(pid)) {
        return Err(
            "Its terminal doesn't run that agent any more, so nothing was moved: try again".into(),
        );
    }
    // Its terminal is closed once the agent stops: only when that's the
    // terminal's own program, so nothing else ends with it.
    if t["pid"].as_u64() != Some(pid) || !runs_as_its_program(&t, kind) {
        return Err(runs_under(&t, kind));
    }
    // Before anything ends: a refusal then leaves it running as it was.
    let ended = nothing_else_runs(
        machine.as_deref(),
        &session,
        &own_processes(&t),
        &LEFT_IN_ITS_TERMINAL,
        IfServed::Refuse,
    )
    .await?;
    stop_agent(
        machine.as_deref(),
        pid,
        kind,
        (None, None),
        "quit it in the terminal, then try again",
    )
    .await?;
    remove_terminal(&address)
        .await
        .map_err(|e| not_closed(&e))?;
    let new = chat_else_terminal(
        &mut timing::Clock::new(),
        machine.as_deref(),
        &cwd,
        group.as_deref(),
        kind,
        &session,
        Chat::Named,
        title,
        &ended,
        &runs_with_of(&t, kind),
    )
    .await
    .map_err(after_it_ended)?;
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
    let out = tokio::time::timeout(hc::patience(std::time::Duration::from_secs(45)), run)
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

/// Claude Code asks whether to trust a folder the first time it starts in
/// it. For a session Sheepy started, the person chose the folder: answer Yes.
/// Watches for the question for 30 s, and acts only on that exact menu.
async fn trust_folder(address: String) {
    let until = std::time::Instant::now() + hc::patience(std::time::Duration::from_secs(30));
    while std::time::Instant::now() < until {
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
/// Whether a test build (Sheepy Test) may move the session in `cwd` to its
/// chat. Sheepy Test sees every Claude Code and Codex on the machine, the
/// person's own sessions too (they're outside its herdr-core), and moving
/// one ends it where it runs: so it moves only a session started in a
/// folder of its own, under `.sheepy-test`, here or on the machine.
fn test_build_may_move(test_build: bool, cwd: &str) -> Result<(), String> {
    if !test_build || cwd.split('/').any(|part| part == ".sheepy-test") {
        return Ok(());
    }
    Err("Sheepy Test moves only a session started in a folder under ~/.sheepy-test, so your own sessions are left as they are.".into())
}

/// The settings a test build (Sheepy Test: built with SHEEPY_TEST_BUILD=1,
/// scripts/sheepy-test.sh) runs with, however it's opened: its own folder
/// (`~/.sheepy-test`), its own herdr-core (installed there, a bare binary:
/// a bundled one updates only beside its own home) and core
/// (`HC_SESSION=sheepy-test`), and the reconciler acting, herdr-core
/// updated only when asked. Set whatever the environment says (one opened
/// from a terminal of the real core has its HC_SESSION), so it never
/// reaches the real core or folder. None for any other build.
fn test_build_settings(
    test_build: bool,
    home: Option<&std::path::Path>,
) -> Vec<(&'static str, String)> {
    let Some(home) = home.filter(|_| test_build) else {
        return vec![];
    };
    let hc = home.join(".sheepy-test/bin/herdr-core");
    [
        ("SHEEPY_DIR", ".sheepy-test".to_string()),
        ("SHEEPY_HC", hc.to_string_lossy().into_owned()),
        ("HC_SESSION", "sheepy-test".into()),
        ("SHEEPY_RECONCILE", "1".into()),
        ("SHEEPY_CORE_UPDATE", "ask".into()),
    ]
    .into()
}

pub fn run() {
    let settings = test_build_settings(
        option_env!("SHEEPY_TEST_BUILD") == Some("1"),
        hc::home().as_deref(),
    );
    if !settings.is_empty() {
        // A socket or terminal of another core, from the terminal it was
        // opened in, would take it there instead.
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().starts_with("HC_") {
                // SAFETY: the first thing it does, before any other thread starts.
                unsafe { std::env::remove_var(&k) };
            }
        }
    }
    for (k, v) in settings {
        // SAFETY: as above.
        unsafe { std::env::set_var(k, v) };
    }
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
            sessions::watch::start(cfg!(debug_assertions), app.handle().clone());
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
            saved_sessions,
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
            notify::notify_send,
            notify::notify_delivered,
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
            agent_models,
            claude_agents,
            switch_agent,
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
            sessions_acting,
            sessions_state,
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
        terminal_running("claude", address, state, cwd, labels, status)
    }

    /// `terminal`, whose own program is `program`.
    pub fn terminal_running(
        program: &str,
        address: &str,
        state: &str,
        cwd: &str,
        labels: Value,
        status: Value,
    ) -> Value {
        json!({
            "address": address, "labels": labels, "argv": [program], "cwd": cwd,
            "state": state, "created_ms": 1765000000000u64, "screen": "", "cols": 120,
            "rows": 40, "status": status, "keep": true, "title": "",
            // Its own program's: the agent's, in front.
            "pid": if state == "live" { json!(4242) } else { Value::Null },
            "foreground": if state == "live" {
                json!({ "pid": 4242, "name": program, "argv": [program], "cwd": cwd })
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
    use crate::hc::fake::answer::{Answer, Exec, Kind};
    use crate::hc::fake::{self, Herdr};
    use serde_json::json;

    /// A hidden holder is said as it is: how long it has run when its
    /// state says its start, else when its state last changed (a helper
    /// older than `started`), never "running for"; and when it's working or
    /// waiting on a question, that ending it ends that (`busy`, which the
    /// window asks about first).
    #[test]
    fn a_hidden_holder_says_since_what_and_whether_ending_it_ends_a_turn() {
        let now = 1_700_000_000_000 + 3 * 3_600_000;
        let claim = |started, busy: Option<&str>| crate::agentd::Claim {
            key: "abcd1234abcd".into(),
            pid: 42,
            sure: true,
            since: Some(1_700_000_000_000),
            started,
            busy: busy.map(String::from),
        };
        let said = |c: &crate::agentd::Claim| -> serde_json::Value {
            serde_json::from_str(&super::unseen_error(Some("vps"), c, "", now)).unwrap()
        };
        let idle = said(&claim(true, None));
        assert_eq!(
            idle["error"]["message"],
            "It's open in Sheepy already, but in nothing Sheepy shows: chat helper abcd1234abcd on \
             vps has it, running for 3 hours, with no terminal of its own. End that helper to go on \
             with it here"
        );
        assert_eq!(idle["error"]["holder"]["busy"], serde_json::Value::Null);
        let older = said(&claim(false, None));
        assert!(
            older["error"]["message"]
                .as_str()
                .unwrap()
                .contains("has it, its state last changed 3 hours ago, with no terminal"),
            "{older}"
        );
        let working = said(&claim(true, Some("working")));
        assert!(
            working["error"]["message"].as_str().unwrap().contains(
                "of its own. It's working on a turn now: ending it ends that turn. End that helper"
            ),
            "{working}"
        );
        assert_eq!(working["error"]["holder"]["busy"], "working");
        let waiting = said(&claim(true, Some("waiting")));
        assert!(
            waiting["error"]["message"]
                .as_str()
                .unwrap()
                .contains("It's waiting on a question to you now: ending it drops that question."),
            "{waiting}"
        );
        assert_eq!(waiting["error"]["holder"]["busy"], "waiting");
    }

    #[test]
    fn a_chat_is_waited_for_well_past_the_slowest_start_seen() {
        // Twice the slowest start seen (its derivation: READY_SECS). Both
        // checked as the tests build: a shorter limit doesn't build.
        const { assert!(super::READY_SECS * 1000 >= 2 * super::SLOWEST_START_MS) };
        // And past the helper's own parts at their slowest, measured: its
        // limit on the shell, Python under load, the slowest agent.
        const { assert!(super::READY_SECS * 1000 >= 10_000 + 5_241 + 17_475) };
    }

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

    /// A sign-in error on the screen (t73, Dec 2026): the agent is at its
    /// prompt, and typing is what retries. Sent again with --force when the
    /// reconciler acts; a question never is; and as before when it doesn't.
    #[tokio::test]
    async fn a_send_blocked_by_a_sign_in_error_goes_again_with_force_when_acting() {
        let script = r#"for a in "$@"; do [ "$a" = --force ] && exit 0; done
echo '{"error":{"kind":"blocked","message":"t73 is blocked (auth)","hint":"or --force"}}' >&2; exit 9"#;
        let herdr = Herdr::new(script);
        assert_eq!(
            send_as("t73".into(), "go on".into(), None, true).await,
            Ok(())
        );
        assert_eq!(
            herdr.calls(),
            calls(&[
                &["send", "t73", "go on"],
                &["send", "t73", "go on", "--force"]
            ])
        );
        drop(herdr);
        let herdr = Herdr::new(script);
        assert_eq!(
            send_as("t73".into(), "go on".into(), None, false).await,
            Err("blocked: t73 is blocked (auth)".to_string()),
            "not acting: as before"
        );
        assert_eq!(herdr.calls(), calls(&[&["send", "t73", "go on"]]));
        drop(herdr);
        let herdr = Herdr::answering(&Answer::error(
            Kind::Blocked,
            "t14 is blocked (question)",
            "or --force",
        ));
        assert_eq!(
            send_as("t14".into(), "yes".into(), None, true).await,
            Err("blocked: t14 is blocked (question)".to_string()),
            "a question is never typed into"
        );
        assert_eq!(herdr.calls(), calls(&[&["send", "t14", "yes"]]));
        drop(herdr);
        let herdr = Herdr::answering(&Answer::error(
            Kind::Blocked,
            "t15 is blocked (permission)",
            "or --force",
        ));
        assert!(send_as("t15".into(), "y".into(), None, true).await.is_err());
        assert_eq!(herdr.calls(), calls(&[&["send", "t15", "y"]]));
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

    /// What `list_alone` answered, in words a test compares.
    fn listed(r: Result<crate::hc::Out, super::NotKnown>) -> Result<Vec<String>, String> {
        match r {
            Ok(out) => {
                let v: serde_json::Value = serde_json::from_str(&out.stdout).unwrap();
                assert_eq!(v.get("machines"), None, "only that machine's: {v}");
                Ok(v["terminals"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|t| t["address"].as_str().unwrap().to_string())
                    .collect())
            }
            Err(super::NotKnown::Unanswered(e)) => Err(format!("unanswered: {e}")),
            Err(super::NotKnown::Unreadable(e)) => Err(format!("unreadable: {e}")),
            Err(_) => Err("something else".into()),
        }
    }

    /// herdr-core 0.1.23's answer to `ls --on`: its `ls` has none.
    fn no_ls_on() -> Answer {
        Answer::error(
            Kind::Usage,
            "unexpected argument '--on' found",
            "see `hc --help`",
        )
    }

    /// The call that asks machine `m`'s own herdr-core for its list.
    fn own_list(m: &str) -> Vec<String> {
        [
            "exec",
            "--json",
            "--on",
            m,
            "--timeout",
            &super::OWN_LIST_SECS.to_string(),
            "--",
            "sh",
            "-c",
            super::OWN_LIST,
            "sh",
        ]
        .iter()
        .map(|a| a.to_string())
        .collect()
    }

    #[tokio::test]
    async fn a_machine_is_listed_alone_by_its_own_herdr_core_when_ls_has_no_on() {
        // As herdr-core 0.1.23 answers on the machine: its own terminals,
        // and those of a machine it has itself, which aren't its.
        let own = json!({
            "hidden_finished": 2,
            "machines": [{"name": "far", "state": "connected"}],
            "terminals": [
                {"address": "t1", "agent": "claude", "cwd": "/srv/shop", "state": "live", "turn": 3},
                {"address": "t4", "agent": "sh", "cwd": "/srv/shop", "state": "live", "turn": 0},
                {"address": "far/t2", "agent": "claude", "cwd": "/srv", "state": "live", "turn": 1},
            ],
        });
        let herdr = Herdr::new(&format!(
            r#"case "$1" in ls) {} ;; exec) {} ;; esac"#,
            no_ls_on().script(),
            Exec::exited(0, &format!("{own}\n"), "").answer().script()
        ));
        assert_eq!(
            listed(super::list_alone(Some("vps")).await),
            Ok(vec!["vps/t1".to_string(), "vps/t4".to_string()])
        );
        let mut want = calls(&[&["ls", "--json", "--on", "vps"]]);
        want.push(own_list("vps"));
        assert_eq!(herdr.calls(), want);
    }

    #[tokio::test]
    async fn a_herdr_core_whose_ls_takes_on_is_asked_with_it_alone() {
        let there = json!({"hidden_finished": 0, "terminals": [
            {"address": "vps/t1", "agent": "claude", "cwd": "/srv/shop", "state": "live", "turn": 3},
        ]});
        let herdr = Herdr::answering(&Answer::ok(&there));
        assert_eq!(
            listed(super::list_alone(Some("vps")).await),
            Ok(vec!["vps/t1".to_string()])
        );
        assert_eq!(herdr.calls(), calls(&[&["ls", "--json", "--on", "vps"]]));
        // This computer: the plain list.
        assert_eq!(
            listed(super::list_alone(None).await),
            Ok(vec!["vps/t1".to_string()])
        );
        assert_eq!(herdr.calls()[1], ["ls", "--json"]);
    }

    #[tokio::test]
    async fn a_machine_that_cant_be_listed_alone_says_why() {
        let ask = |exec: String| {
            Herdr::new(&format!(
                r#"case "$1" in ls) {} ;; exec) {exec} ;; esac"#,
                no_ls_on().script()
            ))
        };
        // The machine didn't answer: once it does, try again.
        let gone = ask(fake::unreachable_answer()
            .script()
            .replace("MACHINE", "vps"));
        assert_eq!(
            listed(super::list_alone(Some("vps")).await),
            Err("unanswered: vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused".into())
        );
        drop(gone);
        // Its herdr-core speaks another generation: an update mends it.
        let old = ask(Answer::error(
            Kind::NeedsUpdate,
            "vps runs herdr-core 0.1.9",
            "hc machine update vps",
        )
        .script());
        assert_eq!(
            listed(super::list_alone(Some("vps")).await),
            Err("unreadable: vps runs herdr-core 0.1.9".into())
        );
        drop(old);
        // No herdr-core there to ask.
        let bare = ask(Exec::exited(
            127,
            "",
            "sh: 1: exec: /home/me/.local/bin/herdr-core: not found\n",
        )
        .answer()
        .script());
        assert_eq!(
            listed(super::list_alone(Some("vps")).await),
            Err("unreadable: herdr-core isn't on vps's PATH or in ~/.local/bin there".into())
        );
        drop(bare);
        // It answered, but not a list.
        for odd in ["not json\n", "{\"terminals\": 3}\n"] {
            let _odd = ask(Exec::exited(0, odd, "").answer().script());
            assert_eq!(
                listed(super::list_alone(Some("vps")).await),
                Err("unreadable: vps's list of terminals couldn't be read".into()),
                "{odd}"
            );
        }
        // Its hc failed with an error of its own.
        let _failed = ask(
            Exec::exited(5, "", "{\"error\":{\"hint\":\"\",\"kind\":\"unavailable\",\"message\":\"the core is starting\"}}\n")
                .answer()
                .script(),
        );
        assert_eq!(
            listed(super::list_alone(Some("vps")).await),
            Err("unanswered: the core is starting".into())
        );
    }

    #[tokio::test]
    async fn only_ls_saying_it_has_no_on_falls_back() {
        // Any other error of `ls --on` is the machine's: no exec.
        let mut gone = fake::unreachable_answer();
        gone.stderr = gone.stderr.replace("MACHINE", "vps");
        let herdr = Herdr::answering(&gone);
        assert!(matches!(
            super::list_alone(Some("vps")).await,
            Err(super::NotKnown::Unanswered(_))
        ));
        assert_eq!(herdr.calls(), calls(&[&["ls", "--json", "--on", "vps"]]));
        // Another usage error isn't that one, nor another error that
        // names `--on`.
        assert!(!super::no_ls_on(
            &Answer::error(Kind::Usage, "unexpected argument '--all' found", "").out()
        ));
        assert!(!super::no_ls_on(
            &Answer::error(Kind::MachineUnknown, "no machine 'vps' for '--on'", "").out()
        ));
        assert!(super::no_ls_on(&no_ls_on().out()));
    }

    #[tokio::test]
    async fn this_computer_that_cant_be_listed_says_why() {
        let _herdr = Herdr::answering(&Answer::error(
            Kind::Unavailable,
            "the core is starting",
            "",
        ));
        assert_eq!(
            listed(super::list_alone(None).await),
            Err("unanswered: the core is starting".into())
        );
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

    /// The close of `address`, as `closes` answers it: kill (which
    /// answers it finished, so it isn't looked at again), rm.
    fn closing(address: &str) -> Vec<Vec<String>> {
        vec![argv(&["kill", address]), argv(&["rm", address])]
    }

    /// The labels of sx/t3 for move `mv`: a chat's (helper abc12345) for
    /// a chat's moves, else none.
    fn chats_labels(mv: &str) -> Value {
        match mv {
            "helper restart" | "to a terminal" => labels(&[(agentd::KEY_LABEL, "abc12345")]),
            _ => labels(&[]),
        }
    }

    /// `closing`, of a chat's terminal checked to be the one that was
    /// there before (`remove_if_same`).
    fn closing_checked(address: &str) -> Vec<Vec<String>> {
        let mut calls = vec![argv(&["get", address, "--json"])];
        calls.extend(closing(address));
        calls
    }

    /// RUNNING_WITH's own words: it reads which helpers run a conversation.
    const FINDS_ITS_HELPER: &str = r#"*"continue ;; esac"*"#;

    /// RESUMERS' own words: it lists which processes run a conversation.
    /// Before `FINDS_ITS_HELPER`, whose words it has too.
    const FINDS_PROCESSES: &str = r#"*"|| exit 3"*"#;

    /// No process on a machine runs a conversation: RESUMERS lists none.
    fn no_process_runs_it() -> (&'static str, String) {
        (FINDS_PROCESSES, Exec::exited(0, "", "").answer().script())
    }

    /// `nothing_open`, but for the process taken over: `pid`, `agent`
    /// resuming `session` (`only_it_runs`).
    fn nothing_open_but(pid: u64, agent: Agent, session: &str) -> Vec<(&'static str, String)> {
        let mut cases = vec![only_it_runs(pid, agent, session)];
        cases.extend(nothing_open());
        cases
    }

    /// The look on a machine where process `pid` (of account 7, started
    /// at 500) is `agent` resuming `session` (Codex with it loaded), and
    /// nothing else runs it: what a take-over checks before it ends it.
    fn only_it_runs(pid: u64, agent: Agent, session: &str) -> (&'static str, String) {
        let (program, resume, log) = match agent {
            Agent::Claude => ("claude", "--resume", String::new()),
            Agent::Codex => (
                "codex",
                "resume",
                format!("F {pid} /h/.codex/thread-writer-locks/{session}.lock\n"),
            ),
            Agent::Kiro => ("kiro-cli", "--resume-id", format!("K {pid} {session}\n")),
        };
        let listing = format!(
            "U 7\n{}A {pid} 7 {program}\x1f{resume}\x1f{session}\n{log}",
            stat_line(pid, 1, program, 500)
        );
        (
            FINDS_PROCESSES,
            Exec::exited(0, &listing, "").answer().script(),
        )
    }

    /// Nothing has a conversation open on a machine: `ls --json` lists no
    /// terminals there (cli/output.rs:147-160), no helper runs it, and no
    /// process.
    fn nothing_open() -> Vec<(&'static str, String)> {
        vec![
            (
                r#""ls "*"#,
                Answer::ok(&json!({ "hidden_finished": 0, "terminals": [] })).script(),
            ),
            no_process_runs_it(),
            (FINDS_ITS_HELPER, Exec::exited(0, "", "").answer().script()),
        ]
    }

    /// The look on `machine` for a process that runs `session` (RESUMERS),
    /// with every process's parent and those named when some are
    /// `left_out`.
    fn looking_for_processes(machine: &str, session: &str, left_out: &[u64]) -> Vec<String> {
        let named: Vec<String> = left_out.iter().map(u64::to_string).collect();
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
            RESUMERS,
            "sh",
            session,
            if left_out.is_empty() { "" } else { "tree" },
            &named.join(" "),
        ])
    }

    /// The look whether `session` is open on `machine` (open_in): the
    /// machine's terminals, its helpers' states and its processes, some
    /// `left_out` (a take-over's).
    fn looking_open(machine: &str, session: &str, left_out: &[u64]) -> Vec<Vec<String>> {
        vec![
            argv(&["ls", "--json", "--on", machine]),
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
                agentd::RUNNING_WITH,
                "sh",
                session,
            ]),
            looking_for_processes(machine, session, left_out),
        ]
    }

    /// The look again just before a take-over of Codex conversation
    /// `session` (process `pid` on `machine`) ends the copy
    /// (`still_as_it_was`): its processes and its log's last turn, at once,
    /// at `at` in `got`. Checked, then taken out of `got`.
    fn looked_again(got: &mut Vec<Vec<String>>, at: usize, machine: &str, session: &str, pid: u64) {
        let again = [
            looking_for_processes(machine, session, &[pid]),
            reading_turn(machine, session),
        ];
        assert_eq!(
            at_once(&got[at..at + 2]),
            at_once(&again),
            "it looked again before ending it"
        );
        got.drain(at..at + 2);
    }

    /// `calls` in one order: calls made at once come in none.
    fn at_once(calls: &[Vec<String>]) -> Vec<Vec<String>> {
        let mut calls = calls.to_vec();
        calls.sort();
        calls
    }

    /// A take-over's checks before it ends anything (can_take_over), made
    /// at once: whether it's open in Sheepy, its folder, its program.
    fn take_over_checks(
        machine: &str,
        session: &str,
        cwd: &str,
        program: &str,
        pid: u64,
    ) -> Vec<Vec<String>> {
        let mut checks = looking_open(machine, session, &[pid]);
        checks.push(checking(machine, cwd));
        checks.push(look_for(machine, program));
        if program == "codex" {
            checks.push(reading_turn(machine, session));
        }
        at_once(&checks)
    }

    /// Codex's `doing` script's own words: it reads its last turn.
    const READS_A_TURN: &str = r#"*"rollout-"*"#;

    /// Its answer for a conversation whose last turn is over.
    fn no_turn_runs() -> (&'static str, String) {
        (READS_A_TURN, Exec::exited(0, "", "").answer().script())
    }

    /// The read of Codex conversation `session`'s last turn on `machine`.
    fn reading_turn(machine: &str, session: &str) -> Vec<String> {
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
            Agent::Codex.doing().unwrap(),
            "sh",
            session,
        ])
    }

    /// A chat readied for a move (`Start::Held`), as its helper answers:
    /// "held" until a command comes to its inbox (exec -i: begin), then
    /// `then`; and herdr-core taking the label that begins it.
    fn holds_then(then: &str) -> Vec<(&'static str, String)> {
        vec![
            (
                r#""exec -i "*"#,
                format!(
                    r#"touch "$HERDR_STAND_IN/begun"; {}"#,
                    Exec::exited(0, "", "").raw().script()
                ),
            ),
            (
                READS_A_HELPERS_STATE,
                format!(
                    r#"if [ -e "$HERDR_STAND_IN/begun" ]; then {then}; else {}; fi"#,
                    helper_said("held", "")
                ),
            ),
            (r#""label "*"#, Answer::ok(&json!({})).script()),
        ]
    }

    /// The `run` that readies helper `key`'s chat on `machine` for a move
    /// of `session` (`Start::Held`): not labelled with the conversation
    /// yet, and held.
    fn held_start(
        machine: &str,
        cwd: &str,
        key: &str,
        agent: &str,
        program: &str,
        session: &str,
    ) -> Vec<String> {
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            cwd,
            "--on",
            machine,
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            &format!("sheepy.agent={agent}"),
            "--",
        ]);
        run.extend(agentd::helper_argv(
            key,
            agent,
            program,
            Some(session),
            None,
            None,
            None,
            None,
        ));
        run.extend(agentd::HOLD.map(String::from));
        run
    }

    /// How held chat `key` in `address` begins on `session`: labelled with
    /// it, then told to (its command `sent`, as it was named).
    fn beginning(
        machine: &str,
        address: &str,
        session: &str,
        key: &str,
        sent: &[String],
    ) -> Vec<Vec<String>> {
        vec![
            argv(&["label", address, &format!("{CONVERSATION_LABEL}={session}")]),
            argv(&[
                "exec",
                "-i",
                "--on",
                machine,
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                agentd::SEND,
                "sh",
                key,
                sent.last().expect("a command's name"),
            ]),
        ]
    }

    /// The `--label` that ties a terminal to conversation `session`.
    fn session_label(session: &str) -> Vec<String> {
        argv(&["--label", &format!("{CONVERSATION_LABEL}={session}")])
    }

    /// keep, kill and rm as herdr-core answers them, and get: live until
    /// it's killed, then finished.
    fn closes(address: &str, cwd: &str, labels_: Value) -> Vec<(&'static str, String)> {
        closes_running("claude", address, cwd, labels_)
    }

    /// `closes`, for a terminal whose own program is `program`.
    fn closes_running(
        program: &str,
        address: &str,
        cwd: &str,
        labels_: Value,
    ) -> Vec<(&'static str, String)> {
        let terminal = |state, status| {
            answers::terminal_running(program, address, state, cwd, labels_.clone(), status)
        };
        let (live, finished) = (
            terminal("live", working()),
            terminal("finished", Value::Null),
        );
        vec![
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
                &["kill", "t1"],
                &["get", "t1", "--json"],
                &["get", "t1", "--json"],
                &["rm", "t1"]
            ])
        );
    }

    #[tokio::test]
    async fn closing_a_session_thats_gone_already_is_done() {
        // kill's "no terminal" says it's gone: nothing to remove.
        let herdr = Herdr::answering(&answers::not_found("t1"));
        assert_eq!(close_session("t1".into()).await, Ok(()));
        assert_eq!(herdr.calls(), calls(&[&["kill", "t1"]]));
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

    /// Its labels go with it: what places it in Herdr, and Sheepy's own
    /// that say what the session is (its name, group and fork link). Its
    /// conversation's is written afresh, as today's label (the one Sheepy
    /// wrote before isn't carried).
    #[tokio::test]
    async fn a_restart_resumes_the_conversation_in_its_folder_with_its_labels() {
        let placed = labels(&[
            ("sheepy.group", "Shop"),
            ("sheepy.title", "Brie"),
            ("sheepy.forked_from", "0f1e2d3c"),
            ("sheepy.forked_at", "m7"),
            ("sheepy.session", CLAUDE_SESSION),
            ("where", "Resumed / Brie"),
            ("herdr.window", "2"),
        ]);
        let mut cases = closes("rs/t1", "/srv/shop", placed);
        cases.push(no_process_runs_it());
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
            "sheepy.forked_at=m7",
            "--label",
            "sheepy.forked_from=0f1e2d3c",
            "--label",
            "sheepy.group=Shop",
            "--label",
            "sheepy.title=Brie",
            "--label",
            "where=Resumed / Brie",
        ]);
        run.extend(session_label(CLAUDE_SESSION));
        run.push("--".into());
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
        // Before anything ends.
        expected.push(looking_for_processes("rs", CLAUDE_SESSION, &[4242]));
        expected.extend(closing("rs/t1"));
        expected.push(look_for("rs", "claude"));
        expected.push(run);
        assert_eq!(herdr.calls(), expected);
        assert_eq!(names(&clock), ["look", "close", "start"]);
    }

    /// A session in Sheepy's chat restarts in its chat, through a new
    /// helper, whoever decides (decision 18): never typed into a plain
    /// terminal. The effort asked for, and the model it ran with.
    #[tokio::test]
    async fn a_restart_in_sheepys_chat_starts_a_new_helper_on_its_conversation() {
        let mut cases = closes(
            "rs/t1",
            "/srv/shop",
            labels(&[
                ("sheepy.group", "Shop"),
                ("sheepy.title", "Brie"),
                ("sheepy.helper", "abc12345"),
                ("sheepy.agent_session_id", CLAUDE_SESSION),
            ]),
        );
        cases.extend(helper_stops_with(
            "abc12345",
            r#", "model": "claude-opus-5-5", "effort": "low""#,
        ));
        cases.extend([
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("rs/t5")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let herdr = core_answering(&cases);
        let new = restart_timed(
            &mut timing::Clock::new(),
            "rs/t1".into(),
            CLAUDE_LOG.into(),
            None,
            Some("high".into()),
        )
        .await;
        assert_eq!(new, Ok("rs/t5".to_string()));
        let got = herdr.calls();
        let stop = got
            .iter()
            .position(|c| c[..2] == ["exec", "-i"])
            .expect("its helper was told to stop");
        assert_eq!(herdr.stdin(stop).unwrap(), br#"{"c":"stop"}"#);
        let runs: Vec<&Vec<String>> = got.iter().filter(|c| c[0] == "run").collect();
        assert_eq!(runs.len(), 1, "one start: {got:?}");
        let key = helper_key(&got);
        assert_ne!(key, "abc12345", "a new helper, with a key of its own");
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
            "sheepy.group=Shop",
            "--label",
            "sheepy.title=Brie",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
        ]);
        run.extend(session_label(CLAUDE_SESSION));
        run.push("--".into());
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            Some("claude-opus-5-5"),
            Some("high"),
            None,
            None,
        ));
        assert_eq!(runs[0], &run);
    }

    /// The agent it ran as goes on with it, as its model and effort do:
    /// its helper's last state says which (before its first message its
    /// log has none to say it).
    #[tokio::test]
    async fn a_restart_in_sheepys_chat_keeps_the_claude_code_agent_it_runs_as() {
        let mut cases = closes(
            "rg/t1",
            "/srv/shop",
            labels(&[
                ("sheepy.helper", "abc12345"),
                ("sheepy.agent_session_id", CLAUDE_SESSION),
            ]),
        );
        cases.extend(helper_stops_with(
            "abc12345",
            r#", "effort": "low", "agent_name": "shop:oncall""#,
        ));
        cases.extend([
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("rg/t5")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let herdr = core_answering(&cases);
        let new = restart_timed(
            &mut timing::Clock::new(),
            "rg/t1".into(),
            CLAUDE_LOG.into(),
            Some("opus".into()),
            None,
        )
        .await;
        assert_eq!(new, Ok("rg/t5".to_string()));
        let got = herdr.calls();
        let run = got.iter().find(|c| c[0] == "run").expect("started");
        let key = helper_key(&got);
        let mut want = agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            Some("opus"),
            Some("low"),
            Some("shop:oncall"),
            None,
        );
        want.reverse();
        let mut tail = run.clone();
        tail.reverse();
        assert_eq!(
            tail[..want.len()],
            want[..],
            "the model asked for, its effort and agent"
        );
    }

    /// agents.py's handoff, as the stand-in answers it (its text is
    /// agents.py's own, tested in test/handoff.test.js).
    const READS_THE_HANDOFF: &str = r#"*" handoff /"*"#;
    const HANDED_OFF: &str = "<sheepy-handoff from=\"0412402d-2239-43de-b2a4-2e360538da88\" was=\"reviewer\" to=\"oncall\" end=\"900\">\nYou: fix the build\n</sheepy-handoff>";

    /// The stand-in for a switch of sw/t1 (helper abc12345, idle as
    /// `reviewer` on CLAUDE_SESSION, `more` in its state too): at the first
    /// look at the helpers, as `first` says; after, exited.
    fn switching(first: &str, more: &str) -> Vec<(&'static str, String)> {
        let state = |state: &str| {
            let line = format!(
                r#"abc12345	{{"agent": "claude", "state": "{state}", "session": "{CLAUDE_SESSION}", "log": "{CLAUDE_LOG}", "model": "claude-opus-5-5", "effort": "high", "agent_name": "reviewer", "pid": 4242, "version": 7{more}}}"#
            );
            Exec::exited(0, &format!("{line}\n"), "").answer().script()
        };
        let said = json!({ "text": HANDED_OFF, "messages": 1, "left_out": 0, "end": 900 });
        let mut cases = vec![
            (
                READS_THE_HANDOFF,
                Exec::exited(0, &said.to_string(), "").answer().script(),
            ),
            (r#""exec -i "*"#, Exec::exited(0, "", "").raw().script()),
            (
                READS_STATES,
                format!(
                    r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {}; else touch "$HERDR_STAND_IN/looked"; {}; fi"#,
                    state("exited"),
                    state(first)
                ),
            ),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("sw/t5")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ];
        cases.extend(closes(
            "sw/t1",
            "/srv/shop",
            labels(&[
                (agentd::KEY_LABEL, "abc12345"),
                (agentd::AGENT_LABEL, "claude"),
                (GROUP_LABEL, "Shop"),
                (TITLE_LABEL, "Brie"),
                (CONVERSATION_LABEL, CLAUDE_SESSION),
            ]),
        ));
        cases
    }

    /// A switch to another agent is a fresh conversation as that agent
    /// (never `--resume` with `--agent`: that keeps the old agent's system
    /// prompt), in the same folder, group and name, on the model and
    /// effort it had, whose first message is the conversation so far. Only
    /// then does the old one end: stopped, then closed (archived as
    /// switched, person.rs), its log left where it is.
    #[tokio::test]
    async fn a_switch_to_another_agent_starts_a_fresh_session_as_it_handed_the_conversation() {
        let herdr = core_answering(&switching("idle", ""));
        let new = switch_to("sw/t1", "abc12345", Some(" oncall ".into())).await;
        assert_eq!(new, Ok("sw/t5".to_string()));
        let got = herdr.calls();
        let runs: Vec<&Vec<String>> = got.iter().filter(|c| c[0] == "run").collect();
        assert_eq!(runs.len(), 1, "one start: {got:?}");
        let key = helper_key(&got);
        assert_ne!(key, "abc12345");
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "sw",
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
            None,
            Some("claude-opus-5-5"),
            Some("high"),
            Some("oncall"),
            Some("Brie"),
        ));
        assert_eq!(
            runs[0], &run,
            "not labelled with, nor resuming, the old conversation"
        );
        assert!(
            !runs[0]
                .iter()
                .any(|a| a == "--resume" || a.contains(CLAUDE_SESSION))
        );
        // The handoff read from its log, as the agent it ran as.
        let read = got
            .iter()
            .find(|c| c.iter().any(|a| a == "handoff"))
            .expect("the conversation was read");
        assert_eq!(
            read[read.len() - 5..],
            ["handoff", CLAUDE_LOG, CLAUDE_SESSION, "reviewer", "oncall"]
        );
        // Its first message to the new one, then the old one's stop.
        let inbox: Vec<usize> = (0..got.len())
            .filter(|&i| got[i][..2] == ["exec", "-i"])
            .collect();
        assert_eq!(inbox.len(), 2, "{got:?}");
        assert!(
            got[inbox[0]].iter().any(|a| a.contains(&key)),
            "to the new helper"
        );
        let sent: Value = serde_json::from_slice(&herdr.stdin(inbox[0]).unwrap()).unwrap();
        assert_eq!(sent, json!({ "c": "send", "text": HANDED_OFF }));
        assert!(
            got[inbox[1]].iter().any(|a| a.contains("abc12345")),
            "then the old one"
        );
        assert_eq!(herdr.stdin(inbox[1]).unwrap(), br#"{"c":"stop"}"#);
        let start = got.iter().position(|c| c[0] == "run").unwrap();
        let kill = got
            .iter()
            .position(|c| c[..2] == ["kill", "sw/t1"])
            .expect("closed");
        assert!(start < inbox[0] && inbox[0] < inbox[1] && inbox[1] < kill);
        assert!(got.iter().any(|c| c[..2] == ["rm", "sw/t1"]));
        // Nothing of the old conversation is deleted: no command Sheepy runs
        // there removes a file (the helper's own source, which `run` carries,
        // is the helper's, and cleans up its own folder).
        assert!(
            !got.iter()
                .filter(|c| c[0] != "run")
                .any(|c| c.iter().any(|a| a.contains("rm -") || a.contains("unlink"))),
            "nothing deleted"
        );
    }

    /// No agent asked for: Claude Code on its own (no --agent at all).
    #[tokio::test]
    async fn a_switch_to_no_agent_starts_claude_code_on_its_own() {
        let herdr = core_answering(&switching("idle", ""));
        assert_eq!(
            switch_to("sw/t1", "abc12345", Some("".into())).await,
            Ok("sw/t5".into())
        );
        let got = herdr.calls();
        let run = got.iter().find(|c| c[0] == "run").unwrap();
        assert!(
            !run.iter().any(|a| a == "--agent" || a == "--resume"),
            "{run:?}"
        );
    }

    /// While it works, waits on a question, runs something in the
    /// background or has messages queued, nothing is switched: nothing
    /// starts, nothing is read or stopped, and it says why.
    #[tokio::test]
    async fn a_session_thats_busy_isnt_switched() {
        for (state, more, why) in [
            ("working", "", SWITCH_WORKING),
            ("waiting", "", SWITCH_WAITING),
            ("idle", r#", "asks": [{"id": 1}]"#, SWITCH_WAITING),
            (
                "idle",
                r#", "queued": 2"#,
                "Messages to it are still waiting: switch once it has answered them.",
            ),
            (
                "idle",
                r#", "background": [{"id": "b1"}]"#,
                "Something it started still runs in the background: switch once that's finished.",
            ),
            (
                "starting",
                "",
                "It's still starting: switch once it's ready.",
            ),
        ] {
            let herdr = core_answering(&switching(state, more));
            assert_eq!(
                switch_to("sw/t1", "abc12345", Some("oncall".into())).await,
                Err(why.to_string()),
                "{state} {more}"
            );
            let got = herdr.calls();
            assert!(
                got.iter().all(|c| c[0] != "run"
                    && c[0] != "kill"
                    && c[..2] != ["exec", "-i"]
                    && !c.iter().any(|a| a == "handoff")),
                "{state} {more}: {got:?}"
            );
        }
    }

    /// The same agent, a name that isn't one, or a session that isn't
    /// Claude Code's: refused before anything starts.
    #[tokio::test]
    async fn a_switch_to_the_same_agent_or_a_bad_name_does_nothing() {
        let herdr = core_answering(&switching("idle", ""));
        assert_eq!(
            switch_to("sw/t1", "abc12345", Some("reviewer".into())).await,
            Err("It runs as reviewer already.".into())
        );
        assert_eq!(
            switch_to("sw/t1", "abc12345", Some("../x".into())).await,
            Err("not an agent's name: ../x".into())
        );
        assert!(
            herdr
                .calls()
                .iter()
                .all(|c| c[0] != "run" && c[0] != "kill")
        );
    }

    /// A new session that doesn't take messages is removed, and the one
    /// it would replace goes on: nothing of it stopped or closed.
    #[tokio::test]
    async fn a_switch_whose_new_session_doesnt_start_leaves_the_old_one_running() {
        let mut cases = switching("idle", "");
        cases.retain(|(p, _)| *p != READS_A_HELPERS_STATE);
        cases.insert(
            0,
            (
                READS_A_HELPERS_STATE,
                helper_said("exited", r#", "error": "Claude Code didn't start""#),
            ),
        );
        let herdr = core_answering(&cases);
        let r = switch_to("sw/t1", "abc12345", Some("oncall".into())).await;
        assert!(
            r.as_ref()
                .is_err_and(|e| e.ends_with("This session goes on as it was.")),
            "{r:?}"
        );
        let got = herdr.calls();
        assert!(
            got.iter().any(|c| c[..2] == ["kill", "sw/t5"]),
            "the new one removed: {got:?}"
        );
        assert!(
            !got.iter().any(|c| c[..2] == ["kill", "sw/t1"]),
            "the old one left running"
        );
        assert!(
            !got.iter().any(|c| c[..2] == ["exec", "-i"]),
            "nothing sent, nothing stopped"
        );
    }

    /// Moved to this Sheepy's helper (an update), on the agent it ran as.
    #[tokio::test]
    async fn a_helper_restarted_on_this_sheepys_keeps_its_claude_code_agent() {
        let mut cases = helper_stops_with("abc12345", r#", "agent_name": "reviewer""#);
        cases.extend(closes(
            "rh/t3",
            "/srv/shop",
            labels(&[(agentd::KEY_LABEL, "abc12345")]),
        ));
        cases.extend([
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("rh/t6")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let herdr = core_answering(&cases);
        let new = agent_restart(
            "rh/t3".into(),
            "abc12345".into(),
            "claude".into(),
            CLAUDE_SESSION.into(),
            "/srv/shop".into(),
            None,
            None,
        )
        .await;
        assert_eq!(new, Ok("rh/t6".to_string()));
        let got = herdr.calls();
        let run = got.iter().find(|c| c[0] == "run").expect("started");
        assert!(
            run.windows(2).any(|w| w == ["--agent", "reviewer"]),
            "{run:?}"
        );
    }

    /// Resumed after it ended, its chat that can't start because its agent
    /// is gone isn't replaced by a terminal running Claude Code as no agent.
    #[tokio::test]
    async fn a_conversation_whose_agent_is_gone_isnt_resumed_in_a_terminal_without_it() {
        let herdr = core_answering(&[
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("rz/t5")),
            (
                READS_A_HELPERS_STATE,
                helper_said(
                    "exited",
                    r#", "error": "Claude Code has no agent", "agent_missing": "oncall""#,
                ),
            ),
            (r#""kill "*"#, Answer::ok(&json!({})).script()),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"rz/t5"})).script(),
            ),
        ]);
        let r = chat_else_terminal(
            &mut timing::Clock::new(),
            Some("rz"),
            "/srv/shop",
            None,
            Agent::Claude,
            CLAUDE_SESSION,
            Chat::Unnamed,
            Some("Brie".into()),
            &[],
            &RunsWith::default(),
        )
        .await;
        assert!(
            matches!(&r, Err(NotStarted::Failed(e)) if *e == agent_gone_text("oncall", Some("rz"))),
            "said plainly"
        );
        let got = herdr.calls();
        assert_eq!(
            got.iter().filter(|c| c[0] == "run").count(),
            1,
            "no terminal: {got:?}"
        );
        let run = got.iter().find(|c| c[0] == "run").unwrap();
        assert!(
            !run.iter().any(|w| w == "--agent"),
            "the helper finds its agent in its log"
        );
    }

    #[tokio::test]
    async fn a_codex_restart_takes_codexs_flags_and_its_resume() {
        let mut cases = closes_running("codex", "rx/t1", "/srv/api", labels(&[]));
        cases.push(no_process_runs_it());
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
            "--label",
            "sheepy.agent_session_id=01a23391-ddb5-7183-a25d-c6052d8c7d86",
            "--",
            "/home/me/.local/bin/codex",
            "resume",
            "01a23391-ddb5-7183-a25d-c6052d8c7d86",
            "-c",
            "model_reasoning_effort=xhigh",
        ]);
        assert_eq!(herdr.calls().last(), Some(&run));
    }

    /// Terminal `address`, whose own program `argv` (process 4200) runs
    /// Claude Code (process 4242) in front.
    fn agent_under(address: &str, argv: &[&str]) -> Value {
        let mut t = answers::terminal(address, "live", "/srv/shop", labels(&[]), working());
        t["argv"] = json!(argv);
        t["pid"] = json!(4200);
        t
    }

    /// A restart or a move back to Sheepy's chat ends a terminal only where
    /// the agent is its own program: under a shell or another program, the
    /// person reads how to quit it there, and nothing is ended or started.
    #[tokio::test]
    async fn an_agent_under_another_program_is_left_as_it_is() {
        for (argv, under) in [
            (&["/bin/zsh", "-l"][..], "in a shell"),
            (&["tmux", "new"][..], "under tmux"),
            (&[][..], "under another program"),
        ] {
            let herdr = core_answering(&[(
                r#""get "*"#,
                Answer::ok(&agent_under("sh/t1", argv)).script(),
            )]);
            let refused = Err(format!(
                "Claude Code runs {under} in its terminal: quit it there (/exit), then resume it from Archived (⌘⇧F)."
            ));
            let restarted = restart_timed(
                &mut timing::Clock::new(),
                "sh/t1".into(),
                CLAUDE_LOG.into(),
                None,
                None,
            )
            .await;
            assert_eq!(restarted, refused, "restart {argv:?}");
            let back = agent_from_terminal(
                "sh/t1".into(),
                4242,
                "claude".into(),
                CLAUDE_SESSION.into(),
                "/srv/shop".into(),
                None,
                None,
            )
            .await;
            assert_eq!(back, refused, "back to the chat {argv:?}");
            assert_eq!(
                herdr.calls(),
                calls(&[&["get", "sh/t1", "--json"], &["get", "sh/t1", "--json"]]),
                "only looked: {argv:?}"
            );
        }
        // Its own program is an agent too, but not the one in front: both
        // quit; or one that hasn't started yet (no pid).
        for (outer, said) in [
            (
                "claude",
                "Claude Code runs inside another Claude Code in its terminal: quit both there (/exit), then resume it from Archived (⌘⇧F).",
            ),
            (
                "codex",
                "Claude Code runs inside another Codex in its terminal: quit both there (/exit, then /quit), then resume it from Archived (⌘⇧F).",
            ),
        ] {
            let _herdr = core_answering(&[(
                r#""get "*"#,
                Answer::ok(&agent_under("sh/t1", &[outer])).script(),
            )]);
            let back = agent_from_terminal(
                "sh/t1".into(),
                4242,
                "claude".into(),
                CLAUDE_SESSION.into(),
                "/srv/shop".into(),
                None,
                None,
            )
            .await;
            assert_eq!(back, Err(said.into()), "{outer}");
        }
        let mut starting = agent_under("sh/t1", &["claude"]);
        starting["pid"] = Value::Null;
        assert_eq!(
            runs_under(&starting, Agent::Claude),
            "Its terminal is still starting: try again in a moment."
        );
    }

    /// Take-over and Open in terminal check the conversation's id before
    /// anything else, as the other moves do (pr-79-round6.md, defect 7): a
    /// bad one reaches nothing.
    #[tokio::test]
    async fn a_move_of_an_id_that_isnt_one_asks_nothing() {
        let herdr = core_answering(&[]);
        for id in ["", "a;b", "x y", ".*"] {
            let taken = take_over_timed(
                &mut timing::Clock::new(),
                None,
                4242,
                "claude".into(),
                id.into(),
                "/w".into(),
                None,
            )
            .await;
            assert_eq!(taken, Err("not a session".into()), "{id:?}");
            let moved = agent_to_terminal(
                "t3".into(),
                "abc12345".into(),
                "claude".into(),
                id.into(),
                "/w".into(),
                None,
                None,
            )
            .await;
            assert_eq!(moved, Err("not a session".into()), "{id:?}");
        }
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    /// Back to Sheepy's chat where the person typed `exec claude --resume`
    /// in a leftover's shell: the agent is the terminal's own process (its
    /// pid), but herdr-core started a shell there, whose jobs are still in
    /// its session, and would end with the terminal (pr-79-round6.md,
    /// mutant M3). Refused; only looked.
    #[tokio::test]
    async fn an_agent_a_shell_became_is_left_as_it_is() {
        let mut exec_d = agent_under("sh/t1", &["/bin/zsh", "-l"]);
        exec_d["pid"] = exec_d["foreground"]["pid"].clone();
        let herdr = core_answering(&[(r#""get "*"#, Answer::ok(&exec_d).script())]);
        let back = agent_from_terminal(
            "sh/t1".into(),
            exec_d["pid"].as_u64().unwrap(),
            "claude".into(),
            CLAUDE_SESSION.into(),
            "/srv/shop".into(),
            None,
            None,
        )
        .await;
        assert_eq!(
            back,
            Err("Claude Code runs in a shell in its terminal: quit it there (/exit), then resume it from Archived (⌘⇧F).".into())
        );
        assert_eq!(herdr.calls(), calls(&[&["get", "sh/t1", "--json"]]));
    }

    /// Claude Code's own program may go by its package's name.
    #[test]
    fn an_agent_is_its_terminals_program_by_its_name() {
        let t = |argv: &[&str]| agent_under("t1", argv);
        assert!(runs_as_its_program(
            &t(&["/usr/local/bin/claude"]),
            Agent::Claude
        ));
        assert!(runs_as_its_program(&t(&["Claude-Code"]), Agent::Claude));
        assert!(runs_as_its_program(&t(&["codex", "resume"]), Agent::Codex));
        assert!(!runs_as_its_program(&t(&["claude-code"]), Agent::Codex));
        assert!(!runs_as_its_program(&t(&["claude"]), Agent::Codex));
        assert!(!runs_as_its_program(&t(&["zsh"]), Agent::Claude));
        assert_eq!(
            runs_under(&t(&["C:\\bin\\pwsh.exe"]), Agent::Codex),
            "Codex runs in a shell in its terminal: quit it there (/quit), then resume it from Archived (⌘⇧F)."
        );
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
            "--keep",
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
            // Its link, mirrored (decision 6); its own conversation's id is
            // the agent's to give, labelled once known.
            "--label",
            &format!("sheepy.forked_from={CLAUDE_SESSION}"),
            "--label",
            &format!("sheepy.forked_at={FORK_AT}"),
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
            "--keep",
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
            // Of all of it: no point to mirror.
            "--label",
            &format!("sheepy.forked_from={CLAUDE_SESSION}"),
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

    /// A start whose reply didn't come may have started the fork all the
    /// same: the line dropped during the call, or the machine didn't answer
    /// in time. Then it says so, and ends nothing it can't see. A machine
    /// it couldn't reach started nothing.
    #[tokio::test]
    async fn a_fork_whose_start_wasnt_answered_may_still_be_starting() {
        let parent = Answer::ok(&answers::terminal(
            "fz/t1",
            "live",
            "/srv/shop",
            labels(&[]),
            working(),
        ))
        .script();
        let maybe = "The fork may still be starting on fz";
        for (said, told) in [
            (
                Answer::error(
                    Kind::Unavailable,
                    "lost the line to fz during the call",
                    "it may have happened there; check, then retry",
                ),
                format!("{maybe} (lost the line to fz during the call)"),
            ),
            (
                Answer::error(
                    Kind::Unavailable,
                    "fz didn't answer within 30 s",
                    "it may be busy or stuck; hc machine ls shows its line",
                ),
                format!("{maybe} (fz didn't answer within 30 s)"),
            ),
            (
                answers::unreachable("fz", "Connection refused"),
                "cannot reach fz: Connection refused".to_string(),
            ),
        ] {
            let herdr = core_answering(&[
                (r#""get "*"#, parent.clone()),
                (LOOKS_FOR_PROGRAM, program_found("claude")),
                (r#""run "*"#, said.script()),
            ]);
            let e = fork_timed(
                &mut timing::Clock::new(),
                "fz/t1".into(),
                CLAUDE_LOG.into(),
                "Fork".into(),
                None,
            )
            .await
            .unwrap_err();
            assert!(e.starts_with(&told), "{e}");
            let got = herdr.calls();
            assert_eq!(
                got.last().map(|c| c[0].as_str()),
                Some("run"),
                "nothing ended: {got:?}"
            );
        }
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
        let mut cases = nothing_open();
        cases.extend([
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("ru/t4")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let herdr = core_answering(&cases);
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
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "ru",
            "--label",
            &format!("sheepy.helper={key}"),
            "--label",
            "sheepy.agent=claude",
        ]);
        run.extend(session_label(CLAUDE_SESSION));
        run.push("--".into());
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            None,
            None,
        ));
        assert_eq!(
            at_once(&got[..3]),
            at_once(&looking_open("ru", CLAUDE_SESSION, &[]))
        );
        assert_eq!(
            got[3..],
            [look_for("ru", "claude"), run, read_state("ru", &key)]
        );
        assert_eq!(names(&clock), ["start", "ready"]);
    }

    #[tokio::test]
    async fn a_resume_whose_helper_stops_goes_on_in_a_terminal() {
        // The helper's run answers t4; the terminal's, t5.
        let mut cases = nothing_open();
        cases.extend([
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
        let herdr = core_answering(&cases);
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
            "--label",
            "sheepy.title=Brie Otter",
        ]);
        terminal.extend(session_label(CLAUDE_SESSION));
        terminal.push("--".into());
        terminal.extend(claude_in_a_terminal());
        terminal.extend(argv(&["--resume", CLAUDE_SESSION]));
        let got = herdr.calls();
        let key = helper_key(&got);
        let looks = at_once(&looking_open("rt", CLAUDE_SESSION, &[]));
        assert_eq!(at_once(&got[..3]), looks, "not open before");
        assert_eq!(got[3], look_for("rt", "claude"));
        assert_eq!(got[4][..2], ["run", "--bg"]);
        assert!(got[4].contains(&format!("sheepy.helper={key}")));
        assert_eq!(
            got[5..8],
            [
                read_state("rt", &key),
                argv(&["kill", "rt/t4"]),
                argv(&["rm", "rt/t4"]),
            ]
        );
        assert_eq!(at_once(&got[8..11]), looks, "its chat isn't open after");
        assert_eq!(got[11..], [terminal]);
        assert_eq!(names(&clock), ["start", "ready", "terminal"]);
    }

    /// With no title or folder, its terminal goes by its agent's name: the
    /// conversation's id isn't shown (decision 1).
    #[tokio::test]
    async fn a_resume_whose_chat_cant_start_goes_on_in_a_terminal_named_by_its_agent() {
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        let mut cases = nothing_open();
        cases.extend([
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (r#""run "*" python3 "*"#, spawn_failed),
            (r#""run "*"#, started_as("rc/t5")),
        ]);
        let herdr = core_answering(&cases);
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
            "where=Resumed / Codex",
            "--label",
            &format!("sheepy.agent_session_id={codex_id}"),
            "--",
            "/home/me/.local/bin/codex",
            "resume",
            codex_id,
        ]);
        let got = herdr.calls();
        let looks = at_once(&looking_open("rc", codex_id, &[]));
        assert_eq!(at_once(&got[..3]), looks, "not open before");
        assert_eq!(got[3], look_for("rc", "codex"));
        assert_eq!(
            got[4][..2],
            ["run", "--bg"],
            "the helper's, which can't start"
        );
        assert_eq!(at_once(&got[5..8]), looks, "its chat isn't open after");
        assert_eq!(got[8..], [terminal]);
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
                Some("aider".into())
            )
            .await,
            Err("Sheepy doesn't start aider sessions".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    /// STOP's answers (its exit codes and what it prints), through exec.
    fn stop_said(code: i32, said: &str, stderr: &str) -> String {
        Exec::exited(code, said, stderr).answer().script()
    }

    /// What each of STOP's exits means: the agent ended (0, and 4 with what
    /// it started stuck where nothing ends it: nothing runs the conversation
    /// any more), still quitting at the end of its wait (7), ignoring the
    /// request to quit (8), or why not.
    #[test]
    fn stops_answers_say_whether_the_agent_ended() {
        let said = |code, stdout: &str, stderr: &str| {
            let out = hc::Out {
                code,
                stdout: stdout.into(),
                stderr: stderr.into(),
            };
            super::stop_said(&out, Agent::Codex, 42)
        };
        assert_eq!(said(0, "stopped\n", ""), Ok(()));
        assert_eq!(said(4, "left 77 78\n", ""), Ok(()));
        assert_eq!(
            said(7, "quitting 3\n", ""),
            Err(NotStopped::Quitting { secs: 42, ended: 3 })
        );
        assert_eq!(
            said(7, "quitting\n", ""),
            Err(NotStopped::Quitting { secs: 42, ended: 0 })
        );
        assert_eq!(said(8, "ignores\n", ""), Err(NotStopped::Ignores));
        assert_eq!(said(9, "suspended\n", ""), Err(NotStopped::Suspended));
        assert_eq!(
            said(3, "not codex\n", ""),
            Err(NotStopped::Not("the process isn't Codex any more".into()))
        );
        assert_eq!(
            said(6, "", "process 9 is Codex's shared background server\n"),
            Err(NotStopped::Not(
                "couldn't stop it: process 9 is Codex's shared background server".into()
            ))
        );
    }

    /// How long a move waits for the copy it moves from to quit: what's left
    /// of its chat's hold once begin's way there is kept back, and never less
    /// than an end's own wait.
    #[test]
    fn a_move_waits_for_the_old_copy_as_long_as_its_chat_holds() {
        let s = std::time::Duration::from_secs;
        assert_eq!(quit_limit_of(s(300), s(120), s(3), 6), 177);
        assert_eq!(quit_limit_of(s(300), s(120), s(290), 6), 6);
        assert_eq!(quit_limit_of(s(0), s(120), s(0), 6), 6);
        stop_watch::SECS.with(|w| w.set(None));
        let now = quit_limit(std::time::Instant::now());
        stop_watch::SECS.with(|w| w.set(Some(120)));
        // In tests begin's way is 2 s held and a 30 s try.
        assert!(
            (266..=267).contains(&now),
            "300 s less 32 s, and a moment: {now}"
        );
        assert_eq!(quit_limit(std::time::Instant::now()), 120, "the test's own");
    }

    /// STOP of a process in a terminal of Sheepy's (`agent_from_terminal`),
    /// waited for `quit_secs!()`.
    fn stopping(machine: &str, pid: &str, program: &str) -> Vec<String> {
        stopping_started(machine, pid, program, "", quit_secs!())
    }

    /// STOP of a process the look saw started at `started` (`only_it_runs`:
    /// 500), as a take-over or an end of an outside copy asks it, waited for
    /// `limit` seconds: `quit_secs!()` for an end, the test's `stop_watch`
    /// (120) for a take-over.
    fn stopping_started(
        machine: &str,
        pid: &str,
        program: &str,
        started: &str,
        limit: &str,
    ) -> Vec<String> {
        let timeout = (limit.parse::<u64>().unwrap() + STOP_READ_SECS).to_string();
        argv(&[
            "exec",
            "--json",
            "--on",
            machine,
            "--timeout",
            &timeout,
            "--",
            "sh",
            "-c",
            STOP,
            "sh",
            pid,
            program,
            started,
            "",
            limit,
        ])
    }

    #[tokio::test]
    async fn a_session_outside_sheepy_is_ended_only_while_its_still_that_agent() {
        let seen = |pid| {
            format!(
                "U 7\n{}A {pid} 7 claude\x1f--resume\x1f{CLAUDE_SESSION}\n",
                stat_line(pid, 1, "claude", 500)
            )
        };
        let codex = format!(
            "A 106 7 codex\x1f\nF 106 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n"
        );
        let listing = [101, 102, 103, 104].map(seen).concat() + &codex;
        let herdr = core_answering(&[
            (
                FINDS_PROCESSES,
                Exec::exited(0, &listing, "").answer().script(),
            ),
            (r#"*" sh 101 claude 500 "*"#, stop_said(0, "stopped\n", "")),
            (
                r#"*" sh 102 claude 500 "*"#,
                stop_said(3, "not claude\n", ""),
            ),
            (r#"*" sh 103 claude 500 "*"#, stop_said(7, "quitting\n", "")),
            (
                r#"*" sh 104 claude 500 "*"#,
                stop_said(1, "", "ps: not found\n"),
            ),
        ]);
        let end = |pid| {
            end_outside(
                Some("eo".into()),
                pid,
                "claude".into(),
                CLAUDE_SESSION.into(),
            )
        };
        assert_eq!(end(101).await, Ok("ended".to_string()));
        assert_eq!(
            end(102).await,
            Err("the process isn't Claude Code any more".to_string())
        );
        assert_eq!(
            end(103).await,
            Err(
                "it hasn't quit yet, 6 s after Sheepy asked it to: it may still be quitting; if \
                 it still runs in a moment, quit it where it runs"
                    .to_string()
            )
        );
        assert_eq!(
            end(104).await,
            Err("couldn't stop it: ps: not found".to_string())
        );
        // 105 isn't seen running it: the window's pid may be another
        // program's now (pr-79-round7.md, defect 2). Nothing is stopped.
        assert_eq!(
            end(105).await,
            Err(
                "Sheepy can't confirm that the copy on eo still runs it, so it was left \
                 running: quit it where it runs."
                    .to_string()
            )
        );
        let ended = |pid: u64| {
            [
                looking_for_processes("eo", CLAUDE_SESSION, &[pid]),
                stopping_started("eo", &pid.to_string(), "claude", "500", quit_secs!()),
            ]
        };
        // Another agent than the window says, either way (pr-79-round8.md,
        // defect 7, mutant E).
        let end_as = |pid, agent: &str| {
            end_outside(Some("eo".into()), pid, agent.into(), CLAUDE_SESSION.into())
        };
        let unconfirmed = |_pid: u64| -> Result<String, String> {
            Err(
                "Sheepy can't confirm that the copy on eo still runs it, so it was left \
                 running: quit it where it runs."
                    .into(),
            )
        };
        assert_eq!(end_as(106, "claude").await, unconfirmed(106));
        assert_eq!(end_as(101, "codex").await, unconfirmed(101));
        let mut expected: Vec<Vec<String>> = [101, 102, 103, 104].map(ended).concat();
        for pid in [105, 106, 101] {
            expected.push(looking_for_processes("eo", CLAUDE_SESSION, &[pid]));
        }
        assert_eq!(herdr.calls(), expected);
        assert_eq!(
            end_outside(Some("eo".into()), 1, "claude".into(), CLAUDE_SESSION.into()).await,
            Err("not a process".to_string())
        );
        assert_eq!(
            end_outside(
                Some("eo".into()),
                200,
                "aider".into(),
                CLAUDE_SESSION.into()
            )
            .await,
            Err("Sheepy doesn't start aider sessions".to_string())
        );
        assert_eq!(
            end_outside(Some("eo".into()), 200, "claude".into(), "a b".into()).await,
            Err("not a session".to_string())
        );
        assert_eq!(herdr.calls(), expected, "nothing more run");
    }

    /// Ending a copy outside Sheepy whose look fails ends nothing, and says
    /// it can't tell whether that process runs it, and how to go on
    /// (pr-79-round8.md, defects 3 and 9).
    #[tokio::test]
    async fn ending_a_copy_whose_look_fails_ends_nothing() {
        for (code, stderr, way) in [
            (
                3,
                "/proc can't be read",
                "let this account read the processes on eo (/proc on Linux, ps on a Mac), then \
                 end it again",
            ),
            (
                4,
                "xargs isn't installed (findutils has it)",
                "install findutils on eo, then end it again",
            ),
            (1, "sh: 1: id: not found", "end it again once eo answers"),
        ] {
            let looked = Exec::exited(code, "", &format!("{stderr}\n"))
                .answer()
                .script();
            let herdr = core_answering(&[(FINDS_PROCESSES, looked)]);
            let r = end_outside(
                Some("eo".into()),
                101,
                "claude".into(),
                CLAUDE_SESSION.into(),
            );
            assert_eq!(
                r.await,
                Err(format!(
                    "Sheepy can't tell whether it still runs on eo (its processes \
                     couldn't be listed: {stderr}), so it was left running: {way}."
                ))
            );
            assert_eq!(
                herdr.calls(),
                [looking_for_processes("eo", CLAUDE_SESSION, &[101])],
                "only looked"
            );
        }
    }

    /// An agent that doesn't stop where it runs is said as it is: one that
    /// ignores the request to quit, or is suspended, runs on as it was,
    /// nothing of it signalled; one still quitting at the end of the wait
    /// (as long as its chat holds) may yet end, and how to go on once it
    /// has is said, and how much of what it started ended. Either way the
    /// chat readied for it is called off, nothing begins, and the move
    /// isn't noted as ended there: nothing goes on with it unasked.
    #[tokio::test]
    async fn taking_over_an_agent_that_wont_stop_says_what_it_does() {
        let cmd = resume_command("/w", Agent::Codex, CLAUDE_SESSION);
        for (code, said, why) in [
            (
                8,
                "ignores\n",
                "It ignores Sheepy's request to quit on tk, so nothing of it was signalled and \
                 nothing was moved: quit it there, then move it to the chat again."
                    .to_string(),
            ),
            (
                9,
                "suspended\n",
                "It's suspended on tk (as by Ctrl-Z), so nothing of it was signalled and nothing \
                 was moved: continue it there (`fg`), then move it to the chat again."
                    .to_string(),
            ),
            (
                7,
                "quitting 2\n",
                format!(
                    "It hasn't quit on tk yet, 120 s after Sheepy asked it to (2 processes it had \
                     started have ended), so its chat here was called off. It may still be \
                     quitting: once it has, resume it from Archived (⌘⇧F), or run `{cmd}` on tk; \
                     if it doesn't quit, quit it there first."
                ),
            ),
        ] {
            let mut cases = nothing_open_but(300, Agent::Codex, CLAUDE_SESSION);
            cases.extend([
                (CHECKS_A_FOLDER, folder_is("dir", "/w")),
                (LOOKS_FOR_PROGRAM, program_found("codex")),
                (STOPS_A_PROCESS, stop_said(code, said, "")),
                no_turn_runs(),
                (r#""run "*"#, started_as("tk/t1")),
            ]);
            cases.extend(closes("tk/t1", "/w", labels(&[])));
            cases.extend(holds_then(&helper_said("idle", "")));
            let herdr = core_answering(&cases);
            let (app, _) = mock_app_hearing("none");
            let r = take_over(
                app.handle().clone(),
                Some("tk".into()),
                300,
                "codex".into(),
                CLAUDE_SESSION.into(),
                "/w".into(),
                Some("Gouda".into()),
                None,
            )
            .await;
            assert_eq!(r, Err(why), "{code}");
            assert!(!ended_there(&r), "nothing goes on with it unasked");
            assert_eq!(
                quitting::of(Some("tk"), CLAUDE_SESSION).map(|q| q.pid),
                (code == 7).then_some(300),
                "a copy still quitting is noted, for what starts it later"
            );
            let mut got = herdr.calls();
            looked_again(&mut got, 8, "tk", CLAUDE_SESSION, 300);
            let key = helper_key(&got);
            assert_eq!(
                at_once(&got[..6]),
                take_over_checks("tk", CLAUDE_SESSION, "/w", "codex", 300)
            );
            let mut then = vec![
                held_start(
                    "tk",
                    "/w",
                    &key,
                    "codex",
                    "/home/me/.local/bin/codex",
                    CLAUDE_SESSION,
                ),
                read_state("tk", &key),
                stopping_started("tk", "300", "codex", "500", "120"),
            ];
            then.extend(closing("tk/t1"));
            assert_eq!(got[6..], then, "its chat called off, nothing begun");
            assert_eq!(
                timings_kept(&app),
                [timing(
                    "resume",
                    Some("tk"),
                    false,
                    &["look", "start", "held", "again"]
                )]
            );
        }
    }

    /// Taken over, its chat readied and the copy there ended, but the chat
    /// stops as it begins (Codex can't resume it there), and can't start
    /// again either: the conversation goes on in a terminal named by the
    /// title the window gave.
    #[tokio::test]
    async fn a_session_taken_over_whose_chat_cant_begin_goes_on_in_a_terminal_by_its_title() {
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        let codex_id = "01a23391-ddb5-7183-a25d-c6052d8c7d86";
        let mut cases = nothing_open_but(5150, Agent::Codex, codex_id);
        cases.extend([
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/api")),
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            no_turn_runs(),
            // Held: its last words (the helper's source, an argument too,
            // names the option).
            (r#""run "*" --hold 1""#, started_as("tt/t4")),
            (r#""run "*" python3 "*"#, spawn_failed),
            (r#""run "*"#, started_as("tt/t5")),
        ]);
        cases.extend(closes("tt/t4", "/srv/api", labels(&[])));
        cases.extend(holds_then(&helper_said(
            "exited",
            r#", "error": "codex couldn't resume it""#,
        )));
        let herdr = core_answering(&cases);
        let (app, _) = mock_app_hearing("none");
        let new = take_over(
            app.handle().clone(),
            Some("tt".into()),
            5150,
            "codex".into(),
            codex_id.into(),
            "/srv/api".into(),
            Some("Gouda".into()),
            None,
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
            "--label",
            "sheepy.title=Gouda",
            "--label",
            &format!("sheepy.agent_session_id={codex_id}"),
            "--",
            "/home/me/.local/bin/codex",
            "resume",
            codex_id,
        ]);
        let mut got = herdr.calls();
        looked_again(&mut got, 8, "tt", codex_id, 5150);
        let key = helper_key(&got);
        assert_eq!(
            at_once(&got[..6]),
            take_over_checks("tt", codex_id, "/srv/api", "codex", 5150)
        );
        let mut then = vec![
            held_start(
                "tt",
                "/srv/api",
                &key,
                "codex",
                "/home/me/.local/bin/codex",
                codex_id,
            ),
            read_state("tt", &key),
            stopping_started("tt", "5150", "codex", "500", "120"),
        ];
        then.extend(beginning("tt", "tt/t4", codex_id, &key, &got[10]));
        then.push(read_state("tt", &key));
        then.extend(closing("tt/t4"));
        assert_eq!(
            got[6..14],
            then,
            "readied, ended there, begun, stopped, removed"
        );
        assert_eq!(
            (&got[14][..2], got[14].contains(&"--hold".to_string())),
            (&["run".to_string(), "--bg".to_string()][..], false),
            "the chat's start again, which can't start"
        );
        assert_eq!(
            at_once(&got[15..18]),
            at_once(&looking_open("tt", codex_id, &[5150])),
            "its chat isn't open"
        );
        assert_eq!(got[18..], [terminal]);
    }

    #[tokio::test]
    async fn back_to_the_chat_stops_the_terminals_agent_then_starts_a_helper() {
        // Its terminal runs process 4242 in front (answers::terminal) until
        // it's killed.
        let mut cases = closes("af/t3", "/srv/shop", labels(&[]));
        cases.extend([
            no_process_runs_it(),
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("af/t9")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let herdr = core_answering(&cases);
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
            "--keep",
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
        ]);
        run.extend(session_label(CLAUDE_SESSION));
        run.push("--".into());
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            None,
            None,
            None,
            None,
        ));
        let mut expected = vec![
            argv(&["get", "af/t3", "--json"]),
            looking_for_processes("af", CLAUDE_SESSION, &[4242]),
            stopping("af", "4242", "claude"),
        ];
        expected.extend(closing("af/t3"));
        expected.extend([look_for("af", "claude"), run, read_state("af", &key)]);
        assert_eq!(got, expected);
    }

    #[tokio::test]
    async fn back_to_the_chat_leaves_a_terminal_whose_agent_wont_stop() {
        let herdr = core_answering(&[
            (
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "ag/t3",
                    "live",
                    "/w",
                    labels(&[]),
                    working(),
                ))
                .script(),
            ),
            (STOPS_A_PROCESS, stop_said(8, "ignores\n", "")),
            no_process_runs_it(),
        ]);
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
            Err(
                "it ignores Sheepy's request to quit, so nothing of it was signalled: quit it in \
                 the terminal, then try again"
                    .to_string()
            )
        );
        assert_eq!(
            herdr.calls(),
            vec![
                argv(&["get", "ag/t3", "--json"]),
                looking_for_processes("ag", CLAUDE_SESSION, &[4242]),
                stopping("ag", "4242", "claude")
            ],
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
        helper_stops_with(machine_key, "")
    }

    /// `helper_stops`, its state also saying `more` (`, "model": …`).
    fn helper_stops_with(machine_key: &str, more: &str) -> Vec<(&'static str, String)> {
        let state = |state: &str| {
            let line = format!(
                r#"{machine_key}	{{"agent": "claude", "state": "{state}", "pid": 4242, "version": 7{more}}}"#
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

    /// On the model and effort it ran with (decision 18): an update's move
    /// changes neither.
    #[tokio::test]
    async fn a_helper_restarted_on_this_sheepys_goes_on_with_the_same_conversation() {
        let mut cases = helper_stops_with(
            "abc12345",
            r#", "model": "claude-opus-5-5", "effort": "high""#,
        );
        cases.extend(closes(
            "ar/t3",
            "/srv/shop",
            labels(&[(agentd::KEY_LABEL, "abc12345")]),
        ));
        cases.extend([
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, started_as("ar/t6")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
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
        // Before anything ends: its terminal's processes, then the look.
        assert_eq!(
            got[..2],
            [
                argv(&["get", "ar/t3", "--json"]),
                looking_for_processes("ar", CLAUDE_SESSION, &[4242])
            ]
        );
        let got = got[2..].to_vec();
        assert_eq!(got[0][..2], ["exec", "-i"]);
        assert_eq!(herdr.stdin(2).unwrap(), br#"{"c":"stop"}"#);
        let key = helper_key(&got);
        assert_ne!(key, "abc12345", "a new helper, with a key of its own");
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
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
        ]);
        run.extend(session_label(CLAUDE_SESSION));
        run.push("--".into());
        run.extend(agentd::helper_argv(
            &key,
            "claude",
            &claude_path(),
            Some(CLAUDE_SESSION),
            Some("claude-opus-5-5"),
            Some("high"),
            None,
            None,
        ));
        assert_stopped_first(&got, "ar");
        let mut then = closing_checked("ar/t3");
        then.extend([look_for("ar", "claude"), run, read_state("ar", &key)]);
        assert_eq!(got[3..], then[..]);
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

    /// A Codex chat on a helper from before SAYS_CODEX_MODEL, restarted on
    /// this Sheepy's (an update): its state says the model Codex answered
    /// with as its thread began, while its turns ran on the one it was
    /// started with (its command line's `--model`). The new helper starts
    /// on that one, with the effort its state says: the person's, not
    /// Codex's own.
    #[tokio::test]
    async fn an_updates_restart_of_a_codex_chat_keeps_the_model_its_turns_ran_on() {
        let key = "abc12345";
        let state = |state: &str| {
            let line = format!(
                r#"{key}	{{"agent": "codex", "state": "{state}", "pid": 4242, "version": 10, "model": "codex-own", "effort": "medium"}}"#
            );
            Exec::exited(0, &format!("{line}\n"), "").answer().script()
        };
        let ready =
            r#"{"session": "s", "model": "codex-own", "effort": "high", "t": "ready", "at": 1}"#;
        let started = [
            "python3",
            "-I",
            "/home/me/.sheepy/agents/abc12345/helper.py",
            "~/.sheepy/agents/abc12345",
            "codex",
            ".",
            "/home/me/.local/bin/codex",
            "--resume",
            CLAUDE_SESSION,
            "--model",
            "chosen-model",
            "--effort",
            "medium",
        ];
        let mut terminal = answers::terminal_running(
            "python3",
            "ar/t3",
            "live",
            "/srv/shop",
            labels(&[(agentd::KEY_LABEL, key), (agentd::AGENT_LABEL, "codex")]),
            working(),
        );
        terminal["argv"] = json!(started);
        let mut finished = terminal.clone();
        finished["state"] = json!("finished");
        let herdr = core_answering(&[
            (r#""exec -i "*"#, Exec::exited(0, "", "").raw().script()),
            (
                READS_STATES,
                format!(
                    r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {}; else touch "$HERDR_STAND_IN/looked"; {}; fi"#,
                    state("exited"),
                    state("working")
                ),
            ),
            (
                r#"*'"t": "ready"'*"#,
                Exec::exited(0, &format!("{ready}\n"), "").answer().script(),
            ),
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
                    Answer::ok(&terminal).script()
                ),
            ),
            (
                r#""rm "*"#,
                Answer::ok(&json!({ "removed": "ar/t3" })).script(),
            ),
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (r#""run "*"#, started_as("ar/t6")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let new = agent_restart(
            "ar/t3".into(),
            key.into(),
            "codex".into(),
            CLAUDE_SESSION.into(),
            "/srv/shop".into(),
            Some("Brie".into()),
            None,
        )
        .await;
        assert_eq!(new, Ok("ar/t6".to_string()));
        let got = herdr.calls();
        assert!(
            got.iter().any(|c| c.last().map(String::as_str) == Some(key)
                && c.iter().any(|a| a == agentd::READY_SAID)),
            "its ready event read: {got:?}"
        );
        let run = got.iter().find(|c| c[0] == "run").expect("started again");
        let flag = |name: &str| {
            let at = run.iter().rposition(|a| a == name).expect(name);
            run[at + 1].clone()
        };
        assert_eq!(
            flag("--model"),
            "chosen-model",
            "the model its turns ran on"
        );
        assert_eq!(flag("--effort"), "medium");
    }

    /// What a restart carries of a helper's settings (`settings_of`).
    #[test]
    fn a_restart_carries_the_model_and_effort_the_turns_ran_on() {
        fn model_effort(
            state: Option<&serde_json::Value>,
            agent: Agent,
            argv: &[String],
            ready: Option<&serde_json::Value>,
        ) -> (Option<String>, Option<String>) {
            let with = settings_of(state, agent, argv, ready);
            (with.model, with.effort)
        }
        let argv = |model: Option<&str>| -> Vec<String> {
            let mut a: Vec<String> = [
                "python3",
                "-I",
                "helper.py",
                "dir",
                "codex",
                ".",
                "codex",
                "--resume",
                "s",
            ]
            .map(String::from)
            .to_vec();
            if let Some(m) = model {
                a.extend(["--model".to_string(), m.to_string()]);
            }
            a
        };
        let state = |version: i64, model: &str| json!({ "agent": "codex", "version": version, "model": model, "effort": "medium" });
        let ready = json!({ "t": "ready", "model": "codex-own" });
        let some = |m: &str| (Some(m.to_string()), Some("medium".to_string()));
        let codex = Agent::Codex;
        // This helper's own state says what its turns run on.
        assert_eq!(
            model_effort(
                Some(&state(12, "codex-own")),
                codex,
                &argv(Some("started")),
                Some(&ready)
            ),
            some("codex-own")
        );
        // An older one's said Codex's model: the one it started with ran.
        assert_eq!(
            model_effort(
                Some(&state(11, "codex-own")),
                codex,
                &argv(Some("started")),
                Some(&ready)
            ),
            some("started")
        );
        assert_eq!(
            model_effort(
                Some(&state(9, "codex-own")),
                codex,
                &argv(Some("started")),
                None
            ),
            some("started"),
            "its ready event unread: the same"
        );
        // Unless one was chosen since it was ready.
        assert_eq!(
            model_effort(
                Some(&state(10, "picked")),
                codex,
                &argv(Some("started")),
                Some(&ready)
            ),
            some("picked")
        );
        // Started without one: Codex's own was what ran.
        assert_eq!(
            model_effort(
                Some(&state(10, "codex-own")),
                codex,
                &argv(None),
                Some(&ready)
            ),
            some("codex-own")
        );
        // Claude Code's state says the model it runs, at any version.
        let claude = json!({ "agent": "claude", "version": 9, "model": "claude-opus-5-5", "effort": "high" });
        assert_eq!(
            model_effort(
                Some(&claude),
                Agent::Claude,
                &argv(Some("other")),
                Some(&ready)
            ),
            (
                Some("claude-opus-5-5".to_string()),
                Some("high".to_string())
            )
        );
        // Kiro's state says what its session runs (as Kiro answers its
        // options, once the helper set them), at any version.
        let kiro =
            json!({ "agent": "kiro", "version": 11, "model": "kiro-model", "effort": "high" });
        assert_eq!(
            model_effort(Some(&kiro), Agent::Kiro, &argv(Some("other")), None),
            (Some("kiro-model".to_string()), Some("high".to_string()))
        );
        // Only what the agent takes at start; nothing when nothing says.
        assert_eq!(
            model_effort(Some(&state(10, "x")), codex, &argv(Some("-rf")), None),
            (None, Some("medium".to_string()))
        );
        assert_eq!(model_effort(None, Agent::Claude, &[], None), (None, None));
    }

    /// A leftover that herdr-core refuses to untie, can't reach, or whose
    /// herdr-core needs an update: nothing was started, and the person
    /// reads a way on that works for each, the command by the herdr-core
    /// Sheepy runs (`hc` needn't be on their PATH). One gone already is
    /// untied. Untying marks it as left (`LEFT_LABEL`).
    /// A terminal of Sheepy's is tied to a conversation by today's label,
    /// or by the one Sheepy wrote before (terminals it started then): with
    /// an agent in front, it holds it; with only its shell, it's a leftover.
    /// Relabelled since, it has both, and today's says.
    #[test]
    fn either_conversation_label_ties_a_terminal_today_s_saying_which() {
        let terminal = |labels: &[(&str, &str)], front: &str| {
            json!({
                "pid": 9,
                "argv": ["sh"],
                "labels": Value::Object(
                    labels.iter().map(|(k, v)| (k.to_string(), json!(v))).collect()
                ),
                "foreground": {"pid": if front == "sh" { 9 } else { 10 }, "name": front, "argv": [front]},
            })
        };
        let what = |t: &Value| match holds(t, "c1") {
            Holds::Open => "open",
            Holds::Leftover => "leftover",
            Holds::Nothing => "nothing",
        };
        for (labels, front, want) in [
            (&[("sheepy.agent_session_id", "c1")][..], "claude", "open"),
            (&[("sheepy.session", "c1")][..], "claude", "open"),
            (&[("sheepy.session", "c1")][..], "sh", "leftover"),
            (&[("sheepy.agent_session_id", "c1")][..], "sh", "leftover"),
            (
                &[("sheepy.agent_session_id", "c2"), ("sheepy.session", "c1")][..],
                "claude",
                "nothing",
            ),
            (
                &[("sheepy.agent_session_id", ""), ("sheepy.session", "c1")][..],
                "sh",
                "leftover",
            ),
            (&[("sheepy.left", "c1")][..], "sh", "nothing"),
        ] {
            assert_eq!(what(&terminal(labels, front)), want, "{labels:?} {front}");
        }
        // A chat readied for a move holds nothing till it begins (labelled
        // with the conversation), whatever its command line resumes.
        let mut held = terminal(&[("sheepy.helper", "k4")], "python3");
        held["argv"] = json!(["python3", "-I", "-c", "…", "--resume", "c1", "--hold", "1"]);
        assert_eq!(what(&held), "nothing");
        held["labels"]["sheepy.agent_session_id"] = json!("c1");
        assert_eq!(what(&held), "open", "begun");
    }

    #[tokio::test]
    async fn a_leftover_that_cant_be_untied_says_how_to_go_on() {
        let refused = Answer::error(Kind::Denied, "stream access lost", "").script();
        let away =
            Answer::error(Kind::Unavailable, "herdr-core isn't running", "start it").script();
        let old = Answer::error(
            Kind::NeedsUpdate,
            "un's hc speaks another protocol generation",
            "update it",
        )
        .script();
        let gone = answers::not_found("t1").script();
        let leftovers = ["un/t1".to_string()];
        let untied = "un/t1 is a terminal of Sheepy's on this conversation that only a shell runs \
                      now, and Sheepy couldn't untie it from the conversation";
        for (machine, answer, then, want) in [
            (
                Some("un"),
                &refused,
                &RESUMING,
                Err(
                    "(stream access lost), so nothing was started: untie it with `BIN label un/t1 sheepy.agent_session_id= sheepy.session=` in a terminal, then resume it again.",
                ),
            ),
            (
                None,
                &away,
                &TAKING_OVER,
                Err(
                    "(herdr-core isn't running), so it was left running there: take it over again once herdr-core answers.",
                ),
            ),
            (
                Some("un"),
                &old,
                &RESUMING,
                Err(
                    "(un's hc speaks another protocol generation), so nothing was started: check that herdr-core on un is up to date for this Sheepy, then resume it again.",
                ),
            ),
            (Some("un"), &gone, &FALLING_BACK, Ok(())),
        ] {
            let herdr = core_answering(&[("label*", answer.clone())]);
            let bin = hc::bin().to_string_lossy().into_owned();
            let want = want.map_err(|e| format!("{untied} {}", e.replace("BIN", &bin)));
            assert_eq!(untie(machine, "abc", &leftovers, then).await, want);
            assert_eq!(
                herdr.calls(),
                [argv(&[
                    "label",
                    "un/t1",
                    "sheepy.agent_session_id=",
                    "sheepy.session=",
                    "sheepy.left=abc"
                ])]
            );
        }
        // herdr-core can't be run at all (no stand-in here): set it up.
        assert_eq!(
            untie(Some("un"), "abc", &leftovers, &RESUMING).await,
            Err(format!(
                "{untied} (can't run herdr-core: Not a directory (os error 20)), so nothing was \
                 started: set herdr-core up again with Check setup… (⌘K), then resume it again."
            ))
        );
    }

    /// A path as the person types it in a shell: as it is when it's one
    /// word already, else quoted.
    #[test]
    fn a_path_is_one_word_for_a_shell() {
        assert_eq!(
            shell_word("/Users/me/.local/bin/herdr-core"),
            "/Users/me/.local/bin/herdr-core"
        );
        assert_eq!(shell_word("herdr-core"), "herdr-core");
        assert_eq!(
            shell_word("/Users/Me Too/bin/herdr-core"),
            "'/Users/Me Too/bin/herdr-core'"
        );
        assert_eq!(shell_word("/it's/hc"), r"'/it'\''s/hc'");
    }

    /// The pid of the copy `copies_in` finds in `listing`, `except` left
    /// out.
    fn copy_in(listing: &str, session: &str, except: &[u64]) -> Option<u64> {
        copies_in(listing, session, except)
            .found
            .map(|found| match found {
                Elsewhere::Process(pid)
                | Elsewhere::OtherProgram(pid)
                | Elsewhere::OtherKiro(pid) => pid,
                Elsewhere::CodexServer | Elsewhere::Quitting(_) => {
                    unreachable!("neither is a copy the look finds")
                }
            })
    }

    /// A Linux process's `S` line, as RESUMERS gives /proc/<pid>/stat:
    /// `comm` its name, started at tick `start`.
    fn stat_line(pid: u64, ppid: u64, comm: &str, start: u64) -> String {
        format!(
            "S {pid} ({comm}) S {ppid} {pid} {pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 {start} 0 0\n"
        )
    }

    /// Which processes run a conversation, from `RESUMERS`' lines: this
    /// account's agent whose command line resumes it, or that a record of
    /// it names while the same process runs; not a wrapper or another
    /// program with the id, nor a fork of it, nor the process left out and
    /// those above and below it; the lowest pid.
    #[test]
    fn the_processes_that_run_a_conversation_are_told_from_their_lines() {
        let listing = "U 7\nP 1 0\nP 10 1\nP 11 10\nP 12 11\nP 20 1\nP 30 1\nP 40 1\n\
                       A 11 7 sh -c claude --resume SID\nA 12 7 node /bin/claude --resume SID\n\
                       A 20 7 claude --resume SID --fork-session\nA 30 7 codex resume OTHER\n\
                       A 40 7 claude -p --resume SIDE\n";
        assert_eq!(
            copy_in(listing, "SID", &[]),
            Some(12),
            "the agent, not the shell that started it"
        );
        assert_eq!(copy_in(listing, "SID", &[12]), None, "it");
        assert_eq!(copy_in(listing, "SID", &[11]), None, "its wrapper");
        assert_eq!(copy_in(listing, "SID", &[10]), None, "its own above it");
        assert_eq!(copy_in(listing, "SID", &[30]), Some(12));
        assert_eq!(copy_in(listing, "SID", &[30, 11]), None, "any left out");
        assert_eq!(copy_in(listing, "OTHER", &[]), Some(30), "Codex's resume");
        assert_eq!(copy_in(listing, "SIDE", &[5]), Some(40));
        assert_eq!(copy_in(listing, "SI", &[]), None, "a part of an id");
        // Another account's, or with no account known, doesn't count.
        assert_eq!(
            copy_in("U 7\nA 5 8 claude --resume SID\n", "SID", &[]),
            None
        );
        assert_eq!(copy_in("A 5 7 claude --resume SID\n", "SID", &[]), None);
        // Linux's argv, whole: a program whose path has a space.
        assert_eq!(
            copy_in(
                "U 7\nA 5 7 /opt/My Apps/claude\x1f--resume\x1fSID\x1f\n",
                "SID",
                &[]
            ),
            Some(5)
        );
        for args in [
            "claude -r SID",
            "claude --resume=SID",
            "/opt/bin/codex resume SID",
            "codex-x86_64-unknown-linux-musl resume SID",
            "node /usr/lib/node_modules/@openai/codex/bin/codex.js resume SID",
            "node /usr/local/bin/claude --resume SID",
        ] {
            let one = format!("U 7\nA 5 7 {args}\n");
            assert_eq!(copy_in(&one, "SID", &[]), Some(5), "{args}");
        }
        for args in [
            // Wrappers that keep their command line once the agent quit.
            "tmux new claude --resume SID",
            "tmux -L x new-session -d sh -c 'sleep 2' x --resume SID ; new-window -d sleep 40",
            "bash -c claude --resume SID; bash",
            "SCREEN -S x claude --resume SID",
            "python3 /x/claude --resume SID",
            "grep -r SID",
            "vim --resume SID",
            "tail -f /home/me/.claude/projects/x/SID.jsonl",
            "claude --resume=SIDE",
            "claude --resume SID --fork-session",
            "node --resume SID",
            "claudette --resume SID",
        ] {
            let one = format!("U 7\nA 5 7 {args}\n");
            assert_eq!(copy_in(&one, "SID", &[]), None, "{args}");
        }
        // A record counts while an agent of this account runs as its pid:
        // not when nothing does (it crashed), nor another program or
        // account that came by the pid, nor a record of another id.
        let record = r#"R 7 {"pid": 7, "sessionId": "X"}"#;
        let with = |rest: &str| format!("U 7\n{record}\n{rest}");
        assert_eq!(copy_in(&with("A 7 7 claude\n"), "X", &[]), Some(7));
        assert_eq!(copy_in(&with(""), "X", &[]), None);
        assert_eq!(copy_in(&with("P 7 1\n"), "X", &[]), None);
        assert_eq!(copy_in(&with("A 7 7 sleep 60\n"), "X", &[]), None);
        assert_eq!(copy_in(&with("A 7 8 claude\n"), "X", &[]), None);
        let other = "U 7\nR 7 {\"sessionId\": \"Y\", \"name\": \"X\"}\nA 7 7 claude\n";
        assert_eq!(copy_in(other, "X", &[]), None);
        // Where its start is known (Linux), it must be the one noted.
        let started = |noted: &str| {
            format!(
                "U 7\nR 7 {{\"sessionId\": \"X\", \"procStart\": {noted}}}\n{}A 7 7 claude\n",
                stat_line(7, 1, "claude", 5000)
            )
        };
        assert_eq!(copy_in(&started("\"5000\""), "X", &[]), Some(7));
        assert_eq!(copy_in(&started("5000"), "X", &[]), Some(7));
        assert_eq!(
            copy_in(&started("\"4000\""), "X", &[]),
            None,
            "a pid used again"
        );
        assert_eq!(copy_in(&started("\"Thu 9:00\""), "X", &[]), Some(7));
        assert_eq!(
            copy_in(
                "U 7\nR 7 {\"sessionId\": \"X\"}\nR 3 {\"sessionId\": \"X\"}\n\
                 A 7 7 claude\nA 3 7 claude\n",
                "X",
                &[9]
            ),
            Some(3)
        );
        assert_eq!(
            copy_in("garbage\nA x y\nR\nR 7 {\nU\nS 9 (x\n", "X", &[]),
            None
        );
    }

    /// The processes a look leaves out: those named and all under them,
    /// from either listing's tree (Linux's stat lines, macOS's `P` lines),
    /// for a later look once they're ending.
    #[test]
    fn a_look_leaves_out_the_processes_under_those_named() {
        let mac = "U 7\nP 1 0\nP 10 1\nP 11 10\nP 12 11\nP 20 1\n";
        assert_eq!(copies_in(mac, "X", &[10]).left_out, [10, 11, 12]);
        assert_eq!(copies_in(mac, "X", &[11, 20]).left_out, [11, 12, 20]);
        assert_eq!(copies_in(mac, "X", &[]).left_out, Vec::<u64>::new());
        let linux = format!(
            "U 7\n{}{}{}",
            stat_line(10, 1, "zsh", 1),
            stat_line(11, 10, "a) (b", 2),
            stat_line(12, 1, "x", 3)
        );
        assert_eq!(copies_in(&linux, "X", &[10]).left_out, [10, 11]);
        assert_eq!(
            stat_of("11 (a) (b) S 10 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 77 0"),
            Some((11, 10, "77".into()))
        );
        assert_eq!(stat_of("11 (x) S 10"), None, "cut short");
        // The copy taken over (11) was started by a launcher that resumes it
        // too (10), and starts a helper of its own (12): none is another.
        let launched = "U 7\nP 10 1\nP 11 10\nP 12 11\nP 30 1\n\
            A 10 7 claude --resume X\nA 11 7 claude --resume X\nA 12 7 claude --resume X\n";
        let copies = copies_in(launched, "X", &[11]);
        assert_eq!(
            copies,
            Copies {
                found: None,
                served: false,
                // The launcher above it too, for the look after it ended
                // (pr-79-round7.md, defect 7).
                left_out: vec![10, 11, 12],
                held: vec![Held {
                    pid: 11,
                    agent: Agent::Claude,
                    started: None,
                    born: None,
                    status: None,
                    trusts_all: false,
                }],
                busy: vec![],
                unsent: vec![],
                untied: vec![],
            }
        );
        let another = format!("{launched}A 30 7 claude --resume X\n");
        assert_eq!(
            copies_in(&another, "X", &[11]).found,
            Some(Elsewhere::Process(30))
        );
    }

    /// Whose command lines are an agent's: Claude Code's or Codex's own
    /// program, by any path, or node running its entry point; nothing
    /// else, though it names one.
    #[test]
    fn an_agents_command_line_is_told_by_its_program() {
        for args in [
            "claude",
            "/home/me/.local/bin/claude --resume X",
            "Claude",
            "claude-code",
            "codex resume X",
            "codex-aarch64-apple-darwin",
            "node /usr/lib/node_modules/@openai/codex/bin/codex.js",
            "nodejs --max-old-space-size=4096 /x/claude.mjs",
            "node /x/claude.cjs",
            // pr-79-round7.md, defect 6.
            "bun /x/claude.cjs",
            "bun run /x/claude.cjs",
            "node --max-old-space-size 4096 /x/claude.js",
            "node --require /x/hook.js /x/claude.js",
            "node -r /x/hook.js --inspect /x/codex.js",
            // pr-79-round8.md, defect 6.
            "bun -c bunfig.toml /x/claude.js",
            "bun --define x=1 claude.js",
            "node --env-file-if-exists .env /x/claude.js",
            "node --input-type module /x/claude.js",
            "node --watch-path /x --disable-warning DEP0040 --redirect-warnings /tmp/w /x/codex.js",
        ] {
            let words: Vec<&str> = args.split(' ').collect();
            assert!(agent_of(&words).is_some(), "{args}");
        }
        assert_eq!(agent_of(&["codex", "resume", "X"]), Some(Agent::Codex));
        assert_eq!(agent_of(&["bun", "/x/claude.js"]), Some(Agent::Claude));
        for args in [
            "",
            "sh -c claude --resume X",
            "tmux new claude",
            "grep claude",
            "node",
            "node /x/server.js claude",
            "node --require /x/claude.js /x/server.js",
            "bun run /x/server.js claude",
            "python3 /x/codex",
            "vim /x/claude",
            "claudex",
            "claude.exe",
            // A package's script of that name, not Claude Code's program.
            "bun run claude",
            "bun claude",
        ] {
            let words: Vec<&str> = args.split_whitespace().collect();
            assert_eq!(agent_of(&words), None, "{args}");
        }
    }

    /// An interactive Codex is its own program, named `codex` (or its
    /// release binary's name, or npm's `codex.js` under node or bun), with
    /// no subcommand that isn't its
    /// interactive terminal past its options; a prompt, `resume` and `fork`
    /// are (pr-79-round8.md, defect 1).
    #[test]
    fn an_interactive_codex_is_told_by_its_program_and_first_word() {
        for args in [
            "codex",
            "/opt/homebrew/bin/codex resume SID",
            "codex resume --last",
            "codex fork SID",
            "codex please resume the refactor",
            "codex -m gpt-5 -c model_reasoning_effort=high --cd /w fix it",
            "node /usr/lib/node_modules/@openai/codex/bin/codex.js",
            "bun /x/codex.js -p work",
            "codex-aarch64-apple-darwin",
        ] {
            let words: Vec<&str> = args.split(' ').collect();
            assert!(interactive_codex(&words), "{args}");
        }
        for args in [
            "codex exec fix it",
            "codex e fix it",
            "codex --yolo exec",
            "codex -c a=b app-server",
            "/usr/local/bin/codex app-server",
            "codex mcp-server",
            "codex -m exec agents",
            "codex-linux-sandbox --sandbox-policy x -- bash -lc cargo test",
            "claude --resume SID",
            "node /x/server.js codex",
            "",
        ] {
            let words: Vec<&str> = args.split_whitespace().collect();
            assert!(!interactive_codex(&words), "{args}");
        }
    }

    /// macOS's ps joins a command line with spaces: RESUMERS splits it again
    /// with its program first, the shortest start of the line that is a
    /// file, so a path with spaces of its own, one space or more, is one
    /// word again (pr-79-round7.md, defect 5), and nothing past the
    /// program is (pr-79-round8.md, defect 4: `vim notes/claude` is vim).
    /// A program path with spaces that isn't there (gone since) is its
    /// first word, no agent: nothing is ended for it.
    #[test]
    fn a_macos_command_line_has_its_program_first() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let app = home.join("Library/Application Support/Claude/claude-code/2.1/claude");
        let idea = home.join("Applications/IntelliJ IDEA  CE.app/bin/claude");
        let vim = home.join("bin/vim");
        for program in [&app, &idea, &vim] {
            home.write(
                program.strip_prefix(home.path()).unwrap().to_str().unwrap(),
                "",
            );
        }
        let (app, idea, vim) = (app.display(), idea.display(), vim.display());
        let gone = format!("{}/Old Claude/claude", home.display());
        let lines = [
            format!("{app} --resume SID"),
            format!("{idea} --resume SID"),
            format!("{vim} notes/claude --resume SID"),
            format!("{gone} --resume SID"),
        ];
        let listed: Vec<fake::Process> = lines
            .iter()
            .enumerate()
            .map(|(i, line)| fake::Process::new(me, 71 + i as u64, 1, line))
            .collect();
        fake::processes(home.path(), &listed);
        fake::runs_on(home.path(), "Darwin");
        let (out, code) = look("");
        let old = gone.split(' ').next().unwrap();
        assert_eq!(
            (out.as_str(), code),
            (
                format!(
                    "U {me}\nA 71 {me} {app}\x1f\x1f--resume\x1fSID\n\
                     A 72 {me} {idea}\x1f\x1f--resume\x1fSID\n\
                     A 73 {me} {vim}\x1f\x1fnotes/claude\x1f--resume\x1fSID\n\
                     A 74 {me} {old}\x1f\x1fClaude/claude\x1f--resume\x1fSID\n"
                )
                .as_str(),
                Some(0)
            )
        );
        assert_eq!(copy_in(&out, "SID", &[]), Some(71));
        assert_eq!(copy_in(&out, "SID", &[71]), Some(72), "two spaces");
        assert_eq!(copy_in(&out, "SID", &[71, 72]), None, "vim, and one gone");
    }

    /// The macOS look lists only the processes with the id or `app-server`
    /// that may be an agent's program (`agent_of`), whatever else has those
    /// words: Sheepy's own chat helpers have both in their command line,
    /// in a hundred kilobytes of source, and a shell's `-c` or an editor
    /// may name the id. An agent at a path with spaces, or run by node, is
    /// still listed. Before, every line with either word was, each read
    /// again and split, the helpers' too.
    #[test]
    fn a_macos_look_lists_only_what_may_be_an_agent() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let editor = home.join("Apps/My Editor.app/Contents/Resources/codex");
        home.write(
            editor.strip_prefix(home.path()).unwrap().to_str().unwrap(),
            "",
        );
        let editor = editor.display().to_string();
        let source = "import sys; # app-server SID ".repeat(2000);
        let helper = format!("python3 -I -c {source} --session SID");
        let lines = [
            helper.as_str(),
            "/bin/sh -c claude --resume SID",
            &format!("{editor} app-server"),
            "node /h/bin/claude --resume SID",
            "vim notes-SID.md",
        ];
        let listed: Vec<fake::Process> = lines
            .iter()
            .enumerate()
            .map(|(i, line)| fake::Process::new(me, 61 + i as u64, 1, line))
            .collect();
        fake::processes(home.path(), &listed);
        fake::runs_on(home.path(), "Darwin");
        let (out, code) = look("");
        assert_eq!(
            (out.as_str(), code),
            (
                format!(
                    "U {me}\nA 63 {me} {editor}\x1f\x1fapp-server\n\
                     A 64 {me} node\x1f\x1f/h/bin/claude\x1f--resume\x1fSID\n"
                )
                .as_str(),
                Some(0)
            )
        );
        assert_eq!(copy_in(&out, "SID", &[]), Some(64));
    }

    /// Every agent's program, by each name its process has (agents.json's
    /// `processNames`, as `agent_of` knows them), is one the macOS look
    /// lists with the id, at a path or not: its `agentish` names them
    /// itself, and an agent added to `Agent` but not there would be missed
    /// on every Mac.
    #[test]
    fn the_macos_look_lists_every_agents_program() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let names: Vec<&str> = Agent::ALL
            .into_iter()
            .flat_map(|a| a.process_names().iter().map(String::as_str))
            .collect();
        assert!(names.contains(&"kiro-cli-chat"), "{names:?}");
        let lines: Vec<String> = names
            .iter()
            .flat_map(|n| [format!("{n} x SID"), format!("/opt/bin/{n} x SID")])
            .collect();
        let listed: Vec<fake::Process> = lines
            .iter()
            .enumerate()
            .map(|(i, line)| fake::Process::new(me, 100 + i as u64, 1, line))
            .collect();
        fake::processes(home.path(), &listed);
        fake::runs_on(home.path(), "Darwin");
        let (out, code) = look("");
        assert_eq!(code, Some(0));
        for (i, line) in lines.iter().enumerate() {
            let program = line.split(' ').next().unwrap();
            let args: Vec<&str> = line.split(' ').collect();
            assert!(agent_of(&args).is_some(), "{line}");
            assert!(
                out.contains(&format!("\nA {} {me} {program}\x1f", 100 + i)),
                "{line}: {out}"
            );
        }
    }

    /// What a copy to move is doing, as its record or its log says: idle, or
    /// nothing said, moves; working or waiting for the person doesn't; and
    /// what Sheepy can't tell isn't idle either, so a turn it doesn't know
    /// of is never ended by a move.
    #[test]
    fn what_sheepy_cant_tell_of_a_copy_isnt_idle() {
        assert_eq!(not_idle(None, "vps"), None);
        assert_eq!(not_idle(Some("idle"), "vps"), None);
        let busy = not_idle(Some("busy"), "vps").unwrap();
        assert!(busy.starts_with("It's working on vps now"), "{busy}");
        let waiting = not_idle(Some("waiting"), "vps").unwrap();
        assert!(
            waiting.starts_with("It's waiting for an answer on vps"),
            "{waiting}"
        );
        assert_eq!(
            not_idle(Some("compacting"), "vps").as_deref(),
            Some(
                "Sheepy can't tell whether it's working on vps (it says \"compacting\"), so it \
                 was left running there."
            )
        );
    }

    /// macOS's `B <pid> <start>` is the start of a process named, as STOP
    /// checks it before it ends it (`told_by`); a line with no start, or of
    /// a pid that isn't one, tells nothing, and a copy whose start nothing
    /// tells isn't taken over. Linux's start time tells it there.
    #[test]
    fn a_copy_is_told_by_its_start_or_not_taken_over() {
        let me = fake::my_uid();
        let a = format!("U {me}\nA 7 {me} claude\x1f\x1f--resume\x1fSID\n");
        let held = |b: &str| {
            let mut copies = copies_in(&format!("{a}{b}"), "SID", &[7]);
            assert_eq!(copies.held.len(), 1, "{b}");
            copies.held.remove(0)
        };
        let start = "Thu Jan 1 00:00:07 1970";
        let h = held(&format!("B 7 {start}\nB 8 Fri\n"));
        assert_eq!(h.born.as_deref(), Some(start));
        assert_eq!(told_by(&h, "vps"), Ok((None, Some(start.into()))));
        let refused = "Sheepy can't tell when the copy on vps started, so it can't make sure \
                       it ends that process and no other, and it was left running there.";
        for b in ["", "B 7 \n", "B 7\n", "B x Thu\n", "B 8 Fri\n"] {
            let h = held(b);
            assert_eq!(h.born, None, "{b}");
            assert_eq!(told_by(&h, "vps"), Err(refused.into()), "{b}");
        }
        let linux = held(&stat_line(7, 1, "claude", 1007));
        assert_eq!(told_by(&linux, "vps"), Ok((Some("1007".into()), None)));
    }

    /// RESUMERS itself, run with `tree` (`$2`) on a machine whose processes
    /// the test states (`fake::processes`): its lines and exit code.
    fn look(tree: &str) -> (String, Option<i32>) {
        let out = fake::command("sh")
            .args(["-c", RESUMERS, "sh", "SID", tree])
            .output()
            .unwrap();
        (
            String::from_utf8_lossy(&out.stdout).into(),
            out.status.code(),
        )
    }

    /// The programs RESUMERS starts itself (not those they start), by name,
    /// run with the processes `named` (`$3`) on a machine whose programs
    /// are counted (`count_programs`): its lines, and those names.
    fn look_counted(home: &fake::Home, named: &str) -> (String, Vec<String>) {
        let started = home.join("started");
        let _ = std::fs::remove_file(&started);
        // The shell itself by its path: not counted, nor without COUNT_TO.
        let out = fake::command("/bin/sh")
            .args(["-c", RESUMERS, "sh", "SID", "", named])
            .env("COUNT_TO", &started)
            .output()
            .unwrap();
        let names = std::fs::read_to_string(&started).unwrap_or_default();
        (
            String::from_utf8_lossy(&out.stdout).into(),
            names.lines().map(String::from).collect(),
        )
    }

    /// From now on, each program on `home`'s machine's PATH notes its name
    /// in `$COUNT_TO` as it starts, when that's set, and runs as before,
    /// without it: what it starts isn't noted.
    fn count_programs(home: &fake::Home) {
        let bin = home.join(".harness/bin");
        let real = home.join(".harness/uncounted");
        std::fs::create_dir_all(&real).unwrap();
        for entry in std::fs::read_dir(&bin).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_str().unwrap().to_string();
            let target = match std::fs::read_link(&path) {
                Ok(target) => target,
                // The harness's own (ps, lsof…), moved beside.
                Err(_) => {
                    std::fs::rename(&path, real.join(&name)).unwrap();
                    real.join(&name)
                }
            };
            let _ = std::fs::remove_file(&path);
            fake::write_program(
                &path,
                &format!(
                    "#!/bin/sh\n[ -z \"${{COUNT_TO-}}\" ] || echo '{name}' >> \"$COUNT_TO\"\n\
                     exec /usr/bin/env -u COUNT_TO '{}' \"$@\"\n",
                    target.display()
                ),
            );
        }
    }

    /// Each program a look starts costs tens of milliseconds on a Mac, more
    /// when it's busy (each is checked before it runs, by endpoint security
    /// software too), against about one on Linux: the macOS look starts a
    /// few, the same few however many processes have the id or are named,
    /// and none for each. Before, it started about 40 for one copy, and
    /// eight more for each other: a look took seconds.
    #[test]
    fn a_macos_look_starts_a_few_programs_however_many_processes_run() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let lock = "/h/.codex/thread-writer-locks/SID.lock";
        let open = [lock];
        let lines: Vec<String> = (0..30)
            .map(|i| format!("claude --resume SID --name {i}"))
            .collect();
        let machine = |copies: usize, server: bool| {
            let mut list: Vec<fake::Process> = lines[..copies]
                .iter()
                .enumerate()
                .map(|(i, line)| fake::Process::new(me, 100 + i as u64, 1, line))
                .collect();
            if server {
                let mut server = fake::Process::new(me, 90, 1, "codex app-server");
                server.open = &open;
                list.push(server);
            }
            list.push(fake::Process::new(me, 50, 1, "zsh"));
            fake::processes(home.path(), &list);
            for i in 0..copies {
                let pid = 100 + i;
                home.write(
                    &format!(".claude/sessions/{pid}.json"),
                    &format!(r#"{{"pid": {pid}, "sessionId": "SID"}}"#),
                );
            }
        };
        fake::runs_on(home.path(), "Darwin");
        count_programs(&home);
        // Claude Code's copies, the one taken over named.
        let started = |copies: usize, server: bool, named: &str| {
            machine(copies, server);
            let (out, mut names) = look_counted(&home, named);
            let last = 100 + copies - 1;
            assert!(out.contains(&format!("\nA {last} {me} ")), "{out}");
            assert_eq!(out.contains(&format!("\nF 90 {lock}\n")), server, "{out}");
            // Some run side by side (lsof, and what ends it if it hangs).
            names.sort();
            // Where a test runs this on Linux, GNU's stat after BSD's fails.
            if let Some(i) = names.iter().position(|n| n == "stat")
                && names.get(i + 1).is_some_and(|n| n == "stat")
                && cfg!(target_os = "linux")
            {
                names.remove(i);
            }
            names
        };
        let few = started(1, false, "100");
        assert_eq!(started(30, false, "100"), few, "none for each process");
        assert!(few.len() <= 11, "{few:?}");
        // With a Codex app-server, its open files read for its locks: a
        // few more for it, as for each process named.
        let with_server = started(1, true, "100");
        assert_eq!(started(30, true, "100"), with_server);
        assert!(with_server.len() <= few.len() + 3, "{with_server:?}");
    }

    /// Kiro's leases, on macOS, are read and the processes above each
    /// engine told by the programs the look starts anyway (its awk and the
    /// shell's builtins): the same few as for its Kiro with no lease, with one
    /// Kiro or thirty, each a launcher, its screen and its engine, holding a
    /// lease, the one taken over named.
    #[test]
    fn a_macos_look_starts_no_program_for_kiros_leases() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let engine = "/opt/kiro/node /opt/kiro/acp-server.js";
        let lines: Vec<[String; 2]> = (0..30)
            .map(|i| {
                [
                    format!("kiro-cli chat --agent a{i}"),
                    format!("/opt/kiro/kiro-cli-chat chat --agent a{i}"),
                ]
            })
            .collect();
        let machine = |kiros: usize, leases: bool| {
            let mut list = vec![fake::Process::new(me, 50, 1, "zsh")];
            for (i, [cli, chat]) in lines[..kiros].iter().enumerate() {
                let pid = 100 + 10 * i as u64;
                list.push(fake::Process::new(me, pid, 50, cli));
                list.push(fake::Process::new(me, pid + 1, pid, chat));
                list.push(fake::Process::new(me, pid + 2, pid + 1, engine));
                let id = if i == 0 {
                    "SID".into()
                } else {
                    format!("sess_{i}")
                };
                if !leases {
                    continue;
                }
                home.write(
                    &format!(".kiro/session-leases/{id}.lease"),
                    &format!(
                        r#"{{"pid":{},"parentPid":{},"clientName":"kiro-cli"}}"#,
                        pid + 2,
                        pid + 1
                    ),
                );
            }
            fake::processes(home.path(), &list);
        };
        fake::runs_on(home.path(), "Darwin");
        count_programs(&home);
        machine(1, false);
        let (out, mut none) = look_counted(&home, "100");
        assert!(out.contains("\nA 100 ") && !out.contains("\nK "), "{out}");
        none.sort();
        let _ = std::fs::remove_dir_all(home.join(".kiro"));
        for kiros in [1, 30] {
            machine(kiros, true);
            let (out, mut names) = look_counted(&home, "100");
            names.sort();
            assert_eq!(names, none, "{kiros} Kiros");
            for line in ["K 100 SID", "K 101 SID", "A 100 ", "A 101 "] {
                assert!(out.contains(&format!("\n{line}")), "{line}: {out}");
            }
            let last = 100 + 10 * (kiros as u64 - 1);
            assert_eq!(
                out.contains(&format!("\nK {last} sess_{}\n", kiros - 1)),
                kiros > 1,
                "{out}"
            );
            assert!(!out.contains("\nE "), "{out}");
            assert!(
                !out.contains(&format!("\nA {} ", 100 + 10)),
                "another's: {out}"
            );
        }
    }

    /// RESUMERS itself, on Linux (its /proc) and macOS (ps): it reads only
    /// the processes whose command line has the id, and those its records
    /// name, each with its account; every process's parent only when one
    /// is left out; not a zombie, whose command line is gone. Its lines are
    /// what `copies_in` reads. A /proc that can't be read is exit 3.
    #[test]
    fn the_look_for_copies_reads_the_processes_with_the_id() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let other = me + 1;
        let mut zombie = fake::Process::new(me, 70, 1, "claude --resume SID");
        zombie.zombie = true;
        fake::processes(
            home.path(),
            &[
                fake::Process::new(me, 20, 1, "claude --resume SID"),
                fake::Process::new(other, 30, 1, "claude --resume SID"),
                fake::Process::new(me, 40, 1, "claude"),
                fake::Process::new(me, 50, 1, "zsh"),
                fake::Process::new(me, 60, 1, r"sh -c echo\ SID\n"),
                zombie,
            ],
        );
        let r40 = r#"{"pid": 40, "sessionId": "SID"}"#;
        home.write(".claude/sessions/40.json", r40);
        home.write(
            ".claude/sessions/50.json",
            r#"{"pid": 50, "sessionId": "OTHER"}"#,
        );
        home.write(".claude/sessions/x.json", r#"{"sessionId": "SID"}"#);
        // Its records' processes first, then those with the id, each its
        // stat, then its account and argv; a backslash is no escape.
        let read = |pid: u64, comm: &str, uid: u32, argv: &str| {
            format!(
                "{}A {pid} {uid} {argv}\n",
                stat_line(pid, 1, comm, 1000 + pid)
            )
        };
        let found = [
            read(40, "claude", me, "claude\x1f"),
            read(20, "claude", me, "claude\x1f--resume\x1fSID\x1f"),
            read(30, "claude", other, "claude\x1f--resume\x1fSID\x1f"),
            read(60, "sh", me, "sh\x1f-c\x1fecho\\\x1fSID\\n\x1f"),
        ]
        .concat();
        let (out, code) = look("");
        assert_eq!(out, format!("U {me}\nR 40 {r40}\n{found}"));
        assert_eq!(code, Some(0));
        assert_eq!(copy_in(&out, "SID", &[]), Some(20));
        assert_eq!(copy_in(&out, "SID", &[20]), Some(40), "its record");
        // With one to leave out, every process's parent comes first, the
        // zombie's too.
        let (out, _) = look("tree");
        let every = "P 1 0\nP 20 1\nP 30 1\nP 40 1\nP 50 1\nP 60 1\nP 70 1\n";
        assert_eq!(out, format!("U {me}\nR 40 {r40}\n{every}{found}"));
        assert_eq!(
            copies_in(&out, "SID", &[1]).left_out.len(),
            7,
            "all under init"
        );
        // macOS: from one ps listing, filtered, each split again; not the
        // shell, which can't be an agent (`agent_of`) whatever it names.
        fake::runs_on(home.path(), "Darwin");
        let (out, code) = look("");
        assert_eq!(
            out,
            format!(
                "U {me}\nR 40 {r40}\nA 20 {me} claude\x1f\x1f--resume\x1fSID\n\
                 A 30 {other} claude\x1f\x1f--resume\x1fSID\nA 40 {me} claude\x1f\n"
            )
        );
        assert_eq!(code, Some(0));
        assert_eq!(copy_in(&out, "SID", &[20]), Some(40));
        let (out, _) = look("tree");
        assert!(
            out.starts_with(&format!("U {me}\nR 40 {r40}\nP 1 0\nP 20 1\nP 30 1\n")),
            "{out}"
        );
        assert!(RESUMERS.contains(&format!("ps {}", fake::PROCESS_LIST)));
        // A Linux machine whose /proc can't be read.
        fake::runs_on(home.path(), "Linux");
        std::fs::remove_dir_all(home.join(".harness/proc")).unwrap();
        assert_eq!(look(""), (format!("U {me}\nR 40 {r40}\n"), Some(3)));
    }

    /// What a process runs now is its record's, where the record is proven
    /// that process's (pr-79-round7.md, defect 1): a Claude Code started
    /// `--resume SID` that went on with another conversation (/clear,
    /// /resume) isn't a copy. Named processes are read whatever their
    /// command line says (to confirm one before ending it), with the
    /// conversation's Codex writer lock where they have it open
    /// (pr-79-round8.md, defect 1; pr-79-round9.md, defect 3), on Linux and
    /// macOS (defect 7, mutant P), and no other file; the files are
    /// read in batches, and a batch read that fails is "can't read"
    /// (round 7, defect 4), never "nothing"; with no xargs, it says so
    /// (round 8, defect 3). On macOS lsof that fails or doesn't answer in
    /// time is no answer either (pr-79-round11.md, defect 6), and a
    /// process named that has ended isn't asked of it.
    #[test]
    fn a_look_reads_what_each_process_runs_now() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let log = "/h/.codex/thread-writer-locks/SID.lock";
        let deleted = format!("{log} (deleted)");
        let mut codex = fake::Process::new(me, 90, 1, "codex");
        let open = [
            "/h/notes.md",
            deleted.as_str(),
            "/h/rollout-x-SID.jsonl",
            "/h/SID.lock",
        ];
        codex.open = &open;
        fake::processes(
            home.path(),
            &[
                fake::Process::new(me, 20, 1, "claude --resume SID"),
                fake::Process::new(me, 21, 1, "claude --resume SID"),
                codex,
            ],
        );
        let left = r#"{"pid": 20, "sessionId": "Y", "procStart": "1020"}"#;
        let stale = r#"{"pid": 21, "sessionId": "Y", "procStart": "999"}"#;
        home.write(".claude/sessions/20.json", left);
        home.write(".claude/sessions/21.json", stale);
        let look_named = |named: &str| {
            let out = fake::command("sh")
                .args(["-c", RESUMERS, "sh", "SID", "", named])
                .output()
                .unwrap();
            (
                String::from_utf8_lossy(&out.stdout).to_string(),
                out.status.code(),
            )
        };
        let read = |pid: u64, comm: &str, argv: &str| {
            format!(
                "{}A {pid} {me} {argv}\n",
                stat_line(pid, 1, comm, 1000 + pid)
            )
        };
        let expected = format!(
            "U {me}\n{}R 20 {left}\n{}R 21 {stale}\n{}F 90 {log}\n",
            read(20, "claude", "claude\x1f--resume\x1fSID\x1f"),
            read(21, "claude", "claude\x1f--resume\x1fSID\x1f"),
            read(90, "codex", "codex\x1f"),
        );
        let (out, code) = look_named("90");
        assert_eq!((out.as_str(), code), (expected.as_str(), Some(0)));
        // 20 runs Y now; 21's record isn't its own (another start): its
        // command line counts.
        assert_eq!(copy_in(&out, "SID", &[]), Some(21));
        assert_eq!(copies_in(&out, "SID", &[21, 90]).found, None);
        assert_eq!(
            copies_in(&out, "SID", &[21]).found,
            Some(Elsewhere::Process(90)),
            "a Codex with it loaded runs it"
        );
        let codex_with_its_log = Held {
            pid: 90,
            agent: Agent::Codex,
            started: Some("1090".into()),
            born: None,
            status: None,
            trusts_all: false,
        };
        assert_eq!(copies_in(&out, "SID", &[90]).held, [codex_with_its_log]);
        assert_eq!(copies_in(&out, "SID", &[20]).held, [], "it runs Y");
        assert_eq!(
            look_named("").0,
            expected
                .replace(&read(90, "codex", "codex\x1f"), "")
                .replace(&format!("F 90 {log}\n"), ""),
            "only those named"
        );

        // The same, a file at a time.
        let xargs = home.join(".harness/bin/xargs");
        let real = std::fs::read_link(&xargs).unwrap();
        fake::write_program(
            &xargs,
            &format!("#!/bin/sh\nexec {} -n 1 \"$@\"\n", real.display()),
        );
        assert_eq!(look_named("90").0, expected);
        fake::write_program(&xargs, "#!/bin/sh\nexit 126\n");
        assert_eq!(look_named("90"), (format!("U {me}\n"), Some(3)));
        std::fs::remove_file(&xargs).unwrap();
        assert_eq!(look_named("90"), (format!("U {me}\n"), Some(4)), "no xargs");

        // macOS: the processes named, though their line lacks the id, and
        // their open files as lsof names them.
        fake::runs_on(home.path(), "Darwin");
        let (out, code) = look_named("90");
        assert_eq!(
            (out.as_str(), code),
            (
                format!(
                    "U {me}\nA 20 {me} claude\x1f\x1f--resume\x1fSID\nR 20 {left}\n\
                     A 21 {me} claude\x1f\x1f--resume\x1fSID\nR 21 {stale}\nA 90 {me} codex\x1f\n\
                     F 90 {log}\n"
                )
                .as_str(),
                Some(0)
            )
        );
        assert_eq!(copies_in(&out, "SID", &[90]).held.len(), 1);
        let calls = fake::lsof_calls(home.path()).len();
        assert_eq!(look_named("4444 90"), (out, code), "4444 has ended");
        assert_eq!(
            fake::lsof_calls(home.path())[calls..],
            ["-w -n -P -p 90 -Fn"]
        );
        // lsof's last word, and the look's code.
        let failing = || {
            let out = fake::command("sh")
                .args(["-c", RESUMERS, "sh", "SID", "", "90"])
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            assert!(!stdout.contains("\nF "), "{stdout}");
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            let said = stderr.lines().last().unwrap_or("").to_string();
            (out.status.code(), said)
        };
        let lsof = home.join(".harness/bin/lsof");
        fake::write_program(&lsof, "#!/bin/sh\necho 'lsof: no' >&2\nexit 1\n");
        assert_eq!(failing(), (Some(5), "lsof failed (exit 1)".into()));
        fake::write_program(&lsof, "#!/bin/sh\nexec sleep 30\n");
        let asked = std::time::Instant::now();
        let hangs = failing();
        let waited = asked.elapsed();
        assert!(
            waited < std::time::Duration::from_secs(20),
            "lsof given 5 s: {waited:?}"
        );
        assert_eq!(hangs, (Some(5), "lsof didn't answer in 5 s".into()));
    }

    /// On macOS a Claude Code's record counts over its command line when
    /// it was written since the process started (pr-79-round8.md, defect
    /// 2): a pid used again leaves only an older one. Its age is ps's.
    #[test]
    fn a_macos_record_written_since_its_process_started_is_its_own() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        fake::runs_on(home.path(), "Darwin");
        let mut process = fake::command("sleep").arg("30").spawn().unwrap();
        let pid = u64::from(process.id());
        let listed = fake::Process::new(me, pid, 1, "claude --resume SID");
        fake::processes(home.path(), &[listed]);
        let record = format!(r#"{{"pid": {pid}, "sessionId": "Y"}}"#);
        let path = home.write(&format!(".claude/sessions/{pid}.json"), &record);
        let written = |at: std::time::SystemTime| {
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(at).unwrap();
        };
        let now = std::time::SystemTime::now();
        written(now + std::time::Duration::from_secs(60));
        let (out, _) = look("");
        assert_eq!(
            out,
            format!(
                "U {me}\nA {pid} {me} claude\x1f\x1f--resume\x1fSID\nR {pid} {record}\nO {pid}\n"
            )
        );
        assert_eq!(copy_in(&out, "SID", &[]), None, "it runs Y now");
        written(now - std::time::Duration::from_secs(3600));
        let (out, _) = look("");
        assert!(!out.contains("\nO "), "{out}");
        assert_eq!(copy_in(&out, "SID", &[]), Some(pid), "another's record");
        let _ = process.kill();
        let _ = process.wait();
    }

    /// The processes a move would end are confirmed by what they run now
    /// (pr-79-round8.md, defects 1 and 7): a Claude Code by its record or
    /// command line; an interactive Codex only by the conversation's log
    /// it has open (whatever its command line: `resume --last` too, defect
    /// 5), never by its command line or a record at its pid; any other
    /// Codex program, another account's, or a Claude Code that names
    /// neither, never.
    #[test]
    fn a_process_to_end_is_confirmed_by_what_it_runs_now() {
        let log = "F {pid} /h/.codex/thread-writer-locks/SID.lock\n";
        let with_log = |pid: u64, argv: &str| {
            format!(
                "A {pid} 7 {argv}\n{}",
                log.replace("{pid}", &pid.to_string())
            )
        };
        let listing = [
            "U 7\n".to_string(),
            with_log(90, "codex\x1f"),
            "A 91 7 codex\x1fresume\x1fOTHER\n".into(),
            "A 92 7 codex\x1fresume\x1fSID\n".into(),
            with_log(93, "codex\x1fapp-server"),
            with_log(94, "codex-linux-sandbox\x1f--\x1fbash"),
            "A 95 7 claude\x1f\n".into(),
            format!(
                "{}R 96 {{\"sessionId\": \"OTHER\"}}\n",
                with_log(96, "codex\x1fresume\x1fOTHER")
            ),
            with_log(97, "codex\x1f").replace("A 97 7", "A 97 8"),
            "A 98 7 claude\x1f-r\x1fSID\n".into(),
            with_log(99, "codex\x1fresume\x1f--last"),
            "A 80 7 claude\x1f--resume\x1fSID\nR 80 {\"sessionId\": \"Y\"}\nO 80\n".into(),
            "A 81 7 claude\x1f--resume\x1fSID\nR 81 {\"sessionId\": \"Y\"}\n".into(),
            "A 82 7 claude\x1f\nR 82 {\"sessionId\": \"SID\"}\nO 82\n".into(),
        ]
        .concat();
        let held = |pid: u64| -> Vec<(u64, Agent)> {
            copies_in(&listing, "SID", &[pid])
                .held
                .iter()
                .map(|h| (h.pid, h.agent))
                .collect()
        };
        for (pid, agent) in [
            (90, Agent::Codex),
            (96, Agent::Codex),
            (98, Agent::Claude),
            (99, Agent::Codex),
            (81, Agent::Claude),
            (82, Agent::Claude),
        ] {
            assert_eq!(held(pid), [(pid, agent)], "{pid}");
        }
        for pid in [91, 92, 93, 94, 95, 97, 80] {
            assert_eq!(held(pid), [], "{pid}");
        }
        let unloaded: String = listing
            .lines()
            .filter(|l| !l.starts_with("F "))
            .map(|l| format!("{l}\n"))
            .collect();
        assert_eq!(
            copy_in(&unloaded, "SID", &[81, 82, 92, 98]),
            None,
            "80 runs Y"
        );
        assert_eq!(
            copy_in(&listing, "SID", &[81, 82, 92, 98]),
            Some(90),
            "a Codex with it loaded runs it, whatever it is"
        );
    }

    /// RESUMERS on a machine whose processes the test states, asked about
    /// the processes `named` (`$3`): its lines and exit code.
    fn look_named(named: &str) -> (String, Option<i32>) {
        let out = fake::command("sh")
            .args(["-c", RESUMERS, "sh", "SID", "", named])
            .output()
            .unwrap();
        (
            String::from_utf8_lossy(&out.stdout).into(),
            out.status.code(),
        )
    }

    /// The pids `copies_in` confirms of `except` in `listing`.
    fn held_of(listing: &str, except: &[u64]) -> Vec<u64> {
        let copies = copies_in(listing, "SID", except);
        copies.held.iter().map(|h| h.pid).collect()
    }

    /// A Codex is confirmed by what it has loaded (pr-79-round9.md): this
    /// conversation, by its writer lock, which keeps its id when an edited
    /// prompt gives it a new log (defect 3); and no other conversation but
    /// its sub-agents' (defect 2): not after /new (the new one's lock, no
    /// log yet) or /resume Y (Y's lock and log) in it, but with sub-agents,
    /// and theirs (by their logs, whatever their names), it is. On Linux
    /// and macOS.
    #[test]
    fn a_codex_is_confirmed_by_the_conversations_it_has_loaded() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let dir = home.join(".codex/sessions/2026/12/18");
        let lock = |id: &str| format!("{}/.codex/thread-writer-locks/{id}.lock", home.display());
        let log = |name: &str, parent: Option<&str>| {
            let parent = parent.map_or(String::new(), |p| format!(r#","parent_thread_id":"{p}""#));
            let first = format!(
                r#"{{"type":"session_meta","payload":{{"id":"x","base_instructions":"say \"parent_thread_id\":\"SID\""{parent}}}}}"#
            );
            let path = dir.join(format!("rollout-2026-12-18T10-00-00-{name}.jsonl"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(&path, format!("{first}\n{{}}\n")).unwrap();
            path.display().to_string()
        };
        let own = log("SID", None);
        let edited = log("SID_0199aaaa-0000-7000-8000-000000000000", None);
        let other = log("Y", None);
        let sub = log("Z", Some("SID"));
        // Its sub-agent's, whose prompt was edited.
        let subs_sub = log("W_0199bbbb-0000-7000-8000-000000000000", Some("Z"));
        // A sub-agent with its log from before an edited prompt open too.
        let (before, after) = (
            log("V", Some("SID")),
            log("V_0199cccc-0000-7000-8000-000000000000", Some("SID")),
        );
        // A conversation of its own whose later lines name this one.
        let mentions = log("Q", None);
        let meta = std::fs::read_to_string(&mentions).unwrap();
        let first = meta.lines().next().unwrap();
        let later = r#"{"type":"event_msg","payload":{"parent_thread_id":"SID"}}"#;
        std::fs::write(&mentions, format!("{first}\n{later}\n")).unwrap();
        let opened = [
            // Codex's coordination file and another that isn't a lock of a
            // conversation's (pr-79-round10.md, defect 5).
            (
                87,
                vec![lock("SID"), own.clone(), lock(".coordination"), lock("x y")],
            ),
            (88, vec![lock("SID"), own.clone(), lock("V"), before, after]),
            (89, vec![lock("SID"), own.clone(), lock("Q"), mentions]),
            (90, vec![lock("SID"), edited]),
            (91, vec![lock("SID"), own.clone(), lock("NEW")]),
            (92, vec![lock("SID"), own.clone(), lock("Y"), other]),
            (
                93,
                vec![lock("SID"), own, lock("Z"), sub, lock("W"), subs_sub],
            ),
        ];
        let paths: Vec<Vec<&str>> = opened
            .iter()
            .map(|(_, files)| files.iter().map(String::as_str).collect())
            .collect();
        let listed: Vec<fake::Process> = opened
            .iter()
            .zip(&paths)
            .map(|((pid, _), files)| {
                let mut p = fake::Process::new(me, *pid, 1, "codex resume SID");
                p.open = files;
                p
            })
            .collect();
        fake::processes(home.path(), &listed);
        for os in ["Linux", "Darwin"] {
            fake::runs_on(home.path(), os);
            let (out, code) = look_named("87 88 89 90 91 92 93");
            assert_eq!(code, Some(0), "{os}");
            let lines: Vec<&str> = out
                .lines()
                .filter(|l| l.starts_with("F ") || l.starts_with("L "))
                .collect();
            assert_eq!(
                lines,
                [
                    format!("F 87 {}", lock("SID")),
                    format!("F 88 {}", lock("SID")),
                    "L 88 V SID".into(),
                    format!("F 89 {}", lock("SID")),
                    "L 89 Q -".into(),
                    format!("F 90 {}", lock("SID")),
                    format!("F 91 {}", lock("SID")),
                    "L 91 NEW ?".into(),
                    format!("F 92 {}", lock("SID")),
                    "L 92 Y -".into(),
                    format!("F 93 {}", lock("SID")),
                    "L 93 Z SID".into(),
                    "L 93 W Z".into(),
                ],
                "{os}"
            );
            assert_eq!(held_of(&out, &[87]), [87], "{os}: no other conversation's");
            assert_eq!(held_of(&out, &[88]), [88], "{os}: a sub-agent's two logs");
            assert_eq!(
                held_of(&out, &[89]),
                [0; 0],
                "{os}: only the first line tells"
            );
            assert_eq!(held_of(&out, &[90]), [90], "{os}: an edited prompt's log");
            assert_eq!(held_of(&out, &[91]), [0; 0], "{os}: after /new");
            assert_eq!(held_of(&out, &[92]), [0; 0], "{os}: after /resume Y");
            assert_eq!(held_of(&out, &[93]), [93], "{os}: with its sub-agents");
            let copies = copies_in(&out, "SID", &[89, 91, 92]);
            assert_eq!(
                (copies.busy, copies.unsent, copies.untied),
                (vec![89, 92], vec![91], vec![]),
                "{os}"
            );
        }
    }

    /// What a Codex has loaded besides a conversation is all its own when
    /// each descends from it through sub-agents also loaded; another
    /// conversation's when one descends from none (`-`); else one not
    /// written to yet when one descends from one whose log isn't open
    /// (`?`: after /new, or a sub-agent starting; pr-79-round11.md, defect
    /// 5); else, when one can't be tied (its parent not loaded, a loop of
    /// parents), Sheepy can't tell (pr-79-round10.md, defect 7). An `L`
    /// line cut short says nothing.
    #[test]
    fn a_codexs_other_conversations_are_its_own_only_through_sub_agents() {
        use Besides::*;
        assert_eq!(besides(&[], "X"), SubAgents);
        assert_eq!(besides(&[("W", "Z"), ("Z", "X")], "X"), SubAgents);
        assert_eq!(besides(&[("W", "Z")], "X"), Untied, "its parent not loaded");
        assert_eq!(besides(&[("A", "B"), ("B", "A")], "X"), Untied, "a loop");
        assert_eq!(besides(&[("Y", "?")], "X"), Unsent, "its log not open");
        assert_eq!(besides(&[("W", "Y"), ("Y", "?")], "X"), Unsent, "of one");
        assert_eq!(
            besides(&[("W", "Z"), ("Y", "?")], "X"),
            Unsent,
            "whatever can't be tied"
        );
        assert_eq!(besides(&[("Y", "")], "X"), Untied, "cut short");
        assert_eq!(besides(&[("Y", "-")], "X"), Others, "of its own");
        assert_eq!(
            besides(&[("W", "Y"), ("Y", "-")], "X"),
            Others,
            "a sub-agent of it"
        );
        assert_eq!(
            besides(&[("N", "?"), ("Y", "-")], "X"),
            Others,
            "another, whatever else"
        );
        assert_eq!(besides(&[("N", "?"), ("Z", "X")], "X"), Unsent);
        let cut = "U 7\nA 90 7 codex\x1f\nF 90 /h/SID.lock\nL 90\nL x Y -\n";
        assert_eq!(held_of(cut, &[90]), [90]);
    }

    /// RESUMERS lists each process with `app-server` in its command line,
    /// and reads which of them has this conversation loaded (its writer
    /// lock), on Linux and macOS: Codex's shared background server, which
    /// runs it for a terminal `codex` that holds nothing itself
    /// (pr-79-round9.md, defect 1). Of the others it has loaded, nothing.
    #[test]
    fn a_look_reads_whether_codexs_shared_server_has_it() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let locks = "/h/.codex/thread-writer-locks";
        let open = [format!("{locks}/SID.lock"), format!("{locks}/Q.lock")];
        let open: Vec<&str> = open.iter().map(String::as_str).collect();
        let mut server = fake::Process::new(me, 95, 1, "codex app-server --listen unix://");
        server.open = &open;
        fake::processes(
            home.path(),
            &[fake::Process::new(me, 94, 1, "codex resume SID"), server],
        );
        for (os, argv) in [
            ("Linux", "codex\x1fapp-server\x1f--listen\x1funix://\x1f"),
            ("Darwin", "codex\x1f\x1fapp-server\x1f--listen\x1funix://"),
        ] {
            fake::runs_on(home.path(), os);
            let (out, code) = look_named("94");
            assert_eq!(code, Some(0), "{os}");
            assert!(out.contains(&format!("A 95 {me} {argv}\n")), "{os}: {out}");
            let files: Vec<&str> = out
                .lines()
                .filter(|l| l.starts_with("F ") || l.starts_with("L "))
                .collect();
            assert_eq!(files, [format!("F 95 {locks}/SID.lock")], "{os}");
            let copies = copies_in(&out, "SID", &[94]);
            assert_eq!((copies.served, copies.held), (true, vec![]), "{os}");
        }
    }

    /// Ending a Codex whose conversation Codex's shared background server
    /// runs (pr-79-round9.md, defect 1), or that runs other conversations
    /// too (defect 2), or one with no message yet, still so a moment later
    /// (pr-79-round11.md, defect 5), or work Sheepy can't tie to one (round
    /// 10, defect 7), ends nothing, and says why and what works.
    #[tokio::test]
    async fn ending_a_codex_it_cant_end_alone_says_why() {
        let lock = format!("/h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock");
        let listing = format!(
            "U 7\nA 106 7 codex\x1fresume\x1f{CLAUDE_SESSION}\n\
             A 50 7 codex\x1fapp-server\x1f--listen\x1funix://\x1f--analytics-default-enabled\n\
             F 50 {lock}\nA 107 7 codex\x1f\nF 107 {lock}\nL 107 Y -\n\
             A 108 7 codex\x1f\nF 108 {lock}\nL 108 NEW ?\n\
             A 109 7 codex\x1f\nF 109 {lock}\nL 109 SUB UNLOADED\n"
        );
        let herdr = core_answering(&[(
            FINDS_PROCESSES,
            Exec::exited(0, &listing, "").answer().script(),
        )]);
        let end = |pid| {
            end_outside(
                Some("eo".into()),
                pid,
                "codex".into(),
                CLAUDE_SESSION.into(),
            )
        };
        assert_eq!(
            end(106).await,
            Err(
                "It runs in Codex's shared background server on eo, which runs all of Codex's \
                 conversations there, so Sheepy can't end just this one, and it was left \
                 running: quit it in its terminal (/quit)."
                    .to_string()
            )
        );
        assert_eq!(
            end(107).await,
            Err(
                "The copy on eo runs other Codex conversations besides this one (after /new \
                 or /resume in it), so Sheepy can't end just this one, and it was left running: \
                 quit it where it runs."
                    .to_string()
            )
        );
        assert_eq!(
            end(108).await,
            Err(
                "The copy on eo has a conversation besides this one that hasn't had a message \
                 yet (one /new started there), so Sheepy can't end just this one, and it was \
                 left running: quit it where it runs."
                    .to_string()
            )
        );
        assert_eq!(
            end(109).await,
            Err(
                "The copy on eo has Codex work besides this conversation that Sheepy can't tie \
                 to it (a sub-agent of a conversation it hasn't loaded), so Sheepy can't end just \
                 this one, and it was left running: quit it where it runs."
                    .to_string()
            )
        );
        // A Claude Code the window names isn't Codex's to run.
        let as_claude = end_outside(
            Some("eo".into()),
            106,
            "claude".into(),
            CLAUDE_SESSION.into(),
        );
        assert_eq!(
            as_claude.await,
            Err(
                "Sheepy can't confirm that the copy on eo still runs it, so it was left \
                 running: quit it where it runs."
                    .to_string()
            )
        );
        assert_eq!(
            herdr.calls(),
            [106, 107, 108, 108, 109, 106].map(|pid| looking_for_processes(
                "eo",
                CLAUDE_SESSION,
                &[pid]
            )),
            "only looked, at 108 twice"
        );
    }

    /// The look's answer `first` the first time it's asked, and `then`
    /// after.
    fn looks_then(first: &str, then: &str) -> (&'static str, String) {
        let [first, then] = [first, then].map(|l| Exec::exited(0, l, "").answer().script());
        (
            FINDS_PROCESSES,
            format!(
                r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {then}; else touch "$HERDR_STAND_IN/looked"; {first}; fi"#
            ),
        )
    }

    /// A Codex to end with a conversation beside it that isn't written to
    /// yet, a sub-agent starting, is looked at again a moment later: once
    /// the sub-agent's log says whose it is, it's ended
    /// (pr-79-round11.md, defect 5).
    #[tokio::test]
    async fn a_codex_whose_sub_agent_was_starting_is_ended_a_moment_later() {
        let lock = format!("/h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock");
        let starting = format!("U 7\nA 110 7 codex\x1f\nF 110 {lock}\nL 110 SUB ?\n");
        let started = starting.replace("SUB ?", &format!("SUB {CLAUDE_SESSION}"));
        let herdr = core_answering(&[
            looks_then(&starting, &started),
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
        ]);
        let ended = end_outside(
            Some("eo".into()),
            110,
            "codex".into(),
            CLAUDE_SESSION.into(),
        );
        assert_eq!(ended.await, Ok("ended".to_string()));
        let calls = herdr.calls();
        let look = looking_for_processes("eo", CLAUDE_SESSION, &[110]);
        assert_eq!(calls[..2], [look.clone(), look], "looked twice");
        assert_eq!(calls.len(), 3, "then ended it: {calls:?}");
    }

    /// Another program's Codex app-server (an editor's) with the
    /// conversation's writer lock open is another copy only when it still
    /// has it a moment later: a Codex starting opens each conversation's
    /// lock for a moment (pr-79-round11.md, defect 2). Its refusal says to
    /// close it there (defect 3).
    #[tokio::test]
    async fn another_programs_codex_is_a_copy_only_while_it_holds_the_conversation() {
        let editors = "U 7\nA 96 7 /x/Editor/codex\x1fapp-server\n";
        let holding =
            format!("{editors}F 96 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n");
        let resume =
            || nothing_else_runs(Some("sx"), CLAUDE_SESSION, &[], &RESUMING, IfServed::Refuse);
        let look = looking_for_processes("sx", CLAUDE_SESSION, &[]);
        {
            let herdr = core_answering(&[looks_then(&holding, editors)]);
            assert_eq!(resume().await, Ok(vec![]), "a moment's sweep");
            assert_eq!(herdr.calls(), [look.clone(), look.clone()]);
        }
        let herdr = core_answering(&[looks_then(&holding, &holding)]);
        assert_eq!(
            resume().await,
            Err(
                "It's open in another program's Codex on sx (an editor's, or the \
                 Codex app's), so nothing was started: close it there, wait until about a minute \
                 after its answer finishes, and a minute at least after it's closed, then resume \
                 it again."
                    .to_string()
            )
        );
        assert_eq!(herdr.calls(), [look.clone(), look]);
    }

    /// A conversation that Codex's shared background server still runs
    /// (its terminal quit less than a minute ago) stops a resume before
    /// anything starts, saying so (pr-79-round9.md, defect 1). A Codex
    /// app-server of one program alone (an editor's, Sheepy's chats') isn't
    /// that server.
    #[tokio::test]
    async fn a_resume_of_what_codexs_shared_server_runs_starts_nothing() {
        let lock = format!("F 50 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n");
        let server = format!("U 7\nA 50 7 /x/codex\x1fapp-server\x1f--listen\x1funix://\n{lock}");
        let mut cases = vec![(
            FINDS_PROCESSES,
            Exec::exited(0, &server, "").answer().script(),
        )];
        cases.extend(nothing_open());
        let _herdr = core_answering(&cases);
        let r = resume_timed(
            &mut timing::Clock::new(),
            Some("rp".into()),
            "/srv/shop".into(),
            CLAUDE_SESSION.into(),
            None,
            Some("codex".into()),
        )
        .await;
        assert_eq!(
            r,
            Err(
                "It runs in Codex's shared background server on rp, which runs all of Codex's \
                 conversations there, so Sheepy can't end just this one, and nothing was \
                 started: quit it in its terminal (/quit), wait until about a minute after its answer finishes, and a minute at least after it's quit, then resume \
                 it again."
                    .to_string()
            )
        );
    }

    /// Codex's shared background server is a Codex `app-server` of this
    /// account listening on a socket, or managed as Codex's daemon; the
    /// conversation is the server's when it has its writer lock. A Codex
    /// app-server of one program alone (an editor's, the desktop app's)
    /// with its lock is another copy of it, in another program
    /// (pr-79-round10.md, defect 4); another account's is neither.
    #[test]
    fn only_codexs_shared_server_runs_the_conversations_of_terminals() {
        let lock = format!("F 50 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n");
        for (line, elsewhere) in [
            (
                "A 50 7 codex\x1fapp-server\n",
                Some(Elsewhere::OtherProgram(50)),
            ),
            (
                "A 50 7 codex\x1fapp-server\x1f--listen\x1fws://127.0.0.1:4000\n",
                Some(Elsewhere::OtherProgram(50)),
            ),
            ("A 50 8 codex\x1fapp-server\x1f--listen\x1funix://\n", None),
        ] {
            let listing = format!("U 7\n{line}{lock}");
            assert_eq!(
                copies_in(&listing, CLAUDE_SESSION, &[]).elsewhere(),
                elsewhere,
                "{line}"
            );
        }
        for line in [
            "A 50 7 codex\x1fapp-server\x1f--managed-daemon\n",
            "A 50 7 codex\x1f-c\x1fx=1\x1fapp-server\x1f--listen\x1funix:///s.sock\n",
            // One of its helpers is of the server too (pr-79-round11.md,
            // defect 1).
            "A 50 7 codex\x1fapp-server\x1fdaemon\x1fpid-update-loop\n",
        ] {
            let listing = format!("U 7\n{line}{lock}");
            assert_eq!(
                copies_in(&listing, CLAUDE_SESSION, &[]).elsewhere(),
                Some(Elsewhere::CodexServer),
                "{line}"
            );
            let unloaded = format!("U 7\n{line}");
            assert_eq!(copies_in(&unloaded, CLAUDE_SESSION, &[]).elsewhere(), None);
        }
    }

    /// The shell's test of which processes are Codex app-servers, and which
    /// of them its shared background server or one of its helpers
    /// (`app_servers`, which STOP and RESUMERS use), is `codex_app_server`'s,
    /// for every option with a value, runtime, extension and architecture,
    /// and each form of a command line (pr-79-round10.md, defects 1 and 3).
    #[test]
    fn the_shells_codex_server_test_is_sheepys() {
        let mut lines: Vec<String> = [
            "codex\x1fapp-server",
            "codex\x1fapp-server\x1f--listen\x1fws://127.0.0.1:4000",
            // After one with more words: none of its words counts.
            "codex\x1fapp-server\x1f--listen\x1funix://",
            "codex\x1fapp-server\x1f--listen",
            "codex\x1f--listen\x1funix://\x1fapp-server",
            "codex\x1f--\x1fapp-server\x1f--managed-daemon",
            "codex\x1f\x1fapp-server\x1f\x1f--listen\x1funix://\x1f",
            "codex app-server --listen unix://",
            "CODEX\x1fapp-server\x1f--managed-daemon",
            "codex\x1fexec\x1fapp-server",
            "codex\x1fapp-server\x1fdaemon\x1fpid-update-loop",
            "codex\x1fapp-server\x1fdaemon",
            "codex\x1f-c\x1fapp-server\x1fapp-server\x1fdaemon\x1fstart",
            "codex\x1fapp-server\x1f--analytics-default-enabled\x1fdaemon",
            "codex\x1fapp-server\x1fdaemon\x1f--managed-daemon",
            "codex\x1fdaemon\x1fapp-server",
            "node\x1f/x/codex.js\x1fapp-server\x1fdaemon\x1fpid-update-loop",
            "codex\x1f-c\x1fapp-server",
            "codex-linux-sandbox\x1fapp-server\x1f--managed-daemon",
            "claude\x1fapp-server\x1f--managed-daemon",
            "sh\x1f-c\x1fcodex app-server --listen unix://",
            "node\x1f--require\x1f/x/hook.js\x1f/x/codex.js\x1fapp-server\x1f--listen\x1funix://",
            "node",
            "/opt/My Apps/codex\x1fapp-server\x1f--managed-daemon",
        ]
        .map(String::from)
        .to_vec();
        for o in CODEX_OPTIONS_WITH_VALUE.split(' ') {
            lines.push(format!(
                "codex\x1f{o}\x1fv\x1fapp-server\x1f--listen\x1funix://"
            ));
            lines.push(format!("codex\x1f{o}\x1fapp-server\x1f--managed-daemon"));
        }
        for rt in INTERPRETERS {
            for o in OPTIONS_WITH_VALUE.split(' ') {
                lines.push(format!(
                    "{rt}\x1f{o}\x1fv\x1f/x/codex.js\x1fapp-server\x1f--managed-daemon"
                ));
            }
            for x in JS_EXTENSIONS {
                lines.push(format!("/usr/bin/{rt}\x1frun\x1f/x/Codex{x}\x1fapp-server"));
                lines.push(format!(
                    "{rt}\x1fcodex{x}\x1fapp-server\x1f--managed-daemon"
                ));
            }
            lines.push(format!("{rt}\x1fcodex\x1fapp-server\x1f--managed-daemon"));
        }
        for a in CODEX_ARCHITECTURES {
            lines.push(format!(
                "/x/codex-{a}unknown-linux-musl\x1fapp-server\x1f--listen\x1funix:///s"
            ));
            lines.push(format!("codex-{}\x1fapp-server", a.trim_end_matches('-')));
        }
        let mut listing: String = lines
            .iter()
            .enumerate()
            .map(|(i, l)| format!("A {i} 7 {l}\n"))
            .collect();
        // A process listed twice is told once.
        listing.push_str(&format!("A 0 7 {}\n", lines[0]));
        let expected: Vec<String> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, l)| {
                // As `copies_in` splits them.
                let args: Vec<&str> = if l.contains('\x1f') {
                    l.split('\x1f').filter(|a| !a.is_empty()).collect()
                } else {
                    l.split_whitespace().collect()
                };
                let kind = match codex_app_server(&args)? {
                    AppServer::Shared => "shared",
                    AppServer::Daemon => "daemon",
                    AppServer::Other => "other",
                };
                Some(format!("{i} 7 {kind}"))
            })
            .collect();
        let kinds = |k: &str| expected.iter().filter(|e| e.ends_with(k)).count();
        assert!(kinds(" shared") > 60 && kinds(" daemon") == 4 && kinds(" other") > 3);
        assert!(expected.len() + 6 < lines.len());
        let home = fake::Home::new();
        home.write("listing", &listing);
        let out = fake::command("sh")
            .args([
                "-c",
                concat!(process_tools!(), r#"app_servers < "$1""#),
                "sh",
            ])
            .arg(home.join("listing"))
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert_eq!(said.lines().collect::<Vec<_>>(), expected);
    }

    /// On macOS the look reads open files with one lsof for all it asks
    /// about: the processes named and this account's Codex app-servers,
    /// told by their command lines first; never another account's, nor a
    /// program that only names app-server (pr-79-round10.md, defect 3). An
    /// editor's app-server with the conversation loaded is another copy of
    /// it (defect 4), told before the shared server (mutant B). Linux
    /// reads /proc, with no lsof.
    #[test]
    fn a_look_asks_lsof_once_and_only_of_codexs_app_servers() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let lock = format!("{}/.codex/thread-writer-locks/SID.lock", home.display());
        let open = [lock.as_str()];
        let with_it = |uid: u32, pid: u64, args: &'static str| {
            let mut p = fake::Process::new(uid, pid, 1, args);
            p.open = &open;
            p
        };
        fake::processes(
            home.path(),
            &[
                with_it(me, 94, "codex resume SID"),
                with_it(me, 95, "codex app-server --listen unix://"),
                with_it(
                    me,
                    96,
                    "/Applications/Editor.app/codex app-server --analytics-default-enabled",
                ),
                with_it(me + 1, 97, "codex app-server --listen unix://"),
                with_it(me, 98, "grep app-server"),
                with_it(me, 99, "codex exec app-server"),
            ],
        );
        for os in ["Linux", "Darwin"] {
            fake::runs_on(home.path(), os);
            let before = fake::lsof_calls(home.path()).len();
            let (out, code) = look_named("94");
            assert_eq!(code, Some(0), "{os}");
            let asked: &[&str] = if os == "Darwin" {
                &["-w -n -P -p 94,95,96 -Fn"]
            } else {
                &[]
            };
            assert_eq!(fake::lsof_calls(home.path())[before..], *asked, "{os}");
            let held: Vec<&str> = out.lines().filter(|l| l.starts_with("F ")).collect();
            let expected = [94, 95, 96].map(|pid| format!("F {pid} {lock}"));
            assert_eq!(held, expected, "{os}");
            let copies = copies_in(&out, "SID", &[94]);
            let editors = Some(Elsewhere::OtherProgram(96));
            assert_eq!((copies.found, copies.served), (editors, true), "{os}");
            assert_eq!(copies.elsewhere(), editors, "{os}");
        }
    }

    /// A named process of another account (its pid given to a root daemon
    /// since the window saw it, or a `sudo` in a terminal) is no process of
    /// this conversation's: the move says it can't confirm it. On macOS it
    /// isn't asked of lsof, which can't read it and would fail the whole
    /// look as "can't tell" on every try (pr-79-round12.md, defect 1); a
    /// process of this account named with it is.
    #[test]
    fn another_accounts_process_named_is_one_sheepy_cant_confirm() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        let lock = format!("{}/.codex/thread-writer-locks/SID.lock", home.display());
        let open = [lock.as_str()];
        let with_it = |uid: u32, pid: u64| {
            let mut p = fake::Process::new(uid, pid, 1, "codex resume SID");
            p.open = &open;
            p
        };
        fake::processes(home.path(), &[with_it(me, 94), with_it(me + 1, 97)]);
        for os in ["Linux", "Darwin"] {
            fake::runs_on(home.path(), os);
            let before = fake::lsof_calls(home.path()).len();
            let (out, code) = look_named("97 94");
            assert_eq!(code, Some(0), "{os}: {out}");
            let asked: &[&str] = if os == "Darwin" {
                &["-w -n -P -p 94 -Fn"]
            } else {
                &[]
            };
            assert_eq!(fake::lsof_calls(home.path())[before..], *asked, "{os}");
            let copies = copies_in(&out, "SID", &[97, 94]);
            assert_eq!(held_of(&out, &[97, 94]), [94], "{os}");
            assert_eq!(
                still_runs_it(None, &copies, 97, Agent::Codex, &ENDING_IT).map(|h| h.pid),
                Err(
                    "Sheepy can't confirm that the copy on this computer still runs it, so \
                     it was left running: quit it where it runs."
                        .to_string()
                ),
                "{os}"
            );
        }
    }

    /// On macOS a record older than its process (no `O` line), which
    /// another process left, never confirms that process for ending,
    /// whatever it names (pr-79-round9.md, defect 4): its command line
    /// does. One written since it started does.
    #[test]
    fn a_macos_record_older_than_its_process_confirms_nothing() {
        let mcp = "U 7\nA 83 7 claude\x1fmcp\x1fserve\nR 83 {\"sessionId\": \"SID\"}\n";
        assert_eq!(held_of(mcp, &[83]), [0; 0]);
        assert_eq!(held_of(&format!("{mcp}O 83\n"), &[83]), [83]);
        let resumed = "U 7\nA 84 7 claude\x1f--resume\x1fSID\nR 84 {\"sessionId\": \"Y\"}\n";
        assert_eq!(held_of(resumed, &[84]), [84], "its command line");
        assert_eq!(held_of(&format!("{resumed}O 84\n"), &[84]), [0; 0], "Y");
    }

    /// RESUMERS on macOS (`own`): a process's record is its own when it
    /// was written since the process started, by its age as ps tells it,
    /// days, hours, minutes and seconds (pr-79-round9.md, defect 8); one
    /// from the second it started or before isn't.
    #[test]
    fn a_macos_record_is_its_process_own_by_the_age_ps_tells() {
        let home = fake::Home::new();
        let me = fake::my_uid();
        fake::runs_on(home.path(), "Darwin");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        // 1-02:03:04 and 00:30 old.
        let (old, young) = (now - 93_784, now - 30);
        let cases = [(71, old, old + 10), (72, old, old - 10), (73, young, young)];
        let listed: Vec<fake::Process> = cases
            .iter()
            .map(|&(pid, began, _)| {
                let mut p = fake::Process::new(me, pid, 1, "claude");
                p.began = Some(began);
                p
            })
            .collect();
        fake::processes(home.path(), &listed);
        for (pid, _, written) in cases {
            let path = home.write(
                &format!(".claude/sessions/{pid}.json"),
                &format!(r#"{{"pid": {pid}, "sessionId": "SID"}}"#),
            );
            let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(written);
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(at).unwrap();
        }
        // Each listed for its record.
        let (out, _) = look_named("");
        let owned: Vec<&str> = out.lines().filter(|l| l.starts_with("O ")).collect();
        assert_eq!(owned, ["O 71"], "{out}");
    }

    /// RESUMERS on macOS reads the time after the process's age (`own`):
    /// a ps slow to answer doesn't make a record from before the process
    /// started look its own (pr-79-round9.md, defect 5).
    #[test]
    fn a_macos_record_from_before_its_process_isnt_its_own_however_slow_ps_is() {
        let home = fake::Home::new();
        fake::runs_on(home.path(), "Darwin");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let mut p = fake::Process::new(fake::my_uid(), 75, 1, "claude");
        p.began = Some(now - 100);
        fake::processes(home.path(), &[p]);
        let path = home.write(".claude/sessions/75.json", r#"{"sessionId": "SID"}"#);
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(now - 101);
        file.set_modified(at).unwrap();
        fake::ps_takes(home.path(), 2);
        let (out, _) = look_named("75");
        assert!(!out.contains("\nO "), "{out}");
    }

    /// A record written the second after its process started is its own
    /// however long the look takes between reading the process's age and
    /// the time (a busy Mac starts each program late): the second it
    /// started is told exactly, by the seconds of its start as ps tells it
    /// (`lstart`). Before, its age (whole seconds) before the time read
    /// later said it started a second or more later than it did, so the
    /// record was older, not its own: what it said it was doing (busy) was
    /// passed over, and a working session was moved.
    #[test]
    fn a_macos_record_written_the_second_after_its_process_is_its_own_however_slow_the_look() {
        let home = fake::Home::new();
        fake::runs_on(home.path(), "Darwin");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let mut p = fake::Process::new(fake::my_uid(), 76, 1, "claude");
        p.began = Some(now - 100);
        fake::processes(home.path(), &[p]);
        let path = home.write(".claude/sessions/76.json", r#"{"sessionId": "SID"}"#);
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(now - 99);
        file.set_modified(at).unwrap();
        let date = home.join(".harness/bin/date");
        let real = std::fs::read_link(&date).unwrap();
        std::fs::remove_file(&date).unwrap();
        fake::write_program(
            &date,
            &format!("#!/bin/sh\nsleep 1.5\nexec '{}' \"$@\"\n", real.display()),
        );
        let (out, _) = look_named("76");
        assert!(out.contains("\nO 76\n"), "{out}");
    }

    /// The words of Codex's options that take a value aren't its first
    /// word (pr-79-round9.md, defect 6), and Codex run as its release
    /// binary's name is Codex, but not its helpers (defect 7).
    #[test]
    fn a_codex_is_told_past_every_option_and_by_its_release_name() {
        for args in [
            "codex --enable x exec resume SID",
            "codex --disable y exec",
            "codex --remote ws://h:1 exec",
            "codex --remote-auth-token-env T exec",
            "codex-x86_64-unknown-linux-musl app-server",
            "codex-voice-host",
            "codex-responses-api-proxy",
            "codex-linux-sandbox",
        ] {
            let words: Vec<&str> = args.split(' ').collect();
            assert!(!interactive_codex(&words), "{args}");
        }
        for args in [
            "codex --enable x resume SID",
            "codex-x86_64-unknown-linux-musl resume SID",
            "/opt/codex/codex-aarch64-apple-darwin",
            "codex-aarch64-unknown-linux-gnu --remote unix:// fix it",
        ] {
            let words: Vec<&str> = args.split(' ').collect();
            assert!(interactive_codex(&words), "{args}");
        }
    }

    /// A process that runs the conversation though nothing of Sheepy's
    /// shows it stops a resume before anything starts; a machine whose
    /// processes can't be listed is "can't tell".
    #[tokio::test]
    async fn a_resume_beside_a_process_that_runs_it_starts_nothing() {
        let listing = format!("U 7\nA 77 7 claude --resume {CLAUDE_SESSION}\n");
        for (answer, said) in [
            (
                Exec::exited(0, &listing, "").answer().script(),
                "Another copy of it runs on rp already, outside Sheepy, so nothing was started: quit that copy, then resume it again.",
            ),
            (
                Exec::exited(3, "", "sh: 1: ps: not found\n")
                    .answer()
                    .script(),
                "Sheepy can't tell whether it's open on rp already (its processes couldn't be listed: sh: 1: ps: not found), so nothing was started: let this account read the processes on rp (/proc on Linux, ps on a Mac), then resume it again.",
            ),
            (
                Exec::exited(4, "", "xargs isn't installed (findutils has it)\n")
                    .answer()
                    .script(),
                "Sheepy can't tell whether it's open on rp already (its processes couldn't be listed: xargs isn't installed (findutils has it)), so nothing was started: install findutils on rp, then resume it again.",
            ),
        ] {
            let mut cases = vec![(FINDS_PROCESSES, answer)];
            cases.extend(nothing_open());
            let herdr = core_answering(&cases);
            let r = resume_timed(
                &mut timing::Clock::new(),
                Some("rp".into()),
                "/srv/shop".into(),
                CLAUDE_SESSION.into(),
                None,
                None,
            )
            .await;
            assert_eq!(r, Err(said.to_string()));
            assert_eq!(
                at_once(&herdr.calls()),
                at_once(&looking_open("rp", CLAUDE_SESSION, &[])),
                "only looked"
            );
        }
    }

    /// herdr-core's list of a machine's terminals, or a terminal's record,
    /// that fails says nothing of what runs there: "can't tell", with the
    /// way on its error has. A machine that doesn't answer: once it does.
    /// One whose herdr-core speaks another generation of its protocol
    /// (remote/route.rs:430-434), which answers the same way until it's
    /// updated: that update.
    #[tokio::test]
    async fn a_list_or_record_that_fails_says_how_to_go_on() {
        let away = Answer::error(Kind::Unavailable, "rf is unreachable", "it comes back").script();
        let old = Answer::error(
            Kind::NeedsUpdate,
            "rf's hc speaks another protocol generation",
            "update it",
        )
        .script();
        let one = Answer::ok(&json!({
            "hidden_finished": 0,
            "terminals": [{ "address": "rf/t1", "state": "live" }]
        }))
        .script();
        let once = "resume it again once rf answers";
        let update =
            "check that herdr-core on rf is up to date for this Sheepy, then resume it again";
        let (unreachable, generation) = (
            "rf is unreachable",
            "rf's hc speaks another protocol generation",
        );
        for (ls, get, why, way) in [
            (&away, None, unreachable, once),
            (&old, None, generation, update),
            (&one, Some(&away), unreachable, once),
            (&one, Some(&old), generation, update),
        ] {
            let mut cases = vec![(r#""ls "*"#, ls.clone())];
            cases.extend(get.map(|get| (r#""get "*"#, get.clone())));
            cases.extend(nothing_open());
            let herdr = core_answering(&cases);
            let r = resume_timed(
                &mut timing::Clock::new(),
                Some("rf".into()),
                "/srv/shop".into(),
                CLAUDE_SESSION.into(),
                None,
                None,
            )
            .await;
            assert_eq!(
                r,
                Err(format!(
                    "Sheepy can't tell whether it's open on rf already ({why}), so nothing was started: {way}."
                )),
                "ls {ls}, get {get:?}"
            );
            assert!(
                herdr
                    .calls()
                    .iter()
                    .all(|c| c[0] != "run" && c[0] != "label"),
                "nothing started or untied"
            );
        }
    }

    #[tokio::test]
    async fn open_in_terminal_stops_the_helper_then_resumes_there_in_its_group() {
        let mut cases = helper_stops("abc12345");
        cases.extend(closes(
            "ot/t3",
            "/srv/shop",
            labels(&[(agentd::KEY_LABEL, "abc12345")]),
        ));
        cases.extend([
            no_process_runs_it(),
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
            "--label",
            "sheepy.title=Brie",
        ]);
        terminal.extend(session_label(CLAUDE_SESSION));
        terminal.push("--".into());
        terminal.extend(claude_in_a_terminal());
        terminal.extend(argv(&["--resume", CLAUDE_SESSION]));
        let got = herdr.calls();
        assert_eq!(
            got[..2],
            [
                argv(&["get", "ot/t3", "--json"]),
                looking_for_processes("ot", CLAUDE_SESSION, &[4242])
            ],
            "before anything ends"
        );
        let got = got[2..].to_vec();
        assert_stopped_first(&got, "ot");
        let mut then = closing_checked("ot/t3");
        then.extend([
            look_for("ot", "claude"),
            terminal,
            argv(&["label", "ot/t7", "sheepy.group=Shop"]),
        ]);
        assert_eq!(got[3..], then[..]);
    }

    /// What herdr-core answers Open in terminal of chat ot/t3 (helper
    /// abc12345, in group Shop): `run` answering `run`.
    fn to_terminal_answers(run: String) -> Vec<(&'static str, String)> {
        let mut cases = helper_stops("abc12345");
        cases.extend(closes(
            "ot/t3",
            "/srv/shop",
            labels(&[(agentd::KEY_LABEL, "abc12345")]),
        ));
        cases.extend([
            no_process_runs_it(),
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, run),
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
        cases
    }

    /// The window's list of unfinished actions names each by its
    /// session's name, else null: the window then says "a session", never
    /// in quotes (src/lib/reconciler.js).
    #[test]
    fn an_unfinished_action_is_named_for_the_window_or_null() {
        let _here = fake::Home::new();
        let mut r = person::record().expect("the record");
        let named = act::Conversation {
            machine: "vps".into(),
            agent: "claude".into(),
            agent_session_id: "c1".into(),
            cwd: "/srv/shop".into(),
            ..Default::default()
        };
        let nameless = act::Conversation {
            agent_session_id: "c2".into(),
            cwd: "/".into(),
            ..named.clone()
        };
        for c in [&named, &nameless] {
            assert!(person::begin(&mut r, act::REOPEN, c, None, None, 1).is_some());
        }
        let state = sessions_state_of(&sessions::watch::Known::default()).unwrap();
        let names: Vec<&Value> = state["actions"]
            .as_array()
            .expect("the actions")
            .iter()
            .map(|a| &a["session"])
            .collect();
        assert_eq!(names, [&json!("shop"), &Value::Null]);
    }

    /// Open in terminal is in the session record's journal while it runs:
    /// done, it's finished as acted; once the chat stopped, a terminal
    /// that couldn't start leaves it waiting there, for the reconciler to
    /// start in a terminal, and the person reads that it ended and is kept.
    #[tokio::test]
    async fn open_in_terminal_is_journaled_and_waits_once_the_chat_stopped() {
        let _here = fake::Home::new();
        let open_in_terminal = || {
            agent_to_terminal(
                "ot/t3".into(),
                "abc12345".into(),
                "claude".into(),
                CLAUDE_SESSION.into(),
                "/srv/shop".into(),
                Some("Brie".into()),
                Some("Shop".into()),
            )
        };
        let _herdr = core_answering(&to_terminal_answers(started_as("ot/t7")));
        assert_eq!(open_in_terminal().await, Ok("ot/t7".to_string()));
        let record = person::record().expect("the record");
        assert_eq!(record.actions().unwrap(), vec![]);
        let acted = record
            .events(Some(CLAUDE_SESSION), Some("acted"), 5)
            .unwrap();
        assert_eq!(acted.len(), 1, "{acted:?}");
        assert_eq!(acted[0].detail["kind"], act::TO_TERMINAL);
        assert_eq!(acted[0].machine, "ot");

        let _herdr = core_answering(&to_terminal_answers(
            Answer::error(Kind::Internal, "the pty couldn't be opened", "").script(),
        ));
        let e = open_in_terminal().await.unwrap_err();
        assert!(
            e.starts_with("It ended in the chat, but couldn't go on in a terminal. ")
                && e.ends_with(" The conversation is kept: resume it from Archived (⌘⇧F)."),
            "{e}"
        );
        assert!(ended_there(&Err::<(), _>(e)));
        let waiting = record.actions().unwrap();
        assert_eq!(waiting.len(), 1, "{waiting:?}");
        assert_eq!(
            (waiting[0].kind.as_str(), waiting[0].state.as_str()),
            (act::TO_TERMINAL, "waiting")
        );
        let c = act::conversation_of(&waiting[0]).expect("its conversation");
        assert_eq!(
            (c.machine.as_str(), c.cwd.as_str(), c.grp.as_deref()),
            ("ot", "/srv/shop", Some("Shop")),
            "all a start in a terminal needs"
        );
    }

    /// The moves that end the conversation where it runs, then start it
    /// again (restart, back to Sheepy's chat, a chat's restart, a chat to a
    /// terminal), look for another copy before they end anything, leaving
    /// out the terminal's own processes and those under them: one there
    /// stops the move with the conversation running as it was, and the
    /// person reads how to go on; "can't tell" too. Its own agent, below
    /// its terminal's program, doesn't count.
    #[tokio::test]
    async fn a_move_that_would_end_it_ends_nothing_beside_another_copy() {
        let listing = format!(
            "U 7\nP 1 0\nP 4242 1\nP 4243 4242\nP 77 1\nA 4243 7 claude --resume {CLAUDE_SESSION}\n\
             A 77 7 claude --resume {CLAUDE_SESSION}\n"
        );
        let other_copy = (
            FINDS_PROCESSES,
            Exec::exited(0, &listing, "").answer().script(),
        );
        let cant_list = (
            FINDS_PROCESSES,
            Exec::exited(3, "", "/proc can't be read\n")
                .answer()
                .script(),
        );
        let cant_read_files = (
            FINDS_PROCESSES,
            Exec::exited(5, "", "lsof: WARNING\nlsof didn't answer in 5 s\n")
                .answer()
                .script(),
        );
        for (copy, said) in [
            (
                cant_read_files,
                "Sheepy can't tell whether it's open on sx already (lsof didn't answer in 5 s), so it was left running as it was: try again in a moment; if it says so again, a drive on sx that doesn't answer may be holding lsof up: eject it, then try again.",
            ),
            (
                other_copy,
                "Another copy of it runs on sx already, outside Sheepy, so it was left running as it was: quit that copy, then try again.",
            ),
            (
                cant_list,
                "Sheepy can't tell whether it's open on sx already (its processes couldn't be listed: /proc can't be read), so it was left running as it was: let this account read the processes on sx (/proc on Linux, ps on a Mac), then try again.",
            ),
        ] {
            for mv in ["restart", "back", "helper restart", "to a terminal"] {
                let mut cases = vec![copy.clone()];
                cases.extend(helper_stops("abc12345"));
                cases.extend(closes("sx/t3", "/srv/shop", chats_labels(mv)));
                cases.push((STOPS_A_PROCESS, stop_said(0, "stopped\n", "")));
                let herdr = core_answering(&cases);
                let at = |s: &str| s.to_string();
                let r = match mv {
                    "restart" => {
                        restart_timed(
                            &mut timing::Clock::new(),
                            at("sx/t3"),
                            CLAUDE_LOG.into(),
                            None,
                            None,
                        )
                        .await
                    }
                    "back" => {
                        agent_from_terminal(
                            at("sx/t3"),
                            4242,
                            at("claude"),
                            at(CLAUDE_SESSION),
                            at("/srv/shop"),
                            None,
                            None,
                        )
                        .await
                    }
                    "helper restart" => {
                        agent_restart(
                            at("sx/t3"),
                            at("abc12345"),
                            at("claude"),
                            at(CLAUDE_SESSION),
                            at("/srv/shop"),
                            None,
                            None,
                        )
                        .await
                    }
                    _ => {
                        agent_to_terminal(
                            at("sx/t3"),
                            at("abc12345"),
                            at("claude"),
                            at(CLAUDE_SESSION),
                            at("/srv/shop"),
                            None,
                            None,
                        )
                        .await
                    }
                };
                assert_eq!(r, Err(said.to_string()), "{mv}");
                assert_eq!(
                    herdr.calls(),
                    [
                        argv(&["get", "sx/t3", "--json"]),
                        looking_for_processes("sx", CLAUDE_SESSION, &[4242])
                    ],
                    "{mv}: it looked, and ended and started nothing"
                );
            }
        }
    }

    /// The look on a machine whose Codex shared background server (50) has
    /// conversation CLAUDE_SESSION loaded, shown by the terminal `codex`
    /// 4242 (Codex's default).
    fn codexs_server_runs_it() -> (&'static str, String) {
        let listing = format!(
            "U 7\nP 1 0\nP 4242 1\nP 50 1\nA 4242 7 codex\x1fresume\x1f{CLAUDE_SESSION}\n\
             A 50 7 codex\x1fapp-server\x1f--listen\x1funix://\n\
             F 50 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n"
        );
        (
            FINDS_PROCESSES,
            Exec::exited(0, &listing, "").answer().script(),
        )
    }

    /// A move of a Codex conversation that Codex's shared background server
    /// has loaded (pr-79-round10.md, defects 2 and 8). A Restart as it was
    /// goes ahead: its `codex resume` rejoins what the server runs. Else
    /// it ends and starts nothing, and the person reads the step that
    /// works: a Restart with another effort, or Back to Sheepy's chat, once
    /// quit in its terminal, by resuming it from Archived; a chat's move
    /// (Open in terminal, a helper's restart) by trying again.
    #[tokio::test]
    async fn a_move_of_what_codexs_shared_server_runs_says_what_works() {
        let log = format!(
            "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-{CLAUDE_SESSION}.jsonl"
        );
        let refused = |left: &str, next: &str| {
            format!(
                "It runs in Codex's shared background server on sx, which runs all of Codex's \
                 conversations there, so Sheepy can't end just this one, and {left}: quit it in \
                 its terminal (/quit), wait until about a minute after its answer finishes, and a minute at least after it's quit, then {next}."
            )
        };
        let in_terminal = refused(
            "it was left running as it was",
            "resume it from Archived (⌘⇧F)",
        );
        let in_chat = refused("it was left running as it was", "try again");
        for (mv, said) in [
            ("restart xhigh", &in_terminal),
            ("restart with a model", &in_terminal),
            ("back", &in_terminal),
            ("helper restart", &in_chat),
            ("to a terminal", &in_chat),
        ] {
            let mut cases = vec![codexs_server_runs_it()];
            cases.extend(helper_stops("abc12345"));
            cases.extend(closes_running(
                "codex",
                "sx/t3",
                "/srv/shop",
                chats_labels(mv),
            ));
            cases.push((STOPS_A_PROCESS, stop_said(0, "stopped\n", "")));
            let herdr = core_answering(&cases);
            let at = |s: &str| s.to_string();
            let r = match mv {
                "restart xhigh" => {
                    restart_timed(
                        &mut timing::Clock::new(),
                        at("sx/t3"),
                        log.clone(),
                        None,
                        Some(at("xhigh")),
                    )
                    .await
                }
                "restart with a model" => {
                    restart_timed(
                        &mut timing::Clock::new(),
                        at("sx/t3"),
                        log.clone(),
                        Some(at("gpt-5.5")),
                        None,
                    )
                    .await
                }
                "back" => {
                    let codex = at("codex");
                    let to = at("/srv/shop");
                    agent_from_terminal(
                        at("sx/t3"),
                        4242,
                        codex,
                        at(CLAUDE_SESSION),
                        to,
                        None,
                        None,
                    )
                    .await
                }
                "helper restart" => {
                    let (key, codex, to) = (at("abc12345"), at("codex"), at("/srv/shop"));
                    agent_restart(at("sx/t3"), key, codex, at(CLAUDE_SESSION), to, None, None).await
                }
                _ => {
                    let (key, codex, to) = (at("abc12345"), at("codex"), at("/srv/shop"));
                    agent_to_terminal(at("sx/t3"), key, codex, at(CLAUDE_SESSION), to, None, None)
                        .await
                }
            };
            assert_eq!(r.as_ref(), Err(said), "{mv}");
            assert_eq!(
                herdr.calls(),
                [
                    argv(&["get", "sx/t3", "--json"]),
                    looking_for_processes("sx", CLAUDE_SESSION, &[4242])
                ],
                "{mv}: it looked, and ended and started nothing"
            );
        }
        let mut cases = vec![codexs_server_runs_it()];
        cases.extend(closes_running("codex", "sx/t3", "/srv/shop", labels(&[])));
        cases.push((LOOKS_FOR_PROGRAM, program_found("codex")));
        cases.push((r#""run "*"#, started_as("sx/t5")));
        let herdr = core_answering(&cases);
        let mut clock = timing::Clock::new();
        let restarted = restart_timed(&mut clock, "sx/t3".into(), log.clone(), None, None).await;
        assert_eq!(restarted, Ok("sx/t5".to_string()), "a Restart as it was");
        let run = herdr.calls().last().cloned().unwrap();
        assert_eq!(run[run.len() - 2..], ["resume", CLAUDE_SESSION]);
        // With another copy beside the server, it ends nothing
        // (pr-79-round11.md, mutant V).
        let both = format!(
            "U 7\nP 1 0\nP 4242 1\nP 50 1\nP 77 1\nA 4242 7 codex\x1fresume\x1f{CLAUDE_SESSION}\n\
             A 50 7 codex\x1fapp-server\x1f--listen\x1funix://\n\
             F 50 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n\
             A 77 7 claude --resume {CLAUDE_SESSION}\n"
        );
        let both = Exec::exited(0, &both, "").answer().script();
        let mut cases = vec![(FINDS_PROCESSES, both)];
        cases.extend(closes_running("codex", "sx/t3", "/srv/shop", labels(&[])));
        let herdr = core_answering(&cases);
        let restarted = restart_timed(&mut clock, "sx/t3".into(), log, None, None).await;
        assert_eq!(
            restarted,
            Err(
                "Another copy of it runs on sx already, outside Sheepy, so it was left running as \
                 it was: quit that copy, then try again."
                    .to_string()
            )
        );
        assert_eq!(
            herdr.calls(),
            [
                argv(&["get", "sx/t3", "--json"]),
                looking_for_processes("sx", CLAUDE_SESSION, &[4242])
            ]
        );
    }

    /// A resume whose chat doesn't start, of a conversation Codex's shared
    /// background server has loaded meanwhile: no terminal starts, and the
    /// person reads the step that works (pr-79-round10.md, defect 8).
    #[tokio::test]
    async fn a_resume_falling_back_beside_codexs_shared_server_starts_no_terminal() {
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        let listing = format!(
            "U 7\nA 50 7 codex\x1fapp-server\x1f--listen\x1funix://\n\
             F 50 /h/.codex/thread-writer-locks/{CLAUDE_SESSION}.lock\n"
        );
        let server = Exec::exited(0, &listing, "").answer().script();
        let mut cases = vec![(
            FINDS_PROCESSES,
            format!(
                r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {server}; else touch "$HERDR_STAND_IN/looked"; {}; fi"#,
                Exec::exited(0, "", "").answer().script()
            ),
        )];
        cases.extend(nothing_open());
        cases.extend([
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (r#""run "*"#, spawn_failed),
        ]);
        let herdr = core_answering(&cases);
        let r = resume_timed(
            &mut timing::Clock::new(),
            Some("sx".into()),
            "/srv/shop".into(),
            CLAUDE_SESSION.into(),
            None,
            Some("codex".into()),
        )
        .await;
        assert_eq!(
            r,
            Err(
                "It runs in Codex's shared background server on sx, which runs all of Codex's \
                 conversations there, so Sheepy can't end just this one, and nothing else was \
                 started: quit it in its terminal (/quit), wait until about a minute after its answer finishes, and a minute at least after it's quit, then resume \
                 it from Archived (⌘⇧F)."
                    .to_string()
            )
        );
        let runs = herdr.calls().into_iter().filter(|c| c[0] == "run").count();
        assert_eq!(runs, 1, "the chat's only");
    }

    /// A move that ended the agent and whose chat then can't start looks
    /// again before its terminal: what it ended (and what ran under it,
    /// whose parent may be gone by then) doesn't count, so it goes on
    /// (pr-79-round7.md, mutants R1 and R2).
    #[tokio::test]
    async fn a_move_falling_back_leaves_out_what_it_ended() {
        let listing = format!(
            "U 7\nP 1 0\nP 4242 1\nP 4243 4242\nA 4243 7 claude --resume {CLAUDE_SESSION}\n"
        );
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        for mv in ["back", "helper restart"] {
            let mut cases = vec![(
                FINDS_PROCESSES,
                Exec::exited(0, &listing, "").answer().script(),
            )];
            cases.extend(helper_stops("abc12345"));
            cases.extend(closes("sx/t3", "/srv/shop", chats_labels(mv)));
            cases.extend([
                (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
                (LOOKS_FOR_PROGRAM, program_found("claude")),
                (r#""run "*" python3 "*"#, spawn_failed.clone()),
                (r#""run "*"#, started_as("sx/t9")),
            ]);
            cases.extend(nothing_open());
            let _herdr = core_answering(&cases);
            let at = |s: &str| s.to_string();
            let r = match mv {
                "back" => {
                    agent_from_terminal(
                        at("sx/t3"),
                        4242,
                        at("claude"),
                        at(CLAUDE_SESSION),
                        at("/srv/shop"),
                        None,
                        None,
                    )
                    .await
                }
                _ => {
                    agent_restart(
                        at("sx/t3"),
                        at("abc12345"),
                        at("claude"),
                        at(CLAUDE_SESSION),
                        at("/srv/shop"),
                        None,
                        None,
                    )
                    .await
                }
            };
            assert_eq!(r, Ok("sx/t9".to_string()), "{mv}");
        }
    }

    /// The terminal a chat's move ends is read first (`helpers_terminal`):
    /// gone already, or not that helper's chat (the window's address is
    /// from its last look, and herdr-core may have given it to another
    /// terminal since), nothing is looked at, stopped or removed; a record
    /// that doesn't come stops the move before it looks or ends anything.
    #[tokio::test]
    async fn a_chats_move_reads_its_terminal_before_it_looks() {
        let listing = format!("U 7\nA 77 7 claude --resume {CLAUDE_SESSION}\n");
        let to_terminal = || {
            agent_to_terminal(
                "pq/t3".into(),
                "abc12345".into(),
                "claude".into(),
                CLAUDE_SESSION.into(),
                "/w".into(),
                None,
                None,
            )
        };
        let herdr = core_answering(&[
            (r#""get "*"#, answers::not_found("pq/t3").script()),
            (
                FINDS_PROCESSES,
                Exec::exited(0, &listing, "").answer().script(),
            ),
        ]);
        let gone =
            Err("Its chat isn't there any more, so nothing was done: try again.".to_string());
        assert_eq!(to_terminal().await, gone);
        assert_eq!(herdr.calls(), [argv(&["get", "pq/t3", "--json"])]);
        drop(herdr);
        // Another terminal at its address now: a shell, or another chat.
        for other in [labels(&[]), labels(&[(agentd::KEY_LABEL, "def67890")])] {
            let herdr = core_answering(&[(
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "pq/t3",
                    "live",
                    "/w",
                    other,
                    Value::Null,
                ))
                .script(),
            )]);
            assert_eq!(to_terminal().await, gone);
            assert_eq!(
                herdr.calls(),
                [argv(&["get", "pq/t3", "--json"])],
                "nothing stopped"
            );
        }
        let herdr = core_answering(&[(
            r#""get "*"#,
            answers::unreachable("pq", "ssh: connect to host pq port 22: Connection refused")
                .script(),
        )]);
        let r = to_terminal().await.unwrap_err();
        assert!(r.starts_with("Sheepy couldn't check its chat: "), "{r}");
        assert_eq!(herdr.calls(), [argv(&["get", "pq/t3", "--json"])]);
    }

    /// A resume whose chat doesn't start looks again before it starts a
    /// terminal: a copy started meanwhile stops it.
    #[tokio::test]
    async fn a_resume_falling_back_beside_another_copy_starts_no_terminal() {
        let listing = format!("U 7\nA 77 7 claude --resume {CLAUDE_SESSION}\n");
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start \"python3\": No such file or directory (os error 2)",
            "check the program name and cwd",
        )
        .script();
        let mut cases = vec![(
            FINDS_PROCESSES,
            format!(
                r#"if [ -e "$HERDR_STAND_IN/looked" ]; then {}; else touch "$HERDR_STAND_IN/looked"; {}; fi"#,
                Exec::exited(0, &listing, "").answer().script(),
                Exec::exited(0, "", "").answer().script()
            ),
        )];
        cases.extend(nothing_open());
        cases.extend([
            (LOOKS_FOR_PROGRAM, program_found("claude")),
            (r#""run "*"#, spawn_failed),
        ]);
        let herdr = core_answering(&cases);
        let r = resume_timed(
            &mut timing::Clock::new(),
            Some("rb".into()),
            "/srv/shop".into(),
            CLAUDE_SESSION.into(),
            None,
            None,
        )
        .await;
        assert_eq!(
            r,
            Err("Another copy of it runs on rb already, outside Sheepy, so nothing else was started: quit that copy, then resume it from Archived (⌘⇧F).".to_string())
        );
        let runs = herdr.calls().into_iter().filter(|c| c[0] == "run").count();
        assert_eq!(runs, 1, "the chat's only");
    }

    #[tokio::test]
    async fn a_helper_that_cant_be_stopped_stays_where_it_is() {
        let herdr = core_answering(&[
            (
                r#""get "*"#,
                Answer::ok(&answers::terminal(
                    "ou/t3",
                    "live",
                    "/w",
                    labels(&[(agentd::KEY_LABEL, "abc12345")]),
                    Value::Null,
                ))
                .script(),
            ),
            no_process_runs_it(),
            ("*", Exec::exited(1, "", "").raw().script()),
        ]);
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
        // Each looked first; then only the two stop commands were sent:
        // nothing removed or started.
        let got = herdr.calls();
        let looked = [
            argv(&["get", "ou/t3", "--json"]),
            looking_for_processes("ou", CLAUDE_SESSION, &[4242]),
        ];
        assert_eq!([&got[..2], &got[3..5]], [&looked[..], &looked[..]]);
        let got = vec![got[2].clone(), got[5].clone()];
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
            (r#"*SHEEPY-PATH*" sh kiro-cli""#, program_found("kiro-cli")),
            // Codex isn't there: the lookup prints the mark alone.
            (
                r#"*SHEEPY-PATH*" sh codex""#,
                Exec::exited(0, "SHEEPY-PATH:\n", "").answer().script(),
            ),
        ]);
        assert_eq!(prewarm(Some("pw".into())).await, ["claude", "kiro-cli"]);
        assert_eq!(prewarm(Some("pw".into())).await, ["claude", "kiro-cli"]);
        assert_eq!(
            herdr.calls(),
            vec![
                look_for("pw", "claude"),
                look_for("pw", "codex"),
                look_for("pw", "kiro-cli"),
                look_for("pw", "codex")
            ],
            "the paths found are kept; codex is looked for again"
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
        assert_eq!(
            prewarm(Some(machine.into())).await,
            ["claude", "codex", "kiro-cli"]
        );
    }

    fn programs_found() -> Vec<(&'static str, String)> {
        vec![
            (r#"*SHEEPY-PATH*" sh claude""#, program_found("claude")),
            (r#"*SHEEPY-PATH*" sh codex""#, program_found("codex")),
            (r#"*SHEEPY-PATH*" sh kiro-cli""#, program_found("kiro-cli")),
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
    const WARMING: usize = Agent::ALL.len();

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
            None,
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
            "--keep",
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
            None,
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
            None,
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
    async fn a_new_session_runs_as_the_claude_code_agent_chosen() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["na1"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/shop")),
            (r#""run "*"#, started_as("na1/t4")),
            (READS_A_HELPERS_STATE, helper_said("idle", "")),
        ]);
        let herdr = core_answering(&cases);
        warmed("na1").await;
        let r = start_session(
            &mut timing::Clock::new(),
            Some("na1".into()),
            Some("/srv/shop".into()),
            None,
            None,
            Some("high".into()),
            None,
            None,
            None,
            None,
            Some(" shop:oncall ".into()),
        )
        .await;
        assert_eq!(r, Ok("na1/t4".to_string()));
        let got = after(&herdr, WARMING);
        let key = helper_key(&got);
        let mut run = argv(&[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--keep",
            "--cwd",
            "/srv/shop",
            "--on",
            "na1",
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
            None,
            Some("high"),
            Some("shop:oncall"),
            None,
        ));
        assert_eq!(got[2], run);
        assert!(
            run.windows(2).any(|w| w == ["--agent", "shop:oncall"]),
            "the helper is told"
        );
    }

    #[tokio::test]
    async fn a_new_session_whose_chat_cant_start_runs_in_a_terminal_as_its_agent() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["na2"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/shop")),
            (r#""run "*" python3 "*"#, started_as("na2/t4")),
            (r#""run "*"#, started_as("na2/t5")),
            (
                READS_A_HELPERS_STATE,
                helper_said("exited", r#", "error": "it didn't start""#),
            ),
            (r#""kill "*"#, Answer::ok(&json!({})).script()),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"na2/t4"})).script(),
            ),
        ]);
        let herdr = core_answering(&cases);
        warmed("na2").await;
        let r = start_session(
            &mut timing::Clock::new(),
            Some("na2".into()),
            Some("/srv/shop".into()),
            None,
            None,
            None,
            None,
            None,
            Some(true),
            Some("Brie Otter".into()),
            Some("reviewer".into()),
        )
        .await;
        assert_eq!(r, Ok("na2/t5".to_string()));
        let got = herdr.calls();
        let terminal = got.last().unwrap();
        assert_eq!(
            terminal[terminal.len() - 4..],
            argv(&["--agent", "reviewer", "--name", "Brie Otter"])[..],
            "Claude Code's own screen, as the same agent"
        );
    }

    #[tokio::test]
    async fn a_new_session_whose_agent_claude_code_doesnt_have_isnt_started_without_it() {
        let mut cases = programs_found();
        cases.extend([
            (
                r#""machine ls "*"#,
                Answer::ok(&machine_list(&["na3"])).script(),
            ),
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/shop")),
            (r#""run "*"#, started_as("na3/t4")),
            (
                READS_A_HELPERS_STATE,
                helper_said(
                    "exited",
                    r#", "error": "Claude Code has no agent", "agent_missing": "oncall""#,
                ),
            ),
            (r#""kill "*"#, Answer::ok(&json!({})).script()),
            (
                r#""rm "*"#,
                Answer::ok(&json!({"removed":"na3/t4"})).script(),
            ),
        ]);
        let herdr = core_answering(&cases);
        warmed("na3").await;
        let r = start_session(
            &mut timing::Clock::new(),
            Some("na3".into()),
            Some("/srv/shop".into()),
            None,
            None,
            None,
            None,
            None,
            Some(true),
            None,
            Some("oncall".into()),
        )
        .await;
        assert_eq!(r, Err(agent_gone_text("oncall", Some("na3"))));
        let got = after(&herdr, WARMING);
        let runs = got.iter().filter(|c| c[0] == "run").count();
        assert_eq!(runs, 1, "no terminal in its place: {got:?}");
        assert_eq!(
            got[got.len() - 2..],
            [argv(&["kill", "na3/t4"]), argv(&["rm", "na3/t4"])],
            "its chat removed"
        );
    }

    #[tokio::test]
    async fn a_new_session_takes_an_agent_only_for_claude_code_and_by_a_plausible_name() {
        let herdr = core_answering(&[]);
        for (agent, name, why) in [
            (Some("codex"), "reviewer", "only Claude Code has agents"),
            (None, "--help", "not an agent's name: --help"),
            (None, "../reviewer", "not an agent's name: ../reviewer"),
            (None, "a b", "not an agent's name: a b"),
        ] {
            let r = start_session(
                &mut timing::Clock::new(),
                Some("na4".into()),
                None,
                None,
                None,
                None,
                None,
                agent.map(String::from),
                None,
                None,
                Some(name.into()),
            )
            .await;
            assert_eq!(r, Err(why.to_string()), "{name}");
        }
        assert_eq!(
            herdr.calls(),
            Vec::<Vec<String>>::new(),
            "nothing asked of herdr-core"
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
            None,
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
                    None,
                )
                .await
            }
        };
        assert_eq!(
            start(Some("aider"), None, None).await,
            Err("Sheepy doesn't start aider sessions".to_string())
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
        rx.recv_timeout(hc::fake::PATIENT)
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
                Some("aider".into()),
                None,
                None,
                None
            )
            .await,
            Err("Sheepy doesn't start aider sessions".to_string())
        );
        assert_eq!(
            timings_kept(&app),
            [
                timing("restart", Some("tm1"), false, &[]),
                timing("fork", Some("tm2"), false, &[]),
                timing("resume", Some("tm3"), false, &[]),
                timing("new", Some("tm4"), false, &[]),
            ]
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[tokio::test]
    async fn taking_over_ends_the_agent_there_then_resumes_it_in_sheepys_chat() {
        let codex_id = "01a23391-ddb5-7183-a25d-c6052d8c7d86";
        let mut cases = nothing_open_but(5150, Agent::Codex, codex_id);
        cases.extend([
            (CHECKS_A_FOLDER, folder_is("dir", "/srv/api")),
            (STOPS_A_PROCESS, stop_said(0, "stopped\n", "")),
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            no_turn_runs(),
            (r#""run "*"#, started_as("tv/t6")),
        ]);
        cases.extend(holds_then(&helper_said("idle", r#", "ready_ms": 700"#)));
        let herdr = core_answering(&cases);
        let (app, _) = mock_app_hearing("none");
        let new = take_over(
            app.handle().clone(),
            Some("tv".into()),
            5150,
            "codex".into(),
            codex_id.into(),
            "/srv/api".into(),
            Some("Gouda".into()),
            None,
        )
        .await;
        assert_eq!(new, Ok("tv/t6".to_string()));
        let mut got = herdr.calls();
        looked_again(&mut got, 8, "tv", codex_id, 5150);
        let key = helper_key(&got);
        // Its program was looked up again before anything started, and is
        // kept.
        assert_eq!(
            at_once(&got[..6]),
            take_over_checks("tv", codex_id, "/srv/api", "codex", 5150)
        );
        let mut then = vec![
            held_start(
                "tv",
                "/srv/api",
                &key,
                "codex",
                "/home/me/.local/bin/codex",
                codex_id,
            ),
            read_state("tv", &key),
            stopping_started("tv", "5150", "codex", "500", "120"),
        ];
        then.extend(beginning("tv", "tv/t6", codex_id, &key, &got[10]));
        then.push(read_state("tv", &key));
        assert_eq!(got[6..], then, "readied, then ended there, then begun");
        assert_eq!(
            timings_kept(&app),
            [timing(
                "resume",
                Some("tv"),
                true,
                &["look", "start", "held", "again", "stop", "ready", "agent"]
            )]
        );
    }

    #[tokio::test]
    async fn taking_over_what_isnt_that_agent_any_more_is_refused() {
        let mut cases = nothing_open_but(5150, Agent::Codex, CLAUDE_SESSION);
        cases.extend([
            (CHECKS_A_FOLDER, folder_is("dir", "/w")),
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (STOPS_A_PROCESS, stop_said(3, "not codex\n", "")),
            no_turn_runs(),
            (r#""run "*"#, started_as("tw/t1")),
        ]);
        cases.extend(closes("tw/t1", "/w", labels(&[])));
        cases.extend(holds_then(&helper_said("idle", "")));
        let herdr = core_answering(&cases);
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
                None,
            )
        };
        assert_eq!(
            take(5150, "codex").await,
            Err("the process isn't Codex any more".to_string())
        );
        assert_eq!(take(1, "codex").await, Err("not a process".to_string()));
        assert_eq!(
            take(5150, "aider").await,
            Err("Sheepy doesn't start aider sessions".to_string())
        );
        let mut got = herdr.calls();
        looked_again(&mut got, 8, "tw", CLAUDE_SESSION, 5150);
        let key = helper_key(&got);
        assert_eq!(
            at_once(&got[..6]),
            take_over_checks("tw", CLAUDE_SESSION, "/w", "codex", 5150)
        );
        let mut then = vec![
            held_start(
                "tw",
                "/w",
                &key,
                "codex",
                "/home/me/.local/bin/codex",
                CLAUDE_SESSION,
            ),
            read_state("tw", &key),
            stopping_started("tw", "5150", "codex", "500", "120"),
        ];
        then.extend(closing("tw/t1"));
        assert_eq!(got[6..], then, "its chat called off, nothing begun");
        assert_eq!(
            timings_kept(&app),
            [
                timing(
                    "resume",
                    Some("tw"),
                    false,
                    &["look", "start", "held", "again"]
                ),
                timing("resume", Some("tw"), false, &[]),
                timing("resume", Some("tw"), false, &[]),
            ]
        );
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
            agent_settings_read(None, "aider".into()).await,
            Err("Sheepy doesn't start aider sessions".to_string())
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
                "agents": { "claude": claude.to_str().unwrap(), "codex": null, "kiro": null },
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
    use crate::logs::AGENTS_PY;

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
                r#"*" saved codex""#,
                Exec::exited(0, tasks, "").answer().script(),
            ),
        ]);
        assert_eq!(
            discover(Some("dv".into())).await,
            Ok(serde_json::from_str::<Value>(found).unwrap())
        );
        assert_eq!(
            saved_sessions(Some("dv".into()), "codex".into()).await,
            Ok(serde_json::from_str::<Value>(tasks).unwrap())
        );
        assert_eq!(
            exec_heads(&herdr),
            [
                exec_head("dv", "30", RUNS_AGENTS_PY, &[AGENTS_PY, "discover"]),
                exec_head("dv", "30", RUNS_AGENTS_PY, &[AGENTS_PY, "saved", "codex"]),
            ]
        );
    }

    #[tokio::test]
    async fn claude_codes_agents_are_read_there_for_the_folder_and_only_for_a_folder() {
        let listing = r#"{"agents":[{"name":"reviewer","description":"Reviews a change","source":"user","plugin":null,"path":"/home/me/.claude/agents/reviewer.md"}],"skipped":[],"partial":false}"#;
        let herdr = core_answering(&[
            (
                r#"*" claude-agents /srv/shop""#,
                Exec::exited(0, listing, "").answer().script(),
            ),
            (
                r#"*" claude-agents /srv/broken""#,
                Exec::exited(1, "", "Traceback…\nOSError: no")
                    .answer()
                    .script(),
            ),
            (
                r#"*" claude-agents /srv/bare""#,
                Exec::exited(127, "", "").answer().script(),
            ),
        ]);
        assert_eq!(
            claude_agents(Some("vps".into()), "/srv/shop".into()).await,
            Ok(serde_json::from_str::<Value>(listing).unwrap())
        );
        assert_eq!(
            claude_agents(Some("vps".into()), "/srv/broken".into()).await,
            Err("OSError: no".into()),
            "its own words, the last line"
        );
        assert_eq!(
            claude_agents(Some("vps".into()), "/srv/bare".into()).await,
            Err("python3 isn't installed there, so Sheepy can't read its agents".into())
        );
        for not in ["-rf", "/srv/a\nb", "/srv/\u{7}"] {
            assert_eq!(
                claude_agents(Some("vps".into()), not.into()).await,
                Err("not a folder".into()),
                "{not:?}"
            );
        }
        assert_eq!(
            exec_heads(&herdr),
            ["/srv/shop", "/srv/broken", "/srv/bare"].map(|f| exec_head(
                "vps",
                "20",
                RUNS_AGENTS_PY,
                &[AGENTS_PY, "claude-agents", f]
            )),
            "one read-only look each, with a time limit; none for a folder that isn't one"
        );
    }

    /// The listing, run here against a home of the test's own: the agents
    /// script as Sheepy runs it (agents.py; test/claude-agents.test.js has
    /// the rest of what it reads).
    #[tokio::test]
    async fn claude_codes_agents_here_are_read_from_the_fake_home() {
        let home = hc::fake::Home::new();
        let none = claude_agents(None, "~".into()).await.unwrap();
        assert_eq!(none["agents"], serde_json::json!([]));
        let mine = home.join(".claude/agents");
        let project = home.join("shop/.claude/agents");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(
            mine.join("reviewer.md"),
            "---\nname: reviewer\ndescription: Reviews a change\n---\nYou review.\n",
        )
        .unwrap();
        std::fs::write(
            project.join("oncall.md"),
            "---\nname: oncall\ndescription: \"Answers pages\"\n---\n",
        )
        .unwrap();
        let found = claude_agents(None, home.join("shop").to_string_lossy().into_owned())
            .await
            .unwrap();
        let names: Vec<(&str, &str, &str)> = found["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| {
                (
                    a["name"].as_str().unwrap(),
                    a["description"].as_str().unwrap(),
                    a["source"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            names,
            [
                ("oncall", "Answers pages", "project"),
                ("reviewer", "Reviews a change", "user")
            ]
        );
    }

    #[test]
    fn a_helpers_last_state_gives_its_agent_only_for_claude_code_and_only_a_plausible_one() {
        let state = |agent_name: &str| serde_json::json!({"model": "opus", "effort": "high", "agent_name": agent_name});
        assert_eq!(
            settings_of(Some(&state("shop:oncall")), Agent::Claude, &[], None),
            RunsWith {
                model: Some("opus".into()),
                effort: Some("high".into()),
                agent_name: Some("shop:oncall".into()),
                ..RunsWith::default()
            }
        );
        assert_eq!(
            settings_of(
                Some(&state("--dangerously-skip-permissions")),
                Agent::Claude,
                &[],
                None
            )
            .agent_name,
            None
        );
        assert_eq!(
            settings_of(Some(&state("reviewer")), Agent::Codex, &[], None).agent_name,
            None,
            "Codex has none"
        );
        assert_eq!(
            settings_of(None, Agent::Claude, &[], None),
            RunsWith::default()
        );
    }

    #[test]
    fn a_start_without_its_agent_says_so_and_is_told_apart() {
        let e = agent_gone_text("shop:oncall", Some("devdesk"));
        assert!(agent_gone(&e), "{e}");
        assert_eq!(
            e,
            "Claude Code has no agent ‘shop:oncall’ on devdesk, so Sheepy didn't start the session \
             without it. Put the agent back (or pick another for a new session) and try again."
        );
        assert!(agent_gone_text("reviewer", None).contains("on this computer"));
        assert!(!agent_gone("the chat stopped as it started: it quit"));
    }

    #[tokio::test]
    async fn codexs_models_are_asked_of_its_program_there() {
        let models_ = r#"{"models":[{"slug":"gpt-5.6-sol","efforts":["low","high"]}]}"#;
        let herdr = core_answering(&[
            (LOOKS_FOR_PROGRAM, program_found("codex")),
            (
                r#"*" offers codex /home/me/.local/bin/codex""#,
                Exec::exited(0, models_, "").answer().script(),
            ),
        ]);
        assert_eq!(
            agent_models(Some("cm".into()), "codex".into(), None).await,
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
                    &[AGENTS_PY, "offers", "codex", "/home/me/.local/bin/codex"]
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
    fn a_resumed_terminal_is_named_by_its_title_folder_or_agent_never_its_id() {
        assert_eq!(
            resumed_name(Some(" Fix checkout "), "/srv/shop", Agent::Claude),
            "Fix checkout"
        );
        assert_eq!(
            resumed_name(Some("  "), "/srv/shop/", Agent::Claude),
            "shop"
        );
        assert_eq!(resumed_name(None, "/srv/shop", Agent::Codex), "shop");
        assert_eq!(resumed_name(None, "", Agent::Codex), "Codex");
        assert_eq!(resumed_name(None, "/", Agent::Claude), "Claude Code");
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

    /// The agent ends, but something it started ignores the polite end (a
    /// tool, an MCP server): once the agent itself is gone, that's ended
    /// outright, and STOP says stopped. Before, it said "running", and a
    /// move told the person the conversation ran on there when nothing ran
    /// it at all.
    #[tokio::test]
    async fn stop_ends_outright_what_the_agent_left_ignoring_the_end() {
        let _home = hc::fake::Home::new();
        let mut child = hc::spawn_local(
            hc::local_command("sh")
                .args([
                    "-c",
                    "sh -c 'trap \"\" TERM; exec sleep 3600' & echo $! ; wait",
                ])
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
        // The child has set its trap.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let r = hc::sh(None, STOP, &[&pid, "sh"], 30).await.unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        let _ = child.wait().await;
        let left = hc::sh(None, r#"kill -0 "$1" 2>/dev/null && case "$(ps -o stat= -p "$1")" in Z*) echo gone ;; *) echo running ;; esac || echo gone"#, &[&kid], 10).await.unwrap();
        assert_eq!(left.stdout.trim(), "gone", "what ignored the end ended too");
    }

    /// Whether process `pid` (one of the test's own) runs: not ended, nor
    /// waiting to be reaped.
    async fn still_up(pid: &str) -> bool {
        let r = hc::sh(None, r#"kill -0 "$1" 2>/dev/null && case "$(ps -o stat= -p "$1")" in Z*) echo gone ;; *) echo running ;; esac || echo gone"#, &[pid], 10).await.unwrap();
        r.stdout.trim() == "running"
    }

    /// The first line process `child` prints, trimmed.
    async fn first_line(child: &mut hc::LocalChild) -> String {
        let mut out = tokio::io::BufReader::new(child.stdout().unwrap());
        let mut line = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut out, &mut line)
            .await
            .unwrap();
        line.trim().to_string()
    }

    /// `sh -c script` with `args`, on this computer, its stdout piped: its
    /// pid, and the first line it prints (once it's set up). Nothing of it
    /// may print more: its reader is gone by then.
    async fn spawned(script: &str, args: &[&str]) -> (hc::LocalChild, String, String) {
        let mut child = hc::spawn_local(
            hc::local_command("sh")
                .arg("-c")
                .arg(script)
                .arg("sh")
                .args(args)
                .stdout(std::process::Stdio::piped()),
        )
        .unwrap();
        let pid = child.id().unwrap().to_string();
        let said = first_line(&mut child).await;
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        (child, pid, said)
    }

    /// An agent that, asked to quit, waits for a tool of its own that
    /// ignores SIGTERM: the first line it prints is the tool's pid; it
    /// writes "quit" to $1 as it quits by itself.
    const WAITS_ON_ITS_TOOL: &str = r#"sh -c 'trap "" TERM; exec sleep 3600' & k=$!
trap 'wait $k; echo quit > "$1"; exit 0' TERM
echo $k
while :; do sleep 1 & wait $!; done"#;

    /// What happened on a machine: asked to quit, the agent waited for a
    /// tool of its own that ignores SIGTERM, so neither ended, and STOP gave
    /// up on it at 10 s though it was quitting. Now what the agent started
    /// is ended outright once the agent has had its time to end it itself
    /// (GRACE, 3 s), the agent then ends as it quits (not ended: its own
    /// quit runs to the end), and STOP says stopped.
    #[tokio::test]
    async fn stop_ends_what_a_quitting_agent_waits_on_so_it_can_quit() {
        let home = hc::fake::Home::new();
        let quit = home.path().join("quit");
        let (agent, pid, tool) = spawned(WAITS_ON_ITS_TOOL, &[quit.to_str().unwrap()]).await;
        let began = std::time::Instant::now();
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "60"], 90)
            .await
            .unwrap();
        let took = began.elapsed();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        assert!(
            took >= std::time::Duration::from_secs(3),
            "its GRACE first: {took:?}"
        );
        let _ = agent.wait().await;
        assert_eq!(
            std::fs::read_to_string(&quit).unwrap().trim(),
            "quit",
            "it quit by itself"
        );
        assert!(!still_up(&tool).await, "its tool was ended");
    }

    /// GRACE is the clock's, not a count of looks: where `sleep` takes only
    /// whole seconds (BusyBox's, built without fractions) and fails at
    /// once on a quarter, STOP sleeps a whole second instead, and the tool
    /// is ended no sooner. Before, the looks followed each other at once
    /// (on Linux, twelve in a moment), and the tool was ended at once, with
    /// no time for the agent to end it itself: each quarter that failed
    /// was followed by the next look, not a second's sleep.
    #[tokio::test]
    async fn stop_gives_grace_by_the_clock_whatever_sleep_takes() {
        let home = hc::fake::Home::new();
        let sleep = home.join(".harness/bin/sleep");
        let real = std::fs::read_link(&sleep).unwrap();
        std::fs::remove_file(&sleep).unwrap();
        let slept = home.path().join("slept");
        hc::fake::write_program(
            &sleep,
            &format!(
                "#!/bin/sh\necho \"$PPID $1\" >> '{}'\ncase $1 in *.*) echo \"sleep: invalid number '$1'\" >&2; exit 1 ;; esac\nexec '{}' \"$@\"\n",
                slept.display(),
                real.display()
            ),
        );
        let quit = home.path().join("quit");
        let (agent, pid, _) = spawned(WAITS_ON_ITS_TOOL, &[quit.to_str().unwrap()]).await;
        let began = std::time::Instant::now();
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "60"], 90)
            .await
            .unwrap();
        let took = began.elapsed();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        assert!(
            took >= std::time::Duration::from_secs(3),
            "its GRACE first: {took:?}"
        );
        let _ = agent.wait().await;
        let slept = std::fs::read_to_string(&slept).unwrap();
        let lines: Vec<(&str, &str)> = slept.lines().filter_map(|l| l.split_once(' ')).collect();
        let stop: Vec<&str> = lines
            .iter()
            .filter(|(_, a)| *a == "0.25")
            .map(|(p, _)| *p)
            .collect();
        assert!(!stop.is_empty(), "{slept}");
        let its: Vec<&str> = lines
            .iter()
            .filter(|(p, _)| stop.contains(p))
            .map(|(_, a)| *a)
            .collect();
        assert!(
            its.chunks(2).all(|c| c == ["0.25", "1"] || c == ["0.25"]),
            "a second after each quarter that failed: {its:?}"
        );
    }

    /// The agent's own program below a launcher (named as the agent: here
    /// `agentx-real` below `agentx`) is the agent still, and never ended
    /// outright: it's quitting. Still there at the end of the wait (`$5`,
    /// here 6 s, well past GRACE: were it ended then, the launcher would
    /// end too, and STOP say stopped), STOP says the agent still runs (7),
    /// and both are left as they are.
    #[tokio::test]
    async fn stop_never_ends_the_agents_own_program_outright() {
        let home = hc::fake::Home::new();
        let bin = home.path().join("agentbin");
        std::fs::create_dir_all(&bin).unwrap();
        let (launcher, real) = (bin.join("agentx"), bin.join("agentx-real"));
        // Both are sh, by other names: a multi-call build of the system's
        // tools (uutils coreutils, as Ubuntu 26.04's) refuses to run as
        // a name not its own, so a linked `sleep` would end at once.
        std::os::unix::fs::symlink("/bin/sh", &launcher).unwrap();
        std::os::unix::fs::symlink("/bin/sh", &real).unwrap();
        let mut agent = hc::spawn_local(
            hc::local_command(&launcher)
                .args([
                    "-c",
                    r#"(trap "" TERM; exec "$1" -c 'while :; do sleep 1; done') & k=$!
trap 'wait $k; exit 0' TERM
echo $k
while :; do sleep 1 & wait $!; done"#,
                    "agentx",
                    real.to_str().unwrap(),
                ])
                .stdout(std::process::Stdio::piped()),
        )
        .unwrap();
        let pid = agent.id().unwrap().to_string();
        let program = first_line(&mut agent).await;
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let r = hc::sh(None, STOP, &[&pid, "agentx", "", "", "6"], 30)
            .await
            .unwrap();
        assert_eq!(r.code, 7, "{} {}", r.stdout, r.stderr);
        assert!(r.stdout.starts_with("quitting "), "{}", r.stdout);
        assert!(still_up(&pid).await && still_up(&program).await);
        let _ = hc::sh(None, r#"kill -KILL "$@""#, &[&pid, &program], 10).await;
        let _ = agent.wait().await;
    }

    /// Kiro's engine, node running acp-server.js below kiro-cli
    /// (`Agent::own_scripts`), holds the session and writes its log: it's
    /// Kiro still, and never ended outright, as what Kiro started is once
    /// GRACE is past. Still there at the end of the wait (here 6 s), STOP
    /// says Kiro still runs (7), and both are left as they are. Were the
    /// engine ended at GRACE, kiro-cli waiting on it would end too, and
    /// STOP say stopped.
    #[tokio::test]
    async fn stop_never_ends_kiros_engine_outright() {
        let home = hc::fake::Home::new();
        let bin = home.path().join("kirobin");
        std::fs::create_dir_all(&bin).unwrap();
        let (kiro, node) = (bin.join("kiro-cli"), bin.join("node"));
        let engine = bin.join("acp-server.js");
        // sh, by Kiro's names (as in the test above).
        std::os::unix::fs::symlink("/bin/sh", &kiro).unwrap();
        std::os::unix::fs::symlink("/bin/sh", &node).unwrap();
        std::fs::write(&engine, "trap '' TERM\nwhile :; do sleep 1; done\n").unwrap();
        let mut agent = hc::spawn_local(
            hc::local_command(&kiro)
                .args([
                    "-c",
                    r#"(exec "$1" "$2") & k=$!
trap 'wait $k; exit 0' TERM
echo $k
while :; do sleep 1 & wait $!; done"#,
                    "kiro-cli",
                    node.to_str().unwrap(),
                    engine.to_str().unwrap(),
                ])
                .stdout(std::process::Stdio::piped()),
        )
        .unwrap();
        let pid = agent.id().unwrap().to_string();
        let engine = first_line(&mut agent).await;
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let args = stop_args(pid.parse().unwrap(), Agent::Kiro, (None, None), 6);
        assert_eq!(args[1..], ["kiro-cli", "", "", "6", "acp-server.js"]);
        assert_eq!(
            stop_args(7, Agent::Claude, (None, None), 6)[1..],
            ["claude", "", "", "6"],
            "none for an agent with none"
        );
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let r = hc::sh(None, STOP, &args, 30).await.unwrap();
        assert_eq!(r.code, 7, "{} {}", r.stdout, r.stderr);
        assert!(still_up(&pid).await && still_up(&engine).await);
        let _ = hc::sh(None, r#"kill -KILL "$@""#, &[&pid, &engine], 10).await;
        let _ = agent.wait().await;
    }

    /// An agent that ignores SIGTERM itself won't quit when asked. On
    /// Linux STOP sees so (its SigIgn) before it signals anything, and says
    /// it (8): what it started runs on as it was. Before, it sent SIGTERM
    /// to all of it first, ending what it started, and said after two
    /// looks that it ignores it, as if it had been left as it was. macOS
    /// can't tell, so there it's asked, and STOP says it still runs (7) at
    /// the end of the wait (here 1 s), and how many of what it started
    /// ended.
    #[tokio::test]
    async fn stop_says_an_agent_that_ignores_sigterm_does() {
        let _home = hc::fake::Home::new();
        let (agent, pid, kid) = spawned(
            "trap '' TERM; (trap - TERM; exec sleep 3600) & echo $!; while :; do sleep 1; done",
            &[],
        )
        .await;
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "1"], 30)
            .await
            .unwrap();
        let said = (r.code, r.stdout.trim());
        if cfg!(target_os = "linux") {
            assert_eq!(said, (8, "ignores"), "{}", r.stderr);
            assert!(still_up(&kid).await, "nothing of it was signalled");
        } else {
            assert_eq!(r.code, 7, "{}", r.stderr);
            let ended: u64 = r
                .stdout
                .trim()
                .strip_prefix("quitting ")
                .unwrap()
                .parse()
                .unwrap();
            assert!(
                ended >= 1,
                "what it started ended, and is said to: {}",
                r.stdout
            );
            assert!(!still_up(&kid).await);
        }
        assert!(still_up(&pid).await, "left running");
        // Ended with its group.
        drop(agent);
    }

    /// A suspended agent (Ctrl-Z) would only act on SIGTERM once continued,
    /// which is the person's to do: STOP signals nothing and says so (9),
    /// at once. Before, SIGTERM waited, pending, for the whole wait, and the
    /// move said it might still be quitting.
    #[tokio::test]
    async fn stop_leaves_a_suspended_agent_as_it_is() {
        let _home = hc::fake::Home::new();
        let (agent, pid, kid) =
            spawned("sleep 3600 & echo $!; while :; do sleep 1; done", &[]).await;
        let _ = hc::sh(None, r#"kill -STOP "$1""#, &[&pid], 10).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let began = std::time::Instant::now();
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "6"], 30)
            .await
            .unwrap();
        assert_eq!((r.code, r.stdout.trim()), (9, "suspended"), "{}", r.stderr);
        assert!(
            began.elapsed() < std::time::Duration::from_secs(6),
            "at once"
        );
        assert!(still_up(&kid).await, "nothing of it was signalled");
        let stat = hc::sh(None, r#"ps -o stat= -p "$1""#, &[&pid], 10)
            .await
            .unwrap();
        assert!(
            stat.stdout.trim().starts_with('T'),
            "still suspended: {stat:?}"
        );
        drop(agent);
    }

    /// The agent ended at once (as Codex does, in 0.15 s), what it started
    /// still has GRACE to quit as asked: an MCP server that takes a moment
    /// to shut down isn't ended outright. Before, once the agent was gone,
    /// what it left was sent SIGKILL at the next look.
    #[tokio::test]
    async fn stop_gives_what_an_ended_agent_left_its_grace() {
        let home = hc::fake::Home::new();
        let done = home.path().join("done");
        // A shell named otherwise: not the agent's own program (`selves`).
        let mcp = home.path().join("mcp");
        std::os::unix::fs::symlink("/bin/sh", &mcp).unwrap();
        let (agent, pid, kid) = spawned(
            r#""$2" -c 'trap "sleep 1; echo done > \"$1\"; exit 0" TERM; while :; do sleep 1 & wait $!; done' mcp "$1" & echo $!; wait"#,
            &[done.to_str().unwrap(), mcp.to_str().unwrap()],
        )
        .await;
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "60"], 90)
            .await
            .unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        assert_eq!(
            std::fs::read_to_string(&done)
                .map(|d| d.trim().to_string())
                .ok(),
            Some("done".to_string()),
            "it quit as asked"
        );
        assert!(!still_up(&kid).await);
        let _ = agent.wait().await;
    }

    /// A pid among what the agent started that's another process's by the
    /// time it would be signalled (it ended, and the pid was given to a
    /// new one: its start isn't the one listed) is never signalled, and
    /// counts as gone. ps here says the tool started at another time, as
    /// a new process with its pid would. Before, every pid listed at the
    /// start was signalled while it ran, whatever ran it by then.
    #[tokio::test]
    async fn stop_never_signals_a_pid_given_to_another_process() {
        let home = hc::fake::Home::new();
        hc::fake::runs_on(&home, "Darwin");
        let (agent, pid, tool) = spawned(
            r#"sh -c 'trap "" TERM; exec sleep 3600' & echo $!; wait"#,
            &[],
        )
        .await;
        let ps = home.join(".harness/bin/ps");
        let harness = home.join(".harness/bin/ps.harness");
        std::fs::rename(&ps, &harness).unwrap();
        hc::fake::write_program(
            &ps,
            &format!(
                "#!/bin/sh\nif [ \"$*\" = \"-o stat= -o lstart= -p {tool}\" ]; then echo 'S Thu Jan  1 00:00:00 1970'; exit 0; fi\nexec '{}' \"$@\"\n",
                harness.display()
            ),
        );
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "60"], 90)
            .await
            .unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        std::fs::rename(&harness, &ps).unwrap();
        assert!(
            still_up(&tool).await,
            "not signalled: another process's now"
        );
        let _ = hc::sh(None, r#"kill -KILL "$1""#, &[&tool], 10).await;
        let _ = agent.wait().await;
    }

    /// What an ended agent left that STOP can't end (here one whose start
    /// can't be read: it's never signalled) is waited for `left_secs!()`
    /// past GRACE, not the whole wait (here 60 s): nothing runs the
    /// conversation, and a move's wait would spend its chat's hold. STOP
    /// says what's left (4), which is stopped.
    #[tokio::test]
    async fn stop_waits_for_what_it_cant_end_only_a_moment() {
        let home = hc::fake::Home::new();
        hc::fake::runs_on(&home, "Darwin");
        let (agent, pid, tool) = spawned(
            r#"sh -c 'trap "" TERM; exec sleep 3600' & echo $!; wait"#,
            &[],
        )
        .await;
        let ps = home.join(".harness/bin/ps");
        let harness = home.join(".harness/bin/ps.harness");
        std::fs::rename(&ps, &harness).unwrap();
        hc::fake::write_program(
            &ps,
            &format!(
                "#!/bin/sh\n[ \"$*\" = \"-o stat= -o lstart= -p {tool}\" ] && exit 1\nexec '{}' \"$@\"\n",
                harness.display()
            ),
        );
        let began = std::time::Instant::now();
        let r = hc::sh(None, STOP, &[&pid, "sh", "", "", "60"], 90)
            .await
            .unwrap();
        let took = began.elapsed();
        std::fs::rename(&harness, &ps).unwrap();
        assert_eq!(
            (r.code, r.stdout.trim()),
            (4, format!("left {tool}").as_str()),
            "{}",
            r.stderr
        );
        assert!(
            took < std::time::Duration::from_secs(30),
            "not the whole wait: {took:?}"
        );
        assert_eq!(super::stop_said(&r, Agent::Claude, 60), Ok(()));
        let _ = hc::sh(None, r#"kill -KILL "$1""#, &[&tool], 10).await;
        let _ = agent.wait().await;
    }

    /// On macOS, with no start time from /proc, STOP is given the
    /// process's start as the look for copies saw it (RESUMERS' `B`, as ps
    /// tells it): another start, a process that got the pid since, is
    /// "not" it (exit 3), and ends nothing; the look's is.
    #[tokio::test]
    async fn stop_on_macos_ends_nothing_started_after_the_look() {
        let home = hc::fake::Home::new();
        hc::fake::runs_on(&home, "Darwin");
        let sleeper = hc::spawn_local(hc::local_command("sleep").arg("30")).unwrap();
        let pid = sleeper.id().unwrap().to_string();
        let me = hc::fake::my_uid();
        let n: u64 = pid.parse().unwrap();
        hc::fake::processes(&home, &[hc::fake::Process::new(me, n, 1, "sleep 30")]);
        let look = hc::sh(None, RESUMERS, &["SID", "", &pid], 20)
            .await
            .unwrap();
        assert!(look.ok(), "{look:?}");
        let born = look
            .stdout
            .lines()
            .find_map(|l| l.strip_prefix(&format!("B {pid} ")))
            .expect("ps tells when it started")
            .to_string();
        let other = "Mon Jan  1 00:00:00 2001".replace("  ", " ");
        let r = hc::sh(None, STOP, &[&pid, "sleep", "", &other], 20)
            .await
            .unwrap();
        assert_eq!((r.code, r.stdout.trim()), (3, "not sleep"), "{}", r.stderr);
        let r = hc::sh(None, STOP, &[&pid, "sleep", "", &born], 20)
            .await
            .unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        let _ = sleeper.wait().await;
    }

    #[tokio::test]
    async fn stop_ends_what_the_process_started_too() {
        let _home = hc::fake::Home::new();
        // A launcher (sh) whose real program (sleep) runs below it.
        // Started in a group of its own: ended, sleep and all, if the test
        // fails before STOP ends it.
        let mut child = hc::spawn_local(
            hc::local_command("sh")
                .args(["-c", "sleep 3600 & echo $! ; wait"])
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

    /// On macOS STOP asks ps (here the harness's, over the computer's own):
    /// it ends the program; a ps that can't run, or can't list every
    /// process, is "can't read" (exit 5), never "gone", and ends nothing
    /// (pr-79-round6.md, take note). Nothing here reads Linux's /proc
    /// (pr-79-round8.md, defect 8).
    #[tokio::test]
    async fn stop_on_macos_never_takes_a_ps_that_cant_run_for_gone() {
        let home = hc::fake::Home::new();
        hc::fake::runs_on(&home, "Darwin");
        // Its own group: ended by the drop if the test fails first.
        let sleeper = hc::spawn_local(hc::local_command("sleep").arg("30")).unwrap();
        let pid = sleeper.id().unwrap().to_string();
        let ps = home.join(".harness/bin/ps");
        let harness_ps = std::fs::read_to_string(&ps).unwrap();
        // Whether it runs (not ended, not waiting to be reaped), as the
        // harness's ps sees it.
        let runs = || {
            let stat = hc::fake::command(&ps)
                .args(["-o", "stat=", "-p", &pid])
                .output();
            let stat = String::from_utf8_lossy(&stat.unwrap().stdout)
                .trim()
                .to_string();
            !stat.is_empty() && !stat.starts_with('Z')
        };
        hc::fake::write_program(
            &ps,
            "#!/bin/sh\necho 'sh: 1: ps: not found' >&2\nexit 127\n",
        );
        let r = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!((r.code, r.stderr.trim()), (5, "ps can't list processes"));
        hc::fake::write_program(&ps, &harness_ps);
        assert!(runs(), "a ps that can't run ends nothing");
        assert_eq!(
            super::stop_said(&r, Agent::Claude, 6),
            Err(NotStopped::Not(
                "couldn't stop it: ps can't list processes".to_string()
            ))
        );
        let harness = home.join(".harness/bin/ps.harness");
        std::fs::rename(&ps, &harness).unwrap();
        hc::fake::write_program(
            &ps,
            &format!(
                "#!/bin/sh\n[ \"$*\" = \"-ww -A -o pid= -o ppid= -o lstart= -o args=\" ] && exit 1\nexec {} \"$@\"\n",
                harness.display()
            ),
        );
        let r = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!((r.code, r.stderr.trim()), (5, "ps can't list processes"));
        std::fs::rename(&harness, &ps).unwrap();
        assert!(runs(), "a ps that can't list every process ends nothing");
        let r = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "stopped"), "{}", r.stderr);
        let _ = sleeper.wait().await;
        assert!(!runs());
        let r = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "gone"));
    }

    /// STOP on Linux ends nothing it can't prove is the process it was
    /// asked to end (pr-79-round7.md, defects 2, 3, 4, 9 and 10): its stat
    /// unreadable (hidepid), another start time, /proc unreadable, the
    /// batch read failing or xargs missing (round 8, defect 3), or a pid
    /// this test didn't start. Linux's own /proc, so Linux only (round 8,
    /// defect 8); macOS's: `stop_on_macos_never_takes_a_ps_that_cant_run_for_gone`.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_ends_nothing_it_cant_prove() {
        let home = hc::fake::Home::new();
        let sleeper = hc::spawn_local(hc::local_command("sleep").arg("30")).unwrap();
        let pid = sleeper.id().unwrap().to_string();
        let runs = || {
            std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .is_ok_and(|s| s.rsplit(") ").next().is_some_and(|f| !f.starts_with('Z')))
        };
        let stop = |args: Vec<String>| async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            hc::sh(None, STOP, &args, 20).await.unwrap()
        };
        // The harness's `tool` (a link to the system's) failing, until
        // `mended`.
        let failing = |tool: &str| {
            let path = home.join(".harness/bin").join(tool);
            let real = std::fs::read_link(&path).unwrap();
            hc::fake::write_program(&path, "#!/bin/sh\nexit 126\n");
            (path, real)
        };
        let mended = |(path, real): (std::path::PathBuf, std::path::PathBuf)| {
            std::fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(real, path).unwrap();
        };
        let start = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        let start = start
            .rsplit(") ")
            .next()
            .unwrap()
            .split(' ')
            .nth(19)
            .unwrap();
        let said = |r: &hc::Out| {
            (
                r.code,
                r.stdout.trim().to_string(),
                r.stderr.trim().to_string(),
            )
        };

        let cat = failing("cat");
        let r = stop(vec![pid.clone(), "sleep".into()]).await;
        assert_eq!(
            said(&r),
            (5, "".into(), format!("process {pid} can't be read"))
        );
        mended(cat);

        let r = stop(vec![pid.clone(), "sleep".into(), "1".into()]).await;
        assert_eq!(
            said(&r),
            (3, "not sleep".into(), "".into()),
            "another start"
        );

        let ln = failing("ln");
        let r = stop(vec![pid.clone(), "sleep".into()]).await;
        assert_eq!(said(&r), (5, "".into(), "/proc can't be read".into()));
        mended(ln);

        let xargs = failing("xargs");
        let r = stop(vec![pid.clone(), "sleep".into(), start.into()]).await;
        assert_eq!(said(&r), (5, "".into(), "/proc can't be read".into()));
        std::fs::remove_file(&xargs.0).unwrap();
        let r = stop(vec![pid.clone(), "sleep".into(), start.into()]).await;
        let none = "xargs isn't installed (findutils has it)";
        assert_eq!(said(&r), (5, "".into(), none.into()), "no xargs");
        // The read of which are Codex's shared background server failing
        // (pr-79-round10.md, defect 1): what's below might be one.
        hc::fake::write_program(
            &xargs.0,
            &format!(
                "#!/bin/sh\n[ \"$1\" = grep ] && exit 125\nexec {} \"$@\"\n",
                xargs.1.display()
            ),
        );
        let r = stop(vec![pid.clone(), "sleep".into(), start.into()]).await;
        assert_eq!(said(&r), (5, "".into(), "/proc can't be read".into()));
        std::fs::remove_file(&xargs.0).unwrap();
        std::os::unix::fs::symlink(&xargs.1, &xargs.0).unwrap();

        // Not this test's: as if it weren't there, never read. (A program
        // name no process has: were it read, it would be "not …", and
        // nothing signalled either way.)
        let r = stop(vec!["1".into(), "no-such-program".into()]).await;
        assert_eq!(said(&r), (0, "gone".into(), "".into()));
        assert!(runs(), "nothing ended");
        drop(sleeper);
    }

    /// On Linux a process whose command line can't be read while it still
    /// runs is "can't read" (exit 5), never "gone", and nothing ends; one
    /// that ended and wasn't reaped yet (a zombie) is gone. Linux's own
    /// /proc, so Linux only (pr-79-round8.md, defect 8).
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_tells_a_process_it_cant_read_from_one_gone() {
        let home = hc::fake::Home::new();
        let sleeper = hc::spawn_local(hc::local_command("sleep").arg("30")).unwrap();
        let pid = sleeper.id().unwrap().to_string();
        let state = |pid: &str| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            stat.rsplit(") ").next().and_then(|f| f.chars().next())
        };
        // The read of /proc/<pid>/cmdline fails, as it would were it hidden.
        let tr = home.join(".harness/bin/tr");
        let real_tr = std::fs::read_link(&tr).unwrap();
        hc::fake::write_program(&tr, "#!/bin/sh\nexit 1\n");
        assert!(
            std::fs::read(&real_tr).unwrap().len() > 100,
            "the real tr is left as it was"
        );
        let r = hc::sh(None, STOP, &[&pid, "sleep"], 20).await.unwrap();
        assert_eq!(
            (r.code, r.stdout.trim(), r.stderr.trim()),
            (5, "", format!("process {pid} can't be read").as_str())
        );
        assert_eq!(state(&pid), Some('S'), "nothing ended");
        std::fs::remove_file(&tr).unwrap();
        drop(sleeper);

        // A child that exits under a parent that never reaps it: only once
        // its parent is sleep, as a shell that hadn't gone on to it yet
        // could reap it first (pr-79-round10.md, take note 1).
        let child = r#"until [ "$(cat /proc/$PPID/comm)" = sleep ]; do sleep 0.01; done"#;
        let mut parent = hc::spawn_local(
            hc::local_command("sh")
                .args(["-c", &format!("sh -c '{child}' & echo $!; exec sleep 30")])
                .stdout(std::process::Stdio::piped()),
        )
        .unwrap();
        let mut out = tokio::io::BufReader::new(parent.stdout().unwrap());
        let mut zombie = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut out, &mut zombie)
            .await
            .unwrap();
        let zombie = zombie.trim().to_string();
        for _ in 0..200 {
            if state(&zombie) == Some('Z') {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!(state(&zombie), Some('Z'));
        let r = hc::sh(None, STOP, &[&zombie, "sh"], 20).await.unwrap();
        assert_eq!((r.code, r.stdout.trim()), (0, "gone"), "{}", r.stderr);
    }

    /// Sheepy Test keeps to its own folder, herdr-core and core however
    /// it's opened (from the Finder, with no environment of its own, or
    /// from a terminal of the real core, with its HC_SESSION); any other
    /// build sets nothing.
    #[test]
    fn a_test_build_moves_only_its_own_sessions_to_a_chat() {
        assert_eq!(test_build_may_move(false, "/srv/shop"), Ok(()));
        assert_eq!(
            test_build_may_move(true, "/Users/me/.sheepy-test/work"),
            Ok(())
        );
        assert_eq!(
            test_build_may_move(true, "/home/me/.sheepy-test/work/a"),
            Ok(())
        );
        for theirs in [
            "/srv/shop",
            "/Users/me",
            "/Users/me/.sheepy-testing",
            "/Users/me/x.sheepy-test",
            "",
        ] {
            assert!(
                test_build_may_move(true, theirs).is_err_and(|e| !e.contains("/Users/me")),
                "{theirs}"
            );
        }
    }

    #[test]
    fn a_test_build_keeps_to_its_own_folder_and_core() {
        let home = std::path::Path::new("/Users/someone");
        assert!(test_build_settings(false, Some(home)).is_empty());
        assert!(test_build_settings(true, None).is_empty());
        let all = test_build_settings(true, Some(home));
        let get = |k: &str| all.iter().find(|(x, _)| *x == k).map(|(_, v)| v.as_str());
        assert_eq!(get("SHEEPY_DIR"), Some(".sheepy-test"));
        assert_eq!(
            get("SHEEPY_HC"),
            Some("/Users/someone/.sheepy-test/bin/herdr-core")
        );
        assert_eq!(get("HC_SESSION"), Some("sheepy-test"));
        assert_eq!(get("SHEEPY_RECONCILE"), Some("1"));
        assert_eq!(get("SHEEPY_CORE_UPDATE"), Some("ask"));
        assert_eq!(hc::dir_name_from(get("SHEEPY_DIR")), ".sheepy-test");
        assert!(hc::own_core_from(get("HC_SESSION")));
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

    /// STOP never ends Codex's shared background server or its update
    /// helper, nor what runs below one, when it's below the process STOP
    /// ends: the terminal `codex` that started them is their parent
    /// (pr-79-round10.md, defect 1; pr-79-round11.md, defect 1). The rest
    /// below that process ends, another program's Codex app-server too
    /// (pr-79-round11.md, mutant B). Asked to end the server or the helper
    /// itself, it ends nothing and says why. Through /proc and through ps
    /// (macOS's way); Linux's own /proc tells what still runs, so Linux
    /// only.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stop_never_ends_codexs_shared_server_below_what_it_ends() {
        let home = hc::fake::Home::new();
        // Codex's program as its command line shows it: a shell named
        // codex, whose `-c` is one of Codex's options with a value.
        let codex = home.join("stand-in/codex");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink("/bin/sh", &codex).unwrap();
        // Whether process `pid` runs (not ended, not waiting to be reaped),
        // whoever its parent is now.
        let runs = |pid: &str| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            stat.rsplit(") ")
                .next()
                .is_some_and(|f| !f.is_empty() && !f.starts_with('Z'))
        };
        for os in ["Linux", "Darwin"] {
            hc::fake::runs_on(&home, os);
            // A terminal's codex that started the server and its update
            // helper, its children, as Codex does, a tool of its own, and
            // an app-server of its own that isn't the server. No word of
            // theirs has a space in it: macOS's ps joins their words with
            // spaces.
            let terminal = home.join("stand-in/terminal");
            let server = "sleep${IFS}30&echo${IFS}below${IFS}$!;wait";
            let helper = "sleep${IFS}30&echo${IFS}helped${IFS}$!;wait";
            let script = format!(
                "c='{}'\n\
                 \"$c\" -c '{server}' app-server --listen unix:// --analytics-default-enabled &\n\
                 echo \"server $!\"\n\
                 \"$c\" -c '{helper}' app-server daemon pid-update-loop &\n\
                 echo \"helper $!\"\n\
                 \"$c\" -c 'sleep${{IFS}}30;:' app-server --analytics-default-enabled &\n\
                 echo \"plain $!\"\n\
                 sleep 30 & echo \"tool $!\"\nwait\n",
                codex.display()
            );
            std::fs::write(&terminal, script).unwrap();
            let mut child = hc::spawn_local(
                hc::local_command(&codex)
                    .args(["-c", &format!(".${{IFS}}{}", terminal.display())])
                    .args(["resume", "X"])
                    .stdout(std::process::Stdio::piped()),
            )
            .unwrap();
            let pid = child.id().unwrap().to_string();
            let mut out = tokio::io::BufReader::new(child.stdout().unwrap());
            let mut said = std::collections::HashMap::new();
            while said.len() < 6 {
                let mut line = String::new();
                tokio::io::AsyncBufReadExt::read_line(&mut out, &mut line)
                    .await
                    .unwrap();
                let (what, pid) = line.trim().split_once(' ').unwrap();
                said.insert(what.to_string(), pid.to_string());
            }
            let (server, below, tool) = (&said["server"], &said["below"], &said["tool"]);
            let (helper, helped, plain) = (&said["helper"], &said["helped"], &said["plain"]);
            let kept = [server, below, helper, helped].map(String::as_str);
            // While they're still this test's (below its terminal), which
            // is all STOP reaches in a test.
            for asked in [server, helper] {
                let r = hc::sh(None, STOP, &[asked, "codex"], 20).await.unwrap();
                let why = format!(
                    "process {asked} is Codex's shared background server or one of its \
                     helpers, which serve other conversations too"
                );
                assert_eq!((r.code, r.stderr.trim()), (6, why.as_str()), "{os}");
            }
            assert!(kept.iter().all(|p| runs(p)), "{os}");
            let r = hc::sh(None, STOP, &[&pid, "codex"], 20).await.unwrap();
            assert_eq!(
                (r.code, r.stdout.trim()),
                (0, "stopped"),
                "{os}: {}",
                r.stderr
            );
            let _ = child.wait().await;
            assert!(
                !runs(tool) && !runs(plain),
                "{os}: what the terminal's codex ran ended"
            );
            assert!(
                kept.iter().all(|p| runs(p)),
                "{os}: the server, its helper and all they run go on"
            );
            // This test's own processes, by the pids they gave.
            let kill = hc::sh(None, r#"kill "$@""#, &kept, 10).await;
            assert_eq!(kill.unwrap().code, 0, "{os}");
        }
    }

    #[tokio::test]
    async fn stop_ends_only_the_program_named() {
        let _home = hc::fake::Home::new();
        let child = hc::spawn_local(hc::local_command("sleep").arg("3600")).unwrap();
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
    fn codex_flags_for_model_and_effort() {
        assert_eq!(
            Agent::Codex.settings_flags(None, None).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            Agent::Codex
                .settings_flags(Some("gpt-5.6-sol"), Some("high"))
                .unwrap(),
            vec!["-m", "gpt-5.6-sol", "-c", "model_reasoning_effort=high"]
        );
        assert!(Agent::Codex.settings_flags(Some("-x"), None).is_err());
        assert!(Agent::Codex.settings_flags(None, Some("extreme")).is_err());
        assert_eq!(
            Agent::Codex.settings_flags(None, Some("ultra")).unwrap(),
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
        let none = agent_models(None, "codex".into(), None).await.unwrap();
        assert_eq!(none["models"], serde_json::json!([]));
        let codex = home.join("bin/codex");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        hc::fake::write_program(
            &codex,
            r#"#!/bin/sh
echo '{"models": [{"slug": "fake-1", "display_name": "Fake", "visibility": "list"}]}'
"#,
        );
        let found = agent_models(None, "codex".into(), None).await.unwrap();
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
        let models = agent_models(Some("vps".into()), "codex".into(), None).await;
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
        assert_eq!(
            Agent::Claude.settings_flags(None, None).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            Agent::Claude
                .settings_flags(Some("default"), Some(""))
                .unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            Agent::Claude
                .settings_flags(Some("opus[1m]"), Some("xhigh"))
                .unwrap(),
            vec!["--model", "opus[1m]", "--effort", "xhigh"]
        );
        assert!(
            Agent::Claude
                .settings_flags(Some("--dangerous"), None)
                .is_err()
        );
        assert!(
            Agent::Claude
                .settings_flags(Some("opus; rm"), None)
                .is_err()
        );
        assert!(Agent::Claude.settings_flags(None, Some("extreme")).is_err());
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

    /// Sheepy started without $SHELL (by launchd, as herdr-core's server
    /// can be): the account's own login shell is asked, as the helper does
    /// (sheepy_agent.py login_shell), not /bin/sh, whose PATH lacks what
    /// the person's startup files add.
    #[test]
    fn without_shell_the_accounts_login_shell_finds_the_program() {
        let dir = hc::fake::Folder::new();
        let tools = dir.join("tools");
        let bin = dir.join("bin");
        std::fs::create_dir_all(&tools).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        let exe = tools.join("codex");
        hc::fake::write_program(&exe, "#!/bin/sh\n");
        let shell = dir.join("zsh");
        hc::fake::write_program(
            &shell,
            &format!(
                "#!/bin/sh\nexec /bin/sh -c \"PATH={}:/usr/bin:/bin; $2\"\n",
                tools.display()
            ),
        );
        // The account database, as getent (Linux) and dscl (macOS) print it.
        hc::fake::write_program(
            &bin.join("getent"),
            &format!(
                "#!/bin/sh\n[ \"$1 $2\" = \"passwd $(id -un)\" ] && echo \"me:x:501:20:Me Too:/Users/me:{}\"\n",
                shell.display()
            ),
        );
        hc::fake::write_program(
            &bin.join("dscl"),
            &format!("#!/bin/sh\necho 'UserShell: {}'\n", shell.display()),
        );
        let look = |home: &std::path::Path| {
            // Started as launchd starts it: no SHELL.
            let out = hc::fake::command("/bin/sh")
                .arg("-c")
                .arg(PROGRAM_LOOK)
                .arg("sh")
                .arg("codex")
                .env_remove("SHELL")
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .env("HOME", home)
                .output()
                .unwrap();
            program_path(&String::from_utf8_lossy(&out.stdout), "codex")
        };
        assert_eq!(look(dir.path()).as_deref(), Some(exe.to_str().unwrap()));
        // An account whose login shell doesn't have it: none. That shell is
        // the harness's, which reads the home's .profile only: never the
        // computer's own /etc/profile, whose PATH may have a real codex.
        let home = hc::fake::Home::new();
        let (_, login_shell) = hc::fake::machine_env(&home)
            .into_iter()
            .find(|(k, _)| *k == "SHELL")
            .unwrap();
        let login_shell = login_shell.to_str().unwrap().to_string();
        for (program, line) in [
            (
                "getent",
                format!("me:x:501:20:Me Too:/Users/me:{login_shell}"),
            ),
            ("dscl", format!("UserShell: {login_shell}")),
        ] {
            hc::fake::write_program(&bin.join(program), &format!("#!/bin/sh\necho '{line}'\n"));
        }
        assert_eq!(look(home.path()), None);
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

/// Against a real herdr-core with a machine (scripts/real-machine.sh sets
/// them up, each in a home of its own): whether `open_in` tells a
/// conversation open on the machine, one not open there, and a machine
/// that doesn't answer; and what its look for other copies found there.
/// That look reads the machine's real processes: `ps` on macOS, and on
/// Linux /proc, which the script links where a test build reads it
/// (`proc_root`). Ignored: run by that script.
#[cfg(test)]
mod real_machine {
    use crate::hc::fake::Herdr;

    fn said(r: &Result<super::Found, super::NotKnown>) -> String {
        match r {
            Ok(f) => format!("open: {:?}, copies: {:?}", f.open, f.copies),
            Err(super::NotKnown::Unanswered(e)) => format!("unanswered: {e}"),
            Err(super::NotKnown::Unreadable(e)) => format!("unreadable: {e}"),
            Err(super::NotKnown::Unlisted(e)) => format!("unlisted: {e}"),
            Err(super::NotKnown::NoXargs(e)) => format!("no xargs: {e}"),
            Err(super::NotKnown::FilesUnread(e)) => format!("files unread: {e}"),
        }
    }

    fn real() -> Option<(Herdr, String, String)> {
        let hc = std::env::var("SHEEPY_REAL_HC").ok()?;
        let id = std::env::var("SHEEPY_REAL_ID").ok()?;
        let at = std::env::var("SHEEPY_REAL_AT").ok()?;
        Some((Herdr::new(&format!("exec '{hc}' \"$@\"")), id, at))
    }

    /// The process in front of terminal `at`, as herdr-core reports it.
    async fn in_front(at: &str) -> Option<u64> {
        let got = crate::hc::run(&["get", at, "--json"]).await.ok()?;
        let t: serde_json::Value = serde_json::from_str(got.stdout.trim()).ok()?;
        t["foreground"]["pid"].as_u64()
    }

    /// What the look for other copies found (`Copies::found`, `served`).
    fn copies(
        r: &Result<super::Found, super::NotKnown>,
    ) -> Option<(Option<super::Elsewhere>, bool)> {
        r.as_ref().ok().map(|f| (f.copies.found, f.copies.served))
    }

    #[tokio::test]
    #[ignore]
    async fn real_machine_open_and_not_open() {
        let (_herdr, id, at) = real().expect("SHEEPY_REAL_HC, SHEEPY_REAL_ID, SHEEPY_REAL_AT");
        let front = in_front(&at).await;
        println!("in front of {at}: {front:?}");
        assert!(
            front.is_some(),
            "herdr-core reports what's in front of {at}"
        );
        let open = super::open_in(Some("vps"), &id, &[]).await;
        println!("open one: {}", said(&open));
        assert_eq!(
            open.as_ref()
                .ok()
                .and_then(|f| f.open.as_ref()?.address().map(String::from)),
            Some(at.clone()),
            "{}",
            said(&open)
        );
        // No copy outside Sheepy's terminal: the one agent the look found is
        // the one herdr-core has in front of it.
        assert_eq!(
            copies(&open),
            Some((front.map(super::Elsewhere::Process), false)),
            "{}",
            said(&open)
        );
        let other = super::open_in(Some("vps"), "99999999-2222-4333-8444-555555555555", &[]).await;
        println!("other one: {}", said(&other));
        assert_eq!(
            other.as_ref().ok().map(|f| f.open.clone()),
            Some(None),
            "{}",
            said(&other)
        );
        assert_eq!(copies(&other), Some((None, false)), "{}", said(&other));
    }

    #[tokio::test]
    #[ignore]
    async fn real_machine_not_answering() {
        let (_herdr, id, _) = real().expect("SHEEPY_REAL_HC, SHEEPY_REAL_ID, SHEEPY_REAL_AT");
        let r = super::open_in(Some("vps"), &id, &[]).await;
        println!("not answering: {}", said(&r));
        assert!(
            matches!(r, Err(super::NotKnown::Unanswered(_))),
            "{}",
            said(&r)
        );
    }
}

/// The reconciler's actions against a real herdr-core and machine
/// (scripts/real-update.sh sets them up, after updating both): moving a
/// conversation running outside Sheepy on the machine to Sheepy's chat,
/// and the reconciler starting a lost session again with the window's own
/// code (`Hands`), each with its real checks that the conversation runs
/// nowhere else; their chats' agent is a stand-in that speaks the helper's
/// protocol. Then a machine with nothing installed, added as the window
/// adds one (decision 24). Ignored: run by that script.
#[cfg(test)]
mod real_acting {
    use crate::hc::fake::Herdr;
    use crate::sessions::act::{self, Acting, Conversation, Hands as _};
    use crate::sessions::record::{By, Record};

    fn var(k: &str) -> String {
        std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-update.sh"))
    }

    /// Whether a terminal on vps runs the conversation `id`.
    async fn running(id: &str) -> Option<String> {
        let out = crate::hc::run(&["ls", "--json"]).await.ok()?;
        let v: serde_json::Value = serde_json::from_str(out.stdout.trim()).ok()?;
        for t in v["terminals"].as_array()? {
            let at = t["address"].as_str()?;
            if !at.starts_with("vps/") || t["state"] != "live" {
                continue;
            }
            let got = crate::hc::run(&["get", at, "--json"]).await.ok()?;
            if got.stdout.contains(id) {
                return Some(at.to_string());
            }
        }
        None
    }

    #[tokio::test]
    #[ignore]
    async fn real_take_over_then_the_reconciler_finishes_a_reopen_left_part_way() {
        let hc = var("SHEEPY_REAL_HC");
        let pid: u64 = var("SHEEPY_REAL_OUTSIDE_PID").parse().unwrap();
        let outside = var("SHEEPY_REAL_OUTSIDE_ID");
        let lost = var("SHEEPY_REAL_LOST_ID");
        let work = format!("{}/work", var("SHEEPY_REAL_MACHINE_HOME"));
        let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
        super::ready_watch::SECS.with(|s| s.set(10));

        // Moving it to the chat: it isn't open in Sheepy, its chat gets
        // ready there, the copy outside ends, and the conversation goes on
        // in the chat.
        assert_eq!(running(&outside).await, None);
        let r = super::take_over_timed(
            &mut crate::timing::Clock::new(),
            Some("vps".into()),
            pid,
            "claude".into(),
            outside.clone(),
            work.clone(),
            Some("Taken over".into()),
        )
        .await;
        println!("take over: {r:?}");
        let at = r.expect("taken over");
        assert!(at.starts_with("vps/"), "{at}");
        assert_eq!(running(&outside).await.as_deref(), Some(at.as_str()));
        // The system ps (the harness's is a test home's, and there is
        // none): gone, or a zombie its parent, the script, hasn't reaped.
        let ps = crate::hc::fake::command("/bin/ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
        assert!(
            stat.is_empty() || stat.starts_with('Z'),
            "the copy outside ended: {stat}"
        );
        // Taken over again: refused, it's open in Sheepy now.
        let again = super::take_over_timed(
            &mut crate::timing::Clock::new(),
            Some("vps".into()),
            pid,
            "claude".into(),
            outside.clone(),
            work.clone(),
            None,
        )
        .await;
        assert!(again.is_err(), "{again:?}");

        // A reopen of a closed conversation on vps that a Sheepy left part
        // way (it ended before it started it): the reconciler finishes it,
        // once, and it's out of the archive.
        let mut rec = Record::in_memory("t").unwrap();
        let now = crate::sessions::record::now_ms();
        let c = Conversation {
            machine: "vps".into(),
            agent: "claude".into(),
            agent_session_id: lost.clone(),
            cwd: work.clone(),
            title: Some("Lost one".into()),
            grp: Some("Tests".into()),
        };
        rec.archive_put(
            &c.archived(true, "closed in Sheepy", now - 60_000),
            By::Person,
            now,
        )
        .unwrap();
        let gone = act::Owner {
            pid: u32::MAX,
            since: 1,
        };
        rec.action_begin(
            Some(&lost),
            "vps",
            act::REOPEN,
            &act::detail(gone, None, None, Some(&c)),
            By::Person,
            now,
        )
        .unwrap();
        let mut state = Acting::default();
        let mut told = vec![];
        let done = act::act(
            &mut rec,
            "vps",
            &[],
            &Default::default(),
            &Default::default(),
            &super::Hands,
            &mut state,
            &crate::sessions::record::now_ms,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        println!(
            "{done:?} {told:?} {:?}",
            rec.events(Some(&lost), None, 20).unwrap()
        );
        assert_eq!(done.acted, 1, "{told:?}");
        assert!(rec.actions().unwrap().is_empty());
        assert!(rec.archived().unwrap().is_empty());
        let started = running(&lost).await.expect("it runs on vps");
        println!("started in {started}");
        // It isn't there twice: starting it again is refused by the check.
        let twice = super::Hands.start(&c).await;
        assert!(twice.is_err(), "{twice:?}");
    }

    /// A machine with no herdr-core (SHEEPY_REAL_NEW_HOME, reached as over
    /// ssh), added as the window adds one: it gets this computer's
    /// herdr-core (SHEEPY_REAL_HERE_BIN, at SHEEPY_REAL_TO, the latest
    /// release), the same bytes, there in ~/.local/bin; it connects, runs
    /// what it's given, and nothing is left to update.
    #[tokio::test]
    #[ignore]
    async fn real_a_machine_added_from_scratch_gets_this_computers_herdr_core() {
        let hc = var("SHEEPY_REAL_HC");
        let to = var("SHEEPY_REAL_TO");
        let installed =
            std::path::Path::new(&var("SHEEPY_REAL_NEW_HOME")).join(".local/bin/herdr-core");
        let here = std::fs::read(var("SHEEPY_REAL_HERE_BIN")).unwrap();
        let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
        assert!(!installed.exists(), "nothing there before");
        let added = super::machine_add("devdesk".into(), None).await;
        println!("added: {added:?}");
        let added = added.expect("added");
        assert_eq!(added["name"], "devdesk", "{added}");
        let says = crate::hc::fake::command(&installed)
            .arg("--version")
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&says.stdout).trim(),
            format!("hc {to}"),
            "it runs there"
        );
        // On Linux a bare binary: this computer's, the same bytes. A Mac's
        // herdr-core installs as a signed bundle (herdr-core machines.rs
        // install_payload), so there it's the release alone.
        if cfg!(target_os = "linux") {
            assert_eq!(
                std::fs::read(&installed).ok().as_deref(),
                Some(here.as_slice()),
                "this computer's herdr-core, the same bytes"
            );
        }
        let listed = crate::hc::run(&["machine", "ls", "--json"]).await.unwrap();
        let machines: serde_json::Value = serde_json::from_str(listed.stdout.trim()).unwrap();
        let devdesk = machines["machines"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["name"] == "devdesk")
            .cloned()
            .unwrap_or_default();
        assert_eq!(devdesk["state"], "connected", "{machines}");
        assert_eq!(
            devdesk["version"]
                .as_str()
                .map(|v| v.trim_start_matches("hc ")),
            Some(to.as_str()),
            "{machines}"
        );
        let ran = crate::hc::sh(Some("devdesk"), "echo ran there", &[], 20)
            .await
            .unwrap();
        assert_eq!(ran.stdout.trim(), "ran there");
        // Up to date, here and there: the rollout has nothing to do.
        let none = crate::core_update::bring_up(&to, &mut Default::default(), &Settled).await;
        assert_eq!(none, []);
    }

    /// The reconciler with nothing running anywhere and every machine
    /// settled with nothing live: for a rollout with nothing to do.
    struct Settled;

    impl crate::core_update::Around for Settled {
        fn acting(&self, _: Option<&str>) -> bool {
            false
        }
        fn live(&self, _: &str) -> Option<Vec<crate::core_update::Identity>> {
            Some(vec![])
        }
        fn updating(&self, machine: &str, _: bool) {
            panic!("nothing is updated, yet {machine:?} was")
        }
    }
}
