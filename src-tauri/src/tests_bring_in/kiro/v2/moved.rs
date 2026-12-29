//! A v2 Kiro moved into Sheepy's chat and back, restarted in its terminal
//! with its engine, and not forked (its engine can't).

use super::*;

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
