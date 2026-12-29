//! The reconciler's hands (docs/design/sessions-plan.md, decisions 3, 4,
//! 10–13): what decide.rs plans for a machine, carried out one at a time.
//!
//! Every action reads again, just before it acts, exactly what it depends
//! on (`Hands::get`: that terminal, still the one planned on by its
//! `created_ms`), and is dropped when that's no longer so. One of more
//! than one step (a stop, a retry, a helper move, the person's close and
//! reopen) is written to the journal (`actions`) before it starts, each
//! step as it's done, and finished when it's over: one left part way, its
//! Sheepy gone, is finished by the next (`unfinished`). One that fails
//! waits and is tried again (`backoff_ms`); a machine that's busy ("16
//! execs are running already") only waits, and that isn't a failure.
//!
//! herdr-core recovers a lost kept terminal itself: nothing here starts one
//! it's recovering. Only `Retry` (a helper that failed) and the person's
//! reopen start a conversation, and `Hands::start` refuses one that runs
//! anywhere on its machine already (the machine-wide copy check).

use super::decide::{self, Plan};
use super::record::{Action, Archived, By, Fork, Record, Result};
use super::view::{self, CONVERSATION_LABEL, Session};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

/// The kinds of action, as `actions.kind` names them.
pub const STOP_COPY: &str = "stop_copy";
pub const RETRY: &str = "retry";
pub const MOVE_HELPER: &str = "move_helper";
/// A helper's terminal that came back as a shell: ended, then archived.
pub const ARCHIVE: &str = "archive";
pub const CLOSE: &str = "close";
pub const REOPEN: &str = "reopen";
pub const TAKE_OVER: &str = "take_over";
/// Open in terminal: the chat's helper stopped, then the conversation goes
/// on in a terminal of its own (lib.rs `agent_to_terminal`).
pub const TO_TERMINAL: &str = "to_terminal";
pub const CORE_UPDATE: &str = "core_update";

/// The step of a person's action once they were told Sheepy can't tell
/// how it went (its machine didn't answer): herdr-core's answer then
/// decides. A close is finished if its terminal ended, else dropped, the
/// session left running; a start (a reopen, a take-over, a restart) is
/// done if the conversation runs, else dropped, nothing started.
pub const UNSURE: &str = "unsure";

/// Actions one pass on a machine carries out at most.
pub const PER_PASS: usize = 4;
/// How long an action waits when its machine is busy.
pub const WAIT_MS: i64 = 15_000;
/// After acting on a conversation, how long nothing more is planned for it,
/// so herdr-core's picture catches up with what was done.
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

/// What it takes to start a conversation again, as the journal keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Conversation {
    /// `""`: this computer.
    pub machine: String,
    pub agent: String,
    pub agent_session_id: String,
    pub cwd: String,
    pub title: Option<String>,
    pub grp: Option<String>,
}

impl Conversation {
    /// Session `s`'s, once it has a conversation.
    pub fn of(s: &Session) -> Option<Conversation> {
        Some(Conversation {
            machine: s.machine.clone(),
            agent: s.agent.clone(),
            agent_session_id: s.agent_session_id.clone()?,
            cwd: s.cwd.clone(),
            title: s.title.clone(),
            grp: s.grp.clone(),
        })
    }

    /// Its archive row: `closed` by the person, else ended, as `why` says.
    pub fn archived(&self, closed: bool, why: &str, at: i64) -> Archived {
        Archived {
            machine: self.machine.clone(),
            agent: self.agent.clone(),
            agent_session_id: self.agent_session_id.clone(),
            cwd: self.cwd.clone(),
            title: self.title.clone(),
            grp: self.grp.clone(),
            closed,
            why: why.into(),
            ended: at,
        }
    }

    /// Its name for people (view.rs `name_of`), when it has one.
    pub fn named(&self) -> Option<String> {
        view::name_of(self.title.as_deref(), &self.cwd)
    }
}

/// How a notice calls conversation `c`: its name in quotes, else "a
/// session", unquoted, as it isn't a name.
pub fn called(c: Option<&Conversation>) -> String {
    c.and_then(Conversation::named)
        .map_or_else(|| "a session".into(), |n| format!("“{n}”"))
}

/// Where a conversation runs on its machine (`Hands::runs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Runs {
    /// Nothing runs it there. A chat readied for a move of it that hasn't
    /// begun runs nothing of it: a start (`Hands::start`) begins that one.
    Nowhere,
    /// In one of Sheepy's terminals there.
    InSheepy,
    /// Outside Sheepy there: an agent started in another terminal or app.
    Outside,
}

/// What starts, ends and moves sessions (lib.rs: the window's own
/// commands, with their checks that a conversation runs nowhere else on
/// its machine).
pub trait Hands {
    /// Terminal `address`'s record as herdr-core has it now; None when it
    /// has none.
    async fn get(&self, address: &str) -> std::result::Result<Option<Value>, String>;
    /// Sets labels (`key`, `value`) on terminal `address`.
    async fn label(
        &self,
        address: &str,
        pairs: &[(String, String)],
    ) -> std::result::Result<(), String>;
    /// Ends live terminal `address` for good (herdr-core won't bring it
    /// back): confirmed finished, or gone.
    async fn end(&self, address: &str) -> std::result::Result<(), String>;
    /// Removes finished terminal `address` (one that's gone counts).
    async fn remove(&self, address: &str) -> std::result::Result<(), String>;
    /// Starts conversation `c` again in Sheepy's chat on its machine, in its
    /// folder, with its labels: the new terminal's address. Refused when it
    /// runs anywhere there already ("It's open in Sheepy already").
    async fn start(&self, c: &Conversation) -> std::result::Result<String, String>;
    /// Starts conversation `c` again in a terminal of its own on its
    /// machine (its agent's own screen, no helper), in its folder and
    /// group: the new terminal's address. It looks for no copy: `runs`
    /// does.
    async fn start_in_terminal(&self, c: &Conversation) -> std::result::Result<String, String>;
    /// Where conversation `c` runs on its machine now, if anywhere there
    /// (the machine-wide copy check `start` makes).
    async fn runs(&self, c: &Conversation) -> std::result::Result<Runs, String>;
    /// Helper `key`'s state on `machine` now (None: it has none).
    async fn helper(&self, machine: &str, key: &str) -> std::result::Result<Option<Value>, String>;
    /// Moves live session `s` to the current helper: its new address.
    async fn move_helper(&self, s: &Session) -> std::result::Result<String, String>;
}

/// What the window is told: once per action done, once per error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct Notice {
    pub key: String,
    pub text: String,
    pub failed: bool,
    /// The conversation it's about: what its Resume needs (its id is never
    /// shown).
    pub conversation: Option<Conversation>,
    pub machine: String,
    /// It can be resumed from the notice (an end).
    pub resume: bool,
}

/// Who runs an action: a Sheepy process, as long as it lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Owner {
    pub pid: u32,
    /// When that process began acting (a pid can be used again).
    pub since: i64,
}

/// When this process first acted: with its pid, who owns its actions (a
/// pid can be used again by a later process).
fn since() -> i64 {
    static SINCE: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *SINCE.get_or_init(super::record::now_ms)
}

impl Owner {
    /// This process.
    pub fn me() -> Owner {
        Owner {
            pid: std::process::id(),
            since: since(),
        }
    }

    /// The owner action `a`'s detail names, if any.
    pub fn of(a: &Action) -> Option<Owner> {
        serde_json::from_value(a.detail["owner"].clone()).ok()
    }
}

/// Whether process `pid` runs.
pub fn alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 sends nothing; it asks whether the process is there.
    let r = unsafe { libc::kill(pid, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Whether running action `a` was left part way: the Sheepy that runs it
/// is gone (its process ended, or its pid is a later process's: this one's,
/// or one that began after that Sheepy acted, as after the Mac restarted,
/// when any program may have that pid).
pub fn left(a: &Action) -> bool {
    match Owner::of(a) {
        None => true,
        Some(o) if o == Owner::me() => false,
        Some(o) => {
            o.pid == std::process::id()
                || !alive(o.pid)
                || began_ms(o.pid).is_some_and(|b| b > o.since + BEGAN_SLACK_MS)
        }
    }
}

/// How much later than a Sheepy first acted (`Owner::since`) its process
/// may seem to have begun, and still be it: ps tells a process's age in
/// whole seconds, cut short, so the start it gives may be up to a second
/// late, and the clock is read again after ps answers.
const BEGAN_SLACK_MS: i64 = 2000;

/// When process `pid` began (ms since the epoch), from its age as ps tells
/// it (`etime`, on Linux and macOS alike); None when ps can't say.
fn began_ms(pid: u32) -> Option<i64> {
    let out = crate::hc::local_std_command("ps")
        .args(["-o", "etime=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let age = etime_secs(String::from_utf8_lossy(&out.stdout).trim())?;
    Some(super::record::now_ms() - age * 1000)
}

/// ps's `etime`, `[[dd-]hh:]mm:ss`, in seconds.
fn etime_secs(t: &str) -> Option<i64> {
    let (days, rest) = match t.split_once('-') {
        Some((d, r)) => (d.parse::<i64>().ok()?, r),
        None => (0, t),
    };
    let parts: Vec<i64> = rest
        .split(':')
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    let (h, m, sec) = match parts[..] {
        [m, s] => (0, m, s),
        [h, m, s] => (h, m, s),
        _ => return None,
    };
    Some(((days * 24 + h) * 60 + m) * 60 + sec)
}

/// Whether action `a` is one to carry out now: left part way, or waiting
/// and due.
pub fn due(a: &Action, now: i64) -> bool {
    match a.state.as_str() {
        "waiting" => a.retry_at.is_none_or(|r| r <= now),
        _ => left(a),
    }
}

/// The reconciler's own memory between passes on a machine.
#[derive(Debug, Default)]
pub struct Acting {
    /// Conversations acted on, until when nothing more is planned for them.
    held: HashMap<String, i64>,
    /// The error each action was last told with.
    told: HashMap<String, String>,
}

/// What a pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Done {
    pub acted: usize,
    pub dropped: usize,
    pub waiting: usize,
}

/// What became of one action.
enum Outcome {
    /// Done: the event's detail.
    Acted(Value),
    /// No longer needed, as `why` says.
    Dropped(String),
    /// Not now: tried again after `WAIT_MS` (busy, or not settled).
    Wait(String),
    /// It failed: tried again later, the window told.
    Failed(String),
}

/// Whether record `t` (herdr-core's, read again) is still the terminal
/// planned on, created at `created_ms`.
pub fn same(t: &Value, created_ms: Option<i64>) -> bool {
    created_ms.is_none_or(|c| t["created_ms"].as_i64() == Some(c))
}

fn live(t: &Value) -> bool {
    t["state"] == "live"
}

/// The conversation terminal record `t` runs, as its labels and command
/// line say.
fn conversation_in(t: &Value) -> Option<String> {
    view::session_of(t, &view::Helpers::new()).and_then(|s| s.agent_session_id)
}

/// Carries out, on machine `machine`, the journal's unfinished actions
/// there that are due (a Sheepy that's gone left them part way, or they
/// failed and wait), then this pass's `plans`, at most `PER_PASS`.
/// `picture` and `helpers`: what the plans were made from. The window
/// hears through `tell`.
#[allow(clippy::too_many_arguments)] // a pass's state, each one
pub async fn act<H: Hands>(
    record: &mut Record,
    machine: &str,
    plans: &[Plan],
    picture: &view::Picture,
    helpers: &view::Helpers,
    hands: &H,
    state: &mut Acting,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(Notice) + Send),
) -> Result<Done> {
    let mut done = Done::default();
    let mut budget = PER_PASS;
    let t = now();
    state.held.retain(|_, until| *until > t);
    let due: Vec<Action> = record
        .actions()?
        .into_iter()
        .filter(|a| a.machine == machine && a.kind != CORE_UPDATE)
        .filter(|a| due(a, t))
        .collect();
    for a in due {
        if budget == 0 {
            return Ok(done);
        }
        budget -= 1;
        if a.state == "waiting" {
            record.action_again(a.id)?;
        }
        let outcome = finish(record, &a, hands, now).await;
        settle(record, &a, outcome, state, now, tell, &mut done)?;
    }
    for p in plans {
        if budget == 0 {
            break;
        }
        // The session in the plan's terminal, as decide saw it.
        let s = p
            .address()
            .and_then(|at| picture.terminals.get(at))
            .and_then(|t| view::session_of(t, helpers));
        let s = s.as_ref();
        let key = match (p, s) {
            (Plan::Tidy { conversation, .. }, _) => conversation.clone(),
            (_, Some(s)) => s.name_key(),
            (_, None) => p.address().unwrap_or_default().to_string(),
        };
        if state.held.contains_key(&key) {
            continue;
        }
        budget -= 1;
        if let Some((a, outcome)) = carry_out(record, machine, p, s, &key, hands, now, tell).await?
        {
            settle(record, &a, outcome, state, now, tell, &mut done)?;
        }
        state.held.insert(key, now() + HOLD_MS);
    }
    Ok(done)
}

/// Writes down what became of action `a`.
fn settle(
    record: &mut Record,
    a: &Action,
    outcome: Outcome,
    state: &mut Acting,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(Notice) + Send),
    done: &mut Done,
) -> Result<()> {
    let key = a.id.to_string();
    let by = if matches!(a.kind.as_str(), CLOSE | REOPEN | TAKE_OVER | TO_TERMINAL) {
        By::Person
    } else {
        By::Reconciler
    };
    match outcome {
        Outcome::Acted(detail) => {
            record.action_finished(a.id, "acted", &detail, by, now())?;
            state.told.remove(&key);
            done.acted += 1;
        }
        Outcome::Dropped(why) => {
            record.action_finished(a.id, "dropped", &json!({ "why": why }), by, now())?;
            state.told.remove(&key);
            done.dropped += 1;
        }
        Outcome::Wait(why) => {
            record.action_failed(a.id, &why, now() + WAIT_MS, true, now())?;
            done.waiting += 1;
        }
        Outcome::Failed(e) => {
            let attempts = a.attempts + 1;
            record.action_failed(a.id, &e, now() + backoff_ms(attempts), false, now())?;
            done.waiting += 1;
            if state.told.get(&key) != Some(&e) {
                state.told.insert(key.clone(), e.clone());
                let c = conversation_of(a);
                let name = called(c.as_ref());
                tell(Notice {
                    key: format!("action:{key}"),
                    text: format!(
                        "Couldn't {} on {}: {} Sheepy tries again in {} minutes.",
                        what_it_does(&a.kind, &name),
                        decide::place(&a.machine),
                        sentence(&e),
                        backoff_ms(attempts) / 60_000
                    ),
                    failed: true,
                    conversation: c,
                    machine: a.machine.clone(),
                    resume: false,
                });
            }
        }
    }
    Ok(())
}

/// What an action of `kind` does to the conversation `name` calls
/// (`called`), as "Couldn't …" says it (src/lib/reconciler.js says the
/// same).
fn what_it_does(kind: &str, name: &str) -> String {
    match kind {
        STOP_COPY => format!("stop a second copy of {name}"),
        RETRY => format!("start {name} again"),
        MOVE_HELPER => format!("move {name}"),
        ARCHIVE => format!("end {name}"),
        CLOSE => format!("close {name}"),
        REOPEN => format!("reopen {name}"),
        TAKE_OVER => format!("bring in {name}"),
        TO_TERMINAL => format!("move {name} to a terminal"),
        _ => format!("act on {name}"),
    }
}

/// `text` as a sentence of its own: a capital first, a full stop last.
fn sentence(text: &str) -> String {
    let text = text.trim();
    let mut chars = text.chars();
    let mut s: String = chars
        .next()
        .map(|c| c.to_uppercase().chain(chars).collect())
        .unwrap_or_default();
    if !s.ends_with(['.', '!', '?']) {
        s.push('.');
    }
    s
}

/// The conversation an action's detail names.
pub fn conversation_of(a: &Action) -> Option<Conversation> {
    serde_json::from_value(a.detail["conversation"].clone()).ok()
}

/// The journal's detail of an action on session `s` (in `address`,
/// created at `created_ms`), owned by this Sheepy.
pub fn detail(
    owner: Owner,
    address: Option<&str>,
    created_ms: Option<i64>,
    conversation: Option<&Conversation>,
) -> Value {
    json!({
        "owner": owner,
        "address": address,
        "created_ms": created_ms,
        "conversation": conversation,
    })
}

/// Plan `p` for session `s` (named `key` in the journal), carried out: the
/// journal row it was written as, with its outcome; None when it took no
/// row (a step of one: a label, a fork's link, an archive row, a tidy).
#[allow(clippy::too_many_arguments)] // a plan and its pass's state
async fn carry_out<H: Hands>(
    record: &mut Record,
    machine: &str,
    p: &Plan,
    s: Option<&Session>,
    key: &str,
    hands: &H,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(Notice) + Send),
) -> Result<Option<(Action, Outcome)>> {
    let journal = |record: &mut Record, kind: &str, address: &str, created_ms, more: Value| {
        let c = s.and_then(Conversation::of);
        let mut d = detail(Owner::me(), Some(address), created_ms, c.as_ref());
        if let (Some(d), Some(more)) = (d.as_object_mut(), more.as_object()) {
            d.extend(more.clone());
        }
        let id = record.action_begin(Some(key), machine, kind, &d, By::Reconciler, now())?;
        Ok::<_, super::record::Error>(match id {
            Some(id) => record.actions()?.into_iter().find(|a| a.id == id),
            None => None,
        })
    };
    match p {
        Plan::Label {
            address,
            created_ms,
            conversation,
            before,
        } => {
            match hands.get(address).await {
                Ok(Some(t))
                    if same(&t, *created_ms)
                        && live(&t)
                        && t["labels"][CONVERSATION_LABEL].as_str() == before.as_deref() =>
                {
                    // The label Sheepy wrote before goes with it: one says.
                    let mut pairs = vec![(CONVERSATION_LABEL.to_string(), conversation.clone())];
                    if t["labels"][view::OLD_CONVERSATION_LABEL].is_string() {
                        pairs.push((view::OLD_CONVERSATION_LABEL.to_string(), String::new()));
                    }
                    match hands.label(address, &pairs).await {
                        Ok(()) => record.note(
                            Some(conversation),
                            machine,
                            "labelled",
                            &json!({"address": address, "before": before}),
                            By::Reconciler,
                            now(),
                        )?,
                        Err(e) => log::info!("labelling {address}: {e}"),
                    }
                }
                Ok(_) => {}
                Err(e) => log::info!("{address} couldn't be read again: {e}"),
            }
            Ok(None)
        }
        Plan::Fork { address, fork } => {
            if let Ok(Some(t)) = hands.get(address).await
                && t["labels"][view::FORKED_FROM_LABEL].as_str() == Some(fork.parent.as_str())
                && conversation_in(&t).is_none_or(|c| c == fork.child)
            {
                let f = Fork {
                    machine: fork.machine.clone(),
                    agent: fork.agent.clone(),
                    agent_session_id: fork.child.clone(),
                    parent: fork.parent.clone(),
                    at: fork.at.clone(),
                    made: now(),
                };
                if let Err(e) = record.fork_put(&f, By::Reconciler, now()) {
                    log::warn!("a fork's link: {e}");
                }
            }
            Ok(None)
        }
        Plan::LabelFork {
            address,
            created_ms,
            parent,
            at,
        } => {
            match hands.get(address).await {
                Ok(Some(t))
                    if same(&t, *created_ms)
                        && live(&t)
                        && t["labels"][view::FORKED_FROM_LABEL]
                            .as_str()
                            .is_none_or(str::is_empty) =>
                {
                    let mut pairs = vec![(view::FORKED_FROM_LABEL.to_string(), parent.clone())];
                    if let Some(at) = at {
                        pairs.push((view::FORKED_AT_LABEL.to_string(), at.clone()));
                    }
                    match hands.label(address, &pairs).await {
                        Ok(()) => record.note(
                            conversation_in(&t).as_deref(),
                            machine,
                            "labelled_fork",
                            &json!({"address": address, "parent": parent, "at": at}),
                            By::Reconciler,
                            now(),
                        )?,
                        Err(e) => log::info!("labelling {address}'s fork link: {e}"),
                    }
                }
                Ok(_) => {}
                Err(e) => log::info!("{address} couldn't be read again: {e}"),
            }
            Ok(None)
        }
        Plan::Archive {
            address,
            created_ms,
            why,
            stop,
        } => {
            let Some(s) = s else { return Ok(None) };
            let Some(c) = Conversation::of(s) else {
                return Ok(None);
            };
            if *stop {
                let Some(a) = journal(record, ARCHIVE, address, *created_ms, json!({"why": why}))?
                else {
                    return Ok(None);
                };
                let outcome = end_then_archive(record, &a, hands, &c, why, now, tell).await;
                return Ok(Some((a, outcome)));
            }
            match hands.get(address).await {
                // Live again (a resume beat this), or another terminal now.
                Ok(Some(t)) if live(&t) || !same(&t, *created_ms) => return Ok(None),
                Ok(_) => {}
                Err(e) => {
                    log::info!("{address} couldn't be read again: {e}");
                    return Ok(None);
                }
            }
            // The conversation runs again elsewhere on its machine (the
            // person resumed it, and the picture hasn't its new terminal
            // yet): it didn't end, so nothing is archived or told; the
            // finished terminal goes once the picture shows the new one
            // (`Plan::Tidy`).
            match hands.runs(&c).await {
                Ok(Runs::Nowhere) => {}
                Ok(_) => return Ok(None),
                Err(e) => {
                    log::info!("whether {address}'s conversation runs couldn't be read: {e}");
                    return Ok(None);
                }
            }
            let at = match &s.now {
                view::Now::Ended { at, .. } if *at > 0 => *at,
                _ => now(),
            };
            record.archive_put(&c.archived(false, why, at), By::Reconciler, now())?;
            tell(ended_notice(&c, why));
            Ok(None)
        }
        Plan::Retry {
            address,
            created_ms,
            attempt,
            stop,
        } => {
            let Some(a) = journal(
                record,
                RETRY,
                address,
                *created_ms,
                json!({"attempt": attempt, "stop": stop}),
            )?
            else {
                return Ok(None);
            };
            let outcome = match hands.get(address).await {
                Ok(Some(t)) if same(&t, *created_ms) && (*stop || !live(&t)) => {
                    match conversation_of(&a) {
                        None => Outcome::Dropped("it has no conversation to go on with".into()),
                        Some(c) => {
                            if let Err(o) = end_shell(hands, address, &t).await {
                                return Ok(Some((a, o)));
                            }
                            let r = hands.start(&c).await;
                            // herdr-core busy, or a helper nothing shows
                            // holds it: nothing started, so it isn't one of
                            // the tries (decision 20).
                            let was_busy = r.as_ref().is_err_and(|e| busy(e) || held_unseen(e));
                            // `stop`: its shell was ended first, so the
                            // next pass knows that end for Sheepy's own,
                            // busy or not.
                            if *stop || !was_busy {
                                record.note(
                                    Some(&c.agent_session_id),
                                    machine,
                                    "retried",
                                    &json!({"attempt": attempt, "from": address,
                                        "created_ms": created_ms, "stop": stop, "to": r,
                                        "busy": was_busy}),
                                    By::Reconciler,
                                    now(),
                                )?;
                            }
                            match r {
                                Ok(to) => Outcome::Acted(json!({"from": address, "to": to})),
                                // Held by a helper nothing shows: not open
                                // to the person; waits until it's ended.
                                Err(e) if held_unseen(&e) => Outcome::Wait(e),
                                Err(e) if open_already(&e) => Outcome::Acted(json!({"already": e})),
                                Err(e) if busy(&e) => Outcome::Wait(e),
                                // Counted (`retried`): the next pass tries again
                                // or, after `RETRIES`, archives it and tells.
                                Err(e) => Outcome::Dropped(format!("it didn't start: {e}")),
                            }
                        }
                    }
                }
                Ok(_) => Outcome::Dropped("its terminal isn't the one that failed".into()),
                Err(e) => Outcome::Wait(e),
            };
            Ok(Some((a, outcome)))
        }
        Plan::Tidy {
            agent,
            conversation,
            live: running,
            archived,
            finished,
            ..
        } => {
            // Only while it still runs where it was seen.
            match hands.get(running).await {
                Ok(Some(t)) if live(&t) && conversation_in(&t).as_deref() == Some(conversation) => {
                }
                _ => return Ok(None),
            }
            if *archived {
                record.archive_remove(
                    machine,
                    agent,
                    conversation,
                    "it runs again",
                    By::Reconciler,
                    now(),
                )?;
            }
            for old in finished {
                match hands.get(old).await {
                    Ok(Some(t))
                        if !live(&t) && conversation_in(&t).as_deref() == Some(conversation) =>
                    {
                        if let Err(e) = hands.remove(old).await {
                            log::info!("removing {old}: {e}");
                        }
                    }
                    _ => {}
                }
            }
            Ok(None)
        }
        Plan::StopCopy {
            address,
            created_ms,
            keep,
        } => {
            let Some(a) = journal(
                record,
                STOP_COPY,
                address,
                *created_ms,
                json!({"keep": keep}),
            )?
            else {
                return Ok(None);
            };
            let outcome = stop_copy(&a, hands, address, *created_ms, keep).await;
            if let Outcome::Acted(_) = &outcome {
                let c = conversation_of(&a);
                tell(Notice {
                    key: format!("action:{}", a.id),
                    text: format!(
                        "Stopped a second copy of {} on {}: one copy runs.",
                        called(c.as_ref()),
                        decide::place(machine)
                    ),
                    failed: false,
                    conversation: c,
                    machine: machine.into(),
                    resume: false,
                });
            }
            Ok(Some((a, outcome)))
        }
        Plan::MoveHelper {
            address,
            created_ms,
        } => {
            let Some(s) = s else { return Ok(None) };
            let Some(a) = journal(record, MOVE_HELPER, address, *created_ms, json!({}))? else {
                return Ok(None);
            };
            let outcome = move_helper(hands, s, address, *created_ms).await;
            Ok(Some((a, outcome)))
        }
    }
}

fn open_already(e: &str) -> bool {
    e.starts_with("It's open in Sheepy already")
}

/// Whether a start was refused as a helper nothing shows holds the
/// session (`unseen_error`): open nowhere the person can see.
fn held_unseen(e: &str) -> bool {
    e.starts_with(crate::HELD_UNSEEN)
}

/// The notice of a final end that wasn't a close.
pub fn ended_notice(c: &Conversation, why: &str) -> Notice {
    Notice {
        key: format!("ended:{}:{}", c.machine, c.agent_session_id),
        text: sentence(&format!(
            "{} ended on {} ({why}). Sheepy no longer runs it.",
            called(Some(c)),
            decide::place(&c.machine)
        )),
        failed: true,
        conversation: Some(c.clone()),
        machine: c.machine.clone(),
        resume: true,
    }
}

async fn stop_copy<H: Hands>(
    a: &Action,
    hands: &H,
    address: &str,
    created_ms: Option<i64>,
    keep: &str,
) -> Outcome {
    let c = conversation_of(a).map(|c| c.agent_session_id);
    // The copy that stays must still run it, or this one is the only one.
    match hands.get(keep).await {
        Ok(Some(t)) if live(&t) && conversation_in(&t) == c => {}
        Ok(_) => return Outcome::Dropped("the other copy no longer runs it".into()),
        Err(e) => return Outcome::Wait(e),
    }
    match hands.get(address).await {
        Ok(Some(t)) if same(&t, created_ms) && live(&t) && conversation_in(&t) == c => {}
        Ok(_) => return Outcome::Dropped("this copy no longer runs".into()),
        Err(e) => return Outcome::Wait(e),
    }
    if let Err(e) = hands.end(address).await {
        return if busy(&e) {
            Outcome::Wait(e)
        } else {
            Outcome::Failed(e)
        };
    }
    if let Err(e) = hands.remove(address).await {
        log::info!("removing {address}: {e}");
    }
    Outcome::Acted(json!({"stopped": address, "kept": keep}))
}

async fn move_helper<H: Hands>(
    hands: &H,
    s: &Session,
    address: &str,
    created_ms: Option<i64>,
) -> Outcome {
    match hands.get(address).await {
        Ok(Some(t)) if same(&t, created_ms) && live(&t) => {}
        Ok(_) => return Outcome::Dropped("it no longer runs there".into()),
        Err(e) => return Outcome::Wait(e),
    }
    if let Some(key) = &s.helper_key {
        match hands.helper(&s.machine, key).await {
            Ok(Some(h)) if h["state"] == "idle" => {}
            Ok(_) => return Outcome::Dropped("it isn't idle: it's moved once it is".into()),
            Err(e) => return Outcome::Wait(e),
        }
    }
    match hands.move_helper(s).await {
        Ok(to) => Outcome::Acted(json!({"from": address, "to": to})),
        Err(e) if busy(&e) => Outcome::Wait(e),
        // If the old helper stopped, the next try finds it ended and
        // starts the conversation (`finish`).
        Err(e) => Outcome::Failed(e),
    }
}

/// A helper's terminal that came back as a shell: ended, archived and
/// told, then removed, so what's shown is the archive's why, not the
/// kill's.
async fn end_then_archive<H: Hands>(
    record: &mut Record,
    a: &Action,
    hands: &H,
    c: &Conversation,
    why: &str,
    now: &(dyn Fn() -> i64 + Sync),
    tell: &mut (dyn FnMut(Notice) + Send),
) -> Outcome {
    let address = a.detail["address"].as_str().unwrap_or_default();
    let created_ms = a.detail["created_ms"].as_i64();
    match hands.get(address).await {
        Ok(Some(t)) if same(&t, created_ms) => {
            if let Err(o) = end_shell(hands, address, &t).await {
                return o;
            }
        }
        Ok(Some(_)) => return Outcome::Dropped("its terminal is another now".into()),
        Ok(None) => {}
        Err(e) => return Outcome::Wait(e),
    }
    if let Err(e) = record.action_step(a.id, "ended") {
        return Outcome::Failed(e.to_string());
    }
    if let Err(e) = record.archive_put(&c.archived(false, why, now()), By::Reconciler, now()) {
        return Outcome::Failed(e.to_string());
    }
    tell(ended_notice(c, why));
    if let Err(e) = hands.remove(address).await {
        log::info!("removing {address}: {e}");
    }
    Outcome::Acted(json!({"why": why}))
}

/// Ends terminal `t` at `address`, just read again, if it's live: only
/// while it's still the shell herdr-core put where a helper was, at its
/// prompt, so nothing the person runs there ends with it.
async fn end_shell<H: Hands>(
    hands: &H,
    address: &str,
    t: &Value,
) -> std::result::Result<(), Outcome> {
    if !live(t) {
        return Ok(());
    }
    if !view::at_its_shell(t) {
        return Err(Outcome::Dropped(
            "its terminal runs something now: left as it is".into(),
        ));
    }
    hands.end(address).await.map_err(|e| {
        if busy(&e) {
            Outcome::Wait(e)
        } else {
            Outcome::Failed(e)
        }
    })
}

/// An unfinished action from the journal, finished: what it does now
/// depends on what's so now, read again.
async fn finish<H: Hands>(
    record: &mut Record,
    a: &Action,
    hands: &H,
    now: &(dyn Fn() -> i64 + Sync),
) -> Outcome {
    let address = a.detail["address"].as_str().map(String::from);
    let created_ms = a.detail["created_ms"].as_i64();
    let Some(c) = conversation_of(a) else {
        return Outcome::Dropped("it names no conversation".into());
    };
    let t = match &address {
        Some(at) => match hands.get(at).await {
            Ok(t) => t.filter(|t| same(t, created_ms)),
            Err(e) => return Outcome::Wait(e),
        },
        None => None,
    };
    let running = t.as_ref().is_some_and(live);
    match a.kind.as_str() {
        CLOSE if running && a.step.as_deref() == Some(UNSURE) => {
            Outcome::Dropped("it still runs: the close didn't happen".into())
        }
        CLOSE => {
            if running
                && let Some(at) = &address
                && let Err(e) = hands.end(at).await
            {
                return Outcome::Failed(e);
            }
            if let Err(e) = record.archive_put(
                &c.archived(true, "closed in Sheepy", now()),
                By::Person,
                now(),
            ) {
                return Outcome::Failed(e.to_string());
            }
            // Only the terminal closed: its address may be another's now.
            if let (Some(at), Some(_)) = (&address, &t)
                && let Err(e) = hands.remove(at).await
            {
                log::info!("removing {at}: {e}");
            }
            Outcome::Acted(json!({"finished": "close"}))
        }
        STOP_COPY => {
            let keep = a.detail["keep"].as_str().unwrap_or_default().to_string();
            match &address {
                Some(at) if running => stop_copy(a, hands, at, created_ms, &keep).await,
                _ => Outcome::Acted(json!({"already": "it no longer runs"})),
            }
        }
        ARCHIVE => {
            let why = a.detail["why"]
                .as_str()
                .unwrap_or("its helper stopped and didn't come back")
                .to_string();
            let mut quiet = |_n: Notice| {};
            end_then_archive(record, a, hands, &c, &why, now, &mut quiet).await
        }
        // A start the person was told may have happened: so it did if the
        // conversation runs, else nothing is started.
        RETRY | MOVE_HELPER | REOPEN | TAKE_OVER if a.step.as_deref() == Some(UNSURE) => {
            match hands.runs(&c).await {
                Ok(Runs::Nowhere) => {
                    Outcome::Dropped("it doesn't run: the start didn't happen".into())
                }
                Ok(_) => reopened(record, a, &c, json!({"already": "it runs"}), now),
                Err(e) => Outcome::Wait(e),
            }
        }
        // A start (a retry, a move, a reopen, a take-over) left part way:
        // the conversation goes on, unless it runs (the old copy still
        // does, or the new one started).
        RETRY | MOVE_HELPER | REOPEN | TAKE_OVER => {
            if running && a.kind == MOVE_HELPER {
                return Outcome::Dropped(
                    "it still runs in its terminal: moved once it's idle".into(),
                );
            }
            // A retry of a helper back as a shell: its shell goes first.
            if a.kind == RETRY
                && a.detail["stop"] == true
                && let (Some(at), Some(t)) = (&address, &t)
                && let Err(o) = end_shell(hands, at, t).await
            {
                return o;
            }
            // A move to the chat goes on only once the copy it moves from
            // has ended: one that still runs is never moved unasked
            // (decision 7).
            if a.kind == TAKE_OVER {
                match hands.runs(&c).await {
                    Ok(Runs::Outside) => {
                        return Outcome::Dropped(
                            "it still runs outside Sheepy: nothing was moved".into(),
                        );
                    }
                    Ok(Runs::InSheepy) => {
                        return reopened(record, a, &c, json!({"already": "it runs"}), now);
                    }
                    Ok(Runs::Nowhere) => {}
                    Err(e) => return Outcome::Wait(e),
                }
            }
            match hands.start(&c).await {
                Ok(to) => reopened(record, a, &c, json!({"started": to}), now),
                // Held by a helper nothing shows: not reopened (its archive
                // row stays) until that helper is ended.
                Err(e) if held_unseen(&e) => Outcome::Wait(e),
                Err(e) if open_already(&e) => reopened(record, a, &c, json!({"already": e}), now),
                Err(e) if busy(&e) => Outcome::Wait(e),
                Err(e) => Outcome::Failed(e),
            }
        }
        // A move to a terminal left part way, its chat stopped: the
        // conversation goes on in a terminal of its own, unless it runs
        // (that terminal started, or a copy outside Sheepy did).
        TO_TERMINAL => match hands.runs(&c).await {
            Ok(Runs::Nowhere) => match hands.start_in_terminal(&c).await {
                Ok(to) => Outcome::Acted(json!({"started": to})),
                Err(e) if busy(&e) => Outcome::Wait(e),
                Err(e) => Outcome::Failed(e),
            },
            Ok(Runs::InSheepy) => Outcome::Acted(json!({"already": "it runs"})),
            Ok(Runs::Outside) => {
                Outcome::Dropped("it runs outside Sheepy: nothing was started".into())
            }
            Err(e) => Outcome::Wait(e),
        },
        _ => Outcome::Dropped(format!("Sheepy doesn't finish a {}", a.kind)),
    }
}

/// Start `a` is done, conversation `c` running (`detail`): a reopen's or a
/// take-over's archive row goes, as it runs again.
fn reopened(
    record: &mut Record,
    a: &Action,
    c: &Conversation,
    detail: Value,
    now: &(dyn Fn() -> i64 + Sync),
) -> Outcome {
    if matches!(a.kind.as_str(), REOPEN | TAKE_OVER)
        && let Err(e) = record.archive_remove(
            &c.machine,
            &c.agent,
            &c.agent_session_id,
            "reopened",
            By::Person,
            now(),
        )
    {
        return Outcome::Failed(e.to_string());
    }
    Outcome::Acted(detail)
}

#[cfg(test)]
pub(crate) mod tests;
