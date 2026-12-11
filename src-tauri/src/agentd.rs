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

/// The helper, run with `python3 -c`: always the one this Sheepy came with.
pub const HELPER: &str = include_str!("sheepy_agent.py");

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
/// terminal's folder, resuming `resume` when given.
pub fn helper_argv(
    key: &str,
    agent: &str,
    program: &str,
    resume: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    name: Option<&str>,
) -> Vec<String> {
    let mut argv: Vec<String> = vec![
        "python3".into(),
        "-c".into(),
        HELPER.into(),
        format!("~/.sheepy/agents/{key}"),
        agent.into(),
        ".".into(),
        program.into(),
    ];
    for (flag, value) in [
        ("--resume", resume),
        ("--model", model),
        ("--effort", effort),
        ("--name", name),
    ] {
        if let Some(v) = value
            .map(str::trim)
            .filter(|v| !v.is_empty() && *v != "default")
        {
            argv.extend([flag.to_string(), v.to_string()]);
        }
    }
    argv
}

// A command into the inbox, written whole before it's named .json, so the
// helper never reads half of one.
const SEND: &str = r#"d="$HOME/.sheepy/agents/$1/inbox"; mkdir -p "$d" && cat > "$d/.$2" && mv "$d/.$2" "$d/$2.json""#;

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

/// Gives the helper of `key` on `machine` a command (send, answer,
/// interrupt, model, effort, mode, stop).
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
            hc::exec_with_input(
                m,
                &["sh", "-c", SEND, "sh", key, &name],
                input.as_bytes(),
                30,
            )
            .await?
        }
        None => {
            use tokio::io::AsyncWriteExt;
            let mut child = tokio::process::Command::new("sh")
                .args(["-c", SEND, "sh", key, &name])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())?;
            let mut stdin = child.stdin.take().ok_or("no stdin")?;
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
const STATES: &str = r#"for f in "$HOME"/.sheepy/agents/*/state; do [ -f "$f" ] || continue; k=${f%/state}; printf '%s\t' "${k##*/}"; tr -d '\n' < "$f"; echo; done"#;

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
const ENSURE: &str = r#"d="$HOME/.sheepy/agents/$1"; mkdir -p "$d" && touch "$d/events.jsonl" && printf '%s' "$d/events.jsonl""#;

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
/// it to say so. The conversation stays in the agent's log.
pub async fn stop(machine: Option<&str>, key: &str) -> Result<(), String> {
    command(machine, key, &serde_json::json!({ "c": "stop" })).await?;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let all = states(machine).await.unwrap_or_default();
        let gone = all
            .iter()
            .find(|s| s.get("key").and_then(Value::as_str) == Some(key))
            .is_none_or(|s| s.get("state").and_then(Value::as_str) == Some("exited"));
        if gone {
            return Ok(());
        }
    }
    Err("the session didn't stop in 20 s".into())
}

// Removes the folders of helpers that ended: not among the keys still
// running ($@), and stopped or not heard from in an hour.
const CLEAN: &str = r#"now=$(date +%s); for d in "$HOME"/.sheepy/agents/*/; do [ -d "$d" ] || continue; k=${d%/}; k=${k##*/}; keep=0; for a in "$@"; do [ "$a" = "$k" ] && keep=1; done; [ $keep = 1 ] && continue; s="$d/state"; if [ ! -f "$s" ] || grep -q '"state": "exited"' "$s" || [ $(( now - $(date -r "$s" +%s 2>/dev/null || stat -c %Y "$s" 2>/dev/null || echo $now) )) -gt 3600 ]; then rm -rf -- "$d" && echo "$k"; fi; done"#;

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

/// Waits up to `secs` for the helper of `key` to take messages. An error
/// when it stopped (no agent there, say) or didn't get going: the session
/// then starts in a terminal instead.
pub async fn wait_ready(machine: Option<&str>, key: &str, secs: u64) -> Result<(), String> {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while std::time::Instant::now() < until {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let all = states(machine).await.unwrap_or_default();
        let state = all
            .iter()
            .find(|s| s.get("key").and_then(Value::as_str) == Some(key))
            .and_then(|s| s.get("state").and_then(Value::as_str).map(String::from));
        match state.as_deref() {
            Some("idle" | "working" | "waiting") => return Ok(()),
            Some("exited") => return Err("the chat stopped as it started".into()),
            _ => {}
        }
    }
    Err(format!("the chat didn't start in {secs} s"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::{Command, Stdio};

    /// Ended helpers' folders go (stopped, or silent an hour); a running
    /// one's stays, whatever its state says.
    #[test]
    fn ended_helpers_folders_are_cleared() {
        let home = std::env::temp_dir().join(format!("sheepy-clean-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        for (k, state) in [
            ("aaaa0001", "exited"),
            ("aaaa0002", "idle"),
            ("aaaa0003", "exited"),
        ] {
            let d = home.join(".sheepy/agents").join(k);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("state"), format!("{{\"state\": \"{state}\"}}")).unwrap();
        }
        let out = Command::new("sh")
            .args(["-c", CLEAN, "sh", "aaaa0003"])
            .env("HOME", &home)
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
        let _ = std::fs::remove_dir_all(&home);
    }

    /// The helper writes any event, whatever its fields are called (Codex's
    /// asks have a "kind"), and its state with its version.
    #[test]
    fn the_helper_writes_events_whatever_their_fields() {
        let dir = std::env::temp_dir().join(format!("sheepy-helper-emit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let call = "import sys\ng={'__name__':'h'}\nexec(sys.argv[1],g)\nh=g['Helper'](sys.argv[2],'codex')\nh.emit('ask',id=7,kind='item/commandExecution/requestApproval',t2=1)\nh.set(state='idle')";
        let out = Command::new("python3")
            .args(["-c", call, HELPER, dir.to_str().unwrap()])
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
        let _ = std::fs::remove_dir_all(&dir);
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
            Some("Brie Otter"),
        );
        assert_eq!(&argv[..2], &["python3", "-c"]);
        assert_eq!(argv[2], HELPER);
        assert_eq!(
            &argv[3..],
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
        );
        assert_eq!(none.len(), 7);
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
        let home = std::env::temp_dir().join(format!("sheepy-agentd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let mut child = Command::new("sh")
            .args(["-c", SEND, "sh", "abc12345", "000000000000001-000000"])
            .env("HOME", &home)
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
        let out = Command::new("sh")
            .args(["-c", STATES])
            .env("HOME", &home)
            .output()
            .unwrap();
        let got = parse_states(&String::from_utf8_lossy(&out.stdout));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["state"], "idle");
        let out = Command::new("sh")
            .args(["-c", ENSURE, "sh", "abc99999"])
            .env("HOME", &home)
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
        let _ = std::fs::remove_dir_all(&home);
    }
}
