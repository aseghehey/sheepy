//! The agents' own settings files, on any machine Sheepy reaches: Claude
//! Code's ~/.claude/settings.json and Codex's ~/.codex/config.toml. Read as
//! text; written only after checking they still parse (a broken config would
//! stop the agent from starting), with a backup beside the file, and swapped
//! in whole.

use crate::hc;
use serde_json::{Value, json};

/// The file for an agent, from the home folder.
fn file_of(agent: &str) -> Result<&'static str, String> {
    match agent {
        "claude" => Ok(".claude/settings.json"),
        "codex" => Ok(".codex/config.toml"),
        other => Err(format!("Sheepy doesn't edit {other}'s settings")),
    }
}

/// Whether `text` is a valid settings file for `agent`: an error to show if not.
pub fn check(agent: &str, text: &str) -> Result<(), String> {
    match agent {
        "claude" => {
            if text.trim().is_empty() {
                return Ok(());
            }
            match serde_json::from_str::<Value>(text) {
                Ok(Value::Object(_)) => Ok(()),
                Ok(_) => Err("settings.json has to be a JSON object ({ … })".into()),
                Err(e) => Err(format!("not valid JSON: {e}")),
            }
        }
        "codex" => text.parse::<toml::Table>().map(|_| ()).map_err(|e| {
            format!(
                "not valid TOML: {}",
                e.to_string().lines().next().unwrap_or("").trim()
            )
        }),
        other => Err(format!("Sheepy doesn't edit {other}'s settings")),
    }
}

/// Reads the file: { path, text, exists }.
pub async fn read(machine: Option<&str>, agent: &str) -> Result<Value, String> {
    let rel = file_of(agent)?;
    let script = r#"f="$HOME/$1"; printf '%s\n' "$f"; if [ -f "$f" ]; then echo yes; cat "$f"; else echo no; fi"#;
    let out = hc::sh(machine, script, &[rel], 30).await?;
    if out.code != 0 {
        return Err(out.stderr.trim().to_string());
    }
    let mut lines = out.stdout.splitn(3, '\n');
    let path = lines.next().unwrap_or("").to_string();
    let exists = lines.next() == Some("yes");
    let text = lines.next().unwrap_or("").to_string();
    Ok(json!({ "path": path, "text": text, "exists": exists }))
}

/// Writes $1 (from home) with the new text, from $2 (here) or stdin
/// (another machine): the old file kept as <file>.sheepy-backup, its mode
/// kept, the new one swapped in whole.
const WRITE: &str = r#"f="$HOME/$1"; mkdir -p "$(dirname "$f")" || exit 1
[ -f "$f" ] && cp -p "$f" "$f.sheepy-backup"
t="$f.sheepy-new"
if [ "$#" -ge 2 ]; then printf '%s' "$2" > "$t"; else cat > "$t"; fi || exit 1
[ -f "$f" ] && chmod "$(stat -f %Lp "$f" 2>/dev/null || stat -c %a "$f")" "$t" 2>/dev/null
mv -f "$t" "$f" && echo "$f""#;

/// Writes the file after checking it, keeping the old one as
/// <file>.sheepy-backup (the last one only).
pub async fn write(machine: Option<&str>, agent: &str, text: &str) -> Result<String, String> {
    check(agent, text)?;
    let rel = file_of(agent)?;
    let script = WRITE;
    let written = match machine {
        None => {
            let out = hc::sh(None, script, &[rel, text], 30).await?;
            if out.code != 0 {
                return Err(format!("couldn't save it: {}", out.stderr.trim()));
            }
            out.stdout.trim().to_string()
        }
        Some(m) => {
            let code =
                hc::exec_with_input(m, &["sh", "-c", script, "sh", rel], text.as_bytes(), 30)
                    .await?;
            if code != 0 {
                return Err(format!("couldn't save it on {m}"));
            }
            format!("~/{rel}")
        }
    };
    log::info!(
        "saved {agent} settings on {}: {written}",
        machine.unwrap_or("this computer")
    );
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_are_checked_before_saving() {
        assert!(
            check(
                "claude",
                r#"{"model": "opus", "permissions": {"defaultMode": "plan"}}"#
            )
            .is_ok()
        );
        assert!(check("claude", "").is_ok(), "an empty file is no settings");
        assert!(
            check("claude", r#"{"model": "opus",}"#)
                .unwrap_err()
                .starts_with("not valid JSON")
        );
        assert!(check("claude", "[1, 2]").unwrap_err().contains("object"));
        assert!(
            check(
                "codex",
                "model = \"openai.gpt-5.6-sol\"\n[model_providers.x]\nname = \"x\"\n"
            )
            .is_ok()
        );
        assert!(
            check("codex", "model = openai\n")
                .unwrap_err()
                .starts_with("not valid TOML")
        );
        assert!(check("kiro", "{}").is_err());
    }

    #[tokio::test]
    async fn saving_keeps_a_backup_and_refuses_what_wouldnt_parse() {
        let home = std::env::temp_dir().join(format!("sheepy-settings-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(home.join(".codex/config.toml"), "model = \"a\"\n").unwrap();
        let script = |inner: &str| format!("HOME='{}'; export HOME; {inner}", home.display());
        let w = WRITE;
        let out = hc::sh(
            None,
            &script(w),
            &[".codex/config.toml", "model = \"b\"\n"],
            10,
        )
        .await
        .unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml")).unwrap(),
            "model = \"b\"\n"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".codex/config.toml.sheepy-backup")).unwrap(),
            "model = \"a\"\n"
        );
        assert!(!home.join(".codex/config.toml.sheepy-new").exists());
        // What wouldn't parse never reaches the file.
        assert!(write(None, "codex", "model = \n").await.is_err());
        let _ = std::fs::remove_dir_all(&home);
    }
}
