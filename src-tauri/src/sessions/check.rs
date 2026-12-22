//! The check that never stops (docs/design/sessions.md, "Reliability"):
//! what isn't as it should be, from the record and the last pass's facts.
//! Each is written down as a "violation" event; in phase 1 that's all.

use super::decide::{FRESH_MS, live, undecided};
use super::record::{Action, EndKind, Intent, Machine, Run, Session};
use serde::Serialize;
use std::collections::HashMap;

/// How long something may be off before it's a violation: long enough for
/// the reconciler to have mended it.
pub const GRACE_MS: i64 = 10 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Violation {
    /// What's wrong: `two_live`, `closed_running`, `open_not_running`,
    /// `action_stuck`, `run_undecided`, `stale_facts`, `untold`.
    pub kind: &'static str,
    pub session_id: Option<String>,
    pub machine: String,
    /// What it's about (a run, a terminal), so the same one is said once.
    pub about: String,
}

/// Everything that's off now; `untold`: (machine, address) of agents
/// whose conversation couldn't be told in the last pass.
pub fn check(
    sessions: &[Session],
    runs: &[Run],
    machines: &[Machine],
    actions: &[Action],
    untold: &[(String, String)],
    now: i64,
) -> Vec<Violation> {
    let machines: HashMap<&str, &Machine> = machines.iter().map(|m| (m.name.as_str(), m)).collect();
    let mut out = vec![];
    let v = |kind, s: Option<&str>, machine: &str, about: String| Violation {
        kind,
        session_id: s.map(String::from),
        machine: machine.to_string(),
        about,
    };
    for m in machines.values() {
        if m.state == "connected" && now - m.seen > FRESH_MS {
            out.push(v(
                "stale_facts",
                None,
                &m.name,
                format!("last listed {}s ago", (now - m.seen) / 1000),
            ));
        }
    }
    for s in sessions {
        let Some(m) = machines.get(s.machine.as_str()) else {
            continue;
        };
        // Only from a machine that answers: one away says nothing.
        if m.state != "connected" {
            continue;
        }
        let mine: Vec<&Run> = runs
            .iter()
            .filter(|r| r.session_id == s.id && r.machine == s.machine)
            .collect();
        let alive: Vec<&&Run> = mine.iter().filter(|r| live(r, m)).collect();
        if alive.len() > 1 {
            let ids: Vec<String> = alive
                .iter()
                .map(|r| r.terminal_id.clone().unwrap_or_default())
                .collect();
            out.push(v("two_live", Some(&s.id), &s.machine, ids.join(",")));
        }
        if s.intent == Intent::Closed && !alive.is_empty() {
            out.push(v(
                "closed_running",
                Some(&s.id),
                &s.machine,
                alive[0].terminal_id.clone().unwrap_or_default(),
            ));
        }
        if s.intent == Intent::Open && alive.is_empty() && !mine.iter().any(|r| r.ended.is_none()) {
            let last = mine
                .iter()
                .filter(|r| r.ended.is_some())
                .max_by_key(|r| (r.ended, r.id));
            let since = match last {
                Some(r) if r.end_kind == Some(EndKind::Lost) => r.ended,
                Some(_) => None,
                // Never seen running: since it was last changed.
                None => Some(s.changed),
            };
            if since.is_some_and(|t| now - t > GRACE_MS) {
                let about = last
                    .map(|r| format!("run {}", r.id))
                    .unwrap_or_else(|| "never seen running".into());
                out.push(v("open_not_running", Some(&s.id), &s.machine, about));
            }
        }
        for r in mine
            .iter()
            .filter(|r| undecided(r, m) && m.seen - r.seen > GRACE_MS)
        {
            out.push(v(
                "run_undecided",
                Some(&s.id),
                &s.machine,
                format!("run {}", r.id),
            ));
        }
    }
    for a in actions.iter().filter(|a| now - a.started > GRACE_MS) {
        out.push(v(
            "action_stuck",
            a.session_id.as_deref(),
            &a.machine,
            format!("action {} ({})", a.id, a.kind),
        ));
    }
    for (machine, address) in untold {
        out.push(v("untold", None, machine, address.clone()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::decide::tests::{machine, run, session};

    const NOW: i64 = 1_000_000_000;

    fn kinds(v: &[Violation]) -> Vec<&'static str> {
        v.iter().map(|v| v.kind).collect()
    }

    #[test]
    fn as_it_should_be_says_nothing() {
        assert_eq!(
            check(
                &[session("a", Intent::Open)],
                &[run(1, "a", 0, NOW)],
                &[machine(NOW)],
                &[],
                &[],
                NOW
            ),
            []
        );
    }

    #[test]
    fn two_copies_and_a_closed_one_running() {
        let runs = [
            run(1, "a", 0, NOW),
            run(2, "a", 5, NOW),
            run(3, "b", 0, NOW),
        ];
        let s = [session("a", Intent::Open), session("b", Intent::Closed)];
        let v = check(&s, &runs, &[machine(NOW)], &[], &[], NOW);
        assert_eq!(kinds(&v), ["two_live", "closed_running"]);
        assert_eq!(v[0].about, "t1,t2");
    }

    #[test]
    fn open_but_not_running_after_its_grace() {
        let s = [session("a", Intent::Open)];
        let mut lost = run(1, "a", 0, 10);
        lost.ended = Some(NOW - GRACE_MS + 1);
        lost.end_kind = Some(EndKind::Lost);
        assert_eq!(
            check(&s, &[lost.clone()], &[machine(NOW)], &[], &[], NOW),
            [],
            "within its grace"
        );
        lost.ended = Some(NOW - GRACE_MS - 1);
        assert_eq!(
            kinds(&check(&s, &[lost.clone()], &[machine(NOW)], &[], &[], NOW)),
            ["open_not_running"]
        );
        // Quit: the person ended it there; that's as it should be.
        lost.end_kind = Some(EndKind::Quit);
        assert_eq!(check(&s, &[lost], &[machine(NOW)], &[], &[], NOW), []);
        // Never seen running since long ago.
        assert_eq!(
            kinds(&check(&s, &[], &[machine(NOW)], &[], &[], NOW)),
            ["open_not_running"]
        );
    }

    #[test]
    fn stuck_undecided_stale_and_untold() {
        let s = [session("a", Intent::Open)];
        let old = run(1, "a", 0, NOW - GRACE_MS - 1);
        let a = Action {
            id: 4,
            session_id: Some("a".into()),
            machine: "vps".into(),
            kind: "resume".into(),
            state: "running".into(),
            attempts: 1,
            retry_at: None,
            error: None,
            started: NOW - GRACE_MS - 1,
        };
        let v = check(
            &s,
            &[old],
            &[machine(NOW)],
            &[a],
            &[("vps".into(), "vps/t9".into())],
            NOW,
        );
        assert_eq!(kinds(&v), ["run_undecided", "action_stuck", "untold"]);
        let v = check(
            &s,
            &[run(1, "a", 0, NOW - 60_000)],
            &[machine(NOW - 60_000)],
            &[],
            &[],
            NOW,
        );
        assert_eq!(kinds(&v), ["stale_facts"]);
    }

    #[test]
    fn a_machine_away_says_nothing_of_its_sessions() {
        let mut m = machine(NOW - GRACE_MS * 3);
        m.state = "unreachable".into();
        assert_eq!(
            check(&[session("a", Intent::Open)], &[], &[m], &[], &[], NOW),
            []
        );
    }
}
