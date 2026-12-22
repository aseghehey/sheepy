//! The person's actions on sessions, in the session record
//! (sessions/act.rs), when the reconciler acts (`SHEEPY_RECONCILE=1`):
//! closing, reopening and bringing a session in each want it so in the
//! record first, and are written down in `actions` while they run, so the
//! reconciler leaves the session alone meanwhile and finishes the action if
//! Sheepy ends part way. When it doesn't act, nothing here does anything.

use crate::sessions::act;
use crate::sessions::record::{Intent, Record, now_ms};

/// An action of the person's on a session, while it runs.
pub struct Doing {
    id: Option<i64>,
    session_id: String,
    /// What the session was wanted before, to want again if this fails.
    before: Intent,
}

fn record() -> Option<Record> {
    let dir = crate::hc::sheepy_dir()?;
    let app = format!("sheepy {}", env!("CARGO_PKG_VERSION"));
    match Record::open(&dir.join("sessions.db"), &app) {
        Ok(r) if !r.read_only => Some(r),
        Ok(_) => None,
        Err(e) => {
            log::warn!("the session record: {e}");
            None
        }
    }
}

/// Conversation `agent_session_id` of `agent` on `machine` (None: this
/// computer), in `cwd`, wanted open for `why`, then action `kind`.
pub fn conversation(
    machine: Option<&str>,
    agent: &str,
    agent_session_id: &str,
    cwd: &str,
    title: Option<&str>,
    why: &str,
    kind: &str,
) -> Option<Doing> {
    if !act::acting() {
        return None;
    }
    let mut r = record()?;
    let now = now_ms();
    let machine = machine.unwrap_or("");
    let before = r
        .find(agent, machine, agent_session_id)
        .ok()
        .flatten()
        .map_or(Intent::Closed, |s| s.intent);
    let s = act::person_wants(
        &mut r,
        machine,
        agent,
        agent_session_id,
        cwd,
        title,
        Intent::Open,
        why,
        now,
    )
    .map_err(|e| log::warn!("the session record: {e}"))
    .ok()?;
    let id = act::person_begin(&mut r, &s, kind, now);
    crate::sessions::watch::poke();
    Some(Doing {
        id,
        session_id: s.id,
        before,
    })
}

/// The session in terminal `address`, wanted `intent` for `why`, then
/// action `kind`. None when the record has no session there.
pub fn at(address: &str, intent: Intent, why: &str, kind: &str) -> Option<Doing> {
    if !act::acting() {
        return None;
    }
    let mut r = record()?;
    let now = now_ms();
    let before = {
        let machine = crate::hc::machine_of(address).unwrap_or("");
        let terminal = address.rsplit('/').next().unwrap_or(address);
        let run = r.runs().ok()?.into_iter().find(|x| {
            x.ended.is_none() && x.machine == machine && x.terminal_id.as_deref() == Some(terminal)
        })?;
        r.session(&run.session_id).ok()??.intent
    };
    let s = act::person_wants_at(&mut r, address, intent, why, now)
        .map_err(|e| log::warn!("the session record: {e}"))
        .ok()??;
    let id = act::person_begin(&mut r, &s, kind, now);
    crate::sessions::watch::poke();
    Some(Doing {
        id,
        session_id: s.id,
        before,
    })
}

/// The person's action ended as `result` says. A failure that didn't stop
/// the session (`stopped`: it ended where it ran, and didn't start here)
/// leaves it wanted as it was before; one that did waits for the
/// reconciler to start it again.
pub fn end<T>(doing: Option<Doing>, result: &Result<T, String>, stopped: bool) {
    let Some(d) = doing else { return };
    let Some(mut r) = record() else { return };
    let now = now_ms();
    let outcome = result.as_ref().map(|_| ()).map_err(String::as_str);
    act::person_end(&mut r, d.id, outcome, stopped, now);
    if let Err(e) = result
        && !stopped
        && let Ok(Some(s)) = r.session(&d.session_id)
        && s.intent != d.before
        && let Err(x) = r.set_intent(
            &s.id,
            s.rev,
            d.before,
            &format!("it couldn't be done: {e}"),
            crate::sessions::record::By::Person,
            now,
        )
    {
        log::warn!("the session record: {x}");
    }
    crate::sessions::watch::poke();
}
