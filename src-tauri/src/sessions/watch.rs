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
//! violation once while it holds; what the last check found stays in
//! `Known` for the window. A slow or unreachable machine keeps its
//! error for its sessions and is tried again after 5 s, 15 s, 30 s, then
//! every minute; no other machine waits for it.
//!
//! Only the Sheepy holding `~/.sheepy/reconciler.lock` runs the loops (one
//! per Mac); a development build only with `SHEEPY_RECONCILE=1`. Every
//! Sheepy writes the person's actions (person.rs), lock or not.

use super::act::{self, Hands};
use super::check::{self, Violation};
use super::decide::{self, MachineNow, Plan};
use super::record::{Archived, By, Fork, Record, Result};
use super::view::{self, Change, Helpers, Picture};
use super::{budget, migrate};
use serde::Serialize;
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
    /// When each machine's last update ended: it's shown as updating, not
    /// checking, until it's live again (`reach`), for `UPDATED_SHOWN`.
    pub updated: HashMap<String, i64>,
    /// Each machine's violations, as its last settled pass found them
    /// (`keep_violations`): the window shows them under the machine.
    pub violations: BTreeMap<String, Vec<Violation>>,
}

/// What's known, shared by the loops and the window: Sheepy's own
/// (`global`), or a test's.
pub type Shared = &'static Mutex<Known>;

/// Sheepy's own.
pub fn global() -> Shared {
    static KNOWN: OnceLock<Mutex<Known>> = OnceLock::new();
    KNOWN.get_or_init(Default::default)
}

fn lock(k: Shared) -> MutexGuard<'static, Known> {
    k.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Who runs the loops on a Sheepy folder, for the window (decision 13):
/// whether any Sheepy holds its `reconciler.lock` (`held`), whether this
/// one does (`here`: its loops run, so what it knows of herdr-core is
/// real), whether that holder acts (`acts`), and whether this one's loops
/// wait for the lock (`waits`: it'll be this one's once no other has it).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Loops {
    pub held: bool,
    pub here: bool,
    pub acts: bool,
    pub waits: bool,
}

/// The folders whose lock this process holds, and those whose loops wait
/// for it.
fn holding() -> MutexGuard<'static, (HashSet<PathBuf>, HashSet<PathBuf>)> {
    static HELD: OnceLock<Mutex<(HashSet<PathBuf>, HashSet<PathBuf>)>> = OnceLock::new();
    HELD.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// What the lock's holder writes in it: whether it acts.
const ACTS: &str = "acts";
const WATCHES: &str = "watches";

/// While this process holds `dir`'s lock (or waits for it): noted, and
/// let go of when the loops end.
struct Holding {
    dir: PathBuf,
    held: bool,
}

impl Holding {
    fn waits(dir: &Path) -> Self {
        holding().1.insert(dir.to_path_buf());
        Self {
            dir: dir.to_path_buf(),
            held: false,
        }
    }
    /// The lock is this process's: `f`, written with whether it acts.
    fn got(&mut self, f: &mut File, acts: bool) {
        use std::io::{Seek, Write};
        let _ = f
            .set_len(0)
            .and_then(|()| f.rewind())
            .and_then(|()| f.write_all(if acts { ACTS } else { WATCHES }.as_bytes()));
        let mut h = holding();
        h.1.remove(&self.dir);
        h.0.insert(self.dir.clone());
        self.held = true;
    }
}

impl Drop for Holding {
    fn drop(&mut self) {
        let mut h = holding();
        h.0.remove(&self.dir);
        h.1.remove(&self.dir);
    }
}

/// Who runs the loops on `dir` now. Another process's lock is tried (and
/// let go at once, as it would be) and, if held, read for whether its
/// holder acts.
pub fn loops(dir: &Path) -> Loops {
    let (here, waits) = {
        let h = holding();
        (h.0.contains(dir), h.1.contains(dir))
    };
    if here {
        return Loops {
            held: true,
            here,
            acts: act::acting(),
            waits: false,
        };
    }
    let path = dir.join("reconciler.lock");
    if !path.exists() {
        return Loops {
            waits,
            ..Loops::default()
        };
    }
    let held = matches!(try_lock(&path), Ok(None));
    let acts = held && std::fs::read_to_string(&path).is_ok_and(|s| s.trim() == ACTS);
    Loops {
        held,
        here: false,
        acts,
        waits,
    }
}

/// What Sheepy can say of a machine's sessions now (decisions 8 and 9):
/// they're as herdr-core and their helpers say, or it doesn't know yet,
/// or why it can't know.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "now", rename_all = "snake_case")]
pub enum Reach {
    /// As herdr-core and their helpers say now: herdr-core's picture has
    /// come, and its helpers were read in its current connection.
    Live,
    /// Not known yet ("checking…"): Sheepy has just started, or the
    /// machine's connection is new.
    Checking,
    /// Its last look failed, or herdr-core can't reach it: `why`, and when
    /// it's looked at again (`retry_at`), if Sheepy knows.
    Down { why: String, retry_at: Option<i64> },
    /// herdr-core is being updated there ("updating…", decision 28), or
    /// just was and Sheepy is reading it again: its sessions run on, and
    /// nothing is decided about them meanwhile.
    Updating,
}

/// How long after its update a machine that isn't live yet is shown as
/// updating: past it, as it is (checking, or why it's down).
pub const UPDATED_SHOWN: i64 = 120_000;

/// What `k` says of machine `name`'s sessions now.
pub fn reach(k: &Known, name: &str) -> Reach {
    reach_at(k, name, super::record::now_ms())
}

/// `reach`, at `now`.
pub fn reach_at(k: &Known, name: &str, now: i64) -> Reach {
    if k.updating.contains(name) || k.updating.contains("") {
        return Reach::Updating;
    }
    let shown = reach_now(k, name);
    let just_updated = k
        .updated
        .get(name)
        .is_some_and(|at| now - at < UPDATED_SHOWN);
    match shown {
        Reach::Live => Reach::Live,
        _ if just_updated => Reach::Updating,
        other => other,
    }
}

/// What `k` says of machine `name`'s sessions, updates aside.
fn reach_now(k: &Known, name: &str) -> Reach {
    let Some(m) = k.machines.get(name) else {
        return Reach::Checking;
    };
    match m.state.as_str() {
        "connected" => {}
        // herdr-core is dialing it: its sessions aren't known yet.
        "connecting" => return Reach::Checking,
        state => {
            return Reach::Down {
                why: m.why.clone().unwrap_or_else(|| state.to_string()),
                retry_at: None,
            };
        }
    }
    if let Some(e) = &m.error {
        return Reach::Down {
            why: e.clone(),
            retry_at: m.retry_at,
        };
    }
    let read = m
        .since
        .is_some_and(|s| m.helpers_at.is_some_and(|h| h >= s));
    if k.pictured.is_some() && read {
        Reach::Live
    } else {
        Reach::Checking
    }
}

/// A session as the window shows it: as the view has it, and what's
/// known of its machine now (only `Live` makes its state current).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Shown {
    #[serde(flatten)]
    pub session: view::Session,
    pub reach: Reach,
}

/// Every session `k` and the record (`archive`, `forks`) know, each with
/// what's known of its machine.
pub fn shown(k: &Known, archive: &[Archived], forks: &[Fork]) -> Vec<Shown> {
    view::sessions(&k.picture, &k.helpers, archive, forks)
        .into_iter()
        .map(|session| Shown {
            reach: reach(k, &session.machine),
            session,
        })
        .collect()
}

/// A copy of what's known now.
pub fn now_known() -> Known {
    now_in(global())
}

/// A copy of what `known` says now.
pub fn now_in(known: Shared) -> Known {
    lock(known).clone()
}

/// When the terminal at `address` started, as Sheepy's picture has it
/// now (None: not known): which one a person's write means (hc.rs
/// `run_to`).
pub fn started(address: &str) -> Option<i64> {
    started_in(global(), address)
}

fn started_in(known: Shared, address: &str) -> Option<i64> {
    lock(known).picture.terminals.get(address)?["created_ms"].as_i64()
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

/// herdr-core's stream ended: its picture isn't current until the next
/// snapshot comes.
pub fn unseen() {
    unseen_in(global());
}

/// `unseen`, in `known`.
pub fn unseen_in(known: Shared) {
    let mut k = lock(known);
    k.pictured = None;
    k.picture.ended();
}

/// A line of herdr-core's `events --json` (or a full picture): into the
/// picture, and the machine it's about passed soon.
pub fn seen(v: &Value) {
    seen_in(global(), v);
}

/// `seen`, into `known`.
pub fn seen_in(known: Shared, v: &Value) {
    let change = {
        let mut k = lock(known);
        let c = k.picture.apply(v);
        if c == Change::Whole && k.pictured.is_none() {
            k.pictured = Some(super::record::now_ms());
        }
        c
    };
    told(change);
}

/// A snapshot from a fresh `events --json` of its own, not the stream
/// (lib.rs `refresh_now`): into the picture if it's no older than it
/// (`Picture::apply_aside`). It doesn't make the picture current: only the
/// stream's own snapshot does, as one taken aside may be from before
/// herdr-core restarted.
pub fn seen_aside(v: &Value) {
    seen_aside_in(global(), v);
}

/// `seen_aside`, into `known`.
pub fn seen_aside_in(known: Shared, v: &Value) {
    let change = lock(known).picture.apply_aside(v);
    told(change);
}

/// Wakes the passes a change concerns.
fn told(change: Change) {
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
    let mut put = |name: &str, state: &str, why: Option<String>| {
        let was = before.get(name);
        let connected = state == "connected";
        // Still the connection it was in. One unsettled while connected
        // (`unsettle`: herdr-core was updated there) counts from now.
        let same = was.filter(|w| connected && w.state == "connected");
        let since = match same {
            Some(w) => w.since.or(Some(now)),
            None if connected => Some(now),
            None => None,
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
                why,
                // Its loop's last look holds while the connection does.
                error: same.and_then(|w| w.error.clone()),
                retry_at: same.and_then(|w| w.retry_at),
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
    /// What the check found. None: it didn't check, the machine not
    /// settled (which isn't the same as finding nothing).
    pub violations: Option<Vec<Violation>>,
    /// Plans and violations written down this pass.
    pub new: usize,
    /// What was done, when this Sheepy acts.
    pub done: Option<act::Done>,
}

/// Each conversation's retries on `machine`, from the record: when, and
/// the shell each ended first (act.rs).
pub(super) fn retries(
    record: &Record,
    machine: &str,
) -> Result<HashMap<String, Vec<decide::Retried>>> {
    let mut out: HashMap<String, Vec<decide::Retried>> = HashMap::new();
    for e in record.events(None, Some("retried"), 500)? {
        if e.machine == machine
            && let Some(s) = e.session
        {
            let d = &e.detail;
            let ended = d["from"]
                .as_str()
                .filter(|_| d["stop"] == true)
                .map(|from| (from.to_string(), d["created_ms"].as_i64()));
            out.entry(s).or_default().push(decide::Retried {
                at: e.at,
                ended,
                counted: d["busy"] != true,
            });
        }
    }
    Ok(out)
}

/// Why a Sheepy that only watches lets an action go (`let_go`).
pub const ONLY_WATCHING: &str = "this Sheepy only watches: nothing here carries it out";

/// Watching only: the actions on `machine`'s conversations that are due
/// (waiting and due, or left part way) are let go, written down as
/// dropped. This Sheepy holds the lock, so no other carries them out
/// while it runs, and one carried out long after, by the first Sheepy
/// that acts, would start a conversation nobody asked for then (a
/// person's move that failed after the chat stopped, say); left, each
/// would also be shown stuck for good. A herdr-core update's stays: its
/// look at the terminal list after is owed (decision 14).
fn let_go(record: &mut Record, machine: &str, now: i64) -> Result<()> {
    for a in record.actions()? {
        if a.machine == machine && a.session.is_some() && act::due(&a, now) {
            let why = json!({ "why": ONLY_WATCHING });
            record.action_finished(a.id, "dropped", &why, By::Reconciler, now)?;
        }
    }
    Ok(())
}

/// One pass on machine `m`, from `picture` and `helpers`: decides, then
/// acts with `hands` (None: writes down what it would do, and lets go of
/// what's due in the journal, `let_go`), and checks when it has settled.
/// `tell`: the window.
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
    if hands.is_none() {
        let_go(record, &m.name, t)?;
    }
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
        let lately = record.finished_since(&m.name, t - act::HOLD_MS)?;
        let found = check::check(
            &m.name, picture, helpers, &archive, &forks, &actions, &lately, &lp.before, t,
        );
        lp.before = check::with_terminals(&m.name, picture, helpers);
        for v in &found {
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
        out.violations = Some(found);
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
        // Nothing is carried out on a machine whose connection hasn't
        // settled, the journal's actions included: what they re-read there
        // may be herdr-core's last-known record from before the line
        // dropped (decision 10). decide plans nothing then either.
        Some(_) if !decide::settled(m, t) => out.done = Some(act::Done::default()),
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

/// What `pass` found on machine `machine`, kept in `known` for the window:
/// a pass that checked replaces the machine's list (one that found nothing
/// empties it); one that didn't (not settled) leaves the last list, as
/// what was said of it still holds then.
fn keep_violations(known: Shared, machine: &str, pass: &Pass) {
    if let Some(found) = &pass.violations {
        lock(known)
            .violations
            .insert(machine.to_string(), found.clone());
    }
}

/// herdr-core updates, as the reconciler's action (core_update.rs): asked
/// for (`SHEEPY_CORE_UPDATE=ask`: when the file `update-herdr-core` appears
/// in Sheepy's folder), else at start and every hour; a machine still to
/// be updated is looked at again every two minutes.
struct Updates {
    /// Whether this Sheepy brings herdr-core up to date (`rolls_out`).
    runs: bool,
    ask: bool,
    queue: Option<crate::core_update::Queue>,
    running:
        Option<tokio::task::JoinHandle<(Vec<crate::core_update::Step>, crate::core_update::Queue)>>,
    next: tokio::time::Instant,
    action: Option<i64>,
    /// What runs is an update a stopped Sheepy left (`left`).
    after_left: bool,
    /// The record, for the rollout's own connection to it, as this Sheepy.
    path: PathBuf,
    app: String,
}

/// This Sheepy as the rollout sees it (core_update::Around): the journal
/// on its own connection to the record, what's known of herdr-core, and
/// the loops it holds back.
struct Rollout {
    known: Shared,
    record: Mutex<Record>,
    /// Its action in the journal, where it notes the machine it updates
    /// now, for the person's actions to wait (person.rs `updating`).
    action: Option<i64>,
}

impl crate::core_update::Around for Rollout {
    /// An action running there, by anyone (a person's too); the rollout's
    /// own aside. A journal it can't read counts as one: nothing is updated
    /// on a guess.
    fn acting(&self, machine: Option<&str>) -> bool {
        let record = self
            .record
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        record.actions().map_or(true, |all| {
            all.iter().any(|a| {
                a.kind != act::CORE_UPDATE
                    && a.state == "running"
                    && machine.is_none_or(|m| a.machine == m)
            })
        })
    }

    fn live(&self, machine: &str) -> Option<Vec<crate::core_update::Identity>> {
        let k = lock(self.known);
        let m = k.machines.get(machine)?;
        if k.pictured.is_none() || !decide::settled(m, super::record::now_ms()) {
            return None;
        }
        Some(
            k.picture
                .on(machine)
                .filter(|t| t["state"] == "live")
                .filter_map(|t| {
                    Some(crate::core_update::Identity {
                        address: t["address"].as_str()?.to_string(),
                        created_ms: t["created_ms"].as_u64()?,
                    })
                })
                .collect(),
        )
    }

    fn before(&self, machine: &str, before: &[crate::core_update::Identity]) {
        let Some(id) = self.action else { return };
        let mut record = self
            .record
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let detail = record
            .actions()
            .ok()
            .and_then(|all| all.into_iter().find(|a| a.id == id))
            .map(|a| crate::core_update::with_before(&a.detail, machine, before));
        if let Some(d) = detail
            && let Err(e) = record.action_detail(id, &d)
        {
            log::warn!("the session record, for herdr-core's update: {e}");
        }
    }

    fn process(&self, _machine: &str, child: &crate::core_update::Child) {
        let Some(id) = self.action else { return };
        let mut record = self
            .record
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let step = record
            .actions()
            .ok()
            .and_then(|all| all.into_iter().find(|a| a.id == id))
            .and_then(|a| a.step)
            .and_then(|s| crate::core_update::with_child(&s, child));
        if let Some(step) = step
            && let Err(e) = record.action_step(id, &step)
        {
            log::warn!("the session record, for herdr-core's update: {e}");
        }
    }

    fn updating(&self, machine: &str, now: crate::core_update::Updating) {
        use crate::core_update::Updating;
        if let Some(id) = self.action {
            let step = match now {
                Updating::Begins => {
                    crate::core_update::updating_step(machine, super::record::now_ms())
                }
                Updating::Ran | Updating::CalledOff => String::new(),
            };
            let mut record = self
                .record
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(e) = record.action_step(id, &step) {
                log::warn!("the session record, for herdr-core's update: {e}");
            }
        }
        {
            let mut k = lock(self.known);
            let at = super::record::now_ms();
            match (machine, now) {
                ("", Updating::Begins) => {
                    let all: Vec<String> = k.machines.keys().cloned().collect();
                    k.updating.extend(all);
                    k.updating.insert(String::new());
                }
                ("", done) => {
                    let all: Vec<String> = k.updating.drain().collect();
                    if done == Updating::Ran {
                        for m in all {
                            k.updated.insert(m, at);
                        }
                    }
                }
                (m, Updating::Begins) => {
                    k.updating.insert(m.to_string());
                }
                (m, done) => {
                    k.updating.remove(m);
                    if done == Updating::Ran {
                        k.updated.insert(m.to_string(), at);
                    }
                }
            }
        }
        match now {
            Updating::Begins => {}
            // Its facts count again only once it has settled anew.
            Updating::Ran => {
                unsettle(self.known, (!machine.is_empty()).then_some(machine));
                poke();
            }
            // Nothing changed there: as it was, the window told at once.
            Updating::CalledOff => poke(),
        }
    }
}

/// Whether the loops bring herdr-core up to date (decision 28): wherever
/// they run, watching only too, as a release runs them (only one Sheepy
/// per Mac runs them, under its lock). In a test (`test`), only the real
/// one asked for it (`SHEEPY_REAL_ROLLOUT=1`, scripts/real-update.sh): a
/// test's stand-in is no herdr-core to update.
fn rolls_out(test: bool, real: Option<&str>) -> bool {
    !test || real == Some("1")
}

/// How often herdr-core is looked at when nothing's waiting for an update.
const UPDATE_EVERY: Duration = Duration::from_secs(3600);

/// The file that asks for a herdr-core update, in Sheepy's folder.
pub const UPDATE_ASKED: &str = "update-herdr-core";

/// Machine `machine` (None: every one) settles again from now.
fn unsettle(known: Shared, machine: Option<&str>) {
    let mut k = lock(known);
    for (name, m) in k.machines.iter_mut() {
        if machine.is_none_or(|x| x == name) {
            m.since = None;
            m.helpers_at = None;
        }
    }
}

impl Updates {
    fn new(runs: bool, ask: bool, path: PathBuf, app: String) -> Updates {
        Updates {
            runs,
            ask,
            queue: Some(Default::default()),
            running: None,
            next: tokio::time::Instant::now(),
            action: None,
            after_left: false,
            path,
            app,
        }
    }

    /// An update another Sheepy noted (decision 28), as this one's rollout
    /// isn't running: one that stopped part way left its update running
    /// (herdr-core's own process outlives it), and this one holds its
    /// calls while it runs (`core_update::wait_out`); one that still runs
    /// (or whose update may have begun, its process not known) is waited
    /// for: none starts here until its limit has passed. Then, or when it
    /// never began, its step is cleared. Whether this one waits (and starts
    /// nothing now).
    async fn left(&mut self, record: &mut Record, known: Shared) -> bool {
        use crate::core_update::Left;
        if self.running.is_some() {
            return true;
        }
        let now = super::record::now_ms();
        let Some(a) = record
            .actions()
            .ok()
            .and_then(|all| all.into_iter().find(|a| a.kind == act::CORE_UPDATE))
        else {
            return false;
        };
        let orphan = match crate::core_update::left_update(a.step.as_deref(), now) {
            Left::Nothing => return false,
            Left::Waits => return true,
            Left::Orphan(o) if crate::core_update::still_runs(&o.process).await => {
                crate::core_update::Orphan {
                    before: crate::core_update::noted_before(&a.detail, &o.on),
                    ..o
                }
            }
            Left::Orphan(_) | Left::Clear => {
                if let Err(e) = record.action_step(a.id, "") {
                    log::warn!("the session record, for herdr-core's update: {e}");
                }
                return false;
            }
        };
        let rollout = match Record::open(&self.path, &self.app) {
            Ok(r) => Rollout {
                known,
                record: Mutex::new(r),
                action: Some(a.id),
            },
            Err(e) => {
                log::warn!("the session record, for herdr-core's update: {e}");
                return false;
            }
        };
        log::info!(
            "herdr-core's update on {} that a Sheepy that stopped began still runs: held until it's done",
            decide::place(&orphan.on)
        );
        // Held from now: before this returns, so no call of this Sheepy's
        // goes there unheld.
        let held = crate::core_update::hold(&orphan, &rollout);
        self.action = Some(a.id);
        self.after_left = true;
        let mut queue = self.queue.take().unwrap_or_default();
        self.running = Some(tokio::spawn(async move {
            let steps = crate::core_update::wait_out(&orphan, &rollout, held).await;
            if steps.iter().any(|s| s.stops()) {
                queue.halt();
            }
            (steps, queue)
        }));
        true
    }

    /// Starts an update when one is due, or takes in one that finished.
    async fn step(
        &mut self,
        dir: &Path,
        record: &mut Record,
        known: Shared,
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
            let (steps, mut queue) = match task.await {
                Ok(done) => done,
                Err(e) => (vec![], {
                    log::warn!("the herdr-core update stopped: {e}");
                    // Stopped part way: nothing stays held back.
                    lock(known).updating.clear();
                    unsettle(known, None);
                    Default::default()
                }),
            };
            for s in &steps {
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
                + if std::mem::take(&mut self.after_left) {
                    // The rest of the rollout the stopped Sheepy didn't
                    // get to (its other machines): at the next look.
                    Duration::ZERO
                } else if pending {
                    crate::core_update::LOOK_AGAIN
                } else {
                    UPDATE_EVERY
                };
            self.queue = Some(queue);
            return;
        }
        // Stopped on a loss (decision 14): until Sheepy starts again.
        if self.queue.as_ref().is_some_and(|q| q.halted()) {
            return;
        }
        // An update another Sheepy noted first, due or not.
        if self.left(record, known).await {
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
        // Its own connection to the record: to look for actions running
        // where it's about to update (decision 14), between machines.
        let mut rollout = match Record::open(&self.path, &self.app) {
            Ok(r) => Rollout {
                known,
                record: Mutex::new(r),
                action: None,
            },
            Err(e) => {
                log::warn!("the session record, for herdr-core's update: {e}");
                return;
            }
        };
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
        rollout.action = self.action;
        let mut queue = self.queue.take().unwrap_or_default();
        self.running = Some(tokio::spawn(async move {
            let steps =
                crate::core_update::bring_up(&crate::core_update::wanted(), &mut queue, &rollout)
                    .await;
            (steps, queue)
        }));
    }
}

/// How soon a machine is looked at again when herdr-core was running all
/// the commands it runs there at once.
pub const BUSY_AGAIN: Duration = Duration::from_secs(1);

/// What a failed look at machine `m`'s helpers (`e`) leaves on it, with
/// its `failures` in a row: how long until it's looked at again. herdr-core
/// busy there is soon again, not a failure (decision 20).
fn looked_and_failed(
    m: Option<&mut MachineNow>,
    failures: &mut u32,
    e: String,
    now: i64,
) -> Duration {
    if act::busy(&e) {
        return BUSY_AGAIN;
    }
    *failures += 1;
    let wait = retry_after(*failures);
    if let Some(m) = m {
        m.error = Some(e);
        m.retry_at = Some(now + wait.as_millis() as i64);
    }
    wait
}

/// The longest a machine's helpers are waited for (herdr-core's own limit
/// on the command is 20 s): one that doesn't answer has its error on its
/// sessions, and its loop goes on.
pub const HELPERS_WAIT: Duration = Duration::from_secs(30);

/// The helpers' states on `machine`, within its budget, waiting at most
/// `wait`.
async fn read_helpers(machine: &str, wait: Duration) -> std::result::Result<Vec<Value>, String> {
    let on = (!machine.is_empty()).then_some(machine);
    let read = budget::within(machine, || crate::agentd::states(on));
    tokio::time::timeout(crate::hc::patience(wait), read)
        .await
        .unwrap_or_else(|_| {
            Err(format!(
                "{} didn't answer within {} s",
                decide::place(machine),
                wait.as_secs()
            ))
        })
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
        if let Err(e) = watch(dir, app, tell, global()).await {
            log::error!("the session record stopped: {e}");
        }
    });
}

/// The window's notices, shared by every loop.
type Tell = std::sync::Arc<Mutex<dyn FnMut(act::Notice) + Send>>;

/// The loops, on `known`, with the record in `dir`, as Sheepy `app`:
/// for as long as Sheepy runs.
pub(crate) async fn watch(
    dir: PathBuf,
    app: String,
    tell: impl FnMut(act::Notice) + Send + 'static,
    known: Shared,
) -> std::result::Result<(), String> {
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut holding = Holding::waits(&dir);
    let mut _lock = loop {
        match try_lock(&dir.join("reconciler.lock")) {
            Ok(Some(f)) => break f,
            Ok(None) => tokio::time::sleep(LOCK_RETRY).await,
            Err(e) => return Err(format!("its lock: {e}")),
        }
    };
    holding.got(&mut _lock, act::acting());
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
    let mut updates = Updates::new(
        rolls_out(
            cfg!(test),
            std::env::var("SHEEPY_REAL_ROLLOUT").ok().as_deref(),
        ),
        std::env::var("SHEEPY_CORE_UPDATE").as_deref() == Ok("ask"),
        path.clone(),
        app.clone(),
    );
    // Before anything else: an update a Sheepy that stopped left running
    // holds this one's calls from the start (decision 28).
    if updates.runs {
        updates.left(&mut record, known).await;
    }
    let mut loops: HashMap<String, tokio::task::JoinHandle<()>> = HashMap::new();
    loop {
        let now = super::record::now_ms();
        if let Err(e) = record.beat(std::process::id(), since, now) {
            log::warn!("the session record's heartbeat: {e}");
        }
        // Once a day: a copy, then what's a month old let go of (it's in
        // the event log, `events/` beside the record).
        match record.backup(&path, now) {
            Ok(Some(_)) => match record.trim(now) {
                Ok(n) if n > 0 => log::info!("the session record let go of {n} events a month old"),
                Ok(_) => {}
                Err(e) => log::warn!("the session record's trim: {e}"),
            },
            Ok(None) => {}
            Err(e) => log::warn!("the session record's backup: {e}"),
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
            let mut k = lock(known);
            let next = machines_now(&k.machines, &machines, here, now);
            k.machines = next;
        }
        let names: Vec<String> = lock(known).machines.keys().cloned().collect();
        for name in names {
            if loops.get(&name).is_none_or(|h| h.is_finished()) {
                let (path, app, tell) = (path.clone(), app.clone(), tell.clone());
                let n = name.clone();
                loops.insert(
                    name,
                    tokio::spawn(
                        async move { machine_loop(n, path, app, acting, tell, known).await },
                    ),
                );
            }
        }
        if updates.runs {
            let mut told = vec![];
            updates
                .step(&dir, &mut record, known, &mut |n| told.push(n))
                .await;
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
async fn machine_loop(
    name: String,
    path: PathBuf,
    app: String,
    acting: bool,
    tell: Tell,
    known: Shared,
) {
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
            let k = lock(known);
            (k.machines.get(&name).cloned(), k.updating.contains(&name))
        };
        let Some(m) = m else {
            // Gone from herdr-core's list: what its checks found goes with
            // its loop, as the loop's own memory does.
            lock(known).violations.remove(&name);
            return;
        };
        let mut wait = EVERY;
        if m.state == "connected" && !updating {
            match read_helpers(&name, HELPERS_WAIT).await {
                Ok(list) => {
                    failures = 0;
                    let now = super::record::now_ms();
                    let picture = {
                        let mut k = lock(known);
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
                        let k = lock(known);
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
                    if let Ok(p) = &r {
                        keep_violations(known, &name, p);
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
                    let mut k = lock(known);
                    wait = looked_and_failed(
                        k.machines.get_mut(&name),
                        &mut failures,
                        e,
                        super::record::now_ms(),
                    );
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

    /// The window's question (decision 13): who runs the loops on this
    /// folder, and does that one act? Another Sheepy is played by a second
    /// open, which the system's lock treats as another process's.
    #[test]
    fn the_window_learns_who_runs_the_loops_and_whether_it_acts() {
        use std::io::Write;
        let dir = tempdir();
        let path = dir.join("reconciler.lock");
        assert_eq!(
            loops(&dir),
            Loops::default(),
            "no Sheepy has run its loops here"
        );
        // Another Sheepy holds it, and acts.
        let mut other = try_lock(&path).unwrap().expect("free");
        other.write_all(ACTS.as_bytes()).unwrap();
        assert_eq!(
            loops(&dir),
            Loops {
                held: true,
                here: false,
                acts: true,
                waits: false
            }
        );
        assert!(loops(&dir).held, "asking doesn't take it");
        // Another that only watches.
        other.set_len(0).unwrap();
        std::fs::write(&path, WATCHES).unwrap();
        assert_eq!(
            loops(&dir),
            Loops {
                held: true,
                here: false,
                acts: false,
                waits: false
            }
        );
        // It ended without a word: what it wrote doesn't count once the lock is free.
        std::fs::write(&path, ACTS).unwrap();
        drop(other);
        assert_eq!(loops(&dir), Loops::default(), "a lock nobody holds");
        // This process's loops wait for it, then hold it; it's said in the lock.
        std::fs::write(&path, WATCHES).unwrap();
        let blocker = try_lock(&path).unwrap().expect("free");
        let mut mine = Holding::waits(&dir);
        assert_eq!(
            loops(&dir),
            Loops {
                held: true,
                here: false,
                acts: false,
                waits: true
            }
        );
        drop(blocker);
        let mut f = try_lock(&path).unwrap().expect("free");
        mine.got(&mut f, true);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            ACTS,
            "the holder says it acts"
        );
        assert_eq!(
            loops(&dir),
            Loops {
                held: true,
                here: true,
                acts: act::acting(),
                waits: false
            },
            "never acting in tests"
        );
        mine.got(&mut f, false);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            WATCHES,
            "rewritten whole"
        );
        drop(mine);
        drop(f);
        assert_eq!(
            loops(&dir),
            Loops::default(),
            "let go of once the loops end"
        );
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
        assert_eq!(first["devdesk"].why.as_deref(), Some("no route to host"));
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

    /// After an update there, a machine that stayed connected settles
    /// again from the next look: its connection counts from then, and its
    /// helpers are read again. Unsettled, it was never live again until
    /// its line dropped.
    #[test]
    fn a_machine_unsettled_while_connected_settles_again_from_the_next_look() {
        let listed = json!({"machines": [{"name": "vps", "state": "connected"}]});
        let mut first = machines_now(&BTreeMap::new(), &listed, Ok(()), 100);
        first.get_mut("vps").unwrap().helpers_at = Some(150);
        first.get_mut("").unwrap().helpers_at = Some(150);
        static KNOWN: OnceLock<Mutex<Known>> = OnceLock::new();
        let known = KNOWN.get_or_init(Default::default);
        lock(known).machines = first;
        unsettle(known, Some("vps"));
        let after = machines_now(&lock(known).machines, &listed, Ok(()), 200);
        assert_eq!(after["vps"].since, Some(200), "a connection from now");
        assert_eq!(
            after["vps"].helpers_at, None,
            "its helpers to be read again"
        );
        assert_eq!(after[""].since, Some(100), "this computer's wasn't updated");
        let mut read = after.clone();
        read.get_mut("vps").unwrap().helpers_at = Some(250);
        let k = Known {
            machines: read,
            pictured: Some(1),
            ..Default::default()
        };
        assert_eq!(reach(&k, "vps"), Reach::Live);
        assert!(decide::settled(&k.machines["vps"], 200 + decide::SETTLE_MS));
        // This computer's, unsettled, takes every machine with it.
        lock(known).machines = k.machines.clone();
        unsettle(known, None);
        let all = machines_now(&lock(known).machines, &listed, Ok(()), 300);
        assert_eq!((all[""].since, all["vps"].since), (Some(300), Some(300)));
    }

    /// A look at a machine that failed holds until one works, while its
    /// connection lasts: the next `machine ls` doesn't take it away. A
    /// new connection is looked at afresh.
    #[test]
    fn a_failed_look_holds_while_its_connection_does() {
        let listed = json!({"machines": [{"name": "vps", "state": "connected"}]});
        let mut first = machines_now(&BTreeMap::new(), &listed, Ok(()), 100);
        let vps = first.get_mut("vps").unwrap();
        vps.error = Some("took longer than 20s on vps".into());
        vps.retry_at = Some(5_100);
        let later = machines_now(&first, &listed, Ok(()), 200);
        assert_eq!(
            (later["vps"].error.as_deref(), later["vps"].retry_at),
            (Some("took longer than 20s on vps"), Some(5_100))
        );
        let away = json!({"machines": [{"name": "vps", "state": "connecting"}]});
        let dropped = machines_now(&later, &away, Ok(()), 300);
        let back = machines_now(&dropped, &listed, Ok(()), 400);
        assert_eq!(
            (back["vps"].error.as_deref(), back["vps"].retry_at),
            (None, None)
        );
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
            p.violations
                .iter()
                .flatten()
                .map(|v| v.kind)
                .collect::<Vec<_>>(),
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

    /// Watching only, nothing here carries out what the journal holds:
    /// what's due on a conversation (waiting and due, or left part way) is
    /// let go, written down as dropped, before the check looks, so none is
    /// shown stuck. What isn't due yet, a running one of this process's,
    /// another machine's and a machine's own (a herdr-core update's) stay.
    #[tokio::test]
    async fn watching_only_lets_go_of_what_nothing_here_carries_out() {
        fn begin(
            r: &mut Record,
            s: Option<&str>,
            machine: &str,
            kind: &str,
            d: &Value,
            at: i64,
        ) -> i64 {
            r.action_begin(s, machine, kind, d, By::Person, at)
                .unwrap()
                .unwrap()
        }
        let mut r = Record::in_memory("t").unwrap();
        let mine = act::detail(act::Owner::me(), None, None, None);
        let nobodys = json!({});
        let long_ago = NOW - 2 * check::GRACE_MS;
        let lately = NOW - 1_000;
        // A move to a terminal that failed once the chat had stopped.
        let waiting = begin(&mut r, Some("c1"), "vps", act::TO_TERMINAL, &mine, long_ago);
        r.action_failed(waiting, "It ended in the chat.", NOW - 1, false, long_ago)
            .unwrap();
        let left = begin(
            &mut r,
            Some("c2"),
            "vps",
            act::TAKE_OVER,
            &nobodys,
            long_ago,
        );
        let later = begin(&mut r, Some("c3"), "vps", act::REOPEN, &mine, lately);
        r.action_failed(later, "busy", NOW + act::WAIT_MS, false, lately)
            .unwrap();
        let running = begin(&mut r, Some("c4"), "vps", act::CLOSE, &mine, lately);
        let other = begin(
            &mut r,
            Some("c5"),
            "devdesk",
            act::RETRY,
            &nobodys,
            long_ago,
        );
        let update = begin(&mut r, None, "vps", act::CORE_UPDATE, &nobodys, lately);
        let hands = Fake::default();
        let none: Option<&Fake> = None;
        let p = pass(
            &mut r,
            &settled("vps"),
            &hands.picture(),
            &Helpers::new(),
            none,
            &mut Loop::default(),
            8,
            &|| NOW,
            &mut |_| {},
        )
        .await
        .unwrap();
        let kept: Vec<i64> = r.actions().unwrap().iter().map(|a| a.id).collect();
        assert_eq!(kept, [later, running, other, update]);
        let dropped: Vec<(Option<i64>, Value)> = r
            .events(None, Some("dropped"), 10)
            .unwrap()
            .into_iter()
            .map(|e| (e.detail["id"].as_i64(), e.detail["detail"]["why"].clone()))
            .collect();
        let why = json!(ONLY_WATCHING);
        assert_eq!(dropped, [(Some(waiting), why.clone()), (Some(left), why)]);
        assert_eq!(p.violations, Some(vec![]), "let go before the check");
        assert!(
            hands.calls().is_empty(),
            "nothing done: {:?}",
            hands.calls()
        );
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
        assert!(p.plans.is_empty() && p.violations == Some(vec![]), "{p:?}");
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
        assert!(p.plans.is_empty() && p.violations.is_none());
        assert!(hands.calls().is_empty());
        assert!(r.archived().unwrap().is_empty());
    }

    /// A close left unsure in the journal isn't finished while its
    /// machine's connection hasn't settled: what it would read there may be
    /// from before the line dropped. Once settled, it is.
    #[tokio::test]
    async fn the_journal_waits_for_its_machine_to_settle() {
        let mut r = Record::in_memory("t").unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), Some("killed")));
        let c = crate::sessions::act::tests::conversation("vps", "c1");
        crate::sessions::act::tests::unsure(&mut r, act::CLOSE, Some("vps/t1"), &c);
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
        assert_eq!(p.done, Some(act::Done::default()));
        assert!(hands.calls().is_empty(), "{:?}", hands.calls());
        assert_eq!(r.actions().unwrap().len(), 1, "still in the journal");
        let p = pass(
            &mut r,
            &settled("vps"),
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
        assert_eq!(p.done.unwrap().acted, 1);
        assert!(r.actions().unwrap().is_empty());
        assert!(r.archived().unwrap()[0].closed);
    }

    /// What's known, a test's own.
    fn own() -> Shared {
        Box::leak(Box::default())
    }

    /// Conversations, whose ids must never reach the window (decision 1).
    const ID: &str = "5791b893-935c-4c6e-a1d2-3b4c5d6e7f80";
    const UNTITLED: &str = "6802c904-a46d-4d7f-b2e3-4c5d6e7f8091";
    const IN_FOLDER: &str = "7913da15-b57e-4e80-83f4-5d6e7f8091a2";
    const GONE: &str = "8a24eb26-c68f-4f91-94a5-6e7f8091a2b3";
    const HERE: &str = "9b35fc37-d79a-4aa2-a5b6-7f8091a2b3c4";

    fn violation(kind: &'static str, conversation: Option<&str>, about: &str) -> Violation {
        Violation {
            kind,
            conversation: conversation.map(String::from),
            machine: "vps".into(),
            about: about.into(),
        }
    }

    /// What `sessions_state` gives the window of machine `machine`'s
    /// violations (Null: the machine isn't there).
    fn violations_in_state(known: Shared, machine: &str) -> Value {
        let state = crate::sessions_state_of(&now_in(known)).unwrap();
        state["machines"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["machine"] == machine)
            .map_or(Value::Null, |m| m["violations"].clone())
    }

    /// A pass on `m` over `hands`' terminals, watching only, as machine
    /// `m`'s loop makes it: what it found kept in `known`, which has
    /// herdr-core's picture and the machine as the loops keep them.
    async fn pass_kept(r: &mut Record, m: &MachineNow, hands: &Fake, lp: &mut Loop, known: Shared) {
        let picture = hands.picture();
        let none: Option<&Fake> = None;
        let p = pass(
            r,
            m,
            &picture,
            &Helpers::new(),
            none,
            lp,
            8,
            &|| NOW,
            &mut |_| {},
        )
        .await
        .unwrap();
        keep_violations(known, &m.name, &p);
        let mut k = lock(known);
        k.picture = picture;
        k.machines.insert(m.name.clone(), m.clone());
    }

    /// The check's findings reach the window (decision 22): a settled
    /// pass's, each with its session's name and nothing else (no id, no
    /// address); kept while the machine isn't settled, even once mended
    /// meanwhile; emptied by a settled pass that finds nothing. The event
    /// is written once, as before.
    #[tokio::test]
    async fn the_window_gets_what_the_last_settled_check_found() {
        let mut r = Record::in_memory("t").unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some(ID), None));
        let mut t2 = chat("vps/t2", Some(ID), None);
        t2["created_ms"] = json!(200);
        hands.add(t2);
        let known = own();
        let mut lp = Loop::default();
        let m = settled("vps");
        let kinds = || -> Vec<&'static str> {
            lock(known).violations["vps"]
                .iter()
                .map(|v| v.kind)
                .collect()
        };
        pass_kept(&mut r, &m, &hands, &mut lp, known).await;
        assert_eq!(kinds(), ["two_copies"]);
        let shown = violations_in_state(known, "vps");
        assert_eq!(
            shown,
            json!([{"kind": "two_copies", "session": "Fix the build"}])
        );
        let text = shown.to_string();
        for leak in [ID, "vps/t1", "vps/t2", "about"] {
            assert!(!text.contains(leak), "{leak} in {text}");
        }
        // Mended while the machine's connection is new: what it last found
        // holds till it has settled.
        hands.terminals.borrow_mut().remove("vps/t2");
        let unsettled = MachineNow {
            since: Some(NOW - 1_000),
            ..m.clone()
        };
        pass_kept(&mut r, &unsettled, &hands, &mut lp, known).await;
        assert_eq!(kinds(), ["two_copies"]);
        pass_kept(&mut r, &m, &hands, &mut lp, known).await;
        assert_eq!(kinds(), Vec::<&str>::new());
        assert_eq!(violations_in_state(known, "vps"), json!([]));
        assert_eq!(r.events(None, Some("violation"), 10).unwrap().len(), 1);
    }

    /// Each violation's session, as the window names it: its title, else
    /// its folder's last part, found on the violation's own machine by its
    /// conversation. None when it has neither, when the violation names no
    /// conversation (`fork_mismatch`), or when the session isn't known (a
    /// `lost` one is in neither herdr-core's picture nor the archive). A
    /// machine with none has an empty list; this computer is `""`.
    #[test]
    fn each_violation_names_its_session_as_the_window_does_or_none() {
        let mut untitled = chat("vps/t3", Some(UNTITLED), None);
        untitled["labels"][view::TITLE_LABEL] = json!("");
        untitled["cwd"] = json!("/");
        untitled["foreground"]["cwd"] = json!("/");
        let mut in_folder = chat("vps/t4", Some(IN_FOLDER), None);
        in_folder["labels"][view::TITLE_LABEL] = json!("");
        let mut here = chat("t1", Some(HERE), None);
        here["labels"][view::TITLE_LABEL] = json!("Write the docs");
        let mut p = Picture::default();
        p.apply(&json!({"seq": 1, "terminals": [
            chat("vps/t1", Some(ID), None), untitled, in_folder, here,
            // Its id is on vps's lost one: another machine's isn't it.
            chat("devdesk/t1", Some(GONE), None),
        ]}));
        let known = own();
        {
            let mut k = lock(known);
            k.picture = p;
            for name in ["", "vps", "devdesk"] {
                k.machines.insert(name.into(), settled(name));
            }
            k.violations.insert(
                "vps".into(),
                vec![
                    violation("closed_running", Some(ID), "vps/t1"),
                    violation("two_copies", Some(UNTITLED), "vps/t3,vps/t5"),
                    violation("action_stuck", Some(IN_FOLDER), "action 4 (close)"),
                    violation("lost", Some(GONE), "claude conversation"),
                    violation("fork_mismatch", None, "vps/t4: label x, record y"),
                ],
            );
            k.violations.insert(
                "".into(),
                vec![Violation {
                    machine: "".into(),
                    ..violation("two_copies", Some(HERE), "t1,t2")
                }],
            );
        }
        let vps = violations_in_state(known, "vps");
        assert_eq!(
            vps,
            json!([
                {"kind": "closed_running", "session": "Fix the build"},
                {"kind": "two_copies", "session": null},
                {"kind": "action_stuck", "session": "shop"},
                {"kind": "lost", "session": null},
                {"kind": "fork_mismatch", "session": null},
            ])
        );
        let here = violations_in_state(known, "");
        assert_eq!(
            here,
            json!([{"kind": "two_copies", "session": "Write the docs"}])
        );
        assert_eq!(violations_in_state(known, "devdesk"), json!([]));
        let text = format!("{vps}{here}");
        for leak in [
            ID, UNTITLED, IN_FOLDER, GONE, HERE, "vps/t", "t1,t2", "action 4", "label x",
        ] {
            assert!(!text.contains(leak), "{leak} in {text}");
        }
    }

    /// With the record there, as `sessions_state` usually finds it: a
    /// violation about a session only the archive has (a reopen that's
    /// stuck) is named from its archive row.
    #[test]
    fn a_violation_about_an_archived_session_is_named_from_its_row() {
        let _home = crate::hc::fake::Home::new();
        let dir = crate::hc::sheepy_dir().unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let mut r = Record::open(&dir.join("sessions.db"), "t").unwrap();
        let row = Archived {
            machine: "vps".into(),
            title: Some("Old one".into()),
            ..crate::sessions::record::tests::archived(ID, true)
        };
        r.archive_put(&row, By::Person, NOW).unwrap();
        let known = own();
        {
            let mut k = lock(known);
            k.machines.insert("vps".into(), settled("vps"));
            k.violations.insert(
                "vps".into(),
                vec![violation("action_stuck", Some(ID), "action 4 (reopen)")],
            );
        }
        assert_eq!(
            violations_in_state(known, "vps"),
            json!([{"kind": "action_stuck", "session": "Old one"}])
        );
    }

    /// A machine gone from herdr-core's list: its loop ends, and what its
    /// checks found goes with it, as the loop's own memory does.
    #[tokio::test]
    async fn a_machine_gone_takes_its_violations_with_it() {
        let known = own();
        lock(known).violations.insert(
            "vps".into(),
            vec![violation("lost", Some(ID), "claude conversation")],
        );
        let tell: Tell = std::sync::Arc::new(Mutex::new(|_: act::Notice| {}));
        let path = tempdir().join("sessions.db");
        machine_loop("vps".into(), path, "t".into(), false, tell, known).await;
        assert!(lock(known).violations.is_empty());
    }

    #[test]
    fn the_stream_feeds_the_picture_and_wakes_its_machine() {
        let known = own();
        seen_in(
            known,
            &json!({"seq": 1, "terminals": [chat("watch-test/t1", Some("c1"), None)]}),
        );
        assert!(lock(known).pictured.is_some());
        assert!(lock(known).picture.terminals.contains_key("watch-test/t1"));
        seen_in(
            known,
            &json!({"jsonrpc": "2.0", "method": "event", "params": {
            "type": "removed", "terminal": "watch-test/t1", "seq": 2, "data": {}}}),
        );
        assert!(!lock(known).picture.terminals.contains_key("watch-test/t1"));
    }

    /// The window's refresh can't take back a change the stream applied,
    /// and doesn't make the picture current: only the stream's own
    /// snapshot does, once it ended and began again.
    #[test]
    fn a_refresh_aside_neither_takes_back_nor_makes_current() {
        let known = own();
        seen_in(known, &json!({"seq": 7, "terminals": []}));
        seen_in(
            known,
            &json!({"jsonrpc": "2.0", "method": "event", "params": {
            "type": "created", "terminal": "watch-test/t2", "seq": 8,
            "data": chat("watch-test/t2", Some("c2"), None)}}),
        );
        seen_aside_in(known, &json!({"seq": 7, "terminals": []}));
        assert!(lock(known).picture.terminals.contains_key("watch-test/t2"));
        unseen_in(known);
        seen_aside_in(known, &json!({"seq": 2, "terminals": []}));
        assert!(
            lock(known).picture.terminals.is_empty(),
            "herdr-core began again"
        );
        assert!(
            lock(known).pictured.is_none(),
            "not current until the stream's own"
        );
        seen_in(
            known,
            &json!({"seq": 1, "terminals": [chat("watch-test/t1", Some("c1"), None)]}),
        );
        assert!(lock(known).pictured.is_some());
        assert!(lock(known).picture.terminals.contains_key("watch-test/t1"));
    }

    /// While herdr-core is updated somewhere, its sessions are shown as
    /// updating, never down or checking (decision 28); after, as updating
    /// until they're live again, for at most UPDATED_SHOWN; then as they are.
    #[test]
    fn a_machine_being_updated_is_updating_until_its_live_again() {
        let mut k = Known::default();
        let connected = MachineNow {
            name: "vps".into(),
            state: "connected".into(),
            since: Some(10),
            helpers_at: Some(20),
            ..Default::default()
        };
        k.machines.insert("vps".into(), connected.clone());
        k.machines.insert(
            "".into(),
            MachineNow {
                name: "".into(),
                ..connected.clone()
            },
        );
        k.pictured = Some(5);
        let now = 1_000_000;
        assert_eq!(reach_at(&k, "vps", now), Reach::Live);
        // vps's update: only vps's.
        k.updating.insert("vps".into());
        assert_eq!(reach_at(&k, "vps", now), Reach::Updating);
        assert_eq!(reach_at(&k, "", now), Reach::Live);
        // Its line down meanwhile: still updating, not down.
        k.machines.insert(
            "vps".into(),
            MachineNow {
                state: "unreachable".into(),
                why: Some("ssh: connection refused".into()),
                ..connected.clone()
            },
        );
        assert_eq!(reach_at(&k, "vps", now), Reach::Updating);
        // Done: read again from a new connection, so not live yet.
        k.updating.remove("vps");
        k.updated.insert("vps".into(), now);
        k.machines.insert(
            "vps".into(),
            MachineNow {
                since: None,
                helpers_at: None,
                ..connected.clone()
            },
        );
        assert_eq!(
            reach_at(&k, "vps", now + 1000),
            Reach::Updating,
            "not checking"
        );
        // Live again: live.
        k.machines.insert("vps".into(), connected.clone());
        assert_eq!(reach_at(&k, "vps", now + 2000), Reach::Live);
        // Never live again in time: as it is, said plainly.
        k.machines.insert(
            "vps".into(),
            MachineNow {
                error: Some("took longer than 20s on vps".into()),
                ..connected.clone()
            },
        );
        assert_eq!(reach_at(&k, "vps", now + 2000), Reach::Updating);
        assert!(matches!(
            reach_at(&k, "vps", now + UPDATED_SHOWN),
            Reach::Down { .. }
        ));
        // This computer's update: every machine with it, its picture gone
        // meanwhile (the event feed ended as its core restarted).
        k.pictured = None;
        k.updating.insert("".into());
        for m in ["", "vps", "devdesk"] {
            assert_eq!(reach_at(&k, m, now), Reach::Updating, "{m}");
        }
        assert_eq!(
            serde_json::to_value(Reach::Updating).unwrap(),
            json!({"now": "updating"})
        );
    }

    /// The rollout's journal marks, as the person's actions and the window
    /// read them: told it's updating (`Around::updating`), then done.
    #[test]
    fn the_rollout_says_where_it_updates_and_when_it_ended() {
        let known = own();
        {
            let mut k = lock(known);
            for m in ["", "vps", "devdesk"] {
                k.machines.insert(
                    m.into(),
                    MachineNow {
                        name: m.into(),
                        ..Default::default()
                    },
                );
            }
        }
        let _home = crate::hc::fake::Home::new();
        let path = crate::hc::sheepy_dir().unwrap().join("sessions.db");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let rollout = Rollout {
            known,
            record: Mutex::new(Record::open(&path, "test").unwrap()),
            action: None,
        };
        use crate::core_update::Around;
        use crate::core_update::Updating::{Begins, CalledOff, Ran};
        rollout.updating("vps", Begins);
        assert_eq!(reach(&lock(known), "vps"), Reach::Updating);
        assert_ne!(reach(&lock(known), "devdesk"), Reach::Updating);
        rollout.updating("vps", Ran);
        assert!(lock(known).updated.contains_key("vps"));
        // Called off: not shown as updated.
        rollout.updating("devdesk", Begins);
        rollout.updating("devdesk", CalledOff);
        assert!(!lock(known).updated.contains_key("devdesk"));
        assert_ne!(reach(&lock(known), "devdesk"), Reach::Updating);
        rollout.updating("", Begins);
        rollout.updating("", CalledOff);
        assert!(lock(known).updating.is_empty());
        assert!(!lock(known).updated.contains_key(""));
        rollout.updating("", Begins);
        for m in ["", "vps", "devdesk"] {
            assert_eq!(reach(&lock(known), m), Reach::Updating, "{m}");
        }
        rollout.updating("", Ran);
        let k = lock(known);
        assert!(k.updating.is_empty());
        for m in ["", "vps", "devdesk"] {
            assert!(k.updated.contains_key(m), "{m}");
            assert_eq!(reach(&k, m), Reach::Updating, "read again first: {m}");
        }
    }

    /// An update called off before it ran (a call of Sheepy's still under
    /// way there past the drain's limit, or an action begun) isn't shown
    /// as one: vps isn't "updating…" after, and its facts still count.
    #[tokio::test]
    async fn an_update_called_off_isnt_shown_as_one() {
        let known = own();
        let since = super::super::record::now_ms() - decide::SETTLE_MS - 1;
        {
            let mut k = lock(known);
            k.pictured = Some(since);
            for m in ["", "vps"] {
                k.machines.insert(
                    m.into(),
                    MachineNow {
                        name: m.into(),
                        state: "connected".into(),
                        since: Some(since),
                        helpers_at: Some(since),
                        ..Default::default()
                    },
                );
            }
        }
        let _home = crate::hc::fake::Home::new();
        let herdr = crate::hc::fake::Herdr::new(
            r#"case "$1" in
  --version) echo "hc 0.1.23" ;;
  machine) case "$2" in
    ls) echo '{"machines":[{"name":"vps","state":"connected","version":"0.1.21"}]}' ;;
    update) echo '{"machine":"vps","version":"hc 0.1.23"}' ;;
  esac ;;
esac"#,
        );
        let path = crate::hc::sheepy_dir().unwrap().join("sessions.db");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let rollout = Rollout {
            known,
            record: Mutex::new(Record::open(&path, "test").unwrap()),
            action: None,
        };
        // A call there that doesn't end before the drain's limit.
        let (long, _) = crate::hc::hold::gate().enter("vps").await;
        let mut queue = crate::core_update::Queue::default();
        let steps = crate::core_update::bring_up("0.1.23", &mut queue, &rollout).await;
        drop(long);
        assert_eq!(steps, []);
        assert!(
            !herdr
                .calls()
                .iter()
                .any(|c| c.first().is_some_and(|a| a == "machine")
                    && c.get(1).is_some_and(|a| a == "update"))
        );
        let k = lock(known);
        assert!(!k.updated.contains_key("vps"), "{:?}", k.updated);
        assert_ne!(reach(&k, "vps"), Reach::Updating);
        assert_eq!(k.machines["vps"].since, Some(since), "still settled");
    }

    /// The journal of a test's own, with the rollout's action in it, and a
    /// Sheepy that ran with this pid once, since gone.
    fn left_journal() -> (
        crate::hc::fake::Home,
        PathBuf,
        PathBuf,
        Record,
        i64,
        act::Owner,
    ) {
        let home = crate::hc::fake::Home::new();
        let dir = crate::hc::sheepy_dir().unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sessions.db");
        let mut record = Record::open(&path, "test").unwrap();
        let id = record
            .action_begin(
                None,
                "",
                act::CORE_UPDATE,
                &json!({"to": "0.1.23"}),
                By::Reconciler,
                super::super::record::now_ms(),
            )
            .unwrap()
            .unwrap();
        let gone = act::Owner {
            pid: std::process::id(),
            since: act::Owner::me().since - 1,
        };
        (home, dir, path, record, id, gone)
    }

    fn step_of(r: &Record, id: i64) -> Option<String> {
        r.actions()
            .unwrap()
            .into_iter()
            .find(|a| a.id == id)
            .and_then(|a| a.step)
    }

    /// A Sheepy that stopped mid-update leaves its journal step. The next
    /// one: when that update never began, clears it and goes on; when it
    /// was being begun (its process not known), starts none of its own
    /// until its limit has passed, then clears it. Neither holds the
    /// person's actions: their Sheepy is gone.
    #[tokio::test]
    async fn an_update_a_sheepy_left_is_waited_out_then_cleared() {
        use crate::core_update::{Child, updating_step_of, with_child};
        let (_home, dir, path, mut record, id, gone) = left_journal();
        let now = super::super::record::now_ms();
        let known = own();
        let mut updates = Updates::new(true, false, path.clone(), "test".into());
        // Never begun: cleared at once, and this Sheepy's own goes.
        record
            .action_step(id, &updating_step_of(gone, "", now))
            .unwrap();
        updates.step(&dir, &mut record, known, &mut |_| {}).await;
        assert_eq!(step_of(&record, id).as_deref(), Some(""));
        assert!(updates.running.is_some());
        if let Some(t) = updates.running.take() {
            let _ = t.await;
        }
        // Being begun: waited for.
        let starting = with_child(&updating_step_of(gone, "", now), &Child::Starting).unwrap();
        let (_, dir, path, mut record, id, gone) = left_journal();
        record.action_step(id, &starting).unwrap();
        assert_eq!(
            crate::person::updating(&record, "vps", now),
            None,
            "held by a gone Sheepy's step"
        );
        let mut updates = Updates::new(true, false, path.clone(), "test".into());
        updates.step(&dir, &mut record, known, &mut |_| {}).await;
        assert!(updates.running.is_none(), "an update started meanwhile");
        assert_eq!(step_of(&record, id), Some(starting), "its step waits");
        // Past its limit: cleared, and this Sheepy's own goes.
        let long_ago = now - crate::core_update::update_limit("").as_millis() as i64 - 1;
        let old = with_child(&updating_step_of(gone, "", long_ago), &Child::Starting).unwrap();
        record.action_step(id, &old).unwrap();
        updates.step(&dir, &mut record, known, &mut |_| {}).await;
        assert_eq!(step_of(&record, id).as_deref(), Some(""));
        assert!(updates.running.is_some());
        if let Some(t) = updates.running.take() {
            let _ = t.await;
        }
    }

    /// The update a Sheepy that stopped left running (herdr-core's own
    /// process outlives it): the next Sheepy, as it starts, holds its own
    /// calls there while that process runs, exactly as if it ran it (the
    /// gate closed, "updating…", the person's actions held by its own
    /// step), and lets them go once it has ended; then the rest of the
    /// rollout goes on at the next look.
    #[tokio::test]
    async fn the_next_sheepy_holds_its_calls_while_a_stopped_ones_update_runs() {
        use crate::core_update::{Child, Process, Seen, updating_step_of, with_child};
        let (_home, dir, path, mut record, id, gone) = left_journal();
        let herdr = crate::hc::fake::Herdr::new(
            r#"case "$1" in
  --version) echo "hc 0.1.23" ;;
  machine) echo '{"machines":[]}' ;;
  *) echo '{}' ;;
esac"#,
        );
        // The update's process: one of this computer's, until it's ended.
        let mut update = crate::hc::fake::command("/bin/sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let pid = update.id();
        let Seen::Runs(start) = crate::core_update::process::seen(pid).await else {
            panic!("its start")
        };
        let now = super::super::record::now_ms();
        let left = with_child(
            &updating_step_of(gone, "", now),
            &Child::Runs(Process { pid, start }),
        )
        .unwrap();
        record.action_step(id, &left).unwrap();
        let known = own();
        let mut updates = Updates::new(true, true, path.clone(), "test".into());
        // As the reconciler starts, before anything else (`watch`).
        assert!(updates.left(&mut record, known).await);
        let gate = crate::hc::hold::gate();
        assert!(gate.holds("") && gate.holds("vps"), "held as if it ran it");
        assert_eq!(reach(&lock(known), "vps"), Reach::Updating);
        let mine = step_of(&record, id).unwrap();
        assert!(
            mine.contains(&format!(" {pid}@")),
            "its own step, with the process: {mine}"
        );
        assert_eq!(
            crate::person::updating(&record, "vps", now),
            Some(String::new())
        );
        // A send meanwhile waits; another look at the journal starts
        // nothing else.
        let send = tokio::spawn(async { crate::hc::run(&["send", "t1", "hi"]).await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        updates.step(&dir, &mut record, known, &mut |_| {}).await;
        assert!(!send.is_finished(), "sent while the update ran");
        assert!(herdr.calls().iter().all(|c| c[0] != "send"));
        // The update ends: the send goes, at once.
        let ended = std::time::Instant::now();
        update.kill().unwrap();
        update.wait().unwrap();
        assert!(send.await.unwrap().unwrap().ok());
        assert!(
            ended.elapsed() < Duration::from_secs(5),
            "{:?}",
            ended.elapsed()
        );
        while !updates.running.as_ref().unwrap().is_finished() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        updates.step(&dir, &mut record, known, &mut |_| {}).await;
        assert!(!gate.holds(""));
        assert_eq!(step_of(&record, id), None, "done: {:?}", record.actions());
        assert!(lock(known).updated.contains_key(""), "read again first");
        assert!(
            tokio::time::Instant::now() >= updates.next,
            "the rest at the next look"
        );
    }

    /// It fails open: an update whose process is gone, whose pid another
    /// process has now, or that can't be told, holds nothing; nor one past
    /// its limit, nor a step that can't be read. Their step is cleared.
    #[tokio::test]
    async fn a_stopped_sheepys_update_that_doesnt_run_holds_nothing() {
        use crate::core_update::{Child, Process, Seen, updating_step_of, with_child};
        let me = std::process::id();
        let Seen::Runs(my_start) = crate::core_update::process::seen(me).await else {
            panic!("this process")
        };
        let mut ended = crate::hc::fake::command("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let ended_pid = ended.id();
        ended.wait().unwrap();
        let now = super::super::record::now_ms();
        let long_ago = now - crate::core_update::update_limit("").as_millis() as i64 - 1;
        for (why, child, at) in [
            (
                "its process gone",
                Process {
                    pid: ended_pid,
                    start: my_start.clone(),
                },
                now,
            ),
            (
                "its pid another's",
                Process {
                    pid: me,
                    start: "another".into(),
                },
                now,
            ),
            (
                "past its limit",
                Process {
                    pid: me,
                    start: my_start.clone(),
                },
                long_ago,
            ),
        ] {
            let (_home, dir, path, mut record, id, gone) = left_journal();
            let left = with_child(&updating_step_of(gone, "", at), &Child::Runs(child)).unwrap();
            record.action_step(id, &left).unwrap();
            let mut updates = Updates::new(true, true, path.clone(), "test".into());
            assert!(!updates.left(&mut record, own()).await, "{why}");
            assert!(!crate::hc::hold::gate().holds(""), "{why}");
            assert_eq!(step_of(&record, id).as_deref(), Some(""), "{why}");
            let _ = dir;
        }
        // A step that can't be read: nothing waits for it, nothing holds.
        let (_home, _dir, path, mut record, id, _) = left_journal();
        record.action_step(id, "updating soon 1:2 3@4 vps").unwrap();
        let mut updates = Updates::new(true, true, path.clone(), "test".into());
        assert!(!updates.left(&mut record, own()).await);
        assert!(!crate::hc::hold::gate().holds("vps"));
    }

    /// Which terminal a person's write means: the one at its address in
    /// the picture, by its start.
    #[test]
    fn the_terminal_a_write_means_is_the_one_pictured_there() {
        let known = own();
        lock(known).picture.apply(&json!({"seq": 1, "terminals": [
            {"address": "vps/t1", "state": "live", "created_ms": 100},
            {"address": "t2", "state": "live"},
        ]}));
        assert_eq!(started_in(known, "vps/t1"), Some(100));
        assert_eq!(started_in(known, "t2"), None, "its start unsaid");
        assert_eq!(started_in(known, "vps/t9"), None, "not pictured");
    }

    /// A release brings herdr-core up to date watching only (decision 28);
    /// a test only when it runs a real one that asked.
    #[test]
    fn the_loops_roll_herdr_core_out_wherever_they_run() {
        assert!(rolls_out(false, None));
        assert!(rolls_out(false, Some("0")));
        assert!(!rolls_out(true, None));
        assert!(!rolls_out(true, Some("yes")));
        assert!(rolls_out(true, Some("1")));
    }

    /// Live only once herdr-core's picture has come and the machine's
    /// helpers were read in its current connection; checking while that's
    /// still to come (or herdr-core is dialing it); else why not.
    #[test]
    fn a_machine_is_live_checking_or_down_with_why() {
        let mut k = Known::default();
        assert_eq!(reach(&k, "vps"), Reach::Checking, "not listed yet");
        let connected = MachineNow {
            name: "vps".into(),
            state: "connected".into(),
            since: Some(10),
            helpers_at: Some(20),
            ..Default::default()
        };
        k.machines.insert("vps".into(), connected.clone());
        assert_eq!(reach(&k, "vps"), Reach::Checking, "no picture yet");
        k.pictured = Some(5);
        assert_eq!(reach(&k, "vps"), Reach::Live);
        let set = |k: &mut Known, m: MachineNow| {
            k.machines.insert("vps".into(), m);
        };
        set(
            &mut k,
            MachineNow {
                helpers_at: Some(9),
                ..connected.clone()
            },
        );
        assert_eq!(
            reach(&k, "vps"),
            Reach::Checking,
            "its helpers were read in an earlier connection"
        );
        set(
            &mut k,
            MachineNow {
                state: "connecting".into(),
                since: None,
                ..connected.clone()
            },
        );
        assert_eq!(
            reach(&k, "vps"),
            Reach::Checking,
            "herdr-core is dialing it"
        );
        let listed = json!({"machines": [
            {"name": "vps", "state": "unreachable", "why": "ssh: connection refused"},
            {"name": "devdesk", "state": "needs_login"}]});
        k.machines = machines_now(&k.machines, &listed, Ok(()), 30);
        assert_eq!(
            [reach(&k, "vps"), reach(&k, "devdesk"), reach(&k, "")],
            [
                Reach::Down {
                    why: "ssh: connection refused".into(),
                    retry_at: None
                },
                Reach::Down {
                    why: "needs_login".into(),
                    retry_at: None
                },
                Reach::Checking,
            ]
        );
        set(
            &mut k,
            MachineNow {
                error: Some("took longer than 20s on vps".into()),
                retry_at: Some(35),
                ..connected
            },
        );
        let down = Reach::Down {
            why: "took longer than 20s on vps".into(),
            retry_at: Some(35),
        };
        assert_eq!(reach(&k, "vps"), down, "its last look failed");
        let still = json!({"machines": [{"name": "vps", "state": "connected"}]});
        k.machines = machines_now(&k.machines, &still, Ok(()), 40);
        assert_eq!(
            reach(&k, "vps"),
            down,
            "until a look works, in this connection"
        );
        let dropped = json!({"machines": [{"name": "vps", "state": "connecting"}]});
        k.machines = machines_now(&k.machines, &dropped, Ok(()), 50);
        k.machines = machines_now(&k.machines, &still, Ok(()), 60);
        assert_eq!(reach(&k, "vps"), Reach::Checking, "a new connection");
    }

    /// One machine stalls (herdr-core takes 5 s to say its command ran out
    /// of time): this computer and vps are live meanwhile, with their
    /// helpers' states; then devdesk's sessions carry its error, and
    /// theirs stay live.
    #[tokio::test]
    async fn a_stalled_machine_holds_up_no_other_and_its_error_is_on_its_sessions() {
        use crate::hc::fake::answer::Exec;
        use crate::hc::fake::{self, Herdr};
        let _home = fake::Home::new();
        let vps = Exec::exited(
            0,
            "bbbb2222\t{\"agent\": \"claude\", \"state\": \"idle\", \"pid\": 42, \"version\": 8}\n",
            "",
        );
        let _herdr = Herdr::new(&format!(
            r#"case "$1" in
  machine) printf '%s\n' '{{"machines":[{{"name":"vps","state":"connected"}},{{"name":"devdesk","state":"connected"}}]}}' ;;
  exec) case "$4" in
    vps) {} ;;
    devdesk) sleep 5; {} ;;
  esac ;;
esac"#,
            vps.answer().script(),
            Exec::timed_out(20_000).answer().script()
        ));
        let known = own();
        let terminal = |address: &str, key: &str| {
            let mut t = chat(address, Some(&format!("c-{key}")), None);
            t["labels"][crate::agentd::KEY_LABEL] = json!(key);
            t
        };
        seen_in(
            known,
            &json!({"seq": 1, "terminals": [
                terminal("t1", "aaaa1111"),
                terminal("vps/t1", "bbbb2222"),
                terminal("devdesk/t1", "cccc3333"),
            ]}),
        );
        let dir = crate::hc::sheepy_dir().unwrap();
        let started = std::time::Instant::now();
        let watching = tokio::spawn(watch(dir, "test".into(), |_| {}, known));
        let reaches = || {
            let k = lock(known);
            ["", "vps", "devdesk"].map(|m| reach(&k, m))
        };
        loop {
            let [here, vps, devdesk] = reaches();
            if here == Reach::Live && vps == Reach::Live {
                assert_eq!(devdesk, Reach::Checking, "devdesk's look still runs");
                break;
            }
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "live before devdesk's look ends: {:?}",
                reaches()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        while !matches!(reaches()[2], Reach::Down { .. }) {
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "{:?}",
                reaches()
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let shown = shown(&lock(known), &[], &[]);
        let on = |m: &str| -> Vec<(Option<String>, Reach)> {
            shown
                .iter()
                .filter(|s| s.session.machine == m)
                .map(|s| (s.session.helper_state.clone(), s.reach.clone()))
                .collect()
        };
        assert_eq!(on(""), [(None, Reach::Live)]);
        assert_eq!(on("vps"), [(Some("idle".into()), Reach::Live)]);
        let devdesk = on("devdesk");
        assert!(
            matches!(&devdesk[..], [(None, Reach::Down { why, retry_at: Some(_) })]
                if why == "took longer than 20s on devdesk"),
            "{devdesk:?}"
        );
        watching.abort();
    }

    /// herdr-core running all it runs there at once is soon again, and
    /// says nothing on its sessions; a failure is told, and tried again
    /// after 5 s, then 15 s.
    #[test]
    fn a_busy_machine_is_looked_at_again_soon_and_a_failure_later() {
        let mut m = MachineNow::default();
        let mut failures = 0;
        let busy = "16 execs are running already on devdesk".to_string();
        let wait = looked_and_failed(Some(&mut m), &mut failures, busy, 1_000);
        assert_eq!((wait, failures, &m.error), (BUSY_AGAIN, 0, &None));
        let down = || "cannot reach devdesk: timed out".to_string();
        let wait = looked_and_failed(Some(&mut m), &mut failures, down(), 1_000);
        assert_eq!(
            (wait, failures, m.error.as_deref(), m.retry_at),
            (
                Duration::from_secs(5),
                1,
                Some(down().as_str()),
                Some(6_000)
            )
        );
        let wait = looked_and_failed(Some(&mut m), &mut failures, down(), 7_000);
        assert_eq!((wait, m.retry_at), (Duration::from_secs(15), Some(22_000)));
    }

    /// A machine whose command never ends: an error once its wait is up,
    /// not a loop that waits for good.
    #[tokio::test]
    async fn a_machine_that_never_answers_is_an_error_once_its_wait_is_up() {
        use crate::hc::fake::{self, Herdr};
        let _home = fake::Home::new();
        let _herdr = Herdr::new("sleep 30");
        let _impatient = fake::impatient();
        let started = std::time::Instant::now();
        assert_eq!(
            read_helpers("devdesk", Duration::from_secs(1)).await,
            Err("devdesk didn't answer within 1 s".to_string())
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
