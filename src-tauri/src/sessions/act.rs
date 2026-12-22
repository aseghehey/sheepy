//! Phase 2, "Acting" (docs/design/sessions.md, "Rolling out"): with
//! `SHEEPY_RECONCILE=1`, the reconciler carries out what it decided
//! instead of only writing it down. Off, nothing here runs and the
//! reconciler only watches (watch.rs).
//!
//! Every action is written to `actions` before it runs (`action_begin`),
//! checked again against the record just before (`recheck`), and recorded
//! when it's done (`acted`) or no longer needed (`dropped`). One that
//! fails waits (`retry_at`: 2, 5, 15, 30 minutes, then hourly) and is tried
//! again; a machine that's busy ("16 execs are running already") or not
//! settled only waits, without counting as a failure. The window hears of
//! each action once, and of a failure once per error.
//!
//! An action this Sheepy found `running` from before it started (one that
//! crashed or quit part way) is finished: a move or take-over that stopped
//! the old copy starts the session again; a stop is done if still needed.
//!
//! Actions run one after another in the reconciler's pass, at most
//! `PER_PASS` a pass and one helper move per machine, so a machine never
//! sees more than one of them at once (herdr-core runs 16 commands at once).

use super::decide::{Plan, Would, fresh, live, undecided};
use super::record::{Action, By, Intent, Machine, Record, Result, Run, Session, StartedBy};
use serde::Serialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};

/// The kinds of action, as `actions.kind` names them.
pub const RESUME: &str = "resume";
pub const STOP: &str = "stop";
pub const MOVE_HELPER: &str = "move_helper";
pub const TAKE_OVER: &str = "take_over";
pub const REOPEN: &str = "reopen";
pub const CLOSE: &str = "close";
pub const CORE_UPDATE: &str = "core_update";

/// Actions a pass carries out at most.
pub const PER_PASS: usize = 4;
/// How long an action waits when its machine is busy or isn't settled.
pub const WAIT_MS: i64 = 15_000;
/// After acting on a session, how long nothing more is decided about it,
/// so the facts catch up with what was done (a resumed chat's helper
/// telling its conversation, say).
pub const HOLD_MS: i64 = 30_000;

/// Whether this Sheepy acts: only when started with `SHEEPY_RECONCILE=1`.
pub fn enabled(asked: Option<&str>) -> bool {
    asked == Some("1")
}

/// Whether the reconciler acts in this process. Never in tests, which
/// drive `act` themselves.
pub fn acting() -> bool {
    !cfg!(test) && enabled(std::env::var("SHEEPY_RECONCILE").ok().as_deref())
}

/// How long a failed action waits after its `attempts`th failure: 2, 5,
/// 15, 30 minutes, then an hour.
pub fn backoff_ms(attempts: i64) -> i64 {
    let minutes = match attempts {
        ..=1 => 2,
        2 => 5,
        3 => 15,
        4 => 30,
        _ => 60,
    };
    minutes * 60_000
}

/// herdr-core's limit of commands at once was met: try again soon, it
/// isn't the action failing.
pub fn busy(error: &str) -> bool {
    error.contains("execs are running already")
}

/// What an action does now, from the record as it is just before it runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// Start the session again where it was.
    Resume,
    /// Stop this run of it.
    Stop(Run),
    /// Move this run to the current helper.
    MoveHelper(Run),
    /// Nothing to do: it's so already.
    Done(String),
    /// Nothing to do any more: the person changed their mind, say.
    Drop(String),
    /// Not now: its machine isn't ready.
    Wait(String),
}

/// What action `kind` for session `s` does now, from its runs and its
/// machine's state (None: not known), `helper_version` the current helper.
pub fn recheck(
    kind: &str,
    s: &Session,
    runs: &[Run],
    m: Option<&Machine>,
    helper_version: i64,
    now: i64,
) -> Step {
    let Some(m) = m else {
        return Step::Wait(format!("{} isn't known yet", place(&s.machine)));
    };
    if !fresh(m, now) {
        return Step::Wait(format!("{} isn't connected and settled", place(&s.machine)));
    }
    let mine: Vec<&Run> = runs
        .iter()
        .filter(|r| r.session_id == s.id && r.machine == s.machine)
        .collect();
    if mine.iter().any(|r| undecided(r, m)) {
        return Step::Wait("how its last run ended isn't known yet".into());
    }
    let mut alive: Vec<&Run> = mine.into_iter().filter(|r| live(r, m)).collect();
    alive.sort_by_key(|r| (r.started, r.id));
    match kind {
        STOP | CLOSE => match s.intent {
            Intent::Closed => match alive.first() {
                Some(r) => Step::Stop((*r).clone()),
                None => Step::Done("it isn't running".into()),
            },
            Intent::Open if kind == CLOSE => Step::Drop("it was reopened meanwhile".into()),
            Intent::Open => match alive[1.min(alive.len())..]
                .iter()
                .find(|r| r.started_by != StartedBy::Outside)
            {
                Some(r) => Step::Stop((*r).clone()),
                None => Step::Done("one copy of it runs".into()),
            },
        },
        _ if s.intent == Intent::Closed => Step::Drop("it was closed meanwhile".into()),
        MOVE_HELPER => match alive.as_slice() {
            [] => Step::Resume,
            [r] if r.helper_version.is_some_and(|v| v < helper_version) => {
                if r.helper_key.is_some() && r.status.as_deref() == Some("idle") {
                    Step::MoveHelper((*r).clone())
                } else {
                    Step::Drop("it isn't idle: it's moved once it is".into())
                }
            }
            _ => Step::Done("it runs on the current helper".into()),
        },
        _ => {
            if alive.is_empty() {
                Step::Resume
            } else {
                Step::Done("it runs".into())
            }
        }
    }
}

fn place(machine: &str) -> String {
    if machine.is_empty() {
        "this computer".into()
    } else {
        machine.into()
    }
}

/// A session's name for the window: its title, else its folder's name.
pub fn name_of(s: &Session) -> String {
    s.title
        .clone()
        .filter(|t| !t.trim().is_empty())
        .or_else(|| s.cwd.rsplit('/').find(|p| !p.is_empty()).map(String::from))
        .unwrap_or_else(|| "a session".into())
}

/// The address of run `r`'s terminal, as herdr-core names it.
pub fn address_of(r: &Run) -> Option<String> {
    let t = r.terminal_id.as_deref()?;
    Some(if r.machine.is_empty() {
        t.to_string()
    } else {
        format!("{}/{t}", r.machine)
    })
}

/// What starts, stops and moves sessions (lib.rs, the same code the
/// window's buttons use, with its checks that a conversation isn't running
/// anywhere else on its machine).
pub trait Hands {
    /// Starts session `s` again: its new address.
    async fn resume(&self, s: &Session) -> std::result::Result<String, String>;
    /// Stops run `r` of session `s`.
    async fn stop(&self, s: &Session, r: &Run) -> std::result::Result<(), String>;
    /// Moves run `r` of session `s` to the current helper: its new address.
    async fn move_helper(&self, s: &Session, r: &Run) -> std::result::Result<String, String>;
}

/// What the window is told: once per action done, once per error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Notice {
    pub key: String,
    pub text: String,
    pub failed: bool,
    pub session_id: Option<String>,
}

/// The reconciler's own memory between passes.
#[derive(Debug, Default)]
pub struct Acting {
    /// When this Sheepy started acting: a `running` action from before is
    /// one it left part way.
    pub since: i64,
    /// Sessions acted on, until when nothing more is decided about them.
    held: HashMap<String, i64>,
    /// The error each action was last told with.
    told: HashMap<String, String>,
    /// Plans told that aren't acted on (a copy outside Sheepy, a resume
    /// only offered), while they hold.
    shown: HashSet<String>,
}

impl Acting {
    pub fn new(since: i64) -> Acting {
        Acting {
            since,
            ..Default::default()
        }
    }
}

/// What a pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Done {
    pub acted: usize,
    pub dropped: usize,
    pub waiting: usize,
}

/// Carries out the unfinished actions that are due, then `plans` (this
/// pass's), unless their machine is in `updating` (herdr-core is being
/// updated there). The window hears through `tell`.
#[allow(clippy::too_many_arguments)] // the pass's state, each one
pub async fn act<H: Hands>(
    record: &mut Record,
    plans: &[Plan],
    hands: &H,
    state: &mut Acting,
    updating: &HashSet<String>,
    helper_version: i64,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(Notice) + Send),
) -> Result<Done> {
    let mut done = Done::default();
    let mut budget = PER_PASS;
    let t = now();
    state.held.retain(|_, until| *until > t);
    // Unfinished ones first: due, or left running by a Sheepy before this one.
    let due: Vec<Action> = record
        .actions()?
        .into_iter()
        .filter(|a| a.kind != CORE_UPDATE && a.session_id.is_some())
        .filter(|a| match a.state.as_str() {
            "waiting" => a.retry_at.is_none_or(|r| r <= t),
            _ => a.started < state.since,
        })
        .collect();
    let mut moved_on: HashSet<String> = HashSet::new();
    for a in due {
        if budget == 0 {
            break;
        }
        if updating.contains(&a.machine) {
            continue;
        }
        budget -= 1;
        if a.state == "waiting" {
            record.action_again(a.id)?;
        }
        if a.kind == MOVE_HELPER {
            moved_on.insert(a.machine.clone());
        }
        carry_out(
            record,
            &a,
            hands,
            state,
            helper_version,
            now,
            tell,
            &mut done,
        )
        .await?;
    }
    // Then this pass's plans.
    for p in plans {
        let shown_key = format!("{} {:?}", p.session_id, p.would);
        let kind = match &p.would {
            Would::Stop { .. } => STOP,
            Would::Resume => RESUME,
            Would::MoveHelper { .. } => MOVE_HELPER,
            Would::Show { .. } | Would::OfferResume => {
                if state.shown.insert(shown_key) {
                    let s = record.session(&p.session_id)?;
                    let name = s.as_ref().map(name_of).unwrap_or_default();
                    let text = match p.would {
                        Would::Show { .. } => format!(
                            "A second copy of “{name}” runs on {}, started outside Sheepy: it's left running.",
                            place(&p.machine)
                        ),
                        _ => format!(
                            "“{name}” on {} was lost over 14 days ago: reopen it from Archived if you want it.",
                            place(&p.machine)
                        ),
                    };
                    tell(Notice {
                        key: format!("shown:{}", p.session_id),
                        text,
                        failed: false,
                        session_id: Some(p.session_id.clone()),
                    });
                }
                continue;
            }
        };
        if budget == 0 {
            break;
        }
        if updating.contains(&p.machine) || state.held.contains_key(&p.session_id) {
            continue;
        }
        if kind == MOVE_HELPER && !moved_on.insert(p.machine.clone()) {
            continue;
        }
        let Some(id) = record.action_begin(
            Some(&p.session_id),
            &p.machine,
            kind,
            &json!({"why": p.why}),
            By::Reconciler,
            now(),
        )?
        else {
            continue;
        };
        budget -= 1;
        let a = record
            .actions()?
            .into_iter()
            .find(|a| a.id == id)
            .expect("just written");
        carry_out(
            record,
            &a,
            hands,
            state,
            helper_version,
            now,
            tell,
            &mut done,
        )
        .await?;
    }
    let live: HashSet<String> = plans
        .iter()
        .map(|p| format!("{} {:?}", p.session_id, p.would))
        .collect();
    state.shown.retain(|k| live.contains(k));
    Ok(done)
}

/// Action `a`, checked again and done: its row finished, or waiting.
#[allow(clippy::too_many_arguments)]
async fn carry_out<H: Hands>(
    record: &mut Record,
    a: &Action,
    hands: &H,
    state: &mut Acting,
    helper_version: i64,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(Notice) + Send),
    done: &mut Done,
) -> Result<()> {
    let sid = a.session_id.clone().unwrap_or_default();
    let Some(s) = record.session(&sid)? else {
        record.action_finished(
            a.id,
            "dropped",
            &json!({"why": "no such session"}),
            By::Reconciler,
            now(),
        )?;
        done.dropped += 1;
        return Ok(());
    };
    let machines = record.machines()?;
    let m = machines.iter().find(|m| m.name == s.machine);
    let step = recheck(&a.kind, &s, &record.runs()?, m, helper_version, now());
    let name = name_of(&s);
    let at = place(&s.machine);
    let (verb, did) = match a.kind.as_str() {
        STOP if s.intent == Intent::Closed => {
            ("stop", format!("Stopped “{name}” on {at}: it's closed"))
        }
        STOP => ("stop", format!("Stopped a second copy of “{name}” on {at}")),
        CLOSE => ("close", format!("Closed “{name}” on {at}")),
        MOVE_HELPER => (
            "move",
            format!("Moved “{name}” on {at} to Sheepy's current helper"),
        ),
        TAKE_OVER => ("bring in", format!("Brought “{name}” on {at} into Sheepy")),
        REOPEN => ("reopen", format!("Reopened “{name}” on {at}")),
        _ => ("reopen", format!("Reopened “{name}” on {at}: it was lost")),
    };
    let outcome: std::result::Result<Option<String>, String> = match &step {
        Step::Done(why) => {
            record.action_finished(
                a.id,
                "acted",
                &json!({"why": why, "already": true}),
                By::Reconciler,
                now(),
            )?;
            done.acted += 1;
            state.told.remove(&a.id.to_string());
            return Ok(());
        }
        Step::Drop(why) => {
            record.action_finished(a.id, "dropped", &json!({"why": why}), By::Reconciler, now())?;
            done.dropped += 1;
            state.told.remove(&a.id.to_string());
            return Ok(());
        }
        Step::Wait(why) => {
            record.action_failed(a.id, why, now() + WAIT_MS, false, now())?;
            done.waiting += 1;
            return Ok(());
        }
        Step::Resume => hands.resume(&s).await.map(Some),
        Step::Stop(r) => hands.stop(&s, r).await.map(|()| None),
        Step::MoveHelper(r) => hands.move_helper(&s, r).await.map(Some),
    };
    let key = a.id.to_string();
    match outcome {
        Ok(address) => {
            record.action_finished(
                a.id,
                "acted",
                &json!({"step": format!("{step:?}").split('(').next(), "address": address}),
                By::Reconciler,
                now(),
            )?;
            done.acted += 1;
            state.told.remove(&key);
            state.held.insert(sid.clone(), now() + HOLD_MS);
            tell(Notice {
                key: format!("action:{key}"),
                text: format!("{did}."),
                failed: false,
                session_id: Some(sid),
            });
        }
        Err(e) if e.starts_with("It's open in Sheepy already") => {
            record.action_finished(
                a.id,
                "acted",
                &json!({"why": e, "already": true}),
                By::Reconciler,
                now(),
            )?;
            done.acted += 1;
            state.held.insert(sid, now() + HOLD_MS);
        }
        Err(e) if busy(&e) => {
            record.action_failed(a.id, &e, now() + WAIT_MS, false, now())?;
            done.waiting += 1;
        }
        Err(e) => {
            let retry = now() + backoff_ms(a.attempts + 1);
            record.action_failed(a.id, &e, retry, true, now())?;
            done.waiting += 1;
            if state.told.get(&key) != Some(&e) {
                state.told.insert(key.clone(), e.clone());
                tell(Notice {
                    key: format!("action:{key}"),
                    text: format!(
                        "Couldn't {verb} “{name}” on {at}: {e} Sheepy tries again in {} minutes.",
                        backoff_ms(a.attempts + 1) / 60_000
                    ),
                    failed: true,
                    session_id: Some(sid),
                });
            }
        }
    }
    Ok(())
}

/// Session `s`'s action of the person's (closing, reopening, bringing in):
/// written down while it runs, so the reconciler leaves the session alone
/// meanwhile and finishes it if this Sheepy ends part way. None when
/// another action of it is unfinished (it goes on without a row of its
/// own; the reconciler's next pass sees what came of both).
pub fn person_begin(record: &mut Record, s: &Session, kind: &str, now: i64) -> Option<i64> {
    record
        .action_begin(Some(&s.id), &s.machine, kind, &json!({}), By::Person, now)
        .ok()
        .flatten()
}

/// The person's action `id` ended: done, or failed with `error`. A
/// failure that left the session stopped (`stopped`: a take-over that
/// ended the copy it took from) waits for the reconciler to start it
/// again; any other is the person's to try again, and dropped.
pub fn person_end(
    record: &mut Record,
    id: Option<i64>,
    result: std::result::Result<(), &str>,
    stopped: bool,
    now: i64,
) {
    let Some(id) = id else { return };
    let r = match result {
        Ok(()) => record.action_finished(id, "acted", &json!({}), By::Person, now),
        Err(e) if stopped => record.action_failed(id, e, now + WAIT_MS, true, now),
        Err(e) => record.action_finished(id, "dropped", &json!({"error": e}), By::Person, now),
    };
    if let Err(e) = r {
        log::warn!("the session record: {e}");
    }
}

/// The session a conversation is (`agent`'s `agent_session_id` on
/// `machine`), made when the record doesn't have it yet, and wanted
/// `intent` by the person for `why`. Its row, as it is now.
#[allow(clippy::too_many_arguments)]
pub fn person_wants(
    record: &mut Record,
    machine: &str,
    agent: &str,
    agent_session_id: &str,
    cwd: &str,
    title: Option<&str>,
    intent: Intent,
    why: &str,
    now: i64,
) -> Result<Session> {
    let s = match record.find(agent, machine, agent_session_id)? {
        Some(s) => s,
        None => {
            let id = record.create(
                &super::record::NewSession {
                    agent: agent.into(),
                    machine: machine.into(),
                    cwd: cwd.into(),
                    agent_session_id: Some(agent_session_id.into()),
                    closed: intent == Intent::Closed,
                    title: title.map(String::from),
                    ..Default::default()
                },
                By::Person,
                now,
            )?;
            return Ok(record.session(&id)?.expect("just made"));
        }
    };
    set_intent(record, s, intent, why, now)
}

/// The session whose live run is in terminal `address`, wanted `intent`
/// by the person: None when no session's run is there.
pub fn person_wants_at(
    record: &mut Record,
    address: &str,
    intent: Intent,
    why: &str,
    now: i64,
) -> Result<Option<Session>> {
    let machine = crate::hc::machine_of(address).unwrap_or("");
    let terminal = address.rsplit('/').next().unwrap_or(address);
    let Some(run) = record.runs()?.into_iter().find(|r| {
        r.ended.is_none() && r.machine == machine && r.terminal_id.as_deref() == Some(terminal)
    }) else {
        return Ok(None);
    };
    let Some(s) = record.session(&run.session_id)? else {
        return Ok(None);
    };
    set_intent(record, s, intent, why, now).map(Some)
}

fn set_intent(
    record: &mut Record,
    s: Session,
    intent: Intent,
    why: &str,
    now: i64,
) -> Result<Session> {
    if s.intent == intent {
        return Ok(s);
    }
    let mut rev = s.rev;
    // Changed since it was read (the observer or the migration wrote it):
    // read again and try once more.
    for _ in 0..3 {
        match record.set_intent(&s.id, rev, intent, why, By::Person, now) {
            Ok(_) => break,
            Err(super::record::Error::Conflict { rev: at }) => rev = at,
            Err(e) => return Err(e),
        }
    }
    Ok(record.session(&s.id)?.unwrap_or(s))
}

#[cfg(test)]
mod tests;
