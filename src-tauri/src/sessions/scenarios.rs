//! The reconciler's hands against herdr-core's stand-in (hc/fake.rs, which
//! keeps terminals as herdr-core does), and against a real, isolated
//! herdr-core (scripts/real-machine.sh, scripts/real-update.sh; ignored
//! here, run by those scripts).

use super::act::Hands;
use super::decide::{self, MachineNow};
use super::record::Record;
use super::view::{self, Helpers, Picture};
use crate::hc::fake::{self, Herdr};
use serde_json::Value;

const A1: &str = "aaaa1111-0000-4000-8000-000000000001";

/// A terminal on `on` (None: this computer) running a stand-in agent with
/// Sheepy's labels for conversation `asid`, kept: its address.
async fn started(on: Option<&str>, asid: &str) -> String {
    let label = format!("{}={asid}", view::CONVERSATION_LABEL);
    let mut args = vec!["run", "--bg", "--json", "--keep", "--label", &label];
    if let Some(m) = on {
        args.extend(["--on", m]);
    }
    args.extend(["--", "sleep", "600"]);
    let out = crate::hc::run(&args).await.unwrap();
    assert!(out.ok(), "{out:?}");
    let v: Value = serde_json::from_str(out.stdout.trim()).unwrap();
    v["address"].as_str().unwrap().to_string()
}

/// Sheepy's hands read a terminal again, label it, end it for good (keep
/// off, kill: it finishes and stays finished) and remove it, each as
/// herdr-core answers; a terminal that's gone reads as none, and removing
/// it again is done.
#[tokio::test]
async fn the_hands_read_label_end_and_remove_as_herdr_core_does() {
    let _home = fake::Home::new();
    let _herdr = Herdr::with_terminals("");
    let at = started(None, A1).await;
    let h = crate::Hands;
    let t = h.get(&at).await.unwrap().expect("its record");
    assert_eq!(
        (t["state"].as_str(), t["keep"].as_bool()),
        (Some("live"), Some(true))
    );
    h.label(
        &at,
        &[(view::TITLE_LABEL.to_string(), "Fix the build".to_string())],
    )
    .await
    .unwrap();
    let t = h.get(&at).await.unwrap().unwrap();
    assert_eq!(t["labels"][view::TITLE_LABEL], "Fix the build");
    h.end(&at).await.unwrap();
    let t = h.get(&at).await.unwrap().unwrap();
    assert_eq!(t["state"], "finished", "{t}");
    assert_eq!(
        t["reason"], "killed",
        "final: herdr-core won't bring it back"
    );
    h.remove(&at).await.unwrap();
    assert_eq!(h.get(&at).await.unwrap(), None);
    h.remove(&at).await.unwrap();
    h.end(&at).await.unwrap();
}

/// The person's close, through the real hands: the terminal ended, the
/// conversation archived as closed, then the terminal removed.
#[tokio::test]
async fn a_close_ends_archives_and_removes_on_the_stand_in() {
    let _home = fake::Home::new();
    let herdr = Herdr::with_terminals("");
    let at = started(Some("vps"), A1).await;
    let mut r = Record::in_memory("t").unwrap();
    crate::person::close(&mut r, &crate::Hands, &at, &super::record::now_ms)
        .await
        .unwrap();
    let a = r.archived().unwrap();
    assert_eq!(a.len(), 1);
    assert!(a[0].closed);
    assert_eq!(
        (a[0].machine.as_str(), a[0].agent_session_id.as_str()),
        ("vps", A1)
    );
    let kinds: Vec<String> = herdr.calls().into_iter().map(|c| c[0].clone()).collect();
    let after_run: Vec<&str> = kinds.iter().skip(1).map(String::as_str).collect();
    assert_eq!(
        after_run.first(),
        Some(&"get"),
        "read again first: {kinds:?}"
    );
    assert!(after_run.contains(&"kill"), "killed: {kinds:?}");
    assert_eq!(after_run.last(), Some(&"rm"), "removed last: {kinds:?}");
    assert!(
        !after_run.contains(&"keep"),
        "a kill is final, kept or not: {kinds:?}"
    );
    assert_eq!(crate::Hands.get(&at).await.unwrap(), None);
}

/// The machine drops at the kill and stays away: Sheepy can't tell whether
/// it closed, so nothing is archived and the close waits, unsure, in the
/// journal. Back, it still runs, kept, as it was; closing it again finishes
/// that close.
#[tokio::test]
async fn a_close_whose_machine_drops_changes_nothing() {
    let _home = fake::Home::new();
    let herdr = Herdr::with_terminals("");
    let at = started(Some("vps"), A1).await;
    let mut r = Record::in_memory("t").unwrap();
    herdr.drop_on("kill", 0);
    let e = crate::person::close(&mut r, &crate::Hands, &at, &super::record::now_ms)
        .await
        .unwrap_err();
    assert!(e.starts_with("Sheepy can't tell whether it closed"), "{e}");
    assert!(r.archived().unwrap().is_empty());
    let a = r.actions().unwrap();
    assert_eq!(
        (a.len(), a[0].step.as_deref()),
        (1, Some(super::act::UNSURE))
    );
    herdr.reconnect();
    let t = crate::Hands.get(&at).await.unwrap().unwrap();
    assert_eq!((&t["state"], &t["keep"]), (&"live".into(), &true.into()));
    crate::person::close(&mut r, &crate::Hands, &at, &super::record::now_ms)
        .await
        .unwrap();
    assert!(r.archived().unwrap()[0].closed);
    assert!(r.actions().unwrap().is_empty());
}

fn settled(name: &str, now: i64) -> MachineNow {
    MachineNow {
        name: name.into(),
        state: "connected".into(),
        since: Some(now - decide::SETTLE_MS),
        helpers_at: Some(now),
        ..Default::default()
    }
}

/// herdr-core's picture now, from the first line of `events --json`.
async fn picture() -> Picture {
    let mut p = Picture::default();
    p.apply(&crate::picture_now().await.unwrap());
    p
}

/// Against a real herdr-core and machine (scripts/real-machine.sh sets them
/// up: `vps` runs a stand-in agent resuming SHEEPY_REAL_ID in
/// SHEEPY_REAL_AT, labelled as today's Sheepy labels): the picture from
/// herdr-core's events has it there, its conversation told by its label,
/// and a look at it asks nothing that changes anything.
#[tokio::test]
#[ignore]
async fn real_machine_observed() {
    let (Ok(hc), Ok(id), Ok(at)) = (
        std::env::var("SHEEPY_REAL_HC"),
        std::env::var("SHEEPY_REAL_ID"),
        std::env::var("SHEEPY_REAL_AT"),
    ) else {
        panic!("SHEEPY_REAL_HC, SHEEPY_REAL_ID, SHEEPY_REAL_AT");
    };
    let _home = fake::Home::new();
    let herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    let p = picture().await;
    let helpers: Helpers = crate::agentd::states(Some("vps"))
        .await
        .unwrap()
        .into_iter()
        .filter_map(|h| {
            Some((
                ("vps".to_string(), h["key"].as_str()?.to_string()),
                h.clone(),
            ))
        })
        .collect();
    let all = view::sessions(&p, &helpers, &[], &[]);
    println!("{all:#?}");
    let s = all
        .iter()
        .find(|s| s.address.as_deref() == Some(at.as_str()))
        .expect("its session");
    assert_eq!(
        (
            s.machine.as_str(),
            s.agent.as_str(),
            s.agent_session_id.as_deref(),
            s.sheepys,
            s.live()
        ),
        ("vps", "claude", Some(id.as_str()), true, true)
    );
    // Settled, nothing to do: a session of today's Sheepy, as it is.
    let now = super::record::now_ms();
    let known = decide::Known {
        archive: &[],
        forks: &[],
        actions: &[],
        retries: &Default::default(),
        helper_version: super::watch::helper_version(),
    };
    let plans = decide::decide(&settled("vps", now), &all, &p, &helpers, &known, now);
    assert!(
        plans
            .iter()
            .all(|p| matches!(p, decide::Plan::Label { .. })),
        "{plans:?}"
    );
    for c in herdr.calls() {
        assert!(
            ["events", "exec", "machine"].contains(&c[0].as_str()),
            "{c:?}"
        );
    }
}

/// Against a real herdr-core and machine (scripts/real-machine.sh): the
/// person's close of a kept chat on vps ends it for good. herdr-core makes
/// an explicit kill final even for a kept terminal (api.rs:101), so the
/// close sends no `keep --off`, and it isn't started again: it's removed,
/// and its conversation is archived as closed.
#[tokio::test]
#[ignore]
async fn real_close_ends_a_kept_chat_for_good() {
    let Ok(hc) = std::env::var("SHEEPY_REAL_HC") else {
        panic!("SHEEPY_REAL_HC");
    };
    let _home = fake::Home::new();
    let herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    let id = "99999999-8888-4777-8666-555555555555";
    let conversation = format!("{}={id}", crate::CONVERSATION_LABEL);
    let out = crate::hc::run(&[
        "run",
        "--on",
        "vps",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--label",
        &conversation,
        "--label",
        "sheepy.agent=claude",
        "--",
        "sleep",
        "600",
    ])
    .await
    .unwrap();
    let started: serde_json::Value = serde_json::from_str(out.stdout.trim()).unwrap();
    let at = started["address"]
        .as_str()
        .expect("its address")
        .to_string();
    let t = crate::Hands.get(&at).await.unwrap().expect("it runs");
    assert_eq!((&t["state"], &t["keep"]), (&"live".into(), &true.into()));
    let mut r = Record::in_memory("t").unwrap();
    crate::person::close(&mut r, &crate::Hands, &at, &super::record::now_ms)
        .await
        .unwrap();
    assert!(
        r.archived()
            .unwrap()
            .iter()
            .any(|a| a.agent_session_id == id && a.closed)
    );
    assert!(r.actions().unwrap().is_empty());
    // Not started again: gone, and it stays gone.
    for _ in 0..6 {
        assert_eq!(crate::Hands.get(&at).await.unwrap(), None);
        // herdr-core 0.1.23's `ls` has no `--on`: every machine's.
        let all = crate::hc::run(&["ls", "--json", "--all"]).await.unwrap();
        assert!(all.ok() && all.stdout.contains("\"vps/"), "{all:?}");
        assert!(!all.stdout.contains(&format!("\"{at}\"")), "{all:?}");
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    let calls: Vec<String> = herdr.calls().iter().map(|c| c.join(" ")).collect();
    assert!(!calls.iter().any(|c| c.starts_with("keep ")), "{calls:?}");
}

/// Against a real herdr-core and machine (scripts/real-machine.sh): a
/// Claude Code started on vps outside herdr-core (as over plain ssh, in a
/// test folder, with its own record of what it runs and its conversation's
/// log) is found there, as the window lists it, read-only; and Move to
/// chat (decision 7) brings it in on the same conversation. A failure
/// before its end leaves it running: while it works; while its chat can't
/// get ready (its program fails there). Then it moves: the process there is
/// gone, and Sheepy's chat on vps is the conversation's, its Claude Code
/// resuming it.
#[tokio::test]
#[ignore]
async fn real_outside_session_moves_to_chat() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}"));
    let (hc, home, id, cwd) = (
        var("SHEEPY_REAL_HC"),
        std::path::PathBuf::from(var("SHEEPY_REAL_MACHINE_HOME")),
        var("SHEEPY_REAL_OUTSIDE_ID"),
        var("SHEEPY_REAL_OUTSIDE_CWD"),
    );
    let pid: u64 = var("SHEEPY_REAL_OUTSIDE_PID").parse().unwrap();
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    // Running, not a zombie waiting to be reaped (ps, as on macOS too):
    // the system's own, as the harness's sees only the test's processes.
    let alive = || {
        let ps = fake::command("/bin/ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
        !stat.is_empty() && !stat.starts_with('Z')
    };
    let found = crate::logs::discover(Some("vps")).await.unwrap();
    let s = found["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["pid"] == pid)
        .unwrap_or_else(|| panic!("found on vps: {found}"))
        .clone();
    assert_eq!(
        (
            s["agent"].as_str(),
            s["session"].as_str(),
            s["status"].as_str()
        ),
        (Some("claude"), Some(id.as_str()), Some("idle")),
        "{s}"
    );
    assert!(s["log"].as_str().is_some(), "with a log to show: {s}");
    let record = home.join(format!(".claude/sessions/{pid}.json"));
    let status = |now: &str| {
        let r = serde_json::json!({
            "pid": pid, "sessionId": id, "cwd": cwd, "kind": "interactive", "status": now,
        });
        std::fs::write(&record, r.to_string()).unwrap();
    };
    // The move, and how long each of its steps took.
    let move_timed = || async {
        let mut clock = crate::timing::Clock::new();
        let r = crate::take_over_timed(
            &mut clock,
            Some("vps".into()),
            pid,
            "claude".into(),
            id.clone(),
            cwd.clone(),
            Some("Outside".into()),
        )
        .await;
        (r, clock)
    };
    let move_it = || async { move_timed().await.0 };
    status("busy");
    assert_eq!(
        move_it().await,
        Err("It's working on vps now, so it was left running there: move it to the chat once it's idle.".into())
    );
    assert!(alive(), "left running while it works");
    status("idle");
    let broken = home.join("claude-broken");
    std::fs::write(&broken, "").unwrap();
    let r = move_it().await;
    assert!(
        r.as_ref()
            .is_err_and(|e| e.starts_with("Its chat couldn't get ready on vps (")
                && e.ends_with("), so it was left running there.")),
        "{r:?}"
    );
    assert!(alive(), "left running when its chat can't get ready");
    std::fs::remove_file(&broken).unwrap();
    let starts = || std::fs::read_to_string(home.join("claude-starts")).unwrap_or_default();
    let before = starts().lines().count();
    let (r, clock) = move_timed().await;
    let at = r.expect("moved to the chat");
    eprintln!(
        "moved to {at} in {}",
        crate::timing::describe(clock.ms(), clock.steps())
    );
    // The looks before it ends the copy: a few programs each on vps, a
    // few tenths of a second on Linux, a second or so on a Mac, where
    // each program started is checked first (before, dozens, 2 to 2.5 s
    // each there). Given plenty, for a Mac or CI runner busy with other
    // work, where everything takes several times as long: how many
    // programs a look starts is held exactly by
    // a_macos_look_starts_a_few_programs_however_many_processes_run.
    for (step, ms) in clock.steps() {
        if step == "look" || step == "again" {
            assert!(*ms < 8000, "{step} took {ms} ms");
        }
    }
    assert!(!alive(), "it ended there");
    let t = crate::Hands.get(&at).await.unwrap().expect("its chat");
    assert_eq!(t["state"], "live");
    assert_eq!(t["labels"][view::CONVERSATION_LABEL], id.as_str());
    // The chat's agent, among what started since (the helper may ask
    // `claude -p` for a title too).
    let since: Vec<Vec<String>> = starts()
        .lines()
        .skip(before)
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(
        since
            .iter()
            .any(|a| a.windows(2).any(|w| w[0] == "--resume" && w[1] == id)
                && a.iter().any(|w| w == "stream-json")),
        "{since:?}"
    );
    crate::end_and_remove(&at).await.unwrap();
}

/// Against a real herdr-core and machine (scripts/real-machine.sh): a copy
/// on vps outside herdr-core that, asked to quit, waits for a tool of its
/// own that ignores SIGTERM, as Claude Code waits on what it ends as it
/// quits. The tool is ended outright once the copy has had its time to end
/// it (STOP's GRACE), the copy then quits, and the move goes on: Sheepy's
/// chat on vps is the conversation's. Before, the move gave up at 10 s and
/// said to quit it where it runs, and the copy quit a moment later: the
/// conversation ran nowhere.
#[tokio::test]
#[ignore]
async fn real_outside_session_waiting_on_its_tool_moves_to_chat() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}"));
    let (hc, id, cwd) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_OUTSIDE_ID"),
        var("SHEEPY_REAL_OUTSIDE_CWD"),
    );
    let pid: u64 = var("SHEEPY_REAL_OUTSIDE_PID").parse().unwrap();
    let tool = var("SHEEPY_REAL_OUTSIDE_TOOL");
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    // Running, not a zombie waiting to be reaped: the system's ps, as the
    // harness's sees only the test's processes.
    let alive = |pid: &str| {
        let ps = fake::command("/bin/ps")
            .args(["-o", "stat=", "-p", pid])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
        !stat.is_empty() && !stat.starts_with('Z')
    };
    assert!(alive(&tool), "its tool runs");
    let mut clock = crate::timing::Clock::new();
    let r = crate::take_over_timed(
        &mut clock,
        Some("vps".into()),
        pid,
        "claude".into(),
        id.clone(),
        cwd,
        Some("Outside".into()),
    )
    .await;
    let at = r.expect("moved to the chat");
    eprintln!(
        "moved to {at} in {}",
        crate::timing::describe(clock.ms(), clock.steps())
    );
    assert!(!alive(&pid.to_string()), "it quit there");
    assert!(!alive(&tool), "and its tool was ended");
    let t = crate::Hands.get(&at).await.unwrap().expect("its chat");
    assert_eq!(t["state"], "live");
    assert_eq!(t["labels"][view::CONVERSATION_LABEL], id.as_str());
    crate::end_and_remove(&at).await.unwrap();
}

/// Someone who uses Sheepy today upgrades to this one (scripts/real-machine.sh):
/// on vps, a chat whose helper is older (version 7, as today's release
/// starts them) sits idle, and a chat's agent failed; today's session file
/// remembers both, and a conversation closed long ago. The loops run as a
/// release runs them, watching only (SHEEPY_RECONCILE unset): they see
/// what they'd do (tidy the idle chat's archive row, start the failed one
/// again) and write it down, but herdr-core is only read, each
/// terminal and helper is as it was, and today's file is unchanged; its
/// sessions are in the record.
#[tokio::test]
#[ignore]
async fn real_an_existing_users_sessions_are_left_alone() {
    use super::record::By;
    use super::watch;
    use tokio::io::{AsyncBufReadExt, BufReader};
    let var = |k: &str| {
        std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-machine.sh"))
    };
    let (hc, work) = (var("SHEEPY_REAL_HC"), var("SHEEPY_REAL_WORK"));
    assert!(!super::act::acting(), "as a release runs: watching only");
    let _home = fake::Home::new();
    let calls = crate::hc::home().unwrap().join("herdr-core-calls");
    let calls_arg = calls.display().to_string();
    // Each call's arguments, one line each (unit separators between them).
    let _herdr = Herdr::new(&format!(
        "printf '%s\\037' \"$@\" >> '{calls_arg}'; echo >> '{calls_arg}'; exec '{hc}' \"$@\""
    ));
    let older = "77777777-1111-4222-8333-444444444444";
    let failed = "77777777-5555-4666-8777-888888888888";
    let closed = "77777777-9999-4aaa-8bbb-cccccccccccc";
    // The idle chat, its helper today's release's (version 7).
    let key = crate::agentd::new_key();
    let mut argv = crate::agentd::helper_argv(
        &key,
        "claude",
        "claude",
        Some(older),
        None,
        None,
        None,
        None,
    );
    let parts: usize = argv[4].parse().unwrap();
    let now_version = format!("\nVERSION = {}\n", watch::helper_version());
    assert!(crate::agentd::HELPER.contains(&now_version));
    let source = crate::agentd::HELPER.replace(&now_version, "\nVERSION = 7\n");
    argv.splice(4..5 + parts, crate::agentd::source_parts(&source));
    let conversation = format!("{}={older}", view::CONVERSATION_LABEL);
    let mut args: Vec<String> = [
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--on",
        "vps",
        "--cwd",
        &work,
    ]
    .map(String::from)
    .into();
    args.extend(crate::helper_labels(&key, crate::Agent::Claude));
    args.extend(["--label".into(), conversation, "--".into()]);
    args.extend(argv);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = crate::hc::run(&refs).await.unwrap();
    assert!(out.ok(), "{out:?}");
    let idle_at = serde_json::from_str::<Value>(out.stdout.trim()).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    crate::ready(
        &mut crate::timing::Clock::new(),
        Some("vps"),
        &key,
        &idle_at,
    )
    .await
    .expect("ready");
    // The failed chat: its program ended with an error.
    let failed_key = crate::agentd::new_key();
    let conversation = format!("{}={failed}", view::CONVERSATION_LABEL);
    let mut args: Vec<String> = [
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--on",
        "vps",
        "--cwd",
        &work,
    ]
    .map(String::from)
    .into();
    args.extend(crate::helper_labels(&failed_key, crate::Agent::Claude));
    args.extend([
        "--label".into(),
        conversation,
        "--".into(),
        "sh".into(),
        "-c".into(),
        "exit 3".into(),
    ]);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = crate::hc::run(&refs).await.unwrap();
    assert!(out.ok(), "{out:?}");
    let failed_at = serde_json::from_str::<Value>(out.stdout.trim()).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    // What's running, as herdr-core and the helpers say: the idle one
    // idle, on version 7.
    let terminals = async || -> Vec<(String, Value, Value)> {
        let out = crate::hc::run(&["ls", "--json", "--all"]).await.unwrap();
        assert!(out.ok(), "{out:?}");
        let v: Value = serde_json::from_str(out.stdout.trim()).unwrap();
        let list = v
            .get("terminals")
            .unwrap_or(&v)
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut l: Vec<_> = list
            .iter()
            .filter(|t| t["address"].as_str().is_some_and(|a| a.starts_with("vps/")))
            .map(|t| {
                (
                    t["address"].as_str().unwrap_or_default().to_string(),
                    t["pid"].clone(),
                    t["state"].clone(),
                )
            })
            .collect();
        l.sort_by(|a, b| a.0.cmp(&b.0));
        l
    };
    let helpers = async || -> Vec<(String, Value, Value, Value)> {
        let mut l: Vec<_> = crate::agentd::states(Some("vps"))
            .await
            .unwrap()
            .iter()
            .map(|h| {
                (
                    h["key"].as_str().unwrap().to_string(),
                    h["pid"].clone(),
                    h["state"].clone(),
                    h["version"].clone(),
                )
            })
            .collect();
        l.sort_by(|a, b| a.0.cmp(&b.0));
        l
    };
    let waiting = std::time::Instant::now();
    loop {
        let t = terminals().await;
        let ended = t.iter().any(|(a, _, s)| *a == failed_at && s != "live");
        if ended {
            break;
        }
        assert!(
            waiting.elapsed() < std::time::Duration::from_secs(20),
            "the failed chat ends: {t:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    let terminals_before = terminals().await;
    let helpers_before = helpers().await;
    assert!(
        helpers_before
            .iter()
            .any(|h| h.0 == key && h.2 == "idle" && h.3 == 7),
        "{helpers_before:?}"
    );
    // Today's session file, as today's release keeps it.
    let dir = crate::hc::sheepy_dir().unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    let today = dir.join("sheepy.db");
    {
        let mut c = crate::store::open(&today).unwrap();
        let record = |session: &str, address: Option<&str>, state: &str| crate::store::Change {
            record: crate::store::Record {
                session: session.into(),
                machine: Some("vps".into()),
                agent: Some("claude".into()),
                address: address.map(String::from),
                cwd: Some(work.clone()),
                title: Some(format!("Session {}", &session[..8])),
                group: None,
                state: state.into(),
                why: None,
                holder: None,
                seen: 1_790_000_000_000,
                changed: 1_790_000_000_000,
            },
            from: None,
        };
        crate::store::apply(
            &mut c,
            &[
                record(older, Some(&idle_at), "open"),
                record(failed, Some(&failed_at), "open"),
                record(closed, None, "closed"),
            ],
            1_790_000_000_000,
        )
        .unwrap();
    }
    let file = |p: &std::path::Path| std::fs::read(p).ok();
    let today_before = file(&today).expect("today's file");
    assert_eq!(
        file(&dir.join("sheepy.db-wal")).unwrap_or_default(),
        Vec::<u8>::new(),
        "all in the file"
    );
    // herdr-core's stream, as Sheepy's setup follows it, and the loops.
    std::fs::write(&calls, "").unwrap();
    let known: watch::Shared = Box::leak(Box::default());
    let stream = tokio::spawn(async move {
        let mut child = crate::hc::core_command()
            .args(["events", "--json"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                watch::seen_in(known, &v);
            }
        }
    });
    let loops = tokio::spawn(watch::watch(dir.clone(), "test".into(), |_| {}, known));
    // What they'd do, once vps has settled: both, each written down once.
    let would = || -> Vec<Value> {
        let Ok(r) = Record::reader(&dir.join("sessions.db")) else {
            return vec![];
        };
        r.events(None, Some("would"), 100)
            .unwrap()
            .into_iter()
            .map(|e| {
                assert_eq!(
                    (e.machine.as_str(), e.by.as_str()),
                    ("vps", By::Reconciler.as_str())
                );
                e.detail
            })
            .collect()
    };
    // The idle chat's conversation is in the archive, as every session of
    // today's file is (migrate.rs), while it runs: tidied first, then moved
    // to the current helper; neither, watching.
    let wanted = |w: &[Value]| {
        w.iter().any(|p| {
            p["kind"] == "tidy" && p["live"] == idle_at.as_str() && p["conversation"] == older
        }) && w
            .iter()
            .any(|p| p["kind"] == "retry" && p["address"] == failed_at.as_str())
    };
    // herdr-core was only read: its stream, its machines and terminals,
    // and the helpers' states on vps. What it was asked so far.
    let only_read = || {
        let log = std::fs::read_to_string(&calls).unwrap();
        let states = crate::agentd::STATES;
        let mut seen = std::collections::BTreeSet::new();
        for line in log.lines().filter(|l| !l.is_empty()) {
            let a: Vec<&str> = line.trim_end_matches('\u{1f}').split('\u{1f}').collect();
            let read = match a.as_slice() {
                ["events", "--json", ..] | ["ls", ..] | ["get", ..] | ["read", ..] => true,
                ["machine", "ls", ..] | ["server", "status", ..] | ["--version"] => true,
                ["exec", rest @ ..] => rest.contains(&states),
                _ => false,
            };
            assert!(read, "herdr-core asked to do something: {a:?}");
            seen.insert(a.first().copied().unwrap_or_default().to_string());
        }
        seen
    };
    let waiting = std::time::Instant::now();
    while !wanted(&would()) {
        only_read();
        assert!(
            waiting.elapsed() < std::time::Duration::from_secs(90),
            "what the loops would do: {:?}",
            would()
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    // Two passes more, to see they still do nothing.
    tokio::time::sleep(watch::EVERY * 2).await;
    loops.abort();
    stream.abort();
    let _ = loops.await;
    let seen = only_read();
    assert!(seen.contains("exec") && seen.contains("events"), "{seen:?}");
    assert_eq!(
        terminals().await,
        terminals_before,
        "each terminal as it was"
    );
    let helpers_after = helpers().await;
    assert_eq!(
        helpers_after, helpers_before,
        "each helper as it was, the older one still 7"
    );
    assert_eq!(
        file(&today).as_deref(),
        Some(today_before.as_slice()),
        "today's file unchanged"
    );
    assert_eq!(
        file(&dir.join("sheepy.db-wal")).unwrap_or_default(),
        Vec::<u8>::new(),
        "and nothing written beside it"
    );
    // Its sessions are in the record: the closed one archived, closed.
    let r = Record::reader(&dir.join("sessions.db")).unwrap();
    let archived = r.archived().unwrap();
    assert!(
        archived
            .iter()
            .any(|a| a.agent_session_id == closed && a.closed),
        "{archived:?}"
    );
    let w = would();
    for plan in ["tidy", "retry"] {
        assert_eq!(
            w.iter().filter(|p| p["kind"] == plan).count(),
            1,
            "written down once: {w:?}"
        );
    }
    crate::end_and_remove(&idle_at).await.unwrap();
    crate::end_and_remove(&failed_at).await.unwrap();
}

/// The reconciler as a real update sees it: no action anywhere, each
/// machine settled with the terminals `before` had live there, and what
/// it's told is updated, in order.
struct Pictured {
    before: Picture,
    updating: std::sync::Mutex<Vec<(String, bool)>>,
}

impl crate::core_update::Around for Pictured {
    fn acting(&self, _: Option<&str>) -> bool {
        false
    }
    fn live(&self, machine: &str) -> Option<Vec<crate::core_update::Identity>> {
        Some(
            self.before
                .on(machine)
                .filter(|t| t["state"] == "live")
                .map(|t| crate::core_update::Identity {
                    address: t["address"].as_str().unwrap().to_string(),
                    created_ms: t["created_ms"].as_u64().unwrap(),
                })
                .collect(),
        )
    }
    fn updating(&self, machine: &str, on: bool) {
        self.updating.lock().unwrap().push((machine.into(), on));
    }
}

/// Against a real herdr-core and machine (scripts/real-update.sh sets them
/// up, both at SHEEPY_REAL_FROM, a stand-in agent running on each): the
/// reconciler's update (core_update.rs) brings this computer, then the
/// machine, to SHEEPY_REAL_TO; both agents keep running in their terminals,
/// as the same processes; the terminal list is the same before and after,
/// by address and start; and once each machine has settled, nothing would
/// be done.
#[tokio::test]
#[ignore]
async fn real_update_here_then_the_machine_its_agents_kept() {
    let var =
        |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-update.sh"));
    let (hc, from, to) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_FROM"),
        var("SHEEPY_REAL_TO"),
    );
    let (here_at, there_at) = (var("SHEEPY_REAL_HERE"), var("SHEEPY_REAL_THERE"));
    let (here_id, there_id) = (var("SHEEPY_REAL_HERE_ID"), var("SHEEPY_REAL_THERE_ID"));
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    assert_eq!(crate::core_update::wanted(), to, "herdr-core.json");
    let front = async |at: &str| {
        let got = crate::hc::run(&["get", at, "--json"]).await.unwrap();
        let t: Value = serde_json::from_str(got.stdout.trim()).unwrap();
        (
            t["state"].as_str().map(String::from),
            t["foreground"]["pid"].as_u64(),
        )
    };
    let listed = |p: &Picture| {
        let mut l: Vec<(String, Option<i64>, String)> = p
            .terminals
            .values()
            .map(|t| {
                (
                    t["address"].as_str().unwrap_or_default().to_string(),
                    t["created_ms"].as_i64(),
                    t["state"].as_str().unwrap_or_default().to_string(),
                )
            })
            .collect();
        l.sort();
        l
    };
    let before = (front(&here_at).await, front(&there_at).await);
    println!("before: {before:?}");
    assert!(before.0.1.is_some() && before.1.1.is_some(), "{before:?}");
    let picture_before = picture().await;
    let conversations = |p: &Picture| {
        let mut c: Vec<(String, Option<String>)> = view::sessions(p, &Helpers::new(), &[], &[])
            .into_iter()
            .filter(|s| s.live())
            .map(|s| (s.machine, s.agent_session_id))
            .collect();
        c.sort();
        c
    };
    assert_eq!(
        conversations(&picture_before),
        [
            ("".to_string(), Some(here_id.clone())),
            ("vps".to_string(), Some(there_id.clone()))
        ]
    );

    // What the reconciler's picture had live on each before: the rollout
    // looks each up again after its update (core_update.rs `compare`).
    let around = Pictured {
        before: picture_before.clone(),
        updating: Default::default(),
    };
    let mut queue = crate::core_update::Queue::default();
    let steps = crate::core_update::bring_up(&to, &mut queue, &around).await;
    println!("{steps:#?}");
    let step = |on: Option<&str>| crate::core_update::Step {
        on: on.map(String::from),
        from: from.clone(),
        to: Some(to.clone()),
        ..Default::default()
    };
    assert_eq!(steps, [step(None), step(Some("vps"))], "nothing lost");
    assert!(!queue.pending() && !queue.halted());
    assert_eq!(
        around.updating.lock().unwrap().clone(),
        [
            (String::new(), true),
            (String::new(), false),
            ("vps".to_string(), true),
            ("vps".to_string(), false)
        ],
        "one at a time, this computer first"
    );
    // Up to date: a second look does nothing.
    assert_eq!(
        crate::core_update::bring_up(&to, &mut queue, &around).await,
        []
    );

    // The agents: the same processes, still running in their terminals.
    let after = (front(&here_at).await, front(&there_at).await);
    println!("after: {after:?}");
    assert_eq!(after, before, "the agents kept running");
    let picture_after = picture().await;
    assert_eq!(
        listed(&picture_after),
        listed(&picture_before),
        "the same terminals"
    );
    assert_eq!(
        conversations(&picture_after),
        conversations(&picture_before)
    );
    let now = super::record::now_ms();
    let known = decide::Known {
        archive: &[],
        forks: &[],
        actions: &[],
        retries: &Default::default(),
        helper_version: super::watch::helper_version(),
    };
    let all = view::sessions(&picture_after, &Helpers::new(), &[], &[]);
    for m in ["", "vps"] {
        let plans = decide::decide(
            &settled(m, now),
            &all,
            &picture_after,
            &Helpers::new(),
            &known,
            now,
        );
        assert!(
            plans
                .iter()
                .all(|p| matches!(p, decide::Plan::Label { .. })),
            "{m}: {plans:?}"
        );
    }
    let machines = crate::hc::run(&["machine", "ls", "--json"]).await.unwrap();
    assert!(
        machines.stdout.contains(&format!("\"version\":\"{to}\"")),
        "{}",
        machines.stdout
    );
}

/// Whether `plan` acts on the session at `at` or on its conversation `id`.
fn about(plan: &decide::Plan, at: &str, id: &str) -> bool {
    match plan {
        decide::Plan::Tidy {
            conversation, live, ..
        } => conversation == id || live == at,
        _ => plan.address() == Some(at),
    }
}

/// A helper herdr-core loses with its holder, against a real herdr-core and
/// machine (scripts/real-machine.sh: `vps`'s Claude Code a stand-in that
/// speaks the helper's protocol, SHEEPY_REAL_MACHINE_HC its own herdr-core):
/// started as Sheepy starts a chat on a conversation, its holder is killed
/// as a crash would kill it. herdr-core starts the helper again in the same
/// terminal, from the command the helper reported (OSC 7577), on the same
/// conversation, and the helper's status comes back (OSC 7501); and at every
/// look while that happens, Sheepy would do nothing: no retry, no archive,
/// no second copy (decision 3).
/// Whether `argv0` is a Python: `python3` as started, or on macOS the
/// framework's own program it becomes (`…/Python.app/Contents/MacOS/Python`).
fn a_python(argv0: &str) -> bool {
    std::path::Path::new(argv0)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().starts_with("python"))
}

#[test]
fn a_python_is_python3_or_macos_frameworks_own() {
    assert!(a_python("python3"));
    assert!(a_python("/usr/bin/python3.12"));
    assert!(a_python(
        "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python"
    ));
    assert!(!a_python("/bin/sh"));
    assert!(!a_python("claude"));
}

#[tokio::test]
#[ignore]
async fn real_helper_lost_with_its_holder_comes_back_on_its_conversation() {
    let var = |k: &str| {
        std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-machine.sh"))
    };
    let (hc, machine_hc, work) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_MACHINE_HC"),
        var("SHEEPY_REAL_WORK"),
    );
    let id = "33333333-4444-4555-8666-777777777777";
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    let (at, key) = crate::start_helper(
        Some("vps"),
        &work,
        Some("Tests"),
        crate::Agent::Claude,
        id,
        Some("Kept"),
        crate::Start::Resume,
        None,
        // As a Claude Code agent: herdr-core starts it again as one too.
        &crate::RunsWith {
            agent_name: Some("oncall".into()),
            ..Default::default()
        },
    )
    .await
    .expect("started");
    crate::ready(&mut crate::timing::Clock::new(), Some("vps"), &key, &at)
        .await
        .expect("ready");
    let get = async || -> Option<Value> {
        let got = crate::hc::run(&["get", &at, "--json"]).await.ok()?;
        serde_json::from_str(got.stdout.trim()).ok()
    };
    let until = |what: &'static str| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        move || assert!(std::time::Instant::now() < deadline, "{what} within 60 s")
    };
    // herdr-core has had its reports: its status says it's idle (OSC 7501),
    // written after its first OSC 7577 report.
    let waiting = until("its status");
    let before = loop {
        let t = get().await.expect("its record");
        if t["status"]["state"] == "idle" && t["status"]["app"] == "claude" {
            break t;
        }
        waiting();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    };
    assert_eq!(before["keep"], true, "{before}");
    let old_pid = before["pid"].as_i64().expect("its pid");
    let status = fake::command(&machine_hc)
        .args(["server", "status", "--json"])
        .output()
        .unwrap();
    let status: Value = serde_json::from_slice(&status.stdout).unwrap();
    let holder = status["holder"]["pid"].as_i64().expect("vps's holder");
    // As a crash would end it: no chance to tidy up.
    let killed = fake::command("sh")
        .args(["-c", r#"kill -9 "$1""#, "sh", &holder.to_string()])
        .status()
        .unwrap();
    assert!(killed.success());
    let known = decide::Known {
        archive: &[],
        forks: &[],
        actions: &[],
        retries: &Default::default(),
        helper_version: super::watch::helper_version(),
    };
    let mut seen = vec![];
    let back = until("the helper started again");
    let after = loop {
        let p = picture().await;
        let Ok(states) = crate::agentd::states(Some("vps")).await else {
            continue;
        };
        let helpers: Helpers = states
            .into_iter()
            .filter_map(|h| Some((("vps".into(), h["key"].as_str()?.to_string()), h)))
            .collect();
        let all = view::sessions(&p, &helpers, &[], &[]);
        let now = super::record::now_ms();
        let plans = decide::decide(&settled("vps", now), &all, &p, &helpers, &known, now);
        let ours = all
            .iter()
            .find(|s| s.address.as_deref() == Some(at.as_str()));
        // The stand-in agent on vps (not kept) ended with the holder, and is
        // archived: nothing touches this one.
        let on_it: Vec<_> = plans.iter().filter(|plan| about(plan, &at, id)).collect();
        assert!(on_it.is_empty(), "{on_it:?}: {ours:?}");
        if let Some(s) = ours {
            let word = format!("{:?}", s.now)
                .split([' ', '{'])
                .next()
                .unwrap()
                .to_string();
            if seen.last() != Some(&word) {
                seen.push(word);
            }
        }
        let t = &p.terminals[&at];
        let state = helpers.get(&("vps".into(), key.clone()));
        // herdr-core reads what's in front about twice a second: once it
        // has, too. Its own resume step (`herdr-core __resume`) runs as that
        // process first, then becomes the helper: what's in front is read
        // again after that.
        if t["state"] == "live"
            && t["pid"].as_i64().is_some_and(|p| p != old_pid)
            && state.is_some_and(|h| h["state"] == "idle" && h["pid"] == t["pid"])
            && t["status"]["state"] == "idle"
            && t["foreground"]["pid"] == t["pid"]
            && t["foreground"]["argv"][0].as_str().is_some_and(a_python)
        {
            break t.clone();
        }
        back();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    };
    println!("{at} while herdr-core started it again: {seen:?}\n{after:#}");
    let folder = std::path::Path::new(&var("SHEEPY_REAL_MACHINE_HOME"))
        .join(format!(".sheepy/agents/{key}"));
    let copy = folder.join("helper.py");
    let front: Vec<&str> = after["foreground"]["argv"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(a_python(front[0]), "{front:?}");
    assert_eq!(
        front[1..6],
        [
            "-I",
            copy.to_str().unwrap(),
            folder.to_str().unwrap(),
            "claude",
            "."
        ],
        "its copy, in its folder: {front:?}"
    );
    // Started again on its conversation, as the agent it ran as (OSC 7577).
    let after_flag = |flag: &str| front.iter().position(|a| *a == flag).map(|i| front[i + 1]);
    assert_eq!(after_flag("--resume"), Some(id), "{front:?}");
    assert_eq!(after_flag("--agent"), Some("oncall"), "{front:?}");
    let starts: Vec<Vec<String>> =
        std::fs::read_to_string(format!("{}/claude-starts", var("SHEEPY_REAL_MACHINE_HOME")))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
    assert_eq!(starts.len(), 2, "{starts:?}");
    for s in &starts {
        let i = s.iter().position(|a| a == "--resume").expect("resumed");
        assert_eq!(s[i + 1], id, "{s:?}");
        let i = s.iter().position(|a| a == "--agent").expect("as its agent");
        assert_eq!(s[i + 1], "oncall", "{s:?}");
    }
    let p = picture().await;
    let helpers: Helpers = crate::agentd::states(Some("vps"))
        .await
        .unwrap()
        .into_iter()
        .filter_map(|h| Some((("vps".into(), h["key"].as_str()?.to_string()), h)))
        .collect();
    // Its state says so, for the window's label and the next restart.
    assert_eq!(
        helpers[&("vps".to_string(), key.clone())]["agent_name"],
        "oncall"
    );
    let all = view::sessions(&p, &helpers, &[], &[]);
    let s = all
        .iter()
        .find(|s| s.address.as_deref() == Some(at.as_str()))
        .unwrap();
    assert_eq!(
        (
            s.agent_session_id.as_deref(),
            s.helper_state.as_deref(),
            s.live()
        ),
        (Some(id), Some("idle"), true)
    );
    assert!(view::copies(&p, &helpers).is_empty(), "one copy");
    assert_eq!(
        all.iter()
            .filter(|s| s.agent_session_id.as_deref() == Some(id))
            .count(),
        1,
        "{all:?}"
    );
    let now = super::record::now_ms();
    let plans = decide::decide(&settled("vps", now), &all, &p, &helpers, &known, now);
    assert!(!plans.iter().any(|plan| about(plan, &at, id)), "{plans:?}");
    crate::hc::run(&["kill", &at]).await.unwrap();
    crate::hc::run(&["rm", &at]).await.unwrap();
}

/// A switch to another agent, against a real herdr-core and machine
/// (scripts/real-machine.sh: `vps`'s Claude Code the stand-in, which notes
/// each start and each message): a chat running as `reviewer` on a
/// conversation with a log is switched to `writer`. A fresh Claude Code
/// starts as writer (no --resume: that would keep reviewer's system
/// prompt), its first message the conversation so far; the old chat is
/// gone, its log kept. With vps's holder lost, herdr-core starts the new
/// one again on its own conversation, as writer.
#[tokio::test]
#[ignore]
async fn real_switch_to_another_agent_hands_the_conversation_to_a_fresh_one() {
    let var = |k: &str| {
        std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-machine.sh"))
    };
    let (hc, machine_hc, home, work) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_MACHINE_HC"),
        var("SHEEPY_REAL_MACHINE_HOME"),
        var("SHEEPY_REAL_WORK"),
    );
    let home = std::path::Path::new(&home);
    let id = "55555555-6666-4777-8888-999999999999";
    // The stand-in's own conversation id, when it isn't resuming one.
    let fresh = "44444444-5555-4666-8777-888888888888";
    let projects = home.join(".claude/projects/-switch");
    std::fs::create_dir_all(&projects).unwrap();
    let log = projects.join(format!("{id}.jsonl"));
    let line = |v: Value| v.to_string();
    std::fs::write(
        &log,
        [
            line(serde_json::json!({"type": "user", "sessionId": id, "message": {"role": "user", "content": "Fix the build"}})),
            line(serde_json::json!({"type": "assistant", "sessionId": id, "message": {"role": "assistant", "content": [
                {"type": "text", "text": "The retry was missing."},
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "npm test"}}]}})),
        ]
        .join("\n")
            + "\n",
    )
    .unwrap();
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    let (at, key) = crate::start_helper(
        Some("vps"),
        &work,
        Some("Tests"),
        crate::Agent::Claude,
        id,
        Some("Handed"),
        crate::Start::Resume,
        None,
        &crate::RunsWith {
            agent_name: Some("reviewer".into()),
            ..Default::default()
        },
    )
    .await
    .expect("started");
    crate::ready(&mut crate::timing::Clock::new(), Some("vps"), &key, &at)
        .await
        .expect("ready");
    let until = |what: &'static str| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        move || assert!(std::time::Instant::now() < deadline, "{what} within 60 s")
    };
    let waiting = until("its log known");
    loop {
        let states = crate::agentd::states(Some("vps")).await.unwrap_or_default();
        let h = states.iter().find(|h| h["key"] == key.as_str());
        if h.is_some_and(|h| h["state"] == "idle" && h["log"] == log.to_str().unwrap()) {
            break;
        }
        waiting();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    let starts = || -> Vec<Vec<String>> {
        std::fs::read_to_string(home.join("claude-starts"))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    };
    let flag = |s: &[String], f: &str| s.iter().position(|a| a == f).map(|i| s[i + 1].clone());
    let before = starts().len();
    let new = crate::switch::switch_to(&at, &key, Some("writer".into()))
        .await
        .expect("switched");
    assert_ne!(new, at);
    // The old chat is gone; its conversation's log is where it was.
    let got = crate::hc::run(&["get", &at, "--json"]).await.unwrap();
    assert!(crate::is_not_found(&got), "{}", got.stdout);
    assert!(log.exists(), "its log kept");
    // A fresh Claude Code, as writer.
    let now = starts();
    assert_eq!(now.len(), before + 1, "{now:?}");
    let started = &now[before];
    assert_eq!(
        flag(started, "--agent").as_deref(),
        Some("writer"),
        "{started:?}"
    );
    assert_eq!(flag(started, "--resume"), None, "{started:?}");
    // Its first message: the conversation so far.
    let waiting = until("the handoff");
    let handed = loop {
        let said = std::fs::read_to_string(home.join("claude-messages")).unwrap_or_default();
        let texts: Vec<String> = said
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|m| m["session"] == fresh)
            .map(|m| match &m["message"]["content"] {
                Value::String(t) => t.clone(),
                Value::Array(b) => b.iter().filter_map(|b| b["text"].as_str()).collect(),
                _ => String::new(),
            })
            .collect();
        if let Some(t) = texts.first() {
            break t.clone();
        }
        waiting();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    };
    assert!(
        handed.starts_with(&format!(
            "<sheepy-handoff from=\"{id}\" was=\"reviewer\" to=\"writer\" end=\"{}\">",
            std::fs::metadata(&log).unwrap().len()
        )),
        "{handed}"
    );
    assert!(handed.contains("You:\nFix the build\n\nClaude (as reviewer):\nThe retry was missing.\n\n- Bash: npm test"), "{handed}");
    // Its holder lost: herdr-core starts it again on its own conversation, as writer.
    let waiting = until("its first message taken");
    loop {
        let states = crate::agentd::states(Some("vps")).await.unwrap_or_default();
        let h = states
            .iter()
            .find(|h| h["state"] == "idle" && h["session"] == fresh);
        if h.is_some() {
            break;
        }
        waiting();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    // herdr-core has the helper's report of how to start it again.
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let status = fake::command(&machine_hc)
        .args(["server", "status", "--json"])
        .output()
        .unwrap();
    let status: Value = serde_json::from_slice(&status.stdout).unwrap();
    let holder = status["holder"]["pid"].as_i64().expect("vps's holder");
    let killed = fake::command("sh")
        .args(["-c", r#"kill -9 "$1""#, "sh", &holder.to_string()])
        .status()
        .unwrap();
    assert!(killed.success());
    let back = until("started again");
    let again = loop {
        let all = starts();
        if let Some(s) = all[before + 1..]
            .iter()
            .find(|s| flag(s, "--agent").as_deref() == Some("writer"))
        {
            break s.clone();
        }
        back();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    };
    assert_eq!(
        flag(&again, "--resume").as_deref(),
        Some(fresh),
        "{again:?}"
    );
    // Nothing of reviewer's conversation started again.
    assert!(
        !starts()[before..].iter().any(|s| s.iter().any(|a| a == id)),
        "{:?}",
        starts()
    );
    let _ = crate::person::close_here(&new).await;
}

/// How long Sheepy takes to start, against a real herdr-core and machine
/// (scripts/real-machine.sh), with a record of 500 sessions that ended:
/// the window's first look (decision 9: under 0.5 s; every session there
/// with its machine "checking…"), then each machine live (this computer in
/// about 1 s), as Sheepy's setup starts herdr-core's stream and the loops.
/// Printed for the commit.
#[tokio::test]
#[ignore]
async fn real_start_times() {
    use super::record::{Archived, By};
    use super::watch;
    use tokio::io::{AsyncBufReadExt, BufReader};
    let hc =
        std::env::var("SHEEPY_REAL_HC").expect("SHEEPY_REAL_HC: run by scripts/real-machine.sh");
    let _home = fake::Home::new();
    let _herdr = Herdr::new(&format!("exec '{hc}' \"$@\""));
    let dir = crate::hc::sheepy_dir().unwrap();
    const ENDED: i64 = 500;
    {
        let mut r = Record::open(&dir.join("sessions.db"), "test").unwrap();
        for n in 0..ENDED {
            let a = Archived {
                machine: if n % 2 == 0 { "" } else { "vps" }.into(),
                agent: "claude".into(),
                agent_session_id: format!("{n:08x}-0000-4000-8000-000000000000"),
                cwd: "/srv/shop".into(),
                title: Some(format!("Session {n}")),
                grp: None,
                closed: n % 3 == 0,
                why: "its agent quit".into(),
                ended: 1_790_000_000_000 + n,
            };
            r.archive_put(&a, By::Reconciler, a.ended).unwrap();
        }
    }
    let known: watch::Shared = Box::leak(Box::default());
    let start = std::time::Instant::now();
    let stream = tokio::spawn(async move {
        let mut child = crate::hc::core_command()
            .args(["events", "--json"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                watch::seen_in(known, &v);
            }
        }
    });
    let loops = tokio::spawn(watch::watch(dir, "test".into(), |_| {}, known));
    let first = crate::sessions_state_of(&watch::now_in(known)).unwrap();
    let window = start.elapsed();
    let shown = first["sessions"].as_array().unwrap();
    assert!(shown.len() as i64 >= ENDED, "{}", shown.len());
    assert!(
        shown.iter().all(|s| s["reach"]["now"] == "checking"),
        "nothing is known of any machine yet: {first}"
    );
    let mut live: Vec<(&str, std::time::Duration)> = vec![];
    while live.len() < 2 {
        let k = watch::now_in(known);
        for m in ["", "vps"] {
            if !live.iter().any(|(x, _)| *x == m) && watch::reach(&k, m) == watch::Reach::Live {
                live.push((m, start.elapsed()));
            }
        }
        assert!(
            start.elapsed() < std::time::Duration::from_secs(30),
            "{:?}",
            k.machines
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let at = |m: &str| live.iter().find(|(x, _)| *x == m).unwrap().1;
    println!(
        "start: the window's first look {window:?} ({} sessions), this computer live {:?}, vps live {:?}",
        shown.len(),
        at(""),
        at("vps")
    );
    assert!(window < std::time::Duration::from_millis(500), "{window:?}");
    assert!(
        at("") < std::time::Duration::from_millis(1500),
        "{:?}",
        at("")
    );
    loops.abort();
    stream.abort();
}
