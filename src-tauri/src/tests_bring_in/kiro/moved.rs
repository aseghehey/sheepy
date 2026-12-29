//! A v1 Kiro moved into Sheepy's chat and back to a terminal, keeping what
//! it was told (running anything without asking), and one that quits only
//! after the move's wait.

use super::*;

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
