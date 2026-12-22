//! What the reconciler would do (docs/design/sessions.md, "The reconciler's
//! rules"): a pure function of the record, so every row of the table is a
//! test. Phase 1 only writes these down ("would" events); nothing acts.
//!
//! It decides only from fresh facts: a machine connected, listed within
//! `FRESH_MS` and settled for `SETTLE_MS` (after it came back, or a holder
//! appeared). A run is live when it was seen in its machine's last whole
//! list; one unended but missing from that list is undecided, and nothing is
//! decided for its session until the observer tells how it ended.

use super::observe::SETTLE_MS;
use super::record::{Action, EndKind, Intent, Machine, Run, Session, StartedBy};
use serde::Serialize;
use std::collections::HashMap;

/// How old a machine's last whole list may be for its facts to count.
pub const FRESH_MS: i64 = 45_000;

/// How long after it was last seen a lost session is reopened on its own;
/// after that it's offered (Decisions: within 14 days).
pub const REOPEN_WITHIN_MS: i64 = 14 * 24 * 3600 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Would {
    /// Stop run `run`: a second copy Sheepy started, or a closed session's.
    Stop { run: i64 },
    /// A second copy started outside Sheepy: shown, not stopped (Decisions).
    Show { run: i64 },
    /// Start it again where it was: it was lost.
    Resume,
    /// Offer to start it again: lost too long ago to do it unasked.
    OfferResume,
    /// Move run `run` to the current helper: it's idle on an older one.
    MoveHelper { run: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Plan {
    pub session_id: String,
    pub machine: String,
    pub would: Would,
    pub why: String,
}

/// Whether machine `m`'s facts can be decided from, now.
pub fn fresh(m: &Machine, now: i64) -> bool {
    m.state == "connected"
        && now - m.seen <= FRESH_MS
        && m.settled.is_some_and(|s| now - s >= SETTLE_MS)
}

/// Seen in its machine's last whole list.
pub fn live(r: &Run, m: &Machine) -> bool {
    r.ended.is_none() && r.seen >= m.seen
}

/// Unended, but missing from its machine's last whole list.
pub fn undecided(r: &Run, m: &Machine) -> bool {
    r.ended.is_none() && r.seen < m.seen
}

/// Everything the reconciler would do now, one plan at most per session;
/// `helper_version`: the helper this Sheepy starts.
pub fn decide(
    sessions: &[Session],
    runs: &[Run],
    machines: &[Machine],
    actions: &[Action],
    helper_version: i64,
    now: i64,
) -> Vec<Plan> {
    let machines: HashMap<&str, &Machine> = machines.iter().map(|m| (m.name.as_str(), m)).collect();
    let mut by_session: HashMap<&str, Vec<&Run>> = HashMap::new();
    for r in runs {
        by_session.entry(r.session_id.as_str()).or_default().push(r);
    }
    let busy: std::collections::HashSet<&str> = actions
        .iter()
        .filter_map(|a| a.session_id.as_deref())
        .collect();
    let mut plans = vec![];
    for s in sessions {
        if busy.contains(s.id.as_str()) {
            continue;
        }
        let Some(m) = machines.get(s.machine.as_str()) else {
            continue;
        };
        if !fresh(m, now) {
            continue;
        }
        let mine = by_session.get(s.id.as_str()).cloned().unwrap_or_default();
        if mine
            .iter()
            .any(|r| r.machine == s.machine && undecided(r, m))
        {
            continue;
        }
        let mut alive: Vec<&Run> = mine
            .iter()
            .copied()
            .filter(|r| r.machine == s.machine && live(r, m))
            .collect();
        alive.sort_by_key(|r| (r.started, r.id));
        let plan = |would: Would, why: &str| Plan {
            session_id: s.id.clone(),
            machine: s.machine.clone(),
            would,
            why: why.to_string(),
        };
        match s.intent {
            Intent::Closed => {
                // One at a time: the next pass stops the next.
                if let Some(r) = alive.first() {
                    plans.push(plan(Would::Stop { run: r.id }, "it's closed but runs"));
                }
            }
            Intent::Open if alive.len() > 1 => {
                // The first copy stays; the first later one Sheepy started is
                // stopped, one Sheepy didn't start is shown.
                let later = &alive[1..];
                if let Some(r) = later.iter().find(|r| r.started_by != StartedBy::Outside) {
                    plans.push(plan(Would::Stop { run: r.id }, "a second copy of it runs"));
                } else if let Some(r) = later.first() {
                    plans.push(plan(
                        Would::Show { run: r.id },
                        "a second copy runs, started outside Sheepy",
                    ));
                }
            }
            Intent::Open if alive.len() == 1 => {
                let r = alive[0];
                let older = r.helper_version.is_some_and(|v| v < helper_version);
                if older && r.helper_key.is_some() && r.status.as_deref() == Some("idle") {
                    plans.push(plan(
                        Would::MoveHelper { run: r.id },
                        "it's idle on an older helper",
                    ));
                }
            }
            Intent::Open => {
                let last = mine
                    .iter()
                    .filter(|r| r.ended.is_some())
                    .max_by_key(|r| (r.ended, r.id));
                if let Some(r) = last
                    && r.end_kind == Some(EndKind::Lost)
                {
                    if now - r.seen <= REOPEN_WITHIN_MS {
                        plans.push(plan(Would::Resume, "it was lost"));
                    } else {
                        plans.push(plan(
                            Would::OfferResume,
                            "it was lost more than 14 days after it was last seen",
                        ));
                    }
                }
            }
        }
    }
    plans.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    plans
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn session(id: &str, intent: Intent) -> Session {
        Session {
            id: id.into(),
            agent: "claude".into(),
            machine: "vps".into(),
            cwd: "/srv/shop".into(),
            agent_session_id: Some(format!("{id}-asid")),
            intent,
            title: None,
            title_by_person: false,
            grp: None,
            archived: false,
            forked_from_id: None,
            forked_at: None,
            changed: 0,
            rev: 1,
        }
    }

    pub(crate) fn run(id: i64, session: &str, started: i64, seen: i64) -> Run {
        Run {
            id,
            session_id: session.into(),
            machine: "vps".into(),
            terminal_id: Some(format!("t{id}")),
            holder_id: Some("h1".into()),
            helper_key: Some(format!("k{id}")),
            helper_version: Some(7),
            started_by: StartedBy::Sheepy,
            started,
            ended: None,
            end_kind: None,
            status: Some("idle".into()),
            seen,
        }
    }

    fn ended(mut r: Run, at: i64, kind: EndKind) -> Run {
        r.ended = Some(at);
        r.end_kind = Some(kind);
        r
    }

    const NOW: i64 = 1_000_000_000;

    pub(crate) fn machine(seen: i64) -> Machine {
        Machine {
            name: "vps".into(),
            state: "connected".into(),
            holder_ids: vec!["h1".into()],
            settled: Some(0),
            seen,
        }
    }

    fn one(sessions: &[Session], runs: &[Run]) -> Vec<Would> {
        decide(sessions, runs, &[machine(NOW)], &[], 7, NOW)
            .into_iter()
            .map(|p| p.would)
            .collect()
    }

    #[test]
    fn open_and_running_once_is_left_alone() {
        assert_eq!(
            one(&[session("a", Intent::Open)], &[run(1, "a", 0, NOW)]),
            []
        );
    }

    #[test]
    fn a_second_copy_sheepy_started_is_stopped_the_first_kept() {
        let s = [session("a", Intent::Open)];
        assert_eq!(
            one(&s, &[run(2, "a", 50, NOW), run(1, "a", 10, NOW)]),
            [Would::Stop { run: 2 }]
        );
        // Started by the reconciler: the same.
        let mut r = run(2, "a", 50, NOW);
        r.started_by = StartedBy::Reconciler;
        assert_eq!(
            one(&s, &[run(1, "a", 10, NOW), r]),
            [Would::Stop { run: 2 }]
        );
    }

    #[test]
    fn a_second_copy_started_outside_is_shown_not_stopped() {
        let mut outside = run(2, "a", 50, NOW);
        outside.started_by = StartedBy::Outside;
        assert_eq!(
            one(
                &[session("a", Intent::Open)],
                &[run(1, "a", 10, NOW), outside.clone()]
            ),
            [Would::Show { run: 2 }]
        );
        // The first is outside's, the later Sheepy's: Sheepy's is stopped.
        let mut first = outside;
        first.id = 1;
        first.started = 10;
        assert_eq!(
            one(
                &[session("a", Intent::Open)],
                &[first, run(2, "a", 50, NOW)]
            ),
            [Would::Stop { run: 2 }]
        );
    }

    #[test]
    fn a_lost_session_is_reopened_within_14_days_and_offered_after() {
        let s = [session("a", Intent::Open)];
        let lost = ended(run(1, "a", 0, NOW - 1000), NOW - 500, EndKind::Lost);
        assert_eq!(one(&s, &[lost]), [Would::Resume]);
        let long_ago = ended(
            run(1, "a", 0, NOW - REOPEN_WITHIN_MS - 1),
            NOW - 500,
            EndKind::Lost,
        );
        assert_eq!(one(&s, &[long_ago]), [Would::OfferResume]);
    }

    #[test]
    fn quit_closed_or_replaced_last_is_left_alone() {
        let s = [session("a", Intent::Open)];
        for kind in [EndKind::Quit, EndKind::Closed, EndKind::Replaced] {
            assert_eq!(
                one(&s, &[ended(run(1, "a", 0, 10), 20, kind)]),
                [],
                "{kind:?}"
            );
        }
        // Only the last end counts: lost, then quit.
        let runs = [
            ended(run(1, "a", 0, 10), 20, EndKind::Lost),
            ended(run(2, "a", 30, 40), 50, EndKind::Quit),
        ];
        assert_eq!(one(&s, &runs), []);
        // Never run: nothing to go by.
        assert_eq!(one(&s, &[]), []);
    }

    #[test]
    fn a_closed_session_that_runs_is_stopped() {
        assert_eq!(
            one(&[session("a", Intent::Closed)], &[run(1, "a", 0, NOW)]),
            [Would::Stop { run: 1 }]
        );
        assert_eq!(
            one(
                &[session("a", Intent::Closed)],
                &[ended(run(1, "a", 0, 10), 20, EndKind::Closed)]
            ),
            []
        );
    }

    #[test]
    fn idle_on_an_older_helper_is_moved_busy_or_current_isnt() {
        let s = [session("a", Intent::Open)];
        let mut old = run(1, "a", 0, NOW);
        old.helper_version = Some(6);
        assert_eq!(one(&s, &[old.clone()]), [Would::MoveHelper { run: 1 }]);
        old.status = Some("working".into());
        assert_eq!(one(&s, &[old.clone()]), []);
        // Not in a helper (a plain terminal): nothing to move.
        old.status = Some("idle".into());
        old.helper_key = None;
        assert_eq!(one(&s, &[old]), []);
    }

    #[test]
    fn nothing_is_decided_on_stale_unsettled_or_away_facts() {
        let s = [session("a", Intent::Closed)];
        let r = [run(1, "a", 0, NOW - 60_000)];
        let mut stale = machine(NOW - 60_000);
        assert_eq!(decide(&s, &r, &[stale.clone()], &[], 7, NOW), []);
        stale.seen = NOW;
        stale.settled = Some(NOW - 10_000);
        assert_eq!(
            decide(&s, &[run(1, "a", 0, NOW)], &[stale.clone()], &[], 7, NOW),
            []
        );
        stale.settled = Some(0);
        stale.state = "unreachable".into();
        assert_eq!(
            decide(&s, &[run(1, "a", 0, NOW)], &[stale], &[], 7, NOW),
            []
        );
        assert_eq!(
            decide(&s, &[run(1, "a", 0, NOW)], &[], &[], 7, NOW),
            [],
            "a machine never seen"
        );
    }

    #[test]
    fn an_undecided_run_holds_its_session() {
        // Missing from the last list, its end not told yet: no resume, no stop.
        let s = [session("a", Intent::Open)];
        let runs = [
            ended(run(1, "a", 0, 10), 20, EndKind::Lost),
            run(2, "a", 30, NOW - 15_000),
        ];
        assert_eq!(one(&s, &runs), []);
    }

    #[test]
    fn a_session_with_an_action_is_left_to_it() {
        let s = [session("a", Intent::Closed)];
        let a = Action {
            id: 1,
            session_id: Some("a".into()),
            machine: "vps".into(),
            kind: "stop".into(),
            state: "running".into(),
            attempts: 1,
            retry_at: None,
            error: None,
            started: NOW,
        };
        assert_eq!(
            decide(&s, &[run(1, "a", 0, NOW)], &[machine(NOW)], &[a], 7, NOW),
            []
        );
    }

    /// A small seeded generator (no crate for it): the same cases each run.
    pub(crate) struct Lcg(pub u64);

    impl Lcg {
        pub fn next(&mut self, n: u64) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (self.0 >> 33) % n
        }
    }

    /// Whatever the record holds: at most one plan a session; never one for
    /// a stale machine, a session with an action, or an undecided run; never
    /// a stop of a copy started outside Sheepy or of a session's only copy
    /// while it's open; a resume only with nothing live; each plan's run is
    /// the session's own and live.
    #[test]
    fn rules_hold_for_any_record() {
        let mut g = Lcg(0x5eed);
        for case in 0..3000 {
            let n = 1 + g.next(4) as usize;
            let sessions: Vec<Session> = (0..n)
                .map(|i| {
                    session(
                        &format!("s{i}"),
                        if g.next(3) == 0 {
                            Intent::Closed
                        } else {
                            Intent::Open
                        },
                    )
                })
                .collect();
            let mut runs = vec![];
            for (i, s) in sessions.iter().enumerate() {
                for k in 0..g.next(4) {
                    let id = (i * 10 + k as usize) as i64;
                    let mut r = run(
                        id,
                        &s.id,
                        g.next(100) as i64,
                        [NOW, NOW - 20_000, NOW - REOPEN_WITHIN_MS * 2][g.next(3) as usize],
                    );
                    r.started_by = [StartedBy::Sheepy, StartedBy::Outside, StartedBy::Reconciler]
                        [g.next(3) as usize];
                    r.helper_version = Some(5 + g.next(3) as i64);
                    r.status = Some(["idle", "working", "blocked:auth"][g.next(3) as usize].into());
                    if g.next(2) == 0 {
                        let kinds = [
                            EndKind::Quit,
                            EndKind::Closed,
                            EndKind::Lost,
                            EndKind::Replaced,
                        ];
                        r = ended(r, 200 + g.next(100) as i64, kinds[g.next(4) as usize]);
                    }
                    runs.push(r);
                }
            }
            let mut m = machine(NOW);
            if g.next(6) == 0 {
                m.seen = NOW - 60_000;
            }
            let actions: Vec<Action> = sessions
                .iter()
                .filter(|_| g.next(8) == 0)
                .map(|s| Action {
                    id: 0,
                    session_id: Some(s.id.clone()),
                    machine: "vps".into(),
                    kind: "resume".into(),
                    state: "running".into(),
                    attempts: 0,
                    retry_at: None,
                    error: None,
                    started: NOW,
                })
                .collect();
            let plans = decide(&sessions, &runs, &[m.clone()], &actions, 7, NOW);
            let mut once = std::collections::HashSet::new();
            for p in &plans {
                assert!(
                    once.insert(&p.session_id),
                    "case {case}: two plans for {}",
                    p.session_id
                );
                assert!(fresh(&m, NOW), "case {case}: decided on stale facts");
                assert!(
                    !actions
                        .iter()
                        .any(|a| a.session_id.as_ref() == Some(&p.session_id)),
                    "case {case}"
                );
                let s = sessions.iter().find(|s| s.id == p.session_id).unwrap();
                let mine: Vec<&Run> = runs.iter().filter(|r| r.session_id == s.id).collect();
                assert!(
                    !mine.iter().any(|r| undecided(r, &m)),
                    "case {case}: decided with a run undecided"
                );
                let alive: Vec<&&Run> = mine.iter().filter(|r| live(r, &m)).collect();
                match &p.would {
                    Would::Stop { run } | Would::Show { run } | Would::MoveHelper { run } => {
                        let r = alive
                            .iter()
                            .find(|r| r.id == *run)
                            .unwrap_or_else(|| panic!("case {case}: not a live run of it"));
                        if let Would::Stop { .. } = p.would {
                            assert!(
                                s.intent == Intent::Closed
                                    || (alive.len() > 1 && r.started_by != StartedBy::Outside),
                                "case {case}: {p:?}"
                            );
                        }
                    }
                    Would::Resume | Would::OfferResume => {
                        assert!(
                            alive.is_empty() && s.intent == Intent::Open,
                            "case {case}: {p:?}"
                        );
                    }
                }
            }
            // Every open session with two live copies Sheepy started has a plan.
            for s in sessions
                .iter()
                .filter(|s| s.intent == Intent::Open && fresh(&m, NOW))
            {
                let mine: Vec<&Run> = runs.iter().filter(|r| r.session_id == s.id).collect();
                let held = actions.iter().any(|a| a.session_id.as_ref() == Some(&s.id))
                    || mine.iter().any(|r| undecided(r, &m));
                if !held && mine.iter().filter(|r| live(r, &m)).count() > 1 {
                    assert!(
                        plans.iter().any(|p| p.session_id == s.id),
                        "case {case}: two copies left"
                    );
                }
            }
        }
    }
}
