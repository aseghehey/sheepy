//! Kiro's v2 engine (kiro-cli 2's own): a session's files are side by side
//! in ~/.kiro/sessions/cli, and the engine that runs one, `kiro-cli acp`,
//! holds its lock there. How a running session is found, by that lock, and
//! what it's doing, by its log and its file; moved into Sheepy's chat and
//! back in `v2/moved.rs`.

use super::*;

/// A v2 Kiro moved into Sheepy's chat and back, restarted, and not forked.
mod moved;

/// The v2 session the stand-in has.
const V2: &str = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";

const V2_ENGINE: &str = "/opt/kiro/kiro-cli acp --agent-engine=v2";

/// Kiro's v2 engine as `kiro-cli chat` starts it, at `pid` under `above`:
/// the kiro-cli the person ran with `args`, its screen, and its engine (`pid`
/// + 2), as kiro-cli 2.36 runs them.
fn chain2(pid: u64, above: u64, args: &str) -> Vec<(u64, u64, String)> {
    vec![
        (pid, above, format!("kiro-cli {args}")),
        (pid + 1, pid, format!("/opt/kiro/bun tui.js {args}")),
        (pid + 2, pid + 1, V2_ENGINE.into()),
    ]
}

/// The lock of v2 session `id` in `home`, held by process `engine`, written
/// `ago` seconds ago.
fn lock2(home: &Path, id: &str, engine: u64, ago: u64) {
    let folder = home.join(".kiro/sessions/cli");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join(format!("{id}.lock"));
    let text = format!("{{\"pid\":{engine},\"started_at\":\"2026-12-28T00:27:50.570804Z\"}}");
    std::fs::write(&file, text).unwrap();
    let at = std::time::SystemTime::now() - std::time::Duration::from_secs(ago);
    let f = std::fs::File::options().write(true).open(&file).unwrap();
    f.set_modified(at).unwrap();
}

/// v2 session `id`'s log in `home`: `lines`, a line each.
fn log2(home: &Path, id: &str, lines: &[&str]) -> PathBuf {
    let folder = home.join(".kiro/sessions/cli");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join(format!("{id}.jsonl"));
    let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
    std::fs::write(&file, text).unwrap();
    file
}

/// v2 session `id`'s own file in `home`, `turn` the request of the turn
/// that runs (null for none), written `ago` seconds from now (negative:
/// later).
fn about2(home: &Path, id: &str, turn: &str, ago: i64) {
    let file = home.join(format!(".kiro/sessions/cli/{id}.json"));
    let text = format!(
        "{{\n  \"session_id\": \"{id}\",\n  \"cwd\": \"/srv/shop\",\n  \"title\": null,\n  \"session_state\": {{\n    \"conversation_metadata\": {{\n      \"user_turn_metadatas\": [],\n      \"user_turn_start_request\": {turn},\n      \"last_request\": null\n    }}\n  }}\n}}\n"
    );
    std::fs::write(&file, text).unwrap();
    let now = std::time::SystemTime::now();
    let at = if ago >= 0 {
        now - std::time::Duration::from_secs(ago as u64)
    } else {
        now + std::time::Duration::from_secs(ago.unsigned_abs())
    };
    let f = std::fs::File::options().write(true).open(&file).unwrap();
    f.set_modified(at).unwrap();
}

/// The look for what runs session `id`, leaving out `except`, on both
/// systems, which answer the same.
fn copies_of(home: &Path, id: &str, except: &[u64]) -> Copies {
    let [linux, macos] = ["Linux", "Darwin"].map(|os| {
        fake::runs_on(home, os);
        let named: Vec<String> = except.iter().map(u64::to_string).collect();
        let out = fake::command("sh")
            .args([
                "-c",
                RESUMERS,
                "sh",
                id,
                if except.is_empty() { "" } else { "tree" },
                &named.join(" "),
            ])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(0), "{os}: {out:?}");
        copies_in(&String::from_utf8_lossy(&out.stdout), id, except)
    });
    assert_eq!(linux.found, macos.found);
    assert_eq!(linux.left_out, macos.left_out);
    let held = |c: &Copies| {
        c.held
            .iter()
            .map(|h| (h.pid, h.trusts_all))
            .collect::<Vec<_>>()
    };
    assert_eq!(held(&linux), held(&macos));
    linux
}

fn found2(home: &Path) -> Option<u64> {
    copies_of(home, V2, &[]).found.map(|f| match f {
        Elsewhere::Process(pid) => pid,
        other => panic!("{other:?}"),
    })
}

/// A v2 lock names the engine, and what runs the session is the kiro-cli
/// the person started, above its screen.
#[test]
fn a_v2_kiro_is_found_by_the_lock_its_engine_holds() {
    let home = Home::new();
    runs_these(&home, &chain2(100, 1, "chat -a"));
    assert_eq!(found2(&home), None, "no lock");
    lock2(&home, V2, 102, 1);
    assert_eq!(found2(&home), Some(100));
    let one = copies_of(&home, V2, &[100]);
    assert_eq!(one.found, None, "all of it is that one");
    assert_eq!(one.left_out, [100, 101, 102]);
    let held: Vec<_> = one
        .held
        .iter()
        .map(|h| (h.pid, h.agent, h.trusts_all))
        .collect();
    assert_eq!(held, [(100, Agent::Kiro, true)]);
    // Another v2 session's Kiro beside it is on that one.
    let two = [chain2(100, 1, "chat"), chain2(200, 1, "chat --v2")].concat();
    runs_these(&home, &two);
    lock2(&home, "11111111-2222-3333-4444-555555555555", 202, 1);
    assert_eq!(found2(&home), Some(100));
    assert!(
        copies_of(&home, V2, &[200]).held.is_empty(),
        "that one's on another"
    );
    // And a v3 one's lease names no v2 session.
    lease(&home, V2, 104, 103);
    assert_eq!(found2(&home), Some(100));
}

/// A lock stays when Kiro crashes: its pid may have ended, or be another
/// program's, or another Kiro's that started since.
#[test]
fn a_v2_kiro_lock_left_behind_is_nobodys() {
    let home = Home::new();
    let now = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    };
    let mut list = chain2(100, 1, "chat");
    list.push((300, 1, "/usr/bin/vim notes".into()));
    // Its number another program's now, one that names kiro-cli, under a
    // Kiro's screen: the Kiro above isn't on that session for it.
    list.push((301, 101, "/usr/bin/vim /opt/kiro/kiro-cli".into()));
    runs_these(&home, &list);
    for engine in [900, 300, 301] {
        lock2(&home, V2, engine, 1);
        assert_eq!(found2(&home), None, "{engine}");
    }
    // The engine has been running 8 s, by its age on macOS (ps) and on Linux
    // (its start, 1102 ticks after boot, and 19.02 s since boot).
    let mut engine = fake::Process::new(fake::my_uid(), 102, 101, V2_ENGINE);
    engine.began = Some(now() - 8);
    let above = chain2(100, 1, "chat");
    let procs: Vec<fake::Process> = above[..2]
        .iter()
        .map(|(pid, ppid, args)| fake::Process::new(fake::my_uid(), *pid, *ppid, args))
        .chain(std::iter::once(engine))
        .collect();
    fake::processes(&home, &procs);
    std::fs::write(home.join(".harness/proc/uptime"), "19.02 40.00\n").unwrap();
    lock2(&home, V2, 102, 3600);
    assert_eq!(found2(&home), None, "written an hour before it started");
    lock2(&home, V2, 102, 5);
    assert_eq!(found2(&home), Some(100), "written once it ran");
    let file = home.join(format!(".kiro/sessions/cli/{V2}.lock"));
    std::fs::write(&file, "{\"pid\":").unwrap();
    assert_eq!(found2(&home), None, "cut short");
}

/// Kiro runs commands, one of which may be another Kiro: each is on its own
/// session, whichever engines they are.
#[test]
fn a_v2_kiro_started_by_another_is_the_one_on_its_session() {
    let home = Home::new();
    let both = [chain2(100, 1, "chat"), chain2(200, 102, "chat")].concat();
    runs_these(&home, &both);
    lock2(&home, "11111111-2222-3333-4444-555555555555", 102, 1);
    lock2(&home, V2, 202, 1);
    assert_eq!(found2(&home), Some(200));
    assert!(copies_of(&home, V2, &[100]).held.is_empty());
    // A v3 one started by a v2 one, and a v2 one by a v3 one.
    let mixed = [chain2(100, 1, "chat"), chain(200, 102, "chat --v3")].concat();
    runs_these(&home, &mixed);
    lock2(&home, V2, 102, 1);
    lease(&home, KID, 204, 203);
    assert_eq!(found(&home), Some(200));
    assert_eq!(found2(&home), Some(100));
    let mixed = [chain(100, 1, "chat"), chain2(200, 104, "chat --v2")].concat();
    runs_these(&home, &mixed);
    lease(&home, KID, 104, 103);
    lock2(&home, V2, 202, 1);
    assert_eq!(found(&home), Some(100));
    assert_eq!(found2(&home), Some(200));
    assert!(copies_of(&home, V2, &[100]).held.is_empty());
}

/// Another program may run the v2 engine itself (an editor, or Sheepy's
/// chat): that engine is what runs the session then.
#[test]
fn a_v2_session_open_in_another_programs_kiro_isnt_free() {
    let home = Home::new();
    let editor = vec![
        (100, 1, "/opt/editor/editor".to_string()),
        (101, 100, V2_ENGINE.to_string()),
    ];
    runs_these(&home, &editor);
    lock2(&home, V2, 101, 1);
    assert_eq!(found2(&home), Some(101));
}

const ASKED: &str = r#"{"version":"v1","kind":"Prompt","data":{"message_id":"m1","content":[{"kind":"text","data":"Fix the cart"}],"meta":{"timestamp":1798387200}}}"#;
const SAID: &str = r#"{"version":"v1","kind":"AssistantMessage","data":{"message_id":"m2","content":[{"kind":"text","data":"Done: \"kind\":\"toolUse\""}]}}"#;
const CALLS: &str = r#"{"version":"v1","kind":"AssistantMessage","data":{"message_id":"m3","content":[{"kind":"text","data":""},{"kind":"toolUse","data":{"toolUseId":"t1","name":"shell","input":{"command":"ls"}}}]}}"#;
const RAN: &str = r#"{"version":"v1","kind":"ToolResults","data":{"message_id":"m4","content":[{"kind":"toolResult","data":{"toolUseId":"t1","content":[{"kind":"text","data":"cart.js"}],"status":"success"}}],"results":{}}}"#;
const COMPACTED: &str = r#"{"version":"v1","kind":"Compaction","data":{"summary":"The cart","strategy":{},"messages_snapshot":[]}}"#;

/// What a v2 session is doing is told by whose move its log's last line
/// leaves, and whether a turn ended since, by the line's own kind and the
/// session file's own field alone; what can't be told is working.
#[test]
fn what_a_v2_kiro_session_is_doing_is_told_by_its_log_and_its_file() {
    let home = Home::new();
    let run = |id: &str| {
        let script = Agent::Kiro.doing().unwrap();
        fake::command("sh")
            .args(["-c", script, "sh", id])
            .output()
            .unwrap()
    };
    let doing = || {
        let out = run(V2);
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    let out = run(V2);
    assert!(!out.status.success(), "no file: it can't tell");
    assert_eq!(
        String::from_utf8_lossy(&out.stderr).trim(),
        format!("Kiro keeps no file for session {V2}")
    );
    log2(&home, V2, &[]);
    assert_eq!(
        doing(),
        "busy",
        "nothing sent yet, and no file to say no turn runs"
    );
    about2(&home, V2, "null", 60);
    assert_eq!(doing(), "", "nothing sent yet");
    std::fs::remove_file(home.join(format!(".kiro/sessions/cli/{V2}.json"))).unwrap();
    let unknown = r#"{"version":"v1","kind":"Checkpoint","data":{}}"#;
    // A result whose JSON holds a line of its own reply: the line is still
    // the results'.
    let ran_json = r#"{"version":"v1","kind":"ToolResults","data":{"message_id":"m5","content":[],"results":{"t1":{"version":"v1","kind":"AssistantMessage","data":{"message_id":"m6","content":[]}}}}}"#;
    for (lines, says) in [
        (&[ASKED][..], "busy"),
        (&[ASKED, CALLS], "busy"),
        (&[ASKED, CALLS, RAN], "busy"),
        (&[ASKED, CALLS, RAN, SAID], ""),
        (&[ASKED, SAID], ""),
        (&[ASKED, CALLS, ran_json], "busy"),
        (&[ASKED, SAID, COMPACTED], "busy"),
        (&[ASKED, SAID, unknown], "busy"),
        (&[ASKED, SAID, ASKED], "busy"),
        (&[ASKED, "{\"version\":\"v1\",\"kind\":\"Prompt\""], "busy"),
        (&[SAID, "{\"version\":\"v1\",\"kind\":\"Assi"], "busy"),
    ] {
        log2(&home, V2, lines);
        assert_eq!(doing(), says, "{lines:?}");
    }
    // Its file written since the log: a turn ended without a reply (it was
    // stopped), unless one runs.
    log2(&home, V2, &[ASKED, CALLS]);
    about2(&home, V2, "null", 60);
    assert_eq!(doing(), "busy", "written before");
    about2(&home, V2, "null", -60);
    assert_eq!(doing(), "", "stopped since");
    about2(&home, V2, "{\"id\": \"r1\"}", -60);
    assert_eq!(doing(), "busy", "a turn runs");
    log2(&home, V2, &[ASKED, SAID, COMPACTED]);
    about2(&home, V2, "null", -60);
    assert_eq!(doing(), "", "compacted, and no turn runs since");
    // A turn runs, and a value deeper in the file (a tool call's arguments)
    // has a field of that name: it isn't the session's.
    log2(&home, V2, &[ASKED, CALLS]);
    let file = home.join(format!(".kiro/sessions/cli/{V2}.json"));
    let deeper = format!(
        "{{\n  \"session_id\": \"{V2}\",\n  \"session_state\": {{\n    \"conversation_metadata\": {{\n      \"user_turn_metadatas\": [\n        {{\n          \"input\": {{\n            \"user_turn_start_request\": null\n          }}\n        }}\n      ],\n      \"user_turn_start_request\": {{\n        \"id\": \"r1\"\n      }}\n    }},\n    \"tool_state\": {{\n      \"user_turn_start_request\": null\n    }}\n  }}\n}}\n"
    );
    std::fs::write(&file, deeper).unwrap();
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
    let f = std::fs::File::options().write(true).open(&file).unwrap();
    f.set_modified(later).unwrap();
    assert_eq!(doing(), "busy", "only the session's own field says");
    // A v3 session's log isn't a v2 one's.
    log(&home, KID, &["turn_start"]);
    assert_eq!(String::from_utf8(run(KID).stdout).unwrap().trim(), "busy");
}
