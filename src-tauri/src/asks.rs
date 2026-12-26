//! What Claude Code asks permission for, in Claude Code's own words. Sessions
//! Sheepy starts get a PermissionRequest hook that files each request (the
//! tool and its exact input) under ~/.sheepy/asks/<session>.jsonl on the
//! machine the session runs on. The window shows a permission prompt from
//! that instead of reading the command back off the terminal's screen, where
//! long commands come wrapped and framed.
//!
//! The hook decides nothing: it prints nothing and always exits 0, so Claude
//! Code asks exactly as it would without it, and the answer is still a key
//! press on the terminal.

use crate::hc;
use serde_json::{Value, json};

/// The hook. The session comes from the request's first field (Claude Code
/// sends `session_id` first), else from the session's environment; only
/// letters, digits and dashes, so it can't name another path. A file keeps
/// the last 20 requests; private to the user (umask 077).
pub const HOOK: &str = r#"umask 077
in=$(cat | tr '\n' ' ')
id=$(printf '%s' "$in" | sed -n 's/^[[:space:]]*{[[:space:]]*"session_id"[[:space:]]*:[[:space:]]*"\([0-9A-Za-z-]*\)".*/\1/p')
[ -n "$id" ] || id=$(printf '%s' "${CLAUDE_CODE_SESSION_ID:-}" | tr -cd '0-9A-Za-z-')
[ -n "$id" ] || exit 0
d="$HOME/.sheepy/asks"
mkdir -p "$d" 2>/dev/null || exit 0
f="$d/$id.jsonl"
printf '%s\n' "$in" >> "$f" 2>/dev/null
tail -n 20 "$f" > "$f.$$" 2>/dev/null && mv "$f.$$" "$f" 2>/dev/null
rm -f "$f.$$" 2>/dev/null
exit 0"#;

/// `--settings` for a Claude Code session Sheepy starts: the hook, on every
/// tool. It adds to the person's own settings and hooks; it replaces none.
pub fn settings() -> String {
    json!({ "hooks": { "PermissionRequest": [
        { "hooks": [{ "type": "command", "command": HOOK, "timeout": 5 }] }
    ] } })
    .to_string()
}

/// A session id as Claude Code makes them, and nothing that could be a path.
pub fn valid_session(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

const READ: &str = r#"cat "$HOME/.sheepy/asks/$1.jsonl" 2>/dev/null; exit 0"#;

/// The requests filed for `session` on `machine`, oldest first: each its tool
/// and input, `{ tool, input }`.
pub async fn read(machine: Option<&str>, session: &str) -> Result<Vec<Value>, String> {
    if !valid_session(session) {
        return Err(format!("not a session id: {session}"));
    }
    hc::mark_read(READ);
    let argv: Vec<String> = ["sh", "-c", READ, "sh", session].map(String::from).to_vec();
    let out = hc::exec(machine, &argv, 15).await?;
    Ok(parse(&out.stdout))
}

/// One request per line; lines that aren't one are skipped.
pub fn parse(text: &str) -> Vec<Value> {
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .filter_map(|v| {
            let tool = v.get("tool_name")?.as_str()?.to_string();
            Some(json!({ "tool": tool, "input": v.get("tool_input").cloned().unwrap_or(Value::Null) }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::Stdio;

    /// The hook run in the fake home, as Claude Code runs it.
    fn hook(stdin: &str, env_session: Option<&str>) -> (i32, String) {
        let mut cmd = crate::hc::fake::command("sh");
        cmd.args(["-c", HOOK]);
        if let Some(s) = env_session {
            cmd.env("CLAUDE_CODE_SESSION_ID", s);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        )
    }

    const REQ: &str = r#"{"session_id":"6a6d8ac6-009a-430d-bd94-aa7632dcbd1f","hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"for spec in a:1; do f=${spec%%:*}; echo \"$f\"; done","description":"Loop"},"permission_suggestions":[]}"#;

    #[test]
    fn the_hook_files_the_request_and_decides_nothing() {
        let h = crate::hc::fake::Home::new();
        let (code, said) = hook(REQ, None);
        assert_eq!((code, said.as_str()), (0, ""));
        let text = std::fs::read_to_string(
            h.join(".sheepy/asks/6a6d8ac6-009a-430d-bd94-aa7632dcbd1f.jsonl"),
        )
        .unwrap();
        let got = parse(&text);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["tool"], "Bash");
        assert_eq!(
            got[0]["input"]["command"],
            "for spec in a:1; do f=${spec%%:*}; echo \"$f\"; done"
        );
    }

    #[test]
    fn the_hook_keeps_a_pretty_printed_request_on_one_line_and_only_the_last_20() {
        let h = crate::hc::fake::Home::new();
        let pretty = REQ.replace(",\"", ",\n  \"");
        for _ in 0..25 {
            hook(&pretty, None);
        }
        let text = std::fs::read_to_string(
            h.join(".sheepy/asks/6a6d8ac6-009a-430d-bd94-aa7632dcbd1f.jsonl"),
        )
        .unwrap();
        assert_eq!(text.lines().count(), 20);
        assert_eq!(parse(&text).len(), 20);
    }

    #[test]
    fn the_hook_falls_back_to_the_environment_and_never_writes_outside_its_folder() {
        let h = crate::hc::fake::Home::new();
        let odd = REQ.replace("6a6d8ac6-009a-430d-bd94-aa7632dcbd1f", "../../escape");
        hook(&odd, None);
        assert!(
            !h.join(".sheepy/asks").exists()
                || std::fs::read_dir(h.join(".sheepy/asks")).unwrap().count() == 0
        );
        assert!(!h.join("escape.jsonl").exists());
        hook(&odd, Some("../abc-123/x"));
        assert!(h.join(".sheepy/asks/abc-123x.jsonl").exists());
    }

    #[test]
    fn settings_carry_the_hook_for_every_tool() {
        let v: Value = serde_json::from_str(&settings()).unwrap();
        let entry = &v["hooks"]["PermissionRequest"][0];
        assert!(entry.get("matcher").is_none());
        assert_eq!(entry["hooks"][0]["command"], HOOK);
    }

    #[test]
    fn session_ids_are_checked() {
        assert!(valid_session("6a6d8ac6-009a-430d-bd94-aa7632dcbd1f"));
        assert!(!valid_session("../etc/passwd"));
        assert!(!valid_session("short"));
        assert!(!valid_session("6a6d8ac6 009a"));
    }

    #[tokio::test]
    async fn requests_are_read_from_the_sessions_machine() {
        let herdr = crate::hc::fake::Herdr::machine("");
        let h = herdr.home();
        let id = "6a6d8ac6-009a-430d-bd94-aa7632dcbd1f";
        std::fs::create_dir_all(h.join(".sheepy/asks")).unwrap();
        std::fs::write(
            h.join(format!(".sheepy/asks/{id}.jsonl")),
            format!("{REQ}\nnot a request\n"),
        )
        .unwrap();
        assert_eq!(
            read(Some("vps"), id).await.unwrap(),
            vec![json!({
                "tool": "Bash",
                "input": {
                    "command": "for spec in a:1; do f=${spec%%:*}; echo \"$f\"; done",
                    "description": "Loop"
                }
            })]
        );
        let none = "0b1c2d3e-0000-4000-8000-000000000000";
        assert_eq!(read(Some("vps"), none).await.unwrap(), Vec::<Value>::new());
        let call = |id: &str| {
            [
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "15",
                "--",
                "sh",
                "-c",
                READ,
                "sh",
                id,
            ]
            .map(String::from)
        };
        assert_eq!(herdr.calls(), [call(id), call(none)]);
        assert_eq!(
            read(Some("vps"), "../x/y").await.unwrap_err(),
            "not a session id: ../x/y"
        );
        assert_eq!(herdr.calls().len(), 2, "a bad id runs nothing");
    }

    #[test]
    fn parse_skips_what_isnt_a_request() {
        let got = parse(&format!(
            "garbage\n{REQ}\n{{\"no_tool\":1}}\n{{\"tool_name\":\"Read\"}}\n"
        ));
        assert_eq!(got.len(), 2);
        assert_eq!(got[0]["tool"], "Bash");
        assert_eq!(
            got[1],
            json!({ "tool": "Read", "input": null }),
            "no input: null"
        );
    }
}
