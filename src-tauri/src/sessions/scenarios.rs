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
    let kill = after_run.iter().position(|c| *c == "kill").expect("killed");
    assert_eq!(after_run.last(), Some(&"rm"), "removed last: {kinds:?}");
    assert!(
        after_run[..kill].contains(&"keep"),
        "kept no more, then killed: {kinds:?}"
    );
    assert_eq!(crate::Hands.get(&at).await.unwrap(), None);
}

/// The machine drops before the kill: the close fails, it still runs, and
/// nothing is archived; back, closing it again closes it.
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
    assert!(e.starts_with("Couldn't close it"), "{e}");
    assert!(r.archived().unwrap().is_empty());
    assert!(r.actions().unwrap().is_empty());
    herdr.reconnect();
    let t = crate::Hands.get(&at).await.unwrap().unwrap();
    assert_eq!(t["state"], "live");
    crate::person::close(&mut r, &crate::Hands, &at, &super::record::now_ms)
        .await
        .unwrap();
    assert!(r.archived().unwrap()[0].closed);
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

    let mut queue = crate::core_update::Queue::default();
    let steps = crate::core_update::bring_up(&to, &mut queue).await;
    println!("{steps:#?}");
    let step = |on: Option<&str>| crate::core_update::Step {
        on: on.map(String::from),
        from: from.clone(),
        to: Some(to.clone()),
        error: None,
    };
    assert_eq!(steps, [step(None), step(Some("vps"))]);
    assert!(!queue.pending());
    // Up to date: a second look does nothing.
    assert_eq!(crate::core_update::bring_up(&to, &mut queue).await, []);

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
