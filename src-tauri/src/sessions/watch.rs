//! The reconciler's loop. Phase 1, "Watching" (docs/design/sessions.md,
//! "Rolling out"): the one Sheepy holding `~/.sheepy/reconciler.lock`
//! keeps `~/.sheepy/sessions.db` from today's files and from what runs, and
//! writes down what it would do ("would") and what's off ("violation").
//! Phase 2, "Acting" (act.rs), only with `SHEEPY_RECONCILE=1`: it then
//! carries out what it decided, and keeps herdr-core up to date
//! (core_update.rs) as an action of its own.
//!
//! A pass every `EVERY`, and sooner when herdr-core says something changed
//! (`poke`), at most one each `AT_LEAST`. Dev builds watch only with
//! `SHEEPY_RECONCILE=1`, so a dev build and the app never both do.

use super::record::{By, Record, Result};
use super::{act, check, decide, migrate, observe};
use serde_json::json;
use std::collections::HashSet;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::Notify;

pub const EVERY: Duration = Duration::from_secs(15);
pub const AT_LEAST: Duration = Duration::from_secs(3);
/// How often a Sheepy without the lock tries for it again.
pub const LOCK_RETRY: Duration = Duration::from_secs(5);

static POKE: Notify = Notify::const_new();

/// herdr-core said something changed: a pass soon.
pub fn poke() {
    POKE.notify_one();
}

/// Whether this build watches: the app always, a dev build only when asked.
pub fn enabled(dev: bool, asked: Option<&str>) -> bool {
    !dev || asked == Some("1")
}

/// The helper this Sheepy starts (its `VERSION = n`).
pub fn helper_version() -> i64 {
    version_in(crate::agentd::HELPER)
}

fn version_in(script: &str) -> i64 {
    script
        .lines()
        .find_map(|l| l.strip_prefix("VERSION = ")?.trim().parse().ok())
        .unwrap_or(1)
}

/// The lock at `path`, if no other process holds it. Held as long as the
/// file is open: the system lets it go when the process ends, however.
pub fn try_lock(path: &Path) -> std::io::Result<Option<File>> {
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    match f.try_lock() {
        Ok(()) => Ok(Some(f)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// What's been written down already and still holds: said once while it
/// does, and again if it stops and comes back.
#[derive(Default)]
pub struct Said(HashSet<String>);

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Pass {
    pub applied: observe::Applied,
    pub plans: Vec<decide::Plan>,
    pub violations: Vec<check::Violation>,
    /// Of those, written down this pass.
    pub new: usize,
}

/// One pass on facts already gathered: today's files into the record, the
/// facts, then what would be done and what's off, each new one an event.
pub fn record_pass(
    record: &mut Record,
    old: &[PathBuf],
    facts: &[observe::MachineFacts],
    helper_version: i64,
    said: &mut Said,
    now: i64,
) -> Result<Pass> {
    if !old.is_empty() {
        migrate::sync(record, old)?;
    }
    let applied = observe::apply(record, facts, now)?;
    let (sessions, runs, machines, actions) = (
        record.sessions()?,
        record.runs()?,
        record.machines()?,
        record.actions()?,
    );
    let plans = decide::decide(&sessions, &runs, &machines, &actions, helper_version, now);
    let untold: Vec<(String, String)> = facts
        .iter()
        .flat_map(|m| m.untold.iter().map(|a| (m.name.clone(), a.clone())))
        .collect();
    let violations = check::check(&sessions, &runs, &machines, &actions, &untold, now);
    let mut holds = HashSet::new();
    let mut new = 0;
    for p in &plans {
        let key = format!("would {} {:?}", p.session_id, p.would);
        if !said.0.contains(&key) {
            let detail = json!({"would": p.would, "why": p.why});
            record.note(
                Some(&p.session_id),
                &p.machine,
                "would",
                &detail,
                By::Reconciler,
                now,
            )?;
            new += 1;
        }
        holds.insert(key);
    }
    for v in &violations {
        let key = format!(
            "violation {} {:?} {} {}",
            v.kind, v.session_id, v.machine, v.about
        );
        if !said.0.contains(&key) {
            let detail = json!({"kind": v.kind, "about": v.about});
            record.note(
                v.session_id.as_deref(),
                &v.machine,
                "violation",
                &detail,
                By::Reconciler,
                now,
            )?;
            new += 1;
        }
        holds.insert(key);
    }
    said.0 = holds;
    Ok(Pass {
        applied,
        plans,
        violations,
        new,
    })
}

/// One whole pass: gathers the facts, then `record_pass`.
pub async fn pass(record: &mut Record, old: &[PathBuf], said: &mut Said) -> Result<Pass> {
    let facts = observe::gather_all().await;
    record_pass(
        record,
        old,
        &facts,
        helper_version(),
        said,
        super::record::now_ms(),
    )
}

/// Watches for as long as Sheepy runs (in the background, from its setup),
/// if this build watches and once it holds the lock; acts too, when asked
/// (`act::acting`), telling the window (`handle`) what it did.
pub fn start<R: tauri::Runtime>(dev: bool, handle: tauri::AppHandle<R>) {
    if !enabled(dev, std::env::var("SHEEPY_RECONCILE").ok().as_deref()) {
        return;
    }
    let Some(dir) = crate::hc::sheepy_dir() else {
        return;
    };
    let app = format!(
        "{} {}",
        if dev { "sheepy-dev" } else { "sheepy" },
        env!("CARGO_PKG_VERSION")
    );
    tauri::async_runtime::spawn(async move {
        use tauri::Emitter;
        let tell = move |n: act::Notice| {
            log::info!("the reconciler: {}", n.text);
            let _ = handle.emit("reconciler", &n);
        };
        if let Err(e) = watch(&dir, &app, tell).await {
            log::error!("the session record stopped: {e}");
        }
    });
}

/// herdr-core updates, as the reconciler's action (core_update.rs): asked
/// for (`SHEEPY_CORE_UPDATE=ask`: when the file `update-herdr-core` appears
/// in Sheepy's folder), else at start and every hour; a machine still to
/// be updated is looked at again every two minutes.
struct Updates {
    ask: bool,
    queue: Option<crate::core_update::Queue>,
    running:
        Option<tokio::task::JoinHandle<(Vec<crate::core_update::Step>, crate::core_update::Queue)>>,
    next: tokio::time::Instant,
    action: Option<i64>,
}

/// How often herdr-core is looked at when nothing's waiting for an update.
const UPDATE_EVERY: Duration = Duration::from_secs(3600);

/// The file that asks for a herdr-core update, in Sheepy's folder.
pub const UPDATE_ASKED: &str = "update-herdr-core";

impl Updates {
    fn new(ask: bool) -> Updates {
        Updates {
            ask,
            queue: Some(Default::default()),
            running: None,
            next: tokio::time::Instant::now(),
            action: None,
        }
    }

    /// Machines being updated now (every one while this computer's is: they
    /// all go through it).
    fn updating(&self, record: &Record) -> HashSet<String> {
        if self.running.is_none() {
            return HashSet::new();
        }
        let mut all: HashSet<String> = record
            .machines()
            .unwrap_or_default()
            .into_iter()
            .map(|m| m.name)
            .collect();
        all.insert(String::new());
        all
    }

    /// Starts an update when one is due, or takes in one that finished.
    async fn step(
        &mut self,
        dir: &Path,
        record: &mut Record,
        tell: &mut (dyn FnMut(act::Notice) + Send),
    ) {
        let now = super::record::now_ms();
        if let Some(task) = &self.running {
            if !task.is_finished() {
                // Nothing is decided about a machine while it updates.
                let _ = record.unsettle(None, now);
                return;
            }
            let Some(task) = self.running.take() else {
                return;
            };
            let (steps, queue) = match task.await {
                Ok(done) => done,
                Err(e) => (vec![], {
                    log::warn!("the herdr-core update stopped: {e}");
                    Default::default()
                }),
            };
            let mut queue = queue;
            // Each machine updated settles again from now; this computer's
            // takes every machine with it.
            for s in &steps {
                let _ = record.unsettle(s.on.as_deref(), now);
                let detail = json!({"step": s});
                let _ = record.note(
                    None,
                    s.on.as_deref().unwrap_or(""),
                    "herdr_core",
                    &detail,
                    By::Reconciler,
                    now,
                );
            }
            for n in crate::core_update::notices(&queue.untold(&steps)) {
                tell(n);
            }
            let pending = queue.pending();
            let error = steps.iter().rev().find_map(|s| s.error.clone());
            if let Some(id) = self.action {
                let r = if pending {
                    let retry = now + crate::core_update::LOOK_AGAIN.as_millis() as i64;
                    let words = error
                        .unwrap_or_else(|| format!("waiting for {}", queue.waiting().join(", ")));
                    record.action_failed(id, &words, retry, true, now)
                } else {
                    self.action = None;
                    record.action_finished(
                        id,
                        "acted",
                        &json!({"steps": steps}),
                        By::Reconciler,
                        now,
                    )
                };
                if let Err(e) = r {
                    log::warn!("the session record: {e}");
                }
            }
            self.next = tokio::time::Instant::now()
                + if pending {
                    crate::core_update::LOOK_AGAIN
                } else {
                    UPDATE_EVERY
                };
            self.queue = Some(queue);
            return;
        }
        let asked = dir.join(UPDATE_ASKED);
        let due = if self.ask {
            let wanted = asked.exists();
            let retrying = self.queue.as_ref().is_some_and(|q| q.pending())
                && tokio::time::Instant::now() >= self.next;
            wanted || retrying
        } else {
            tokio::time::Instant::now() >= self.next
        };
        if !due {
            return;
        }
        let _ = std::fs::remove_file(&asked);
        if self.action.is_none() {
            self.action = record
                .actions()
                .ok()
                .and_then(|a| {
                    a.into_iter()
                        .find(|a| a.kind == act::CORE_UPDATE)
                        .map(|a| a.id)
                })
                .or_else(|| {
                    record
                        .action_begin(
                            None,
                            "",
                            act::CORE_UPDATE,
                            &json!({"to": crate::core_update::wanted()}),
                            By::Reconciler,
                            now,
                        )
                        .ok()
                        .flatten()
                });
        } else if let Some(id) = self.action {
            let _ = record.action_again(id);
        }
        let _ = record.unsettle(None, now);
        let mut queue = self.queue.take().unwrap_or_default();
        self.running = Some(tokio::spawn(async move {
            let steps =
                crate::core_update::bring_up(&crate::core_update::wanted(), &mut queue).await;
            (steps, queue)
        }));
    }
}

async fn watch(
    dir: &Path,
    app: &str,
    mut tell: impl FnMut(act::Notice) + Send,
) -> std::result::Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let _lock = loop {
        match try_lock(&dir.join("reconciler.lock")) {
            Ok(Some(f)) => break f,
            Ok(None) => tokio::time::sleep(LOCK_RETRY).await,
            Err(e) => return Err(format!("its lock: {e}")),
        }
    };
    let mut record = Record::open(&dir.join("sessions.db"), app).map_err(|e| e.to_string())?;
    if record.read_only {
        return Err("sessions.db is a newer Sheepy's: only read".into());
    }
    let since = super::record::now_ms();
    let old = migrate::old_files(dir);
    let mut said = Said::default();
    let acting = act::acting();
    let mut state = act::Acting::new(since);
    let mut updates = Updates::new(std::env::var("SHEEPY_CORE_UPDATE").as_deref() == Ok("ask"));
    if acting {
        log::info!("the reconciler acts (SHEEPY_RECONCILE=1)");
    }
    loop {
        let started = tokio::time::Instant::now();
        if let Err(e) = record.beat(std::process::id(), since, super::record::now_ms()) {
            log::warn!("the session record's heartbeat: {e}");
        }
        if acting {
            updates.step(dir, &mut record, &mut tell).await;
        }
        let updating = updates.updating(&record);
        if !updating.is_empty() {
            let _ = record.unsettle(None, super::record::now_ms());
        }
        match pass(&mut record, &old, &mut said).await {
            Ok(p) if acting => {
                let r = act::act(
                    &mut record,
                    &p.plans,
                    &crate::Hands,
                    &mut state,
                    &updating,
                    helper_version(),
                    &super::record::now_ms,
                    &mut tell,
                )
                .await;
                match r {
                    Ok(d) if d.acted + d.dropped > 0 => poke(),
                    Ok(_) => {}
                    Err(e) => log::warn!("the reconciler's actions: {e}"),
                }
            }
            Ok(_) => {}
            Err(e) => log::warn!("a pass of the session record: {e}"),
        }
        let _ = tokio::time::timeout(EVERY, POKE.notified()).await;
        tokio::time::sleep_until(started + AT_LEAST).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::observe::{MachineFacts, Seen};
    use crate::sessions::record::tests::tempdir;

    #[test]
    fn dev_builds_watch_only_when_asked() {
        assert!(enabled(false, None));
        assert!(!enabled(true, None));
        assert!(!enabled(true, Some("0")));
        assert!(enabled(true, Some("1")));
    }

    #[test]
    fn the_helpers_version_is_read_from_its_script() {
        assert_eq!(helper_version(), 7);
        assert_eq!(version_in("x\nVERSION = 12\n"), 12);
        assert_eq!(version_in("no version"), 1);
    }

    /// Two Sheepys (two processes in life; two opens here, which the
    /// system's lock treats alike): one holds it, the other waits, and gets
    /// it once the first lets go.
    #[test]
    fn one_sheepy_holds_the_lock_at_a_time() {
        let dir = tempdir();
        let path = dir.join("reconciler.lock");
        let first = try_lock(&path).unwrap().expect("free");
        assert!(try_lock(&path).unwrap().is_none(), "held");
        drop(first);
        // Another test's child, between its fork and its exec, may share
        // the file a moment (as any program Sheepy starts may): not for long.
        let free = (0..100).any(|_| {
            try_lock(&path).unwrap().is_some() || {
                std::thread::sleep(Duration::from_millis(10));
                false
            }
        });
        assert!(free, "let go");
    }

    fn facts(now_terminals: Vec<Seen>) -> Vec<MachineFacts> {
        vec![MachineFacts {
            name: "vps".into(),
            state: "connected".into(),
            holders: Some(vec!["h1".into()]),
            current_holder: Some("h1".into()),
            listed: true,
            terminals: now_terminals,
            ..Default::default()
        }]
    }

    fn seen(t: &str, asid: &str) -> Seen {
        Seen {
            terminal_id: t.into(),
            agent: Some("claude".into()),
            agent_session_id: Some(asid.into()),
            sheepys: true,
            status: Some("idle".into()),
            helper_key: Some(format!("k-{t}")),
            helper_version: Some(7),
            cwd: "/srv/shop".into(),
            ..Default::default()
        }
    }

    /// The blind overwrite of Dec 18: two copies of one conversation run.
    /// It's said once (a "would stop" and a "two_live"), not each pass, and
    /// again if it comes back after it was mended.
    #[test]
    fn a_second_copy_is_written_down_once_while_it_holds() {
        let mut r = Record::in_memory("t").unwrap();
        let mut said = Said::default();
        let two = facts(vec![seen("t1", "a1"), seen("t2", "a1")]);
        // Settling: nothing decided in the first 30 s, but what's off is said.
        let p = record_pass(&mut r, &[], &two, 7, &mut said, 0).unwrap();
        assert!(p.plans.is_empty());
        assert_eq!(
            (
                p.violations.iter().map(|v| v.kind).collect::<Vec<_>>(),
                p.new
            ),
            (vec!["two_live"], 1)
        );
        let p = record_pass(&mut r, &[], &two, 7, &mut said, 40_000).unwrap();
        assert_eq!(p.plans.len(), 1);
        assert_eq!(p.plans[0].would, decide::Would::Stop { run: 2 });
        assert_eq!(p.new, 1);
        let p = record_pass(&mut r, &[], &two, 7, &mut said, 55_000).unwrap();
        assert_eq!((p.plans.len(), p.new), (1, 0), "still so: not said again");
        // It never acts: both still run.
        assert_eq!(
            r.runs()
                .unwrap()
                .iter()
                .filter(|x| x.ended.is_none())
                .count(),
            2
        );
        // Mended outside; then back.
        record_pass(
            &mut r,
            &[],
            &facts(vec![seen("t1", "a1")]),
            7,
            &mut said,
            70_000,
        )
        .unwrap();
        let p = record_pass(
            &mut r,
            &[],
            &facts(vec![seen("t1", "a1"), seen("t3", "a1")]),
            7,
            &mut said,
            85_000,
        )
        .unwrap();
        assert_eq!(p.new, 2);
        assert_eq!(r.events(None, Some("would"), 10).unwrap().len(), 2);
    }

    /// A move to a new helper that stopped half-way (Sheepy ended after
    /// the old helper stopped, before the new one started): the old
    /// helper's last state says it quit, so its run ends as quit, not lost,
    /// and nothing would be resumed unasked. Started again in a new helper,
    /// it's the same session with a new run.
    #[test]
    fn a_move_stopped_half_way_is_seen_for_what_it_is() {
        let mut r = Record::in_memory("t").unwrap();
        let mut said = Said::default();
        record_pass(&mut r, &[], &facts(vec![seen("t1", "a1")]), 7, &mut said, 0).unwrap();
        let mut gone = facts(vec![]);
        gone[0].helpers.insert(
            "k-t1".into(),
            json!({"state": "exited", "why": "stopped to move to a new helper"}),
        );
        let p = record_pass(&mut r, &[], &gone, 7, &mut said, 40_000).unwrap();
        assert_eq!(p.applied.ended, 1);
        assert!(p.plans.is_empty(), "{:?}", p.plans);
        // Started again in the new helper: a new run, no duplicate.
        let mut moved = seen("t2", "a1");
        moved.helper_key = Some("k-t2".into());
        let p = record_pass(&mut r, &[], &facts(vec![moved]), 7, &mut said, 60_000).unwrap();
        assert!(p.plans.is_empty() && p.violations.is_empty(), "{p:?}");
        assert_eq!(r.sessions().unwrap().len(), 1);
    }

    /// A machine whose facts stopped coming: said once; nothing decided.
    #[test]
    fn a_machine_out_of_reach_holds_its_sessions() {
        let mut r = Record::in_memory("t").unwrap();
        let mut said = Said::default();
        record_pass(&mut r, &[], &facts(vec![seen("t1", "a1")]), 7, &mut said, 0).unwrap();
        let mut away = facts(vec![]);
        away[0].listed = false;
        away[0].holders = None;
        away[0].errors.push("16 execs are running already".into());
        let p = record_pass(&mut r, &[], &away, 7, &mut said, 100_000).unwrap();
        assert!(p.plans.is_empty());
        assert_eq!(
            p.violations.iter().map(|v| v.kind).collect::<Vec<_>>(),
            ["stale_facts"]
        );
        assert_eq!(
            r.runs().unwrap()[0].ended,
            None,
            "not ended for not being listed"
        );
    }

    /// A stale blocked:auth: the run's status is what herdr-core last said,
    /// and changes (one event) once it's said otherwise.
    #[test]
    fn a_blocked_status_is_kept_until_its_said_otherwise() {
        let mut r = Record::in_memory("t").unwrap();
        let mut said = Said::default();
        let mut t = seen("t73", "a1");
        t.helper_key = None;
        t.helper_version = None;
        t.status = Some("blocked:auth".into());
        record_pass(&mut r, &[], &facts(vec![t.clone()]), 7, &mut said, 0).unwrap();
        record_pass(&mut r, &[], &facts(vec![t.clone()]), 7, &mut said, 20_000).unwrap();
        assert_eq!(r.runs().unwrap()[0].status.as_deref(), Some("blocked:auth"));
        t.status = Some("idle".into());
        record_pass(&mut r, &[], &facts(vec![t]), 7, &mut said, 40_000).unwrap();
        assert_eq!(r.runs().unwrap()[0].status.as_deref(), Some("idle"));
    }
}
