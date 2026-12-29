use super::*;

/// The session the stand-in has.
const KID: &str = "sess_00000000-0000-4000-8000-000000000019";

/// Kiro: `acp` is Sheepy's chat (the Agent Client Protocol: initialize,
/// session/load of a session whose log is under ~/.kiro/sessions, else its
/// error); anything else, a terminal.
pub(super) const KIRO: &str = r#"
def log_of(sid):
    return glob.glob(os.path.join(home, ".kiro/sessions/*/%s/messages.jsonl" % sid))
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
