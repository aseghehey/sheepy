//! The person's actions on sessions (docs/design/sessions-plan.md,
//! decisions 4 and 13): straight to herdr-core, in every Sheepy, written to
//! the session record's journal while they run, so the reconciler leaves
//! the session alone meanwhile and finishes one Sheepy left part way (a
//! reconciler that acts; one that only watches lets it go: watch.rs
//! `let_go`).
//!
//!   - close: the terminal ends for good (`kill`, final), the conversation
//!     is archived as closed, then the terminal is removed;
//!   - reopen, take-over, a move to or from the chat, a restart: the
//!     conversation starts again (lib.rs does it); once it runs, its archive
//!     row goes. One that failed after it had ended the old copy stays in
//!     the journal, so the reconciler starts it again.

use crate::sessions::act::{self, Conversation, Hands, Owner};
use crate::sessions::record::{By, Record, now_ms};
use crate::sessions::view::{self, Helpers};
use serde_json::{Value, json};

/// The session record, to write (None: it can't be, and the action goes
/// on without it).
pub fn record() -> Option<Record> {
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

/// An action of the person's, while it runs.
pub struct Doing {
    id: i64,
    kind: &'static str,
    conversation: Option<Conversation>,
}

/// Begins the person's action `kind` on conversation `c`, in terminal
/// `address` (created at `created_ms`) when it has one. None when another
/// action on it is under way (that one goes on), or the record can't be
/// written.
pub fn begin(
    record: &mut Record,
    kind: &'static str,
    c: &Conversation,
    address: Option<&str>,
    created_ms: Option<i64>,
    now: i64,
) -> Option<Doing> {
    let detail = act::detail(Owner::me(), address, created_ms, Some(c));
    match record.action_begin(
        Some(&c.agent_session_id),
        &c.machine,
        kind,
        &detail,
        By::Person,
        now,
    ) {
        Ok(Some(id)) => Some(Doing {
            id,
            kind,
            conversation: Some(c.clone()),
        }),
        Ok(None) => None,
        Err(e) => {
            log::warn!("the session record: {e}");
            None
        }
    }
}

/// The person's action ended as `result` says (Ok: the new terminal's
/// address, for a start). One that started the conversation takes it out
/// of the archive. A failure that had ended the old copy (`stopped`) stays
/// in the journal, waiting, so the reconciler starts the conversation
/// again; one that may have started it all the same (`may_have_started`)
/// waits too, unsure, for herdr-core's answer; any other failure changed
/// nothing, and is written down as such.
pub fn end<T>(
    record: &mut Record,
    doing: Option<Doing>,
    result: &Result<T, String>,
    stopped: bool,
    now: i64,
) {
    let Some(d) = doing else { return };
    let r = match result {
        Ok(_) => {
            if let Some(c) = d.conversation.as_ref().filter(|_| d.kind != act::CLOSE)
                && let Err(e) = record.archive_remove(
                    &c.machine,
                    &c.agent,
                    &c.agent_session_id,
                    "it runs again",
                    By::Person,
                    now,
                )
            {
                log::warn!("the session record: {e}");
            }
            record.action_finished(d.id, "acted", &json!({}), By::Person, now)
        }
        Err(e) if stopped => record
            .action_failed(d.id, e, now + act::WAIT_MS, false, now)
            .map(|_| ()),
        // It may have started: herdr-core's answer decides, once there is one.
        Err(e) if crate::may_have_started(e) => {
            record.action_step(d.id, act::UNSURE).and_then(|()| {
                record
                    .action_failed(d.id, e, now + act::WAIT_MS, false, now)
                    .map(|_| ())
            })
        }
        Err(e) => record.action_finished(d.id, "failed", &json!({"error": e}), By::Person, now),
    };
    if let Err(e) = r {
        log::warn!("the session record: {e}");
    }
    crate::sessions::watch::poke();
}

/// The conversation in terminal record `t` (its helper's state read when
/// it's Sheepy's chat and its label doesn't say), if it has one yet.
pub async fn conversation_in<H: Hands>(hands: &H, t: &Value) -> Option<Conversation> {
    let mut helpers = Helpers::new();
    let address = t["address"].as_str().unwrap_or_default();
    let machine = view::machine_of(address);
    if t["labels"][view::CONVERSATION_LABEL].as_str().is_none()
        && let Some(key) = t["labels"][view::HELPER_LABEL].as_str()
        && let Ok(Some(h)) = hands.helper(machine, key).await
    {
        helpers.insert((machine.to_string(), key.to_string()), h);
    }
    view::session_of(t, &helpers).and_then(|s| Conversation::of(&s))
}

/// Closes the session in terminal `address`: ended for good, archived as
/// closed (once it has a conversation), then removed. A terminal that's
/// gone already is closed. A close Sheepy left part way is finished; one
/// of the reconciler's actions on it under way is waited for.
pub async fn close<H: Hands>(
    record: &mut Record,
    hands: &H,
    address: &str,
    now: &(dyn Fn() -> i64 + Sync),
) -> Result<(), String> {
    let Some(t) = hands
        .get(address)
        .await
        .map_err(|e| format!("Couldn't close it: {e}"))?
    else {
        return Ok(());
    };
    let created_ms = t["created_ms"].as_i64();
    let machine = view::machine_of(address).to_string();
    let c = conversation_in(hands, &t).await;
    let key = c
        .as_ref()
        .map_or(address.to_string(), |c| c.agent_session_id.clone());
    let detail = act::detail(Owner::me(), Some(address), created_ms, c.as_ref());
    let id = match record.action_begin(Some(&key), &machine, act::CLOSE, &detail, By::Person, now())
    {
        Ok(Some(id)) => id,
        Ok(None) => {
            let other = record
                .actions()
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|a| a.machine == machine && a.session.as_deref() == Some(key.as_str()));
            match other {
                // The same close, left part way or waiting: this finishes it.
                Some(a) if a.kind == act::CLOSE && (act::left(&a) || a.state == "waiting") => a.id,
                Some(a) => {
                    return Err(format!(
                        "Sheepy is busy with it ({}): try again in a moment.",
                        a.kind.replace('_', " ")
                    ));
                }
                None => return Err("try again in a moment".into()),
            }
        }
        Err(e) => return Err(e.to_string()),
    };
    // herdr-core being updated there: the close waits until it's done
    // (decision 28), then goes on as asked, with the terminal it meant
    // only (`still_there`): one that ended meanwhile, its address now
    // another's, is left alone.
    let t = match after_update(&mut *record, &machine, now).await {
        false => Some(t),
        true => match still_there(hands, address, created_ms).await {
            Ok(t) => t,
            Err(e) => {
                let _ =
                    record.action_finished(id, "failed", &json!({"error": e}), By::Person, now());
                return Err(format!("Couldn't close it: {e}"));
            }
        },
    };
    if let Some(t) = &t
        && t["state"] == "live"
        && let Err(e) = hands.end(address).await
    {
        // The kill may have been done, its reply lost: what herdr-core has
        // now says.
        match hands.get(address).await {
            Ok(Some(now_t)) if act::same(&now_t, created_ms) && now_t["state"] == "live" => {
                let _ =
                    record.action_finished(id, "failed", &json!({"error": e}), By::Person, now());
                return Err(format!("Couldn't close it: {e}"));
            }
            // Ended, or gone: closed, as asked.
            Ok(_) => {}
            // Unsaid: the close waits in the journal, and once its machine
            // answers, it's finished if the terminal ended, else left as it
            // is (act.rs `finish`).
            Err(_) => {
                let _ = record.action_step(id, act::UNSURE);
                let _ = record.action_failed(id, &e, now() + act::WAIT_MS, false, now());
                crate::sessions::watch::poke();
                return Err(format!(
                    "Sheepy can't tell whether it closed ({e}): it's shown as it is once {} \
                     answers.",
                    crate::sessions::decide::place(&machine)
                ));
            }
        }
    }
    let _ = record.action_step(id, "ended");
    if let Some(c) = &c {
        record
            .archive_put(
                &c.archived(true, "closed in Sheepy", now()),
                By::Person,
                now(),
            )
            .map_err(|e| e.to_string())?;
    }
    let _ = record.action_step(id, "archived");
    let removed = match t {
        Some(_) => hands.remove(address).await,
        None => Ok(()),
    };
    match removed {
        Ok(()) => {
            let _ = record.action_finished(id, "acted", &json!({}), By::Person, now());
        }
        // It's ended and archived: only its finished terminal is left,
        // which the reconciler removes (or herdr-core in a day).
        Err(e) => {
            log::info!("removing {address}: {e}");
            let _ = record.action_failed(id, &e, now() + act::WAIT_MS, false, now());
        }
    }
    crate::sessions::watch::poke();
    Ok(())
}

/// Closes terminal `address` with herdr-core, writing the record.
pub async fn close_here(address: &str) -> Result<(), String> {
    match record() {
        Some(mut r) => close(&mut r, &crate::Hands, address, &now_ms).await,
        None => crate::end_and_remove(address)
            .await
            .map_err(|e| format!("Couldn't close it: {e}")),
    }
}

/// Begins the person's `kind` on the conversation in terminal `address`,
/// read from herdr-core. While herdr-core is updated there it waits until
/// that's done (`after_update`).
pub async fn at(address: &str, kind: &'static str) -> Result<Option<(Record, Doing)>, String> {
    let Some(mut r) = record() else {
        return Ok(None);
    };
    let Some(t) = crate::Hands.get(address).await.ok().flatten() else {
        return Ok(None);
    };
    let Some(c) = conversation_in(&crate::Hands, &t).await else {
        return Ok(None);
    };
    let d = begin(
        &mut r,
        kind,
        &c,
        Some(address),
        t["created_ms"].as_i64(),
        now_ms(),
    );
    let created_ms = t["created_ms"].as_i64();
    if after_update(&mut r, &c.machine, &now_ms).await {
        // The terminal it meant, still: one that ended meanwhile, its
        // address now another's, isn't acted on.
        let why = match still_there(&crate::Hands, address, created_ms).await {
            Ok(Some(_)) => None,
            Ok(None) => Some(format!(
                "{address} ended while herdr-core was being updated"
            )),
            Err(e) => Some(e),
        };
        if let Some(why) = why {
            let failed: Result<(), String> = Err(why.clone());
            end(&mut r, d, &failed, false, now_ms());
            return Err(why);
        }
    }
    Ok(d.map(|d| (r, d)))
}

/// The terminal at `address` now if it's the one that started at
/// `created_ms` (act.rs `same`); None if it's gone or another's there.
async fn still_there<H: Hands>(
    hands: &H,
    address: &str,
    created_ms: Option<i64>,
) -> Result<Option<Value>, String> {
    Ok(hands
        .get(address)
        .await?
        .filter(|now| act::same(now, created_ms)))
}

/// Begins the person's `kind` on conversation `c`. While herdr-core is
/// updated on its machine it waits until that's done (`after_update`).
pub async fn conversation(
    kind: &'static str,
    c: &Conversation,
) -> Result<Option<(Record, Doing)>, String> {
    let Some(mut r) = record() else {
        return Ok(None);
    };
    let d = begin(&mut r, kind, c, None, None, now_ms());
    after_update(&mut r, &c.machine, &now_ms).await;
    Ok(d.map(|d| (r, d)))
}

/// Where herdr-core is being updated that holds the person's action on
/// `machine`, if it is: there, or here (every machine's line runs through
/// this computer's), as the rollout's journal step says (core_update.rs
/// `updating_step`; decision 14: never while an action runs there). Read
/// once the action is in the journal, as the rollout reads the journal
/// once its update is noted: whichever came second sees the other.
pub fn updating(record: &Record, machine: &str, now: i64) -> Option<String> {
    let actions = record.actions().ok()?;
    crate::core_update::updating_now(&actions, machine, now)
}

/// How often a held action looks whether the update has ended.
const UPDATE_LOOK: std::time::Duration =
    std::time::Duration::from_millis(if cfg!(test) { 20 } else { 250 });

/// While herdr-core is being updated where the person's action on
/// `machine` goes (`updating`), the action waits (decision 28): it's in
/// the journal meanwhile, so the rollout starts nothing new there, and it
/// goes on once the update is done. Another Sheepy's rollout is seen
/// through the journal; this one's calls are held too (hc/hold.rs). A
/// step left by a Sheepy that stopped mid-update holds nothing: that
/// Sheepy's calls aren't held any more either (core_update.rs
/// `updating_now`). Whether it waited: what it read before may be out of
/// date.
pub async fn after_update(
    record: &mut Record,
    machine: &str,
    now: &(dyn Fn() -> i64 + Sync),
) -> bool {
    let mut told = false;
    while let Some(on) = updating(record, machine, now()) {
        if !told {
            log::info!(
                "an action on {} waits for herdr-core's update on {}",
                crate::sessions::decide::place(machine),
                crate::sessions::decide::place(&on)
            );
            told = true;
        }
        tokio::time::sleep(UPDATE_LOOK).await;
    }
    told
}

/// `end` for what `at` or `conversation` began.
pub fn ended<T>(doing: Option<(Record, Doing)>, result: &Result<T, String>, stopped: bool) {
    if let Some((mut r, d)) = doing {
        end(&mut r, Some(d), result, stopped, now_ms());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::act::tests::{Fake, NOW, chat, conversation};

    fn record() -> Record {
        Record::in_memory("test").unwrap()
    }

    #[tokio::test]
    async fn a_close_ends_archives_as_closed_then_removes() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert_eq!(
            hands.calls(),
            ["get vps/t1", "end vps/t1", "remove vps/t1"],
            "kill, then archive, then rm"
        );
        let a = r.archived().unwrap();
        assert_eq!(a.len(), 1);
        assert!(a[0].closed);
        assert_eq!(a[0].why, "closed in Sheepy");
        assert_eq!(a[0].machine, "vps");
        assert!(r.actions().unwrap().is_empty());
        let by: Vec<String> = r
            .events(Some("c1"), None, 20)
            .unwrap()
            .into_iter()
            .map(|e| e.by)
            .collect();
        assert!(by.iter().all(|b| b == "person"), "{by:?}");
    }

    /// While herdr-core is updated on a machine (the rollout's journal
    /// step says so, until its limit), the person's close there waits,
    /// in the journal, until the update is done, then closes as asked
    /// (decision 28: never an error for it). Elsewhere it goes at once; one
    /// here holds every machine; a step past its limit holds nothing.
    #[tokio::test]
    async fn a_close_where_herdr_core_is_being_updated_waits_then_closes() {
        let _home = crate::hc::fake::Home::new();
        let path = crate::hc::sheepy_dir().unwrap().join("sessions.db");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut r = Record::open(&path, "test").unwrap();
        let mut rollout = Record::open(&path, "test").unwrap();
        let update = rollout
            .action_begin(None, "", act::CORE_UPDATE, &json!({}), By::Reconciler, NOW)
            .unwrap()
            .unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        hands.add(chat("devdesk/t2", Some("c2"), None));
        hands.add(chat("devdesk/t3", Some("c3"), None));
        rollout
            .action_step(update, &crate::core_update::updating_step("vps", NOW))
            .unwrap();
        // Elsewhere: at once.
        close(&mut r, &hands, "devdesk/t2", &|| NOW + 1)
            .await
            .unwrap();
        hands.calls.borrow_mut().clear();
        let rollout = std::sync::Arc::new(std::sync::Mutex::new(rollout));
        let done = {
            let rollout = rollout.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                let clear = std::time::Instant::now();
                rollout.lock().unwrap().action_step(update, "").unwrap();
                clear
            })
        };
        // While it waits, its action is in the journal: the rollout
        // starts nothing new there.
        let started = std::time::Instant::now();
        let waiting = close(&mut r, &hands, "vps/t1", &|| NOW + 1);
        let looked = async {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let actions = rollout.lock().unwrap().actions().unwrap();
            assert!(
                actions
                    .iter()
                    .any(|a| a.kind == act::CLOSE && a.state == "running" && a.machine == "vps"),
                "{actions:?}"
            );
        };
        let (closed, ()) = tokio::join!(waiting, looked);
        closed.unwrap();
        let cleared = done.await.unwrap();
        assert!(started.elapsed() >= std::time::Duration::from_millis(400));
        assert!(
            cleared.elapsed() < started.elapsed(),
            "closed after the update"
        );
        // Read again after the wait: still the terminal it meant.
        assert_eq!(
            hands.calls(),
            ["get vps/t1", "get vps/t1", "end vps/t1", "remove vps/t1"]
        );
        assert!(
            r.archived()
                .unwrap()
                .iter()
                .any(|a| a.agent_session_id == "c1" && a.closed)
        );
        // Here: every machine waits, until the step's own limit at most.
        rollout
            .lock()
            .unwrap()
            .action_step(update, &crate::core_update::updating_step("", NOW))
            .unwrap();
        assert!(updating(&r, "devdesk", NOW + 1).is_some());
        assert!(updating(&r, "", NOW + 1).is_some());
        let late = NOW + 3_600_000;
        assert_eq!(updating(&r, "devdesk", late), None, "past its limit");
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            close(&mut r, &hands, "devdesk/t3", &move || late),
        )
        .await
        .expect("a stale step holds nothing")
        .unwrap();
    }

    /// A close that waited for an update goes on only with the terminal
    /// it meant: one that ended meanwhile, its address now another's, is
    /// left alone (the session it meant is closed, archived as asked).
    #[tokio::test]
    async fn a_close_that_waited_leaves_another_terminal_at_its_address_alone() {
        let _home = crate::hc::fake::Home::new();
        let path = crate::hc::sheepy_dir().unwrap().join("sessions.db");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut r = Record::open(&path, "test").unwrap();
        let mut rollout = Record::open(&path, "test").unwrap();
        let update = rollout
            .action_begin(None, "", act::CORE_UPDATE, &json!({}), By::Reconciler, NOW)
            .unwrap()
            .unwrap();
        rollout
            .action_step(update, &crate::core_update::updating_step("vps", NOW))
            .unwrap();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        let mut other = chat("vps/t1", Some("c7"), None);
        other["created_ms"] = json!(200);
        let waiting = close(&mut r, &hands, "vps/t1", &|| NOW + 1);
        let meanwhile = async {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            // It ended, and another took its address; then the update ends.
            hands.add(other.clone());
            rollout.action_step(update, "").unwrap();
        };
        let (closed, ()) = tokio::join!(waiting, meanwhile);
        closed.unwrap();
        assert_eq!(hands.terminal("vps/t1"), Some(other), "left alone");
        assert!(
            !hands
                .calls()
                .iter()
                .any(|c| c.starts_with("end ") || c.starts_with("remove ")),
            "{:?}",
            hands.calls()
        );
        assert!(
            r.archived()
                .unwrap()
                .iter()
                .any(|a| a.agent_session_id == "c1" && a.closed)
        );
        assert!(r.actions().unwrap().iter().all(|a| a.kind != act::CLOSE));
    }

    /// The person's action on a terminal that waited for an update goes on
    /// only with the terminal it meant: one that ended meanwhile, its
    /// address now another's, isn't acted on, and the action ends.
    #[tokio::test]
    async fn an_action_that_waited_needs_the_terminal_it_meant() {
        let _home = crate::hc::fake::Home::new();
        let path = crate::hc::sheepy_dir().unwrap().join("sessions.db");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut rollout = Record::open(&path, "test").unwrap();
        let update = rollout
            .action_begin(None, "", act::CORE_UPDATE, &json!({}), By::Reconciler, NOW)
            .unwrap()
            .unwrap();
        rollout
            .action_step(update, &crate::core_update::updating_step("vps", now_ms()))
            .unwrap();
        let t = chat("vps/t1", Some("c1"), None).to_string();
        let herdr = crate::hc::fake::Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; c=$(cat "$s/created" 2>/dev/null || echo 100)
case "$1" in get) printf '%s\n' '{t}' | sed "s/\"created_ms\":100/\"created_ms\":$c/" ;; esac"#
        ));
        let created = herdr.dir().join("created");
        let doing = at("vps/t1", act::MOVE_HELPER);
        let meanwhile = async {
            // Once it's in the journal (waiting for the update).
            while rollout
                .actions()
                .unwrap()
                .iter()
                .all(|a| a.kind != act::MOVE_HELPER)
            {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            std::fs::write(&created, "200").unwrap();
            rollout.action_step(update, "").unwrap();
        };
        let (doing, ()) = tokio::join!(doing, meanwhile);
        let e = doing.err().expect("acted on another terminal");
        assert!(
            e.contains("ended while herdr-core was being updated"),
            "{e}"
        );
        let r = Record::open(&path, "test").unwrap();
        assert!(
            r.actions()
                .unwrap()
                .iter()
                .all(|a| a.kind != act::MOVE_HELPER),
            "{:?}",
            r.actions()
        );
        // Not waiting: as before.
        let d = at("vps/t1", act::MOVE_HELPER).await.unwrap();
        assert!(d.is_some());
        ended(d, &Ok::<(), String>(()), false);
    }

    #[tokio::test]
    async fn a_close_reads_the_conversation_from_the_helper_when_unlabelled() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", None, None));
        hands.helpers.borrow_mut().insert(
            ("vps".into(), "h-vps-t1".into()),
            json!({"state": "idle", "session": "c9", "agent": "claude"}),
        );
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert_eq!(r.archived().unwrap()[0].agent_session_id, "c9");
    }

    #[tokio::test]
    async fn a_session_without_a_conversation_closes_without_an_archive_row() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", None, None));
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert!(hands.terminal("vps/t1").is_none());
        assert!(r.archived().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_close_that_cant_end_it_changes_nothing() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        hands.fail("end vps/t1", "no route to host");
        let e = close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap_err();
        assert_eq!(e, "Couldn't close it: no route to host");
        assert!(r.archived().unwrap().is_empty(), "not closed: it runs");
        assert!(r.actions().unwrap().is_empty());
        assert_eq!(hands.terminal("vps/t1").unwrap()["state"], "live");
        assert_eq!(r.events(Some("c1"), Some("failed"), 5).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_close_whose_remove_fails_is_closed_and_left_to_finish() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        hands.fail("remove vps/t1", "no route to host");
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert!(r.archived().unwrap()[0].closed);
        let a = r.actions().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].state, "waiting");
        // Closing it again finishes it.
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert!(hands.terminal("vps/t1").is_none());
        assert!(r.actions().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_close_of_a_terminal_thats_gone_is_done() {
        let mut r = record();
        let hands = Fake::default();
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert!(r.actions().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_close_waits_for_the_reconcilers_action_on_it() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        let c = conversation("vps", "c1");
        r.action_begin(
            Some("c1"),
            "vps",
            act::MOVE_HELPER,
            &act::detail(Owner::me(), Some("vps/t1"), Some(100), Some(&c)),
            By::Reconciler,
            NOW,
        )
        .unwrap();
        let e = close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap_err();
        assert_eq!(
            e,
            "Sheepy is busy with it (move helper): try again in a moment."
        );
        assert_eq!(hands.terminal("vps/t1").unwrap()["state"], "live");
    }

    #[test]
    fn a_reopen_that_runs_leaves_the_archive() {
        let mut r = record();
        let c = conversation("vps", "c1");
        r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
            .unwrap();
        let d = begin(&mut r, act::REOPEN, &c, None, None, NOW);
        assert!(d.is_some());
        // Another action of the person's on it meanwhile: refused.
        assert!(begin(&mut r, act::REOPEN, &c, None, None, NOW).is_none());
        end(
            &mut r,
            d,
            &Ok::<_, String>("vps/n1".to_string()),
            false,
            NOW,
        );
        assert!(r.archived().unwrap().is_empty());
        assert!(r.actions().unwrap().is_empty());
    }

    /// The kill's reply was lost, and it ended all the same: closed.
    #[tokio::test]
    async fn a_close_whose_kill_went_through_unanswered_is_closed() {
        let mut r = record();
        let hands = Fake::default();
        hands.add(chat("vps/t1", Some("c1"), None));
        hands.fail("end vps/t1", "lost the line to vps during the call");
        hands.after.borrow_mut().insert(
            "get vps/t1".into(),
            json!({"address": "vps/t1", "state": "finished", "reason": "killed"}),
        );
        close(&mut r, &hands, "vps/t1", &|| NOW).await.unwrap();
        assert!(r.archived().unwrap()[0].closed);
        assert!(hands.terminal("vps/t1").is_none());
        assert!(r.actions().unwrap().is_empty());
    }

    /// A start that may have happened (its words say so): it waits in the
    /// journal, unsure, for herdr-core's answer.
    #[test]
    fn a_reopen_that_may_have_started_waits_unsure() {
        let mut r = record();
        let c = conversation("vps", "c1");
        let d = begin(&mut r, act::REOPEN, &c, None, None, NOW);
        let e = "Its chat may still be starting on vps (in vps/t1), so nothing else was \
                 started: look for it in the sidebar.";
        end(&mut r, d, &Err::<String, _>(e.to_string()), false, NOW);
        let a = r.actions().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(
            (a[0].state.as_str(), a[0].step.as_deref()),
            ("waiting", Some(act::UNSURE))
        );
    }

    #[test]
    fn a_reopen_that_fails_changes_nothing() {
        let mut r = record();
        let c = conversation("vps", "c1");
        r.archive_put(&c.archived(true, "closed in Sheepy", 5), By::Person, NOW)
            .unwrap();
        let d = begin(&mut r, act::REOPEN, &c, None, None, NOW);
        end(
            &mut r,
            d,
            &Err::<String, _>("no route to host".into()),
            false,
            NOW,
        );
        assert_eq!(r.archived().unwrap().len(), 1);
        assert!(r.actions().unwrap().is_empty());
    }

    #[test]
    fn a_move_that_ended_the_old_copy_waits_for_the_reconciler() {
        let mut r = record();
        let c = conversation("vps", "c1");
        let d = begin(&mut r, act::TAKE_OVER, &c, None, None, NOW);
        end(
            &mut r,
            d,
            &Err::<String, _>("It ended there, but couldn't start here.".into()),
            true,
            NOW,
        );
        let a = r.actions().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].kind, act::TAKE_OVER);
        assert_eq!(a[0].state, "waiting");
        assert_eq!(a[0].retry_at, Some(NOW + act::WAIT_MS));
    }
}
