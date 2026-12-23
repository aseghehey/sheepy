//! The check on every pass (docs/design/sessions-plan.md, decision 22):
//! what isn't as it should be on a machine, from herdr-core's picture, the
//! helpers' states, the archive, the forks and the journal. Each is
//! written down as a "violation" event and shown; none is mended here.
//!
//! Only on a machine that has settled in its current connection (watch.rs
//! asks only then): one that's away says nothing of its sessions.

use super::record::{Action, Archived, Fork};
use super::view::{self, Helpers, Picture};
use serde::Serialize;
use std::collections::HashSet;

/// How long an action may take before it's stuck.
pub const GRACE_MS: i64 = 10 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Violation {
    /// What's wrong: `two_copies` (a conversation runs twice), `closed_running`
    /// (closed in Sheepy, yet it runs), `lost` (it had a terminal; now it
    /// has neither one nor an archive row), `action_stuck`, `fork_mismatch`
    /// (a terminal's fork label isn't the record's).
    pub kind: &'static str,
    /// The conversation it's about, when one.
    pub conversation: Option<String>,
    pub machine: String,
    /// What it's about (terminals, an action), so the same one is said once.
    pub about: String,
}

/// The conversations (agent, id) of Sheepy's sessions with a terminal on
/// `machine` now: what `check` is given next pass as `before`.
pub fn with_terminals(
    machine: &str,
    picture: &Picture,
    helpers: &Helpers,
) -> HashSet<(String, String)> {
    picture
        .on(machine)
        .filter_map(|t| view::session_of(t, helpers))
        .filter(|s| s.sheepys)
        .filter_map(|s| Some((s.agent.clone(), s.agent_session_id.clone()?)))
        .collect()
}

/// Everything that's off on `machine` now. `before`: `with_terminals` as
/// the last pass found it. `lately`: the conversations an action finished
/// on moments ago (`act::HOLD_MS`), which herdr-core's picture may not
/// show yet (its events come after its answers): left alone, as those
/// with an action under way are, until it has caught up.
#[allow(clippy::too_many_arguments)] // what's known, each part of it
pub fn check(
    machine: &str,
    picture: &Picture,
    helpers: &Helpers,
    archive: &[Archived],
    forks: &[Fork],
    actions: &[Action],
    lately: &HashSet<String>,
    before: &HashSet<(String, String)>,
    now: i64,
) -> Vec<Violation> {
    let mut out = vec![];
    let v = |kind, c: Option<&str>, about: String| Violation {
        kind,
        conversation: c.map(String::from),
        machine: machine.to_string(),
        about,
    };
    let acting: HashSet<&str> = actions
        .iter()
        .filter(|a| a.machine == machine)
        .filter_map(|a| a.session.as_deref())
        .chain(lately.iter().map(String::as_str))
        .collect();
    for group in view::copies(picture, helpers) {
        if group[0].machine != machine {
            continue;
        }
        let at: Vec<&str> = group.iter().filter_map(|s| s.address.as_deref()).collect();
        out.push(v(
            "two_copies",
            group[0].agent_session_id.as_deref(),
            at.join(","),
        ));
    }
    let live: Vec<view::Session> = picture
        .on(machine)
        .filter_map(|t| view::session_of(t, helpers))
        .filter(|s| s.live())
        .collect();
    for a in archive.iter().filter(|a| a.machine == machine && a.closed) {
        if acting.contains(a.agent_session_id.as_str()) {
            continue;
        }
        if let Some(s) = live.iter().find(|s| {
            s.agent == a.agent && s.agent_session_id.as_deref() == Some(a.agent_session_id.as_str())
        }) {
            out.push(v(
                "closed_running",
                Some(&a.agent_session_id),
                s.address.clone().unwrap_or_default(),
            ));
        }
    }
    let now_with = with_terminals(machine, picture, helpers);
    let mut lost: Vec<&(String, String)> = before
        .iter()
        .filter(|k| !now_with.contains(*k))
        .filter(|(_, c)| !acting.contains(c.as_str()))
        .filter(|(agent, c)| {
            !archive
                .iter()
                .any(|a| a.machine == machine && &a.agent == agent && &a.agent_session_id == c)
        })
        .collect();
    lost.sort();
    for (agent, c) in lost {
        out.push(v("lost", Some(c), format!("{agent} conversation")));
    }
    for a in actions
        .iter()
        .filter(|a| a.machine == machine && stuck(a, now))
    {
        out.push(v(
            "action_stuck",
            a.session.as_deref(),
            format!("action {} ({})", a.id, a.kind),
        ));
    }
    for (address, label, record) in view::fork_mismatches(picture, forks) {
        if view::machine_of(&address) == machine {
            out.push(v(
                "fork_mismatch",
                None,
                format!("{address}: label {label}, record {record}"),
            ));
        }
    }
    out
}

/// Whether action `a` is stuck at `now`: one waiting has been due for
/// longer than `GRACE_MS` and nothing carried it out (one waiting to try
/// again later, as it was told, isn't); a conversation's running for
/// longer than that. A machine's own while it runs (a herdr-core update,
/// which takes as long as its machines do, each step with its own limit)
/// is judged only once it waits.
fn stuck(a: &Action, now: i64) -> bool {
    match a.state.as_str() {
        "waiting" => now - a.retry_at.unwrap_or(a.started) > GRACE_MS,
        _ => a.session.is_some() && now - a.started > GRACE_MS,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::record::tests::archived;
    use serde_json::{Value, json};

    const NOW: i64 = 1_000_000_000;

    fn t(address: &str, asid: &str, state: &str, created: i64) -> Value {
        json!({
            "address": address, "argv": ["python3"], "cwd": "/srv/shop", "created_ms": created,
            "state": state, "keep": true, "pid": 4, "agent": "python3", "status": {"state": "idle"},
            "labels": {"sheepy.agent_session_id": asid, "sheepy.agent": "claude", "sheepy.helper": format!("k{created}")},
        })
    }

    fn picture(ts: Vec<Value>) -> Picture {
        let mut p = Picture::default();
        p.apply(&json!({"seq": 1, "terminals": ts}));
        p
    }

    fn kinds(v: &[Violation]) -> Vec<&'static str> {
        v.iter().map(|v| v.kind).collect()
    }

    fn on_vps(closed: bool, asid: &str) -> Archived {
        Archived {
            machine: "vps".into(),
            ..archived(asid, closed)
        }
    }

    fn action(session: &str, started: i64) -> Action {
        Action {
            id: 4,
            session: Some(session.into()),
            machine: "vps".into(),
            kind: "close".into(),
            state: "running".into(),
            step: None,
            detail: json!({}),
            attempts: 0,
            retry_at: None,
            error: None,
            started,
        }
    }

    #[test]
    fn as_it_should_be_says_nothing() {
        let p = picture(vec![t("vps/t1", "c1", "live", 1)]);
        let before = with_terminals("vps", &p, &Helpers::new());
        assert_eq!(before.len(), 1);
        let v = check(
            "vps",
            &p,
            &Helpers::new(),
            &[on_vps(false, "c2")],
            &[],
            &[],
            &HashSet::new(),
            &before,
            NOW,
        );
        assert_eq!(v, []);
    }

    #[test]
    fn two_copies_and_a_closed_one_running() {
        let p = picture(vec![
            t("vps/t1", "c1", "live", 1),
            t("vps/t2", "c1", "live", 2),
            t("vps/t3", "c3", "live", 3),
            t("devdesk/t1", "c1", "live", 1),
        ]);
        let v = check(
            "vps",
            &p,
            &Helpers::new(),
            &[on_vps(true, "c3")],
            &[],
            &[],
            &HashSet::new(),
            &HashSet::new(),
            NOW,
        );
        assert_eq!(kinds(&v), ["two_copies", "closed_running"]);
        assert_eq!(v[0].about, "vps/t1,vps/t2");
        assert_eq!(v[1].about, "vps/t3");
        assert_eq!(v[1].conversation.as_deref(), Some("c3"));
        // A reopen under way: not yet a violation.
        let v = check(
            "vps",
            &p,
            &Helpers::new(),
            &[on_vps(true, "c3")],
            &[],
            &[action("c3", NOW)],
            &HashSet::new(),
            &HashSet::new(),
            NOW,
        );
        assert_eq!(kinds(&v), ["two_copies"]);
    }

    /// Closed moments ago: herdr-core's picture may still have it running
    /// (its events come after the close's answers), so it's left alone
    /// until the hold is over; then it's a violation if it still runs.
    /// Gone moments ago, likewise.
    #[test]
    fn a_conversation_acted_on_moments_ago_waits_for_the_picture() {
        let p = picture(vec![t("vps/t3", "c3", "live", 3)]);
        let closed = [on_vps(true, "c3")];
        let lately: HashSet<String> = ["c3".to_string()].into();
        let none = HashSet::new();
        let at = |lately| {
            let before = HashSet::new();
            kinds(&check(
                "vps",
                &p,
                &Helpers::new(),
                &closed,
                &[],
                &[],
                lately,
                &before,
                NOW,
            ))
        };
        assert_eq!(at(&lately), Vec::<&str>::new());
        assert_eq!(at(&none), ["closed_running"]);
        let before = with_terminals("vps", &p, &Helpers::new());
        let gone = picture(vec![]);
        let lost = |lately| {
            kinds(&check(
                "vps",
                &gone,
                &Helpers::new(),
                &[],
                &[],
                &[],
                lately,
                &before,
                NOW,
            ))
        };
        assert_eq!(lost(&lately), Vec::<&str>::new());
        assert_eq!(lost(&none), ["lost"]);
    }

    #[test]
    fn a_conversation_gone_without_an_archive_row_is_lost() {
        let before = picture(vec![
            t("vps/t1", "c1", "finished", 1),
            t("vps/t2", "c2", "live", 2),
        ]);
        let before = with_terminals("vps", &before, &Helpers::new());
        let now = picture(vec![t("vps/t2", "c2", "live", 2)]);
        let v = check(
            "vps",
            &now,
            &Helpers::new(),
            &[],
            &[],
            &[],
            &HashSet::new(),
            &before,
            NOW,
        );
        assert_eq!(kinds(&v), ["lost"]);
        assert_eq!(v[0].conversation.as_deref(), Some("c1"));
        // Archived, or an action on it: as it should be.
        assert_eq!(
            check(
                "vps",
                &now,
                &Helpers::new(),
                &[on_vps(true, "c1")],
                &[],
                &[],
                &HashSet::new(),
                &before,
                NOW
            ),
            []
        );
        assert_eq!(
            check(
                "vps",
                &now,
                &Helpers::new(),
                &[],
                &[],
                &[action("c1", NOW)],
                &HashSet::new(),
                &before,
                NOW
            ),
            []
        );
    }

    #[test]
    fn an_action_running_past_its_grace_is_stuck() {
        let p = picture(vec![]);
        let none = HashSet::new();
        let ok = check(
            "vps",
            &p,
            &Helpers::new(),
            &[],
            &[],
            &[action("c1", NOW - GRACE_MS)],
            &HashSet::new(),
            &none,
            NOW,
        );
        assert_eq!(ok, []);
        let v = check(
            "vps",
            &p,
            &Helpers::new(),
            &[],
            &[],
            &[action("c1", NOW - GRACE_MS - 1)],
            &HashSet::new(),
            &none,
            NOW,
        );
        assert_eq!(kinds(&v), ["action_stuck"]);
        assert_eq!(v[0].about, "action 4 (close)");
        // Another machine's: its own check's.
        assert_eq!(
            check(
                "devdesk",
                &p,
                &Helpers::new(),
                &[],
                &[],
                &[action("c1", 0)],
                &HashSet::new(),
                &none,
                NOW
            ),
            []
        );
    }

    /// One waiting to try again later, as it was told, isn't stuck,
    /// however long ago it began; one due long ago that nothing carried
    /// out is. A machine's own (a herdr-core update) isn't while it runs.
    #[test]
    fn only_an_action_overdue_or_running_too_long_is_stuck() {
        let p = picture(vec![]);
        let none = HashSet::new();
        let judge = |a: Action| {
            kinds(&check(
                "vps",
                &p,
                &Helpers::new(),
                &[],
                &[],
                &[a],
                &HashSet::new(),
                &none,
                NOW,
            ))
        };
        let waiting = |retry_at: i64| Action {
            state: "waiting".into(),
            retry_at: Some(retry_at),
            ..action("c1", NOW - 3 * GRACE_MS)
        };
        assert!(judge(waiting(NOW + 60_000)).is_empty(), "due later");
        assert!(
            judge(waiting(NOW - GRACE_MS)).is_empty(),
            "due, within its grace"
        );
        assert_eq!(judge(waiting(NOW - GRACE_MS - 1)), ["action_stuck"]);
        let update = Action {
            session: None,
            kind: "core_update".into(),
            ..action("c1", NOW - 3 * GRACE_MS)
        };
        assert!(judge(update.clone()).is_empty(), "an update running");
        assert!(
            judge(Action {
                state: "waiting".into(),
                retry_at: Some(NOW + 60_000),
                ..update.clone()
            })
            .is_empty(),
            "waiting for a machine to come back"
        );
        assert_eq!(
            judge(Action {
                state: "waiting".into(),
                retry_at: Some(NOW - GRACE_MS - 1),
                ..update
            }),
            ["action_stuck"],
            "due long ago: nothing carries it out"
        );
    }

    #[test]
    fn a_fork_label_that_isnt_the_records_is_found() {
        let mut child = t("vps/t1", "child", "live", 1);
        child["labels"]["sheepy.forked_from"] = json!("wrong");
        let p = picture(vec![child]);
        let forks = [Fork {
            machine: "vps".into(),
            agent: "claude".into(),
            agent_session_id: "child".into(),
            parent: "parent".into(),
            at: None,
            made: 1,
        }];
        let v = check(
            "vps",
            &p,
            &Helpers::new(),
            &[],
            &forks,
            &[],
            &HashSet::new(),
            &HashSet::new(),
            NOW,
        );
        assert_eq!(kinds(&v), ["fork_mismatch"]);
        assert_eq!(v[0].about, "vps/t1: label wrong, record parent");
    }
}
