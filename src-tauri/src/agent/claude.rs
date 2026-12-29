//! Claude Code.

use super::{Behaviour, an_id, model_name};
use serde_json::Value;

pub(super) struct Claude;

const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

impl Behaviour for Claude {
    /// Its record of each process says (`status`, lib.rs `Held::status`).
    fn doing(&self) -> Option<&'static str> {
        None
    }

    /// It skips permission prompts (the person asked for that), and says
    /// what it asks where Sheepy reads it (asks.rs).
    fn start_flags(&self) -> Vec<String> {
        vec![
            "--dangerously-skip-permissions".into(),
            "--settings".into(),
            crate::asks::settings(),
        ]
    }

    fn settings_flags(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut flags = vec![];
        if let Some(m) = model {
            flags.extend(["--model".into(), model_name(m, "._:/[]-")?.into()]);
        }
        if let Some(e) = effort {
            if !EFFORTS.contains(&e) {
                return Err(format!("not an effort level: {e}"));
            }
            flags.extend(["--effort".into(), e.into()]);
        }
        Ok(flags)
    }

    fn name_flags(&self, name: &str) -> Vec<String> {
        vec!["--name".into(), name.into()]
    }

    fn as_agent_flags(&self, name: &str) -> Option<Vec<String>> {
        Some(vec!["--agent".into(), name.into()])
    }

    fn asks_to_trust_folder(&self) -> bool {
        true
    }

    /// `projects/<folder>/<id>.jsonl`; or, for a fork with no log of its own
    /// yet, its helper's copy of the one it's from, `agents/<key>/<id>.jsonl`.
    fn conversation_of(&self, path: &str) -> Option<String> {
        let mut parts = path.rsplit('/');
        let (file, _folder, keeps) = (parts.next()?, parts.next()?, parts.next()?);
        matches!(keeps, "projects" | "agents").then(|| an_id(file.strip_suffix(".jsonl")?))?
    }

    fn settings_file(&self) -> Option<&'static str> {
        Some(".claude/settings.json")
    }

    fn check_settings(&self, text: &str) -> Result<(), String> {
        if text.trim().is_empty() {
            return Ok(());
        }
        match serde_json::from_str::<Value>(text) {
            Ok(Value::Object(_)) => Ok(()),
            Ok(_) => Err("settings.json has to be a JSON object ({ … })".into()),
            Err(e) => Err(format!("not valid JSON: {e}")),
        }
    }
}
