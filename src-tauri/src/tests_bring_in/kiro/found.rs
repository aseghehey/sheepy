//! How a running v1 Kiro is found: by the lease its engine holds, by its
//! command line before it holds one, and what it's doing by its log's end.

use super::*;

/// A lease names Kiro's engine, and what runs the session is the kiro-cli
/// the person started, wrappers or not.
#[test]
fn a_kiro_is_found_by_the_lease_its_engine_holds() {
    let home = Home::new();
    runs_these(&home, &chain(100, 1, "chat -a"));
    assert_eq!(found(&home), None, "no lease");
    lease(&home, KID, 104, 103);
    assert_eq!(found(&home), Some(100));
    let one = copies(&home, &[100]);
    assert_eq!(one.found, None, "all of it is that one");
    let held: Vec<_> = one
        .held
        .iter()
        .map(|h| (h.pid, h.agent, h.trusts_all))
        .collect();
    assert_eq!(held, [(100, Agent::Kiro, true)]);
    let two = [chain(100, 1, "chat"), chain(200, 1, "chat")].concat();
    runs_these(&home, &two);
    lease(&home, "sess_other", 204, 203);
    assert_eq!(found(&home), Some(100));
    assert!(!copies(&home, &[100]).held[0].trusts_all);
    assert!(
        copies(&home, &[200]).held.is_empty(),
        "that one's on another"
    );
}

/// One Kiro may run several sessions (its dashboard, another program's
/// engine): it runs each, and ending it for one would end the others.
#[test]
fn a_kiro_on_several_sessions_runs_each_and_isnt_ended_for_one() {
    let home = Home::new();
    runs_these(&home, &chain(100, 1, "chat"));
    for id in ["sess_a", KID, "sess_z"] {
        lease(&home, id, 104, 103);
    }
    assert_eq!(found(&home), Some(100));
    assert!(copies(&home, &[100]).held.is_empty());
}

/// Another program may run Kiro's engine itself, with no kiro-cli: the
/// session is open there all the same.
#[test]
fn a_session_open_in_another_programs_kiro_isnt_free() {
    let home = Home::new();
    let editor = vec![
        (100, 1, "/opt/editor/editor".to_string()),
        (101, 100, ENGINE.to_string()),
    ];
    runs_these(&home, &editor);
    lease(&home, KID, 101, 100);
    let found = copies(&home, &[]).found.expect("it's open there");
    let said = runs_already(None, found, &TAKING_OVER);
    assert!(said.contains("another program's Kiro"), "{said}");
}

/// Only what node runs is an engine, not words in the message a Kiro was
/// started with.
#[test]
fn a_kiro_asked_about_its_engines_file_is_found() {
    let home = Home::new();
    runs_these(&home, &chain(100, 1, "chat fix src/acp-server.js please"));
    lease(&home, KID, 104, 103);
    assert_eq!(found(&home), Some(100));
}

/// A lease let go of while they're read: the others still count.
#[test]
fn a_kiro_lease_gone_meanwhile_hides_no_other() {
    let home = Home::new();
    runs_these(&home, &chain(100, 1, "chat"));
    lease(&home, KID, 104, 103);
    let gone = home.join(".kiro/session-leases/sess_0.lease");
    std::os::unix::fs::symlink(home.join("gone"), gone).unwrap();
    assert_eq!(found(&home), Some(100));
}

/// A lease stays when Kiro crashes, and its numbers can be other programs'
/// by then.
#[test]
fn a_kiro_lease_left_behind_is_nobodys() {
    let home = Home::new();
    runs_these(&home, &chain(100, 1, "chat"));
    for (engine, parent) in [(904, 103), (104, 903), (100, 103)] {
        lease(&home, KID, engine, parent);
        assert_eq!(found(&home), None, "{engine} under {parent}");
    }
    let file = home.join(format!(".kiro/session-leases/{KID}.lease"));
    std::fs::write(file, "{\"pid\":104,").unwrap();
    assert_eq!(found(&home), None, "cut short");
}

/// Before its first message there, a Kiro holds no lease: its command line
/// says what it's on. Once it holds one, that says.
#[test]
fn a_kiro_that_went_on_to_another_session_isnt_on_the_one_it_was_started_with() {
    let home = Home::new();
    for args in [
        format!("chat --resume-id={KID}"),
        format!("chat --resume-id {KID}"),
    ] {
        runs_these(&home, &chain(100, 1, &args));
        assert_eq!(found(&home), Some(100), "{args}");
    }
    lease(&home, "sess_other", 104, 103);
    assert_eq!(found(&home), None);
    assert!(copies(&home, &[100]).held.is_empty());
}

/// Kiro runs commands, one of which may be another Kiro: each is on its own
/// session.
#[test]
fn a_kiro_started_by_another_is_the_one_on_its_session() {
    let home = Home::new();
    let both = [chain(100, 1, "chat"), chain(200, 104, "chat")].concat();
    runs_these(&home, &both);
    lease(&home, "sess_outer", 104, 103);
    lease(&home, KID, 204, 203);
    assert_eq!(found(&home), Some(200));
    assert!(copies(&home, &[100]).held.is_empty());
}

/// What a session is doing is what the last line of its log that says so
/// says; words in a message that look like one don't.
#[test]
fn what_a_kiro_session_is_doing_is_told_by_its_logs_end() {
    let home = Home::new();
    let doing = || {
        let script = Agent::Kiro.doing().unwrap();
        let out = fake::command("sh")
            .args(["-c", script, "sh", KID])
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    assert_eq!(doing(), "", "no log");
    for (types, says) in [
        (&["user"][..], ""),
        (&["turn_start", "assistant"], "busy"),
        (&["turn_start", "pending_interaction"], "waiting"),
        (
            &["turn_start", "pending_interaction", "interaction_resolved"],
            "busy",
        ),
        (&["turn_start", "turn_end", "session_metadata"], ""),
        (&["turn_start", "turn_end", "turn_start"], "busy"),
    ] {
        log(&home, KID, types);
        assert_eq!(doing(), says, "{types:?}");
    }
    // Its folder reached by another path has a folder of its own there: the
    // log written last says.
    let other = home.join(".kiro/sessions/0000000000000000").join(KID);
    std::fs::create_dir_all(&other).unwrap();
    let older = other.join("messages.jsonl");
    let ended = r#"{"id":"1","payload":{"type":"turn_end"}}"#;
    std::fs::write(&older, format!("{ended}\n")).unwrap();
    let an_hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    let file = std::fs::File::options().write(true).open(&older).unwrap();
    file.set_modified(an_hour_ago).unwrap();
    assert_eq!(doing(), "busy");
    std::fs::remove_dir_all(&other).unwrap();
    log(&home, KID, &["turn_start", "turn_end"]);
    let file = home.join(FOLDER).join(KID).join("messages.jsonl");
    let quoted =
        r#"{"id":"2","payload":{"type":"user","content":"\"payload\":{\"type\":\"turn_start\""}}"#;
    let text = std::fs::read_to_string(&file).unwrap() + quoted + "\n";
    std::fs::write(&file, text).unwrap();
    assert_eq!(doing(), "");
    // A tool call's arguments, JSON as they are, may hold what looks like a
    // line's own payload: only the line's own, the first, says.
    log(&home, KID, &["turn_start"]);
    let call = r#"{"id":"3","payload":{"type":"tool_use","input":{"file":{"payload":{"type":"turn_end"}}}}}"#;
    let text = std::fs::read_to_string(&file).unwrap() + call + "\n";
    std::fs::write(&file, text).unwrap();
    assert_eq!(doing(), "busy", "still at work");
}
