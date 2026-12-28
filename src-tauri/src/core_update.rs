//! Keeps herdr-core at least at the release this Sheepy was checked with
//! (`herdr-core.json`, kept by hand: that release and the protocol
//! generation Sheepy speaks; scripts/real-update.sh updates to it): on
//! this computer first, with herdr-core's own `update --version`, then on
//! each machine it reaches that's older, with `machine update` (which
//! copies this computer's herdr-core there over its ssh line). Both keep
//! the terminals, and the agents in them, running; the event feed starts
//! again by itself (`watch_terminals`).
//!
//! It never passes `--force`, so herdr-core refuses a release of another
//! protocol generation (decision 25), and never goes back to an older
//! release.
//!
//! One at a time, this computer first (decision 14): never while an action
//! runs there, and only once Sheepy's picture of it has settled. After
//! each, every terminal that was live before is looked up by its identity
//! (address and start): one gone, or ended by the restart, stops the
//! rollout until Sheepy starts again, and the window is told which.
//!
//! Nobody using Sheepy notices it (decision 28): before each place is
//! updated, its gate closes (hc/hold.rs): calls under way there finish
//! first (`drain_limit`), new ones wait until its herdr-core answers
//! again (`back_up`), then go.
//!
//! The session reconciler's loops run it, acting or only watching, as a
//! release runs them (sessions/watch.rs `rolls_out`), under the lock only
//! one Sheepy per Mac holds: while a machine is updated, and while it
//! settles after, nothing is decided about its sessions
//! (`Around::updating`), and the window's decider holds off too
//! (`Reach::Updating`).

use crate::hc;
use crate::sessions::act::Owner;
pub use process::{Process, Seen, still_runs};

pub(crate) mod process;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

/// The herdr-core release this build of Sheepy was checked with.
const PINNED: &str = include_str!("../herdr-core.json");

/// How often it looks again while a machine is still to be brought up to
/// date (out of reach, or waiting to be tried again): it's updated within
/// minutes of coming back.
pub const LOOK_AGAIN: Duration = Duration::from_secs(120);

/// How long an update here may take: herdr-core downloads the release,
/// swaps it in and restarts.
const UPDATE_LIMIT: Duration = Duration::from_secs(600);

/// How long a machine's update may take before it's given up on (its line
/// stalled, say): its own, so one that hangs holds up no other. herdr-core
/// swaps the new release in whole or not at all, so one stopped part way
/// still runs its old release, and is tried again later.
fn machine_limit() -> Duration {
    limit(Duration::from_secs(2), Duration::from_secs(300))
}

/// How long the machines may take to come back after this computer's
/// herdr-core restarted (they're "connecting" meanwhile). One that isn't back by then is in the queue (`Queue`).
fn reconnect_limit() -> Duration {
    limit(Duration::from_secs(30), Duration::from_secs(90))
}

/// How long a machine may take to settle in Sheepy's picture before its
/// update (just reconnected after this computer's), and how long its
/// terminals may take to answer after it: past it, it waits for the next
/// look, or the rollout stops (its terminals can't be checked).
fn settle_limit() -> Duration {
    limit(Duration::from_secs(3), Duration::from_secs(120))
}
fn look_every() -> Duration {
    limit(Duration::from_millis(100), Duration::from_secs(2))
}

/// How long the rollout waits for Sheepy's calls under way where it's
/// about to update to end (`hold::Gate::close`): past it, the update waits
/// for the next look. A call's own limit is at most a minute.
fn drain_limit() -> Duration {
    limit(Duration::from_secs(2), Duration::from_secs(90))
}

/// How long herdr-core may take to say its release (`version_here`): it
/// asks no machine for it.
const VERSION_LIMIT: Duration = Duration::from_secs(20);

/// How long herdr-core may take to list the machines (`machine ls`): its
/// own list, as its lines have them.
const LIST_LIMIT: Duration = Duration::from_secs(30);

/// The longest an update of `machine` (`""`: this computer, and every
/// machine with it) holds Sheepy's calls and the person's actions there,
/// from when it closes the gate (decision 28): the sum of its steps' own
/// limits, each of which ends it. Waiting for the calls under way
/// (`drain_limit`), then here herdr-core's update (`UPDATE_LIMIT`), its
/// release looked at after (`VERSION_LIMIT`) and the machines' lines back
/// (`reconnect_limit`, the last look begun within it: `LIST_LIMIT`); on a
/// machine its update (`machine_limit`) and its line back (the same). Held
/// for as long as the update runs, never less: a call let go part way
/// would meet the restart. Past it, an update that ran away holds nothing.
pub fn update_limit(machine: &str) -> Duration {
    let update = match machine {
        "" => UPDATE_LIMIT + VERSION_LIMIT,
        _ => machine_limit(),
    };
    drain_limit() + update + reconnect_limit() + LIST_LIMIT
}

/// How often it looks, after an update, whether herdr-core answers there
/// again (`back_up`) and the machines' lines are back (`older_machines`):
/// Sheepy's held calls go once they are.
fn back_every() -> Duration {
    limit(Duration::from_millis(50), Duration::from_millis(200))
}

/// A limit: `short` in the unit tests, whose herdr-core is a stand-in that
/// answers at once; else `real`, also in the tests that run a real
/// herdr-core (`SHEEPY_REAL_HC` set: scripts/real-update.sh), where a
/// machine's update downloads, swaps and restarts for real.
pub(crate) fn limit(short: Duration, real: Duration) -> Duration {
    chosen(
        cfg!(test),
        std::env::var_os("SHEEPY_REAL_HC").is_some(),
        short,
        real,
    )
}

/// `limit`'s choice: `short` only in a unit test (`test`) with no real
/// herdr-core (`real_core`).
fn chosen(test: bool, real_core: bool, short: Duration, real: Duration) -> Duration {
    if test && !real_core { short } else { real }
}

/// How a terminal ends when an update lost it, not when its program ended
/// (herdr-core's terminals.rs, `reason`): its holder died, or nothing ran
/// it after a restart or a stop.
const LOST_REASONS: [&str; 4] = [
    "holder_lost",
    "stopped_by_restart",
    "server_stop",
    "host_shutdown",
];

/// A terminal as an update's before and after are compared (decision
/// 14): the same terminal is the same address and start.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Identity {
    pub address: String,
    pub created_ms: u64,
}

/// Where an update is, as the rollout tells the rest of Sheepy
/// (`Around::updating`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Updating {
    /// About to run: nothing is decided there from now.
    Begins,
    /// It ran, done or not (herdr-core may have restarted all the same):
    /// what's there counts again once it has settled anew.
    Ran,
    /// Called off before it ran (an action began there, or a call under
    /// way didn't end in time): nothing changed there.
    CalledOff,
}

/// What the rollout needs of the rest of Sheepy: the reconciler's
/// (watch.rs), or a test's.
pub trait Around: Sync {
    /// Whether an action runs on `machine` now (None: on any machine).
    fn acting(&self, machine: Option<&str>) -> bool;
    /// The terminals live on `machine` (`""`: this computer) as Sheepy's
    /// picture has them, once it has settled there: None until then.
    fn live(&self, machine: &str) -> Option<Vec<Identity>>;
    /// Where `machine`'s update is (`Updating`): nothing is decided there
    /// while it's about to run or runs, and it settles again after one
    /// that ran. `""` is this computer, and every machine with it (their
    /// lines run through it).
    fn updating(&self, machine: &str, now: Updating);
    /// `machine`'s update's own process is `child` now (its journal step
    /// says so: a Sheepy that finds it after this one stopped holds its
    /// calls while it runs).
    fn process(&self, _machine: &str, _child: &Child) {}
    /// The terminals live on `machine` before its update (`before`), for a
    /// Sheepy that finds it after this one stopped to compare after it.
    fn before(&self, _machine: &str, _before: &[Identity]) {}
}

/// How long a machine whose update failed waits before it's tried again:
/// 2, 5, 15 and 30 minutes, then every hour.
fn backoff(failures: u32) -> Duration {
    let minutes = match failures {
        0 | 1 => 2,
        2 => 5,
        3 => 15,
        4 => 30,
        _ => 60,
    };
    Duration::from_secs(minutes * 60)
}

/// The machines still to bring up to date: their failures, when each may
/// be tried again, and the error the window was last told of. One out of
/// reach waits in it too, and is tried as soon as it's back.
#[derive(Debug, Default)]
pub struct Queue {
    retry: std::collections::HashMap<String, Retry>,
    waiting: std::collections::BTreeSet<String>,
    /// This computer is still to be updated: an action ran, or it hadn't
    /// settled.
    here: bool,
    /// An update lost terminals, or they couldn't be checked after it: no
    /// other is tried until Sheepy starts again (decision 14).
    halted: bool,
}

#[derive(Debug)]
struct Retry {
    failures: u32,
    at: Instant,
    told: Option<String>,
}

impl Queue {
    /// Whether this computer or a machine is still to be brought up to
    /// date (never once the rollout stopped).
    pub fn pending(&self) -> bool {
        !self.halted && (self.here || !self.waiting.is_empty())
    }

    /// Where it's still to be brought up to date: this computer, then the
    /// machines.
    pub fn waiting(&self) -> Vec<String> {
        let here = self.here.then(|| "this computer".to_string());
        here.into_iter()
            .chain(self.waiting.iter().cloned())
            .collect()
    }

    /// Whether the rollout stopped on a loss: nothing more is updated.
    /// Stops the rollout, as a loss does, until Sheepy starts again.
    pub fn halt(&mut self) {
        self.halted = true;
    }

    pub fn halted(&self) -> bool {
        self.halted
    }

    /// Whether `machine` may be tried now.
    fn due(&self, machine: &str, now: Instant) -> bool {
        self.retry.get(machine).is_none_or(|r| now >= r.at)
    }

    /// The steps the window is to hear of: every update, and a failure the
    /// first time or when its error changed (not again at each try).
    pub fn untold(&mut self, steps: &[Step]) -> Vec<Step> {
        steps
            .iter()
            .filter(|s| match (&s.on, &s.error) {
                (Some(m), Some(e)) => match self.retry.get_mut(m) {
                    Some(r) if r.told.as_ref() == Some(e) => false,
                    Some(r) => {
                        r.told = Some(e.clone());
                        true
                    }
                    None => true,
                },
                _ => true,
            })
            .cloned()
            .collect()
    }
}

use tokio::time::Instant;

/// The herdr-core release this Sheepy wants at least (`0.1.23`).
pub fn wanted() -> String {
    serde_json::from_str::<Value>(PINNED)
        .ok()
        .and_then(|v| v["version"].as_str().map(str::to_string))
        .unwrap_or_default()
}

/// A version's three numbers: `hc 0.1.21`, `0.1.21` or `0.1.21-rc.1`.
fn numbers(v: &str) -> Option<[u64; 3]> {
    let v = v.trim();
    let v = v.strip_prefix("hc ").unwrap_or(v);
    let mut parts = v.split(['.', '-']).map(|p| p.parse::<u64>().ok());
    Some([parts.next()??, parts.next()??, parts.next()??])
}

/// Whether `a` is an older release than `b`. Either unreadable: not older,
/// so nothing is updated on a guess.
pub fn older(a: &str, b: &str) -> bool {
    matches!((numbers(a), numbers(b)), (Some(a), Some(b)) if a < b)
}

/// The version alone: `hc 0.1.21` is `0.1.21`.
fn plain(v: &str) -> String {
    let v = v.trim();
    v.strip_prefix("hc ").unwrap_or(v).to_string()
}

/// How the rollout's action notes, in its journal step, that it updates
/// `machine` (`""`: this computer, and every machine with it) from `now`:
/// until when (its own limit, `update_limit`), which Sheepy updates, and
/// its update's own process (`Child`), not begun yet.
pub fn updating_step(machine: &str, now: i64) -> String {
    updating_step_of(Owner::me(), machine, now)
}

/// `updating_step`, as Sheepy `owner` notes it.
pub fn updating_step_of(owner: Owner, machine: &str, now: i64) -> String {
    let until = now + update_limit(machine).as_millis() as i64;
    note(until, Some(owner), &Child::NotYet, machine)
}

/// herdr-core's own process for an update (`update`, `machine update`), as
/// its journal step notes it: it outlives a Sheepy that stopped, and a
/// later Sheepy holds its calls while it runs (`wait_out`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Child {
    /// Not begun: nothing of the update runs yet.
    NotYet,
    /// Being begun: it may run, though which process isn't known yet.
    Starting,
    /// It runs as this process.
    Runs(Process),
}

impl Child {
    fn word(&self) -> String {
        match self {
            Child::NotYet => "-".into(),
            Child::Starting => "?".into(),
            Child::Runs(p) => format!("{}@{}", p.pid, p.start),
        }
    }

    fn of(word: &str) -> Option<Child> {
        match word {
            "-" => Some(Child::NotYet),
            "?" => Some(Child::Starting),
            _ => {
                let (pid, start) = word.split_once('@')?;
                (!start.is_empty() && !start.contains(' ')).then_some(())?;
                Some(Child::Runs(Process {
                    pid: pid.parse().ok()?,
                    start: start.to_string(),
                }))
            }
        }
    }
}

fn note(until: i64, owner: Option<Owner>, child: &Child, machine: &str) -> String {
    let owner = owner.map_or("-".to_string(), |o| format!("{}:{}", o.pid, o.since));
    format!("updating {until} {owner} {} {machine}", child.word())
}

/// `step` with its update's process now `child`: None if it's no update's
/// step.
pub fn with_child(step: &str, child: &Child) -> Option<String> {
    let m = mark(step)?;
    Some(note(m.until, m.owner, child, &m.on))
}

/// An update as its journal step notes it (`updating_step`).
#[derive(Debug, PartialEq)]
struct Mark {
    until: i64,
    /// None: unsaid.
    owner: Option<Owner>,
    child: Child,
    on: String,
}

/// The update `step` notes: None if it's none, or unreadable (it then
/// holds nothing, and nothing waits for it).
fn mark(step: &str) -> Option<Mark> {
    let rest = step.strip_prefix("updating ")?;
    let mut words = rest.splitn(4, ' ');
    let until = words.next()?.parse().ok()?;
    let owner = match words.next()? {
        "-" => None,
        o => {
            let (pid, since) = o.split_once(':')?;
            Some(Owner {
                pid: pid.parse().ok()?,
                since: since.parse().ok()?,
            })
        }
    };
    let child = Child::of(words.next()?)?;
    let on = words.next()?.to_string();
    Some(Mark {
        until,
        owner,
        child,
        on,
    })
}

/// Whether Sheepy `owner` runs: this one, or another process (a pid used
/// again by a later process is this one's only if it began then).
fn runs(owner: Option<Owner>) -> bool {
    let me = Owner::me();
    owner.is_some_and(|o| o == me || (o.pid != me.pid && crate::sessions::act::alive(o.pid)))
}

/// The machine an update runs on now (`""`: this computer) that holds an
/// action on `machine`, as the journal's `actions` say (`updating_step`):
/// by a Sheepy that runs, within its limit. One a Sheepy left when it
/// stopped holds nothing itself: the Sheepy that finds it holds its own
/// calls while its update's process runs (`wait_out`), and its own step
/// says so.
pub fn updating_now(
    actions: &[crate::sessions::record::Action],
    machine: &str,
    now: i64,
) -> Option<String> {
    actions.iter().find_map(|a| {
        if a.kind != crate::sessions::act::CORE_UPDATE {
            return None;
        }
        let m = mark(a.step.as_deref()?)?;
        let holds = now < m.until && runs(m.owner) && (m.on.is_empty() || m.on == machine);
        holds.then_some(m.on)
    })
}

/// The terminals an update's action notes as live before it on `machine`
/// (its `detail`, `Around::before`).
pub fn noted_before(detail: &Value, machine: &str) -> Option<Vec<Identity>> {
    let b = &detail["before"];
    if b["machine"] != machine {
        return None;
    }
    b["terminals"]
        .as_array()?
        .iter()
        .map(|t| {
            Some(Identity {
                address: t["address"].as_str()?.to_string(),
                created_ms: t["created_ms"].as_u64()?,
            })
        })
        .collect()
}

/// `detail` with `before` noted as the terminals live on `machine`.
pub fn with_before(detail: &Value, machine: &str, before: &[Identity]) -> Value {
    let mut d = match detail {
        Value::Object(_) => detail.clone(),
        _ => serde_json::json!({}),
    };
    let terminals: Vec<Value> = before
        .iter()
        .map(|t| serde_json::json!({"address": t.address, "created_ms": t.created_ms}))
        .collect();
    d["before"] = serde_json::json!({"machine": machine, "terminals": terminals});
    d
}

/// What a rollout about to start does with its action's journal `step`.
#[derive(Debug, PartialEq, Eq)]
pub enum Left {
    /// Nothing noted (or nothing readable): it starts.
    Nothing,
    /// Another Sheepy's update, within its limit: none starts until it's
    /// past. That Sheepy runs, or its update may have begun though which
    /// process runs it isn't known.
    Waits,
    /// An update a Sheepy that stopped began, within its limit, run by
    /// herdr-core's process `Orphan::process`: this Sheepy holds its calls
    /// there while that runs (`wait_out`).
    Orphan(Orphan),
    /// Left past its limit, by this Sheepy's own rollout that ended, or
    /// by one that stopped before its update began: it's cleared, then it
    /// starts.
    Clear,
}

/// An update left running by a Sheepy that stopped: where, its process,
/// and its limit (`until`, as the journal's time).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Orphan {
    pub on: String,
    pub process: Process,
    pub until: i64,
    /// The terminals live there before it, as the stopped Sheepy noted
    /// them (`Around::before`), if it did.
    pub before: Option<Vec<Identity>>,
}

/// `Left` for `step` at `now`, for a rollout of this Sheepy's that isn't
/// running.
pub fn left_update(step: Option<&str>, now: i64) -> Left {
    let Some(m) = step.and_then(mark) else {
        return Left::Nothing;
    };
    if now >= m.until || m.owner == Some(Owner::me()) {
        return Left::Clear;
    }
    if runs(m.owner) {
        return Left::Waits;
    }
    match m.child {
        Child::NotYet => Left::Clear,
        Child::Starting => Left::Waits,
        Child::Runs(process) => Left::Orphan(Orphan {
            on: m.on,
            process,
            until: m.until,
            before: None,
        }),
    }
}

/// One update done or tried: where (None: this computer), from which
/// release, to which, or why it couldn't; and the terminals it lost, by
/// address (it stopped the rollout).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct Step {
    pub on: Option<String>,
    pub from: String,
    pub to: Option<String>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lost: Vec<String>,
    /// Its terminals couldn't be checked after it (its error says why).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unchecked: bool,
}

impl Step {
    /// It stopped the rollout: it lost terminals, or they couldn't be
    /// checked after it, whatever the update itself said.
    pub fn stops(&self) -> bool {
        !self.lost.is_empty() || self.unchecked
    }
}

/// herdr-core's error in plain words: its JSON error, else the last line
/// it printed, else its exit code.
fn said(out: &hc::Out) -> String {
    if let Some(e) = hc::CoreError::parse(&out.stderr).or_else(|| hc::CoreError::parse(&out.stdout))
    {
        return e.words();
    }
    out.stderr
        .trim()
        .lines()
        .last()
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("herdr-core exited with {}", out.code))
}

/// herdr-core with `args`, ended after `limit`: at once, held by nothing
/// (the rollout's own calls are what the others wait for).
async fn run_for(args: &[&str], limit: Duration) -> Result<hc::Out, String> {
    tokio::time::timeout(limit, hc::run_unheld(args))
        .await
        .map_err(|_| {
            format!(
                "herdr-core took longer than {} minutes",
                limit.as_secs() / 60
            )
        })?
}

/// `run_for` for an update's own process (`update`, `machine update` on
/// `machine`), noted in its journal step as it begins (`Around::process`):
/// a Sheepy that stops while it runs leaves it running, and the next one
/// holds its calls until it ends (`wait_out`). What it prints goes to a
/// file, not a pipe: with no Sheepy left to read a pipe, its next write
/// would end it part way.
async fn run_noted(
    args: &[&str],
    limit: Duration,
    around: &dyn Around,
    machine: &str,
) -> Result<hc::Out, String> {
    let look = |pid: u32| -> std::pin::Pin<Box<dyn std::future::Future<Output = Seen> + Send>> {
        Box::pin(process::seen(pid))
    };
    run_noted_by(args, limit, around, machine, &look).await
}

/// `run_noted`, its process's start looked up by `look`.
async fn run_noted_by(
    args: &[&str],
    limit: Duration,
    around: &dyn Around,
    machine: &str,
    look: Look<'_>,
) -> Result<hc::Out, String> {
    around.process(machine, &Child::Starting);
    let run = async {
        let dir =
            hc::PrivateDir::new("update").map_err(|e| format!("can't run herdr-core: {e}"))?;
        let file = |name: &str| std::fs::File::create(dir.join(name));
        let (out, err) = (file("out"), file("err"));
        let (out, err) = (
            out.map_err(|e| e.to_string())?,
            err.map_err(|e| e.to_string())?,
        );
        let mut child = hc::core_command()
            .args(hc::all_in_dir(args).iter().map(|a| a.as_ref()))
            .stdin(std::process::Stdio::null())
            .stdout(out)
            .stderr(err)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("can't run herdr-core: {e}"))?;
        // Noted as it runs, its start looked up meanwhile: the look (a
        // `ps` on macOS, slow on a loaded computer) never makes the update
        // take longer; one that ended first needn't be noted.
        let pid = child.id();
        let noting = async {
            if let Some(pid) = pid
                && let Seen::Runs(start) = look(pid).await
            {
                around.process(machine, &Child::Runs(Process { pid, start }));
            }
        };
        let wait = child.wait();
        tokio::pin!(wait, noting);
        let status = tokio::select! {
            status = &mut wait => status,
            () = &mut noting => wait.await,
        }
        .map_err(|e| e.to_string())?;
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap_or_default();
        Ok(hc::Out {
            code: status.code().unwrap_or(-1),
            stdout: read("out"),
            stderr: read("err"),
        })
    };
    tokio::time::timeout(limit, run).await.map_err(|_| {
        format!(
            "herdr-core took longer than {} minutes",
            limit.as_secs() / 60
        )
    })?
}

/// This computer's herdr-core release, if it runs.
async fn version_here() -> Option<String> {
    let out = run_for(&["--version"], VERSION_LIMIT).await.ok()?;
    let v = out.stdout.trim();
    (out.ok() && v.starts_with("hc ") && numbers(v).is_some()).then(|| plain(v))
}

/// Brings herdr-core up to `wanted` here, then on every machine it reaches
/// that's older and is due (`queue`: one that failed waits its backoff),
/// one at a time, as `around` allows: what it did. Nothing when herdr-core
/// isn't installed (Sheepy's setup installs it), everything is up to
/// date, or the rollout stopped on a loss. Machines wait while this
/// computer's is older: they'd get its release. The queue keeps the older
/// machines not yet done, reachable or not, for the next look.
pub async fn bring_up(wanted: &str, queue: &mut Queue, around: &dyn Around) -> Vec<Step> {
    let mut steps = vec![];
    if queue.halted || numbers(wanted).is_none() {
        return steps;
    }
    let Some(here) = version_here().await else {
        return steps;
    };
    queue.here = false;
    if older(&here, wanted) {
        // Every machine's line runs through this computer's herdr-core:
        // never while an action runs anywhere.
        let before = match around.acting(None) {
            true => None,
            false => settled_live(around, "").await,
        };
        let Some(before) = before else {
            queue.here = true;
            return steps;
        };
        // Told first, then looked at again: an action that began while it
        // settled is seen now, and one beginning from now sees the update
        // (person.rs `updating`), so the two never overlap.
        around.updating("", Updating::Begins);
        if around.acting(None) {
            around.updating("", Updating::CalledOff);
            queue.here = true;
            return steps;
        }
        around.before("", &before);
        // Sheepy's own calls: none under way as herdr-core restarts, and the
        // ones that come meanwhile wait (decision 28).
        let Some(closed) = hc::hold::gate()
            .close("", drain_limit(), update_limit(""))
            .await
        else {
            around.updating("", Updating::CalledOff);
            queue.here = true;
            return steps;
        };
        let mut step = update_here(&here, wanted, around).await;
        // herdr-core's update ends once its new core answers; the machines'
        // lines come back after (they're "connecting"): the held calls go
        // once they have, or once they've been waited for.
        let older = match step.error {
            None => Some(older_machines(wanted, reconnect_limit()).await),
            Some(_) => None,
        };
        drop(closed);
        around.updating("", Updating::Ran);
        compare(&mut step, &before).await;
        let failed = step.error.is_some() || step.stops();
        queue.halted = step.stops();
        steps.push(step);
        if failed {
            return steps;
        }
        return update_machines(wanted, queue, around, steps, older.unwrap_or_default()).await;
    }
    let older = older_machines(wanted, Duration::ZERO).await;
    update_machines(wanted, queue, around, steps, older).await
}

/// How often a Sheepy holding its calls for an update a stopped Sheepy
/// left running (`wait_out`) looks whether that update's process still
/// runs: as often as the rollout looks whether herdr-core answers again
/// after its own (`back_every`), so the held calls go within one look of
/// its end. A look is one ps, or a /proc file read.
fn process_every() -> Duration {
    back_every()
}

/// What tells this computer's processes apart, for `wait_out`: `process::
/// seen` (a test's own stand-in in a test).
pub type Look<'a> =
    &'a (dyn Fn(u32) -> std::pin::Pin<Box<dyn std::future::Future<Output = Seen> + Send>> + Sync);

/// The update `o` a Sheepy that stopped left running: while its process
/// still runs (the same pid with the same start), for at most its limit,
/// this Sheepy holds its own calls there, exactly as if it ran it (the
/// gate closed, `Updating`, its journal step its own, with that process),
/// then as after its own: the machines' lines back, and the terminals
/// live there before compared (the ones Sheepy's picture had, if it had
/// settled: one that just started has none to compare). It fails open:
/// the process gone or with another start, or one that can't be told
/// (ps or /proc unreadable), or the limit past, and the calls go as
/// usual. It's held already (`hold`): from the moment the Sheepy found
/// it, before it looks again.
pub async fn wait_out(o: &Orphan, around: &dyn Around, held: Held) -> Vec<Step> {
    wait_out_by(o, around, &|pid| Box::pin(process::seen(pid)), held).await
}

/// An update a stopped Sheepy left, held (`hold`): the gate closed, and
/// the terminals live there before.
pub struct Held {
    closed: hc::hold::Closed,
    before: Vec<Identity>,
}

/// Holds `o` from now, until its limit at most, as if this Sheepy ran
/// it: the terminals live there before it, as the stopped Sheepy noted
/// them (else as this one's picture has them, if it has settled), then
/// `Updating` and its journal step its own (with `o`'s process), then the
/// gate closed.
pub fn hold(o: &Orphan, around: &dyn Around) -> Held {
    let left = (o.until - crate::sessions::record::now_ms()).max(0) as u64;
    let before = o
        .before
        .clone()
        .or_else(|| around.live(&o.on))
        .unwrap_or_default();
    around.updating(&o.on, Updating::Begins);
    around.process(&o.on, &Child::Runs(o.process.clone()));
    around.before(&o.on, &before);
    Held {
        closed: hc::hold::gate().hold(&o.on, Duration::from_millis(left)),
        before,
    }
}

/// `wait_out`, its processes told apart by `look`.
pub async fn wait_out_by(o: &Orphan, around: &dyn Around, look: Look<'_>, held: Held) -> Vec<Step> {
    let Held { closed, before } = held;
    let left = (o.until - crate::sessions::record::now_ms()).max(0);
    let until = Instant::now() + Duration::from_millis(left as u64);
    while Instant::now() < until && process::still(&look(o.process.pid).await, &o.process) {
        tokio::time::sleep(process_every().min(until.saturating_duration_since(Instant::now())))
            .await;
    }
    // As after its own (`bring_up`): the held calls go once the machines'
    // lines are back, here; on a machine, once it answers again.
    let back = async {
        match o.on.as_str() {
            "" => {
                older_machines(&wanted(), reconnect_limit()).await;
            }
            m => back_up(m).await,
        }
    };
    let _ = tokio::time::timeout(until.saturating_duration_since(Instant::now()), back).await;
    drop(closed);
    around.updating(&o.on, Updating::Ran);
    let to = match o.on.as_str() {
        "" => version_here().await,
        m => machine_version(m).await,
    };
    let mut step = Step {
        on: (!o.on.is_empty()).then(|| o.on.clone()),
        from: "unknown (begun by a Sheepy that stopped)".into(),
        to,
        ..Default::default()
    };
    compare(&mut step, &before).await;
    vec![step]
}

/// Machine `name`'s herdr-core release, as herdr-core lists it.
async fn machine_version(name: &str) -> Option<String> {
    let out = run_for(&["machine", "ls", "--json"], LIST_LIMIT)
        .await
        .ok()?;
    let listed: Value = serde_json::from_str(out.stdout.trim()).ok()?;
    listed["machines"]
        .as_array()?
        .iter()
        .find(|m| m["name"] == name)?["version"]
        .as_str()
        .map(plain)
}

/// `bring_up`'s machines: each of `older` that's reachable and due, one
/// at a time, after `steps` (this computer's).
async fn update_machines(
    wanted: &str,
    queue: &mut Queue,
    around: &dyn Around,
    mut steps: Vec<Step>,
    mut older: Vec<Older>,
) -> Vec<Step> {
    older.sort_by(|a, b| a.name.cmp(&b.name));
    queue.waiting = older.iter().map(|m| m.name.clone()).collect();
    queue.retry.retain(|name, _| queue.waiting.contains(name));
    let now = Instant::now();
    let due: Vec<Older> = older
        .into_iter()
        .filter(|m| m.reachable && queue.due(&m.name, now))
        .collect();
    for m in due {
        // Busy there, or not settled yet: it waits for the next look.
        if around.acting(Some(&m.name)) {
            continue;
        }
        let Some(before) = settled_live(around, &m.name).await else {
            continue;
        };
        // As here: told, then looked at again, then its calls held.
        around.updating(&m.name, Updating::Begins);
        if around.acting(Some(&m.name)) {
            around.updating(&m.name, Updating::CalledOff);
            continue;
        }
        around.before(&m.name, &before);
        let Some(closed) = hc::hold::gate()
            .close(&m.name, drain_limit(), update_limit(&m.name))
            .await
        else {
            around.updating(&m.name, Updating::CalledOff);
            continue;
        };
        let mut step = machine_update(&m.name, &m.version, wanted, around).await;
        back_up(&m.name).await;
        drop(closed);
        around.updating(&m.name, Updating::Ran);
        // Whatever the update said: one that failed may have swapped the
        // release in and restarted all the same (its answer lost, or late).
        compare(&mut step, &before).await;
        if step.error.is_none() && step.lost.is_empty() {
            queue.retry.remove(&m.name);
            queue.waiting.remove(&m.name);
        } else if !step.stops() {
            let r = queue.retry.entry(m.name.clone()).or_insert(Retry {
                failures: 0,
                at: now,
                told: None,
            });
            r.failures += 1;
            r.at = Instant::now() + backoff(r.failures);
        }
        let stops = step.stops();
        steps.push(step);
        if stops {
            queue.halted = true;
            break;
        }
    }
    steps
}

/// After machine `name`'s update, until this computer's herdr-core has
/// its line there again (connected), for at most `reconnect_limit`:
/// Sheepy's held calls go then, and find it answering. One that isn't back
/// by then is the rollout's to find (`compare`); the calls go all the same.
async fn back_up(name: &str) {
    let until = Instant::now() + reconnect_limit();
    loop {
        let listed: Value = match run_for(&["machine", "ls", "--json"], LIST_LIMIT).await {
            Ok(out) if out.ok() => serde_json::from_str(out.stdout.trim()).unwrap_or_default(),
            _ => Value::Null,
        };
        let state = listed["machines"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|m| m["name"] == name)
            .map(|m| m["state"].clone());
        // Gone from the list: nothing to wait for.
        let back = listed["machines"].is_array() && state.is_none_or(|s| s == "connected");
        if back || Instant::now() + back_every() > until {
            return;
        }
        tokio::time::sleep(back_every()).await;
    }
}

/// Updates this computer's herdr-core (on `here`) to `wanted`: what came
/// of it.
async fn update_here(here: &str, wanted: &str, around: &dyn Around) -> Step {
    let step = |to: Option<String>, error: Option<String>| Step {
        on: None,
        from: here.to_string(),
        to,
        error,
        ..Default::default()
    };
    let update = ["update", "--version", wanted, "--json"];
    match run_noted(&update, UPDATE_LIMIT, around, "").await {
        Ok(out) if out.ok() => match version_here().await {
            Some(now) if !older(&now, wanted) => step(Some(now), None),
            now => step(
                None,
                Some(format!(
                    "it's still {} after updating",
                    now.as_deref().unwrap_or("not running")
                )),
            ),
        },
        Ok(out) => step(None, Some(said(&out))),
        Err(e) => step(None, Some(e)),
    }
}

/// The terminals live on `machine` once Sheepy's picture of it has
/// settled, waiting for at most `settle_limit`: None if it hasn't.
async fn settled_live(around: &dyn Around, machine: &str) -> Option<Vec<Identity>> {
    let until = Instant::now() + settle_limit();
    loop {
        if let Some(live) = around.live(machine) {
            return Some(live);
        }
        if Instant::now() + look_every() > until {
            return None;
        }
        tokio::time::sleep(look_every()).await;
    }
}

/// After `step`'s update, done or not, each terminal live before it
/// (`before`) as herdr-core has it now: the ones it lost go in the step,
/// and one that can't be looked at within `settle_limit` makes it
/// unchecked, with why after the update's own error. Either stops the
/// rollout.
async fn compare(step: &mut Step, before: &[Identity]) {
    let until = Instant::now() + settle_limit();
    for t in before {
        loop {
            match kept(t).await {
                Ok(true) => break,
                Ok(false) => {
                    step.lost.push(t.address.clone());
                    break;
                }
                Err(e) if Instant::now() + look_every() > until => {
                    let why = format!(
                        "its terminals couldn't be checked after it ({}: {e})",
                        t.address
                    );
                    step.error = Some(match step.error.take() {
                        Some(failed) => format!("{failed}; {why}"),
                        None => why,
                    });
                    step.unchecked = true;
                    return;
                }
                Err(_) => tokio::time::sleep(look_every()).await,
            }
        }
    }
}

/// Whether terminal `t` is there as it was before the update: Ok(false)
/// when it's gone, another is at its address, or the restart ended it; an
/// error when herdr-core can't say now (the machine still reconnecting).
async fn kept(t: &Identity) -> Result<bool, String> {
    let out = run_for(&["get", &t.address, "--json"], Duration::from_secs(20)).await?;
    if !out.ok() {
        return match hc::CoreError::parse(&out.stderr) {
            Some(e) if e.kind == "not_found" => Ok(false),
            _ => Err(said(&out)),
        };
    }
    let now: Value = serde_json::from_str(out.stdout.trim())
        .map_err(|e| format!("herdr-core answered something unexpected: {e}"))?;
    let ended_by_it = now["state"] == "finished"
        && now["reason"]
            .as_str()
            .is_some_and(|r| LOST_REASONS.contains(&r));
    Ok(now["created_ms"].as_u64() == Some(t.created_ms) && !ended_by_it)
}

/// Updates `name` (on `from`) to `wanted`: what came of it.
async fn machine_update(name: &str, from: &str, wanted: &str, around: &dyn Around) -> Step {
    let step = |to: Option<String>, error: Option<String>| Step {
        on: Some(name.to_string()),
        from: from.to_string(),
        to,
        error,
        ..Default::default()
    };
    match run_noted(
        &["machine", "update", name, "--json"],
        machine_limit(),
        around,
        name,
    )
    .await
    {
        Ok(out) if out.ok() => {
            let now = serde_json::from_str::<Value>(out.stdout.trim())
                .ok()
                .and_then(|v| v["version"].as_str().map(plain));
            match now {
                Some(now) if older(&now, wanted) => {
                    step(None, Some(format!("it's still {now} after updating")))
                }
                now => step(Some(now.unwrap_or_else(|| wanted.to_string())), None),
            }
        }
        Ok(out) => step(None, Some(said(&out))),
        Err(_) => step(
            None,
            Some(format!(
                "no answer within {} s; it's tried again later",
                machine_limit().as_secs()
            )),
        ),
    }
}

/// A machine whose herdr-core is older than wanted.
#[derive(Debug)]
struct Older {
    name: String,
    version: String,
    /// Connected now: it can be updated.
    reachable: bool,
}

/// The machines herdr-core knows whose herdr-core is older than `wanted`,
/// once none is "connecting" (for at most `wait`), and whether each is
/// reachable now. Not one shared from someone else's core (only they can
/// update it). One whose release herdr-core doesn't know (out of reach
/// since before it said) counts as older until it says.
async fn older_machines(wanted: &str, wait: Duration) -> Vec<Older> {
    let until = Instant::now() + wait;
    let listed = loop {
        let listed: Value = match run_for(&["machine", "ls", "--json"], LIST_LIMIT).await {
            Ok(out) => serde_json::from_str(out.stdout.trim()).unwrap_or_default(),
            Err(_) => Value::Null,
        };
        let connecting = listed["machines"]
            .as_array()
            .is_some_and(|ms| ms.iter().any(|m| m["state"] == "connecting"));
        if !connecting || Instant::now() + back_every() > until {
            break listed;
        }
        tokio::time::sleep(back_every()).await;
    };
    listed["machines"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| m["network"] != true)
        .filter_map(|m| {
            let name = m["name"].as_str()?.to_string();
            let reachable = m["state"] == "connected";
            let version = m["version"].as_str().map(plain);
            match version {
                Some(v) if older(&v, wanted) => Some(Older {
                    name,
                    version: v,
                    reachable,
                }),
                // Connected and saying no release it can be read by: left alone.
                Some(_) => None,
                None if reachable => None,
                None => Some(Older {
                    name,
                    version: "unknown".into(),
                    reachable,
                }),
            }
        })
        .collect()
}

/// What the window is told of `steps`: one line for the updates done (by
/// release), then one per update that couldn't be, or that stopped the
/// rollout.
pub fn notices(steps: &[Step]) -> Vec<crate::sessions::act::Notice> {
    let where_ = |on: &Option<String>| on.clone().unwrap_or_else(|| "this computer".into());
    let mut done: Vec<(String, Vec<String>)> = vec![];
    for s in steps
        .iter()
        .filter(|s| s.error.is_none() && s.lost.is_empty())
    {
        let Some(to) = &s.to else { continue };
        match done.iter_mut().find(|(t, _)| t == to) {
            Some((_, places)) => places.push(where_(&s.on)),
            None => done.push((to.clone(), vec![where_(&s.on)])),
        }
    }
    let in_words = |items: &[String]| match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    };
    let mut out: Vec<crate::sessions::act::Notice> = done
        .iter()
        .map(|(to, places)| crate::sessions::act::Notice {
            key: format!("herdr-core:{to}"),
            text: format!("herdr-core updated to {to} on {}.", in_words(places)),
            failed: false,
            ..Default::default()
        })
        .collect();
    const STOPPED: &str = "no other machine is updated until Sheepy starts again.";
    for s in steps {
        let place = where_(&s.on);
        let to = s.to.as_deref().unwrap_or_default();
        // An update that failed may have lost them all the same.
        let as_it = match &s.to {
            Some(to) => format!("as it updated to {to}"),
            None => "as Sheepy tried to update it".into(),
        };
        let text = match (&s.error, s.lost.len()) {
            (_, 1) => format!("herdr-core on {place} lost a terminal {as_it}: {STOPPED}"),
            (_, n @ 2..) => format!("herdr-core on {place} lost {n} terminals {as_it}: {STOPPED}"),
            (Some(e), _) if s.to.is_some() => {
                format!("herdr-core on {place} updated to {to}, but {e}: {STOPPED}")
            }
            (Some(e), _) if s.unchecked => {
                format!("Couldn't update herdr-core on {place}: {e}: {STOPPED}")
            }
            (Some(e), _) => format!("Couldn't update herdr-core on {place}: {e}"),
            (None, _) => continue,
        };
        out.push(crate::sessions::act::Notice {
            key: format!("herdr-core:{place}"),
            text,
            failed: true,
            ..Default::default()
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hc::fake::{Herdr, Home};

    #[test]
    fn the_pinned_release_is_a_release() {
        let v = wanted();
        assert!(numbers(&v).is_some(), "{v:?}");
        assert_eq!(v.split('.').count(), 3, "{v}");
        let pinned: Value = serde_json::from_str(PINNED).unwrap();
        assert!(pinned["generation"].as_u64().is_some(), "{pinned}");
    }

    /// The short limits are the stand-in's alone: a test against a real
    /// herdr-core (scripts/real-update.sh sets SHEEPY_REAL_HC) waits as
    /// long as Sheepy does, as a real machine's update takes longer than
    /// the stand-in's 2 s; and Sheepy itself always does.
    #[test]
    fn a_real_herdr_core_gets_the_real_limits() {
        let (short, real) = (Duration::from_secs(2), Duration::from_secs(300));
        assert_eq!(chosen(true, false, short, real), short);
        assert_eq!(chosen(true, true, short, real), real);
        assert_eq!(chosen(false, false, short, real), real);
        assert_eq!(chosen(false, true, short, real), real);
        if std::env::var_os("SHEEPY_REAL_HC").is_none() {
            assert_eq!(machine_limit(), Duration::from_secs(2));
        } else {
            assert_eq!(machine_limit(), Duration::from_secs(300));
        }
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(older("hc 0.1.21", "0.1.23"));
        assert!(older("0.1.9", "0.1.10"), "numbers, not text");
        assert!(older("0.9.99", "1.0.0"));
        assert!(!older("0.1.23", "0.1.23"));
        assert!(!older("hc 0.2.0", "0.1.23"));
        assert!(
            !older("0.1.23-rc.1", "0.1.23"),
            "a pre-release counts as its release"
        );
        // Unreadable either side: not older, so nothing is updated on a guess.
        for (a, b) in [
            ("", "0.1.23"),
            ("hc", "0.1.23"),
            ("0.1", "0.1.23"),
            ("0.1.21", "latest"),
            ("x.1.2", "0.1.23"),
        ] {
            assert!(!older(a, b), "{a:?} {b:?}");
        }
        assert_eq!(plain("hc 0.1.21\n"), "0.1.21");
    }

    /// A herdr-core stand-in: this computer's release in `$HERDR_STAND_IN/here`
    /// (`update` writes the release it was asked for there), the machines
    /// `machines` lists, and `machine update` answering `machine_update`.
    fn stand_in(here: &str, update: &str, machines: &str, machine_update: &str) -> Herdr {
        Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo {here} > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) {update} ;;
  machine) case "$2" in
    ls) printf '%s\n' '{machines}' ;;
    update) {machine_update} ;;
  esac ;;
  *) echo '{{"error":{{"kind":"usage","message":"not this"}}}}' >&2; exit 2 ;;
esac"#
        ))
    }

    /// `stand_in`, with `get` answering `get`.
    fn stand_in_with_get(here: &str, machines: &str, machine_update: &str, get: &str) -> Herdr {
        Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo {here} > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) {UPDATES} ;;
  machine) case "$2" in
    ls) printf '%s\n' '{machines}' ;;
    update) {machine_update} ;;
  esac ;;
  get) {get} ;;
  *) echo '{{"error":{{"kind":"usage","message":"not this"}}}}' >&2; exit 2 ;;
esac"#
        ))
    }

    fn calls(herdr: &Herdr) -> Vec<String> {
        herdr.calls().iter().map(|c| c.join(" ")).collect()
    }

    /// Sheepy as the rollout sees it: where an action runs, the terminals
    /// live on each machine (none, unless told), the machines not settled,
    /// and what it was told is being updated.
    #[derive(Default)]
    struct Sheepy {
        acting: Vec<&'static str>,
        /// An action begins (anywhere) once it has been looked for this
        /// many times; 0: none does.
        acting_after: usize,
        looked: std::sync::atomic::AtomicUsize,
        live: std::collections::HashMap<&'static str, Vec<Identity>>,
        unsettled: Vec<&'static str>,
        updating: std::sync::Mutex<Vec<(String, Updating)>>,
        processes: std::sync::Mutex<Vec<(String, Child)>>,
    }

    impl Sheepy {
        fn updating(&self) -> Vec<(String, Updating)> {
            self.updating.lock().unwrap().clone()
        }
        fn processes(&self) -> Vec<(String, Child)> {
            self.processes.lock().unwrap().clone()
        }
    }

    impl Around for Sheepy {
        fn acting(&self, machine: Option<&str>) -> bool {
            let looked = self
                .looked
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.acting_after > 0 && looked >= self.acting_after {
                return true;
            }
            machine.map_or(!self.acting.is_empty(), |m| self.acting.contains(&m))
        }
        fn live(&self, machine: &str) -> Option<Vec<Identity>> {
            (!self.unsettled.contains(&machine))
                .then(|| self.live.get(machine).cloned().unwrap_or_default())
        }
        fn updating(&self, machine: &str, now: Updating) {
            self.updating.lock().unwrap().push((machine.into(), now));
        }
        fn process(&self, machine: &str, child: &Child) {
            self.processes
                .lock()
                .unwrap()
                .push((machine.into(), child.clone()));
        }
    }

    /// herdr-core's update process is noted as soon as it's spawned, then
    /// with its pid and start while it runs (what a later Sheepy looks
    /// for). Looking up its start never makes the update take longer: on
    /// a loaded computer `ps` can take seconds, longer than a test's
    /// machine limit; one that ended first isn't noted.
    #[tokio::test]
    async fn an_updates_process_is_noted_as_it_runs_and_the_look_never_slows_it() {
        let _home = Home::new();
        let _herdr = Herdr::new(
            r#"case "$1" in update) sleep 0.5; echo '{}' ;; machine) echo '{}' ;; esac"#,
        );
        let args = ["update", "--version", "0.1.23", "--json"];
        let sheepy = Sheepy::default();
        let out = run_noted(&args, Duration::from_secs(30), &sheepy, "")
            .await
            .unwrap();
        assert!(out.ok(), "{out:?}");
        let noted = sheepy.processes();
        assert_eq!(noted.len(), 2, "{noted:?}");
        assert_eq!(noted[0], ("".to_string(), Child::Starting));
        let Child::Runs(p) = &noted[1].1 else {
            panic!("{noted:?}")
        };
        assert!(p.pid > 0 && !p.start.is_empty(), "{p:?}");
        assert!(!still_runs(p).await, "it ended: not seen to run");
        // A look that takes longer than the update's limit.
        let slow = |_: u32| -> std::pin::Pin<Box<dyn std::future::Future<Output = Seen> + Send>> {
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(5)).await;
                Seen::Runs("1".into())
            })
        };
        let sheepy = Sheepy::default();
        let started = Instant::now();
        let out = run_noted_by(
            &["machine", "update", "vps", "--json"],
            Duration::from_secs(2),
            &sheepy,
            "vps",
            &slow,
        )
        .await;
        assert!(matches!(&out, Ok(o) if o.ok()), "{out:?}");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(sheepy.processes(), [("vps".to_string(), Child::Starting)]);
    }

    fn at(address: &str, created_ms: u64) -> Identity {
        Identity {
            address: address.into(),
            created_ms,
        }
    }

    /// What herdr-core's `get` answers for an address: its JSON, or an
    /// error's kind and message.
    type Got<'a> = Result<&'a str, (&'a str, &'a str)>;

    /// herdr-core's `get` of each address in `terminals`, as `(address,
    /// answer)`.
    fn gets(terminals: &[(&str, Got)]) -> String {
        let arms: Vec<String> = terminals
            .iter()
            .map(|(a, answer)| match answer {
                Ok(json) => format!("{a}) echo '{json}' ;;"),
                Err((kind, message)) => format!(
                    r#"{a}) echo '{{"error":{{"kind":"{kind}","message":"{message}","hint":""}}}}' >&2; exit {} ;;"#,
                    hc::CoreError::exit_code_of(kind)
                ),
            })
            .collect();
        format!(r#"case "$2" in {} esac"#, arms.join(" "))
    }

    const UPDATES: &str = r#"echo "$3" > "$s/here"; echo '{"was":"hc 0.1.21","now":"hc 0.1.23","restarted":true,"pid":1}'"#;
    const MACHINE_UPDATES: &str = r#"echo "{\"machine\":\"$3\",\"version\":\"hc 0.1.23\"}""#;

    #[tokio::test]
    async fn updates_here_then_every_older_machine_it_reaches() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"devdesk","state":"connected","version":"0.1.21"},
            {"name":"box","state":"connected","version":"0.1.23"},
            {"name":"newer","state":"connected","version":"0.2.0"},
            {"name":"asleep","state":"needs_login","version":"0.1.20"},
            {"name":"shared","state":"connected","version":"0.1.20","network":true},
            {"name":"unknown","state":"connected","version":null},
            {"name":"vps","state":"connected","version":"hc 0.1.22"}]}"#
            .replace('\n', " ");
        let herdr = stand_in("0.1.21", UPDATES, &machines, MACHINE_UPDATES);
        let sheepy = Sheepy::default();
        let steps = bring_up("0.1.23", &mut Queue::default(), &sheepy).await;
        let step = |on: Option<&str>, from: &str| Step {
            on: on.map(str::to_string),
            from: from.into(),
            to: Some("0.1.23".into()),
            error: None,
            ..Default::default()
        };
        assert_eq!(
            steps,
            [
                step(None, "0.1.21"),
                step(Some("devdesk"), "0.1.21"),
                step(Some("vps"), "0.1.22"),
            ]
        );
        // One at a time, by name.
        assert_eq!(
            calls(&herdr),
            [
                "--version",
                "update --version 0.1.23 --json",
                "--version",
                "machine ls --json",
                "machine update devdesk --json",
                // Until its line is back: then the calls held go.
                "machine ls --json",
                "machine update vps --json",
                "machine ls --json",
            ],
            "never --force, and only the older machines it reaches"
        );
        let told = sheepy.updating();
        let updating: Vec<(&str, Updating)> =
            told.iter().map(|(m, on)| (m.as_str(), *on)).collect();
        use Updating::{Begins, Ran};
        assert_eq!(
            updating,
            [
                ("", Begins),
                ("", Ran),
                ("devdesk", Begins),
                ("devdesk", Ran),
                ("vps", Begins),
                ("vps", Ran)
            ],
            "each held back while it's updated, and only then"
        );
    }

    /// Zero downtime (decision 28): while herdr-core is updated somewhere,
    /// Sheepy's calls there wait, and go once it's done; none is under way
    /// as its core restarts. This computer's update holds every call; a
    /// machine's, only that machine's.
    #[tokio::test]
    async fn sheepys_calls_wait_out_each_update_then_go() {
        let _home = Home::new();
        let machines = r#"{"machines":[{"name":"vps","state":"connected","version":"0.1.21"}]}"#;
        let slow = |what: &str| format!("sleep 0.6; {what}");
        // vps's runs until this computer's call has started (1.5 s at
        // most), and notes when it's done: one that starts after that was
        // held by it.
        let vps_update = format!(
            r#"n=0; until [ -e "$s/t2-started" ] || [ $n -ge 30 ]; do sleep 0.05; n=$((n + 1)); done
touch "$s/vps-done"; {MACHINE_UPDATES}"#
        );
        let herdr = Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo 0.1.21 > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) {} ;;
  machine) case "$2" in ls) printf '%s\n' '{machines}' ;; update) {} ;; esac ;;
  get) [ "$2" = t2 ] && {{ [ -e "$s/vps-done" ] && echo "t2 after vps's update" >> "$s/late"; touch "$s/t2-started"; }}
    echo '{{"address":"'"$2"'","state":"live","created_ms":1}}' ;;
esac"#,
            slow(UPDATES),
            vps_update
        ));
        let sheepy = Sheepy::default();
        let rollout = async {
            let steps = bring_up("0.1.23", &mut Queue::default(), &sheepy).await;
            assert_eq!(steps.len(), 2, "{steps:?}");
            assert!(steps.iter().all(|s| s.error.is_none()), "{steps:?}");
        };
        // The person's calls as each update runs: here, then on vps and
        // elsewhere while vps's runs.
        let calls_meanwhile = async {
            while !calls(&herdr).iter().any(|c| c.starts_with("update ")) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let here = hc::run(&["get", "t1", "--json"]).await.unwrap();
            assert!(here.ok());
            let after_here = calls(&herdr);
            let update = after_here
                .iter()
                .position(|c| c.starts_with("update "))
                .unwrap();
            let got = after_here
                .iter()
                .position(|c| c == "get t1 --json")
                .unwrap();
            assert!(
                got > update + 1,
                "held until the update was done: {after_here:?}"
            );
            // vps's update: its call waits, this computer's goes at once.
            while !calls(&herdr)
                .iter()
                .any(|c| c.starts_with("machine update"))
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let (there, here) = tokio::join!(hc::run(&["get", "vps/t1", "--json"]), async {
                hc::run(&["get", "t2", "--json"]).await.unwrap()
            });
            assert!(there.unwrap().ok());
            assert!(here.ok());
            // It went while vps's update ran: not held by it.
            assert_eq!(std::fs::read_to_string(herdr.dir().join("late")).ok(), None);
            let all = calls(&herdr);
            let update = all
                .iter()
                .position(|c| c.starts_with("machine update"))
                .unwrap();
            let there = all.iter().position(|c| c == "get vps/t1 --json").unwrap();
            let back = all
                .iter()
                .skip(update + 1)
                .position(|c| c == "machine ls --json")
                .unwrap();
            assert!(
                there > update + 1 + back,
                "after vps answered again: {all:?}"
            );
        };
        tokio::join!(rollout, calls_meanwhile);
    }

    /// The rollout's journal step says until when and which Sheepy
    /// updates: only one that runs holds the person's actions, within its
    /// limit; a rollout about to start waits out another's, and clears
    /// one left past its limit or by its own.
    #[test]
    fn an_updates_step_holds_while_its_sheepy_runs_within_its_limit() {
        use crate::sessions::record::Action;
        let action = |step: &str| Action {
            id: 1,
            session: None,
            machine: String::new(),
            kind: crate::sessions::act::CORE_UPDATE.into(),
            state: "running".into(),
            step: Some(step.into()),
            detail: Value::Null,
            attempts: 1,
            retry_at: None,
            error: None,
            started: 0,
        };
        let me = Owner::me();
        // This pid before: a Sheepy that ran with it once, since gone.
        let gone = Owner {
            pid: me.pid,
            since: me.since - 1,
        };
        // Another that runs (launchd, or init: always there).
        let other = Owner { pid: 1, since: 5 };
        let now = 1_000;
        let held = |step: String, on: &str| updating_now(&[action(&step)], on, now);
        let limit = update_limit("vps").as_millis() as i64;
        assert_eq!(
            held(updating_step_of(me, "vps", now), "vps"),
            Some("vps".into())
        );
        assert_eq!(
            held(updating_step_of(me, "vps", now), "devdesk"),
            None,
            "elsewhere"
        );
        assert_eq!(
            held(updating_step_of(me, "", now), "devdesk"),
            Some(String::new())
        );
        assert_eq!(
            held(updating_step_of(other, "vps", now), "vps"),
            Some("vps".into())
        );
        assert_eq!(
            held(updating_step_of(gone, "vps", now), "vps"),
            None,
            "gone"
        );
        assert_eq!(
            held(updating_step_of(me, "vps", now - limit), "vps"),
            None,
            "past"
        );
        // Unreadable steps hold nothing (the format before this one, a
        // word missing, an odd process).
        for odd in [
            "updating 9999999 vps",
            "updating 9999999 1:2 vps",
            "updating 9999999 1:2 12 vps",
            "updating 9999999 x:2 - vps",
            "updating soon 1:2 - vps",
            "",
        ] {
            assert_eq!(held(odd.into(), "vps"), None, "{odd}");
            assert_eq!(left_update(Some(odd), now), Left::Nothing, "{odd}");
        }
        // A rollout about to start.
        let left = |step: String| left_update(Some(&step), now);
        let with = |step: String, child: Child| with_child(&step, &child).unwrap();
        let p = Process {
            pid: 4242,
            start: "Sat_Dec_27_01:22:33_2026".into(),
        };
        let gone_here = updating_step_of(gone, "", now);
        assert_eq!(left_update(None, now), Left::Nothing);
        assert_eq!(left(gone_here.clone()), Left::Clear, "it never began");
        assert_eq!(
            left(with(gone_here.clone(), Child::Starting)),
            Left::Waits,
            "which process, unknown"
        );
        assert_eq!(
            left(with(gone_here.clone(), Child::Runs(p.clone()))),
            Left::Orphan(Orphan {
                on: String::new(),
                process: p.clone(),
                until: now + update_limit("").as_millis() as i64,
                before: None,
            })
        );
        let gone_vps = with(updating_step_of(gone, "vps", now), Child::Runs(p.clone()));
        assert!(matches!(left(gone_vps.clone()), Left::Orphan(o) if o.on == "vps"));
        assert_eq!(
            held(gone_vps, "vps"),
            None,
            "its own Sheepy's gone: this one holds"
        );
        assert_eq!(left(updating_step_of(other, "vps", now)), Left::Waits);
        assert_eq!(
            left(with(
                updating_step_of(other, "vps", now),
                Child::Runs(p.clone())
            )),
            Left::Waits,
            "its Sheepy runs it"
        );
        assert_eq!(
            left(with(
                updating_step_of(gone, "", now - 1 - update_limit("").as_millis() as i64),
                Child::Runs(p.clone())
            )),
            Left::Clear,
            "past its limit"
        );
        assert_eq!(
            left(updating_step_of(me, "vps", now)),
            Left::Clear,
            "its own, ended"
        );
        // The process noted keeps the rest.
        let noted = with(updating_step_of(me, "vps", now), Child::Runs(p.clone()));
        assert_eq!(held(noted.clone(), "vps"), Some("vps".into()));
        assert_eq!(with(noted, Child::NotYet), updating_step_of(me, "vps", now));
        assert_eq!(with_child("not one", &Child::NotYet), None);
    }

    /// A stopped Sheepy's update, held while its process runs: let go as
    /// soon as it doesn't, whatever the reason (fail open): it ended, its
    /// pid is another process's, or it can't be told; or its limit passed
    /// while it still ran.
    #[tokio::test]
    async fn a_left_update_is_held_only_while_its_process_is_seen_to_run() {
        use std::sync::{Arc, Mutex};
        let _home = Home::new();
        let _herdr = Herdr::new(
            r#"case "$1" in --version) echo "hc 0.1.23" ;; machine) echo '{"machines":[{"name":"vps","state":"connected","version":"0.1.23"}]}' ;; esac"#,
        );
        let p = Process {
            pid: 4242,
            start: "100".into(),
        };
        let now = crate::sessions::record::now_ms;
        for (why, then) in [
            ("it ended", Seen::Gone),
            ("its pid another's", Seen::Runs("101".into())),
            (
                "ps can't tell",
                Seen::Unknown("ps can't list processes".into()),
            ),
        ] {
            let seen = Arc::new(Mutex::new(Seen::Runs("100".into())));
            let look = {
                let seen = seen.clone();
                move |_: u32| -> std::pin::Pin<Box<dyn std::future::Future<Output = Seen> + Send>> {
                    let s = seen.lock().unwrap().clone();
                    Box::pin(async move { s })
                }
            };
            let o = Orphan {
                on: "vps".into(),
                process: p.clone(),
                until: now() + 600_000,
                before: None,
            };
            let sheepy = Sheepy::default();
            let held = hold(&o, &sheepy);
            assert!(hc::hold::gate().holds("vps"), "{why}");
            let waiting = wait_out_by(&o, &sheepy, &look, held);
            let meanwhile = async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                assert!(hc::hold::gate().holds("vps"), "{why}: held while it runs");
                *seen.lock().unwrap() = then.clone();
                let after = Instant::now();
                while hc::hold::gate().holds("vps") {
                    assert!(
                        after.elapsed() < Duration::from_secs(5),
                        "{why}: still held"
                    );
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            let (steps, ()) = tokio::join!(waiting, meanwhile);
            assert_eq!(steps.len(), 1, "{why}");
            assert_eq!(
                sheepy.updating(),
                [
                    ("vps".to_string(), Updating::Begins),
                    ("vps".to_string(), Updating::Ran)
                ],
                "{why}"
            );
        }
        // The terminals the stopped Sheepy noted before it: one gone after
        // it is lost, and the rollout stops (decision 14).
        let _herdr = Herdr::new(
            r#"case "$1" in --version) echo "hc 0.1.23" ;; machine) echo '{"machines":[{"name":"vps","state":"connected","version":"0.1.23"}]}' ;; get) echo '{"error":{"kind":"not_found","message":"no terminal vps/t1","hint":""}}' >&2; exit 3 ;; esac"#,
        );
        let noted = with_before(
            &serde_json::json!({"to": "0.1.23"}),
            "vps",
            &[at("vps/t1", 100)],
        );
        assert_eq!(noted["to"], "0.1.23", "the rest kept");
        assert_eq!(noted_before(&noted, "vps"), Some(vec![at("vps/t1", 100)]));
        assert_eq!(noted_before(&noted, ""), None, "another place's");
        assert_eq!(noted_before(&serde_json::json!({}), "vps"), None);
        let o = Orphan {
            on: "vps".into(),
            process: p.clone(),
            until: now() + 600_000,
            before: noted_before(&noted, "vps"),
        };
        let sheepy = Sheepy::default();
        let held = hold(&o, &sheepy);
        let ended = |_: u32| -> std::pin::Pin<Box<dyn std::future::Future<Output = Seen> + Send>> {
            Box::pin(async { Seen::Gone })
        };
        let steps = wait_out_by(&o, &sheepy, &ended, held).await;
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].lost, ["vps/t1"]);
        assert!(steps[0].stops());
        // Its limit passes while it still runs: let go then.
        let o = Orphan {
            on: "vps".into(),
            process: p.clone(),
            until: now() + 400,
            before: None,
        };
        let sheepy = Sheepy::default();
        let started = Instant::now();
        let held = hold(&o, &sheepy);
        let runs = |_: u32| -> std::pin::Pin<Box<dyn std::future::Future<Output = Seen> + Send>> {
            Box::pin(async { Seen::Runs("100".into()) })
        };
        // Bounded: one that waited past its limit would wait for ever.
        tokio::time::timeout(
            Duration::from_secs(5),
            wait_out_by(&o, &sheepy, &runs, held),
        )
        .await
        .expect("let go at its limit");
        assert!(!hc::hold::gate().holds("vps"));
        assert!(started.elapsed() >= Duration::from_millis(350));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
    }

    /// An update that takes long (herdr-core's download, a machine's line
    /// slow to come back) holds Sheepy's calls for as long as it runs,
    /// not for a fixed while: one let go part way would meet the restart.
    /// Each stand-in notes a call that came while it ran.
    #[tokio::test]
    async fn a_long_update_holds_the_calls_until_its_done() {
        let _home = Home::new();
        // Longer than the 5 s the calls were held for before.
        let long = "6";
        // This computer's update: herdr-core's own `update` runs long.
        let herdr = Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo 0.1.21 > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) touch "$s/updating"; sleep {long}; rm "$s/updating"; {UPDATES} ;;
  machine) printf '%s\n' '{{"machines":[]}}' ;;
  send) [ -e "$s/updating" ] && echo "$2" >> "$s/during"; echo '{{}}' ;;
esac"#
        ));
        let sent = async {
            while !herdr.dir().join("updating").exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            hc::run(&["send", "t1", "hello", "--json"]).await.unwrap()
        };
        let (sheepy, mut queue) = (Sheepy::default(), Queue::default());
        let (steps, sent) = tokio::join!(bring_up("0.1.23", &mut queue, &sheepy), sent);
        assert!(steps.iter().all(|s| s.error.is_none()), "{steps:?}");
        assert!(sent.ok());
        assert_eq!(
            std::fs::read_to_string(herdr.dir().join("during")).ok(),
            None,
            "a send went while this computer's update ran"
        );
        // A machine's: its line takes long to come back after its update.
        let herdr = Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"
case "$1" in
  --version) echo "hc 0.1.23" ;;
  machine) case "$2" in
    ls) if [ -e "$s/back-at" ] && [ "$(date +%s)" -ge "$(cat "$s/back-at")" ]; then rm -f "$s/reconnecting"; v=0.1.23; st=connected
        elif [ -e "$s/back-at" ]; then st=connecting; v=null
        else st=connected; v='"0.1.21"'; fi
        [ "$v" = 0.1.23 ] && v='"0.1.23"'
        printf '{{"machines":[{{"name":"vps","state":"%s","version":%s}}]}}\n' "$st" "$v" ;;
    update) touch "$s/reconnecting"; echo $(( $(date +%s) + {long} )) > "$s/back-at"; {MACHINE_UPDATES} ;;
  esac ;;
  send) [ -e "$s/reconnecting" ] && echo "$2" >> "$s/during"; echo '{{}}' ;;
esac"#
        ));
        let sent = async {
            while !herdr.dir().join("reconnecting").exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            hc::run(&["send", "vps/t1", "hello", "--json"])
                .await
                .unwrap()
        };
        let (sheepy, mut queue) = (Sheepy::default(), Queue::default());
        let (steps, sent) = tokio::join!(bring_up("0.1.23", &mut queue, &sheepy), sent);
        assert!(steps.iter().all(|s| s.error.is_none()), "{steps:?}");
        assert!(sent.ok());
        assert_eq!(
            std::fs::read_to_string(herdr.dir().join("during")).ok(),
            None,
            "a send went while vps's line came back"
        );
    }

    /// A call of Sheepy's still under way where it's about to update
    /// (one that takes long): the update waits for the next look rather
    /// than cut it off, and nothing stays held.
    #[tokio::test]
    async fn an_update_waits_for_a_call_under_way_there() {
        let _home = Home::new();
        let machines = r#"{"machines":[{"name":"vps","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", UPDATES, machines, MACHINE_UPDATES);
        let (long, _) = hc::hold::gate().enter("vps").await;
        let sheepy = Sheepy::default();
        let mut queue = Queue::default();
        assert_eq!(bring_up("0.1.23", &mut queue, &sheepy).await, []);
        assert!(queue.pending(), "vps waits for the next look");
        assert!(
            !calls(&herdr)
                .iter()
                .any(|c| c.starts_with("machine update"))
        );
        assert_eq!(
            sheepy.updating(),
            [
                ("vps".to_string(), Updating::Begins),
                ("vps".to_string(), Updating::CalledOff)
            ]
        );
        assert!(!hc::hold::gate().holds("vps"), "nothing stays held");
        drop(long);
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(steps.len(), 1, "then it goes: {steps:?}");
        assert!(!queue.pending());
        // This computer's, the same: a call anywhere holds it.
        let herdr = stand_in("0.1.21", UPDATES, r#"{"machines":[]}"#, MACHINE_UPDATES);
        let (long, _) = hc::hold::gate().enter("devdesk").await;
        let mut queue = Queue::default();
        assert_eq!(bring_up("0.1.23", &mut queue, &sheepy).await, []);
        assert!(queue.pending());
        assert!(!calls(&herdr).iter().any(|c| c.starts_with("update ")));
        drop(long);
        assert_eq!(bring_up("0.1.23", &mut queue, &sheepy).await.len(), 1);
    }

    /// The machines are "connecting" for a while after this computer's
    /// herdr-core restarted: it waits for them, then updates them.
    #[tokio::test]
    async fn after_updating_here_it_waits_for_the_machines_to_reconnect() {
        let _home = Home::new();
        let connecting = r#"{"machines":[{"name":"devdesk","state":"connecting","version":null}]}"#;
        let back = r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        // The first two looks find it connecting.
        let listing = format!(
            r#"n=$(cat "$s/looks" 2>/dev/null || echo 0); echo $((n + 1)) > "$s/looks"; if [ "$n" -lt 2 ]; then printf '%s\n' '{connecting}'; else printf '%s\n' '{back}'; fi"#
        );
        let herdr = Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo 0.1.21 > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) {UPDATES} ;;
  machine) case "$2" in ls) {listing} ;; update) {MACHINE_UPDATES} ;; esac ;;
esac"#
        ));
        let steps = bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await;
        assert_eq!(
            steps
                .iter()
                .map(|s| (s.on.clone(), s.to.clone()))
                .collect::<Vec<_>>(),
            [
                (None, Some("0.1.23".to_string())),
                (Some("devdesk".to_string()), Some("0.1.23".to_string())),
            ]
        );
        let looks = calls(&herdr)
            .iter()
            .filter(|c| *c == "machine ls --json")
            .count();
        assert_eq!(
            looks, 4,
            "looked until it was back, then once its update was done"
        );
    }

    /// Nothing updated here: no waiting; a connecting machine waits for the
    /// next look.
    #[tokio::test]
    async fn with_nothing_updated_here_a_connecting_machine_waits_its_turn() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connecting","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", machines, "exit 9");
        assert_eq!(
            bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
    }

    #[tokio::test]
    async fn up_to_date_here_and_there_does_nothing() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.23"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", machines, "exit 9");
        assert_eq!(
            bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
        // Newer than wanted: never back.
        let herdr = stand_in("0.2.0", "exit 9", r#"{"machines":[]}"#, "exit 9");
        assert_eq!(
            bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
    }

    #[tokio::test]
    async fn a_refused_update_here_leaves_the_machines_alone() {
        let _home = Home::new();
        let refused = r#"echo '{"error":{"kind":"refused","message":"hc 0.2.0 speaks protocol generation 2, this hc 1: apps built for it would stop working","hint":"update the apps that use hc first, then hc update --force"}}' >&2; exit 1"#;
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.21", refused, machines, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await;
        assert_eq!(steps.len(), 1, "{steps:?}");
        assert_eq!(steps[0].on, None);
        assert_eq!(steps[0].to, None);
        assert_eq!(
            steps[0].error.as_deref(),
            Some(
                "hc 0.2.0 speaks protocol generation 2, this hc 1: apps built for it would stop working; update the apps that use hc first, then hc update --force"
            )
        );
        assert_eq!(
            calls(&herdr),
            ["--version", "update --version 0.1.23 --json"]
        );
    }

    #[tokio::test]
    async fn an_update_that_left_it_older_says_so() {
        let _home = Home::new();
        // Says it updated, but the release is the same: a package manager's
        // copy first on PATH, say.
        let lies = r#"echo '{"updated":false}'"#;
        let herdr = stand_in("0.1.21", lies, r#"{"machines":[]}"#, "exit 9");
        let steps = bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await;
        assert_eq!(
            steps,
            [Step {
                on: None,
                from: "0.1.21".into(),
                to: None,
                error: Some("it's still 0.1.21 after updating".into()),
                ..Default::default()
            }]
        );
        assert_eq!(
            calls(&herdr),
            ["--version", "update --version 0.1.23 --json", "--version"]
        );
    }

    #[tokio::test]
    async fn a_machine_that_fails_doesnt_stop_the_next() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"a","state":"connected","version":"0.1.21"},
            {"name":"b","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let one_fails = r#"if [ "$3" = a ]; then echo 'ssh: connection reset' >&2; echo '{"error":{"kind":"install_failed","message":"on a: connection reset","hint":"nothing was changed there"}}' >&2; exit 1; fi; echo '{"machine":"b","version":"hc 0.1.23"}'"#;
        let _herdr = stand_in("0.1.23", "exit 9", &machines, one_fails);
        let steps = bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await;
        assert_eq!(
            steps,
            [
                Step {
                    on: Some("a".into()),
                    from: "0.1.21".into(),
                    to: None,
                    error: Some("on a: connection reset; nothing was changed there".into()),
                    ..Default::default()
                },
                Step {
                    on: Some("b".into()),
                    from: "0.1.21".into(),
                    to: Some("0.1.23".into()),
                    error: None,
                    ..Default::default()
                },
            ]
        );
    }

    #[tokio::test]
    async fn without_herdr_core_or_a_release_nothing_runs() {
        let _home = Home::new();
        // Not installed (no stand-in): setup installs it; nothing to update.
        assert_eq!(
            bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        // Something else answering --version.
        let herdr = Herdr::new("echo 'command not found'");
        assert_eq!(
            bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        assert_eq!(calls(&herdr), ["--version"]);
        // An unreadable release wanted: nothing is run at all.
        let herdr = stand_in("0.1.21", UPDATES, r#"{"machines":[]}"#, "exit 9");
        assert_eq!(
            bring_up("", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        assert_eq!(calls(&herdr), Vec::<String>::new());
    }

    #[tokio::test]
    async fn an_unreadable_machine_list_updates_no_machine() {
        let _home = Home::new();
        let herdr = stand_in("0.1.23", "exit 9", "not json", "exit 9");
        assert_eq!(
            bring_up("0.1.23", &mut Queue::default(), &Sheepy::default()).await,
            []
        );
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
    }

    /// A machine out of reach (its login expired, it's asleep) waits in the
    /// queue, so it's looked at again in minutes, not an hour; once it's
    /// back it's updated and leaves the queue.
    #[tokio::test]
    async fn a_machine_out_of_reach_waits_in_the_queue_until_its_back() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let away = r#"{"machines":[
            {"name":"devdesk","state":"needs_login","version":"0.1.21"},
            {"name":"asleep","state":"unreachable","version":null},
            {"name":"stuck","state":"connecting","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let herdr = stand_in("0.1.23", "exit 9", &away, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut queue, &Sheepy::default()).await, []);
        assert_eq!(
            calls(&herdr),
            ["--version", "machine ls --json"],
            "nothing tried"
        );
        assert!(queue.pending());
        assert_eq!(
            queue.waiting.iter().collect::<Vec<_>>(),
            ["asleep", "devdesk", "stuck"]
        );
        // Back: updated, and out of the queue.
        let back = r#"{"machines":[
            {"name":"devdesk","state":"connected","version":"0.1.21"},
            {"name":"asleep","state":"connected","version":"0.1.23"},
            {"name":"stuck","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let _herdr = stand_in("0.1.23", "exit 9", &back, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut queue, &Sheepy::default()).await;
        assert_eq!(
            steps
                .iter()
                .map(|s| (s.on.as_deref().unwrap(), s.to.as_deref()))
                .collect::<Vec<_>>(),
            [("devdesk", Some("0.1.23")), ("stuck", Some("0.1.23"))]
        );
        assert!(!queue.pending(), "{queue:?}");
    }

    /// One that hangs is given up on after its limit, holds up the next no
    /// longer than that, and is tried again after its backoff, not at the
    /// next look.
    #[tokio::test]
    async fn a_machine_that_hangs_is_given_up_on_and_tried_again_later() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let machines = r#"{"machines":[
            {"name":"hangs","state":"connected","version":"0.1.21"},
            {"name":"fine","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let hangs = r#"if [ "$3" = hangs ]; then exec sleep 20; fi; echo "{\"machine\":\"$3\",\"version\":\"hc 0.1.23\"}""#;
        let herdr = stand_in("0.1.23", "exit 9", &machines, hangs);
        let started = std::time::Instant::now();
        let steps = bring_up("0.1.23", &mut queue, &Sheepy::default()).await;
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "not waiting on it: {:?}",
            started.elapsed()
        );
        assert_eq!(
            steps,
            [
                Step {
                    on: Some("fine".into()),
                    from: "0.1.21".into(),
                    to: Some("0.1.23".into()),
                    error: None,
                    ..Default::default()
                },
                Step {
                    on: Some("hangs".into()),
                    from: "0.1.21".into(),
                    to: None,
                    error: Some("no answer within 2 s; it's tried again later".into()),
                    ..Default::default()
                },
            ]
        );
        assert!(queue.pending());
        let r = &queue.retry["hangs"];
        assert_eq!(r.failures, 1);
        assert!(
            r.at > Instant::now() + Duration::from_secs(100),
            "waits about 2 minutes"
        );
        // The next look, before then: not tried again.
        let before = calls(&herdr).len();
        let still = r#"{"machines":[{"name":"hangs","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", still, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut queue, &Sheepy::default()).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
        assert!(before > 0);
        // Once due, tried again.
        queue.retry.get_mut("hangs").unwrap().at = Instant::now();
        let _herdr = stand_in("0.1.23", "exit 9", still, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut queue, &Sheepy::default()).await;
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].to.as_deref(), Some("0.1.23"));
        assert!(!queue.pending());
    }

    #[test]
    fn the_window_hears_the_updates_together_and_each_failure() {
        let step = |on: Option<&str>, to: Option<&str>, error: Option<&str>| Step {
            on: on.map(String::from),
            from: "0.1.22".into(),
            to: to.map(String::from),
            error: error.map(String::from),
            ..Default::default()
        };
        let n = notices(&[
            step(None, Some("0.1.23"), None),
            step(Some("devdesk"), Some("0.1.23"), None),
            step(Some("vps"), Some("0.1.23"), None),
            step(Some("box"), None, Some("disk full")),
        ]);
        let texts: Vec<(&str, bool)> = n.iter().map(|n| (n.text.as_str(), n.failed)).collect();
        assert_eq!(
            texts,
            [
                (
                    "herdr-core updated to 0.1.23 on this computer, devdesk and vps.",
                    false
                ),
                ("Couldn't update herdr-core on box: disk full", true),
            ]
        );
        assert!(notices(&[]).is_empty());
    }

    #[test]
    fn failures_back_off_to_an_hour() {
        let mins: Vec<u64> = (1..=7).map(|n| backoff(n).as_secs() / 60).collect();
        assert_eq!(mins, [2, 5, 15, 30, 60, 60, 60]);
    }

    /// The window hears of a failure once, and again only when it changes;
    /// every update, always.
    #[tokio::test]
    async fn a_failure_is_told_once_until_it_changes() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let fails = |why: &str| {
            format!(
                r#"echo '{{"error":{{"kind":"install_failed","message":"{why}","hint":""}}}}' >&2; exit 1"#
            )
        };
        let try_once = async |queue: &mut Queue, script: &str| {
            let _herdr = stand_in("0.1.23", "exit 9", machines, script);
            if let Some(r) = queue.retry.get_mut("devdesk") {
                r.at = Instant::now();
            }
            let steps = bring_up("0.1.23", queue, &Sheepy::default()).await;
            queue.untold(&steps).len()
        };
        assert_eq!(
            try_once(&mut queue, &fails("disk full")).await,
            1,
            "the first time"
        );
        assert_eq!(
            try_once(&mut queue, &fails("disk full")).await,
            0,
            "not again"
        );
        assert_eq!(
            try_once(&mut queue, &fails("connection reset")).await,
            1,
            "a new error"
        );
        assert_eq!(queue.retry["devdesk"].failures, 3);
        assert_eq!(try_once(&mut queue, MACHINE_UPDATES).await, 1, "the update");
        assert!(queue.retry.is_empty());
    }

    #[tokio::test]
    async fn a_machine_still_old_after_its_update_failed() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let same = r#"echo '{"machine":"devdesk","version":"hc 0.1.21"}'"#;
        let _herdr = stand_in("0.1.23", "exit 9", machines, same);
        let steps = bring_up("0.1.23", &mut queue, &Sheepy::default()).await;
        assert_eq!(
            steps[0].error.as_deref(),
            Some("it's still 0.1.21 after updating")
        );
        assert!(queue.pending());
    }

    /// A machine that's gone from the list (removed) leaves the queue.
    #[tokio::test]
    async fn a_removed_machine_leaves_the_queue() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let away = r#"{"machines":[{"name":"old","state":"unreachable","version":"0.1.21"}]}"#;
        let _herdr = stand_in("0.1.23", "exit 9", away, "exit 9");
        bring_up("0.1.23", &mut queue, &Sheepy::default()).await;
        assert!(queue.pending());
        let _herdr = stand_in("0.1.23", "exit 9", r#"{"machines":[]}"#, "exit 9");
        bring_up("0.1.23", &mut queue, &Sheepy::default()).await;
        assert!(!queue.pending());
    }

    /// An action running there holds a machine's update until the next
    /// look; an action anywhere holds this computer's (every machine's line
    /// runs through it). Neither is updated meanwhile.
    #[tokio::test]
    async fn an_action_running_there_holds_its_update_till_the_next_look() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"devdesk","state":"connected","version":"0.1.21"},
            {"name":"vps","state":"connected","version":"0.1.22"}]}"#
            .replace('\n', " ");
        let herdr = stand_in("0.1.23", "exit 9", &machines, MACHINE_UPDATES);
        let mut queue = Queue::default();
        let busy = Sheepy {
            acting: vec!["devdesk"],
            ..Default::default()
        };
        let steps = bring_up("0.1.23", &mut queue, &busy).await;
        assert_eq!(
            steps.iter().map(|s| s.on.as_deref()).collect::<Vec<_>>(),
            [Some("vps")]
        );
        assert!(!calls(&herdr).contains(&"machine update devdesk --json".to_string()));
        assert_eq!(queue.waiting(), ["devdesk"], "tried at the next look");
        assert!(queue.pending());
        // This computer older, an action on a machine: nothing at all.
        let herdr = stand_in("0.1.21", UPDATES, &machines, MACHINE_UPDATES);
        let mut queue = Queue::default();
        let busy = Sheepy {
            acting: vec!["devdesk"],
            ..Default::default()
        };
        assert_eq!(bring_up("0.1.23", &mut queue, &busy).await, []);
        assert_eq!(calls(&herdr), ["--version"]);
        assert!(busy.updating().is_empty());
        assert_eq!(queue.waiting(), ["this computer"]);
        assert!(queue.pending());
    }

    /// An action that began while the machine settled for its update is
    /// seen once the update is told, and holds it (decision 14): the
    /// update is told off again, and nothing is updated there.
    #[tokio::test]
    async fn an_action_begun_while_it_settled_holds_its_update() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", machines, MACHINE_UPDATES);
        let mut queue = Queue::default();
        let begins = Sheepy {
            acting_after: 1,
            ..Default::default()
        };
        assert_eq!(bring_up("0.1.23", &mut queue, &begins).await, []);
        assert!(!calls(&herdr).contains(&"machine update devdesk --json".to_string()));
        assert_eq!(
            begins.updating(),
            [
                ("devdesk".to_string(), Updating::Begins),
                ("devdesk".to_string(), Updating::CalledOff)
            ]
        );
        assert_eq!(queue.waiting(), ["devdesk"], "tried at the next look");
        // Here, the same: nothing updated anywhere.
        let herdr = stand_in("0.1.21", UPDATES, machines, MACHINE_UPDATES);
        let mut queue = Queue::default();
        let begins = Sheepy {
            acting_after: 1,
            ..Default::default()
        };
        assert_eq!(bring_up("0.1.23", &mut queue, &begins).await, []);
        assert_eq!(calls(&herdr), ["--version"]);
        assert_eq!(
            begins.updating(),
            [
                (String::new(), Updating::Begins),
                (String::new(), Updating::CalledOff)
            ]
        );
        assert_eq!(queue.waiting(), ["this computer"]);
    }

    /// An update that failed may have swapped the release in all the same
    /// (its answer lost, or past its time): its terminals are compared
    /// whatever it said. One lost stops the rollout; ones that can't be
    /// looked at stop it too, as after an update that worked.
    #[tokio::test]
    async fn a_failed_update_is_compared_all_the_same() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"a","state":"connected","version":"0.1.21"},
            {"name":"b","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let sheepy = Sheepy {
            live: [("a", vec![at("a/t1", 100)])].into(),
            ..Default::default()
        };
        let failing = r#"echo 'the line dropped' >&2; exit 9"#;
        let lost = gets(&[("a/t1", Err(("not_found", "no terminal a/t1")))]);
        let herdr = stand_in_with_get("0.1.23", &machines, failing, &lost);
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(
            steps,
            [Step {
                on: Some("a".into()),
                from: "0.1.21".into(),
                to: None,
                error: Some("the line dropped".into()),
                lost: vec!["a/t1".into()],
                unchecked: false,
            }]
        );
        assert!(calls(&herdr).contains(&"get a/t1 --json".to_string()));
        assert!(!calls(&herdr).contains(&"machine update b --json".to_string()));
        assert!(queue.halted());
        assert_eq!(
            notices(&steps)[0].text,
            "herdr-core on a lost a terminal as Sheepy tried to update it: no other machine is updated until Sheepy starts again."
        );
        // Its terminals out of reach after it: unchecked, and stopped.
        let never = r#"echo '{"error":{"kind":"unavailable","message":"still connecting to a"}}' >&2; exit 5"#;
        let herdr = stand_in_with_get("0.1.23", &machines, failing, never);
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(steps.len(), 1, "{steps:?}");
        assert!(steps[0].unchecked && steps[0].lost.is_empty());
        assert!(!calls(&herdr).contains(&"machine update b --json".to_string()));
        assert!(queue.halted());
        assert_eq!(
            notices(&steps)[0].text,
            "Couldn't update herdr-core on a: the line dropped; its terminals couldn't be checked after it (a/t1: still connecting to a): no other machine is updated until Sheepy starts again."
        );
        // One whose terminals are all there is only retried, as before.
        let kept = gets(&[(
            "a/t1",
            Ok(r#"{"address":"a/t1","created_ms":100,"state":"live"}"#),
        )]);
        let _herdr = stand_in_with_get("0.1.23", &machines, failing, &kept);
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(steps.len(), 2, "{steps:?}");
        assert!(steps.iter().all(|s| !s.stops()));
        assert!(!queue.halted() && queue.pending());
    }

    /// A machine whose picture hasn't settled (it just came back) isn't
    /// updated: what runs there can't be compared after. It's tried at the
    /// next look; this computer, unsettled, holds them all.
    #[tokio::test]
    async fn a_machine_not_settled_waits_for_the_next_look() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", machines, MACHINE_UPDATES);
        let mut queue = Queue::default();
        let away = Sheepy {
            unsettled: vec!["devdesk"],
            ..Default::default()
        };
        assert_eq!(bring_up("0.1.23", &mut queue, &away).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
        assert_eq!(queue.waiting(), ["devdesk"]);
        let herdr = stand_in("0.1.21", UPDATES, machines, MACHINE_UPDATES);
        let here = Sheepy {
            unsettled: vec![""],
            ..Default::default()
        };
        let mut queue = Queue::default();
        assert_eq!(bring_up("0.1.23", &mut queue, &here).await, []);
        assert_eq!(calls(&herdr), ["--version"]);
        assert!(queue.pending());
    }

    /// After each update, every terminal live before it is looked up by its
    /// identity: all there as they were (one ended by its own program
    /// included), it goes on to the next machine.
    #[tokio::test]
    async fn after_each_update_its_terminals_are_looked_up_by_identity() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"a","state":"connected","version":"0.1.21"},
            {"name":"b","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let get = gets(&[
            (
                "a/t1",
                Ok(r#"{"address":"a/t1","created_ms":100,"state":"live"}"#),
            ),
            (
                "a/t2",
                Ok(r#"{"address":"a/t2","created_ms":200,"state":"finished","reason":"exited"}"#),
            ),
        ]);
        let herdr = stand_in_with_get("0.1.23", &machines, MACHINE_UPDATES, &get);
        let sheepy = Sheepy {
            live: [("a", vec![at("a/t1", 100), at("a/t2", 200)])].into(),
            ..Default::default()
        };
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(
            steps
                .iter()
                .map(|s| (s.on.as_deref(), s.to.as_deref(), s.lost.len()))
                .collect::<Vec<_>>(),
            [
                (Some("a"), Some("0.1.23"), 0),
                (Some("b"), Some("0.1.23"), 0)
            ]
        );
        assert_eq!(
            calls(&herdr)[2..],
            [
                "machine update a --json",
                "machine ls --json",
                "get a/t1 --json",
                "get a/t2 --json",
                "machine update b --json",
                "machine ls --json"
            ]
        );
        assert!(!queue.pending());
    }

    /// A terminal gone, another at its address, or ended by the restart:
    /// lost. The rollout stops there, tells which, and updates nothing
    /// more, here or anywhere, until Sheepy starts again.
    #[tokio::test]
    async fn a_terminal_lost_in_an_update_stops_the_rollout() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"a","state":"connected","version":"0.1.21"},
            {"name":"b","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let get = gets(&[
            ("a/t1", Err(("not_found", "no terminal a/t1"))),
            (
                "a/t2",
                Ok(r#"{"address":"a/t2","created_ms":999,"state":"live"}"#),
            ),
            (
                "a/t3",
                Ok(
                    r#"{"address":"a/t3","created_ms":300,"state":"finished","reason":"holder_lost"}"#,
                ),
            ),
            (
                "a/t4",
                Ok(r#"{"address":"a/t4","created_ms":400,"state":"live"}"#),
            ),
        ]);
        let herdr = stand_in_with_get("0.1.23", &machines, MACHINE_UPDATES, &get);
        let sheepy = Sheepy {
            live: [(
                "a",
                vec![
                    at("a/t1", 100),
                    at("a/t2", 200),
                    at("a/t3", 300),
                    at("a/t4", 400),
                ],
            )]
            .into(),
            ..Default::default()
        };
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(
            steps,
            [Step {
                on: Some("a".into()),
                from: "0.1.21".into(),
                to: Some("0.1.23".into()),
                error: None,
                lost: vec!["a/t1".into(), "a/t2".into(), "a/t3".into()],
                unchecked: false,
            }]
        );
        assert!(
            !calls(&herdr).contains(&"machine update b --json".to_string()),
            "b wasn't updated"
        );
        assert!(queue.halted() && !queue.pending());
        assert_eq!(
            notices(&steps)[0].text,
            "herdr-core on a lost 3 terminals as it updated to 0.1.23: no other machine is updated until Sheepy starts again."
        );
        // The next look does nothing at all.
        let herdr = stand_in_with_get("0.1.21", &machines, MACHINE_UPDATES, &get);
        assert_eq!(bring_up("0.1.23", &mut queue, &sheepy).await, []);
        assert_eq!(calls(&herdr), Vec::<String>::new());
    }

    /// This computer's update that loses one of its terminals updates no
    /// machine.
    #[tokio::test]
    async fn a_terminal_lost_here_updates_no_machine() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let get = gets(&[(
            "t1",
            Ok(
                r#"{"address":"t1","created_ms":100,"state":"finished","reason":"stopped_by_restart"}"#,
            ),
        )]);
        let herdr = stand_in_with_get("0.1.21", machines, MACHINE_UPDATES, &get);
        let sheepy = Sheepy {
            live: [("", vec![at("t1", 100)])].into(),
            ..Default::default()
        };
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(steps.len(), 1, "{steps:?}");
        assert_eq!(steps[0].lost, ["t1"]);
        assert_eq!(
            calls(&herdr),
            [
                "--version",
                "update --version 0.1.23 --json",
                "--version",
                // The machines' lines are waited for before the held calls
                // go; none is updated.
                "machine ls --json",
                "get t1 --json"
            ]
        );
        assert!(queue.halted());
        assert_eq!(
            notices(&steps)[0].text,
            "herdr-core on this computer lost a terminal as it updated to 0.1.23: no other machine is updated until Sheepy starts again."
        );
    }

    /// A machine still reconnecting after its update answers once it's
    /// back: waited for. One that doesn't within the limit can't be
    /// checked, and that stops the rollout too.
    #[tokio::test]
    async fn terminals_are_looked_up_once_the_machine_is_back_or_the_rollout_stops() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"a","state":"connected","version":"0.1.21"},
            {"name":"b","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        // Still connecting at the first two looks, then there.
        let back = r#"n=$(cat "$s/gets" 2>/dev/null || echo 0); echo $((n + 1)) > "$s/gets"; if [ "$n" -lt 2 ]; then echo '{"error":{"kind":"unavailable","message":"still connecting to a","hint":"try again in a moment"}}' >&2; exit 5; fi; echo '{"address":"a/t1","created_ms":100,"state":"live"}'"#;
        let herdr = stand_in_with_get("0.1.23", &machines, MACHINE_UPDATES, back);
        let sheepy = Sheepy {
            live: [("a", vec![at("a/t1", 100)])].into(),
            ..Default::default()
        };
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(steps.len(), 2, "{steps:?}");
        assert!(steps.iter().all(|s| s.error.is_none() && s.lost.is_empty()));
        assert_eq!(
            calls(&herdr)
                .iter()
                .filter(|c| *c == "get a/t1 --json")
                .count(),
            3
        );
        // Never back.
        let never = r#"echo '{"error":{"kind":"unavailable","message":"still connecting to a","hint":"try again in a moment"}}' >&2; exit 5"#;
        let herdr = stand_in_with_get("0.1.23", &machines, MACHINE_UPDATES, never);
        let mut queue = Queue::default();
        let steps = bring_up("0.1.23", &mut queue, &sheepy).await;
        assert_eq!(
            steps,
            [Step {
                on: Some("a".into()),
                from: "0.1.21".into(),
                to: Some("0.1.23".into()),
                error: Some(
                    "its terminals couldn't be checked after it (a/t1: still connecting to a; try again in a moment)"
                        .into()
                ),
                lost: vec![],
                unchecked: true,
            }]
        );
        assert!(!calls(&herdr).contains(&"machine update b --json".to_string()));
        assert!(queue.halted());
        assert_eq!(
            notices(&steps)[0].text,
            "herdr-core on a updated to 0.1.23, but its terminals couldn't be checked after it (a/t1: still connecting to a; try again in a moment): no other machine is updated until Sheepy starts again."
        );
    }
}
