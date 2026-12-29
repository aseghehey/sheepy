//! A Sheepy that stops mid-update (killed), against real, isolated
//! herdr-cores (scripts/real-crash.sh; ignored here, run by that script):
//! herdr-core's own update process outlives it, and the next Sheepy holds
//! its calls while that runs (decision 28, core_update.rs `wait_out`).

use super::view::Picture;
use super::watch;
use crate::hc::fake::{self, Herdr};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A Sheepy that only rolls herdr-core out, as a release's loops do
/// (watching only), in the folder SHEEPY_REAL_DIR: run as a process of
/// its own by `real_a_sheepy_killed_mid_update_is_bridged_by_the_next`,
/// which kills it.
#[tokio::test]
#[ignore]
async fn real_crash_sheepy_a() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by real_crash"));
    let (hc, dir) = (var("SHEEPY_REAL_HC"), var("SHEEPY_REAL_DIR"));
    let _home = fake::Home::new();
    let _herdr = Herdr::real(&hc);
    let (feed, loops) = sheepy(dir.into(), "sheepy-a");
    let _ = loops.await;
    feed.abort();
}

/// A Sheepy's background, as its setup starts it: herdr-core's event feed
/// into the sessions' picture, and the loops, watching only, in `dir`.
fn sheepy(
    dir: std::path::PathBuf,
    app: &str,
) -> (
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<Result<(), String>>,
) {
    let feed = tokio::spawn(async {
        loop {
            let _ = crate::follow_core(crate::EVENTS_QUIET, |_| {}).await;
            crate::again_after_feed_ended().await;
        }
    });
    let loops = tokio::spawn(watch::watch(dir, app.into(), |_| {}, watch::global()));
    (feed, loops)
}

/// Sheepy A's process, killed when the test ends however it ends (a
/// failure too), so none outlives it.
struct Ends(std::process::Child);

impl Drop for Ends {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// One of B's calls: what, and how it went.
#[derive(Debug, Clone)]
struct Call {
    what: String,
    error: Option<String>,
    at: Duration,
}

/// The longest herdr-core may go without answering, past Sheepy's gate:
/// real_update.rs's bound. Its restart was measured well under it (under
/// a second on macOS and Linux, decision 28), and it is under the 15 s a
/// new call waits for a new core, so a call made meanwhile never fails.
const SILENCE: Duration = Duration::from_secs(10);

/// A probe of herdr-core itself, past Sheepy's gate.
#[derive(Debug, Clone)]
struct Probe {
    ended: Duration,
    answered: bool,
    /// What it said when it didn't answer.
    said: String,
}

/// The longest herdr-core went without answering a probe: from one
/// answer to the next, and when that began.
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

/// The process of this computer running herdr-core's update `what`
/// (`update --version`, or `machine update vps`) under the test's
/// herdr-core (`bin`), if one does: as ps lists them all.
fn update_process(bin: &str, what: &str) -> Option<u32> {
    let out = fake::command("/bin/ps")
        .args(["-ww", "-A", "-o", "pid=", "-o", "args="])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout).lines().find_map(|l| {
        let (pid, args) = l.trim_start().split_once(' ')?;
        (args.contains(bin) && args.contains(what)).then(|| pid.parse().ok())?
    })
}

/// Lines in `file` that are exactly `line`.
fn lines_equal(file: &std::path::Path, line: &str) -> usize {
    std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .filter(|l| *l == line)
        .count()
}

/// Each terminal's address: its start and state, from herdr-core's
/// picture now (the first line of `events --json`), here and on vps.
async fn identities() -> BTreeMap<String, (Option<i64>, String)> {
    let mut p = Picture::default();
    p.apply(&crate::picture_now().await.unwrap());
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

/// Against real herdr-cores (scripts/real-crash.sh sets them up, at
/// SHEEPY_REAL_FROM here and on vps, with a terminal on each that notes
/// each line typed in it): for this computer's update, then vps's, a
/// Sheepy (A, a process of its own: `real_crash_sheepy_a`) begins it, as
/// a release's loops do, and is killed (SIGKILL) as soon as herdr-core's
/// update process runs. Then the next Sheepy (B: this test's own loops)
/// starts, and sends, presses keys and reads, here and on vps, again and
/// again, through herdr-core's restart. Every message and key lands once,
/// none fails, the terminals keep their address and start, and herdr-core
/// ends at SHEEPY_REAL_TO. herdr-core's own silence (past Sheepy's gate)
/// is measured, and how long B held its calls.
#[tokio::test]
#[ignore]
async fn real_a_sheepy_killed_mid_update_is_bridged_by_the_next() {
    let var =
        |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}: run by scripts/real-crash.sh"));
    let (hc, to, bin) = (
        var("SHEEPY_REAL_HC"),
        var("SHEEPY_REAL_TO"),
        var("SHEEPY_REAL_HERE_BIN"),
    );
    let (echo_here, echo_there) = (var("SHEEPY_REAL_ECHO_HERE"), var("SHEEPY_REAL_ECHO_THERE"));
    let wait_file = std::path::PathBuf::from(var("SHEEPY_REAL_UPDATE_WAITS"));
    let here_home = std::path::PathBuf::from(var("SHEEPY_REAL_HERE_HOME"));
    let there_home = std::path::PathBuf::from(var("SHEEPY_REAL_MACHINE_HOME"));
    assert_eq!(std::env::var("SHEEPY_REAL_ROLLOUT").as_deref(), Ok("1"));
    assert_eq!(std::env::var("SHEEPY_CORE_UPDATE").as_deref(), Ok("ask"));
    let home = fake::Home::new();
    let _herdr = Herdr::real(&hc);
    assert_eq!(crate::core_update::wanted(), to);
    let dir = crate::hc::sheepy_dir().unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    let before = identities().await;
    assert!(before.contains_key(&echo_here) && before.contains_key(&echo_there));
    let start = Instant::now();
    let calls: Arc<Mutex<Vec<Call>>> = Arc::default();
    let mut sent: Vec<(std::path::PathBuf, String)> = vec![];
    let mut report = vec![];

    for (place, what, letter) in [
        ("", "update --version", "a"),
        ("vps", "machine update vps", "b"),
    ] {
        let name = if place.is_empty() {
            "this computer"
        } else {
            place
        };
        // A: begins the update, asked, and is killed once its process runs.
        // herdr-core's update waits at its download (here) or its
        // restart (on vps) while this file is there (real-crash.sh's
        // stand-ins for curl and ssh): A is killed mid-update, and B starts
        // and is used before herdr-core restarts, however fast the
        // computer.
        std::fs::write(&wait_file, "").unwrap();
        std::fs::write(dir.join(watch::UPDATE_ASKED), "").unwrap();
        let a_log = home.join(format!("sheepy-a-{letter}.log"));
        let shown = |what: &str| {
            format!(
                "{name}: {what}; A said: {}",
                std::fs::read_to_string(&a_log).unwrap_or_default()
            )
        };
        let mut a = Ends(
            fake::command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "sessions::real_crash::real_crash_sheepy_a",
                    "--ignored",
                    "--test-threads=1",
                ])
                .env("SHEEPY_REAL_HC", &hc)
                .env("SHEEPY_REAL_DIR", &dir)
                .env("SHEEPY_REAL_ROLLOUT", "1")
                .env("SHEEPY_CORE_UPDATE", "ask")
                .env(
                    "SHEEPY_REAL_ARGV_LOG",
                    std::env::var("SHEEPY_REAL_ARGV_LOG").unwrap_or_else(|_| "/dev/null".into()),
                )
                .stdout(std::fs::File::create(&a_log).unwrap())
                .stderr(std::fs::File::create(&a_log).unwrap())
                .spawn()
                .unwrap(),
        );
        let began = Instant::now();
        let update = loop {
            if let Some(pid) = update_process(&bin, what) {
                break pid;
            }
            assert!(
                a.0.try_wait().unwrap().is_none(),
                "{}",
                shown("Sheepy A ended before its update began")
            );
            // Within the update's own limit (it drains first), and a look.
            assert!(
                began.elapsed() < crate::core_update::update_limit(place) + watch::MACHINES_EVERY,
                "{}",
                shown("A's update didn't begin")
            );
            // Looked for often: the update must be caught while it runs
            // (it ran for 5 s or more here, measured).
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        // Once A's journal names that process: A does as soon as it has
        // looked at it once (one `ps`, a few milliseconds; how long it
        // took is printed). Killed before, A would leave it as being
        // begun, which holds nothing (decision 28). A Sheepy that never
        // names it (the code before this) is killed after 2 s all the
        // same: hundreds of times what naming takes.
        let named = Instant::now();
        let mut was_named = None;
        while named.elapsed() < Duration::from_secs(2) {
            let r = super::record::Record::reader(&dir.join("sessions.db")).ok();
            let step = r
                .and_then(|r| r.actions().ok())
                .and_then(|all| all.into_iter().find(|a| a.kind == super::act::CORE_UPDATE))
                .and_then(|a| a.step)
                .unwrap_or_default();
            if step.contains(&format!(" {update}@")) {
                was_named = Some(named.elapsed());
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // SAFETY: signals A, the test's own child, by its pid.
        unsafe { libc::kill(a.0.id() as i32, libc::SIGKILL) };
        a.0.wait().unwrap();
        let killed = start.elapsed();
        assert!(
            update_process(&bin, what) == Some(update),
            "{name}: herdr-core's update ended with A"
        );

        // B: starts, as a Sheepy does, and is used.
        let (feed, loops) = sheepy(dir.clone(), "sheepy-b");
        let gate = crate::hc::hold::gate();
        let waited = Instant::now();
        // B holds at its start, before its first look, else at that look
        // (each looks for a step left): within two looks, at most.
        while !gate.holds(place) {
            assert!(
                waited.elapsed() < 2 * watch::MACHINES_EVERY,
                "{name}: B didn't hold its calls for the update A left"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let held_at = start.elapsed();
        let stop = Arc::new(AtomicBool::new(false));
        let mut users = vec![];
        for (at, log) in [
            (echo_here.clone(), here_home.join("echo-log")),
            (echo_there.clone(), there_home.join("echo-log")),
        ] {
            let (stop, calls) = (stop.clone(), calls.clone());
            let tag = format!("{letter}-{}", at.replace('/', "-"));
            users.push(tokio::spawn(async move {
                let mut lines = vec![];
                let mut n = 0;
                while !stop.load(Ordering::Relaxed) {
                    let text = format!("s-{tag}-{n}");
                    let at_ = start.elapsed();
                    let r = crate::send_as(at.clone(), text.clone(), None, false).await;
                    calls.lock().unwrap().push(Call {
                        what: format!("send {at} {text}"),
                        error: r.err(),
                        at: at_,
                    });
                    lines.push((log.clone(), text));
                    let key = format!("k{letter}{n}");
                    lines.push((log.clone(), key.clone()));
                    let mut keys = vec!["k".to_string(), letter.to_string()];
                    keys.extend(n.to_string().chars().map(String::from));
                    keys.push("enter".into());
                    let at_ = start.elapsed();
                    let r = crate::keys(at.clone(), keys).await;
                    calls.lock().unwrap().push(Call {
                        what: format!("keys {at} {key}"),
                        error: r.err(),
                        at: at_,
                    });
                    let at_ = start.elapsed();
                    let r = crate::screen(at.clone(), 5).await;
                    calls.lock().unwrap().push(Call {
                        what: format!("screen {at}"),
                        error: r.err(),
                        at: at_,
                    });
                    n += 1;
                    // A person's pace, quick: each call under way can be
                    // cut off; a held one waits as long as the update.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                (lines, n)
            }));
        }
        // herdr-core itself, past the gate: here and on vps.
        let probes: Arc<Mutex<BTreeMap<&'static str, Vec<Probe>>>> = Arc::default();
        let mut probing = vec![];
        for (p, at) in [("here", echo_here.clone()), ("vps", echo_there.clone())] {
            let (stop, probes) = (stop.clone(), probes.clone());
            probing.push(tokio::spawn(async move {
                while !stop.load(Ordering::Relaxed) {
                    let out = crate::hc::run_unheld(&["get", &at, "--json"]).await;
                    let answered = matches!(&out, Ok(o) if o.ok());
                    let said = match &out {
                        Ok(o) if !o.ok() => o.stderr.trim().to_string(),
                        Ok(_) => String::new(),
                        Err(e) => e.clone(),
                    };
                    probes.lock().unwrap().entry(p).or_default().push(Probe {
                        ended: start.elapsed(),
                        answered,
                        said,
                    });
                    // real_update.rs's pace: a silence is measured to
                    // within 50 ms.
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }));
        }
        // B used, its calls held: then herdr-core's update goes on, once
        // each probe was answered twice (herdr-core answering before it
        // restarts) and each user has begun.
        let used = Instant::now();
        loop {
            let answered = probes
                .lock()
                .unwrap()
                .values()
                .filter(|l| l.iter().filter(|p| p.answered).count() >= 2)
                .count();
            if answered == 2 {
                break;
            }
            assert!(
                used.elapsed() < SILENCE,
                "{name}: herdr-core doesn't answer"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        std::fs::remove_file(&wait_file).unwrap();
        let went_on = start.elapsed();
        // Until herdr-core's update has ended and B let its calls go, then
        // a while more.
        while gate.holds(place) || update_process(&bin, what).is_some() {
            assert!(
                start.elapsed() - held_at
                    < crate::core_update::update_limit(place) + watch::MACHINES_EVERY,
                "{name}: still held"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let let_go = start.elapsed();
        // Then a look of the loops more: calls made after, on the updated
        // core, and whatever the loops do once they let go.
        tokio::time::sleep(watch::MACHINES_EVERY).await;
        stop.store(true, Ordering::Relaxed);
        let mut counts = vec![];
        for u in users {
            let (lines, n) = u.await.unwrap();
            sent.extend(lines);
            counts.push(n);
        }
        for p in probing {
            p.await.unwrap();
        }
        let probes = probes.lock().unwrap().clone();
        let silences: Vec<(&str, (Duration, Duration))> = probes
            .iter()
            .map(|(p, l)| (*p, longest_silence(l)))
            .collect();
        let line = format!(
            "{name}: A named herdr-core's update process in {was_named:?} and was killed at {killed:?}, B held its calls from {held_at:?} to {let_go:?} ({:?}; herdr-core's update went on at {went_on:?}); {counts:?} rounds of calls; herdr-core didn't answer for at most (where, (how long, from)) {silences:?}",
            let_go - held_at
        );
        println!("{line}");
        report.push(line);
        for (p, list) in &probes {
            let cut: Vec<String> = list
                .iter()
                .filter(|q| !q.answered)
                .map(|q| format!("{:?} {}", q.ended, q.said))
                .collect();
            println!("{name}, {p}: {} probes not answered: {cut:?}", cut.len());
        }
        for (p, (s, from)) in &silences {
            let said: Vec<String> = probes[p]
                .iter()
                .filter(|q| !q.answered && q.ended >= *from && q.ended <= *from + *s)
                .map(|q| format!("{:?} {}", q.ended, q.said))
                .collect();
            assert!(*s < SILENCE, "{name}, {p}: {s:?} from {from:?}: {said:#?}");
        }
        loops.abort();
        feed.abort();
        let _ = loops.await;
        let _ = feed.await;
    }
    for r in &report {
        println!("{r}");
    }

    // Every call done, none failed; each message and key landed once.
    let calls = calls.lock().unwrap().clone();
    let failed: Vec<String> = calls
        .iter()
        .filter_map(|c| Some(format!("{:?} {}: {}", c.at, c.what, c.error.as_ref()?)))
        .collect();
    assert!(failed.is_empty(), "failed: {failed:#?}");
    println!("{} calls, none failed", calls.len());
    for (log, text) in &sent {
        assert_eq!(lines_equal(log, text), 1, "{text} in {log:?}");
    }
    // The same terminals; herdr-core at the release wanted, here and there.
    assert_eq!(identities().await, before, "the terminals kept");
    let version = crate::hc::run(&["--version"]).await.unwrap();
    assert!(version.stdout.contains(&to), "{version:?}");
    let machines = crate::hc::run(&["machine", "ls", "--json"]).await.unwrap();
    assert!(
        machines.stdout.contains(&format!("\"version\":\"{to}\"")),
        "{}",
        machines.stdout
    );
    drop(home);
}
