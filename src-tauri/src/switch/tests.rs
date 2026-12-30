//! `switch_to` against herdr-core's stand-in: what's started, passed on and
//! closed, and what's refused.

use super::*;
use crate::hc::fake::answer::Exec;
use crate::tests::{
    CLAUDE_LOG, CLAUDE_SESSION, LOOKS_FOR_PROGRAM, READS_A_HELPERS_STATE, READS_STATES, argv,
    claude_path, closes, core_answering, helper_key, helper_said, labels, program_found,
    started_as,
};
use serde_json::json;

/// agents.py's handoff, as the stand-in answers it (its text is
/// agents.py's own, tested in test/handoff.test.js).
const READS_THE_HANDOFF: &str = r#"*" handoff /"*"#;
const HANDED_OFF: &str = "<sheepy-handoff from=\"00000000-0000-4000-8000-000000000019\" was=\"reviewer\" to=\"oncall\" end=\"900\">\nYou: fix the build\n</sheepy-handoff>";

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
