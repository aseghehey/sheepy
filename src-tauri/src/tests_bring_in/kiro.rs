use super::*;

/// The session the stand-in has.
const KID: &str = "sess_00000000-0000-4000-8000-000000000019";

/// Kiro: `acp` is Sheepy's chat (the Agent Client Protocol: initialize,
/// session/load of a session whose log is under ~/.kiro/sessions, else its
/// error); anything else, a terminal.
pub(super) const KIRO: &str = r#"
def log_of(sid):
    return glob.glob(os.path.join(home, ".kiro/sessions/*/%s/messages.jsonl" % sid)) + \
        [p for p in glob.glob(os.path.join(home, ".kiro/sessions/cli/%s.jsonl" % sid)) if os.path.getsize(p)]
if args[:1] != ["acp"]:
    terminal("Kiro (stand-in)" + (" resumed %s" % args[args.index("--resume-id") + 1] if "--resume-id" in args else ""))
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m or "method" not in m:
        continue
    if m["method"] == "session/load" and not log_of(m["params"]["sessionId"]):
        out({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32603, "message": "Session not found"}})
    else:
        out({"jsonrpc": "2.0", "id": m["id"], "result": {}})
"#;

const FOLDER: &str = ".kiro/sessions/9f86d081884c7d65";

/// Session `id`'s log in `home`, its lines' payload types `types`.
fn log(home: &Path, id: &str, types: &[&str]) {
    let folder = home.join(FOLDER).join(id);
    std::fs::create_dir_all(&folder).unwrap();
    let lines: String = types
        .iter()
        .map(|t| format!("{{\"id\":\"1\",\"timestamp\":1,\"payload\":{{\"type\":\"{t}\"}}}}\n"))
        .collect();
    std::fs::write(folder.join("messages.jsonl"), lines).unwrap();
}

/// The lease of session `id` in `home`: its engine is process `engine`,
/// started by `parent`.
fn lease(home: &Path, id: &str, engine: u64, parent: u64) {
    let leases = home.join(".kiro/session-leases");
    std::fs::create_dir_all(&leases).unwrap();
    let text = format!(
        "{{\"sessionId\":\"{id}\",\"pid\":{engine},\"parentPid\":{parent},\"clientName\":\"kiro-cli\"}}"
    );
    std::fs::write(leases.join(format!("{id}.lease")), text).unwrap();
}

const ENGINE: &str = "/opt/kiro/node /opt/kiro/acp-server.js";

/// Kiro as a wrapper starts it, at `pid` under `above`: the kiro-cli the
/// person ran with `args`, the wrapper, the real kiro-cli, its screen, and
/// its engine (`pid` + 4).
fn chain(pid: u64, above: u64, args: &str) -> Vec<(u64, u64, String)> {
    vec![
        (pid, above, format!("kiro-cli {args}")),
        (pid + 1, pid, format!("wrapper --client kiro-cli {args}")),
        (pid + 2, pid + 1, format!("/opt/kiro/kiro-cli {args}")),
        (pid + 3, pid + 2, "/opt/kiro/bun tui.js".into()),
        (pid + 4, pid + 3, ENGINE.into()),
    ]
}

fn runs_these(home: &Path, all: &[(u64, u64, String)]) {
    let list: Vec<fake::Process> = all
        .iter()
        .map(|(pid, ppid, args)| fake::Process::new(fake::my_uid(), *pid, *ppid, args))
        .collect();
    fake::processes(home, &list);
}

/// The look for what runs session `KID`, leaving out `except`, on both systems:
/// they answer the same.
fn copies(home: &Path, except: &[u64]) -> Copies {
    let [linux, macos] = ["Linux", "Darwin"].map(|os| {
        fake::runs_on(home, os);
        let named: Vec<String> = except.iter().map(u64::to_string).collect();
        let out = fake::command("sh")
            .args([
                "-c",
                RESUMERS,
                "sh",
                KID,
                if except.is_empty() { "" } else { "tree" },
                &named.join(" "),
            ])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(0), "{os}: {out:?}");
        copies_in(&String::from_utf8_lossy(&out.stdout), KID, except)
    });
    assert_eq!(linux.found, macos.found);
    assert_eq!(linux.left_out, macos.left_out);
    let pids = |c: &Copies| {
        c.held
            .iter()
            .map(|h| (h.pid, h.trusts_all))
            .collect::<Vec<_>>()
    };
    assert_eq!(pids(&linux), pids(&macos));
    linux
}

fn found(home: &Path) -> Option<u64> {
    copies(home, &[]).found.map(|f| match f {
        Elsewhere::Process(pid) => pid,
        other => panic!("{other:?}"),
    })
}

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

/// A Kiro in a terminal on `home`'s machine, on `KID`, with its engine.
fn kiro_outside(home: &Path, args: &[&str]) -> Outside {
    let outside = Outside::start(home, &home.join("bin/kiro-cli"), args);
    let engine = outside.pid() + 1_000_000;
    fake::add_process(
        home,
        &fake::Process::new(fake::my_uid(), engine, outside.pid(), ENGINE),
    );
    lease(home, KID, engine, outside.pid());
    outside
}

/// Left running while it works, moved once it's idle; one told to run
/// anything without asking still is in the chat.
#[tokio::test]
async fn a_kiro_session_on_a_machine_is_continued_in_sheepys_chat() {
    for (args, trusts) in [(&["chat"][..], false), (&["chat", "-a"], true)] {
        let _home = Home::new();
        let herdr = Herdr::with_terminals("");
        let m = herdr.home();
        agents_in(&m);
        let mut outside = kiro_outside(&m, args);
        let w = m.join("w");
        log(&m, KID, &["turn_start"]);
        assert_eq!(
            take_over_of(Some("vps"), &outside, "kiro", KID, &w).await,
            Err("It's working on vps now, so it was left running there: move it to the chat once it's idle.".into())
        );
        assert!(outside.running());
        log(&m, KID, &["turn_start", "turn_end"]);
        let address = take_over_of(Some("vps"), &outside, "kiro", KID, &w).await;
        assert_eq!(address.as_deref(), Ok("vps/t1"), "{args:?}");
        assert_eq!(gave_up(), Vec::<String>::new());
        assert!(!outside.running());
        let run = starts(&herdr).remove(0);
        let mut expected = held_run(
            &key_of(&run),
            Some("vps"),
            w.to_str().unwrap(),
            "kiro",
            m.join("bin/kiro-cli").to_str().unwrap(),
            KID,
        );
        if trusts {
            let hold = expected.len() - agentd::HOLD.len();
            expected.splice(hold..hold, ["--trust".to_string(), "1".into()]);
        }
        assert_eq!(run, expected);
        assert_eq!(
            checks(&m),
            [
                vec!["kiro-cli", "--version"],
                vec!["kiro-cli", "whoami", "--format", "json"]
            ]
        );
        let state = state_of(&m, &key_of(&run));
        assert_eq!(
            (state["state"].as_str(), state["session"].as_str()),
            (Some("idle"), Some(KID))
        );
        assert_eq!(
            settings_of(Some(&state), Agent::Kiro, &[], None).trusts_all,
            trusts
        );
        assert_eq!(
            agents_on(&m, KID).await,
            (vec![key_of(&run)], vec![]),
            "once"
        );
    }
}

/// Not signed in where it would go on: it's left where it runs.
#[tokio::test]
async fn a_kiro_session_whose_chat_cant_sign_in_is_left_running() {
    let home = Home::new();
    agents_in(&home);
    std::fs::write(home.join("agent-does"), "signed-out").unwrap();
    let _herdr = Herdr::with_terminals("");
    log(&home, KID, &["turn_end"]);
    let mut outside = kiro_outside(&home, &["chat"]);
    let e = take_over_of(None, &outside, "kiro", KID, &home.join("w"))
        .await
        .unwrap_err();
    assert!(
        e.contains("Kiro") && e.contains("isn't signed in") && e.contains("kiro-cli login"),
        "{e}"
    );
    assert!(outside.running());
}

/// Resumed from Archived in Sheepy's chat, and from there in a terminal of
/// its own, by Kiro's own command.
#[tokio::test]
async fn a_kiro_session_goes_on_in_the_chat_and_from_there_in_a_terminal() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    log(&home, KID, &["turn_end"]);
    let w = home.join("w").to_str().unwrap().to_string();
    let with = RunsWith {
        trusts_all: true,
        ..RunsWith::default()
    };
    let (chat, key) = start_helper(
        None,
        &w,
        None,
        Agent::Kiro,
        KID,
        None,
        Start::Resume,
        None,
        &with,
    )
    .await
    .unwrap();
    ready(&mut timing::Clock::new(), None, &key, &chat)
        .await
        .unwrap();
    let restarted = agent_restart(
        chat,
        key.clone(),
        "kiro".into(),
        KID.into(),
        w.clone(),
        None,
        None,
    )
    .await
    .unwrap();
    let run = starts(&herdr).pop().unwrap();
    assert!(
        run.windows(2).any(|a| a == ["--trust", "1"]),
        "a restart keeps it: {run:?}"
    );
    let terminal = agent_to_terminal(
        restarted,
        key_of(&run),
        "kiro".into(),
        KID.into(),
        w,
        None,
        None,
    )
    .await
    .unwrap();
    let said = screen_says(&herdr, &terminal, KID).await;
    assert!(said.contains(&format!("resumed {KID}")), "{said}");
    let run = runs(&home).pop().unwrap();
    assert_eq!(run[1..], ["chat", "--resume-id", KID]);
}

/// Restarted in its terminal, one told to run anything without asking still
/// is.
#[tokio::test]
async fn a_kiro_restarted_in_its_terminal_keeps_running_anything() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    log(&home, KID, &["turn_end"]);
    let kiro = home.join("bin/kiro-cli");
    let its_log = home.join(FOLDER).join(KID).join("messages.jsonl");
    for (args, resumed) in [
        (
            &["chat", "-a"][..],
            &["--resume-id", KID, "--trust-all-tools"][..],
        ),
        (&["chat"], &["--resume-id", KID]),
    ] {
        let run = ["run", "--bg", "--json", "--", kiro.to_str().unwrap()];
        let out = hc::run(&[&run[..], args].concat()).await.unwrap();
        let address = started(&out, None, None).unwrap();
        restart_timed(
            &mut timing::Clock::new(),
            address,
            its_log.to_str().unwrap().into(),
            None,
            None,
        )
        .await
        .unwrap();
        let run = starts(&herdr).pop().unwrap();
        assert!(
            run.ends_with(&resumed.iter().map(|a| a.to_string()).collect::<Vec<_>>()),
            "{run:?}"
        );
    }
}

/// From a terminal of Sheepy's to its chat, one told to run anything
/// without asking still is.
#[test]
fn a_kiro_moved_from_sheepys_terminal_keeps_running_anything() {
    for (argv, trusts) in [
        (&["kiro-cli", "chat", "-a"][..], true),
        (&["kiro-cli"], false),
    ] {
        let t = serde_json::json!({ "foreground": { "argv": argv } });
        assert_eq!(runs_with_of(&t, Agent::Kiro).trusts_all, trusts, "{argv:?}");
    }
}

// Kiro's v2 engine (kiro-cli 2's own): a session's files are side by side in
// ~/.kiro/sessions/cli, and the engine that runs one, `kiro-cli acp`, holds
// its lock there.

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

/// A v2 Kiro in a terminal on `home`'s machine, on `V2`, with its screen
/// and its engine.
fn kiro2_outside(home: &Path, args: &[&str]) -> Outside {
    let outside = Outside::start(home, &home.join("bin/kiro-cli"), args);
    let (screen, engine) = (outside.pid() + 1_000_000, outside.pid() + 1_000_001);
    let line = format!("/opt/kiro/bun tui.js {}", args.join(" "));
    fake::add_process(
        home,
        &fake::Process::new(fake::my_uid(), screen, outside.pid(), &line),
    );
    fake::add_process(
        home,
        &fake::Process::new(fake::my_uid(), engine, screen, V2_ENGINE),
    );
    lock2(home, V2, engine, 0);
    outside
}

/// Left running while it works, moved once it's idle, with its own engine;
/// from there to a terminal again, with that engine too.
#[tokio::test]
async fn a_v2_kiro_session_on_a_machine_is_continued_in_sheepys_chat_and_back() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = kiro2_outside(&m, &["chat", "-a"]);
    let w = m.join("w");
    log2(&m, V2, &[ASKED]);
    assert_eq!(
        take_over_of(Some("vps"), &outside, "kiro", V2, &w).await,
        Err("It's working on vps now, so it was left running there: move it to the chat once it's idle.".into())
    );
    assert!(outside.running());
    log2(&m, V2, &[ASKED, SAID]);
    let address = take_over_of(Some("vps"), &outside, "kiro", V2, &w).await;
    assert_eq!(address.as_deref(), Ok("vps/t1"));
    assert!(!outside.running());
    // Its screen and engine ended with it, and let go of the lock.
    for below in [1_000_000, 1_000_001] {
        fake::remove_process(&m, outside.pid() + below);
    }
    std::fs::remove_file(m.join(format!(".kiro/sessions/cli/{V2}.lock"))).unwrap();
    let run = starts(&herdr).remove(0);
    let mut expected = held_run(
        &key_of(&run),
        Some("vps"),
        w.to_str().unwrap(),
        "kiro",
        m.join("bin/kiro-cli").to_str().unwrap(),
        V2,
    );
    let hold = expected.len() - agentd::HOLD.len();
    expected.splice(hold..hold, ["--trust".to_string(), "1".into()]);
    assert_eq!(run, expected);
    let state = state_of(&m, &key_of(&run));
    assert_eq!(
        (state["state"].as_str(), state["session"].as_str()),
        (Some("idle"), Some(V2))
    );
    let chat = runs(&m).pop().unwrap();
    assert_eq!(
        chat[1..],
        ["acp", "--agent-engine", "v2"],
        "the chat's own engine"
    );
    let terminal = agent_to_terminal(
        address.unwrap(),
        key_of(&run),
        "kiro".into(),
        V2.into(),
        w.to_str().unwrap().into(),
        None,
        None,
    )
    .await
    .unwrap();
    let said = screen_says(&herdr, &terminal, V2).await;
    assert!(said.contains(&format!("resumed {V2}")), "{said}");
    let run = runs(&m).pop().unwrap();
    assert_eq!(run[1..], ["chat", "--v2", "--resume-id", V2]);
}

/// Restarted in its terminal, it goes on with its own engine.
#[tokio::test]
async fn a_v2_kiro_restarted_in_its_terminal_keeps_its_engine() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let its_log = log2(&home, V2, &[ASKED, SAID]);
    let kiro = home.join("bin/kiro-cli");
    let run = [
        "run",
        "--bg",
        "--json",
        "--",
        kiro.to_str().unwrap(),
        "chat",
    ];
    let out = hc::run(&run).await.unwrap();
    let address = started(&out, None, None).unwrap();
    restart_timed(
        &mut timing::Clock::new(),
        address,
        its_log.to_str().unwrap().into(),
        None,
        None,
    )
    .await
    .unwrap();
    let run = starts(&herdr).pop().unwrap();
    assert!(
        run.ends_with(&["--v2".to_string(), "--resume-id".into(), V2.into()]),
        "{run:?}"
    );
}

/// Forking a v2 session is refused before anything starts, saying why.
#[tokio::test]
async fn a_v2_kiro_session_isnt_forked() {
    let home = Home::new();
    let log = home.join(format!(".kiro/sessions/cli/{V2}.jsonl"));
    let e = fork_timed(
        &mut timing::Clock::new(),
        "t9".into(),
        log.to_str().unwrap().into(),
        "A fork".into(),
        None,
    )
    .await
    .unwrap_err();
    assert!(e.contains("v2 engine can't fork"), "{e}");
}

/// A Kiro that quits only after the move's wait for it (here 2 s; it quits
/// when the test lets it): the move is called off, saying it may still be
/// quitting, and it isn't noted as ended there. Until that process is gone,
/// a resume starts nothing and says it's that copy, quitting: the look
/// finds it by the lease its engine holds, and it still runs with the start
/// it was noted with. Once it has quit, and its engine with it, a resume
/// goes on with it, once.
#[tokio::test]
async fn a_kiro_that_quits_after_the_wait_is_said_to_be_quitting_still() {
    stop_watch::SECS.with(|s| s.set(Some(2)));
    let home = Home::new();
    agents_in(&home);
    std::fs::write(home.join("agent-does"), "quits-late").unwrap();
    let herdr = Herdr::with_terminals("");
    log(&home, KID, &["turn_end"]);
    let mut outside = kiro_outside(&home, &["chat"]);
    let w = home.join("w");
    let r = take_over_of(None, &outside, "kiro", KID, &w).await;
    assert_eq!(
        r,
        Err(format!(
            "It hasn't quit on this computer yet, 2 s after Sheepy asked it to, so its chat here \
             was called off. It may still be quitting: once it has, resume it from Archived \
             (⌘⇧F), or run `{}` on this computer; if it doesn't quit, quit it there first.",
            resume_command(w.to_str().unwrap(), Agent::Kiro, KID)
        ))
    );
    assert!(!ended_there(&r), "nothing goes on with it unasked");
    called_off(&herdr, "t1").await;
    let resume = || async {
        resume_timed(
            &mut timing::Clock::new(),
            None,
            w.to_str().unwrap().into(),
            KID.into(),
            None,
            Some("kiro".into()),
        )
        .await
    };
    assert_eq!(
        resume().await,
        Err(format!(
            "The copy of it Sheepy asked to quit on this computer (process {}) hasn't quit yet, \
             so nothing was started: once it has, resume it again; if it doesn't, quit it there \
             first.",
            outside.pid()
        ))
    );
    assert!(outside.running(), "still quitting");
    std::fs::write(home.join("may-quit"), "").unwrap();
    let until = Instant::now() + WAIT;
    while outside.running() && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!outside.running(), "it quit by itself");
    // Its engine ends with it, and lets go of the lease.
    fake::remove_process(&home, outside.pid() + 1_000_000);
    std::fs::remove_file(home.join(format!(".kiro/session-leases/{KID}.lease"))).unwrap();
    let address = resume().await;
    assert!(address.is_ok(), "{address:?}");
    let chats = runs(&home)
        .into_iter()
        .filter(|r| r.get(1).is_some_and(|a| a == "acp"))
        .count();
    assert_eq!(chats, 1, "it goes on here, once");
}
