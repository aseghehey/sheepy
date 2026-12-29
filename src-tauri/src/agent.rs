//! The coding agents Sheepy runs, and what each does its own way.
//!
//! What's plain data (its name, its program, how it's quit and resumed) is
//! in src/lib/agents.json, which the window reads too. What takes code is
//! `Behaviour`, which each agent fulfils in its own file (agent/<agent>.rs);
//! the rest of Sheepy asks an `Agent`, and never which one it is.
//! docs/agents.md says how to add one.

mod claude;
mod codex;
mod kiro;

use serde::Deserialize;
use std::collections::HashMap;
use std::sync::LazyLock;

pub(crate) use kiro::{kiro_chains, kiro_leases};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Agent {
    Claude,
    Codex,
    Kiro,
}

/// What src/lib/agents.json says of an agent. Its other keys are the
/// window's (src/lib/agents.js).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct About {
    label: String,
    program: String,
    /// What its process is called, where that's not only its program's name.
    process_names: Vec<String>,
    quit: String,
    /// The arguments that go on with a conversation; `{session}` is its id.
    resume: Vec<String>,
}

static ABOUT: LazyLock<HashMap<String, About>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/lib/agents.json"))
        .expect("src/lib/agents.json is checked by the tests")
});

/// What an agent does its own way. What has a default here is what an agent
/// that says nothing of it does.
trait Behaviour: Sync {
    /// The flags it always starts with, after its program.
    fn start_flags(&self) -> Vec<String> {
        vec![]
    }

    /// Its flags for a new session's `model` and reasoning `effort`, when
    /// chosen (`chosen`). Only values it could take, else why not.
    fn settings_flags(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<Vec<String>, String>;

    /// Its flags for a new session's name, when it takes one at start.
    fn name_flags(&self, _name: &str) -> Vec<String> {
        vec![]
    }

    /// Its flags to run as one of its own agents, `name` (one
    /// `agentd::valid_agent_name` takes), for an agent that has them; None
    /// for one that hasn't.
    fn as_agent_flags(&self, _name: &str) -> Option<Vec<String>> {
        None
    }

    /// The flags that have it run any tool without asking, where that's not
    /// how it always starts (`trusts_all`).
    fn trust_flags(&self) -> Vec<String> {
        vec![]
    }

    /// Whether it asks to trust a new session's folder as it starts in a
    /// terminal, which Sheepy answers (`trust_folder`).
    fn asks_to_trust_folder(&self) -> bool {
        false
    }

    /// The conversation whose log is at `path`, when it's one of its logs.
    fn conversation_of(&self, path: &str) -> Option<String>;

    /// The flags before its resume's (`About::resume`) that conversation
    /// `session` goes on with: the engine that keeps it, for an agent with
    /// more than one.
    fn engine_flags(&self, _session: &str) -> Vec<String> {
        vec![]
    }

    /// Why conversation `session` can't be forked, where it can't.
    fn cant_fork(&self, _session: &str) -> Option<&'static str> {
        None
    }

    /// Whether a program called `name` (lowercase, no folder or `.js`) is
    /// this agent, whichever build of it.
    fn is_program(&self, name: &str, known: &[String]) -> bool {
        known.iter().any(|k| k == name)
    }

    /// For an agent whose processes don't record what they're doing: a
    /// shell script that prints what its conversation `$1` is doing by its
    /// log's end, `busy` or `waiting` (for the person), or nothing for idle.
    /// None for one whose process records it, as the look reads it
    /// (`Held::status`: Claude Code's). No default: a move to the chat ends
    /// a copy only while it's idle, so each agent says how that's told.
    fn doing(&self) -> Option<&'static str>;

    /// Whether its command line `args` tells it to run any tool without
    /// asking, for an agent that keeps no such choice with the conversation:
    /// a move to the chat then carries it over.
    fn trusts_all(&self, _args: &[&str]) -> bool {
        false
    }

    /// The scripts a JavaScript runtime runs for it as processes of its own
    /// below its program, by file name (Kiro's engine): it's quitting while
    /// they are, and they're never ended outright (lib.rs `STOP`'s `selves`).
    fn own_scripts(&self) -> &'static [&'static str] {
        &[]
    }

    /// Its settings file, from the home folder, when Sheepy edits it.
    fn settings_file(&self) -> Option<&'static str> {
        None
    }

    /// Whether `text` is a valid settings file; else why not.
    fn check_settings(&self, _text: &str) -> Result<(), String> {
        Ok(())
    }
}

impl Agent {
    pub(crate) const ALL: [Agent; 3] = [Agent::Claude, Agent::Codex, Agent::Kiro];

    /// The agent named `name`, as the window and records name them; Claude
    /// Code when none is named.
    pub(crate) fn parse(name: Option<&str>) -> Result<Agent, String> {
        let name = match name.map(str::trim).unwrap_or("") {
            "" => Agent::Claude.id(),
            name => name,
        };
        Self::ALL
            .into_iter()
            .find(|a| a.id() == name)
            .ok_or_else(|| format!("Sheepy doesn't start {name} sessions"))
    }

    /// Its name in records, labels and the helper's arguments.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Codex => "codex",
            Agent::Kiro => "kiro",
        }
    }

    fn behaviour(self) -> &'static dyn Behaviour {
        match self {
            Agent::Claude => &claude::Claude,
            Agent::Codex => &codex::Codex,
            Agent::Kiro => &kiro::Kiro,
        }
    }

    fn about(self) -> &'static About {
        &ABOUT[self.id()]
    }

    /// Its command, looked for on a machine's PATH.
    pub(crate) fn program(self) -> &'static str {
        &self.about().program
    }

    /// Its name, as the person knows it.
    pub(crate) fn name(self) -> &'static str {
        &self.about().label
    }

    /// What the person types in it to quit it.
    pub(crate) fn quit(self) -> &'static str {
        &self.about().quit
    }

    /// The arguments that go on with conversation `session`.
    pub(crate) fn resume_args(self, session: &str) -> Vec<String> {
        let args = self.about().resume.iter();
        let args = args.map(|a| a.replace("{session}", session));
        self.behaviour()
            .engine_flags(session)
            .into_iter()
            .chain(args)
            .collect()
    }

    /// Why conversation `session` can't be forked, where it can't.
    pub(crate) fn cant_fork(self, session: &str) -> Option<&'static str> {
        self.behaviour().cant_fork(session)
    }

    /// Which agent wrote the log at `path`, and its conversation's id: each
    /// of `ALL` asked, Claude Code last, as its logs are told only by their
    /// folder's not being another's.
    pub(crate) fn of_log(path: &str) -> Option<(Agent, String)> {
        Self::ALL
            .into_iter()
            .filter(|&a| a != Agent::Claude)
            .chain([Agent::Claude])
            .find_map(|a| Some((a, a.behaviour().conversation_of(path)?)))
    }

    /// The agent whose own program is called `name` (lowercase, without its
    /// folder or a `.js`).
    pub(crate) fn of_program(name: &str) -> Option<Agent> {
        Self::ALL.into_iter().find(|a| a.is_program(name))
    }

    /// What its process is called (agents.json's `processNames`).
    #[cfg(test)]
    pub(crate) fn process_names(self) -> &'static [String] {
        &self.about().process_names
    }

    pub(crate) fn is_program(self, name: &str) -> bool {
        self.behaviour()
            .is_program(name, &self.about().process_names)
    }

    pub(crate) fn start_flags(self) -> Vec<String> {
        self.behaviour().start_flags()
    }

    pub(crate) fn settings_flags(
        self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<Vec<String>, String> {
        self.behaviour()
            .settings_flags(chosen(model), chosen(effort))
    }

    pub(crate) fn name_flags(self, name: &str) -> Vec<String> {
        self.behaviour().name_flags(name)
    }

    /// Whether it has agents of its own to run as (Claude Code's `--agent`).
    pub(crate) fn has_agents(self) -> bool {
        self.behaviour().as_agent_flags("agent").is_some()
    }

    /// Whether it runs as an agent of its own called `name`: it has agents
    /// (Claude Code's `--agent`), and `name` is one Sheepy passes on.
    pub(crate) fn takes_agent(self, name: &str) -> bool {
        crate::agentd::valid_agent_name(name) && self.behaviour().as_agent_flags(name).is_some()
    }

    /// Its flags to run as its agent `name`; none where it doesn't take it
    /// (`takes_agent`).
    pub(crate) fn as_agent_flags(self, name: &str) -> Vec<String> {
        if !crate::agentd::valid_agent_name(name) {
            return vec![];
        }
        self.behaviour().as_agent_flags(name).unwrap_or_default()
    }

    pub(crate) fn trust_flags(self) -> Vec<String> {
        self.behaviour().trust_flags()
    }

    pub(crate) fn asks_to_trust_folder(self) -> bool {
        self.behaviour().asks_to_trust_folder()
    }

    pub(crate) fn doing(self) -> Option<&'static str> {
        self.behaviour().doing()
    }

    pub(crate) fn trusts_all(self, args: &[&str]) -> bool {
        self.behaviour().trusts_all(args)
    }

    pub(crate) fn own_scripts(self) -> &'static [&'static str] {
        self.behaviour().own_scripts()
    }

    pub(crate) fn settings_file(self) -> Result<&'static str, String> {
        self.behaviour()
            .settings_file()
            .ok_or_else(|| format!("Sheepy doesn't edit {}'s settings", self.name()))
    }

    pub(crate) fn check_settings(self, text: &str) -> Result<(), String> {
        self.behaviour().check_settings(text)
    }
}

/// A model or effort the person chose: not blank, nor "default".
fn chosen(value: Option<&str>) -> Option<&str> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty() && *v != "default")
}

/// `model`, when it can be a model's name: letters, digits and `punctuation`,
/// and not something a program takes for an option.
fn model_name<'a>(model: &'a str, punctuation: &str) -> Result<&'a str, String> {
    let ok = model.len() <= 80
        && !model.starts_with('-')
        && model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || punctuation.contains(c));
    ok.then_some(model)
        .ok_or_else(|| format!("not a model name: {model}"))
}

/// The end of the path `log`, after its last `/`.
fn file_name(log: &str) -> &str {
    log.rsplit('/').next().unwrap_or(log)
}

/// `id`, when it can be a conversation's id (`crate::valid_session_id`).
fn an_id(id: &str) -> Option<String> {
    crate::valid_session_id(id).then(|| id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What every agent has to fulfil, whichever it is.
    #[test]
    fn every_agent_fulfils_the_same_behaviours() {
        assert_eq!(ABOUT.len(), Agent::ALL.len(), "one entry an agent");
        let id = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
        for agent in Agent::ALL {
            let name = agent.id();
            assert_eq!(Agent::parse(Some(name)), Ok(agent));
            assert_eq!(Agent::of_program(agent.program()), Some(agent), "{name}");
            for process in &agent.about().process_names {
                assert_eq!(Agent::of_program(process), Some(agent), "{process}");
            }
            assert!(agent.quit().starts_with('/'), "{name}");
            let resume = agent.resume_args(id);
            assert_eq!(resume.last().map(String::as_str), Some(id), "{name}");
            let words: Vec<&str> = resume.iter().map(String::as_str).collect();
            assert!(
                crate::resumes(&words, id),
                "{name}: its own resume is known as one"
            );
            assert_eq!(agent.settings_flags(None, None), Ok(vec![]), "{name}");
            assert_eq!(
                agent.settings_flags(Some(" default "), Some("")),
                Ok(vec![]),
                "{name}"
            );
            let flags = agent.settings_flags(Some("a-model.1"), Some("high"));
            let flags = flags.unwrap().join(" ");
            assert!(
                flags.contains("a-model.1") && flags.contains("high"),
                "{name}: {flags}"
            );
            for (model, effort) in [
                (Some("--x"), None),
                (Some("a b"), None),
                (Some("$(x)"), None),
                (None, Some("a lot")),
                (None, Some("-x")),
            ] {
                assert!(
                    agent.settings_flags(model, effort).is_err(),
                    "{name}: {model:?} {effort:?}"
                );
            }
        }
    }

    #[test]
    fn an_agent_is_found_by_its_name_and_claude_code_when_none_is_given() {
        assert_eq!(Agent::parse(None), Ok(Agent::Claude));
        assert_eq!(Agent::parse(Some(" ")), Ok(Agent::Claude));
        assert_eq!(
            Agent::parse(Some("aider")),
            Err("Sheepy doesn't start aider sessions".into())
        );
        assert_eq!(Agent::of_program("zsh"), None);
        assert_eq!(
            Agent::of_program("codex-x86_64-unknown-linux-musl"),
            Some(Agent::Codex)
        );
    }

    /// A log of `agent`'s, where it writes one: each agent needs a sample
    /// here, so one added to `ALL` is asked about by the test below.
    fn a_log_of(agent: Agent) -> &'static str {
        match agent {
            Agent::Claude => {
                "/home/me/.claude/projects/-srv/0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10.jsonl"
            }
            Agent::Codex => {
                "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10.jsonl"
            }
            Agent::Kiro => "/home/me/.kiro/sessions/0123456789abcdef/sess_0b0e7a52/messages.jsonl",
        }
    }

    /// Every agent's log is told as its own: restart and fork find the agent
    /// of a session by its log, and an agent `of_log` didn't ask would have
    /// neither.
    #[test]
    fn every_agents_log_is_told_as_its_own() {
        for agent in Agent::ALL {
            let found = Agent::of_log(a_log_of(agent)).map(|(a, _)| a);
            assert_eq!(found, Some(agent), "{}", a_log_of(agent));
        }
    }

    #[test]
    fn each_agents_logs_say_whose_they_are_and_which_conversation() {
        let of = |log: &str| Agent::of_log(log).map(|(a, id)| (a.id(), id));
        let id = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
        for (log, agent, found) in [
            (
                format!("/home/me/.claude/projects/-srv-shop/{id}.jsonl"),
                "claude",
                id.to_string(),
            ),
            (
                format!(
                    "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-{id}.jsonl"
                ),
                "codex",
                id.to_string(),
            ),
            // A fork's copy of its session's, until it has its own.
            (
                format!("/home/me/.sheepy/agents/k1/{id}.jsonl"),
                "claude",
                id.to_string(),
            ),
            // The log of an edited prompt: the conversation's id, then its own.
            (
                format!(
                    "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-{id}_11111111-2222-3333-4444-555555555555.jsonl"
                ),
                "codex",
                id.to_string(),
            ),
            (
                format!("/home/me/.kiro/sessions/0123456789abcdef/sess_{id}/messages.jsonl"),
                "kiro",
                format!("sess_{id}"),
            ),
        ] {
            assert_eq!(of(&log), Some((agent, found)), "{log}");
        }
        for log in [
            "",
            "/home/me/.codex/sessions/rollout-1.jsonl",
            "/home/me/.kiro/sessions/0123456789abcdef/../messages.jsonl",
            "/home/me/.claude/projects/-srv-shop/a b.jsonl",
        ] {
            assert_eq!(of(log), None, "{log}");
        }
        for log in [
            format!("/home/me/.kiro/sessions/0123456789abcdef/sess_{id}/session.json"),
            format!("/home/me/.kiro/sessions/0123456789abcdef/{id}/messages.jsonl"),
            format!("/home/me/.kiro/sessions/cli/{id}.json"),
            format!("/home/me/.kiro/sessions/cli/{id}.lock"),
            format!("/home/me/.kiro/other/cli/{id}.jsonl"),
            "/home/me/.kiro/sessions/cli/history.jsonl".into(),
            "/home/me/.kiro/sessions/cli/0b0e7a52-3f0c-4d0e-9f5e.jsonl".into(),
            format!("/home/me/.kiro/sessions/cli/sess_{id}.jsonl"),
        ] {
            let kiros = Agent::Kiro.behaviour().conversation_of(&log);
            assert_eq!(kiros, None, "{log}");
        }
    }

    /// Kiro's v2 engine keeps a session's log beside its other files, named
    /// by its id; Claude Code's are in a folder of their own.
    #[test]
    fn a_kiro_v2_log_is_kiros_not_claude_codes() {
        let id = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
        let log = format!("/home/me/.kiro/sessions/cli/{id}.jsonl");
        assert_eq!(
            Agent::of_log(&log).map(|(a, id)| (a.id(), id)),
            Some(("kiro", id.to_string()))
        );
        let claudes = format!("/home/me/.claude/projects/cli/{id}.jsonl");
        assert_eq!(Agent::of_log(&claudes).map(|(a, _)| a), Some(Agent::Claude));
    }

    /// A v2 session goes on with its own engine; a v3 one, as before, with
    /// kiro-cli's own choice. Only a v3 one is forked.
    #[test]
    fn a_kiro_session_goes_on_with_the_engine_that_keeps_it() {
        let v2 = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
        let v3 = format!("sess_{v2}");
        assert_eq!(Agent::Kiro.resume_args(v2), ["--v2", "--resume-id", v2]);
        assert_eq!(Agent::Kiro.resume_args(&v3), ["--resume-id", v3.as_str()]);
        assert_eq!(Agent::Claude.resume_args(v2), ["--resume", v2]);
        let why = Agent::Kiro.cant_fork(v2).unwrap();
        assert!(why.contains("v2") && why.contains("--v3"), "{why}");
        assert_eq!(Agent::Kiro.cant_fork(&v3), None);
        assert_eq!(Agent::Claude.cant_fork(v2), None);
        for id in [
            "",
            "0b0e7a52",
            "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f1g",
            "0b0e7a52_3f0c_4d0e_9f5e_2f6f0a4f6f10",
        ] {
            assert_eq!(Agent::Kiro.resume_args(id), ["--resume-id", id], "{id:?}");
        }
    }

    /// `kiro-cli --model x` is refused: only its `chat` takes them.
    #[test]
    fn kiro_is_started_by_the_command_that_takes_a_model_and_a_session() {
        assert_eq!(Agent::Kiro.start_flags(), ["chat"]);
        assert_eq!(
            Agent::Kiro.resume_args("sess_1"),
            ["--resume-id", "sess_1"],
            "what follows `chat`"
        );
    }

    /// Words of the message it was started with are no option: ps on macOS
    /// gives them one by one.
    #[test]
    fn a_kiro_told_to_run_anything_is_told_by_its_options_alone() {
        for (line, trusts) in [
            ("kiro-cli chat -a", true),
            ("kiro-cli chat --trust-all-tools why", true),
            ("kiro-cli chat --model m-1 --resume-id sess_1 -a", true),
            ("kiro-cli chat --agent=ops -a fix it", true),
            ("kiro-cli --v3 --agent ops chat -a", true),
            ("kiro-cli chat -ra", true),
            ("kiro-cli chat -r", false),
            ("kiro-cli chat chat -a", false),
            ("kiro-cli chat --agent-engine v2 -a", true),
            ("kiro-cli chat --mode spec -a", true),
            (
                "kiro-cli chat --v2 --resume-id 0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10 -a",
                true,
            ),
            ("kiro-cli --v2 chat -a", true),
            ("kiro-cli chat --agent-engine -a", false),
            ("kiro-cli acp -a", false),
            ("/bin/sh /home/me/bin/kiro-cli chat -a", true),
            ("/bin/sh -a /home/me/bin/kiro-cli chat", false),
            ("kiro-cli", false),
            ("kiro-cli chat", false),
            ("kiro-cli chat why does ls -a fail", false),
            ("kiro-cli chat --model -a", false),
            // Where its options end: `--`, and what it isn't known to take
            // (that may take a value), with v2's command lines among them.
            ("kiro-cli chat -- -a is what I typed", false),
            ("kiro-cli chat --v2 -- -a", false),
            (
                "kiro-cli chat --v2 --resume-id 0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10 -- -a",
                false,
            ),
            ("kiro-cli chat --new-thing -a", false),
            ("kiro-cli chat --v2 --new-thing=1 -a", false),
            ("kiro-cli chat --v2=yes -a", false),
            ("kiro-cli chat --trust-all-tools=false", false),
            ("kiro-cli chat -x -a", false),
            ("kiro-cli chat -fa", false),
            ("kiro-cli chat -w -a", false),
            ("kiro-cli chat -f json -a", true),
            ("kiro-cli chat -fjson -a", true),
            ("kiro-cli chat --v2 -a", true),
            ("kiro-cli chat --v3 -va", true),
            ("kiro-cli --v2 --resume chat --legacy-ui -a", true),
            ("kiro-cli chat --agent-engine=v2 --mode spec -a", true),
            ("kiro-cli chat --trust-tools= -a", true),
            ("kiro-cli chat - -a", false),
            ("kiro-cli chat --unknown -a", false),
            ("kiro-cli chat --unknown=1 -a", false),
            ("kiro-cli chat -xa", false),
            ("kiro-cli chat -ax", false),
            ("kiro-cli chat -ar", true),
            ("kiro-cli chat --model=m-1 -a", true),
            ("kiro-cli chat --no-interactive --resume -a", true),
        ] {
            let words: Vec<&str> = line.split(' ').collect();
            assert_eq!(Agent::Kiro.trusts_all(&words), trusts, "{line}");
        }
        assert!(!Agent::Claude.trusts_all(&["claude", "-a"]));
    }

    #[test]
    fn only_an_agent_with_a_settings_file_has_it_edited() {
        assert_eq!(Agent::Claude.settings_file(), Ok(".claude/settings.json"));
        assert_eq!(Agent::Codex.settings_file(), Ok(".codex/config.toml"));
        assert_eq!(
            Agent::Kiro.settings_file(),
            Err("Sheepy doesn't edit Kiro's settings".into())
        );
        assert_eq!(Agent::Kiro.check_settings("anything"), Ok(()));
    }

    /// Only Claude Code runs as one of its own agents (`claude --agent`):
    /// Kiro's `--agent` is something else, so it's never passed one; and
    /// only by a name Sheepy passes on.
    #[test]
    fn only_claude_code_runs_as_an_agent_of_its_own() {
        assert!(Agent::Claude.has_agents());
        assert!(Agent::Claude.takes_agent("shop:oncall"));
        assert_eq!(
            Agent::Claude.as_agent_flags("oncall"),
            ["--agent", "oncall"]
        );
        assert!(!Agent::Claude.takes_agent("--help"));
        assert!(Agent::Claude.as_agent_flags("../x").is_empty());
        for agent in [Agent::Codex, Agent::Kiro] {
            assert!(!agent.has_agents(), "{agent:?}");
            assert!(!agent.takes_agent("oncall"), "{agent:?}");
            assert!(agent.as_agent_flags("oncall").is_empty(), "{agent:?}");
        }
    }
}
