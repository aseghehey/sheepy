//! What the reconciler does on its own (docs/design/sessions.md, "What
//! Sheepy does on its own"): a pure function of herdr-core's picture, the
//! helpers' states, the archive and the journal, one machine at a time, so
//! every rule is a test.
//!
//! herdr-core recovers a lost kept terminal itself (`--keep` and the
//! helper's OSC 7577 resume command): Sheepy never starts one again. It
//! acts only on what herdr-core can't know:
//!
//!   - `Label`: a terminal's conversation, once its helper says it (and
//!     again after `/clear`), so the next Sheepy reads it from herdr-core;
//!   - `Fork`: a fork's link to its parent, into the record once it has
//!     its own conversation;
//!   - `LabelFork`: the record's link, mirrored on a fork's terminal that
//!     hasn't its labels (one started again from the archive, or before
//!     Sheepy labelled forks);
//!   - `Archive`: a final end that wasn't a close, archived and told once,
//!     with Resume;
//!   - `Retry`: a helper that failed (not `/exit`, not a close; or one
//!     herdr-core put a shell in place of, as it does for a kept helper
//!     killed by a signal), started again after 5 s, then 30 s; after
//!     `RETRIES` it's archived and told;
//!   - `Tidy`: a conversation running again: out of the archive (an end's
//!     row; a close's is the check's: closed stays closed), its old
//!     finished terminals removed;
//!   - `StopCopy`: a second copy Sheepy started of a conversation;
//!   - `MoveHelper`: an idle session on an older helper.
//!
//! A machine's facts count only from its current connection, once it has
//! settled (`settled`); a slow or unreachable one waits alone.

use super::record::{Action, Archived, Fork};
use super::view::{FORKED_AT_LABEL, FORKED_FROM_LABEL, Now, Picture, Session, copies};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// How long a machine's connection must have lasted, and its helpers been
/// read in it, before Sheepy acts on its facts.
pub const SETTLE_MS: i64 = 10_000;

/// A failed helper is started again this many times, then told.
pub const RETRIES: usize = 2;
/// Retries counted within this long.
pub const RETRY_WINDOW_MS: i64 = 30 * 60 * 1000;

/// How long after a failed helper ended its `n`th retry (from 0) is due.
pub fn retry_after_ms(n: usize) -> i64 {
    match n {
        0 => 5_000,
        _ => 30_000,
    }
}

/// One machine as this Sheepy sees it now (watch.rs keeps it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct MachineNow {
    pub name: String,
    /// herdr-core's word for it (`connected`, …); this computer's is
    /// `connected` while its core answers.
    pub state: String,
    /// When its current connection began (as seen here).
    pub since: Option<i64>,
    /// When its helpers' states were last read.
    pub helpers_at: Option<i64>,
    /// herdr-core's words for why it can't reach it (`machine ls`'s
    /// `why`; this computer's: why its herdr-core didn't answer).
    pub why: Option<String>,
    /// Why Sheepy's last look at it failed in this connection, and when
    /// it's looked at again.
    pub error: Option<String>,
    pub retry_at: Option<i64>,
}

/// Whether machine `m`'s facts can be acted on now: connected, for a
/// while, its helpers read in this connection.
pub fn settled(m: &MachineNow, now: i64) -> bool {
    m.state == "connected"
        && m.since
            .is_some_and(|s| now - s >= SETTLE_MS && m.helpers_at.is_some_and(|h| h >= s))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Plan {
    Label {
        address: String,
        created_ms: Option<i64>,
        conversation: String,
        before: Option<String>,
    },
    Fork {
        address: String,
        fork: ForkOf,
    },
    /// A fork's terminal of Sheepy's without its link's labels: the
    /// record's link, mirrored there (decision 6).
    LabelFork {
        address: String,
        created_ms: Option<i64>,
        parent: String,
        at: Option<String>,
    },
    Archive {
        address: String,
        created_ms: Option<i64>,
        why: String,
        /// Its terminal is live still (a shell where a helper was): ended
        /// first.
        stop: bool,
    },
    Retry {
        address: String,
        created_ms: Option<i64>,
        attempt: usize,
        /// Its terminal is live still (a shell where a helper was): ended
        /// first.
        stop: bool,
    },
    Tidy {
        machine: String,
        agent: String,
        conversation: String,
        /// The terminal it runs in now, read again before anything goes.
        live: String,
        /// It has an archive row of an end (not a close) to go.
        archived: bool,
        finished: Vec<String>,
    },
    StopCopy {
        address: String,
        created_ms: Option<i64>,
        /// The copy that stays: it must still run when this one is stopped.
        keep: String,
    },
    MoveHelper {
        address: String,
        created_ms: Option<i64>,
    },
}

/// A fork's link, as the plan writes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ForkOf {
    pub machine: String,
    pub agent: String,
    pub child: String,
    pub parent: String,
    pub at: Option<String>,
}

impl Plan {
    /// The terminal it's about, if one.
    pub fn address(&self) -> Option<&str> {
        match self {
            Plan::Label { address, .. }
            | Plan::Fork { address, .. }
            | Plan::LabelFork { address, .. }
            | Plan::Archive { address, .. }
            | Plan::Retry { address, .. }
            | Plan::StopCopy { address, .. }
            | Plan::MoveHelper { address, .. } => Some(address),
            Plan::Tidy { .. } => None,
        }
    }
}

/// herdr-core's reason (and the helper's error) in words.
pub fn why_words(reason: &str, exit_code: Option<i64>, error: Option<&str>) -> String {
    let base = match reason {
        "exited" if exit_code.unwrap_or(0) == 0 => "its agent quit".to_string(),
        "exited" => match exit_code {
            Some(c) => format!("its agent stopped with code {c}"),
            None => "its agent stopped".into(),
        },
        "killed" => "it was stopped outside Sheepy".into(),
        "signaled" => "its agent was stopped by a signal".into(),
        "holder_lost" => "herdr-core lost its terminal".into(),
        "host_shutdown" => "the computer shut down".into(),
        "server_stop" => "herdr-core was stopped".into(),
        "stopped_by_restart" => "herdr-core restarted".into(),
        "not_recovered" => "its helper stopped and didn't come back".into(),
        "spawn_pending" => "it didn't start".into(),
        other => other.replace('_', " "),
    };
    match error {
        Some(e) if !e.trim().is_empty() => format!("{base}: {}", e.trim()),
        _ => base,
    }
}

/// Whether a session ended because its helper failed: Sheepy's chat, a
/// finished terminal, its agent ended with an error (not `/exit`, not a
/// stop); or a kept one herdr-core put a shell in place of
/// (`not_recovered`: herdr-core does so for a helper killed by a signal,
/// one lost again at once, or one whose folder is gone).
pub fn crashed(s: &Session) -> bool {
    match &s.now {
        Now::Ended {
            reason,
            exit_code,
            error,
            ..
        } => {
            s.helper_key.is_some()
                && (reason == "not_recovered"
                    || matches!(reason.as_str(), "exited" | "signaled")
                        && (error.is_some()
                            || exit_code.is_some_and(|c| c != 0)
                            || reason == "signaled"))
        }
        _ => false,
    }
}

/// What's known besides herdr-core's picture, for `decide`.
pub struct Known<'a> {
    pub archive: &'a [Archived],
    pub forks: &'a [Fork],
    pub actions: &'a [Action],
    /// Each conversation's retries (from the events).
    pub retries: &'a HashMap<String, Vec<Retried>>,
    pub helper_version: i64,
}

/// A retry of a conversation, from its `retried` event.
#[derive(Debug, Clone, PartialEq)]
pub struct Retried {
    pub at: i64,
    /// The terminal Sheepy ended first, by its address and `created_ms`:
    /// the shell herdr-core put where its helper was.
    pub ended: Option<(String, Option<i64>)>,
    /// Whether it counts as one of the `RETRIES`: not when herdr-core was
    /// busy and nothing started (decision 20: busy is never failed).
    pub counted: bool,
}

/// What to do on machine `machine` now: nothing unless it's `settled`.
/// `sessions`: every session (view.rs); `picture`: herdr-core's.
pub fn decide(
    machine: &MachineNow,
    sessions: &[Session],
    picture: &Picture,
    helpers: &super::view::Helpers,
    known: &Known,
    now: i64,
) -> Vec<Plan> {
    if !settled(machine, now) {
        return vec![];
    }
    let name = machine.name.as_str();
    let busy: HashSet<&str> = known
        .actions
        .iter()
        .filter(|a| a.machine == name)
        .filter_map(|a| a.session.as_deref())
        .collect();
    let busy_address: HashSet<&str> = known
        .actions
        .iter()
        .filter_map(|a| a.detail["address"].as_str())
        .collect();
    let archived: HashMap<(&str, &str), &Archived> = known
        .archive
        .iter()
        .filter(|a| a.machine == name)
        .map(|a| ((a.agent.as_str(), a.agent_session_id.as_str()), a))
        .collect();
    let forked: HashMap<(&str, &str), &Fork> = known
        .forks
        .iter()
        .filter(|f| f.machine == name)
        .map(|f| ((f.agent.as_str(), f.agent_session_id.as_str()), f))
        .collect();
    let mut plans = vec![];
    // Every terminal of a conversation, for Tidy.
    let mut finished_of: HashMap<(String, String), Vec<String>> = HashMap::new();
    for t in picture.on(name) {
        if t["state"] != "live"
            && let Some(s) = super::view::session_of(t, helpers)
            && let (Some(asid), Some(a)) = (s.agent_session_id.clone(), s.address.clone())
        {
            finished_of
                .entry((s.agent.clone(), asid))
                .or_default()
                .push(a);
        }
    }
    for s in sessions.iter().filter(|s| s.machine == name) {
        let Some(address) = s.address.clone() else {
            continue;
        };
        if busy.contains(s.name_key().as_str()) || busy_address.contains(address.as_str()) {
            continue;
        }
        let asid = s.agent_session_id.clone();
        match &s.now {
            Now::Running { status, .. } => {
                if s.sheepys
                    && let Some(c) = &asid
                    && s.labelled.as_ref() != Some(c)
                {
                    plans.push(Plan::Label {
                        address: address.clone(),
                        created_ms: s.created_ms,
                        conversation: c.clone(),
                        before: s.labelled.clone(),
                    });
                    continue;
                }
                let labelled_parent = picture.terminals[&address]["labels"][FORKED_FROM_LABEL]
                    .as_str()
                    .filter(|p| !p.is_empty());
                if s.sheepys
                    && labelled_parent.is_none()
                    && let Some(c) = &asid
                    && let Some(f) = forked.get(&(s.agent.as_str(), c.as_str()))
                {
                    plans.push(Plan::LabelFork {
                        address: address.clone(),
                        created_ms: s.created_ms,
                        parent: f.parent.clone(),
                        at: f.at.clone(),
                    });
                    continue;
                }
                if let Some(c) = &asid
                    && let Some(parent) = labelled_parent
                    && parent != c
                    && !forked.contains_key(&(s.agent.as_str(), c.as_str()))
                {
                    plans.push(Plan::Fork {
                        address: address.clone(),
                        fork: ForkOf {
                            machine: name.into(),
                            agent: s.agent.clone(),
                            child: c.clone(),
                            parent: parent.into(),
                            at: picture.terminals[&address]["labels"][FORKED_AT_LABEL]
                                .as_str()
                                .filter(|a| !a.is_empty())
                                .map(String::from),
                        },
                    });
                    continue;
                }
                if let Some(c) = &asid {
                    let key = (s.agent.clone(), c.clone());
                    let old = finished_of.get(&key).cloned().unwrap_or_default();
                    // A close's row with the conversation running is a
                    // violation the check shows, never tidied away.
                    let in_archive = archived
                        .get(&(s.agent.as_str(), c.as_str()))
                        .is_some_and(|a| !a.closed);
                    if in_archive || !old.is_empty() {
                        plans.push(Plan::Tidy {
                            machine: name.into(),
                            agent: s.agent.clone(),
                            conversation: c.clone(),
                            live: address.clone(),
                            archived: in_archive,
                            finished: old,
                        });
                        continue;
                    }
                }
                let older = s.helper_version.is_some_and(|v| v < known.helper_version);
                if older
                    && s.helper_state.as_deref() == Some("idle")
                    && status.as_deref().is_none_or(|x| x == "idle")
                {
                    plans.push(Plan::MoveHelper {
                        address,
                        created_ms: s.created_ms,
                    });
                }
            }
            Now::Recovering { .. } => {}
            Now::Ended { reason, at, .. } => {
                let Some(c) = &asid else { continue };
                // Told already: archived at or after this end.
                if archived
                    .get(&(s.agent.as_str(), c.as_str()))
                    .is_some_and(|a| a.ended >= *at)
                {
                    continue;
                }
                let retried = known.retries.get(c).map(Vec::as_slice).unwrap_or_default();
                // Sheepy ended this shell to start its helper again, and the
                // start failed: the end is the helper's still, not a stop.
                let this = Some((address.clone(), s.created_ms));
                let reason = if retried.iter().any(|r| r.ended == this) {
                    "not_recovered"
                } else {
                    reason.as_str()
                };
                let crashed = reason == "not_recovered" || crashed(s);
                if crashed {
                    let tries = retried
                        .iter()
                        .filter(|r| r.counted && now - r.at <= RETRY_WINDOW_MS)
                        .count();
                    if tries < RETRIES {
                        if now >= at + retry_after_ms(tries) {
                            plans.push(Plan::Retry {
                                address,
                                created_ms: s.created_ms,
                                attempt: tries,
                                stop: reason == "not_recovered",
                            });
                        }
                        continue;
                    }
                }
                let (code, error) = match &s.now {
                    Now::Ended {
                        exit_code, error, ..
                    } => (*exit_code, error.clone()),
                    _ => (None, None),
                };
                let mut why = why_words(reason, code, error.as_deref());
                if crashed {
                    why = format!("{why}; it was started again {RETRIES} times");
                }
                plans.push(Plan::Archive {
                    address,
                    created_ms: s.created_ms,
                    why,
                    stop: reason == "not_recovered",
                });
            }
            Now::Archived { .. } => {}
        }
    }
    for group in copies(picture, helpers) {
        if group[0].machine != name {
            continue;
        }
        if let Some(later) = group[1..]
            .iter()
            .find(|s| s.sheepys && !busy_address.contains(s.address.as_deref().unwrap_or("")))
        {
            plans.push(Plan::StopCopy {
                address: later.address.clone().unwrap_or_default(),
                created_ms: later.created_ms,
                keep: group[0].address.clone().unwrap_or_default(),
            });
        }
    }
    plans
}

pub fn place(machine: &str) -> String {
    if machine.is_empty() {
        "this computer".into()
    } else {
        machine.into()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::sessions::record::tests::archived;
    use crate::sessions::view::tests::{helper_labels, terminal};
    use crate::sessions::view::{Helpers, sessions};
    use serde_json::{Value, json};

    pub(crate) const NOW: i64 = 1_000_000_000;

    pub(crate) fn machine(name: &str) -> MachineNow {
        MachineNow {
            name: name.into(),
            state: "connected".into(),
            since: Some(NOW - 60_000),
            helpers_at: Some(NOW - 1_000),
            ..Default::default()
        }
    }

    fn picture(ts: Vec<Value>) -> Picture {
        let mut p = Picture::default();
        p.apply(&json!({"seq": 1, "terminals": ts}));
        p
    }

    struct World {
        picture: Picture,
        helpers: Helpers,
        archive: Vec<Archived>,
        forks: Vec<Fork>,
        actions: Vec<Action>,
        retries: HashMap<String, Vec<Retried>>,
    }

    impl World {
        fn new(ts: Vec<Value>) -> World {
            World {
                picture: picture(ts),
                helpers: Helpers::new(),
                archive: vec![],
                forks: vec![],
                actions: vec![],
                retries: HashMap::new(),
            }
        }
        fn helper(mut self, key: &str, state: Value) -> World {
            self.helpers.insert((String::new(), key.into()), state);
            self
        }
        fn plans_on(&self, m: &MachineNow, now: i64) -> Vec<Plan> {
            let all = sessions(&self.picture, &self.helpers, &self.archive, &self.forks);
            let known = Known {
                archive: &self.archive,
                forks: &self.forks,
                actions: &self.actions,
                retries: &self.retries,
                helper_version: 8,
            };
            decide(m, &all, &self.picture, &self.helpers, &known, now)
        }
        fn plans(&self) -> Vec<Plan> {
            self.plans_on(&machine(""), NOW)
        }
    }

    fn labelled(asid: &str) -> Value {
        json!({"sheepy.helper": "k1", "sheepy.agent": "claude", "sheepy.agent_session_id": asid})
    }

    fn here(a: Archived) -> Archived {
        Archived {
            machine: String::new(),
            ..a
        }
    }

    /// Retries at `at`, of a helper that failed (no shell ended).
    fn tried(at: &[i64]) -> Vec<Retried> {
        at.iter()
            .map(|&at| Retried {
                at,
                ended: None,
                counted: true,
            })
            .collect()
    }

    fn ended(mut t: Value, reason: &str, code: Option<i64>) -> Value {
        t["state"] = json!("finished");
        t["reason"] = json!(reason);
        t["exit_code"] = json!(code);
        t["finished_ms"] = json!(NOW - 60_000);
        t
    }

    #[test]
    fn nothing_is_done_on_a_machine_that_hasnt_settled_in_this_connection() {
        let w = World::new(vec![ended(
            terminal("t1", labelled("c1"), "live"),
            "exited",
            Some(0),
        )]);
        assert_eq!(w.plans().len(), 1);
        let mut m = machine("");
        m.since = Some(NOW - 2_000);
        assert!(w.plans_on(&m, NOW).is_empty(), "not settled");
        let mut m = machine("");
        m.helpers_at = Some(NOW - 120_000);
        assert!(
            w.plans_on(&m, NOW).is_empty(),
            "helpers read in an earlier connection"
        );
        let mut m = machine("");
        m.state = "disconnected".into();
        assert!(w.plans_on(&m, NOW).is_empty());
        // Another machine's terminals are its own loop's.
        assert!(w.plans_on(&machine("devdesk"), NOW).is_empty());
    }

    #[test]
    fn a_conversation_the_helper_tells_is_labelled_and_relabelled_after_clear() {
        let w = World::new(vec![terminal("t1", helper_labels("k1"), "live")]).helper(
            "k1",
            json!({"session": "c1", "state": "idle", "version": 8}),
        );
        assert_eq!(
            w.plans(),
            [Plan::Label {
                address: "t1".into(),
                created_ms: Some(100),
                conversation: "c1".into(),
                before: None
            }]
        );
        let w = World::new(vec![terminal("t1", labelled("c1"), "live")]).helper(
            "k1",
            json!({"session": "c2", "state": "idle", "version": 8}),
        );
        assert_eq!(
            w.plans(),
            [Plan::Label {
                address: "t1".into(),
                created_ms: Some(100),
                conversation: "c2".into(),
                before: Some("c1".into())
            }]
        );
        // Labelled as it is: nothing.
        let w = World::new(vec![terminal("t1", labelled("c1"), "live")]).helper(
            "k1",
            json!({"session": "c1", "state": "idle", "version": 8}),
        );
        assert!(w.plans().is_empty());
    }

    #[test]
    fn a_running_session_is_left_to_herdr_core_even_while_it_recovers() {
        let mut t = terminal("t1", labelled("c1"), "live");
        t["pid"] = Value::Null;
        t["reason"] = json!("holder_lost");
        let w = World::new(vec![t]).helper(
            "k1",
            json!({"session": "c1", "state": "working", "version": 8}),
        );
        assert!(w.plans().is_empty(), "never resumed by Sheepy");
    }

    #[test]
    fn a_final_end_is_archived_and_told_once() {
        for (reason, code, why) in [
            ("exited", Some(0), "its agent quit"),
            ("killed", None, "it was stopped outside Sheepy"),
            ("holder_lost", None, "herdr-core lost its terminal"),
            ("host_shutdown", None, "the computer shut down"),
        ] {
            let w = World::new(vec![ended(
                terminal("t1", labelled("c1"), "live"),
                reason,
                code,
            )]);
            assert_eq!(
                w.plans(),
                [Plan::Archive {
                    address: "t1".into(),
                    created_ms: Some(100),
                    why: why.into(),
                    stop: false
                }],
                "{reason}"
            );
            // Archived at that end: told already.
            let mut w = w;
            let mut a = here(archived("c1", false));
            a.ended = NOW - 60_000;
            w.archive = vec![a.clone()];
            assert!(w.plans().is_empty());
            // An earlier end's row: this end is new.
            a.ended = NOW - 120_000;
            w.archive = vec![a];
            assert_eq!(w.plans().len(), 1);
        }
    }

    #[test]
    fn a_close_in_the_journal_is_left_to_it() {
        let mut w = World::new(vec![ended(
            terminal("t1", labelled("c1"), "live"),
            "killed",
            None,
        )]);
        w.actions = vec![Action {
            id: 1,
            session: Some("c1".into()),
            machine: "".into(),
            kind: "close".into(),
            state: "running".into(),
            step: Some("killed".into()),
            detail: json!({"address": "t1"}),
            attempts: 0,
            retry_at: None,
            error: None,
            started: NOW,
        }];
        assert!(w.plans().is_empty());
    }

    #[test]
    fn a_failed_helper_is_started_again_twice_then_told() {
        let t = ended(terminal("t1", labelled("c1"), "live"), "exited", Some(1));
        let mut w = World::new(vec![t]).helper("k1", json!({"session": "c1", "state": "exited", "error": "the helper stopped: boom", "version": 8}));
        assert_eq!(
            w.plans(),
            [Plan::Retry {
                address: "t1".into(),
                created_ms: Some(100),
                attempt: 0,
                stop: false
            }]
        );
        // The second, 30 s after it ended.
        w.retries.insert("c1".into(), tried(&[NOW - 50_000]));
        assert_eq!(
            w.plans(),
            [Plan::Retry {
                address: "t1".into(),
                created_ms: Some(100),
                attempt: 1,
                stop: false
            }]
        );
        assert!(
            w.plans_on(&machine(""), NOW - 40_000).is_empty(),
            "not due yet"
        );
        w.retries
            .insert("c1".into(), tried(&[NOW - 50_000, NOW - 20_000]));
        let plans = w.plans();
        assert!(
            matches!(&plans[..], [Plan::Archive { why, .. }] if why.contains("boom") && why.contains("2 times")),
            "{plans:?}"
        );
        // An /exit isn't a failure; nor is a session without a helper.
        let w = World::new(vec![ended(
            terminal("t1", labelled("c1"), "live"),
            "exited",
            Some(0),
        )])
        .helper(
            "k1",
            json!({"session": "c1", "state": "exited", "version": 8}),
        );
        assert!(matches!(&w.plans()[..], [Plan::Archive { .. }]));
    }

    /// herdr-core puts a shell in place of a kept helper it doesn't start
    /// again: one killed by a signal (it doesn't use the helper's OSC 7577
    /// command then), lost again at once, or whose folder is gone. That's
    /// the helper failing (decision 11): its shell ended and it's started
    /// again, twice, as a failed helper is; then it's stopped and told.
    #[test]
    fn a_helper_back_as_a_shell_is_started_again_twice_then_stopped_and_told() {
        let mut t =
            super::super::view::tests::back_as_a_shell(terminal("t1", labelled("c1"), "live"));
        // The shell came 40 s ago (herdr-core's status time for it).
        t["status_ms"] = json!(NOW - 40_000);
        let mut w = World::new(vec![t]);
        let retry = |attempt| Plan::Retry {
            address: "t1".into(),
            created_ms: Some(100),
            attempt,
            stop: true,
        };
        assert_eq!(w.plans(), [retry(0)]);
        assert!(
            w.plans_on(&machine(""), NOW - 36_000).is_empty(),
            "5 s after the shell came, not before"
        );
        w.retries.insert("c1".into(), tried(&[NOW - 50_000]));
        assert_eq!(w.plans(), [retry(1)]);
        w.retries
            .insert("c1".into(), tried(&[NOW - 50_000, NOW - 20_000]));
        let plans = w.plans();
        assert!(
            matches!(&plans[..], [Plan::Archive { stop: true, why, .. }]
                if why == "its helper stopped and didn't come back; it was started again 2 times"),
            "{plans:?}"
        );
        // Not a helper's: a terminal agent's shell is the person's.
        let mut t =
            super::super::view::tests::back_as_a_shell(terminal("t1", labelled("c1"), "live"));
        t["labels"]
            .as_object_mut()
            .unwrap()
            .remove(super::super::view::HELPER_LABEL);
        let w = World::new(vec![t]);
        assert!(
            !w.plans()
                .iter()
                .any(|p| matches!(p, Plan::Retry { .. } | Plan::Archive { .. })),
            "{:?}",
            w.plans()
        );
    }

    /// A shell Sheepy ended to start its helper again, the start failing,
    /// finished `killed` by Sheepy's own end: still the helper's end. It's
    /// started again once more, then stopped and told in the helper's
    /// words, never "stopped outside Sheepy". A terminal killed outside
    /// Sheepy (no retry ended it, or one ended another terminal, or the
    /// one at this address before) is a stop, as ever.
    #[test]
    fn a_shell_sheepy_ended_to_start_its_helper_again_is_still_the_helpers_end() {
        let t = super::super::view::tests::back_as_a_shell(terminal("t1", labelled("c1"), "live"));
        let killed = ended(t, "killed", None);
        let ended_shell = |at, address: &str, created_ms| Retried {
            at,
            ended: Some((address.into(), created_ms)),
            counted: true,
        };
        let mut w = World::new(vec![killed]);
        w.retries.insert(
            "c1".into(),
            vec![ended_shell(NOW - 55_000, "t1", Some(100))],
        );
        assert_eq!(
            w.plans(),
            [Plan::Retry {
                address: "t1".into(),
                created_ms: Some(100),
                attempt: 1,
                stop: true
            }]
        );
        w.retries.insert(
            "c1".into(),
            vec![
                ended_shell(NOW - 55_000, "t1", Some(100)),
                ended_shell(NOW - 20_000, "t1", Some(100)),
            ],
        );
        let plans = w.plans();
        assert!(
            matches!(&plans[..], [Plan::Archive { stop: true, why, .. }]
                if why == "its helper stopped and didn't come back; it was started again 2 times"),
            "{plans:?}"
        );
        // Older than the retries' window, the end is Sheepy's still: it's
        // started again afresh.
        w.retries.insert(
            "c1".into(),
            vec![ended_shell(NOW - RETRY_WINDOW_MS - 1, "t1", Some(100))],
        );
        assert!(
            matches!(
                &w.plans()[..],
                [Plan::Retry {
                    attempt: 0,
                    stop: true,
                    ..
                }]
            ),
            "{:?}",
            w.plans()
        );
        for other in [
            vec![],
            tried(&[NOW - 55_000]),
            vec![ended_shell(NOW - 55_000, "t2", Some(100))],
            vec![ended_shell(NOW - 55_000, "t1", Some(99))],
        ] {
            w.retries.insert("c1".into(), other.clone());
            let plans = w.plans();
            assert!(
                matches!(&plans[..], [Plan::Archive { stop: false, why, .. }]
                    if why == "it was stopped outside Sheepy"),
                "{other:?}: {plans:?}"
            );
        }
    }

    #[test]
    fn running_again_it_leaves_the_archive_and_its_old_terminals_go() {
        let old = ended(terminal("t1", labelled("c1"), "live"), "exited", Some(0));
        let mut new = terminal("t2", labelled("c1"), "live");
        new["created_ms"] = json!(500);
        let mut w = World::new(vec![old, new.clone()]).helper(
            "k1",
            json!({"session": "c1", "state": "idle", "version": 8}),
        );
        w.archive = vec![here(archived("c1", false))];
        assert_eq!(
            w.plans(),
            [Plan::Tidy {
                machine: "".into(),
                agent: "claude".into(),
                conversation: "c1".into(),
                live: "t2".into(),
                archived: true,
                finished: vec!["t1".into()]
            }]
        );
        w.archive = vec![here(archived("c1", true))];
        assert_eq!(
            w.plans(),
            [Plan::Tidy {
                machine: "".into(),
                agent: "claude".into(),
                conversation: "c1".into(),
                live: "t2".into(),
                archived: false,
                finished: vec!["t1".into()]
            }],
            "a close's row stays: the check shows it"
        );
        // Nothing to tidy: no plan at all.
        let mut w = World::new(vec![new]).helper(
            "k1",
            json!({"session": "c1", "state": "idle", "version": 8}),
        );
        w.archive = vec![here(archived("c1", true))];
        assert!(w.plans().is_empty());
    }

    #[test]
    fn a_forks_link_is_kept_once_it_has_its_conversation() {
        let mut labels = labelled("child");
        labels["sheepy.forked_from"] = json!("parent");
        labels["sheepy.forked_at"] = json!("m4");
        let mut w = World::new(vec![terminal("t1", labels, "live")]).helper(
            "k1",
            json!({"session": "child", "state": "idle", "version": 8}),
        );
        assert_eq!(
            w.plans(),
            [Plan::Fork {
                address: "t1".into(),
                fork: ForkOf {
                    machine: "".into(),
                    agent: "claude".into(),
                    child: "child".into(),
                    parent: "parent".into(),
                    at: Some("m4".into())
                }
            }]
        );
        w.forks = vec![Fork {
            machine: "".into(),
            agent: "claude".into(),
            agent_session_id: "child".into(),
            parent: "parent".into(),
            at: Some("m4".into()),
            made: 1,
        }];
        assert!(w.plans().is_empty());
    }

    #[test]
    fn a_second_copy_sheepy_started_is_stopped_one_outside_isnt() {
        let a = terminal("t1", labelled("c1"), "live");
        let mut b = terminal("t2", labelled("c1"), "live");
        b["created_ms"] = json!(500);
        let w = World::new(vec![a.clone(), b]).helper(
            "k1",
            json!({"session": "c1", "state": "idle", "version": 8}),
        );
        assert_eq!(
            w.plans(),
            [Plan::StopCopy {
                address: "t2".into(),
                created_ms: Some(500),
                keep: "t1".into()
            }]
        );
        let mut outside = terminal("t2", json!({}), "live");
        outside["argv"] = json!(["claude", "--resume", "c1c1c1c1-0"]);
        outside["created_ms"] = json!(500);
        let mut a = a;
        a["labels"]["sheepy.agent_session_id"] = json!("c1c1c1c1-0");
        let w = World::new(vec![a, outside]).helper(
            "k1",
            json!({"session": "c1c1c1c1-0", "state": "idle", "version": 8}),
        );
        assert!(w.plans().is_empty());
    }

    #[test]
    fn an_idle_session_on_an_older_helper_is_moved() {
        let w = World::new(vec![terminal("t1", labelled("c1"), "live")]).helper(
            "k1",
            json!({"session": "c1", "state": "idle", "version": 7}),
        );
        assert_eq!(
            w.plans(),
            [Plan::MoveHelper {
                address: "t1".into(),
                created_ms: Some(100)
            }]
        );
        let w = World::new(vec![terminal("t1", labelled("c1"), "live")]).helper(
            "k1",
            json!({"session": "c1", "state": "working", "version": 7}),
        );
        assert!(w.plans().is_empty(), "only once it's idle");
    }

    #[test]
    fn the_words_for_each_reason() {
        assert_eq!(
            why_words("exited", Some(2), None),
            "its agent stopped with code 2"
        );
        assert_eq!(
            why_words("exited", Some(1), Some("boom")),
            "its agent stopped with code 1: boom"
        );
        assert_eq!(
            why_words("server_stop", None, None),
            "herdr-core was stopped"
        );
        assert_eq!(why_words("something_new", None, None), "something new");
    }
}
