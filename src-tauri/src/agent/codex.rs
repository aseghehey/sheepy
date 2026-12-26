//! Codex. Which conversations a Codex process has loaded, and its shared
//! background server, are told by the look for copies (lib.rs `RESUMERS`).

use super::{Behaviour, an_id, file_name, model_name};

pub(super) struct Codex;

const EFFORTS: [&str; 7] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/// The dash-separated parts of a conversation's id (a UUID).
const ID_PARTS: usize = 5;

/// The last turn event in the newest log of Codex conversation $1
/// (rollout-<time>-<id>.jsonl, or after an edited prompt
/// rollout-<time>-<id>_<rollout>.jsonl: codex-rs
/// rollout/src/rollout_file_name.rs): task_started, task_complete or
/// turn_aborted (protocol/src/protocol.rs EventMsg), as the window's log
/// reader reads them; nothing when it has none, or no log.
const DOING: &str = r#"f=$(ls -t "$HOME"/.codex/sessions/*/*/*/rollout-*-"$1".jsonl "$HOME"/.codex/sessions/*/*/*/rollout-*-"$1"_*.jsonl 2>/dev/null | sed -n 1p)
[ -n "$f" ] || exit 0
grep -o -E '"type":"(task_started|task_complete|turn_aborted)"' "$f" | sed -n '$s/.*:"task_started"/busy/p'"#;

impl Behaviour for Codex {
    /// `-m`, and a config override for the reasoning effort.
    fn settings_flags(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut flags = vec![];
        if let Some(m) = model {
            flags.extend(["-m".into(), model_name(m, "._:/-")?.into()]);
        }
        if let Some(e) = effort {
            if !EFFORTS.contains(&e) {
                return Err(format!("not a Codex reasoning effort: {e}"));
            }
            flags.extend(["-c".into(), format!("model_reasoning_effort={e}")]);
        }
        Ok(flags)
    }

    /// `rollout-<time>-<id>.jsonl`, or after an edited prompt
    /// `rollout-<time>-<id>_<rollout>.jsonl`, under ~/.codex/sessions.
    fn conversation_of(&self, path: &str) -> Option<String> {
        let name = file_name(path);
        if !path.contains("/.codex/") && !name.starts_with("rollout-") {
            return None;
        }
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        let stem = stem.split_once('_').map_or(stem, |(stem, _)| stem);
        let parts: Vec<&str> = stem.split('-').collect();
        let id = parts.len().checked_sub(ID_PARTS).filter(|&at| at > 0)?;
        an_id(&parts[id..].join("-"))
    }

    /// `codex`, and a platform's own build of it (`codex-x86_64-…`).
    fn is_program(&self, name: &str, _known: &[String]) -> bool {
        name.starts_with("codex")
    }

    fn doing(&self) -> Option<&'static str> {
        Some(DOING)
    }

    fn settings_file(&self) -> Option<&'static str> {
        Some(".codex/config.toml")
    }

    fn check_settings(&self, text: &str) -> Result<(), String> {
        text.parse::<toml::Table>().map(|_| ()).map_err(|e| {
            format!(
                "not valid TOML: {}",
                e.to_string().lines().next().unwrap_or("").trim()
            )
        })
    }
}
