//! Sessions run through the agents' own protocols: Claude Code's stream-json
//! control protocol (what its Agent SDK speaks) and Codex's app-server,
//! driven by sheepy_agent.py in a herdr-core terminal on the session's
//! machine, so the agent outlives the window. Sheepy talks to it through its
//! folder there, ~/.sheepy/agents/<key>/: commands into inbox/, events out of
//! events.jsonl, the latest of it in state. Only herdr-core's own channel is
//! used: nothing listens anywhere.

use crate::hc;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};

/// The helper: always the one this Sheepy came with. One Python program,
/// joined from what every agent shares and each agent's own part (it goes to
/// the session's machine as text, where it has no files to import). The tests
/// join the same files (test/python.js reads this list).
pub const HELPER: &str = concat!(
    include_str!("sheepy_agent.py"),
    include_str!("agents/claude/run.py"),
    include_str!("agents/codex/run.py"),
    include_str!("agents/acp/run.py"),
    include_str!("agents/kiro/run.py"),
    include_str!("agents/run.py"),
);
/// What `python3 -I -c` runs: the helper's source, which comes as the
/// arguments after it (how many, then its parts: `source_parts`), with that
/// source at hand, so the helper keeps a copy of itself (helper.py in its
/// folder) that herdr-core starts it again from (OSC 7577: a command line
/// short enough to report).
pub const BOOT: &str = include_str!("helper_boot.py");

/// The most bytes in one of the source's parts: Linux takes no single
/// argument longer than 128 KiB (MAX_ARG_STRLEN), whatever the whole
/// command line may be, and the helper's source has grown past 100 KB.
const PART: usize = 64 * 1024;

/// The helper's `source` as `BOOT` takes it: how many parts, then the
/// parts, each at most `PART` bytes, cut between characters.
pub(crate) fn source_parts(source: &str) -> Vec<String> {
    let mut parts = vec![];
    let mut rest = source;
    while !rest.is_empty() {
        let mut cut = rest.len().min(PART);
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        parts.push(rest[..cut].to_string());
        rest = &rest[cut..];
    }
    let mut out = vec![parts.len().to_string()];
    out.extend(parts);
    out
}

/// The label naming a terminal's helper (its folder's key), and its agent's.
pub const KEY_LABEL: &str = "sheepy.helper";
pub const AGENT_LABEL: &str = "sheepy.agent";

/// A new session's key: unique enough (the time in nanoseconds and this
/// process), and only hex, so it can't name another path.
pub fn new_key() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}{:04x}", std::process::id() & 0xffff)
}

/// A key as new_key makes them, and nothing that could be a path.
pub fn valid_key(key: &str) -> bool {
    (8..=48).contains(&key.len()) && key.chars().all(|c| c.is_ascii_hexdigit())
}

/// What runs in the terminal: the helper, for `agent` at `program`, in the
/// terminal's folder, resuming `resume` when given; as Claude Code's agent
/// `agent_name` when given (a name `valid_agent_name` takes; without one, a
/// resumed conversation runs as the agent its log says).
#[allow(clippy::too_many_arguments)] // the helper's options, one each
pub fn helper_argv(
    key: &str,
    agent: &str,
    program: &str,
    resume: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    agent_name: Option<&str>,
    name: Option<&str>,
) -> Vec<String> {
    let mut argv: Vec<String> = vec![
        "python3".into(),
        // Isolated: `-c` alone imports from the session's folder first, so a
        // `json.py` in a cloned repository would run as the helper started.
        "-I".into(),
        "-c".into(),
        BOOT.into(),
    ];
    argv.extend(source_parts(HELPER));
    argv.extend([
        format!("~/.sheepy/agents/{key}"),
        agent.into(),
        ".".into(),
        program.into(),
    ]);
    for (flag, value) in [
        ("--resume", resume),
        ("--model", model),
        ("--effort", effort),
    ] {
        if let Some(v) = value
            .map(str::trim)
            .filter(|v| !v.is_empty() && *v != "default")
        {
            argv.extend([flag.to_string(), v.to_string()]);
        }
    }
    // Any name it may have, "default" too: no agent is none given.
    if let Some(a) = agent_name.filter(|a| valid_agent_name(a)) {
        argv.extend(["--agent".to_string(), a.to_string()]);
    }
    if let Some(v) = name
        .map(str::trim)
        .filter(|v| !v.is_empty() && *v != "default")
    {
        argv.extend(["--name".to_string(), v.to_string()]);
    }
    argv
}

/// A name of Claude Code's agent that Sheepy passes on (`claude --agent`):
/// a plugin's name and its folders, then the agent's (`plugin:agent`,
/// `plugin:folder:agent`), each 1 to 64 letters, digits, ".", "_" or "-",
/// starting with a letter or a digit; nothing a program could take for an
/// option or a path. As sheepy_agent.py and agents.py take them
/// (`AGENT_NAME`).
pub fn valid_agent_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split(':').collect();
    (1..=4).contains(&parts.len())
        && parts.iter().all(|p| {
            (1..=64).contains(&p.len())
                && p.starts_with(|c: char| c.is_ascii_alphanumeric())
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        })
}

// A command into the inbox, written whole before it's named .json, so the
// helper never reads half of one; the person's alone (umask 077), as all of
// a helper's folder is.
pub(crate) const SEND: &str = r#"umask 077; d="$HOME/.sheepy/agents/$1/inbox"; mkdir -p "$d" && cat > "$d/.$2" && mv "$d/.$2" "$d/$2.json""#;

static SEQ: AtomicU64 = AtomicU64::new(0);

/// A command's file name: in the order they're sent (the helper takes them
/// in name order).
fn command_name() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!(
        "{millis:015}-{:06}",
        SEQ.fetch_add(1, Ordering::Relaxed) % 1_000_000
    )
}

/// How long a command for a machine's helper is held while herdr-core
/// can't carry it there (this computer's or the machine's core restarting
/// for an update, decision 14), and how often it's tried again meanwhile.
const SEND_HOLD: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_secs(2)
} else {
    std::time::Duration::from_secs(90)
};
const SEND_AGAIN: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_millis(100)
} else {
    std::time::Duration::from_secs(2)
};
/// How long one try at a command on a machine may take (`command`).
const SEND_SECS: u64 = 30;

/// The longest a command takes to reach a machine's helper (`command`): held
/// for `SEND_HOLD`, then one last try.
pub fn reach() -> std::time::Duration {
    SEND_HOLD + std::time::Duration::from_secs(SEND_SECS)
}

/// How long a held helper waits for begin or stop, from when it says it's
/// held, before it ends on its own: its `HOLD_SECS` (sheepy_agent.py `hold`).
pub fn hold() -> Option<std::time::Duration> {
    HELPER.lines().find_map(|l| {
        let secs = l.strip_prefix("HOLD_SECS = ")?.trim().parse().ok()?;
        Some(std::time::Duration::from_secs(secs))
    })
}

/// Whether herdr-core's error `e` for a command means it couldn't carry it
/// now, the line being down or restarting, and it may be tried again: its
/// words in remote.rs (`line`, `call`) and client.rs (`explain_closed`).
/// Not a login a person must type, nor a machine it doesn't know.
fn held(e: &str) -> bool {
    e.starts_with("still connecting to ")
        || e.contains(" is unreachable: ")
        || e.contains(" is not connected")
        || e.starts_with("lost the line to ")
        || e.contains(" didn't answer within ")
        || e.starts_with("the core restarted while this ran")
        || e.starts_with("lost the core")
        || crate::sessions::act::busy(e)
}

/// Gives the helper of `key` on `machine` a command (send, answer,
/// interrupt, model, effort, mode, stop). On a machine, one herdr-core
/// can't carry now is held and tried again for up to `SEND_HOLD`, under the same
/// name: the helper takes a name once, so it's acted on once however many
/// tries got there.
pub async fn command(machine: Option<&str>, key: &str, cmd: &Value) -> Result<(), String> {
    if !valid_key(key) {
        return Err(format!("not a session key: {key}"));
    }
    if !cmd.get("c").is_some_and(Value::is_string) {
        return Err("not a command".into());
    }
    let name = command_name();
    let input = cmd.to_string();
    let code = match machine {
        Some(m) => {
            let until = std::time::Instant::now() + SEND_HOLD;
            loop {
                match hc::exec_with_input(
                    m,
                    &["sh", "-c", SEND, "sh", key, &name],
                    input.as_bytes(),
                    SEND_SECS,
                )
                .await
                {
                    Ok(code) => break code,
                    Err(e) if held(&e) && std::time::Instant::now() + SEND_AGAIN < until => {
                        log::info!("a command for {key} on {m}, held: {e}");
                        tokio::time::sleep(SEND_AGAIN).await;
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        None => {
            use tokio::io::AsyncWriteExt;
            let mut child = hc::spawn_local(
                hc::local_command("sh")
                    .args(["-c", &hc::in_dir(SEND), "sh", key, &name])
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null()),
            )
            .map_err(|e| e.to_string())?;
            let mut stdin = child.stdin().ok_or("no stdin")?;
            stdin
                .write_all(input.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            drop(stdin);
            child
                .wait()
                .await
                .map_err(|e| e.to_string())?
                .code()
                .unwrap_or(-1)
        }
    };
    if code == 0 {
        Ok(())
    } else {
        Err("couldn't reach the session".into())
    }
}

// Every helper's state on a machine, one per line: its key, a tab, its state.
pub(crate) const STATES: &str = r#"for f in "$HOME"/.sheepy/agents/*/state; do [ -f "$f" ] || continue; k=${f%/state}; printf '%s\t' "${k##*/}"; tr -d '\n' < "$f"; echo; done"#;

/// The helpers' states on `machine`, each with its `key`.
pub async fn states(machine: Option<&str>) -> Result<Vec<Value>, String> {
    let out = hc::sh(machine, STATES, &[], 20).await?;
    Ok(parse_states(&out.stdout))
}

pub fn parse_states(text: &str) -> Vec<Value> {
    text.lines()
        .filter_map(|l| {
            let (key, json) = l.split_once('\t')?;
            if !valid_key(key) {
                return None;
            }
            let mut v: Value = serde_json::from_str(json).ok()?;
            v.as_object_mut()?
                .insert("key".into(), Value::String(key.into()));
            Some(v)
        })
        .collect()
}

// The events file, made if it isn't there yet (the helper may not have
// started): a log that isn't there can't be followed. Its path.
pub(crate) const ENSURE: &str = r#"umask 077; d="$HOME/.sheepy/agents/$1"; mkdir -p "$d" && touch "$d/events.jsonl" && printf '%s' "$d/events.jsonl""#;

/// The events file of `key` on `machine`, as a path there (followed like a log).
pub async fn events_file(machine: Option<&str>, key: &str) -> Result<String, String> {
    if !valid_key(key) {
        return Err(format!("not a session key: {key}"));
    }
    let out = hc::sh(machine, ENSURE, &[key], 20).await?;
    let path = out.stdout.trim();
    if out.code != 0 || path.is_empty() {
        return Err("couldn't reach the session's folder there".into());
    }
    Ok(path.to_string())
}

/// Stops the helper of `key` (and with it the agent), waiting up to 20 s for
/// it to say so. The conversation stays in the agent's log. Its last state
/// (the model and effort it ran with), when it still has one.
pub async fn stop(machine: Option<&str>, key: &str) -> Result<Option<Value>, String> {
    command(machine, key, &serde_json::json!({ "c": "stop" })).await?;
    let until = std::time::Instant::now() + hc::patience(std::time::Duration::from_secs(20));
    while std::time::Instant::now() < until {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let all = states(machine).await.unwrap_or_default();
        let last = all
            .into_iter()
            .find(|s| s.get("key").and_then(Value::as_str) == Some(key));
        if last
            .as_ref()
            .is_none_or(|s| s.get("state").and_then(Value::as_str) == Some("exited"))
        {
            return Ok(last);
        }
    }
    Err("the session didn't stop in 20 s".into())
}

// `helper_runs PID KEY BOOT`: whether process PID is still helper KEY's,
// started in boot BOOT of its machine (its state's `boot`; none from a
// helper older than that). A helper's state names its pid, and a pid is
// used again once its process is gone (after a restart of the machine, by
// any program, even a thread of one, which `kill -0` finds too). So:
// - a helper of another boot than this one is gone, whatever has its pid
//   now (Linux's boot id, a Mac's boot session from /usr/sbin/sysctl, where
//   it always is; where neither can be read, this says nothing);
// - the process must be the helper: its command line names its folder
//   (`helper_argv`: `~/.sheepy/agents/<key>`, or the whole path, as older
//   helpers were started). The folder comes after the helper's whole
//   source (over 100 KB), and Linux's ps stops at 131071 bytes
//   (procps-ng), so where there's a /proc its whole command line is read
//   there; elsewhere (macOS) ps gives all of it.
// When neither can be asked, it's taken to run, and `unsure` says so (1;
// else empty): a helper wrongly taken as gone loses its folder (CLEAN) or
// gets a second copy of its conversation (RUNNING_WITH), both worse than
// a wait.
macro_rules! helper_runs {
    () => {
        r#"boot_now() { [ -n "${booted+x}" ] || booted=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || /usr/sbin/sysctl -n kern.bootsessionuuid 2>/dev/null); }
boot_of() { printf '%s' "$1" | sed -n 's/.*"boot": *"\([^"]*\)".*/\1/p'; }
helper_runs() {
  unsure=
  if [ -n "$3" ]; then boot_now; [ -n "$booted" ] && [ "$booted" != "$3" ] && return 1; fi
  kill -0 "$1" 2>/dev/null || return 1
  if [ -r "/proc/$1/cmdline" ]; then
    grep -aqF "/.sheepy/agents/$2" "/proc/$1/cmdline"
    case $? in 0) return 0 ;; 1) return 1 ;; esac
  fi
  a=$(ps -ww -o args= -p "$1" 2>/dev/null)
  case $a in *"/.sheepy/agents/$2"*) return 0 ;; esac
  [ -n "$a" ] && return 1
  ps -o pid= -p $$ >/dev/null 2>&1 && return 1
  unsure=1
  return 0
}
"#
    };
}

// Removes the folders of helpers that ended: not among the keys still
// running ($@), and either stopped (their state says "exited"), or with
// their process gone and not heard from in 25 hours (herdr-core keeps a
// finished terminal 24 hours, and may start a kept helper again from its
// folder until then: an idle helper never writes its state, so its age
// alone says nothing), or never started (no state) an hour on.
pub(crate) const CLEAN: &str = concat!(
    helper_runs!(),
    r#"now=$(date +%s)
age() { echo $(( now - $(date -r "$1" +%s 2>/dev/null || stat -c %Y "$1" 2>/dev/null || echo $now) )); }
for d in "$HOME"/.sheepy/agents/*/; do
  [ -d "$d" ] || continue; k=${d%/}; k=${k##*/}
  keep=0; for a in "$@"; do [ "$a" = "$k" ] && keep=1; done; [ $keep = 1 ] && continue
  s="$d/state"
  if [ -f "$s" ]; then
    if ! grep -q '"state": "exited"' "$s"; then
      pid=$(sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' "$s")
      [ -n "$pid" ] && helper_runs "$pid" "$k" "$(boot_of "$(cat "$s")")" && continue
      [ "$(age "$s")" -gt 90000 ] || continue
    fi
  else
    [ "$(age "${d%/}")" -gt 3600 ] || continue
  fi
  rm -rf -- "$d" && echo "$k"
done"#
);

/// Clears the folders of helpers that ended on `machine`, keeping those of
/// `running` (the live terminals' keys). The keys cleared.
pub async fn clean(machine: Option<&str>, running: &[String]) -> Result<Vec<String>, String> {
    let keys: Vec<&str> = running
        .iter()
        .map(String::as_str)
        .filter(|k| valid_key(k))
        .collect();
    let out = hc::sh(machine, CLEAN, &keys, 30).await?;
    Ok(out
        .stdout
        .lines()
        .map(String::from)
        .filter(|k| valid_key(k))
        .collect())
}

// What helper $1 said the last time it became ready (its last `ready`
// event, as sheepy_agent.py writes it), or nothing.
pub(crate) const READY_SAID: &str = r#"f="$HOME/.sheepy/agents/$1/events.jsonl"; [ -f "$f" ] || exit 0; grep '"t": "ready"' "$f" | tail -n 1; exit 0"#;

/// What helper `key` on `machine` said the last time it became ready (its
/// `ready` event: the model and effort Codex answered with), if it did and
/// that can be read.
pub async fn ready_said(machine: Option<&str>, key: &str) -> Option<Value> {
    if !valid_key(key) {
        return None;
    }
    let out = hc::sh(machine, READY_SAID, &[key], 20).await.ok()?;
    serde_json::from_str(out.stdout.trim()).ok()
}

// One helper's state ($1, a key), or nothing yet.
/// A helper's state, and "gone" on the next line when its process isn't
/// running any more (it crashed, or was killed, before saying so).
pub(crate) const STATE_OF: &str = concat!(
    helper_runs!(),
    r#"s=$(cat "$HOME/.sheepy/agents/$1/state" 2>/dev/null) || exit 0
printf '%s\n' "$s"
pid=$(printf '%s' "$s" | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p')
[ -n "$pid" ] && ! helper_runs "$pid" "$1" "$(boot_of "$s")" && echo gone
exit 0"#
);

/// Waits up to `secs` for the helper of `key`, running in `terminal`, to
/// take messages: its state, read often (a session starts as soon as it
/// can). How long its agent took to get going, as the helper saw it, when
/// it says. An error as soon as it's known it won't: the helper said it
/// stopped (no agent there, say), its process is gone, or its terminal
/// ended or went before it wrote a word (a python3 that can't run). A read
/// that fails (the machine not answering for a moment) says nothing of the
/// helper, so the wait goes on; the last such error is told at its end.
pub async fn wait_ready(
    machine: Option<&str>,
    key: &str,
    terminal: &str,
    secs: u64,
) -> Result<Option<u64>, String> {
    wait_for(machine, key, terminal, secs, ready_of, "start").await
}

/// The words a helper's command line ends with to start held: it readies
/// all its chat needs (its agent's program, the agent signed in), says so
/// (its state `held`), and resumes the conversation only once it's told to
/// (`begin`); else it ends, nothing of the conversation started
/// (sheepy_agent.py `hold`).
pub const HOLD: [&str; 2] = ["--hold", "1"];

/// Waits, as `wait_ready` does, for the helper of `key`, started held
/// (`HOLD`), to be ready to begin; an error as soon as it's known it won't
/// (its agent's program doesn't run there, the agent isn't signed in).
pub async fn wait_held(
    machine: Option<&str>,
    key: &str,
    terminal: &str,
    secs: u64,
) -> Result<(), String> {
    wait_for(machine, key, terminal, secs, held_of, "get ready")
        .await
        .map(|_| ())
}

/// Tells the held helper of `key` (`HOLD`) to resume its conversation.
pub async fn begin(machine: Option<&str>, key: &str) -> Result<(), String> {
    command(machine, key, &serde_json::json!({ "c": "begin" })).await
}

/// What a helper's state says of its start, as `ready_of` or `held_of`
/// reads it: as wanted (with how long its agent took, when it says), why
/// it won't be, or not yet (None).
pub type Said = Option<Result<Option<u64>, String>>;

/// How a wait reads a helper's state (`ready_of`, `held_of`).
type ReadsState = fn(&str) -> Said;

/// What `wait_ready` and `wait_held` share: the helper's state read until
/// `of` says it's as wanted, or why it won't be; `doing`, what it waits
/// for, as its error says ("the chat didn't {doing} in 9 s").
async fn wait_for(
    machine: Option<&str>,
    key: &str,
    terminal: &str,
    secs: u64,
    of: ReadsState,
    doing: &str,
) -> Result<Option<u64>, String> {
    if !valid_key(key) {
        return Err("not a helper's key".into());
    }
    let until = std::time::Instant::now() + hc::patience(std::time::Duration::from_secs(secs));
    let mut failed = None;
    while std::time::Instant::now() < until {
        // Its state read again after a pause: what's waited for is the
        // state, and on a machine each read is itself a round trip; the
        // pause only keeps reads from following each other at once.
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let out = match hc::sh(machine, STATE_OF, &[key], 10).await {
            Ok(o) => o,
            Err(e) => {
                failed = Some(e);
                continue;
            }
        };
        failed = None;
        let state = out.stdout.lines().next().unwrap_or("");
        match said_of(&out.stdout, of) {
            Some(Ok(ms)) => return Ok(ms),
            // Its state's own reason.
            Some(Err(e)) if of(state).is_some() => return Err(e),
            // Its process is gone: its state is final now.
            Some(Err(e)) => return Err(last_word(machine, key, e).await),
            None => {}
        }
        // No state yet: only its terminal can say the helper is gone.
        if out.stdout.trim().is_empty()
            && let Some(e) = ended(terminal).await
        {
            return Err(last_word(machine, key, e).await);
        }
    }
    Err(match failed {
        Some(e) => format!("the chat didn't {doing} in {secs} s: {e}"),
        None => format!("the chat didn't {doing} in {secs} s"),
    })
}

/// Why the helper of `key` stopped as it started, once its process has
/// ended (`seen`: how that was seen): the reason its state gives, which is
/// final now, else `seen`. The helper writes its reason just before it
/// exits (sheepy_agent.py), so a read before its end may miss it.
async fn last_word(machine: Option<&str>, key: &str, seen: String) -> String {
    match hc::sh(machine, STATE_OF, &[key], 10).await {
        Ok(out) => match ready_of(out.stdout.lines().next().unwrap_or("")) {
            Some(Err(why)) => why,
            _ => seen,
        },
        Err(_) => seen,
    }
}

/// How terminal `address` ended, when it has (herdr-core's `get`): its
/// program's exit code or signal, or the terminal is gone (removed). None
/// while it runs, or when that can't be read.
async fn ended(address: &str) -> Option<String> {
    let got = hc::run(&["get", address, "--json"]).await.ok()?;
    if hc::CoreError::parse(&got.stderr).is_some_and(|e| e.kind == "not_found") {
        return Some("the chat's helper's terminal is gone".into());
    }
    let t: Value = serde_json::from_str(got.stdout.trim()).ok()?;
    if t.get("state").and_then(Value::as_str) != Some("finished") {
        return None;
    }
    let how = match (
        t.get("exit_code").and_then(Value::as_i64),
        t.get("signal").and_then(Value::as_i64),
    ) {
        (Some(code), _) => format!(" (exit code {code})"),
        (None, Some(signal)) => format!(" (signal {signal})"),
        _ => String::new(),
    };
    Some(format!("the chat's helper ended before it started{how}"))
}

// The helpers still running conversation $1, one a line: their key, pid,
// whether that's unsure (1: ps can't be asked there, `helper_runs`; else
// 0), and since when they run (their state's `started`, else its last
// change, `updated`; ms, 0 when it says neither). Their state says so (not
// exited), and their process is there, and is still theirs (`helper_runs`).
pub(crate) const RUNNING_WITH: &str = concat!(
    helper_runs!(),
    r#"for f in "$HOME"/.sheepy/agents/*/state; do
  [ -f "$f" ] || continue; s=$(tr -d '\n' < "$f")
  case "$s" in *"\"session\": \"$1\""*) ;; *) continue ;; esac
  case "$s" in *'"state": "exited"'*) continue ;; esac
  pid=$(printf '%s' "$s" | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p'); k=${f%/state}; k=${k##*/}
  [ -n "$pid" ] && helper_runs "$pid" "$k" "$(boot_of "$s")" || continue
  since=$(printf '%s' "$s" | sed -n 's/.*"started": *\([0-9][0-9]*\).*/\1/p') from=s
  [ -n "$since" ] || { since=$(printf '%s' "$s" | sed -n 's/.*"updated": *\([0-9][0-9]*\).*/\1/p'); from=u; }
  st=$(printf '%s' "$s" | sed -n 's/.*"state": *"\([a-z]*\)".*/\1/p')
  echo "$k $pid ${unsure:-0} ${since:-0} $from ${st:-unknown}"
done"#
);

/// A helper whose state says it runs a conversation, its process there and
/// its own (`RUNNING_WITH`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claim {
    /// Its key, which names its folder.
    pub key: String,
    pub pid: u64,
    /// Whether its process could be told to be the helper's (false where ps
    /// can't be asked: then it's only taken to be).
    pub sure: bool,
    /// Since when (ms), when its state says: its start (`started`), else,
    /// from a helper older than that, when its state last changed.
    pub since: Option<i64>,
    /// Whether `since` is its start (else its state's last change).
    pub started: bool,
    /// What it's doing, when it's more than waiting for a message:
    /// "working" (on a turn) or "waiting" (on a question to the person).
    pub busy: Option<String>,
}

/// What RUNNING_WITH says: the helpers running the conversation.
pub fn claims_in(out: &str) -> Vec<Claim> {
    out.lines()
        .filter_map(|l| {
            let mut w = l.split_whitespace();
            let key = w.next().filter(|k| valid_key(k))?.to_string();
            let pid = w.next()?.parse().ok()?;
            let sure = w.next() != Some("1");
            let since = w.next().and_then(|s| s.parse().ok()).filter(|&s| s > 0);
            let started = w.next() != Some("u");
            let busy = w
                .next()
                .filter(|s| *s == "working" || *s == "waiting")
                .map(String::from);
            Some(Claim {
                key,
                pid,
                sure,
                since,
                started,
                busy,
            })
        })
        .collect()
}

/// The helpers on `machine` still running conversation `session`
/// (`RUNNING_WITH`), if any: the first is the one taken to run it.
pub async fn running_with(machine: Option<&str>, session: &str) -> Result<Vec<Claim>, String> {
    if !crate::valid_session_id(session) {
        return Err("not a session id".into());
    }
    let out = hc::sh(machine, RUNNING_WITH, &[session], 20).await?;
    Ok(claims_in(&out.stdout))
}

// Ends helper $1 (pid $2), which holds a conversation though no terminal
// shows it, once it didn't stop when asked (`retire`), with all it
// started, and only then marks its state exited. Says:
// - `cleared`: nothing of it runs (its state is gone, or names that pid
//   and the helper is known gone, or it was ended with every process
//   under it); its state says exited.
// - `moved`: its state names another pid now (it started again): nothing
//   was signalled or marked.
// - `unsure`: that pid runs but whether it's the helper can't be told
//   (neither /proc nor ps answers, `helper_runs`): nothing signalled or
//   marked.
// - `unlisted`: it's the helper, but the processes under it can't be
//   listed: nothing signalled or marked.
// - `runs <pid>…`: these outlived KILL; its state isn't marked.
// The helper starts its agent with a plain Popen (no group of its own),
// and the agent starts commands, so the processes under it are found by
// their parents: frozen (STOP) from the helper down, again until a look
// finds none new (a process can't start another while frozen), for at most
// RETIRE_WAIT; then each gets TERM and CONT; those left after RETIRE_WAIT
// get KILL. A process whose parent ended is reaped by init, and one its
// parent hasn't reaped yet (a zombie: `kill -0` still finds it, ps says Z)
// has ended.
pub(crate) const RETIRE: &str = concat!(
    helper_runs!(),
    r#"s="$HOME/.sheepy/agents/$1/state"
[ -f "$s" ] || { echo cleared; exit 0; }
st=$(tr -d '\n' < "$s")
pid=$(printf '%s' "$st" | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p')
exited() { case "$st" in *'"state": "exited"'*) return 0 ;; esac; return 1; }
[ "$pid" = "$2" ] || { if exited; then echo cleared; else echo moved; fi; exit 0; }
# Each process's pid and its parent's: ps's, else /proc's.
pairs() {
  ps -A -o pid= -o ppid= 2>/dev/null && return 0
  [ -r /proc/self/stat ] || return 1
  for f in /proc/[0-9]*/stat; do
    z=$(cat "$f" 2>/dev/null) || continue
    p=${f#/proc/}; set -- ${z##*) }; printf '%s %s\n' "${p%/stat}" "$2"
  done
}
# $1 and every process under it.
tree_of() {
  pairs | awk -v r="$1" '{ up[$1] = $2; p[NR] = $1 }
    END { keep[r] = 1; more = 1
      while (more) { more = 0; for (i = 1; i <= NR; i++) { q = p[i]; if (!(q in keep) && (up[q] in keep)) { keep[q] = 1; more = 1 } } }
      for (k in keep) print k }'
}
if helper_runs "$pid" "$1" "$(boot_of "$st")"; then
  [ -z "$unsure" ] || { echo unsure; exit 0; }
  [ -n "$(pairs | head -n 1)" ] || { echo unlisted; exit 0; }
  all=" " end=$(( $(date +%s) + $3 / 10 ))
  while :; do
    new=
    for p in $(tree_of "$pid"); do
      case $all in *" $p "*) ;; *) kill -STOP "$p" 2>/dev/null; all="$all$p "; new=1 ;; esac
    done
    [ -n "$new" ] && [ "$(date +%s)" -le "$end" ] || break
  done
  for p in $all; do kill -TERM "$p" 2>/dev/null; kill -CONT "$p" 2>/dev/null; done
  # Those of them still running, in one look: /proc's where there is one,
  # else ps's list (a zombie has ended).
  left() {
    if [ -r /proc/self/stat ]; then
      l=; for p in $all; do z=$(cat "/proc/$p/stat" 2>/dev/null) && case "${z##*) }" in Z*) ;; *) l="$l $p" ;; esac; done
    else
      l=$(ps -A -o pid= -o stat= 2>/dev/null | awk -v all="$all" 'index(all, " " $1 " ") && $2 !~ /^Z/ { printf " %s", $1 }')
    fi
  }
  # Until they're gone or $3 tenths of a second (by the clock) have passed.
  wait_for() { end=$(( $(date +%s) + ($3 + 9) / 10 )); left; while [ -n "$l" ] && [ "$(date +%s)" -lt "$end" ]; do sleep 0.1; left; done; }
  wait_for "$@"
  for p in $l; do kill -KILL "$p" 2>/dev/null; done
  wait_for "$@"
  [ -z "$l" ] || { echo "runs$l"; exit 0; }
fi
exited && { echo cleared; exit 0; }
printf '%s\n' "$st" | sed 's/"state": "[a-z]*"/"state": "exited", "cleared": true/' > "$s.cleared.$$" && mv -f "$s.cleared.$$" "$s" && echo cleared"#
);

/// How long a helper asked to stop (`retire`) has to say it has: a running
/// helper takes its commands every POLL (0.15 s, sheepy_agent.py) and
/// stops within the 20 s `stop` gives it; one that hasn't by then isn't
/// taking any.
const RETIRE_ASK: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 2 } else { 20 });

/// How long the processes of a helper given TERM have to end before KILL,
/// and those given KILL to be gone, in tenths of a second (RETIRE's $3),
/// and the longest the freeze of the processes under it goes on: the
/// helper has no TERM handler, so it ends as soon as the signal comes, and
/// an agent asked to stop ends within a second or two; 5 s leaves room for
/// a loaded machine.
const RETIRE_WAIT: &str = "50";

/// Ends helper claim `c` on `machine`, which holds a conversation though
/// no terminal there carries its key (lib.rs `Holder::Unseen`), at the
/// person's word. Asked to stop first, as the chat's own stop does (it
/// stops its agent, and says "exited"); one that doesn't answer in
/// RETIRE_ASK is ended (RETIRE) when its process is known to be the
/// helper, and its state marked exited either way: a process that may not
/// be the helper (ps can't be asked) is never signalled.
pub async fn retire(machine: Option<&str>, c: &Claim) -> Result<(), String> {
    if !valid_key(&c.key) {
        return Err("not a helper's key".into());
    }
    let place = machine.unwrap_or("this computer");
    if command(machine, &c.key, &serde_json::json!({ "c": "stop" }))
        .await
        .is_ok()
    {
        let until = std::time::Instant::now() + RETIRE_ASK;
        while std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            let Ok(out) = hc::sh(machine, STATE_OF, &[&c.key], 10).await else {
                continue;
            };
            let mut lines = out.stdout.lines();
            let state = lines.next().unwrap_or("");
            if state.trim().is_empty()
                || state.contains("\"state\": \"exited\"")
                || lines.any(|l| l.trim() == "gone")
            {
                break;
            }
        }
    }
    let pid = c.pid.to_string();
    let out = hc::sh(machine, RETIRE, &[&c.key, &pid, RETIRE_WAIT], 30).await?;
    let said = out.stdout.trim();
    match said {
        "cleared" => Ok(()),
        "moved" => Err(format!(
            "Chat helper {} on {place} started again as Sheepy went to end it: nothing was \
             ended or started. Resume it again to see what has it now.",
            c.key
        )),
        "unsure" => Err(format!(
            "Sheepy can't tell whether process {} on {place} is chat helper {} (neither ps \
             nor /proc answers there): nothing was ended or started.",
            c.pid, c.key
        )),
        "unlisted" => Err(format!(
            "Sheepy can't list the processes on {place}, so it can't end all that chat helper \
             {} started: nothing was ended or started.",
            c.key
        )),
        _ if said.starts_with("runs") => Err(format!(
            "Chat helper {} on {place}, or a process it started ({}), still runs after Sheepy \
             ended it: nothing was started.",
            c.key,
            said["runs".len()..].trim()
        )),
        _ => Err(format!(
            "Sheepy couldn't end chat helper {} on {place} ({}): nothing was started.",
            c.key,
            out.stderr.trim()
        )),
    }
}

/// What a helper's state says of its start: taking messages (with how long
/// its agent took, when it says), stopped, or not yet (None). Stopped
/// because Claude Code has no agent of the name it was to run as
/// (`agent_missing`): `missing_agent` reads that error.
pub fn ready_of(state: &str) -> Said {
    let v: Value = serde_json::from_str(state.trim()).ok()?;
    match v.get("state").and_then(Value::as_str)? {
        "idle" | "working" | "waiting" => Some(Ok(v.get("ready_ms").and_then(Value::as_u64))),
        "exited" if v.get("agent_missing").and_then(Value::as_str).is_some() => {
            let name: String = v["agent_missing"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .filter(|c| !c.is_control())
                .take(80)
                .collect();
            Some(Err(format!("{AGENT_MISSING}{name}")))
        }
        "exited" => Some(Err(
            match v.get("error").and_then(Value::as_str).map(str::trim) {
                Some(why) if !why.is_empty() => format!("the chat stopped as it started: {why}"),
                _ => "the chat stopped as it started".into(),
            },
        )),
        _ => None,
    }
}

/// How `ready_of` says a helper stopped as it started because Claude Code
/// has no agent of the name it was to run as: the name follows.
const AGENT_MISSING: &str = "no such agent: ";

/// The agent a start's error (`ready_of`'s) says Claude Code doesn't have.
pub fn missing_agent(e: &str) -> Option<&str> {
    e.strip_prefix(AGENT_MISSING)
}

/// What a held helper's state says (`HOLD`): ready to begin, stopped, or
/// not yet (None). One that went on with its conversation unasked isn't
/// held: it's as good as stopped for a move, which can't begin it.
pub fn held_of(state: &str) -> Said {
    let v: Value = serde_json::from_str(state.trim()).ok()?;
    match v.get("state").and_then(Value::as_str)? {
        "held" => Some(Ok(None)),
        "idle" | "working" | "waiting" => {
            Some(Err("the chat went on with it before it was told to".into()))
        }
        _ => ready_of(state).filter(|r| r.is_err()),
    }
}

/// What STATE_OF says, its state read by `of` (`ready_of`, `held_of`);
/// else, when the helper's process is gone without saying, that it stopped.
fn said_of(out: &str, of: ReadsState) -> Said {
    let mut lines = out.lines();
    let state = lines.next().unwrap_or("");
    let gone = lines.any(|l| l.trim() == "gone");
    match of(state) {
        Some(r) => Some(r),
        None if gone => Some(Err("the chat's helper stopped as it started".into())),
        None => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a move reads of the helper it starts held: its own wait for
    /// begin, so how long ending the old copy may take is the helper's to say.
    #[test]
    fn the_hold_is_the_helpers_own() {
        assert_eq!(hold(), Some(std::time::Duration::from_secs(300)));
        assert_eq!(
            reach(),
            std::time::Duration::from_secs(32),
            "2 s held in tests, then 30 s"
        );
    }
    use hc::fake::command as local;
    use serde_json::json;
    use std::io::Write;
    use std::process::Stdio;

    /// Ended helpers' folders go (stopped, or silent an hour); a running
    /// one's stays, whatever its state says.
    #[test]
    fn a_helpers_start_read_from_its_state() {
        assert_eq!(ready_of(""), None, "no state yet");
        assert_eq!(ready_of("{\"state\": \"start"), None, "half written");
        assert_eq!(ready_of(r#"{"state": "starting"}"#), None);
        assert_eq!(
            ready_of(r#"{"state": "idle", "ready_ms": 2140}"#),
            Some(Ok(Some(2140)))
        );
        assert_eq!(
            ready_of(r#"{"state": "working"}"#),
            Some(Ok(None)),
            "an older helper doesn't say"
        );
        assert_eq!(
            ready_of(r#"{"state": "waiting", "ready_ms": -3}"#),
            Some(Ok(None))
        );
        assert!(matches!(ready_of(r#"{"state": "exited"}"#), Some(Err(_))));
        let gone = ready_of(
            r#"{"state": "exited", "error": "Claude Code has no agent", "agent_missing": "shop:on\u0007call"}"#,
        );
        assert_eq!(
            gone.clone()
                .and_then(Result::err)
                .as_deref()
                .and_then(missing_agent),
            Some("shop:oncall"),
            "its agent missing, by name, without control characters"
        );
        assert_eq!(
            missing_agent("the chat stopped as it started: codex: no such thread"),
            None
        );
        assert_eq!(ready_of(r#"{"ready_ms": 5}"#), None, "no state: not yet");
        assert_eq!(
            ready_of(r#"{"state": "exited", "error": "codex: no such thread"}"#),
            Some(Err(
                "the chat stopped as it started: codex: no such thread".into()
            ))
        );
        assert_eq!(
            ready_of(r#"{"state": "exited", "error": "  "}"#),
            Some(Err("the chat stopped as it started".into()))
        );
    }

    #[test]
    fn a_helper_gone_without_a_word_stops_the_wait() {
        assert_eq!(said_of("", ready_of), None, "no state yet");
        assert_eq!(
            said_of("{\"state\": \"starting\", \"pid\": 7}\n", ready_of),
            None,
            "still going"
        );
        assert_eq!(
            said_of("{\"state\": \"starting\", \"pid\": 7}\ngone\n", ready_of),
            Some(Err("the chat's helper stopped as it started".into()))
        );
        assert_eq!(
            said_of(
                "{\"state\": \"idle\", \"ready_ms\": 900, \"pid\": 7}\ngone\n",
                ready_of
            ),
            Some(Ok(Some(900))),
            "it was ready: that's what counts"
        );
        assert!(
            matches!(said_of("{\"state\": \"exited\"}\ngone\n", ready_of), Some(Err(e)) if !e.contains("helper"))
        );
        assert_eq!(
            said_of("{\"state\": \"start\ngone", ready_of),
            Some(Err("the chat's helper stopped as it started".into())),
            "half written, and gone"
        );
    }

    /// A held helper (`HOLD`) can begin once it says `held`; one that
    /// stopped, or went on with its conversation unasked, won't; the rest
    /// is not yet. A held one isn't ready: it takes no messages till then.
    #[test]
    fn a_held_helpers_word_read_from_its_state() {
        assert_eq!(held_of(""), None, "no state yet");
        assert_eq!(held_of(r#"{"state": "starting", "held": true}"#), None);
        assert_eq!(
            held_of(r#"{"state": "held", "held": true, "pid": 7}"#),
            Some(Ok(None))
        );
        let signed_out = "Claude Code isn't signed in there: run `claude auth login` there";
        assert_eq!(
            held_of(&format!(
                r#"{{"state": "exited", "held": true, "error": "{signed_out}"}}"#
            )),
            Some(Err(format!("the chat stopped as it started: {signed_out}")))
        );
        assert!(
            matches!(held_of(r#"{"state": "idle"}"#), Some(Err(e)) if e.contains("before it was told"))
        );
        assert_eq!(ready_of(r#"{"state": "held", "held": true}"#), None);
        assert_eq!(
            said_of("{\"state\": \"held\", \"pid\": 7}\ngone\n", held_of),
            Some(Ok(None)),
            "it was held: that's what counts"
        );
        assert_eq!(
            said_of("{\"state\": \"starting\", \"pid\": 7}\ngone\n", held_of),
            Some(Err("the chat's helper stopped as it started".into()))
        );
    }

    /// A process standing in for a helper (its command line names its
    /// folder, as `helper_argv`'s does), or for another program.
    struct StandIn(std::process::Child);

    impl StandIn {
        /// Helper `key` of `home`, named by its whole path.
        fn helper(home: &hc::fake::Home, key: &str) -> Self {
            Self::helper_as(
                &home
                    .join(format!(".sheepy/agents/{key}"))
                    .display()
                    .to_string(),
            )
        }

        /// A helper whose command line names its folder as `folder`. The
        /// `; :` keeps sh from running sleep in its place. It sleeps 300 s,
        /// longer than a test that uses it takes on a loaded computer (one
        /// took over 30 s); each test ends it.
        fn helper_as(folder: &str) -> Self {
            Self(
                local("sh")
                    .args(["-c", "sleep 300; :", "sh", folder])
                    .spawn()
                    .unwrap(),
            )
            .started()
        }

        /// Helper `key` of `home` laid out as `helper_argv` lays it out: its
        /// source first, in parts (no one argument may pass 128 KB on
        /// Linux), `bytes` of it, then its folder.
        fn helper_after_source(home: &hc::fake::Home, key: &str, bytes: usize) -> Self {
            let folder = home
                .join(format!(".sheepy/agents/{key}"))
                .display()
                .to_string();
            let source = "#".repeat(bytes);
            let mut argv: Vec<String> = vec!["-c".into(), "sleep 300; :".into(), "sh".into()];
            argv.extend(source_parts(&source));
            argv.push(folder);
            Self(local("sh").args(&argv).spawn().unwrap()).started()
        }

        /// Another program, that names no helper.
        fn other() -> Self {
            Self(local("sh").args(["-c", "sleep 300; :"]).spawn().unwrap()).started()
        }

        /// Started: once its command line is its own. Until the new
        /// process runs sh, it shows the test's command line, which names
        /// no helper. Waited for by the clock, at most 10 s: under heavy
        /// load a start has been seen to take seconds.
        fn started(self) -> Self {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let pid = self.0.id().to_string();
            while std::time::Instant::now() < until {
                let args = local("ps")
                    .args(["-ww", "-o", "args=", "-p", &pid])
                    .output()
                    .unwrap();
                if String::from_utf8_lossy(&args.stdout).contains("sleep 300; :") {
                    return self;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            panic!("stand-in {pid} didn't start in 10 s");
        }

        fn pid(&self) -> u32 {
            self.0.id()
        }

        fn end(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// The keys of `claims`.
    fn keys_of(claims: Vec<Claim>) -> Vec<String> {
        claims.into_iter().map(|c| c.key).collect()
    }

    /// This machine's boot, as `helper_runs` reads it (and the helper
    /// writes it: sheepy_agent.py `boot_id`).
    fn this_boot() -> String {
        let out = local("sh")
            .args([
                "-c",
                "cat /proc/sys/kernel/random/boot_id 2>/dev/null || /usr/sbin/sysctl -n kern.bootsessionuuid",
            ])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// `file` last changed `hours` ago.
    fn aged(file: &std::path::Path, hours: u64) {
        let then = std::time::SystemTime::now() - std::time::Duration::from_secs(hours * 3600);
        std::fs::File::options()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(then)
            .unwrap();
    }

    /// STATE_OF itself: the state, then "gone" only when its pid isn't running.
    #[tokio::test]
    async fn the_state_script_says_when_a_helper_is_gone() {
        let home = hc::fake::Home::new();
        let state = home.join(".sheepy/agents/aaaa1111bbbb/state");
        let run = |text: String| {
            home.write(".sheepy/agents/aaaa1111bbbb/state", &text);
            async {
                hc::sh(None, STATE_OF, &["aaaa1111bbbb"], 5)
                    .await
                    .unwrap()
                    .stdout
            }
        };
        let mut helper = StandIn::helper(&home, "aaaa1111bbbb");
        let live = run(format!(
            "{{\"state\": \"starting\", \"pid\": {}}}",
            helper.pid()
        ))
        .await;
        helper.end();
        assert_eq!(said_of(&live, ready_of), None, "{live}");
        let mut child = local("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        let gone = run(format!("{{\"state\": \"starting\", \"pid\": {dead}}}")).await;
        assert!(gone.trim_end().ends_with("gone"), "{gone}");
        assert!(matches!(said_of(&gone, ready_of), Some(Err(_))));
        let none = run("{\"state\": \"starting\"}".into()).await;
        assert_eq!(said_of(&none, ready_of), None, "no pid: wait as before");
        std::fs::remove_file(state).unwrap();
        let nothing = hc::sh(None, STATE_OF, &["aaaa1111bbbb"], 5).await.unwrap();
        assert_eq!(
            (nothing.code, nothing.stdout.as_str()),
            (0, ""),
            "no state yet"
        );
    }

    /// A helper whose terminal is gone (removed as it started) has nothing
    /// to wait for: that's known at once, by its own reason, not after the
    /// whole wait (long enough here that its end would fail the test).
    #[tokio::test]
    async fn a_helper_whose_terminal_is_gone_is_given_up_on_at_once() {
        let _home = hc::fake::Home::new();
        let _herdr = hc::fake::Herdr::with_terminals("");
        let r = wait_ready(None, &new_key(), "t9", 600).await;
        assert_eq!(r, Err("the chat's helper's terminal is gone".into()));
    }

    /// A helper that writes why it stopped and exits just as Sheepy looks:
    /// the first read finds no state, then its terminal has ended. Its state
    /// is final once its process has ended, so its own reason is read then,
    /// not "ended before it started".
    #[tokio::test]
    async fn a_helpers_reason_is_read_once_it_has_ended() {
        use hc::fake::answer::Answer;
        let home = hc::fake::Home::new();
        let key = new_key();
        let folder = home.join(format!(".sheepy/agents/{key}"));
        let exited = r#"{"state": "exited", "error": "Invalid API key"}"#;
        let finished = Answer::ok(&serde_json::json!({
            "address": "t1", "state": "finished", "exit_code": 0, "reason": "exited"
        }));
        // herdr-core's `get` of the helper's terminal: by then the helper
        // has written its state and exited.
        let _herdr = hc::fake::Herdr::new(&format!(
            "mkdir -p '{}' && printf '%s' '{exited}' > '{}/state'\n{}",
            folder.display(),
            folder.display(),
            finished.script()
        ));
        let r = wait_ready(None, &key, "t1", 600).await;
        assert_eq!(
            r,
            Err("the chat stopped as it started: Invalid API key".into())
        );
    }

    /// A conversation is open in a helper only while that helper runs: a
    /// state left by one that was killed (herdr-core restarted) or that
    /// stopped doesn't count.
    #[tokio::test]
    async fn a_conversation_is_open_only_in_a_helper_still_running() {
        let home = hc::fake::Home::new();
        let mut child = local("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        let mut helpers: Vec<_> = ["aaaa0002", "aaaa0003", "aaaa0004"]
            .iter()
            .map(|k| StandIn::helper(&home, k))
            .collect();
        let live = |i: usize| helpers[i].pid();
        for (key, session, state, pid) in [
            ("aaaa0001", "s-1", "idle", dead),
            ("aaaa0002", "s-1", "exited", live(0)),
            ("aaaa0003", "s-2", "working", live(1)),
            ("aaaa0004", "s-1x", "idle", live(2)),
        ] {
            home.write(
                &format!(".sheepy/agents/{key}/state"),
                &format!("{{\"state\": \"{state}\", \"session\": \"{session}\", \"pid\": {pid}}}"),
            );
        }
        assert_eq!(running_with(None, "s-1").await.unwrap(), []);
        assert_eq!(
            keys_of(running_with(None, "s-2").await.unwrap()),
            ["aaaa0003"]
        );
        assert!(running_with(None, "s-1\"*").await.is_err(), "not an id");
        helpers.iter_mut().for_each(StandIn::end);
    }

    /// A helper's pid used again by another program (after the machine
    /// restarted, the helper gone without saying so) isn't that helper: its
    /// conversation isn't open there, its state says it's gone, and its
    /// folder goes once it's past the day herdr-core may start it again.
    /// The helper itself is known by its folder in its command line, as
    /// `~/.sheepy/agents/<key>` or the whole path (older helpers).
    #[tokio::test]
    async fn a_helpers_pid_used_again_by_another_program_isnt_the_helper() {
        let home = hc::fake::Home::new();
        let mut other = StandIn::other();
        let mut tilde = StandIn::helper_as(&format!("~/.sheepy/agents/{}", "cccc0002"));
        let mut whole = StandIn::helper(&home, "cccc0003");
        for (key, pid) in [
            ("cccc0001", other.pid()),
            ("cccc0002", tilde.pid()),
            ("cccc0003", whole.pid()),
        ] {
            home.write(
                &format!(".sheepy/agents/{key}/state"),
                &format!("{{\"state\": \"idle\", \"session\": \"s-{key}\", \"pid\": {pid}}}"),
            );
            aged(&home.join(format!(".sheepy/agents/{key}/state")), 26);
        }
        assert_eq!(
            running_with(None, "s-cccc0001").await.unwrap(),
            [],
            "another program's"
        );
        assert_eq!(
            keys_of(running_with(None, "s-cccc0002").await.unwrap()),
            ["cccc0002"]
        );
        assert_eq!(
            keys_of(running_with(None, "s-cccc0003").await.unwrap()),
            ["cccc0003"]
        );
        let state_of =
            |k: &'static str| async move { hc::sh(None, STATE_OF, &[k], 5).await.unwrap().stdout };
        assert!(state_of("cccc0001").await.trim_end().ends_with("gone"));
        assert!(!state_of("cccc0002").await.contains("gone"));
        assert!(!state_of("cccc0003").await.contains("gone"));
        let out = local("sh").args(["-c", CLEAN, "sh"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "cccc0001");
        assert!(
            home.join(".sheepy/agents/cccc0002").exists(),
            "its helper runs: kept, 26 hours idle"
        );
        assert!(
            home.join(".sheepy/agents/cccc0003").exists(),
            "its helper runs: kept, 26 hours idle"
        );
        for p in [&mut other, &mut tilde, &mut whole] {
            p.end();
        }
    }

    /// A helper whose source before its folder is longer than Linux's ps
    /// shows (131071 bytes) is still found running: as is, and twice
    /// what's shipped now.
    #[tokio::test]
    async fn a_helper_with_a_long_source_before_its_folder_is_found_running() {
        let home = hc::fake::Home::new();
        let shipped = source_parts(HELPER).iter().map(String::len).sum::<usize>();
        for (key, bytes) in [
            ("eeee0001", 140_000),
            ("eeee0002", 2 * shipped.max(140_000)),
        ] {
            let mut helper = StandIn::helper_after_source(&home, key, bytes);
            home.write(
                &format!(".sheepy/agents/{key}/state"),
                &format!(
                    "{{\"state\": \"idle\", \"session\": \"s-{key}\", \"pid\": {}}}",
                    helper.pid()
                ),
            );
            let session = format!("s-{key}");
            let found = running_with(None, &session).await.unwrap();
            let state = hc::sh(None, STATE_OF, &[key], 5).await.unwrap().stdout;
            helper.end();
            assert_eq!(keys_of(found), [key], "{bytes} bytes of source");
            assert!(!state.contains("gone"), "{bytes} bytes of source: {state}");
        }
    }

    /// Where ps can't be asked at all, a helper whose pid runs is taken to
    /// run: never a second copy of its conversation, never its folder lost.
    /// Where there's a /proc (Linux), the command line is read there
    /// whatever ps does, so the stand-in, no helper, is told apart. A
    /// helper whose state names an earlier boot is gone either way.
    #[tokio::test]
    async fn without_ps_a_helper_whose_pid_runs_is_taken_to_run() {
        let home = hc::fake::Home::new();
        let mut other = StandIn::other();
        home.write(
            ".sheepy/agents/dddd0001/state",
            &format!(
                "{{\"state\": \"idle\", \"session\": \"s-d\", \"pid\": {}}}",
                other.pid()
            ),
        );
        aged(&home.join(".sheepy/agents/dddd0001/state"), 26);
        // The same pid, named by a helper of an earlier boot of this machine.
        home.write(
            ".sheepy/agents/dddd0002/state",
            &format!(
                "{{\"state\": \"idle\", \"session\": \"s-e\", \"pid\": {}, \"boot\": \"an-earlier-boot\"}}",
                other.pid()
            ),
        );
        aged(&home.join(".sheepy/agents/dddd0002/state"), 26);
        // A ps that can't answer anything, first on the path.
        let bin = home.join("no-ps");
        std::fs::create_dir_all(&bin).unwrap();
        home.write("no-ps/ps", "#!/bin/sh\nexit 1\n");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("ps"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let script = |s: &str, args: &[&str]| {
            let out = local("sh")
                .env("PATH", &path)
                .args(["-c", s, "sh"])
                .args(args)
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let proc = std::path::Path::new(&format!("/proc/{}/cmdline", other.pid())).exists();
        let (running, state, earlier_running, earlier, cleared) = (
            claims_in(&script(RUNNING_WITH, &["s-d"])),
            script(STATE_OF, &["dddd0001"]),
            script(RUNNING_WITH, &["s-e"]),
            script(STATE_OF, &["dddd0002"]),
            script(CLEAN, &[]),
        );
        other.end();
        let mut cleared: Vec<&str> = cleared.split_whitespace().collect();
        cleared.sort();
        // A helper of an earlier boot is gone whatever ps or /proc say.
        assert_eq!(earlier_running.trim(), "", "of an earlier boot");
        assert!(earlier.trim_end().ends_with("gone"), "{earlier}");
        if proc {
            assert_eq!(
                keys_of(running),
                Vec::<String>::new(),
                "/proc says it's no helper"
            );
            assert!(state.trim_end().ends_with("gone"), "{state}");
            assert_eq!(cleared, ["dddd0001", "dddd0002"]);
        } else {
            assert_eq!(keys_of(running.clone()), ["dddd0001"]);
            assert!(!running[0].sure, "taken to run, not known to");
            assert!(!state.contains("gone"), "{state}");
            assert_eq!(cleared, ["dddd0002"]);
            assert!(home.join(".sheepy/agents/dddd0001").exists());
        }
    }

    /// Whether process `pid` runs (a zombie doesn't), as the test's ps says.
    fn runs(pid: u32) -> bool {
        let out = local("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&out.stdout).trim().to_string();
        !stat.is_empty() && !stat.starts_with('Z')
    }

    /// The pid a stand-in wrote to `file`, once it has (at most 60 s: with
    /// a load average near 600, a start took more than 10 s).
    fn pid_in(file: &std::path::Path) -> u32 {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while std::time::Instant::now() < until {
            if let Some(p) = std::fs::read_to_string(file)
                .ok()
                .and_then(|t| t.trim().parse().ok())
            {
                return p;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("nothing in {} in 60 s", file.display());
    }

    /// A helper ended at the person's word (RETIRE) goes with all it
    /// started: its agent, which it starts with a plain Popen (no group of
    /// its own), and a command the agent started, even when all of them
    /// ignore TERM. Its state says exited only once none of them runs.
    #[tokio::test]
    async fn a_retired_helper_goes_with_its_agent_and_the_agents_commands() {
        let home = hc::fake::Home::new();
        let key = "ffff0001";
        let folder = home.join(format!(".sheepy/agents/{key}"));
        std::fs::create_dir_all(&folder).unwrap();
        let pids = home.join("pids");
        std::fs::create_dir_all(&pids).unwrap();
        // The helper, its agent and the agent's command, each ignoring TERM
        // (an ignored signal stays ignored in what it starts).
        let helper = local("sh")
            .env("D", &pids)
            .args([
                "-c",
                r#"trap '' TERM
sh -c 'echo $$ > "$D/agent"; sh -c '"'"'echo $$ > "$D/command"; sleep 300; :'"'"' & sleep 300; :' &
sleep 300; :"#,
                "sh",
                folder.to_str().unwrap(),
            ])
            .spawn()
            .unwrap();
        let mut helper = StandIn(helper);
        let (agent, command) = (pid_in(&pids.join("agent")), pid_in(&pids.join("command")));
        home.write(
            &format!(".sheepy/agents/{key}/state"),
            &format!(
                "{{\"state\": \"idle\", \"session\": \"s-f\", \"pid\": {}}}",
                helper.pid()
            ),
        );
        let pid = helper.pid().to_string();
        let out = hc::sh(None, RETIRE, &[key, &pid, RETIRE_WAIT], 60)
            .await
            .unwrap();
        let ended = helper.0.try_wait().unwrap();
        helper.end();
        assert_eq!(out.stdout.trim(), "cleared", "{}", out.stderr);
        assert!(ended.is_some(), "the helper was ended");
        assert!(!runs(agent), "its agent was ended");
        assert!(!runs(command), "the agent's command was ended");
        let state = std::fs::read_to_string(folder.join("state")).unwrap();
        assert!(
            state.contains("\"state\": \"exited\", \"cleared\": true"),
            "{state}"
        );
    }

    /// A helper's state is marked exited only when it's known gone, never
    /// when it started again with another pid (nothing is signalled), or
    /// where its process can't be told to be the helper (no ps, no /proc).
    #[tokio::test]
    async fn a_helper_not_known_gone_is_not_marked_exited() {
        let home = hc::fake::Home::new();
        let key = "ffff0002";
        let mut helper = StandIn::helper(&home, key);
        let state = format!(
            "{{\"state\": \"idle\", \"session\": \"s-g\", \"pid\": {}}}",
            helper.pid()
        );
        home.write(&format!(".sheepy/agents/{key}/state"), &state);
        let read =
            || std::fs::read_to_string(home.join(format!(".sheepy/agents/{key}/state"))).unwrap();
        // Claimed by an earlier pid of it: it started again since.
        let earlier = Claim {
            key: key.into(),
            pid: u64::from(helper.pid()) + 1,
            sure: true,
            since: None,
            started: true,
            busy: None,
        };
        let r = retire(None, &earlier).await;
        assert_eq!(
            r,
            Err(format!(
                "Chat helper {key} on this computer started again as Sheepy went to end it: \
                 nothing was ended or started. Resume it again to see what has it now."
            ))
        );
        assert!(runs(helper.pid()), "nothing signalled");
        assert_eq!(read(), state, "not marked");
        // Where neither ps nor /proc can say what that pid runs.
        if !std::path::Path::new(&format!("/proc/{}/cmdline", helper.pid())).exists() {
            let bin = home.join("no-ps");
            std::fs::create_dir_all(&bin).unwrap();
            home.write("no-ps/ps", "#!/bin/sh\nexit 1\n");
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(bin.join("ps"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
            let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
            let pid = helper.pid().to_string();
            let out = local("sh")
                .env("PATH", &path)
                .args(["-c", RETIRE, "sh", key, &pid, "5"])
                .output()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "unsure");
            assert!(runs(helper.pid()), "nothing signalled");
            assert_eq!(read(), state, "not marked");
        }
        helper.end();
    }

    /// A helper of an earlier boot of its machine (its state's `boot`) is
    /// gone, whatever runs with its pid now, even a process whose command
    /// line names its folder (herdr-core starting it again after the
    /// restart is a new process, with a state of its own): its
    /// conversation isn't open, its state says gone, its folder goes once
    /// past its day. Where ps can't be asked, the boot still tells. One of
    /// this boot runs; one with no boot (older helpers) is told as before,
    /// by its command line.
    #[tokio::test]
    async fn a_helper_of_an_earlier_boot_is_gone_whatever_has_its_pid() {
        let home = hc::fake::Home::new();
        let boot = this_boot();
        assert!(!boot.is_empty(), "this machine's boot can be read");
        let mut helpers: Vec<_> = ["eeee0001", "eeee0002", "eeee0003"]
            .iter()
            .map(|k| StandIn::helper(&home, k))
            .collect();
        for (i, (key, b)) in [
            ("eeee0001", Some("an-earlier-boot")),
            ("eeee0002", Some(boot.as_str())),
            ("eeee0003", None),
        ]
        .into_iter()
        .enumerate()
        {
            let boot = b.map_or(String::new(), |b| format!(", \"boot\": \"{b}\""));
            home.write(
                &format!(".sheepy/agents/{key}/state"),
                &format!(
                    "{{\"state\": \"idle\", \"session\": \"s-{key}\", \"pid\": {}, \"started\": 1700000000000{boot}}}",
                    helpers[i].pid()
                ),
            );
            aged(&home.join(format!(".sheepy/agents/{key}/state")), 26);
        }
        assert_eq!(running_with(None, "s-eeee0001").await.unwrap(), []);
        let this = running_with(None, "s-eeee0002").await.unwrap();
        assert_eq!(
            this,
            [Claim {
                key: "eeee0002".into(),
                pid: helpers[1].pid().into(),
                sure: true,
                since: Some(1_700_000_000_000),
                started: true,
                busy: None,
            }]
        );
        assert_eq!(
            keys_of(running_with(None, "s-eeee0003").await.unwrap()),
            ["eeee0003"]
        );
        let state_of =
            |k: &'static str| async move { hc::sh(None, STATE_OF, &[k], 5).await.unwrap().stdout };
        assert!(state_of("eeee0001").await.trim_end().ends_with("gone"));
        assert!(!state_of("eeee0002").await.contains("gone"));
        assert!(!state_of("eeee0003").await.contains("gone"));
        let out = local("sh").args(["-c", CLEAN, "sh"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "eeee0001");
        // No ps to ask: the boot alone says the earlier one is gone.
        let bin = home.join("no-ps");
        std::fs::create_dir_all(&bin).unwrap();
        home.write("no-ps/ps", "#!/bin/sh\nexit 1\n");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("ps"), std::fs::Permissions::from_mode(0o755)).unwrap();
        home.write(
            ".sheepy/agents/eeee0004/state",
            &format!(
                "{{\"state\": \"idle\", \"session\": \"s-e4\", \"pid\": {}, \"boot\": \"an-earlier-boot\"}}",
                helpers[0].pid()
            ),
        );
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let out = local("sh")
            .env("PATH", &path)
            .args(["-c", RUNNING_WITH, "sh", "s-e4"])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "");
        helpers.iter_mut().for_each(StandIn::end);
    }

    /// RUNNING_WITH's lines read as claims: a key that isn't one, or a
    /// line cut short, is passed over; no `since` (0) is none; a `since`
    /// from its state's last change (`u`) isn't its start; working and
    /// waiting are said, any other state isn't.
    #[test]
    fn running_with_says_each_helper_and_since_when() {
        let claim = |key: &str, pid, sure, since, started, busy: Option<&str>| Claim {
            key: key.into(),
            pid,
            sure,
            since,
            started,
            busy: busy.map(String::from),
        };
        assert_eq!(
            claims_in(
                "abcd1234 42 0 1700000000000 s idle\n../x 1 0 0 s idle\nabcd5678\n\
                 abcd9999 7 1 0 u working\nabcd0001 8 0 1700000000000 u waiting\n\
                 abcd0002 9 0 0 s starting\n"
            ),
            [
                claim("abcd1234", 42, true, Some(1_700_000_000_000), true, None),
                claim("abcd9999", 7, false, None, false, Some("working")),
                claim(
                    "abcd0001",
                    8,
                    true,
                    Some(1_700_000_000_000),
                    false,
                    Some("waiting")
                ),
                claim("abcd0002", 9, true, None, true, None),
            ]
        );
    }

    /// What RUNNING_WITH says of a helper's state: since its start, else
    /// since its state last changed (an older helper's), and what it's doing.
    #[tokio::test]
    async fn running_with_says_whether_since_is_a_start_and_what_it_does() {
        let home = hc::fake::Home::new();
        let mut helpers = [
            StandIn::helper(&home, "dddd1001"),
            StandIn::helper(&home, "dddd1002"),
        ];
        home.write(
            ".sheepy/agents/dddd1001/state",
            &format!(
                "{{\"state\": \"working\", \"session\": \"s-w\", \"pid\": {}, \"started\": 1700000000000, \"updated\": 1700000500000, \"state_at\": 1700000500000}}",
                helpers[0].pid()
            ),
        );
        home.write(
            ".sheepy/agents/dddd1002/state",
            &format!(
                "{{\"state\": \"waiting\", \"session\": \"s-q\", \"pid\": {}, \"updated\": 1700000600000}}",
                helpers[1].pid()
            ),
        );
        let working = running_with(None, "s-w").await.unwrap();
        let waiting = running_with(None, "s-q").await.unwrap();
        helpers.iter_mut().for_each(StandIn::end);
        assert_eq!(
            working
                .iter()
                .map(|c| (c.since, c.started, c.busy.as_deref()))
                .collect::<Vec<_>>(),
            [(Some(1_700_000_000_000), true, Some("working"))]
        );
        assert_eq!(
            waiting
                .iter()
                .map(|c| (c.since, c.started, c.busy.as_deref()))
                .collect::<Vec<_>>(),
            [(Some(1_700_000_600_000), false, Some("waiting"))]
        );
    }

    #[test]
    fn ended_helpers_folders_are_cleared() {
        let home = hc::fake::Home::new();
        for (k, state) in [
            ("aaaa0001", "exited"),
            ("aaaa0002", "idle"),
            ("aaaa0003", "exited"),
        ] {
            let d = home.join(".sheepy/agents").join(k);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("state"), format!("{{\"state\": \"{state}\"}}")).unwrap();
        }
        let out = local("sh")
            .args(["-c", CLEAN, "sh", "aaaa0003"])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "aaaa0001");
        assert!(!home.join(".sheepy/agents/aaaa0001").exists());
        assert!(
            home.join(".sheepy/agents/aaaa0002").exists(),
            "idle and recent: kept"
        );
        assert!(
            home.join(".sheepy/agents/aaaa0003").exists(),
            "running: kept"
        );
    }

    /// A helper that isn't in the window's list (a machine slow to list,
    /// the window's first look) loses its folder only once it's surely
    /// over: never while its process runs, however long it's been idle
    /// (an idle helper doesn't write its state); with its process gone,
    /// only after the day herdr-core may start it again from that folder
    /// (`--keep`, OSC 7577); one that never started, after an hour.
    #[test]
    fn a_kept_helpers_folder_stays_while_herdr_core_may_start_it_again() {
        let home = hc::fake::Home::new();
        let mut alive = StandIn::helper(&home, "bbbb0001");
        let dead = {
            let mut c = local("true").spawn().unwrap();
            let pid = c.id();
            c.wait().unwrap();
            pid
        };
        let write = |k: &str, pid: u32, hours_ago: u64| {
            let d = home.join(".sheepy/agents").join(k);
            std::fs::create_dir_all(&d).unwrap();
            let s = d.join("state");
            std::fs::write(&s, format!("{{\"state\": \"idle\", \"pid\": {pid}}}")).unwrap();
            let then =
                std::time::SystemTime::now() - std::time::Duration::from_secs(hours_ago * 3600);
            std::fs::File::options()
                .write(true)
                .open(&s)
                .unwrap()
                .set_modified(then)
                .unwrap();
        };
        write("bbbb0001", alive.pid(), 30);
        write("bbbb0002", dead, 2);
        write("bbbb0003", dead, 26);
        let unstarted = home.join(".sheepy/agents/bbbb0004");
        std::fs::create_dir_all(&unstarted).unwrap();
        let out = local("sh").args(["-c", CLEAN, "sh"]).output().unwrap();
        alive.end();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "bbbb0003");
        for (k, why) in [
            ("bbbb0001", "its process runs: kept, idle 30 hours"),
            ("bbbb0002", "herdr-core may start it again: kept"),
            ("bbbb0004", "not started yet, made just now: kept"),
        ] {
            assert!(home.join(".sheepy/agents").join(k).exists(), "{why}");
        }
    }

    /// A command's folder and file are the person's alone (SEND): a
    /// message's text is no one else's to read on a shared machine.
    #[test]
    fn a_command_is_written_for_the_person_alone() {
        use std::os::unix::fs::PermissionsExt;
        let home = hc::fake::Home::new();
        let mut send = local("sh")
            .args(["-c", SEND, "sh", "cccc0001", "000000000000001-000001"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(&mut send.stdin.take().unwrap(), b"{\"c\":\"stop\"}").unwrap();
        assert!(send.wait().unwrap().success());
        let mode = |p: &str| {
            std::fs::metadata(home.join(p))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!(mode(".sheepy/agents/cccc0001"), 0o700);
        assert_eq!(mode(".sheepy/agents/cccc0001/inbox"), 0o700);
        assert_eq!(
            mode(".sheepy/agents/cccc0001/inbox/000000000000001-000001.json"),
            0o600
        );
    }

    /// The helper's source comes in parts no longer than Linux takes for
    /// one argument (128 KiB, MAX_ARG_STRLEN): one source of that size
    /// would make every start of a chat on a Linux machine fail (E2BIG).
    /// The boot puts them together again, whatever the size, and a
    /// character is never cut in two.
    #[test]
    fn the_helpers_source_comes_in_parts_any_system_takes() {
        let argv = helper_argv("abc12345", "claude", "claude", None, None, None, None, None);
        assert!(argv.iter().all(|a| a.len() <= PART), "every argument fits");
        const { assert!(PART < 128 * 1024) };
        // A source three times the size of the limit, with characters of
        // several bytes across the cuts.
        let line = "print('é—🐑', end='')\n";
        let big = format!(
            "import sys\n{}print(len(SOURCE), sys.argv[1:])\n",
            line.repeat(3 * 128 * 1024 / line.len())
        );
        let parts = source_parts(&big);
        assert!(parts.len() > 4, "{}", parts.len());
        assert!(parts[1..].iter().all(|p| p.len() <= PART));
        let out = local(crate::tests_bring_in::python3())
            .args(["-I", "-c", BOOT])
            .args(&parts)
            .args(["~/.sheepy/agents/abc12345", "claude"])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let said = String::from_utf8(out.stdout).unwrap();
        assert!(
            said.ends_with(&format!(
                "{} ['~/.sheepy/agents/abc12345', 'claude']\n",
                big.chars().count()
            )),
            "{}",
            &said[said.len().saturating_sub(80)..]
        );
    }

    /// Clearing on this computer touches the fake home only: an ended
    /// helper's folder anywhere else (the real home, say) stays.
    #[tokio::test]
    async fn clearing_here_clears_only_the_homes_folders() {
        let home = hc::fake::Home::new();
        let elsewhere = hc::fake::Folder::new();
        for root in [home.path(), elsewhere.path()] {
            for (k, state) in [("aaaa0001", "exited"), ("aaaa0002", "idle")] {
                let d = root.join(".sheepy/agents").join(k);
                std::fs::create_dir_all(&d).unwrap();
                std::fs::write(d.join("state"), format!("{{\"state\": \"{state}\"}}")).unwrap();
            }
        }
        assert_eq!(clean(None, &[]).await.unwrap(), ["aaaa0001"]);
        assert!(!home.join(".sheepy/agents/aaaa0001").exists());
        assert!(home.join(".sheepy/agents/aaaa0002").exists());
        assert!(elsewhere.join(".sheepy/agents/aaaa0001").exists());
        // A command for a helper here lands in the fake home's inbox.
        command(None, "aaaa0002", &serde_json::json!({"c": "stop"}))
            .await
            .unwrap();
        let inbox: Vec<_> = std::fs::read_dir(home.join(".sheepy/agents/aaaa0002/inbox"))
            .unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
            .collect();
        assert_eq!(inbox, ["{\"c\":\"stop\"}"]);
        assert_eq!(
            events_file(None, "aaaa0003").await.unwrap(),
            home.join(".sheepy/agents/aaaa0003/events.jsonl")
                .to_str()
                .unwrap()
        );
    }

    /// The helper writes any event, whatever its fields are called (Codex's
    /// asks have a "kind"), and its state with its version.
    #[test]
    fn the_helper_writes_events_whatever_their_fields() {
        let dir = crate::hc::fake::Folder::new();
        let call = "import sys\ng={'__name__':'h'}\nexec(''.join(sys.argv[3:]),g)\nh=g['Helper'](sys.argv[1],'codex')\nh.emit('ask',id=7,kind='item/commandExecution/requestApproval',t2=1)\nh.set(state='idle')";
        let _home = hc::fake::Home::new();
        let out = local("python3")
            .args(["-c", call, dir.to_str().unwrap()])
            .args(source_parts(HELPER))
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let events = std::fs::read_to_string(dir.join("events.jsonl")).unwrap();
        assert!(
            events.contains("\"kind\": \"item/commandExecution/requestApproval\""),
            "{events}"
        );
        assert!(events.contains("\"t\": \"ask\""), "{events}");
        let state = std::fs::read_to_string(dir.join("state")).unwrap();
        assert!(state.contains("\"version\": "), "{state}");
    }

    use crate::answers::calls;
    use crate::hc::fake::Herdr;
    use crate::hc::fake::answer::{Answer, Exec, Kind};

    /// The command file a call to SEND named (its last argument), checked
    /// to be one command_name makes.
    fn command_file(call: &[String]) -> String {
        let name = call.last().unwrap().clone();
        let (millis, seq) = name.split_once('-').unwrap();
        assert!(
            millis.len() == 15 && seq.len() == 6,
            "not a command's name: {name}"
        );
        assert!(
            name.chars().all(|c| c.is_ascii_digit() || c == '-'),
            "{name}"
        );
        name
    }

    #[tokio::test]
    async fn a_command_goes_whole_into_the_helpers_inbox_on_its_machine() {
        // exec -i prints what the program wrote and exits with its code:
        // SEND writes nothing and exits 0.
        let herdr = Herdr::answering(&Exec::exited(0, "", "").raw());
        command(
            Some("vps"),
            "abc12345",
            &json!({ "c": "send", "text": "hi" }),
        )
        .await
        .unwrap();
        let got = herdr.calls();
        let name = command_file(&got[0]);
        assert_eq!(
            got,
            calls(&[&[
                "exec",
                "-i",
                "--on",
                "vps",
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                SEND,
                "sh",
                "abc12345",
                &name
            ]])
        );
        assert_eq!(herdr.stdin(0).unwrap(), br#"{"c":"send","text":"hi"}"#);
    }

    /// herdr-core's own failure (the machine unknown) comes back in its
    /// words (hc::exec_with_input); a SEND that fails there is "couldn't
    /// reach the session" (a_helper_that_cant_be_told_to_stop_isnt_waited_for).
    #[tokio::test]
    async fn a_command_that_cant_be_delivered_says_so() {
        let _herdr = Herdr::answering(&Answer::error(
            Kind::MachineUnknown,
            "unknown machine \"vps\"",
            "no machines yet: hc machine add <ssh-target>",
        ));
        let err = command(Some("vps"), "abc12345", &json!({ "c": "stop" })).await;
        assert_eq!(
            err,
            Err(
                "unknown machine \"vps\"; no machines yet: hc machine add <ssh-target>".to_string()
            )
        );
    }

    /// herdr-core answering its first `fails` calls with `errors` in turn
    /// (the last one again after), as kind `unavailable` (exit 5), then as
    /// SEND does (exit 0).
    fn failing_first(fails: usize, errors: &[&str]) -> Herdr {
        let arms: Vec<String> = errors
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let (message, hint) = e.split_once("; ").unwrap_or((e, ""));
                let arm = if i + 1 == errors.len() { "*".to_string() } else { i.to_string() };
                format!(
                    r#"{arm}) echo '{{"error":{{"kind":"unavailable","message":"{message}","hint":"{hint}"}}}}' >&2 ;;"#
                )
            })
            .collect();
        Herdr::new(&format!(
            r#"n=$(cat "$HERDR_STAND_IN/n" 2>/dev/null || echo 0); echo $((n + 1)) > "$HERDR_STAND_IN/n"
cat > /dev/null
[ "$n" -ge {fails} ] && exit 0
case "$n" in {} esac
exit 5"#,
            arms.join(" ")
        ))
    }

    /// A command herdr-core can't carry yet (its line lost mid-call, the
    /// machine still reconnecting after an update) is held and tried again
    /// under the same name, so the helper takes it once (decision 14).
    #[tokio::test]
    async fn a_command_herdr_core_cant_carry_yet_is_held_and_sent_under_one_name() {
        let herdr = failing_first(
            2,
            &[
                "lost the line to vps during the call; it may have happened there; check, then retry",
                "still connecting to vps; try again in a moment",
            ],
        );
        command(
            Some("vps"),
            "abc12345",
            &json!({ "c": "send", "text": "hi" }),
        )
        .await
        .unwrap();
        let got = herdr.calls();
        assert_eq!(got.len(), 3, "{got:?}");
        let names: Vec<String> = got.iter().map(|c| command_file(c)).collect();
        assert!(names.iter().all(|n| *n == names[0]), "one name: {names:?}");
        for i in 0..3 {
            assert_eq!(herdr.stdin(i).unwrap(), br#"{"c":"send","text":"hi"}"#);
        }
    }

    /// Held no longer than its limit: then herdr-core's words; and a login
    /// a person must type isn't waited for at all.
    #[tokio::test]
    async fn a_command_held_past_its_limit_or_needing_a_person_says_why() {
        let herdr = failing_first(
            1000,
            &[
                "vps is unreachable: cannot reach vps: Connection refused; hc machine ls shows when it comes back",
            ],
        );
        let started = std::time::Instant::now();
        let r = command(Some("vps"), "abc12345", &json!({ "c": "stop" })).await;
        assert_eq!(
            r,
            Err("vps is unreachable: cannot reach vps: Connection refused; hc machine ls shows when it comes back".into())
        );
        assert!(
            started.elapsed() >= SEND_HOLD - SEND_AGAIN,
            "{:?}",
            started.elapsed()
        );
        assert!(herdr.calls().len() > 2);
        let herdr = failing_first(
            1000,
            &["vps needs a login typed by a person; in a terminal: hc machine login vps"],
        );
        let r = command(Some("vps"), "abc12345", &json!({ "c": "stop" })).await;
        assert_eq!(
            r,
            Err("vps needs a login typed by a person; in a terminal: hc machine login vps".into())
        );
        assert_eq!(herdr.calls().len(), 1, "not held");
    }

    /// On this computer, a command lands whole in the helper's inbox in the
    /// (fake) home, under the name command_name gave it, and nothing else
    /// (no half-written file) is left there.
    #[tokio::test]
    async fn a_command_here_lands_in_the_inbox_under_home() {
        let home = hc::fake::Home::new();
        command(None, "abc12345", &json!({ "c": "interrupt" }))
            .await
            .unwrap();
        let inbox = home.join(".sheepy/agents/abc12345/inbox");
        let names: Vec<String> = std::fs::read_dir(&inbox)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        let [name] = names.as_slice() else {
            panic!("one command, whole: {names:?}");
        };
        let sent = name.strip_suffix(".json").unwrap();
        command_file(&[sent.to_string()]);
        assert_eq!(
            std::fs::read_to_string(inbox.join(name)).unwrap(),
            r#"{"c":"interrupt"}"#
        );
    }

    #[tokio::test]
    async fn only_a_command_for_a_helpers_key_is_sent() {
        let herdr = Herdr::new("");
        assert_eq!(
            command(Some("vps"), "../../etc", &json!({ "c": "stop" })).await,
            Err("not a session key: ../../etc".to_string())
        );
        assert_eq!(
            command(Some("vps"), "abc12345", &json!({ "text": "hi" })).await,
            Err("not a command".to_string())
        );
        assert_eq!(
            command(Some("vps"), "abc12345", &json!({ "c": 3 })).await,
            Err("not a command".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new(), "nothing sent");
    }

    /// A helper's state as it writes it (json.dump in sheepy_agent.py's Helper.set).
    fn helper_state(state: &str, more: &str) -> String {
        format!(
            r#"{{"agent": "claude", "state": "{state}", "session": "s-1", "pid": 4242, "version": 7{more}}}"#
        )
    }

    #[tokio::test]
    async fn every_helpers_state_on_a_machine_comes_with_its_key() {
        let listed = format!(
            "abc12345\t{}\nabc12346\t{}\n",
            helper_state("idle", ""),
            helper_state("working", r#", "turns": 2"#)
        );
        let herdr = Herdr::answering(&Exec::exited(0, &listed, "").answer());
        let got = states(Some("vps")).await.unwrap();
        assert_eq!(
            got,
            [
                json!({ "agent": "claude", "state": "idle", "session": "s-1", "pid": 4242,
                        "version": 7, "key": "abc12345" }),
                json!({ "agent": "claude", "state": "working", "session": "s-1", "pid": 4242,
                        "version": 7, "turns": 2, "key": "abc12346" }),
            ]
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&[
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "20",
                "--",
                "sh",
                "-c",
                STATES,
                "sh"
            ]])
        );
    }

    /// The last `ready` event of a helper, read on its machine from the
    /// events it wrote (sheepy_agent.py's `json.dumps`); nothing for one
    /// that never said it, or has no events, or isn't a helper's key.
    #[tokio::test]
    async fn a_helpers_last_ready_event_is_read_from_its_events() {
        let herdr = Herdr::machine("");
        let dir = herdr.home().join(".sheepy/agents/abc12345");
        std::fs::create_dir_all(&dir).unwrap();
        let line = |v: Value| {
            serde_json::to_string(&v)
                .unwrap()
                .replace("\":", "\": ")
                .replace(",\"", ", \"")
        };
        let events = [
            line(json!({ "model": "first", "t": "ready", "at": 1 })),
            line(json!({ "state": "idle", "t": "status", "at": 2 })),
            line(json!({ "model": "codex-own", "effort": "high", "t": "ready", "at": 3 })),
            line(json!({ "text": "said \"t\": \"ready\" in words", "t": "notice", "at": 4 })),
        ];
        std::fs::write(dir.join("events.jsonl"), events.join("\n") + "\n").unwrap();
        assert_eq!(
            ready_said(Some("vps"), "abc12345").await,
            Some(json!({ "model": "codex-own", "effort": "high", "t": "ready", "at": 3 }))
        );
        std::fs::create_dir_all(herdr.home().join(".sheepy/agents/abc12346")).unwrap();
        assert_eq!(ready_said(Some("vps"), "abc12346").await, None, "no events");
        assert_eq!(ready_said(Some("vps"), "x y").await, None, "not a key");
        assert_eq!(herdr.calls().len(), 2, "nothing asked for a bad key");
    }

    #[tokio::test]
    async fn a_helpers_events_file_is_its_path_on_the_machine() {
        let path = "/home/me/.sheepy/agents/abc12345/events.jsonl";
        let herdr = Herdr::answering(&Exec::exited(0, path, "").answer());
        assert_eq!(events_file(Some("vps"), "abc12345").await.unwrap(), path);
        assert_eq!(
            herdr.calls(),
            calls(&[&[
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "20",
                "--",
                "sh",
                "-c",
                ENSURE,
                "sh",
                "abc12345"
            ]])
        );
        assert_eq!(
            events_file(Some("vps"), "x/../y").await,
            Err("not a session key: x/../y".to_string())
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&[
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "20",
                "--",
                "sh",
                "-c",
                ENSURE,
                "sh",
                "abc12345"
            ]]),
            "a bad key isn't asked for"
        );
    }

    #[tokio::test]
    async fn a_helpers_events_file_that_cant_be_made_is_an_error() {
        // mkdir failed: nothing printed, exit 1.
        let _herdr = Herdr::answering(
            &Exec::exited(1, "", "mkdir: cannot create directory: Permission denied\n").answer(),
        );
        assert_eq!(
            events_file(Some("vps"), "abc12345").await,
            Err("couldn't reach the session's folder there".to_string())
        );
        // Its shell ended by a signal after it printed the path: not a
        // folder to count on either.
        let _herdr = Herdr::answering(
            &Exec {
                stdout: "/home/me/.sheepy/agents/abc12345/events.jsonl".into(),
                ..Exec::signalled(9)
            }
            .answer(),
        );
        assert_eq!(
            events_file(Some("vps"), "abc12345").await,
            Err("couldn't reach the session's folder there".to_string())
        );
    }

    #[tokio::test]
    async fn stopping_a_helper_sends_stop_and_waits_until_it_has_exited() {
        // The inbox takes the command; then the state says it exited.
        let script = format!(
            r#"case "$2" in -i) {} ;; --json) {} ;; esac"#,
            Exec::exited(0, "", "").raw().script(),
            Exec::exited(
                0,
                &format!("abc12345\t{}\n", helper_state("exited", "")),
                ""
            )
            .answer()
            .script()
        );
        let herdr = Herdr::new(&script);
        stop(Some("vps"), "abc12345").await.unwrap();
        let got = herdr.calls();
        let name = command_file(&got[0]);
        assert_eq!(
            got,
            calls(&[
                &[
                    "exec",
                    "-i",
                    "--on",
                    "vps",
                    "--timeout",
                    "30",
                    "--",
                    "sh",
                    "-c",
                    SEND,
                    "sh",
                    "abc12345",
                    &name
                ],
                &[
                    "exec",
                    "--json",
                    "--on",
                    "vps",
                    "--timeout",
                    "20",
                    "--",
                    "sh",
                    "-c",
                    STATES,
                    "sh"
                ],
            ])
        );
        assert_eq!(herdr.stdin(0).unwrap(), br#"{"c":"stop"}"#);
    }

    /// A helper still working at the first look is looked at again until
    /// it has exited: a stop that gave up, or stopped waiting, would let
    /// a second agent start on the same conversation. Its last state says
    /// what it ran with.
    #[tokio::test]
    async fn stopping_a_helper_waits_while_it_still_works() {
        let state = |state: &str| {
            let said = helper_state(state, r#", "model": "claude-opus-5-5""#);
            Exec::exited(0, &format!("abc12345\t{said}\n"), "")
                .answer()
                .script()
        };
        let script = format!(
            r#"case "$2" in
  -i) {} ;;
  --json) if [ -e "$HERDR_STAND_IN/looked" ]; then {}; else touch "$HERDR_STAND_IN/looked"; {}; fi ;;
esac"#,
            Exec::exited(0, "", "").raw().script(),
            state("exited"),
            state("working")
        );
        let herdr = Herdr::new(&script);
        let last = stop(Some("vps"), "abc12345").await.unwrap().unwrap();
        assert_eq!(
            (&last["state"], &last["model"], &last["key"]),
            (
                &json!("exited"),
                &json!("claude-opus-5-5"),
                &json!("abc12345")
            )
        );
        let got = herdr.calls();
        let name = command_file(&got[0]);
        let send: &[&str] = &[
            "exec",
            "-i",
            "--on",
            "vps",
            "--timeout",
            "30",
            "--",
            "sh",
            "-c",
            SEND,
            "sh",
            "abc12345",
            &name,
        ];
        let look: &[&str] = &[
            "exec",
            "--json",
            "--on",
            "vps",
            "--timeout",
            "20",
            "--",
            "sh",
            "-c",
            STATES,
            "sh",
        ];
        assert_eq!(got, calls(&[send, look, look]), "two looks");
    }

    #[tokio::test]
    async fn a_helper_no_longer_listed_has_stopped() {
        let script = format!(
            r#"case "$2" in -i) {} ;; --json) {} ;; esac"#,
            Exec::exited(0, "", "").raw().script(),
            Exec::exited(0, &format!("fedc9876\t{}\n", helper_state("idle", "")), "")
                .answer()
                .script()
        );
        let herdr = Herdr::new(&script);
        assert_eq!(stop(Some("vps"), "abc12345").await, Ok(None));
        let got = herdr.calls();
        let name = command_file(&got[0]);
        assert_eq!(
            got,
            calls(&[
                &[
                    "exec",
                    "-i",
                    "--on",
                    "vps",
                    "--timeout",
                    "30",
                    "--",
                    "sh",
                    "-c",
                    SEND,
                    "sh",
                    "abc12345",
                    &name
                ],
                &[
                    "exec",
                    "--json",
                    "--on",
                    "vps",
                    "--timeout",
                    "20",
                    "--",
                    "sh",
                    "-c",
                    STATES,
                    "sh"
                ],
            ]),
            "one look was enough"
        );
    }

    #[tokio::test]
    async fn a_helper_that_cant_be_told_to_stop_isnt_waited_for() {
        let herdr = Herdr::answering(&Exec::exited(1, "", "").raw());
        assert_eq!(
            stop(Some("vps"), "abc12345").await,
            Err("couldn't reach the session".to_string())
        );
        let got = herdr.calls();
        let name = command_file(&got[0]);
        assert_eq!(
            got,
            calls(&[&[
                "exec",
                "-i",
                "--on",
                "vps",
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                SEND,
                "sh",
                "abc12345",
                &name
            ]])
        );
    }

    #[tokio::test]
    async fn clearing_keeps_the_running_and_lists_only_keys() {
        let herdr =
            Herdr::answering(&Exec::exited(0, "aaaa0001\nnot a key\naaaa0002\n", "").answer());
        let running = ["abc12345".to_string(), "../x".to_string()];
        assert_eq!(
            clean(Some("vps"), &running).await.unwrap(),
            ["aaaa0001", "aaaa0002"]
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&[
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "30",
                "--",
                "sh",
                "-c",
                CLEAN,
                "sh",
                "abc12345"
            ]])
        );
    }

    /// The stand-in answering each STATE_OF with the next of `answers` (sh
    /// that prints an answer), the last one again once they've all been given.
    fn answering_in_turn(answers: &[String]) -> Herdr {
        let mut script = String::from(
            "n=$(cat \"$HERDR_STAND_IN/n\" 2>/dev/null || echo 0); echo $((n + 1)) > \"$HERDR_STAND_IN/n\"\ncase $n in\n",
        );
        for (i, a) in answers.iter().enumerate() {
            let pattern = if i + 1 == answers.len() {
                "*".to_string()
            } else {
                i.to_string()
            };
            script.push_str(&format!("{pattern}) {a} ;;\n"));
        }
        script.push_str("esac");
        Herdr::new(&script)
    }

    #[tokio::test]
    async fn a_helper_is_ready_when_its_state_says_so_with_how_long_its_agent_took() {
        let starting = Exec::exited(0, &format!("{}\n", helper_state("starting", "")), "")
            .answer()
            .script();
        let idle = Exec::exited(
            0,
            &format!("{}\n", helper_state("idle", r#", "ready_ms": 2140"#)),
            "",
        )
        .answer()
        .script();
        let herdr = answering_in_turn(&[starting, idle]);
        assert_eq!(
            wait_ready(Some("vps"), "abc12345", "vps/t1", 20).await,
            Ok(Some(2140))
        );
        let look: &[&str] = &[
            "exec",
            "--json",
            "--on",
            "vps",
            "--timeout",
            "10",
            "--",
            "sh",
            "-c",
            STATE_OF,
            "sh",
            "abc12345",
        ];
        assert_eq!(
            herdr.calls(),
            calls(&[look, look]),
            "asked again until ready"
        );
    }

    #[tokio::test]
    async fn a_machine_that_doesnt_answer_once_is_asked_again() {
        let unreachable =
            // machines.rs:99-107, `unknown`.
            Answer::error(
                Kind::MachineUnknown,
                "unknown machine \"vps\"",
                "no machines yet: hc machine add <ssh-target>",
            )
            .script();
        let waiting = Exec::exited(0, &format!("{}\n", helper_state("waiting", "")), "")
            .answer()
            .script();
        let herdr = answering_in_turn(&[unreachable, waiting]);
        assert_eq!(
            wait_ready(Some("vps"), "abc12345", "vps/t1", 20).await,
            Ok(None)
        );
        let look: &[&str] = &[
            "exec",
            "--json",
            "--on",
            "vps",
            "--timeout",
            "10",
            "--",
            "sh",
            "-c",
            STATE_OF,
            "sh",
            "abc12345",
        ];
        assert_eq!(herdr.calls(), calls(&[look, look]));
    }

    #[tokio::test]
    async fn a_helper_that_stops_as_it_starts_ends_the_wait_with_why() {
        {
            let exited = helper_state("exited", r#", "error": "codex: no such thread""#);
            let _herdr = Herdr::answering(&Exec::exited(0, &format!("{exited}\n"), "").answer());
            assert_eq!(
                wait_ready(Some("vps"), "abc12345", "vps/t1", 20).await,
                Err("the chat stopped as it started: codex: no such thread".to_string())
            );
        }
        {
            // STATE_OF's "gone": its process ended without saying so.
            let gone = format!("{}\ngone\n", helper_state("starting", ""));
            let _herdr = Herdr::answering(&Exec::exited(0, &gone, "").answer());
            assert_eq!(
                wait_ready(Some("vps"), "abc12345", "vps/t1", 20).await,
                Err("the chat's helper stopped as it started".to_string())
            );
        }
    }

    #[tokio::test]
    async fn waiting_for_a_helper_ends_at_its_time_and_needs_a_key() {
        let _real_limits = crate::hc::fake::impatient();
        let herdr = Herdr::new("");
        assert_eq!(
            wait_ready(Some("vps"), "abc12345", "vps/t1", 0).await,
            Err("the chat didn't start in 0 s".to_string())
        );
        assert_eq!(
            wait_ready(Some("vps"), "nope", "vps/t1", 20).await,
            Err("not a helper's key".to_string())
        );
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[test]
    fn keys_are_hex_and_checked() {
        let k = new_key();
        assert!(valid_key(&k), "{k}");
        assert_ne!(k, new_key());
        assert!(!valid_key("../../etc"));
        assert!(!valid_key("short"));
        assert!(!valid_key("abcdef12 34"));
    }

    #[test]
    fn the_helper_runs_in_the_terminal_with_its_options() {
        let argv = helper_argv(
            "abc12345",
            "claude",
            "/bin/claude",
            Some("s-1"),
            Some("sonnet"),
            Some(" "),
            None,
            Some("Brie Otter"),
        );
        assert_eq!(&argv[..3], &["python3", "-I", "-c"]);
        assert_eq!(argv[3], BOOT);
        let parts: usize = argv[4].parse().unwrap();
        assert_eq!(argv[5..5 + parts].concat(), HELPER, "the source, whole");
        let argv = [&argv[..5], &argv[5 + parts..]].concat();
        assert_eq!(
            &argv[5..],
            &[
                "~/.sheepy/agents/abc12345",
                "claude",
                ".",
                "/bin/claude",
                "--resume",
                "s-1",
                "--model",
                "sonnet",
                "--name",
                "Brie Otter"
            ]
        );
        let none = helper_argv(
            "abc12345",
            "codex",
            "codex",
            None,
            Some("default"),
            None,
            None,
            None,
        );
        assert_eq!(none.len(), 8 + source_parts(HELPER).len());
    }

    #[test]
    fn the_helper_runs_as_the_agent_asked_for_and_only_one_by_a_plausible_name() {
        let tail = |agent_name: Option<&str>| {
            let argv = helper_argv(
                "abc12345",
                "claude",
                "/bin/claude",
                Some("s-1"),
                None,
                Some("high"),
                agent_name,
                Some("Brie Otter"),
            );
            argv[argv.len() - 8..].to_vec()
        };
        assert_eq!(
            tail(Some("shop:oncall")),
            [
                "--resume",
                "s-1",
                "--effort",
                "high",
                "--agent",
                "shop:oncall",
                "--name",
                "Brie Otter"
            ],
            "after its model and effort, before its name"
        );
        assert_eq!(
            tail(Some("default"))[4..6],
            ["--agent", "default"],
            "an agent named default is one"
        );
        for not in [
            "",
            "-p",
            "--help",
            "../reviewer",
            "a b",
            "a;rm",
            ":x",
            "x:",
            "x::y",
        ] {
            assert!(
                !tail(Some(not)).contains(&"--agent".to_string()),
                "{not:?} isn't passed on"
            );
        }
    }

    #[test]
    fn an_agent_name_is_letters_digits_dots_and_dashes_and_a_plugins_name_before_it() {
        for ok in [
            "reviewer",
            "oncall-2",
            "a",
            "web_dev.v2",
            "shop:oncall",
            "shop:team:oncall",
            "A9",
            &"x".repeat(64),
        ] {
            assert!(valid_agent_name(ok), "{ok:?}");
        }
        for not in [
            "",
            "-r",
            "--agent",
            ".hidden",
            "_x",
            "a b",
            "a/b",
            "../x",
            "a\nb",
            "a\u{0}",
            "réviseur",
            "x:",
            ":x",
            "a::b",
            "a:b:c:d:e",
            "$(id)",
            "a;b",
            "a'b",
            &"x".repeat(65),
        ] {
            assert!(!valid_agent_name(not), "{not:?}");
        }
    }

    /// Started as Sheepy starts it, in a terminal of herdr-core's, the
    /// helper keeps a copy of itself, the person's alone, and tells
    /// herdr-core to start that copy again where it was (OSC 7577; the
    /// tests in test/helper-chat.test.js check the rest of it).
    #[test]
    fn started_as_sheepy_starts_it_the_helper_keeps_a_copy_herdr_core_can_start_again() {
        use base64::Engine;
        use std::os::unix::fs::PermissionsExt;
        let home = hc::fake::Home::new();
        let argv = helper_argv(
            "abc12345",
            "claude",
            "/no/such/claude",
            Some("s-1"),
            None,
            None,
            None,
            None,
        );
        let out = local(&argv[0])
            .args(&argv[1..])
            .env("HOME", &*home)
            .env("SHEEPY_SHELL_ENV", "0")
            .env("HC_TERMINAL_ID", "t1")
            .env("OSC7577_TOKEN", "a-token")
            .output()
            .unwrap();
        let folder = home.join(".sheepy/agents/abc12345");
        let copy = folder.join("helper.py");
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), HELPER);
        assert_eq!(
            std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let text = String::from_utf8_lossy(&out.stdout);
        let report = text
            .split("\x1b]7577;")
            .nth(1)
            .and_then(|r| r.split(":mac=").next())
            .unwrap_or_else(|| panic!("no report in {text:?}"));
        let words: Vec<String> = report
            .split(':')
            .find_map(|f| f.strip_prefix("argv="))
            .unwrap()
            .split(',')
            .map(|w| {
                let bytes = base64::engine::general_purpose::STANDARD.decode(w).unwrap();
                String::from_utf8(bytes).unwrap()
            })
            .collect();
        let (copy, folder) = (copy.to_str().unwrap(), folder.to_str().unwrap());
        assert_eq!(
            words,
            [
                "python3",
                "-I",
                copy,
                folder,
                "claude",
                ".",
                "/no/such/claude",
                "--resume",
                "s-1"
            ]
        );
    }

    /// The helper starts in the session's folder, which may be a cloned
    /// repository: Python run as it is mustn't import that folder's modules.
    #[test]
    fn the_helper_never_imports_the_session_folders_modules() {
        let _home = hc::fake::Home::new();
        let dir = hc::fake::Folder::new();
        dir.write(
            "json.py",
            "raise SystemExit(\"the folder's json.py ran\")\n",
        );
        let argv = helper_argv("abc12345", "claude", "claude", None, None, None, None, None);
        // Python and its options up to `-c`, with other code to run.
        let code = argv.iter().position(|a| a == "-c").unwrap();
        let out = local(&argv[0])
            .args(&argv[1..=code])
            .arg("import json, sys; sys.stdout.write(json.dumps(sys.path[0]))")
            .current_dir(&dir)
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stderr), "");
        assert!(out.status.success());
        let first: String = serde_json::from_slice(&out.stdout).unwrap();
        assert_ne!(first, "", "the folder isn't on the import path");
    }

    #[test]
    fn command_names_sort_in_the_order_they_are_sent() {
        let names: Vec<String> = (0..50).map(|_| command_name()).collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted);
    }

    #[test]
    fn states_are_read_one_a_line_with_their_key() {
        let got = parse_states(
            "abc12345\t{\"state\":\"working\",\"agent\":\"claude\"}\n../x\t{}\nabc12346\tnot json\n",
        );
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["key"], "abc12345");
        assert_eq!(got[0]["state"], "working");
    }

    /// The shell parts against a home of their own: a command lands whole in
    /// the inbox, and every state is listed with its key.
    #[test]
    fn the_inbox_and_states_scripts() {
        let home = hc::fake::Home::new();
        let mut child = local("sh")
            .args(["-c", SEND, "sh", "abc12345", "000000000000001-000000"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"{\"c\":\"send\",\"text\":\"hi\"}")
            .unwrap();
        assert!(child.wait().unwrap().success());
        let inbox = home.join(".sheepy/agents/abc12345/inbox");
        let names: Vec<String> = std::fs::read_dir(&inbox)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, vec!["000000000000001-000000.json"]);
        std::fs::write(
            home.join(".sheepy/agents/abc12345/state"),
            "{\"state\":\n\"idle\"}",
        )
        .unwrap();
        let out = local("sh").args(["-c", STATES]).output().unwrap();
        let got = parse_states(&String::from_utf8_lossy(&out.stdout));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["state"], "idle");
        let out = local("sh")
            .args(["-c", ENSURE, "sh", "abc99999"])
            .output()
            .unwrap();
        let path = String::from_utf8_lossy(&out.stdout).to_string();
        assert!(
            path.ends_with("/.sheepy/agents/abc99999/events.jsonl"),
            "{path}"
        );
        assert!(
            std::path::Path::new(&path).exists(),
            "made before the helper starts"
        );
    }
}
