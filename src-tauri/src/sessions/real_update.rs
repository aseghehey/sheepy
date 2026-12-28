//! herdr-core updated under a Sheepy in use, against real, isolated
//! herdr-cores (scripts/real-update.sh; ignored here, run by that script):
//! the zero-downtime update of decision 28, each of its parts checked.

use super::decide;
use super::record::Record;
use super::view::{self, Helpers, Now, Picture};
use super::watch::{self, Reach};
use crate::hc::fake::{self, Herdr};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// One of Sheepy's calls while the test ran: what, how it went, how long
/// it took, and when it began (since the test's start).
#[derive(Debug, Clone)]
struct Call {
    what: String,
    error: Option<String>,
    took: Duration,
    at: Duration,
}

type Calls = Arc<Mutex<Vec<Call>>>;

/// Runs `call` as `what`, noted in `calls`.
async fn noted<T>(
    calls: &Calls,
    start: Instant,
    what: String,
    call: impl std::future::Future<Output = Result<T, String>>,
) -> Option<T> {
    let at = start.elapsed();
    let began = Instant::now();
    let r = call.await;
    let took = began.elapsed();
    let (error, out) = match r {
        Ok(v) => (None, Some(v)),
        Err(e) => (Some(e), None),
    };
    calls.lock().unwrap().push(Call {
        what,
        error,
        took,
        at,
    });
    out
}

/// A probe of herdr-core itself, past Sheepy's gate: when it began and
/// ended (since the test's start), and whether it answered.
#[derive(Debug, Clone)]
struct Probe {
    began: Duration,
    ended: Duration,
    answered: bool,
    error: String,
}

/// The longest herdr-core went without answering a probe in `probes`
/// (each asked as the one before it was answered): from one answer to the
/// next, and when the longest began.
fn longest_silence(probes: &[Probe]) -> (Duration, Duration) {
    let answers: Vec<Duration> = probes
        .iter()
        .filter(|p| p.answered)
        .map(|p| p.ended)
        .collect();
    answers
        .windows(2)
        .map(|w| (w[1] - w[0], w[0]))
        .max()
        .unwrap_or_default()
}

#[test]
fn the_longest_silence_is_from_one_answer_to_the_next() {
    let p = |began: u64, ended: u64, answered: bool| Probe {
        began: Duration::from_millis(began),
        ended: Duration::from_millis(ended),
        answered,
        error: String::new(),
    };
    // Answered at 10 and 60; cut off at 70; held until 900, answered.
    let probes = [
        p(0, 10, true),
        p(10, 60, true),
        p(60, 70, false),
        p(70, 900, true),
        p(900, 950, true),
    ];
    assert_eq!(
        longest_silence(&probes),
        (Duration::from_millis(840), Duration::from_millis(60))
    );
    assert_eq!(longest_silence(&[]), (Duration::ZERO, Duration::ZERO));
    // Never answered again: no answer to end it, and the test says so.
    assert_eq!(
        longest_silence(&[p(0, 10, true), p(10, 20, false)]),
        (Duration::ZERO, Duration::ZERO)
    );
}

/// Lines in `file` that are exactly `line`.
fn lines_equal(file: &std::path::Path, line: &str) -> usize {
    std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .filter(|l| *l == line)
        .count()
}

/// Messages in the stand-in agent's log `file` (one JSON line each, as
/// the helper wrote it to the agent) whose text is `text`.
fn messages(file: &std::path::Path, text: &str) -> usize {
    std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|m| {
            let c = &m["message"]["content"];
            c == text
                || c.as_array().is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|p| p["type"] == "text" && p["text"] == text)
                })
        })
        .count()
}

/// The terminals in `p`, each by address: its start and state.
fn identities(p: &Picture) -> BTreeMap<String, (Option<i64>, String)> {
    p.terminals
        .values()
        .map(|t| {
            (
                t["address"].as_str().unwrap_or_default().to_string(),
                (
                    t["created_ms"].as_i64(),
                    t["state"].as_str().unwrap_or_default().to_string(),
                ),
            )
        })
        .collect()
}

/// herdr-core's picture now, from the first line of `events --json`.
async fn picture() -> Picture {
    let mut p = Picture::default();
    p.apply(&crate::picture_now().await.unwrap());
    p
}

/// Against real herdr-cores (scripts/real-update.sh sets them up, at
/// SHEEPY_REAL_FROM here and on `vps`, with a stand-in agent on each, and
/// on each two terminals that note the lines typed in them (one sent to,
/// one viewed) and one that notes each interrupt; chats' agents a stand-in
/// Claude Code that speaks the helper's protocol and notes each message):
/// Sheepy's loops, watching only as a
/// release runs them (decision 28), bring this computer, then vps, to
/// SHEEPY_REAL_TO when asked, while Sheepy is used, here and there, as a
/// person uses it: chats sent to, terminals typed in, sent to,
/// interrupted, read and viewed, their sessions and herdr-core's holders
/// read as the window reads them. Through it all:
///
/// - every agent stays the same process; every terminal keeps its address
///   and start;
/// - every message, key, interrupt and read Sheepy was asked for is done,
///   once: none fails, some wait;
/// - the picture the event feed keeps is herdr-core's own after;
/// - no session is ever anything but live; its machine only live or
///   updating (never checking, down, or lost);
/// - nothing is reopened, retried, archived or started twice, and the
///   loops would do nothing but label;
/// - herdr-core itself doesn't answer for at most a few seconds each time
///   (measured, past Sheepy's gate, and printed for the commit).
///
/// What the window was given meanwhile is written to SHEEPY_REAL_TRACE,
/// for scripts/legacy-decider-replay.mjs to give the window's own decider.
/// A view: what it showed, and whether it ended.
type Shown = (Vec<u8>, bool);

#[tokio::test]
#[ignore]
async fn real_update_here_then_the_machine_nothing_noticed() {
    let var =
        |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-update.sh"));
    let (hc, from, to) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_FROM"),
        var("SHEEPY_REAL_TO"),
    );
    let (here_at, there_at) = (var("SHEEPY_REAL_HERE"), var("SHEEPY_REAL_THERE"));
    let (here_id, there_id) = (var("SHEEPY_REAL_HERE_ID"), var("SHEEPY_REAL_THERE_ID"));
    let (echo_here, echo_there) = (var("SHEEPY_REAL_ECHO_HERE"), var("SHEEPY_REAL_ECHO_THERE"));
    let (int_here, int_there) = (var("SHEEPY_REAL_INT_HERE"), var("SHEEPY_REAL_INT_THERE"));
    let (view_here, view_there) = (var("SHEEPY_REAL_VIEW_HERE"), var("SHEEPY_REAL_VIEW_THERE"));
    let here_home = std::path::PathBuf::from(var("SHEEPY_REAL_HERE_HOME"));
    let there_home = std::path::PathBuf::from(var("SHEEPY_REAL_MACHINE_HOME"));
    assert_eq!(
        std::env::var("SHEEPY_REAL_ROLLOUT").as_deref(),
        Ok("1"),
        "the loops roll herdr-core out"
    );
    assert_eq!(std::env::var("SHEEPY_CORE_UPDATE").as_deref(), Ok("ask"));
    assert!(!super::act::acting(), "watching only, as a release runs");
    let home = fake::Home::new();
    let herdr = Herdr::real(&hc);
    assert_eq!(crate::core_update::wanted(), to, "herdr-core.json");
    let dir = crate::hc::sheepy_dir().unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    // A chat here runs in this computer's herdr-core, whose home is its
    // own: its folder there (~/.sheepy) is Sheepy's, here.
    std::os::unix::fs::symlink(&dir, here_home.join(crate::hc::DIR)).unwrap();
    let start = Instant::now();

    // The chats, one here and one on vps, as Sheepy starts them.
    let work_here = here_home.join("work");
    let work_there = there_home.join("work");
    let chat_ids = [
        "22222222-3333-4444-8555-666666666661",
        "22222222-3333-4444-8555-666666666662",
    ];
    let mut chats: Vec<(Option<String>, String, String)> = vec![];
    for (machine, work, id) in [
        (None, &work_here, chat_ids[0]),
        (Some("vps"), &work_there, chat_ids[1]),
    ] {
        let (at, key) = crate::start_helper(
            machine,
            work.to_str().unwrap(),
            Some("Tests"),
            crate::Agent::Claude,
            id,
            Some("Chat"),
            crate::Start::Resume,
            None,
            (None, None),
        )
        .await
        .expect("started");
        crate::ready(&mut crate::timing::Clock::new(), machine, &key, &at)
            .await
            .expect("ready");
        chats.push((machine.map(String::from), key, at));
    }

    // herdr-core's event feed, as Sheepy's setup follows it (watch.rs's
    // picture, the window's terminals), and the loops, watching only.
    let known = watch::global();
    // What the feed said, each line when it came: for a failure to show.
    let fed: Arc<Mutex<Vec<(Duration, Value)>>> = Arc::default();
    let feed = {
        let fed = fed.clone();
        tokio::spawn(async move {
            loop {
                let _ = crate::follow_core(crate::EVENTS_QUIET, |v| {
                    if v["method"] != "heartbeat" {
                        fed.lock().unwrap().push((start.elapsed(), v));
                    }
                })
                .await;
                fed.lock()
                    .unwrap()
                    .push((start.elapsed(), json!({"ended": true})));
                crate::again_after_feed_ended().await;
            }
        })
    };
    let notices: Arc<Mutex<Vec<super::act::Notice>>> = Arc::default();
    let told = notices.clone();
    let loops = tokio::spawn(watch::watch(
        dir.clone(),
        "test".into(),
        move |n| told.lock().unwrap().push(n),
        known,
    ));
    // Every machine live and settled, every session known.
    let conversations = |k: &watch::Known| {
        let mut c: Vec<(String, String)> = view::sessions(&k.picture, &k.helpers, &[], &[])
            .into_iter()
            .filter(|s| s.live())
            .filter_map(|s| Some((s.machine, s.agent_session_id?)))
            .collect();
        c.sort();
        c
    };
    let mut all_conversations = vec![
        (String::new(), here_id.clone()),
        (String::new(), chat_ids[0].to_string()),
        ("vps".to_string(), there_id.clone()),
        ("vps".to_string(), chat_ids[1].to_string()),
    ];
    all_conversations.sort();
    loop {
        let k = watch::now_in(known);
        let settled = ["", "vps"].iter().all(|m| {
            watch::reach(&k, m) == Reach::Live
                && k.machines
                    .get(*m)
                    .is_some_and(|x| decide::settled(x, super::record::now_ms()))
        });
        if settled && conversations(&k) == all_conversations {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(120),
            "settled: {:?} {:?}",
            k.machines,
            conversations(&k)
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let front = async |at: &str| {
        let got = crate::hc::run(&["get", at, "--json"]).await.unwrap();
        let t: Value = serde_json::from_str(got.stdout.trim()).unwrap();
        (
            t["state"].as_str().map(String::from),
            t["foreground"]["pid"].as_u64(),
        )
    };
    let mut agents = vec![];
    for at in [&here_at, &there_at] {
        agents.push(front(at).await);
    }
    for (_, _, at) in &chats {
        agents.push(front(at).await);
    }
    assert!(agents.iter().all(|a| a.1.is_some()), "{agents:?}");
    let picture_before = picture().await;
    let helpers_before: Vec<Vec<Value>> = vec![
        crate::agentd::states(None).await.unwrap(),
        crate::agentd::states(Some("vps")).await.unwrap(),
    ];
    println!("before: {agents:?}");

    // Views of the terminals typed in, as the window opens them.
    let ptys = Arc::new(crate::pty::Ptys::default());
    let shown: Arc<Mutex<HashMap<String, Shown>>> = Arc::default();
    for (id, at) in [("view-here", &view_here), ("view-there", &view_there)] {
        let into = shown.clone();
        let id = id.to_string();
        crate::pty::open_view(
            move |e: Value| {
                use base64::Engine;
                let mut all = into.lock().unwrap();
                let view = all
                    .entry(e["id"].as_str().unwrap().to_string())
                    .or_default();
                if let Some(d) = e["data"].as_str() {
                    view.0
                        .extend(base64::engine::general_purpose::STANDARD.decode(d).unwrap());
                }
                if e["exit"] == true {
                    view.1 = true;
                }
            },
            &ptys,
            id,
            at,
            100,
            30,
        )
        .unwrap();
    }

    // Sheepy in use: until `stop`, each of these, again and again.
    let stop = Arc::new(AtomicBool::new(false));
    let calls: Calls = Arc::default();
    let mut users = vec![];
    // The chats: a message to each.
    {
        let (stop, calls, chats) = (stop.clone(), calls.clone(), chats.clone());
        users.push(tokio::spawn(async move {
            let mut n = 0;
            while !stop.load(Ordering::Relaxed) {
                for (machine, key, _) in &chats {
                    let text = format!("c-{}-{n}", machine.as_deref().unwrap_or("here"));
                    let cmd = json!({"c": "send", "text": text});
                    noted(
                        &calls,
                        start,
                        format!("chat {text}"),
                        crate::agentd::command(machine.as_deref(), key, &cmd),
                    )
                    .await;
                }
                n += 1;
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            n
        }));
    }
    // The typing terminals: sent to, keys pressed, read, looked up.
    for at in [echo_here.clone(), echo_there.clone()] {
        let (stop, calls) = (stop.clone(), calls.clone());
        users.push(tokio::spawn(async move {
            let mut n = 0;
            while !stop.load(Ordering::Relaxed) {
                let text = format!("s-{n}");
                noted(
                    &calls,
                    start,
                    format!("send {at} {text}"),
                    crate::send_as(at.clone(), text, None, false),
                )
                .await;
                let mut keys = vec!["k".to_string()];
                keys.extend(n.to_string().chars().map(String::from));
                keys.push("enter".into());
                noted(
                    &calls,
                    start,
                    format!("keys {at} k{n}"),
                    crate::keys(at.clone(), keys),
                )
                .await;
                noted(
                    &calls,
                    start,
                    format!("screen {at}"),
                    crate::screen(at.clone(), 20),
                )
                .await;
                noted(&calls, start, format!("get {at}"), async {
                    let out = crate::hc::run(&["get", &at, "--json"]).await?;
                    out.ok()
                        .then_some(())
                        .ok_or_else(|| crate::core_error(&out))
                })
                .await;
                n += 1;
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            n
        }));
    }
    // The interrupted terminals: an interrupt each time (herdr-core
    // watches 10 s for its effect on a program that doesn't report).
    for at in [int_here.clone(), int_there.clone()] {
        let (stop, calls) = (stop.clone(), calls.clone());
        users.push(tokio::spawn(async move {
            let mut n = 0;
            while !stop.load(Ordering::Relaxed) {
                if noted(
                    &calls,
                    start,
                    format!("interrupt {at}"),
                    crate::interrupt(at.clone()),
                )
                .await
                .is_some()
                {
                    n += 1;
                }
            }
            n
        }));
    }
    // The views: typed in.
    {
        let (stop, calls, ptys) = (stop.clone(), calls.clone(), ptys.clone());
        users.push(tokio::spawn(async move {
            let mut n = 0;
            while !stop.load(Ordering::Relaxed) {
                for id in ["view-here", "view-there"] {
                    let r = crate::pty::input(&ptys, id, &format!("v-{n}\r"));
                    noted(&calls, start, format!("type {id} v-{n}"), async { r }).await;
                }
                n += 1;
                tokio::time::sleep(Duration::from_millis(700)).await;
            }
            n
        }));
    }
    // herdr-core itself, past Sheepy's gate: here, and on vps.
    let probes: Arc<Mutex<HashMap<&'static str, Vec<Probe>>>> = Arc::default();
    let mut probing = vec![];
    for (place, at) in [("here", here_at.clone()), ("vps", there_at.clone())] {
        let (stop, probes) = (stop.clone(), probes.clone());
        probing.push(tokio::spawn(async move {
            while !stop.load(Ordering::Relaxed) {
                let began = start.elapsed();
                let out = crate::hc::run_unheld(&["get", &at, "--json"]).await;
                let (answered, error) = match &out {
                    Ok(o) if o.ok() => (true, String::new()),
                    Ok(o) => (false, crate::core_error(o)),
                    Err(e) => (false, e.clone()),
                };
                probes
                    .lock()
                    .unwrap()
                    .entry(place)
                    .or_default()
                    .push(Probe {
                        began,
                        ended: start.elapsed(),
                        answered,
                        error,
                    });
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }));
    }
    // What's shown, as the window looks: each machine's reach and every
    // session, and, for the window's own decider, what it's given.
    let trace: Arc<Mutex<Vec<Value>>> = Arc::default();
    let reaches: Arc<Mutex<Vec<(Duration, String, Reach)>>> = Arc::default();
    let unlive: Arc<Mutex<Vec<String>>> = Arc::default();
    // What's shown, looked at every 50 ms by a task that makes no call:
    // the window's reads below wait at the gate while an update runs, so
    // a look between them could miss an update shown for a few seconds
    // (it did on a loaded Mac, the code before this too).
    let watching = {
        let (stop, reaches, unlive) = (stop.clone(), reaches.clone(), unlive.clone());
        let wanted = all_conversations.clone();
        tokio::spawn(async move {
            while !stop.load(Ordering::Relaxed) {
                let k = watch::now_in(known);
                for m in ["", "vps"] {
                    let r = watch::reach(&k, m);
                    let mut all = reaches.lock().unwrap();
                    if all.iter().rev().find(|(_, x, _)| x == m).map(|x| &x.2) != Some(&r) {
                        all.push((start.elapsed(), m.to_string(), r));
                    }
                }
                let state = crate::sessions_state_of(&k).unwrap();
                for s in state["sessions"].as_array().unwrap() {
                    let ours = wanted.iter().any(|(m, id)| {
                        s["machine"] == m.as_str() && s["agent_session_id"] == id.as_str()
                    });
                    if ours && s["now"] != "running" {
                        unlive
                            .lock()
                            .unwrap()
                            .push(format!("{:?} {s}", start.elapsed()));
                    }
                }
                let shown: Vec<(String, String)> = conversations(&k);
                if shown != wanted {
                    unlive
                        .lock()
                        .unwrap()
                        .push(format!("{:?} shown: {shown:?}", start.elapsed()));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
    };
    let looking = {
        let (stop, calls, trace) = (stop.clone(), calls.clone(), trace.clone());
        tokio::spawn(async move {
            let mut n = 0u64;
            while !stop.load(Ordering::Relaxed) {
                let k = watch::now_in(known);
                // The window's own reads, every 2.5 s (helpers) and when a
                // session is missing (holders): every second, here.
                if n.is_multiple_of(2) {
                    let mut helpers = serde_json::Map::new();
                    let mut holders = serde_json::Map::new();
                    for m in [None, Some("vps")] {
                        let key = m.unwrap_or("").to_string();
                        let h = noted(
                            &calls,
                            start,
                            format!("agent_states {key}"),
                            crate::agentd::states(m),
                        )
                        .await;
                        helpers.insert(key.clone(), json!(h.unwrap_or_default()));
                        let held = noted(
                            &calls,
                            start,
                            format!("herdr_holder {key}"),
                            crate::herdr_holder(m.map(String::from)),
                        )
                        .await;
                        holders.insert(key, json!(held.flatten()));
                    }
                    let reach: serde_json::Map<String, Value> = ["", "vps"]
                        .iter()
                        .map(|m| (m.to_string(), json!(watch::reach(&k, m))))
                        .collect();
                    trace.lock().unwrap().push(json!({
                        "at": super::record::now_ms(),
                        "terminals": k.picture.terminals.values().collect::<Vec<_>>(),
                        "helpers": helpers,
                        "holders": holders,
                        "reach": reach,
                    }));
                }
                n += 1;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        })
    };

    // Asked for, as `SHEEPY_CORE_UPDATE=ask` asks: then, until both are
    // done, and a while after.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let calls_before = herdr.calls().len();
    let asked = start.elapsed();
    std::fs::write(dir.join(watch::UPDATE_ASKED), "").unwrap();
    let done = loop {
        let n = notices.lock().unwrap().clone();
        if let Some(n) = n.iter().find(|n| n.key == format!("herdr-core:{to}")) {
            break n.clone();
        }
        assert!(n.iter().all(|n| !n.failed), "the update failed: {n:?}");
        assert!(
            start.elapsed() - asked < Duration::from_secs(300),
            "herdr-core updated within 5 minutes: {n:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    let updated = start.elapsed();
    // A while after: the loops look again, the window reads again.
    tokio::time::sleep(Duration::from_secs(15)).await;
    stop.store(true, Ordering::Relaxed);
    let mut used = vec![];
    for u in users {
        used.push(u.await.unwrap());
    }
    for p in probing {
        p.await.unwrap();
    }
    looking.await.unwrap();
    watching.await.unwrap();
    println!(
        "asked at {asked:?}, {:?} at {updated:?}; {used:?} times each",
        done.text
    );
    assert_eq!(
        done.text,
        format!("herdr-core updated to {to} on this computer and vps."),
        "one at a time, this computer first"
    );
    assert_eq!(
        notices.lock().unwrap().len(),
        1,
        "{:?}",
        notices.lock().unwrap()
    );

    // herdr-core's own silence, past the gate, measured.
    let probes = probes.lock().unwrap().clone();
    for (place, list) in &probes {
        let (silent, at) = longest_silence(list);
        let cut: Vec<&Probe> = list.iter().filter(|p| !p.answered).collect();
        println!(
            "{place}: herdr-core didn't answer for {silent:?} at most (from {at:?}); {} probes cut off: {:?}",
            cut.len(),
            cut.iter()
                .map(|p| format!("{:?}..{:?} {}", p.began, p.ended, p.error))
                .collect::<Vec<_>>()
        );
        assert!(
            silent > Duration::ZERO && silent < Duration::from_secs(10),
            "{place}: {silent:?}"
        );
        assert!(list.last().unwrap().answered, "{place} answers after");
    }

    // Sheepy's calls: every one done, none failed; the longest waits.
    let calls = calls.lock().unwrap().clone();
    let said = |c: &Call| format!("{} at {:?}, took {:?}: {:?}", c.what, c.at, c.took, c.error);
    let failed: Vec<String> = calls
        .iter()
        .filter(|c| c.error.is_some())
        .map(said)
        .collect();
    assert!(failed.is_empty(), "failed: {failed:#?}");
    let mut slowest: Vec<&Call> = calls.iter().collect();
    slowest.sort_by_key(|c| std::cmp::Reverse(c.took));
    let slowest: Vec<String> = slowest.into_iter().take(8).map(said).collect();
    println!(
        "{} calls, none failed; the slowest: {slowest:#?}",
        calls.len()
    );
    // Each, once: the typed lines, keys and views' lines in the typing
    // terminals, the interrupts in theirs, each message to its chat.
    let (chat_n, send_n) = (used[0], (used[1], used[2]));
    let int_n = (used[3], used[4]);
    let view_n = used[5];
    for (home, sends, ints, view) in [
        (&here_home, send_n.0, int_n.0, "view-here"),
        (&there_home, send_n.1, int_n.1, "view-there"),
    ] {
        let typed = home.join("echo-log");
        for n in 0..sends {
            assert_eq!(
                lines_equal(&typed, &format!("s-{n}")),
                1,
                "s-{n} in {typed:?}"
            );
            assert_eq!(
                lines_equal(&typed, &format!("k{n}")),
                1,
                "k{n} in {typed:?}"
            );
        }
        let viewed = home.join("view-log");
        for n in 0..view_n {
            assert_eq!(
                lines_equal(&viewed, &format!("v-{n}")),
                1,
                "{view}'s v-{n} in {viewed:?}"
            );
        }
        let interrupted = home.join("int-log");
        assert_eq!(lines_equal(&interrupted, "INT"), ints, "{interrupted:?}");
    }
    for (machine, home) in [("here", &here_home), ("vps", &there_home)] {
        let got = home.join("claude-messages");
        for n in 0..chat_n {
            assert_eq!(
                messages(&got, &format!("c-{machine}-{n}")),
                1,
                "c-{machine}-{n}"
            );
        }
    }
    {
        let views = shown.lock().unwrap();
        for id in ["view-here", "view-there"] {
            assert!(!views[id].1, "{id} stayed open");
        }
    }
    crate::pty::close(&ptys, "view-here");
    crate::pty::close(&ptys, "view-there");

    // Never anything but live, and their machines only live or updating.
    let reaches = reaches.lock().unwrap().clone();
    println!("reach: {reaches:?}");
    assert!(
        reaches
            .iter()
            .all(|(_, _, r)| matches!(r, Reach::Live | Reach::Updating)),
        "{reaches:?}"
    );
    for m in ["", "vps"] {
        assert!(
            reaches
                .iter()
                .any(|(_, x, r)| x == m && *r == Reach::Updating),
            "{m} shown as updating"
        );
        assert_eq!(
            reaches.iter().rev().find(|(_, x, _)| x == m).map(|x| &x.2),
            Some(&Reach::Live),
            "{m} live after"
        );
    }
    let unlive = unlive.lock().unwrap().clone();
    if !unlive.is_empty() {
        // What the feed said of them, and its whole pictures.
        let said: Vec<String> = fed
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, v)| {
                let at = v["params"]["terminal"]
                    .as_str()
                    .or(v["params"]["data"]["address"].as_str());
                at.is_none_or(|a| {
                    unlive
                        .iter()
                        .any(|u| u.contains(&format!("\"address\":\"{a}\"")))
                })
            })
            .map(|(t, v)| {
                let mut v = v.to_string();
                v.truncate(600);
                format!("{t:?} {v}")
            })
            .collect();
        let all = fed.lock().unwrap().clone();
        if let Ok(path) = std::env::var("SHEEPY_REAL_FEED") {
            let lines: Vec<String> = all
                .iter()
                .map(|(t, v)| format!("{} {v}", t.as_millis()))
                .collect();
            std::fs::write(path, lines.join("\n")).unwrap();
        }
        panic!(
            "not live: {unlive:#?}\nthe feed ({} lines): {said:#?}",
            all.len()
        );
    }

    // The same processes, the same terminals; the feed's picture is
    // herdr-core's own.
    let mut after = vec![];
    for at in [&here_at, &there_at] {
        after.push(front(at).await);
    }
    for (_, _, at) in &chats {
        after.push(front(at).await);
    }
    assert_eq!(after, agents, "the agents kept running");
    let picture_after = picture().await;
    // Every terminal has its start, as herdr-core gives it: a terminal is
    // its address and start (act.rs `same`), so one without would match
    // any other at its address.
    let before = identities(&picture_before);
    assert!(
        !before.is_empty()
            && before
                .values()
                .all(|(started, _)| started.is_some_and(|t| t > 0)),
        "{before:?}"
    );
    assert_eq!(identities(&picture_after), before);
    let fed = watch::now_in(known);
    assert_eq!(
        identities(&fed.picture),
        identities(&picture_after),
        "the feed's picture is herdr-core's"
    );
    let pids = |p: &Picture| -> BTreeMap<String, Value> {
        p.terminals
            .values()
            .map(|t| (t["address"].as_str().unwrap().to_string(), t["pid"].clone()))
            .collect()
    };
    assert_eq!(pids(&fed.picture), pids(&picture_after));
    let helpers_after = vec![
        crate::agentd::states(None).await.unwrap(),
        crate::agentd::states(Some("vps")).await.unwrap(),
    ];
    let pid_of = |l: &[Vec<Value>]| -> Vec<Vec<(Value, Value)>> {
        l.iter()
            .map(|h| {
                h.iter()
                    .map(|s| (s["key"].clone(), s["pid"].clone()))
                    .collect()
            })
            .collect()
    };
    assert_eq!(
        pid_of(&helpers_after),
        pid_of(&helpers_before),
        "the same helpers"
    );
    // Each chat's agent started once.
    for (home, id) in [(&here_home, chat_ids[0]), (&there_home, chat_ids[1])] {
        let starts = std::fs::read_to_string(home.join("claude-starts")).unwrap();
        assert_eq!(
            starts.lines().filter(|l| l.contains(id)).count(),
            1,
            "{starts}"
        );
    }

    // Nothing done but the update, nothing that would be.
    loops.abort();
    feed.abort();
    let _ = loops.await;
    let r = Record::reader(&dir.join("sessions.db")).unwrap();
    let archived = r.archived().unwrap();
    assert!(archived.is_empty(), "nothing archived: {archived:?}");
    let left = r.actions().unwrap();
    assert!(left.is_empty(), "no action left: {left:?}");
    let acted: Vec<String> = r
        .events(None, None, 1000)
        .unwrap()
        .into_iter()
        .filter(|e| e.what != "herdr_core")
        .map(|e| format!("{} {} {}", e.what, e.machine, e.detail))
        .collect();
    // The record has only the update: its action, begun and done.
    assert!(
        acted.iter().all(|e| ["action ", "began ", "acted "]
            .iter()
            .any(|w| e.starts_with(w))
            && e.contains(r#""kind":"core_update""#)),
        "{acted:#?}"
    );
    let since = &herdr.calls()[calls_before..];
    let mut asked_for: Vec<String> = since
        .iter()
        .map(|c| c.first().cloned().unwrap_or_default())
        .collect();
    asked_for.sort();
    asked_for.dedup();
    println!("herdr-core was asked, meanwhile: {asked_for:?}");
    for c in since {
        let changes = matches!(
            c.first().map(String::as_str),
            Some("run" | "kill" | "rm" | "label")
        ) || (c.first().map(String::as_str) == Some("machine")
            && c.get(1).map(String::as_str) != Some("ls")
            && c.get(1).map(String::as_str) != Some("update"));
        assert!(!changes, "herdr-core asked to change something: {c:?}");
    }
    let now = super::record::now_ms();
    let known_now = decide::Known {
        archive: &[],
        forks: &[],
        actions: &[],
        retries: &Default::default(),
        helper_version: super::watch::helper_version(),
    };
    let mut helpers = Helpers::new();
    for (m, list) in [("", &helpers_after[0]), ("vps", &helpers_after[1])] {
        for h in list.iter() {
            helpers.insert((m.into(), h["key"].as_str().unwrap().into()), h.clone());
        }
    }
    let all = view::sessions(&picture_after, &helpers, &[], &[]);
    for m in ["", "vps"] {
        let settled = decide::MachineNow {
            name: m.into(),
            state: "connected".into(),
            since: Some(now - decide::SETTLE_MS),
            helpers_at: Some(now),
            ..Default::default()
        };
        let plans = decide::decide(&settled, &all, &picture_after, &helpers, &known_now, now);
        assert!(
            plans
                .iter()
                .all(|p| matches!(p, decide::Plan::Label { .. })),
            "{m}: {plans:?}"
        );
    }
    for s in all.iter().filter(|s| s.agent_session_id.is_some()) {
        assert!(matches!(s.now, Now::Running { .. }), "{s:?}");
    }
    let machines = crate::hc::run(&["machine", "ls", "--json"]).await.unwrap();
    assert!(
        machines.stdout.contains(&format!("\"version\":\"{to}\"")),
        "{}",
        machines.stdout
    );
    let version = crate::hc::run(&["--version"]).await.unwrap();
    assert!(version.stdout.contains(&to), "{version:?}");
    assert_ne!(from, to);
    if let Ok(path) = std::env::var("SHEEPY_REAL_TRACE") {
        let trace = trace.lock().unwrap().clone();
        let out = json!({"chats": chat_ids, "machines": ["", "vps"], "looks": trace});
        std::fs::write(path, serde_json::to_vec(&out).unwrap()).unwrap();
    }
    for (_, _, at) in &chats {
        crate::hc::run(&["kill", at]).await.unwrap();
        crate::hc::run(&["rm", at]).await.unwrap();
    }
    drop(home);
}
