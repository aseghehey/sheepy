//! herdr-core's answers broken on purpose (docs/design/sessions-plan.md,
//! decision 27) at each step of the person's close, reopen, fork and move
//! to the chat: on
//! herdr-core's stand-in with terminals (`fake::Herdr::with_terminals`),
//! with Sheepy's helper and a stand-in Claude Code (tests_bring_in.rs) on
//! machine `vps`. Each call the action makes, in turn, is broken one way:
//!
//!   - `Drop`: the machine drops there and stays away until it's back;
//!   - `Blip`: it's away for that call alone;
//!   - `Lost`: the call goes through there, and its reply is lost;
//!   - `Late`: it goes through and answers late, while the reconciler
//!     passes over the machine meanwhile (herdr-core's picture shows what
//!     the call did before the action knows).
//!
//! Then the machine is back, and the reconciler, acting, passes over it as
//! watch.rs does: once on the picture from before the action (the events
//! the window reads lag herdr-core's answers), then on fresh ones, each
//! later than the last, until it's done. The check finds nothing on any
//! pass, nothing is left in the journal, and what the person was told is
//! what became of the session.

use super::*;
use crate::hc::fake::{Herdr, Home};
use crate::sessions::act::Hands as _;
use crate::sessions::check::Violation;
use crate::sessions::decide::{self, MachineNow};
use crate::sessions::record::{self, By, Record};
use crate::sessions::view::{self, Helpers, Picture};
use crate::sessions::watch;
use crate::tests_bring_in::{Outside, SID, agents_in, agents_on};
use std::cell::Cell;
use std::path::PathBuf;
use std::time::Duration;

/// How one call is broken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    Drop,
    Blip,
    Lost,
    Late,
}

/// How late a `Late` reply comes.
const LATE_SECS: f64 = 1.5;
/// How often the reconciler passes while an action waits on a late reply.
const MEANWHILE: Duration = Duration::from_millis(300);
/// The reconciler's passes once the machine is back, each this much later
/// than the last: past its holds and waits (act.rs `HOLD_MS`, `WAIT_MS`).
const PASSES: usize = 6;
const PASS_GAP_MS: i64 = 35_000;
/// How long a chat may take to start here before Sheepy gives up on it
/// (lib.rs `ready_watch`): a machine that stays away is given up on soon.
const READY_SECS: u64 = 3;

const MACHINE: &str = "vps";
const TITLE: &str = "Rate limits";

/// Machine `vps` with Claude Code's stand-in and conversation SID in its
/// folder `w`.
struct Machine {
    herdr: Herdr,
    home: PathBuf,
    _here: Home,
    begun: std::time::Instant,
}

impl Machine {
    fn new() -> Machine {
        let here = Home::new();
        let herdr = Herdr::with_terminals("");
        let home = herdr.home();
        agents_in(&home);
        ready_watch::SECS.with(|s| s.set(READY_SECS));
        // Found in the last case's machine, which is gone.
        forget_program(Some(MACHINE), Agent::Claude);
        Machine {
            herdr,
            home,
            _here: here,
            begun: std::time::Instant::now(),
        }
    }

    fn folder(&self) -> String {
        self.home.join("w").to_str().unwrap().to_string()
    }

    /// How many calls herdr-core has had.
    fn calls(&self) -> usize {
        self.herdr.calls().len()
    }

    /// `fault` at the first call from now on that starts with `words`.
    fn fault(&self, fault: Fault, words: &str) {
        match fault {
            Fault::Drop => self.herdr.drop_on_call(words),
            Fault::Blip => {
                self.herdr.drop_on_call(words);
                self.herdr.drop_for(1);
            }
            Fault::Lost => self.herdr.lose_reply_on_call(words),
            Fault::Late => self.herdr.delay_on_call(words, LATE_SECS),
        }
    }

    /// The action's calls from call `start` on, each by what it is
    /// (`what`), each once: its steps.
    fn steps(&self, start: usize) -> Vec<String> {
        let mut steps: Vec<String> = vec![];
        for c in &self.herdr.calls()[start..] {
            let w = what(c);
            if !steps.contains(&w) {
                steps.push(w);
            }
        }
        steps
    }

    /// Conversation SID in Sheepy's chat there: its address.
    async fn chat(&self) -> String {
        resume_timed(
            &mut timing::Clock::new(),
            Some(MACHINE.into()),
            self.folder(),
            SID.into(),
            Some(TITLE.into()),
            Some("claude".into()),
        )
        .await
        .expect("the chat")
    }

    /// What runs SID there: Sheepy's helpers, and agents in terminals.
    async fn running(&self) -> usize {
        let (helpers, terminals) = agents_on(&self.home, SID).await;
        helpers.len() + terminals.len()
    }
}

/// What call `c` is, the same in every case: its words, but for a start's
/// (its folder and key are the case's own) and a script's (its first
/// words say which).
fn what(c: &[String]) -> String {
    match c[0].as_str() {
        "run" => "run --bg".into(),
        "exec" => {
            let script = c.iter().position(|w| w == "-c").map_or(c.len(), |i| i + 1);
            let first: String = c
                .get(script)
                .map(|s| s.chars().take(24).collect())
                .unwrap_or_default();
            format!("{} {first}", c[..script].join(" "))
        }
        _ => c.join(" "),
    }
}

/// herdr-core's picture now, from its events' snapshot.
async fn picture() -> Picture {
    let mut p = Picture::default();
    p.apply(&crate::picture_now().await.expect("herdr-core's snapshot"));
    p
}

/// The reconciler on `vps`, acting, as watch.rs runs it, on the same
/// record as the person's actions, its clock `ahead` of the real one.
struct Reconciler {
    record: Record,
    lp: watch::Loop,
    ahead: i64,
    violations: Vec<Violation>,
    told: Vec<act::Notice>,
}

impl Reconciler {
    fn new() -> Reconciler {
        let path = hc::sheepy_dir().unwrap().join("sessions.db");
        Reconciler {
            record: Record::open(&path, "the reconciler").unwrap(),
            lp: watch::Loop::default(),
            ahead: 0,
            violations: vec![],
            told: vec![],
        }
    }

    /// One pass, on `picture` (None: herdr-core's now). None when the
    /// machine's helpers can't be read: the loop waits then.
    async fn pass(&mut self, picture: Option<&Picture>) -> Option<watch::Pass> {
        let list = agentd::states(Some(MACHINE)).await.ok()?;
        let helpers: Helpers = list
            .into_iter()
            .filter_map(|h| Some(((MACHINE.into(), h["key"].as_str()?.into()), h.clone())))
            .collect();
        let fresh;
        let picture = match picture {
            Some(p) => p,
            None => {
                fresh = self::picture().await;
                &fresh
            }
        };
        let now = record::now_ms() + self.ahead;
        let m = MachineNow {
            name: MACHINE.into(),
            state: "connected".into(),
            since: Some(now - decide::SETTLE_MS),
            helpers_at: Some(now),
            ..Default::default()
        };
        let mut told = vec![];
        let p = watch::pass(
            &mut self.record,
            &m,
            picture,
            &helpers,
            Some(&crate::Hands),
            &mut self.lp,
            watch::helper_version(),
            &|| now,
            &mut |n| told.push(n),
        )
        .await
        .expect("a pass");
        self.violations
            .extend(p.violations.iter().flatten().cloned());
        self.told.extend(told);
        Some(p)
    }

    /// Passes once the machine is back: first on `stale` (herdr-core's
    /// picture from before the action), then on fresh ones, until it's
    /// done.
    async fn settle(&mut self, stale: &Picture) {
        self.pass(Some(stale)).await.expect("the machine is back");
        for _ in 0..PASSES {
            self.ahead += PASS_GAP_MS;
            self.pass(None).await.expect("the machine is back");
        }
    }

    /// `action`, with a pass every `MEANWHILE` while it runs, once `from`
    /// says the call to break has come (so it's the action's own).
    async fn meanwhile<T>(
        &mut self,
        from: impl Fn() -> bool,
        action: impl std::future::Future<Output = T>,
    ) -> T {
        let done = Cell::new(false);
        let (r, ()) = tokio::join!(
            async {
                let r = action.await;
                done.set(true);
                r
            },
            async {
                while !done.get() {
                    tokio::time::sleep(MEANWHILE).await;
                    if !done.get() && from() {
                        self.pass(None).await;
                    }
                }
            }
        );
        r
    }

    /// What's left in the journal, and the check's findings, as words.
    fn left(&self) -> String {
        format!(
            "violations {:?}, journal {:?}",
            self.violations,
            self.record.actions().unwrap()
        )
    }
}

/// One case: `fault` at the action's first call that starts with `words`
/// (a step, `Machine::steps`), or nothing broken.
#[derive(Clone, Debug, Default)]
struct Case {
    fault: Option<(Fault, String)>,
}

/// Runs `action` as `case` says, the reconciler passing meanwhile for a
/// late reply; then the machine is back. What it answered, and what was
/// broken ("<fault> at <call>", "<fault>: never came").
async fn broken<T>(
    m: &Machine,
    rc: &mut Reconciler,
    case: &Case,
    action: impl std::future::Future<Output = T>,
) -> (T, String) {
    let fault = case.fault.as_ref().map(|(f, _)| *f);
    if let Some((f, words)) = &case.fault {
        m.fault(*f, words);
    }
    // A machine that stays away is waited for as long as Sheepy waits
    // (`READY_SECS`), not the tests' long patience.
    let _impatient = (fault == Some(Fault::Drop)).then(crate::hc::fake::impatient);
    let r = if fault == Some(Fault::Late) {
        rc.meanwhile(|| m.herdr.came().is_some(), action).await
    } else {
        action.await
    };
    drop(_impatient);
    let call = match &case.fault {
        Some((f, words)) => match m.herdr.came() {
            Some(_) => format!("{f:?} at {words}"),
            None => format!("{f:?}: never came ({words})"),
        },
        None => "nothing broken".into(),
    };
    m.herdr.reconnect();
    eprintln!("{:?} {call}", m.begun.elapsed());
    (r, call)
}

/// Every case for `fault`, one per step of the action as it goes when
/// nothing breaks.
fn cases(fault: Fault, steps: &[String]) -> Vec<Case> {
    steps
        .iter()
        .map(|w| Case {
            fault: Some((fault, w.clone())),
        })
        .collect()
}

// ------------------------------------------------------------ close

/// The person closes SID's chat on vps as `case` says. Told Ok: it's
/// closed (archived as closed, its terminal ended and removed). Told it
/// couldn't: it runs as it did (kept, its helper there), nothing archived.
/// Told Sheepy can't tell: once the machine is back, one or the other.
/// Never told it ended (a notice with Resume), and the check finds nothing.
/// How many calls the close made.
async fn close_as(case: &Case) -> (Vec<String>, String) {
    let m = Machine::new();
    let at = m.chat().await;
    let mut rc = Reconciler::new();
    let stale = picture().await;
    rc.pass(Some(&stale)).await.unwrap();
    let start = m.calls();
    let mut record = person::record().unwrap();
    let (told, call) = broken(
        &m,
        &mut rc,
        case,
        person::close(&mut record, &crate::Hands, &at, &record::now_ms),
    )
    .await;
    let steps = m.steps(start);
    rc.settle(&stale).await;
    let ctx = format!("{call}: told {told:?}; {}", rc.left());
    eprintln!("{:?} settled. {ctx}", m.begun.elapsed());
    let archived = rc.record.archived().unwrap();
    let t = crate::Hands.get(&at).await.unwrap();
    let closed = archived
        .iter()
        .any(|a| a.agent_session_id == SID && a.closed);
    let as_it_was = t
        .as_ref()
        .is_some_and(|t| t["state"] == "live" && t["keep"] == true)
        && archived.is_empty();
    match &told {
        Ok(()) => {
            assert!(closed, "archived as closed: {ctx}");
            assert_eq!(t, None, "its terminal removed: {ctx}");
            assert_eq!(m.running().await, 0, "{ctx}");
        }
        Err(e) if e.starts_with("Couldn't close it") => {
            assert!(as_it_was, "as it was: {t:?}; {ctx}");
            assert_eq!(m.running().await, 1, "{ctx}");
        }
        Err(e) if e.starts_with("Sheepy can't tell whether it closed") => {
            if as_it_was {
                assert_eq!(m.running().await, 1, "{ctx}");
            } else {
                assert!(closed && t.is_none(), "closed, or as it was: {t:?}; {ctx}");
                assert_eq!(m.running().await, 0, "{ctx}");
            }
        }
        Err(e) => panic!("words the person can act on, not {e:?}: {ctx}"),
    }
    assert_eq!(rc.violations, vec![], "{ctx}");
    assert!(rc.record.actions().unwrap().is_empty(), "{ctx}");
    assert!(
        rc.told.iter().all(|n| !n.resume),
        "never told it ended: {:?}; {ctx}",
        rc.told
    );
    (steps, call)
}

/// Each close case for `fault`, after one with nothing broken: its read,
/// kill and remove among the calls broken.
async fn close_with(fault: Fault) {
    let (steps, _) = close_as(&Case::default()).await;
    let mut broken = vec![];
    for case in cases(fault, &steps) {
        broken.push(once_it_comes(case, |c| async move { close_as(&c).await }).await);
    }
    covers(&broken, &["get vps/t1", "kill vps/t1", "rm vps/t1"]);
}

/// How many times a case runs until its call comes: a call some runs make
/// and others don't (`SOMETIMES`) is broken on a run that makes it.
const TRIES: usize = 3;

/// A look at a terminal (`get`): the wait for a chat makes one only while
/// its helper hasn't written its state yet (agentd.rs `wait_for`), so a run
/// makes it or not as quick as the machine is. The look an action always
/// makes is among the calls `covers` wants broken.
const SOMETIMES: &str = "get ";

/// `case` run with `run` until its call came, `TRIES` times at most: what
/// was broken the last time.
async fn once_it_comes<F, Fut>(case: Case, run: F) -> String
where
    F: Fn(Case) -> Fut,
    Fut: std::future::Future<Output = (Vec<String>, String)>,
{
    let mut call = String::new();
    for _ in 0..TRIES {
        call = run(case.clone()).await.1;
        if !call.contains("never came") {
            break;
        }
    }
    call
}

/// That every case broke its call, or had none to break in any of its
/// runs (a `SOMETIMES` look: each run went as nothing broken, and what it
/// was told held all the same), and one of them a call starting with each
/// of `calls`.
fn covers(broken: &[String], calls: &[&str]) {
    let sometimes = format!("never came ({SOMETIMES}");
    assert!(
        broken
            .iter()
            .all(|b| !b.contains("never came") || b.contains(&sometimes)),
        "{broken:#?}"
    );
    for c in calls {
        assert!(
            broken.iter().any(|b| b
                .split_once(" at ")
                .is_some_and(|(_, at)| at.starts_with(c))),
            "{c} broken: {broken:#?}"
        );
    }
}

#[test]
fn a_look_at_a_terminal_that_never_came_is_let_be_and_no_other_call() {
    let broken = |missed: &str| vec!["Drop at run --bg".to_string(), missed.to_string()];
    covers(
        &broken("Drop: never came (get vps/t1 --json)"),
        &["run --bg"],
    );
    for missed in [
        "Drop: never came (run --bg)",
        "Lost: never came (label vps/t1 sheepy.agent_session_id=c1)",
        "Late: never came (exec --json --on vps --timeout 20 -- sh -c get)",
    ] {
        let refused = std::panic::catch_unwind(|| covers(&broken(missed), &["run --bg"]));
        assert!(refused.is_err(), "{missed} refused");
    }
}

#[tokio::test]
async fn a_close_whose_machine_drops_at_any_step_is_as_told() {
    close_with(Fault::Drop).await;
}

#[tokio::test]
async fn a_close_with_a_blip_at_any_step_is_as_told() {
    close_with(Fault::Blip).await;
}

#[tokio::test]
async fn a_close_whose_reply_is_lost_at_any_step_is_as_told() {
    close_with(Fault::Lost).await;
}

#[tokio::test]
async fn a_close_with_a_late_reply_at_any_step_is_as_told() {
    close_with(Fault::Late).await;
}

// ------------------------------------------------------------ reopen

/// The person reopens SID, closed in Sheepy, on vps as `case` says. Told
/// Ok: it runs once, out of the archive. Told it failed: it runs nowhere
/// and is still closed in the archive, unless the words said it may have
/// started (then it runs once, out of the archive). Never twice, and the
/// check finds nothing. How many calls the reopen made.
async fn reopen_as(case: &Case) -> (Vec<String>, String) {
    let m = Machine::new();
    let mut rc = Reconciler::new();
    let c = act::Conversation {
        machine: MACHINE.into(),
        agent: "claude".into(),
        agent_session_id: SID.into(),
        cwd: m.folder(),
        title: Some(TITLE.into()),
        grp: None,
    };
    let now = record::now_ms();
    rc.record
        .archive_put(&c.archived(true, "closed in Sheepy", now), By::Person, now)
        .unwrap();
    let stale = picture().await;
    rc.pass(Some(&stale)).await.unwrap();
    let start = m.calls();
    let (told, call) = broken(
        &m,
        &mut rc,
        case,
        reopen(
            &mut timing::Clock::new(),
            Some(MACHINE.into()),
            m.folder(),
            SID.into(),
            Some(TITLE.into()),
            Some("claude".into()),
        ),
    )
    .await;
    let steps = m.steps(start);
    rc.settle(&stale).await;
    let ctx = format!("{call}: told {told:?}; {}", rc.left());
    eprintln!("{:?} settled. {ctx}", m.begun.elapsed());
    let closed = rc
        .record
        .archived()
        .unwrap()
        .iter()
        .any(|a| a.agent_session_id == SID && a.closed);
    let running = m.running().await;
    match &told {
        Ok(_) => assert_eq!((running, closed), (1, false), "{ctx}"),
        Err(e) if may_have_started(e) => {
            assert!(
                (running, closed) == (1, false) || (running, closed) == (0, true),
                "{ctx}"
            );
        }
        Err(_) => assert_eq!((running, closed), (0, true), "{ctx}"),
    }
    assert_eq!(rc.violations, vec![], "{ctx}");
    assert!(rc.record.actions().unwrap().is_empty(), "{ctx}");
    (steps, call)
}

/// Whether the person was told a start may have happened all the same.
fn may_have_started(e: &str) -> bool {
    e.contains("may still be") || e.contains("can't tell")
}

/// Each reopen case for `fault`, after one with nothing broken: its look
/// for copies, its start and its wait for the chat among the calls broken.
async fn reopen_with(fault: Fault) {
    let (steps, _) = reopen_as(&Case::default()).await;
    let mut broken = vec![];
    for case in cases(fault, &steps) {
        broken.push(once_it_comes(case, |c| async move { reopen_as(&c).await }).await);
    }
    covers(
        &broken,
        &["ls --json --on vps", "exec --json --on vps", "run --bg"],
    );
}

#[tokio::test]
async fn a_reopen_whose_machine_drops_at_any_step_is_as_told() {
    reopen_with(Fault::Drop).await;
}

#[tokio::test]
async fn a_reopen_with_a_blip_at_any_step_is_as_told() {
    reopen_with(Fault::Blip).await;
}

#[tokio::test]
async fn a_reopen_whose_reply_is_lost_at_any_step_is_as_told() {
    reopen_with(Fault::Lost).await;
}

#[tokio::test]
async fn a_reopen_with_a_late_reply_at_any_step_is_as_told() {
    reopen_with(Fault::Late).await;
}

// ------------------------------------------------------------ fork

/// The live terminals forked from SID, as herdr-core's picture has them.
async fn forks() -> Vec<String> {
    picture()
        .await
        .on(MACHINE)
        .filter(|t| t["state"] == "live" && t["labels"][view::FORKED_FROM_LABEL] == SID)
        .filter_map(|t| t["address"].as_str().map(String::from))
        .collect()
}

/// The person forks SID's chat on vps as `case` says. Told Ok: one fork
/// runs, the one told. Told it failed: none runs, unless the words said it
/// may (then at most one). SID's chat goes on as it was, and the check
/// finds nothing. How many calls the fork made.
async fn fork_as(case: &Case) -> (Vec<String>, String) {
    let m = Machine::new();
    let at = m.chat().await;
    let mut rc = Reconciler::new();
    let stale = picture().await;
    rc.pass(Some(&stale)).await.unwrap();
    let log = m
        .home
        .join(format!(".claude/projects/-w/{SID}.jsonl"))
        .to_str()
        .unwrap()
        .to_string();
    let start = m.calls();
    let (told, call) = broken(
        &m,
        &mut rc,
        case,
        fork_timed(
            &mut timing::Clock::new(),
            at.clone(),
            log,
            "Another way".into(),
            None,
        ),
    )
    .await;
    let steps = m.steps(start);
    rc.settle(&stale).await;
    let ctx = format!("{call}: told {told:?}; {}", rc.left());
    eprintln!("{:?} settled. {ctx}", m.begun.elapsed());
    let forks = forks().await;
    match &told {
        Ok(new) => assert_eq!(forks, std::slice::from_ref(new), "{ctx}"),
        Err(e) if e.starts_with("The fork may still be") => assert!(forks.len() <= 1, "{ctx}"),
        Err(_) => assert_eq!(forks, Vec::<String>::new(), "{ctx}"),
    }
    let parent = crate::Hands.get(&at).await.unwrap().unwrap();
    assert_eq!(parent["state"], "live", "{ctx}");
    assert_eq!(m.running().await, 1, "SID's chat, once: {ctx}");
    assert_eq!(rc.violations, vec![], "{ctx}");
    assert!(rc.record.actions().unwrap().is_empty(), "{ctx}");
    (steps, call)
}

/// Each fork case for `fault`, after one with nothing broken: its read of
/// the session, its start and its wait for the chat among the calls broken.
async fn fork_with(fault: Fault) {
    let (steps, _) = fork_as(&Case::default()).await;
    let mut broken = vec![];
    for case in cases(fault, &steps) {
        broken.push(once_it_comes(case, |c| async move { fork_as(&c).await }).await);
    }
    covers(&broken, &["get vps/t1", "run --bg", "exec --json --on vps"]);
}

#[tokio::test]
async fn a_fork_whose_machine_drops_at_any_step_is_as_told() {
    fork_with(Fault::Drop).await;
}

#[tokio::test]
async fn a_fork_with_a_blip_at_any_step_is_as_told() {
    fork_with(Fault::Blip).await;
}

#[tokio::test]
async fn a_fork_whose_reply_is_lost_at_any_step_is_as_told() {
    fork_with(Fault::Lost).await;
}

#[tokio::test]
async fn a_fork_with_a_late_reply_at_any_step_is_as_told() {
    fork_with(Fault::Late).await;
}

// ------------------------------------------------------------ move to chat

/// The person moves SID, running on vps outside Sheepy (a terminal app's
/// Claude Code), to the chat as `case` says (decision 7). Told Ok: it runs
/// once, in Sheepy, the copy there gone. Told it was left running there, or
/// that nothing was moved: it runs there, and nothing of it here. Told it
/// ended there, or may have: once the machine is back, it runs once, here
/// or there. Never twice, and the check finds nothing. How many calls the
/// move made.
async fn take_over_as(case: &Case) -> (Vec<String>, String) {
    let m = Machine::new();
    let mut outside = Outside::start(&m.home, &m.home.join("bin/claude"), &["--resume", SID]);
    let mut rc = Reconciler::new();
    let stale = picture().await;
    rc.pass(Some(&stale)).await.unwrap();
    let start = m.calls();
    let (told, call) = broken(
        &m,
        &mut rc,
        case,
        take_over_noted(
            &mut timing::Clock::new(),
            Some(MACHINE.into()),
            outside.pid(),
            "claude".into(),
            SID.into(),
            m.folder(),
            Some(TITLE.into()),
        ),
    )
    .await;
    let steps = m.steps(start);
    rc.settle(&stale).await;
    let ctx = format!("{call}: told {told:?}; {}", rc.left());
    eprintln!("{:?} settled. {ctx}", m.begun.elapsed());
    let (there, here) = (outside.running(), m.running().await);
    match &told {
        Ok(_) => assert_eq!((there, here), (false, 1), "{ctx}"),
        Err(e) if e.contains("so it was left running there") || e.contains("nothing was moved") => {
            assert_eq!((there, here), (true, 0), "{ctx}");
        }
        Err(e) if e.starts_with("It ended there") || e.starts_with("It may have ended there") => {
            assert!(
                (there, here) == (false, 1) || (there, here) == (true, 0),
                "once, here or there: {ctx}"
            );
        }
        Err(e) => panic!("words the person can act on, not {e:?}: {ctx}"),
    }
    assert_eq!(rc.violations, vec![], "{ctx}");
    assert!(rc.record.actions().unwrap().is_empty(), "{ctx}");
    (steps, call)
}

/// Each move case for `fault`, after one with nothing broken: its look for
/// copies, its held start, its end there, the label it begins with and its
/// wait for the chat among the calls broken.
async fn take_over_with(fault: Fault) {
    let (steps, _) = take_over_as(&Case::default()).await;
    let mut broken = vec![];
    for case in cases(fault, &steps) {
        broken.push(once_it_comes(case, |c| async move { take_over_as(&c).await }).await);
    }
    covers(
        &broken,
        &[
            "ls --json --on vps",
            "exec --json --on vps",
            "run --bg",
            "label vps/t1",
        ],
    );
}

#[tokio::test]
async fn a_move_to_chat_whose_machine_drops_at_any_step_is_as_told() {
    take_over_with(Fault::Drop).await;
}

#[tokio::test]
async fn a_move_to_chat_with_a_blip_at_any_step_is_as_told() {
    take_over_with(Fault::Blip).await;
}

#[tokio::test]
async fn a_move_to_chat_whose_reply_is_lost_at_any_step_is_as_told() {
    take_over_with(Fault::Lost).await;
}

#[tokio::test]
async fn a_move_to_chat_with_a_late_reply_at_any_step_is_as_told() {
    take_over_with(Fault::Late).await;
}
