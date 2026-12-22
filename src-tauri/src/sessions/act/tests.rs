//! The reconciler acting (act.rs): each action, its re-check, its retries,
//! what the window is told, and the incidents of December 2026 it's for.

use super::*;
use crate::sessions::decide::decide;
use crate::sessions::record::{EndKind, NewRun, NewSession};
use std::cell::RefCell;

const T0: i64 = 1_000_000_000;
/// Settled: 40 s after the machine came.
const NOW: i64 = T0 + 40_000;

/// Hands that write down what they're asked and answer from a script.
#[derive(Default)]
struct Fake {
    calls: RefCell<Vec<String>>,
    resume: RefCell<Vec<std::result::Result<String, String>>>,
    stop: RefCell<Vec<std::result::Result<(), String>>>,
    moved: RefCell<Vec<std::result::Result<String, String>>>,
}

// One test, one thread: the fake is used only from it.
unsafe impl Sync for Fake {}

impl Fake {
    fn calls(&self) -> Vec<String> {
        self.calls.borrow().clone()
    }
}

fn next<T: Clone>(v: &RefCell<Vec<T>>, otherwise: T) -> T {
    let mut v = v.borrow_mut();
    if v.is_empty() { otherwise } else { v.remove(0) }
}

impl Hands for Fake {
    async fn resume(&self, s: &Session) -> std::result::Result<String, String> {
        self.calls.borrow_mut().push(format!(
            "resume {}",
            s.agent_session_id.clone().unwrap_or_default()
        ));
        next(&self.resume, Ok("vps/t9".into()))
    }
    async fn stop(&self, _s: &Session, r: &Run) -> std::result::Result<(), String> {
        self.calls.borrow_mut().push(format!(
            "stop {}",
            r.terminal_id.clone().unwrap_or_default()
        ));
        next(&self.stop, Ok(()))
    }
    async fn move_helper(&self, _s: &Session, r: &Run) -> std::result::Result<String, String> {
        self.calls.borrow_mut().push(format!(
            "move {}",
            r.terminal_id.clone().unwrap_or_default()
        ));
        next(&self.moved, Ok("vps/t8".into()))
    }
}

struct World {
    r: Record,
    state: Acting,
    told: Vec<Notice>,
}

impl World {
    fn new() -> World {
        let mut r = Record::in_memory("t").unwrap();
        r.machine_seen("vps", "connected", Some(&["h1".into()]), true, T0)
            .unwrap();
        World {
            r,
            state: Acting::new(T0),
            told: vec![],
        }
    }

    /// A session of conversation `asid`, wanted `intent`.
    fn session(&mut self, asid: &str, intent: Intent) -> String {
        self.r
            .create(
                &NewSession {
                    agent: "claude".into(),
                    machine: "vps".into(),
                    cwd: "/srv/shop".into(),
                    agent_session_id: Some(asid.into()),
                    closed: intent == Intent::Closed,
                    title: Some(format!("{asid} title")),
                    ..Default::default()
                },
                By::Person,
                T0,
            )
            .unwrap()
    }

    /// A run of `session` in terminal `t`, ended as `end` (None: live).
    fn run(&mut self, session: &str, t: &str, by: StartedBy, end: Option<EndKind>) -> i64 {
        self.r
            .run_started(
                &NewRun {
                    session_id: session.into(),
                    machine: "vps".into(),
                    terminal_id: Some(t.into()),
                    holder_id: Some("h1".into()),
                    helper_key: Some(format!("k-{t}")),
                    helper_version: Some(7),
                    started_by: by,
                    started: T0,
                    status: Some("idle".into()),
                    ended: end.map(|k| (T0, k)),
                },
                By::Observer,
                T0,
            )
            .unwrap()
    }

    /// The machine listed again at `at`, its live runs seen.
    fn listed(&mut self, at: i64) {
        self.r
            .machine_seen("vps", "connected", Some(&["h1".into()]), true, at)
            .unwrap();
        for run in self
            .r
            .runs()
            .unwrap()
            .into_iter()
            .filter(|x| x.ended.is_none())
        {
            self.r
                .run_seen(run.id, run.status.as_deref(), run.helper_version, at)
                .unwrap();
        }
    }

    fn plans(&self, at: i64, helper: i64) -> Vec<Plan> {
        decide(
            &self.r.sessions().unwrap(),
            &self.r.runs().unwrap(),
            &self.r.machines().unwrap(),
            &self.r.actions().unwrap(),
            helper,
            at,
        )
    }

    /// One pass at `at`: lists, decides and acts.
    async fn pass(&mut self, hands: &Fake, at: i64) -> Done {
        self.pass_with(hands, at, 7, &HashSet::new()).await
    }

    async fn pass_with(
        &mut self,
        hands: &Fake,
        at: i64,
        helper: i64,
        updating: &HashSet<String>,
    ) -> Done {
        self.listed(at);
        let plans = self.plans(at, helper);
        let told = &mut self.told;
        act(
            &mut self.r,
            &plans,
            hands,
            &mut self.state,
            updating,
            helper,
            &move || at,
            &mut |n| told.push(n),
        )
        .await
        .unwrap()
    }

    fn actions(&self) -> Vec<Action> {
        self.r.actions().unwrap()
    }
}

#[test]
fn only_asked_for_it_acts() {
    assert!(!enabled(None));
    assert!(!enabled(Some("0")));
    assert!(enabled(Some("1")));
    assert!(!acting(), "never in tests");
}

#[test]
fn failures_wait_2_5_15_30_minutes_then_an_hour() {
    let m: Vec<i64> = (1..=7).map(|n| backoff_ms(n) / 60_000).collect();
    assert_eq!(m, [2, 5, 15, 30, 60, 60, 60]);
}

/// A session lost to a restart (its holder gone): started again once, its
/// action written down before and recorded after, the window told once.
#[tokio::test]
async fn a_lost_session_is_started_again_and_its_action_recorded() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    let d = w.pass(&hands, NOW).await;
    assert_eq!(
        d,
        Done {
            acted: 1,
            dropped: 0,
            waiting: 0
        }
    );
    assert_eq!(hands.calls(), ["resume a1"]);
    assert!(w.actions().is_empty(), "finished actions are deleted");
    let acting = w.r.events(Some(&s), Some("acting"), 10).unwrap();
    let acted = w.r.events(Some(&s), Some("acted"), 10).unwrap();
    assert_eq!((acting.len(), acted.len()), (1, 1));
    assert!(acting[0].id < acted[0].id, "written before it ran");
    assert_eq!(acted[0].detail["kind"], "resume");
    assert_eq!(acted[0].detail["address"], "vps/t9");
    assert_eq!(w.told.len(), 1);
    assert_eq!(w.told[0].text, "Reopened “a1 title” on vps: it was lost.");
    assert!(!w.told[0].failed);
    // Held a while: the next pass, before its run is seen, starts nothing.
    w.pass(&hands, NOW + 15_000).await;
    assert_eq!(hands.calls().len(), 1, "not started twice");
}

/// Stop, then a failed start (Dec 18): the action isn't forgotten. It
/// waits, is tried again at 2 minutes, then 5; the window hears of the
/// error once, and again only when it changes.
#[tokio::test]
async fn a_failed_start_waits_and_is_tried_again_told_once_per_error() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    *hands.resume.borrow_mut() = vec![
        Err("its helper didn't start.".into()),
        Err("its helper didn't start.".into()),
        Err("its folder is gone.".into()),
    ];
    w.pass(&hands, NOW).await;
    let a = &w.actions()[0];
    assert_eq!(
        (a.state.as_str(), a.attempts, a.retry_at),
        ("waiting", 1, Some(NOW + 120_000))
    );
    assert_eq!(a.error.as_deref(), Some("its helper didn't start."));
    assert_eq!(w.told.len(), 1);
    assert!(w.told[0].failed);
    assert_eq!(
        w.told[0].text,
        "Couldn't reopen “a1 title” on vps: its helper didn't start. Sheepy tries again in 2 minutes."
    );
    // Before it's due: nothing, and no second action for the session.
    w.pass(&hands, NOW + 60_000).await;
    assert_eq!(hands.calls().len(), 1);
    assert_eq!(w.actions().len(), 1);
    // Due: again, the same error, not told again; then 5 minutes.
    w.pass(&hands, NOW + 121_000).await;
    assert_eq!(hands.calls().len(), 2);
    assert_eq!(w.told.len(), 1, "the same error isn't told again");
    assert_eq!(w.actions()[0].retry_at, Some(NOW + 121_000 + 300_000));
    // A new error is.
    w.pass(&hands, NOW + 500_000).await;
    assert_eq!(w.told.len(), 2);
    assert_eq!(w.actions()[0].attempts, 3);
    // Then it starts: done, and said.
    w.pass(&hands, NOW + 500_000 + 15 * 60_000 + 1).await;
    assert!(w.actions().is_empty());
    assert_eq!(
        w.told.last().unwrap().text,
        "Reopened “a1 title” on vps: it was lost."
    );
    assert_eq!(
        w.r.events(Some(&s), Some("action_failed"), 10)
            .unwrap()
            .len(),
        3
    );
}

/// herdr-core's limit of 16 at once on a machine: try again soon, not a
/// failure, nothing told.
#[tokio::test]
async fn a_busy_machine_is_waited_for_not_failed() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    *hands.resume.borrow_mut() = vec![Err("16 execs are running already on vps".into())];
    w.pass(&hands, NOW).await;
    let a = &w.actions()[0];
    assert_eq!((a.attempts, a.retry_at), (0, Some(NOW + WAIT_MS)));
    assert!(w.told.is_empty());
    w.pass(&hands, NOW + WAIT_MS).await;
    assert!(w.actions().is_empty());
    assert_eq!(hands.calls().len(), 2);
}

/// Closed in Sheepy but still running (its terminal didn't end, or
/// another app reopened it): stopped.
#[tokio::test]
async fn a_closed_session_that_runs_is_stopped() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Closed);
    w.run(&s, "t1", StartedBy::Sheepy, None);
    let hands = Fake::default();
    w.pass(&hands, NOW).await;
    assert_eq!(hands.calls(), ["stop t1"]);
    assert!(w.actions().is_empty());
    assert_eq!(w.told[0].text, "Stopped “a1 title” on vps: it's closed.");
}

/// Two copies (Dec 18's blind overwrite): the later one Sheepy started is
/// stopped, the first kept; one started outside Sheepy is only shown, and
/// said once.
#[tokio::test]
async fn of_two_copies_the_later_is_stopped_one_from_outside_only_shown() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, None);
    w.run(&s, "t2", StartedBy::Sheepy, None);
    let hands = Fake::default();
    w.pass(&hands, NOW).await;
    assert_eq!(hands.calls(), ["stop t2"]);
    assert_eq!(
        w.told[0].text,
        "Stopped a second copy of “a1 title” on vps."
    );

    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, None);
    w.run(&s, "t2", StartedBy::Outside, None);
    let hands = Fake::default();
    w.pass(&hands, NOW).await;
    w.pass(&hands, NOW + 15_000).await;
    assert!(hands.calls().is_empty());
    assert!(w.actions().is_empty());
    assert_eq!(w.told.len(), 1, "{:?}", w.told);
    assert!(
        w.told[0]
            .text
            .starts_with("A second copy of “a1 title” runs on vps, started outside Sheepy")
    );
}

/// Checked again just before it runs: one the person closed meanwhile
/// isn't started again; one that runs again (the person reopened it) is
/// done.
#[tokio::test]
async fn an_action_no_longer_needed_is_dropped_or_done() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    *hands.resume.borrow_mut() = vec![Err("no".into())];
    w.pass(&hands, NOW).await;
    let rev = w.r.session(&s).unwrap().unwrap().rev;
    w.r.set_intent(&s, rev, Intent::Closed, "closed", By::Person, NOW + 1)
        .unwrap();
    w.pass(&hands, NOW + 200_000).await;
    assert_eq!(hands.calls().len(), 1, "not started again");
    assert!(w.actions().is_empty());
    assert_eq!(
        w.r.events(Some(&s), Some("dropped"), 10).unwrap()[0].detail["why"],
        "it was closed meanwhile"
    );

    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    *hands.resume.borrow_mut() = vec![Err("no".into())];
    w.pass(&hands, NOW).await;
    w.run(&s, "t5", StartedBy::Sheepy, None);
    w.pass(&hands, NOW + 200_000).await;
    assert_eq!(hands.calls().len(), 1);
    assert!(w.actions().is_empty());
    assert_eq!(
        w.r.events(Some(&s), Some("acted"), 10).unwrap()[0].detail["already"],
        true
    );
}

/// "It's open in Sheepy already": what the resume was for is so.
#[tokio::test]
async fn open_already_counts_as_done() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    *hands.resume.borrow_mut() = vec![Err("It's open in Sheepy already (vps/t4).".into())];
    w.pass(&hands, NOW).await;
    assert!(w.actions().is_empty());
    assert!(w.told.is_empty());
}

/// A Sheepy that ended part way through a move (the old helper stopped, the
/// new one not started): the next one finds the action running, from
/// before it started, and starts the session (invariant 5).
#[tokio::test]
async fn a_move_left_part_way_by_a_sheepy_before_is_finished() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    let run = w.run(&s, "t1", StartedBy::Sheepy, None);
    w.r.action_begin(
        Some(&s),
        "vps",
        MOVE_HELPER,
        &json!({}),
        By::Reconciler,
        T0 - 5,
    )
    .unwrap();
    // Its helper stopped, so the observer ended its run as quit.
    w.r.run_ended(
        run,
        EndKind::Quit,
        "its helper says: stopped to move to a new helper",
        By::Observer,
        T0,
    )
    .unwrap();
    let hands = Fake::default();
    w.state = Acting::new(T0);
    w.pass(&hands, NOW).await;
    assert_eq!(hands.calls(), ["resume a1"]);
    assert!(w.actions().is_empty());
    // One running from this Sheepy (the person's, in progress) isn't touched.
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    w.r.action_begin(Some(&s), "vps", REOPEN, &json!({}), By::Person, T0 + 1)
        .unwrap();
    let hands = Fake::default();
    w.pass(&hands, NOW).await;
    assert!(hands.calls().is_empty(), "{:?}", hands.calls());
    assert_eq!(w.actions().len(), 1);
}

/// A move whose start failed after the old helper stopped: tried again as a
/// start, never left stopped.
#[tokio::test]
async fn a_move_that_failed_after_stopping_is_tried_again_as_a_start() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    let run = w.run(&s, "t1", StartedBy::Sheepy, None);
    let hands = Fake::default();
    *hands.moved.borrow_mut() = vec![Err("It ended there, but couldn't start here.".into())];
    w.pass_with(&hands, NOW, 8, &HashSet::new()).await;
    assert_eq!(hands.calls(), ["move t1"]);
    assert_eq!(w.actions()[0].state, "waiting");
    w.r.run_ended(
        run,
        EndKind::Quit,
        "its helper says: stopped",
        By::Observer,
        NOW + 1,
    )
    .unwrap();
    w.pass_with(&hands, NOW + 121_000, 8, &HashSet::new()).await;
    assert_eq!(hands.calls(), ["move t1", "resume a1"]);
    assert!(w.actions().is_empty());
}

/// Helper moves: one per machine a pass, only idle ones, and within the
/// pass's budget.
#[tokio::test]
async fn helper_moves_go_one_at_a_time_per_machine() {
    let mut w = World::new();
    for n in 1..=3 {
        let s = w.session(&format!("a{n}"), Intent::Open);
        w.run(&s, &format!("t{n}"), StartedBy::Sheepy, None);
    }
    let hands = Fake::default();
    w.pass_with(&hands, NOW, 8, &HashSet::new()).await;
    assert_eq!(hands.calls().len(), 1);
    assert!(hands.calls()[0].starts_with("move "));
}

#[tokio::test]
async fn a_pass_does_at_most_its_budget() {
    let mut w = World::new();
    for n in 1..=6 {
        let s = w.session(&format!("a{n}"), Intent::Open);
        w.run(&s, &format!("t{n}"), StartedBy::Sheepy, Some(EndKind::Lost));
    }
    let hands = Fake::default();
    w.pass(&hands, NOW).await;
    assert_eq!(hands.calls().len(), PER_PASS);
    w.pass(&hands, NOW + 15_000).await;
    assert_eq!(hands.calls().len(), 6);
}

/// While herdr-core updates on a machine, nothing is done there.
#[tokio::test]
async fn nothing_is_done_on_a_machine_while_it_updates() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    w.run(&s, "t1", StartedBy::Sheepy, Some(EndKind::Lost));
    let hands = Fake::default();
    let updating: HashSet<String> = ["vps".to_string()].into();
    w.pass_with(&hands, NOW, 7, &updating).await;
    assert!(hands.calls().is_empty());
    assert!(w.actions().is_empty());
    // And it settles again after: nothing until 30 s on.
    w.r.unsettle(None, NOW + 1).unwrap();
    w.pass(&hands, NOW + 20_000).await;
    assert!(hands.calls().is_empty());
    w.pass(&hands, NOW + 31_000).await;
    assert_eq!(hands.calls(), ["resume a1"]);
}

/// A machine that isn't connected: its action waits, uncounted.
#[test]
fn an_action_waits_for_its_machine() {
    let s = crate::sessions::decide::tests::session("a", Intent::Open);
    let mut m = crate::sessions::decide::tests::machine(NOW);
    m.state = "connecting".into();
    assert!(matches!(
        recheck(RESUME, &s, &[], Some(&m), 7, NOW),
        Step::Wait(_)
    ));
    assert!(matches!(
        recheck(RESUME, &s, &[], None, 7, NOW),
        Step::Wait(_)
    ));
    // A run not yet decided: waits too.
    let m = crate::sessions::decide::tests::machine(NOW);
    let r = crate::sessions::decide::tests::run(1, "a", 0, NOW - 1);
    assert!(matches!(
        recheck(RESUME, &s, &[r], Some(&m), 7, NOW),
        Step::Wait(_)
    ));
}

#[test]
fn a_close_reopened_meanwhile_is_dropped() {
    let s = crate::sessions::decide::tests::session("a", Intent::Open);
    let m = crate::sessions::decide::tests::machine(NOW);
    let r = crate::sessions::decide::tests::run(1, "a", 0, NOW);
    assert!(matches!(
        recheck(CLOSE, &s, std::slice::from_ref(&r), Some(&m), 7, NOW),
        Step::Drop(_)
    ));
    assert!(matches!(
        recheck(STOP, &s, &[r], Some(&m), 7, NOW),
        Step::Done(_)
    ));
}

/// The person's actions: wanted in the record first (made if it isn't
/// there), written down while they run, and one at a time with the
/// reconciler's.
#[test]
fn the_persons_actions_write_intent_and_hold_the_session() {
    let mut r = Record::in_memory("t").unwrap();
    let s = person_wants(
        &mut r,
        "vps",
        "claude",
        "a1",
        "/srv/shop",
        Some("Shop"),
        Intent::Open,
        "reopened",
        NOW,
    )
    .unwrap();
    assert_eq!((s.intent, s.title.as_deref()), (Intent::Open, Some("Shop")));
    let id = person_begin(&mut r, &s, REOPEN, NOW);
    assert!(id.is_some());
    assert_eq!(person_begin(&mut r, &s, CLOSE, NOW), None, "one at a time");
    person_end(&mut r, id, Ok(()), false, NOW);
    assert!(r.actions().unwrap().is_empty());
    // Closed by its terminal's address.
    r.run_started(
        &NewRun {
            session_id: s.id.clone(),
            machine: "vps".into(),
            terminal_id: Some("t4".into()),
            holder_id: None,
            helper_key: None,
            helper_version: None,
            started_by: StartedBy::Sheepy,
            started: NOW,
            status: None,
            ended: None,
        },
        By::Observer,
        NOW,
    )
    .unwrap();
    let closed = person_wants_at(&mut r, "vps/t4", Intent::Closed, "closed in Sheepy", NOW)
        .unwrap()
        .unwrap();
    assert_eq!(closed.intent, Intent::Closed);
    assert_eq!(
        person_wants_at(&mut r, "vps/t5", Intent::Closed, "x", NOW).unwrap(),
        None
    );
    let ev = r.events(Some(&s.id), Some("intent"), 10).unwrap();
    assert_eq!(ev.last().unwrap().by, "person");
    // A take-over that ended the copy it took from, then couldn't start:
    // waits for the reconciler, which starts it.
    let id = person_begin(&mut r, &closed, TAKE_OVER, NOW);
    person_end(
        &mut r,
        id,
        Err("It ended there, but couldn't start here."),
        true,
        NOW,
    );
    let a = &r.actions().unwrap()[0];
    assert_eq!((a.kind.as_str(), a.state.as_str()), (TAKE_OVER, "waiting"));
    // One that ended nothing is the person's to try again: dropped.
    let mut r2 = Record::in_memory("t").unwrap();
    let s2 = person_wants(
        &mut r2,
        "vps",
        "claude",
        "a2",
        "/srv",
        None,
        Intent::Open,
        "x",
        NOW,
    )
    .unwrap();
    let id = person_begin(&mut r2, &s2, TAKE_OVER, NOW);
    person_end(&mut r2, id, Err("It runs in iTerm on vps"), false, NOW);
    assert!(r2.actions().unwrap().is_empty());
}

/// A take-over left waiting (it ended the copy outside, then couldn't
/// start here): the reconciler starts the session.
#[tokio::test]
async fn a_take_over_that_stopped_its_copy_is_finished_by_the_reconciler() {
    let mut w = World::new();
    let s = w.session("a1", Intent::Open);
    let row = w.r.session(&s).unwrap().unwrap();
    let id = person_begin(&mut w.r, &row, TAKE_OVER, T0 + 1);
    person_end(
        &mut w.r,
        id,
        Err("It ended there, but couldn't start here."),
        true,
        T0 + 1,
    );
    let hands = Fake::default();
    w.pass(&hands, NOW).await;
    assert_eq!(hands.calls(), ["resume a1"]);
    assert!(w.actions().is_empty());
    assert_eq!(w.told[0].text, "Brought “a1 title” on vps into Sheepy.");
}

#[test]
fn names_and_addresses() {
    let mut s = crate::sessions::decide::tests::session("a", Intent::Open);
    assert_eq!(name_of(&s), "shop");
    s.title = Some("Fix the build".into());
    assert_eq!(name_of(&s), "Fix the build");
    let mut r = crate::sessions::decide::tests::run(1, "a", 0, 0);
    assert_eq!(address_of(&r).as_deref(), Some("vps/t1"));
    r.machine = String::new();
    assert_eq!(address_of(&r).as_deref(), Some("t1"));
    r.terminal_id = None;
    assert_eq!(address_of(&r), None);
}
