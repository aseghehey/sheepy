//! The reconciler's loops (docs/design/sessions-plan.md, decisions 8, 9,
//! 13, 20 and 22).
//!
//! herdr-core's picture comes from the window's own `events --json` stream
//! (lib.rs hands each line to `seen`): a full snapshot first, then every
//! change, this computer's terminals and every machine's mirrored through
//! it. Machines' states come from `machine ls --json`, read every
//! `MACHINES_EVERY`. Then one loop per machine (this computer's `""`
//! too), each on its own connection to the record: it reads its helpers'
//! states (within the machine's budget), decides (decide.rs), acts when
//! this Sheepy acts (act.rs, `SHEEPY_RECONCILE=1`) or else writes down
//! what it would do, and runs the check (check.rs), writing down each
//! violation once while it holds. A slow or unreachable machine keeps its
//! error for its sessions and is tried again after 5 s, 15 s, 30 s, then
//! every minute; no other machine waits for it.
//!
//! Only the Sheepy holding `~/.sheepy/reconciler.lock` runs the loops (one
//! per Mac); a development build only with `SHEEPY_RECONCILE=1`. Every
//! Sheepy writes the person's actions (person.rs), lock or not.

use super::act::{self, Hands};
use super::check::{self, Violation};
use super::decide::{self, MachineNow, Plan};
use super::record::{By, Record, Result};
use super::view::{self, Change, Helpers, Picture};
use super::{budget, migrate};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tokio::sync::Notify;

/// A machine's pass at least this often.
pub const EVERY: Duration = Duration::from_secs(15);
/// And at most once each this long, however often herdr-core says
/// something changed.
pub const AT_LEAST: Duration = Duration::from_secs(2);
/// How often machines' states are read.
pub const MACHINES_EVERY: Duration = Duration::from_secs(5);
/// How often a Sheepy without the lock tries for it again.
pub const LOCK_RETRY: Duration = Duration::from_secs(5);

/// How long after its `n`th failure in a row (from 1) a machine is tried
/// again: 5 s, 15 s, 30 s, then every minute.
pub fn retry_after(n: u32) -> Duration {
    Duration::from_secs(match n {
        ..=1 => 5,
        2 => 15,
        3 => 30,
        _ => 60,
    })
}

/// What this Sheepy knows of herdr-core now, for every loop and the
/// window.
#[derive(Debug, Default, Clone)]
pub struct Known {
    pub picture: Picture,
    /// When the stream's first snapshot came (None: not yet).
    pub pictured: Option<i64>,
    pub machines: BTreeMap<String, MachineNow>,
    /// Each machine's helpers, as last read.
    pub helpers: Helpers,
    /// Machines being updated: nothing is decided there meanwhile.
    pub updating: HashSet<String>,
}

fn known() -> MutexGuard<'static, Known> {
    static KNOWN: OnceLock<Mutex<Known>> = OnceLock::new();
    KNOWN
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A copy of what's known now.
pub fn now_known() -> Known {
    known().clone()
}

fn pokes() -> &'static Mutex<HashMap<String, &'static Notify>> {
    static POKES: OnceLock<Mutex<HashMap<String, &'static Notify>>> = OnceLock::new();
    POKES.get_or_init(Default::default)
}

/// The bell machine `machine`'s loop waits on.
fn bell(machine: &str) -> &'static Notify {
    pokes()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(machine.to_string())
        .or_insert_with(|| Box::leak(Box::new(Notify::new())))
}

/// Something changed on `machine` (None: anywhere): its pass soon.
pub fn poke_machine(machine: Option<&str>) {
    match machine {
        Some(m) => bell(m).notify_one(),
        None => {
            let all: Vec<&'static Notify> = pokes()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .values()
                .copied()
                .collect();
            for n in all {
                n.notify_one();
            }
        }
    }
}

/// Something changed somewhere (the person acted): every pass soon.
pub fn poke() {
    poke_machine(None);
}

/// A line of herdr-core's `events --json` (or a full picture): into the
/// picture, and the machine it's about passed soon.
pub fn seen(v: &Value) {
    let change = {
        let mut k = known();
        let c = k.picture.apply(v);
        if c == Change::Whole && k.pictured.is_none() {
            k.pictured = Some(super::record::now_ms());
        }
        c
    };
    match change {
        Change::Terminal { address, .. } => poke_machine(Some(view::machine_of(&address))),
        Change::Whole | Change::Machine => poke(),
        Change::Nothing => {}
    }
}

/// Machines as `machine ls --json` says (`listed`), at `now`: each one's
/// connection begins when it's first seen connected; this computer's is
/// connected while its herdr-core answers (`here`).
pub fn machines_now(
    before: &BTreeMap<String, MachineNow>,
    listed: &Value,
    here: std::result::Result<(), String>,
    now: i64,
) -> BTreeMap<String, MachineNow> {
    let mut out = BTreeMap::new();
    let mut put = |name: &str, state: &str, error: Option<String>| {
        let was = before.get(name);
        let connected = state == "connected";
        let since = match was {
            Some(w) if connected && w.state == "connected" => w.since,
            _ if connected => Some(now),
            _ => None,
        };
        out.insert(
            name.to_string(),
            MachineNow {
                name: name.into(),
                state: state.into(),
                since,
                // Helpers read in an earlier connection don't count.
                helpers_at: was
                    .and_then(|w| w.helpers_at)
                    .filter(|h| since.is_some_and(|s| *h >= s)),
                error,
                retry_at: was.and_then(|w| w.retry_at),
            },
        );
    };
    match here {
        Ok(()) => put("", "connected", None),
        Err(e) => put("", "unreachable", Some(e)),
    }
    for m in listed["machines"].as_array().into_iter().flatten() {
        let Some(name) = m["name"].as_str().filter(|n| !n.is_empty()) else {
            continue;
        };
        let state = m["state"].as_str().unwrap_or("unknown");
        let why = m["why"].as_str().map(String::from);
        put(name, state, why);
    }
    out
}

/// Whether this build runs the loops: the app always, a development build
/// only when asked.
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

/// A machine's loop's memory between passes.
#[derive(Default)]
pub struct Loop {
    pub acting: act::Acting,
    pub said: Said,
    /// Its conversations with a terminal, as the last settled pass found.
    pub before: HashSet<(String, String)>,
}

#[derive(Debug, Default)]
pub struct Pass {
    pub plans: Vec<Plan>,
    pub violations: Vec<Violation>,
    /// Plans and violations written down this pass.
    pub new: usize,
    /// What was done, when this Sheepy acts.
    pub done: Option<act::Done>,
}

/// Each conversation's retries on `machine`, when, from the record.
fn retries(record: &Record, machine: &str) -> Result<HashMap<String, Vec<i64>>> {
    let mut out: HashMap<String, Vec<i64>> = HashMap::new();
    for e in record.events(None, Some("retried"), 500)? {
        if e.machine == machine
            && let Some(s) = e.session
        {
            out.entry(s).or_default().push(e.at);
        }
    }
    Ok(out)
}

/// One pass on machine `m`, from `picture` and `helpers`: decides, then
/// acts with `hands` (None: writes down what it would do), and checks when
/// it has settled. `tell`: the window.
#[allow(clippy::too_many_arguments)] // a pass's state, each one
pub async fn pass<H: Hands>(
    record: &mut Record,
    m: &MachineNow,
    picture: &Picture,
    helpers: &Helpers,
    hands: Option<&H>,
    lp: &mut Loop,
    helper_version: i64,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(act::Notice) + Send),
) -> Result<Pass> {
    let t = now();
    let archive = record.archived()?;
    let forks = record.forks()?;
    let actions = record.actions()?;
    let retries = retries(record, &m.name)?;
    let sessions = view::sessions(picture, helpers, &archive, &forks);
    let known = decide::Known {
        archive: &archive,
        forks: &forks,
        actions: &actions,
        retries: &retries,
        helper_version,
    };
    let plans = decide::decide(m, &sessions, picture, helpers, &known, t);
    let mut out = Pass::default();
    let mut holds = HashSet::new();
    if decide::settled(m, t) {
        out.violations = check::check(
            &m.name, picture, helpers, &archive, &forks, &actions, &lp.before, t,
        );
        lp.before = check::with_terminals(&m.name, picture, helpers);
        for v in &out.violations {
            let key = format!("violation {} {:?} {}", v.kind, v.conversation, v.about);
            if !lp.said.0.contains(&key) {
                let detail = json!({"kind": v.kind, "about": v.about});
                record.note(
                    v.conversation.as_deref(),
                    &m.name,
                    "violation",
                    &detail,
                    By::Reconciler,
                    t,
                )?;
                out.new += 1;
            }
            holds.insert(key);
        }
    } else {
        // Not settled: what was said of it still holds.
        holds.extend(
            lp.said
                .0
                .iter()
                .filter(|k| k.starts_with("violation"))
                .cloned(),
        );
    }
    match hands {
        Some(h) => {
            out.done = Some(
                act::act(
                    record,
                    &m.name,
                    &plans,
                    picture,
                    helpers,
                    h,
                    &mut lp.acting,
                    now,
                    tell,
                )
                .await?,
            );
        }
        None => {
            for p in &plans {
                let key = format!("would {}", serde_json::to_string(p).unwrap_or_default());
                if !lp.said.0.contains(&key) {
                    let session = p.address().and_then(|a| {
                        sessions
                            .iter()
                            .find(|s| s.address.as_deref() == Some(a))
                            .map(view::Session::name_key)
                    });
                    record.note(
                        session.as_deref(),
                        &m.name,
                        "would",
                        &json!(p),
                        By::Reconciler,
                        t,
                    )?;
                    out.new += 1;
                }
                holds.insert(key);
            }
        }
    }
    lp.said.0 = holds;
    out.plans = plans;
    Ok(out)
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

/// Machine `machine` (None: every one) settles again from now.
fn unsettle(machine: Option<&str>) {
    let mut k = known();
    for (name, m) in k.machines.iter_mut() {
        if machine.is_none_or(|x| x == name) {
            m.since = None;
            m.helpers_at = None;
        }
    }
}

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
                return;
            }
            let Some(task) = self.running.take() else {
                return;
            };
            known().updating.clear();
            let (steps, mut queue) = match task.await {
                Ok(done) => done,
                Err(e) => (vec![], {
                    log::warn!("the herdr-core update stopped: {e}");
                    Default::default()
                }),
            };
            // Each machine updated settles again from now; this computer's
            // takes every machine with it.
            for s in &steps {
                unsettle(s.on.as_deref());
                let _ = record.note(
                    None,
                    s.on.as_deref().unwrap_or(""),
                    "herdr_core",
                    &json!({"step": s}),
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
                    record
                        .action_failed(id, &words, retry, true, now)
                        .map(|_| ())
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
            let retrying = self.queue.as_ref().is_some_and(|q| q.pending())
                && tokio::time::Instant::now() >= self.next;
            asked.exists() || retrying
        } else {
            tokio::time::Instant::now() >= self.next
        };
        if !due {
            return;
        }
        // Never while an action runs on a machine (decision 14).
        if record.actions().is_ok_and(|a| {
            a.iter()
                .any(|a| a.kind != act::CORE_UPDATE && a.state == "running")
        }) {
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
        {
            let mut k = known();
            let all: Vec<String> = k.machines.keys().cloned().collect();
            k.updating.extend(all);
            k.updating.insert(String::new());
        }
        unsettle(None);
        let mut queue = self.queue.take().unwrap_or_default();
        self.running = Some(tokio::spawn(async move {
            let steps =
                crate::core_update::bring_up(&crate::core_update::wanted(), &mut queue).await;
            (steps, queue)
        }));
    }
}

/// The helpers' states on `machine`, within its budget.
async fn read_helpers(machine: &str) -> std::result::Result<Vec<Value>, String> {
    let on = (!machine.is_empty()).then_some(machine);
    budget::within(machine, || crate::agentd::states(on)).await
}

/// Runs the loops for as long as Sheepy runs (in the background, from its
/// setup), if this build runs them and once it holds the lock; acts too,
/// when asked (`act::acting`), telling the window (`handle`) what it did.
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
        if let Err(e) = watch(dir, app, tell).await {
            log::error!("the session record stopped: {e}");
        }
    });
}

/// The window's notices, shared by every loop.
type Tell = std::sync::Arc<Mutex<dyn FnMut(act::Notice) + Send>>;

async fn watch(
    dir: PathBuf,
    app: String,
    tell: impl FnMut(act::Notice) + Send + 'static,
) -> std::result::Result<(), String> {
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let _lock = loop {
        match try_lock(&dir.join("reconciler.lock")) {
            Ok(Some(f)) => break f,
            Ok(None) => tokio::time::sleep(LOCK_RETRY).await,
            Err(e) => return Err(format!("its lock: {e}")),
        }
    };
    let path = dir.join("sessions.db");
    let mut record = Record::open(&path, &app).map_err(|e| e.to_string())?;
    if record.read_only {
        return Err("sessions.db is a newer Sheepy's: only read".into());
    }
    let acting = act::acting();
    if acting {
        log::info!("the reconciler acts (SHEEPY_RECONCILE=1)");
    }
    // Until this Sheepy acts, today's window keeps today's files: what's
    // new there is taken in at each start, and for the last time once it
    // acts (migrate.rs).
    match migrate::catch_up(
        &mut record,
        &migrate::old_files(&dir),
        acting,
        super::record::now_ms(),
    ) {
        Ok(Some(s)) => log::info!("today's session files migrated: {s:?}"),
        Ok(None) => {}
        Err(e) => log::warn!("migrating today's session files: {e}"),
    }
    let since = super::record::now_ms();
    let tell: Tell = std::sync::Arc::new(Mutex::new(tell));
    let mut updates = Updates::new(std::env::var("SHEEPY_CORE_UPDATE").as_deref() == Ok("ask"));
    let mut loops: HashMap<String, tokio::task::JoinHandle<()>> = HashMap::new();
    loop {
        let now = super::record::now_ms();
        if let Err(e) = record.beat(std::process::id(), since, now) {
            log::warn!("the session record's heartbeat: {e}");
        }
        if let Err(e) = record.backup(&path, now) {
            log::warn!("the session record's backup: {e}");
        }
        let listed = crate::hc::run(&["machine", "ls", "--json"]).await;
        let (machines, here) = match listed {
            Ok(out) if out.ok() => (
                serde_json::from_str(out.stdout.trim()).unwrap_or(Value::Null),
                Ok(()),
            ),
            Ok(out) => (Value::Null, Err(crate::core_error(&out))),
            Err(e) => (Value::Null, Err(e)),
        };
        {
            let mut k = known();
            let next = machines_now(&k.machines, &machines, here, now);
            k.machines = next;
        }
        let names: Vec<String> = known().machines.keys().cloned().collect();
        for name in names {
            if loops.get(&name).is_none_or(|h| h.is_finished()) {
                let (path, app, tell) = (path.clone(), app.clone(), tell.clone());
                let n = name.clone();
                loops.insert(
                    name,
                    tokio::spawn(async move { machine_loop(n, path, app, acting, tell).await }),
                );
            }
        }
        if acting {
            let mut told = vec![];
            updates.step(&dir, &mut record, &mut |n| told.push(n)).await;
            let mut t = tell
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for n in told {
                t(n);
            }
        }
        tokio::time::sleep(MACHINES_EVERY).await;
    }
}

/// One machine's loop, while it's known.
async fn machine_loop(name: String, path: PathBuf, app: String, acting: bool, tell: Tell) {
    let mut record = match Record::open(&path, &app) {
        Ok(r) => r,
        Err(e) => {
            log::warn!("the session record, for {}: {e}", decide::place(&name));
            return;
        }
    };
    let mut lp = Loop::default();
    let mut failures = 0u32;
    let version = helper_version();
    loop {
        let started = tokio::time::Instant::now();
        let (m, updating) = {
            let k = known();
            (k.machines.get(&name).cloned(), k.updating.contains(&name))
        };
        let Some(m) = m else { return };
        let mut wait = EVERY;
        if m.state == "connected" && !updating {
            match read_helpers(&name).await {
                Ok(list) => {
                    failures = 0;
                    let now = super::record::now_ms();
                    let picture = {
                        let mut k = known();
                        k.helpers.retain(|(machine, _), _| machine != &name);
                        for h in list {
                            if let Some(key) = h["key"].as_str() {
                                k.helpers.insert((name.clone(), key.to_string()), h.clone());
                            }
                        }
                        if let Some(x) = k.machines.get_mut(&name) {
                            x.helpers_at = Some(now);
                            x.error = None;
                            x.retry_at = None;
                        }
                        k.picture.clone()
                    };
                    let (m, helpers) = {
                        let k = known();
                        (
                            k.machines.get(&name).cloned().unwrap_or(m),
                            k.helpers.clone(),
                        )
                    };
                    let hands = acting.then_some(&crate::Hands);
                    let mut told = vec![];
                    let r = pass(
                        &mut record,
                        &m,
                        &picture,
                        &helpers,
                        hands,
                        &mut lp,
                        version,
                        &super::record::now_ms,
                        &mut |n| told.push(n),
                    )
                    .await;
                    {
                        let mut t = tell
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        for n in told {
                            t(n);
                        }
                    }
                    match r {
                        Ok(p) if p.done.as_ref().is_some_and(|d| d.acted + d.dropped > 0) => {
                            crate::sessions::watch::poke_machine(Some(&name));
                        }
                        Ok(_) => {}
                        Err(e) => log::warn!("a pass on {}: {e}", decide::place(&name)),
                    }
                }
                Err(e) => {
                    failures += 1;
                    wait = retry_after(failures);
                    let mut k = known();
                    if let Some(x) = k.machines.get_mut(&name) {
                        x.error = Some(e);
                        x.retry_at = Some(super::record::now_ms() + wait.as_millis() as i64);
                    }
                }
            }
        }
        let _ = tokio::time::timeout(wait, bell(&name).notified()).await;
        tokio::time::sleep_until(started + AT_LEAST).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::act::tests::{Fake, NOW, chat};
    use crate::sessions::record::tests::tempdir;

    #[test]
    fn dev_builds_run_the_loops_only_when_asked() {
        assert!(enabled(false, None));
        assert!(!enabled(true, None));
        assert!(!enabled(true, Some("0")));
        assert!(enabled(true, Some("1")));
    }

    #[test]
    fn the_helpers_version_is_read_from_its_script() {
        assert_eq!(helper_version(), version_in(crate::agentd::HELPER));
        assert_eq!(version_in("x\nVERSION = 12\n"), 12);
        assert_eq!(version_in("no version"), 1);
    }

    #[test]
    fn a_machine_is_tried_again_after_5_15_30_s_then_every_minute() {
        let secs: Vec<u64> = (1..=6).map(|n| retry_after(n).as_secs()).collect();
        assert_eq!(secs, [5, 15, 30, 60, 60, 60]);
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

    #[test]
    fn a_connection_begins_when_its_first_seen_connected() {
        let listed = json!({"machines": [
            {"name": "vps", "state": "connected"},
            {"name": "devdesk", "state": "unreachable", "since_ms": 5, "why": "no route to host"},
        ]});
        let first = machines_now(&BTreeMap::new(), &listed, Ok(()), 100);
        assert_eq!(first[""].since, Some(100));
        assert_eq!(first["vps"].since, Some(100));
        assert_eq!(first["devdesk"].since, None);
        assert_eq!(first["devdesk"].error.as_deref(), Some("no route to host"));
        let mut with_helpers = first.clone();
        with_helpers.get_mut("vps").unwrap().helpers_at = Some(150);
        let later = machines_now(&with_helpers, &listed, Ok(()), 200);
        assert_eq!(later["vps"].since, Some(100), "the same connection");
        assert_eq!(later["vps"].helpers_at, Some(150));
        // It dropped, then came back: a new connection, its helpers unread.
        let away = json!({"machines": [{"name": "vps", "state": "unreachable"}]});
        let dropped = machines_now(&later, &away, Ok(()), 300);
        assert_eq!(dropped["vps"].since, None);
        let back = machines_now(&dropped, &listed, Ok(()), 400);
        assert_eq!(back["vps"].since, Some(400));
        assert_eq!(back["vps"].helpers_at, None);
        // This computer's herdr-core not answering.
        let none = machines_now(&back, &Value::Null, Err("can't run herdr-core".into()), 500);
        assert_eq!(none[""].state, "unreachable");
        assert_eq!(none.len(), 1);
    }

    fn settled(name: &str) -> MachineNow {
        MachineNow {
            name: name.into(),
            state: "connected".into(),
            since: Some(NOW - 60_000),
            helpers_at: Some(NOW - 1_000),
            ..Default::default()
        }
    }

    /// A second copy of one conversation, watching only: said once (a
    /// "would" and a "two_copies"), not each pass, and again if it comes
    /// back after it was mended; nothing done.
    #[tokio::test]
    async fn a_second_copy_is_written_down_once_while_it_holds() {
        let mut r = Record::in_memory("t").unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        let mut t2 = chat("vps/t2", Some("c1"), None);
        t2["created_ms"] = json!(200);
        hands.add(t2);
        let mut lp = Loop::default();
        let mut told = vec![];
        let m = settled("vps");
        let none: Option<&Fake> = None;
        let p = pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            none,
            &mut lp,
            8,
            &|| NOW,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        assert_eq!(
            p.violations.iter().map(|v| v.kind).collect::<Vec<_>>(),
            ["two_copies"]
        );
        assert_eq!(p.plans.len(), 1);
        assert_eq!(p.new, 2);
        let p = pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            none,
            &mut lp,
            8,
            &|| NOW,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        assert_eq!(p.new, 0, "still so: not said again");
        assert_eq!(
            hands.terminal("vps/t2").unwrap()["state"],
            "live",
            "watching only"
        );
        // Mended outside; then back.
        hands.terminals.borrow_mut().remove("vps/t2");
        pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            none,
            &mut lp,
            8,
            &|| NOW,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        let mut t3 = chat("vps/t3", Some("c1"), None);
        t3["created_ms"] = json!(300);
        hands.add(t3);
        let p = pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            none,
            &mut lp,
            8,
            &|| NOW,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        assert_eq!(p.new, 2);
        assert_eq!(r.events(None, Some("would"), 10).unwrap().len(), 2);
        assert_eq!(r.events(None, Some("violation"), 10).unwrap().len(), 2);
        assert!(told.is_empty());
    }

    /// Acting, the same: the later copy stopped, then nothing more.
    #[tokio::test]
    async fn acting_a_pass_stops_the_copy_and_the_next_finds_all_well() {
        let mut r = Record::in_memory("t").unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        let mut t2 = chat("vps/t2", Some("c1"), None);
        t2["created_ms"] = json!(200);
        hands.add(t2);
        let mut lp = Loop::default();
        let mut told = vec![];
        let m = settled("vps");
        let p = pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            Some(&hands),
            &mut lp,
            8,
            &|| NOW,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        assert_eq!(p.done.unwrap().acted, 1);
        let p = pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            Some(&hands),
            &mut lp,
            8,
            &|| NOW,
            &mut |n| told.push(n),
        )
        .await
        .unwrap();
        assert!(p.plans.is_empty() && p.violations.is_empty(), "{p:?}");
    }

    /// A machine not settled: nothing decided or checked, and what was
    /// said of it isn't said again when it settles.
    #[tokio::test]
    async fn a_machine_not_settled_holds_its_sessions() {
        let mut r = Record::in_memory("t").unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), Some("exited")));
        let mut lp = Loop::default();
        let mut m = settled("vps");
        m.since = Some(NOW - 1_000);
        let p = pass(
            &mut r,
            &m,
            &hands.picture(),
            &Helpers::new(),
            Some(&hands),
            &mut lp,
            8,
            &|| NOW,
            &mut |_| {},
        )
        .await
        .unwrap();
        assert!(p.plans.is_empty() && p.violations.is_empty());
        assert!(hands.calls().is_empty());
        assert!(r.archived().unwrap().is_empty());
    }

    #[test]
    fn the_stream_feeds_the_picture_and_wakes_its_machine() {
        seen(&json!({"seq": 1, "terminals": [chat("watch-test/t1", Some("c1"), None)]}));
        assert!(now_known().pictured.is_some());
        assert!(now_known().picture.terminals.contains_key("watch-test/t1"));
        seen(&json!({"jsonrpc": "2.0", "method": "event", "params": {
            "type": "removed", "terminal": "watch-test/t1", "seq": 2, "data": {}}}));
        assert!(!now_known().picture.terminals.contains_key("watch-test/t1"));
    }
}
