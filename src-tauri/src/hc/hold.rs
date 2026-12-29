//! Sheepy's calls to herdr-core, held across a herdr-core update
//! (docs/design/sessions-plan.md, decision 28).
//!
//! herdr-core's own update keeps every terminal and its program, but its
//! core restarts: for a moment nothing answers, and a call that's under way
//! when the old core stops is cut off ("the core restarted while this ran",
//! or on a machine "lost the line to vps during the call"), whether or not
//! it was done. So the rollout (core_update.rs) closes the gate for where
//! it updates before it starts: no new call goes there until it's done,
//! and it waits for the ones under way to end. A call that comes meanwhile
//! waits for as long as the update runs (its `Closed` kept), at most that
//! update's own limit, then goes as usual: to the person it's a slower
//! answer, never an error. The held calls go in the order they came, each
//! once the one before it to the same place has ended, so herdr-core gets
//! a person's sends and keys as they were made.
//!
//! Where a call goes (`target`): this computer (`""`), or the machine its
//! `--on` or its terminal's address names. Closed for `""` (this computer's
//! update), every call waits: each machine's line runs through this
//! computer's herdr-core. Closed for a machine, only calls there wait.
//!
//! Only this Sheepy's calls are held. Another program calling herdr-core
//! meanwhile meets herdr-core as it is: Sheepy's reads try again when
//! herdr-core says it restarted (hc.rs `run`).

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::Instant;

/// The gate: where it's closed, the calls under way by where they go, and
/// the ones waiting.
#[derive(Default)]
pub struct Gate {
    state: Mutex<State>,
    changed: Notify,
}

#[derive(Default)]
struct State {
    /// Where it's closed: each `Closed` by its number, with where, and
    /// until when at most (its update's own limit).
    closed: BTreeMap<u64, (String, Instant)>,
    /// The calls under way, by where they go.
    under_way: HashMap<String, usize>,
    /// The calls waiting, by their number (the order they came): where
    /// each goes.
    waiting: BTreeMap<u64, String>,
    /// The calls that waited and are under way, by where they go: the
    /// next one waiting there goes once it has ended.
    going: HashMap<String, usize>,
    /// The next number, for a `Closed` or a call waiting.
    next: u64,
}

impl State {
    /// The latest a hold on `target` lasts until, if it's held at `now`.
    fn held_until(&self, target: &str, now: Instant) -> Option<Instant> {
        self.closed
            .values()
            .filter(|(scope, until)| (scope.is_empty() || scope == target) && now < *until)
            .map(|(_, until)| *until)
            .max()
    }

    fn holds(&self, target: &str, now: Instant) -> bool {
        self.held_until(target, now).is_some()
    }

    /// The calls under way that an update of `scope` would cut off.
    fn cut_off_by(&self, scope: &str) -> usize {
        match scope {
            "" => self.under_way.values().sum(),
            m => self.under_way.get(m).copied().unwrap_or(0),
        }
    }

    /// The first call waiting to go to `target`.
    fn first_waiting(&self, target: &str) -> Option<u64> {
        self.waiting
            .iter()
            .find(|(_, t)| *t == target)
            .map(|(n, _)| *n)
    }

    fn number(&mut self) -> u64 {
        self.next += 1;
        self.next
    }
}

/// The gate Sheepy's calls go through. In tests, one per test (thread), so
/// a test that closes it holds up no other.
pub fn gate() -> &'static Gate {
    #[cfg(test)]
    {
        thread_local! {
            static GATE: &'static Gate = Box::leak(Box::default());
        }
        GATE.with(|g| *g)
    }
    #[cfg(not(test))]
    {
        static GATE: std::sync::OnceLock<Gate> = std::sync::OnceLock::new();
        GATE.get_or_init(Gate::default)
    }
}

/// Where a call with `args` goes: the machine its `--on` names, else the
/// one a terminal address among them names (`vps/t3`), else this computer
/// (`""`). A word with one `/` that isn't an address (a relative folder,
/// say) may name a machine that isn't one: it only waits for nothing.
pub fn target(args: &[&str]) -> String {
    if let Some(i) = args.iter().position(|a| *a == "--on")
        && let Some(m) = args.get(i + 1)
    {
        return m.to_string();
    }
    if let Some(m) = args.iter().find_map(|a| a.strip_prefix("--on=")) {
        return m.to_string();
    }
    // Only what comes before `--`: after it is a program's own arguments.
    args.iter()
        .take_while(|a| **a != "--")
        .find_map(|a| {
            let (m, t) = a.split_once('/')?;
            let word = |s: &str| {
                !s.is_empty()
                    && s.chars()
                        .all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c))
            };
            (word(m) && word(t) && !a.starts_with('-')).then(|| m.to_string())
        })
        .unwrap_or_default()
}

impl Gate {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// A call under way: counted until it's dropped.
#[must_use = "the call counts as under way only while this is kept"]
pub struct UnderWay {
    gate: &'static Gate,
    target: String,
    /// It waited: the next one waiting there goes once it has ended.
    waited: bool,
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        {
            let mut st = self.gate.state();
            let count = |m: &mut HashMap<String, usize>, t: &str| {
                if let Some(n) = m.get_mut(t) {
                    *n -= 1;
                    if *n == 0 {
                        m.remove(t);
                    }
                }
            };
            count(&mut st.under_way, &self.target);
            if self.waited {
                count(&mut st.going, &self.target);
            }
        }
        self.gate.changed.notify_waiters();
    }
}

/// A call's place among the ones waiting, given up if the call is (its
/// caller stopped waiting): the ones after it don't wait for it.
struct Waiting {
    gate: &'static Gate,
    /// None once it has gone.
    number: Option<u64>,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if let Some(n) = self.number {
            self.gate.state().waiting.remove(&n);
            self.gate.changed.notify_waiters();
        }
    }
}

/// The gate closed for an update of `scope`: open again when dropped
/// (whatever becomes of the update, a panic too), or once its limit has
/// passed.
#[must_use = "the gate opens again as soon as this is dropped"]
pub struct Closed {
    gate: &'static Gate,
    number: u64,
}

impl Drop for Closed {
    fn drop(&mut self) {
        self.gate.state().closed.remove(&self.number);
        self.gate.changed.notify_waiters();
    }
}

impl Gate {
    /// Waits while the gate is closed for `target` (as long as its update
    /// runs, at most until its limit), and after the calls there that came
    /// before it and waited, until each has ended; then counts the call as
    /// under way. How long it waited, too (zero: it didn't).
    pub async fn enter(&'static self, target: &str) -> (UnderWay, Duration) {
        let started = Instant::now();
        let mut place: Option<Waiting> = None;
        loop {
            // Registered before the state is read: a change between the
            // two still wakes it.
            let changed = self.changed.notified();
            let wake = {
                let mut st = self.state();
                let now = Instant::now();
                let mine = place.as_ref().and_then(|p| p.number);
                let first = st.first_waiting(target) == mine;
                let free = !st.holds(target, now) && !st.going.contains_key(target);
                if first && free {
                    let waited = mine.is_some();
                    if let Some(n) = mine {
                        st.waiting.remove(&n);
                        *st.going.entry(target.to_string()).or_default() += 1;
                    }
                    if let Some(p) = place.as_mut() {
                        p.number = None;
                    }
                    *st.under_way.entry(target.to_string()).or_default() += 1;
                    let way = UnderWay {
                        gate: self,
                        target: target.to_string(),
                        waited,
                    };
                    let waited = if waited {
                        started.elapsed()
                    } else {
                        Duration::ZERO
                    };
                    return (way, waited);
                }
                if place.is_none() {
                    let n = st.number();
                    st.waiting.insert(n, target.to_string());
                    place = Some(Waiting {
                        gate: self,
                        number: Some(n),
                    });
                }
                // A hold that ends by its limit wakes no one: it's looked
                // at again then.
                st.held_until(target, now)
            };
            match wake {
                Some(until) => {
                    let _ = tokio::time::timeout_at(until, changed).await;
                }
                None => changed.await,
            }
        }
    }

    /// Closes the gate for an update of `scope` (`""`: this computer, and
    /// so every machine; else that machine), then waits for the calls under
    /// way that it would cut off, for at most `drain`. None, the gate open
    /// again, if they hadn't all ended by then: the update waits for
    /// another time. Closed, it holds the calls there until it's dropped
    /// or `limit` has passed since it closed (the update's own limit, its
    /// drain with it): an update that ran away holds nothing for ever.
    pub async fn close(
        &'static self,
        scope: &str,
        drain: Duration,
        limit: Duration,
    ) -> Option<Closed> {
        let closed = {
            let mut st = self.state();
            let number = st.number();
            st.closed
                .insert(number, (scope.to_string(), Instant::now() + limit));
            Closed { gate: self, number }
        };
        let until = Instant::now() + drain;
        loop {
            let ended = self.changed.notified();
            if self.state().cut_off_by(scope) == 0 {
                return Some(closed);
            }
            if tokio::time::timeout_at(until, ended).await.is_err() {
                return None;
            }
        }
    }

    /// Closes the gate for an update of `scope` that runs already (one a
    /// Sheepy that stopped left running, core_update.rs `wait_out`): new
    /// calls there wait from now, until it's dropped or `limit` has
    /// passed; the ones under way aren't waited for (the update doesn't
    /// wait for them either).
    pub fn hold(&'static self, scope: &str, limit: Duration) -> Closed {
        let mut st = self.state();
        let number = st.number();
        st.closed
            .insert(number, (scope.to_string(), Instant::now() + limit));
        Closed { gate: self, number }
    }

    /// Whether calls to `target` wait now (for an update there).
    pub fn holds(&self, target: &str) -> bool {
        self.state().holds(target, Instant::now())
    }

    /// How many calls are under way to `target`.
    #[cfg(test)]
    pub fn under_way(&self, target: &str) -> usize {
        self.state().under_way.get(target).copied().unwrap_or(0)
    }

    /// How many calls are waiting.
    #[cfg(test)]
    fn waiting(&self) -> usize {
        self.state().waiting.len()
    }
}

/// A limit for a test's update longer than any test: what holds the
/// calls is the update running (its `Closed` kept).
#[cfg(test)]
pub(crate) const LONG: Duration = Duration::from_secs(600);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_goes_where_its_on_or_its_address_says() {
        assert_eq!(target(&["get", "t3", "--json"]), "");
        assert_eq!(target(&["get", "vps/t3", "--json"]), "vps");
        assert_eq!(target(&["ls", "--json", "--on", "vps"]), "vps");
        assert_eq!(target(&["ls", "--json", "--on=devdesk"]), "devdesk");
        assert_eq!(
            target(&["exec", "--json", "--on", "vps", "--", "sh", "-c", "a/b"]),
            "vps"
        );
        // A program's own arguments, after `--`, aren't where the call goes.
        assert_eq!(target(&["run", "--bg", "--", "cat", "src/x"]), "");
        assert_eq!(target(&["machine", "ls", "--json"]), "");
        assert_eq!(target(&["machine", "update", "vps", "--json"]), "");
        // Paths aren't addresses.
        assert_eq!(
            target(&["run", "--cwd", "/srv/shop", "--", "x"]),
            "",
            "a path"
        );
        assert_eq!(target(&["label", "t1", "sheepy.group=a/b"]), "", "a label");
        assert_eq!(target(&["--on"]), "", "an --on with nothing after it");
    }

    #[tokio::test]
    async fn a_call_waits_while_its_place_is_updated_then_goes() {
        let g = gate();
        let closed = g.close("vps", Duration::from_secs(1), LONG).await.unwrap();
        assert!(g.holds("vps") && !g.holds("") && !g.holds("devdesk"));
        // Elsewhere: at once.
        let (here, waited) = g.enter("").await;
        assert_eq!(waited, Duration::ZERO);
        drop(here);
        // Timed from before it's spawned: the task may start late.
        let before = Instant::now();
        let held = tokio::spawn(async move {
            let (_way, waited) = gate().enter("vps").await;
            (waited, before.elapsed())
        });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(!held.is_finished(), "held while it's closed");
        drop(closed);
        let (waited, took) = held.await.unwrap();
        assert!(waited > Duration::ZERO, "it waited");
        assert!(took >= Duration::from_millis(700), "{took:?}");
        assert!(!g.holds("vps"));
    }

    #[tokio::test]
    async fn this_computers_update_holds_every_call() {
        let g = gate();
        let closed = g.close("", Duration::from_secs(1), LONG).await.unwrap();
        for t in ["", "vps", "devdesk"] {
            assert!(g.holds(t), "{t}");
        }
        let before = Instant::now();
        let held = tokio::spawn(async move {
            let waited = gate().enter("devdesk").await.1;
            (waited, before.elapsed())
        });
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!held.is_finished());
        drop(closed);
        let (waited, took) = held.await.unwrap();
        assert!(waited > Duration::ZERO && took >= Duration::from_millis(500));
    }

    /// An update that ran past its own limit (stuck) holds nothing more:
    /// its calls go, though it isn't over.
    #[tokio::test]
    async fn a_call_held_past_its_updates_limit_goes_all_the_same() {
        let g = gate();
        let before = Instant::now();
        let _closed = g
            .close("vps", Duration::from_secs(1), Duration::from_millis(400))
            .await
            .unwrap();
        let (way, waited) = g.enter("vps").await;
        assert!(waited > Duration::ZERO);
        assert!(before.elapsed() >= Duration::from_millis(400));
        assert_eq!(g.under_way("vps"), 1, "and it counts as under way");
        assert!(!g.holds("vps"));
        drop(way);
        // Another update there, closed meanwhile, holds for its own limit.
        let _again = g.close("vps", Duration::ZERO, LONG).await.unwrap();
        assert!(g.holds("vps"));
    }

    /// The held calls go in the order they came, each once the one before
    /// it there has ended; elsewhere, nothing waits for them.
    #[tokio::test]
    async fn held_calls_go_one_at_a_time_in_the_order_they_came() {
        let g = gate();
        let closed = g.close("vps", Duration::from_secs(1), LONG).await.unwrap();
        let went = std::sync::Arc::new(Mutex::new(vec![]));
        let mut calls = vec![];
        for i in 0..5 {
            let went = went.clone();
            calls.push(tokio::spawn(async move {
                let (way, _) = gate().enter("vps").await;
                went.lock().unwrap().push((i, "went"));
                // The one that came first takes longest.
                tokio::time::sleep(Duration::from_millis(100 - 20 * i)).await;
                went.lock().unwrap().push((i, "ended"));
                drop(way);
            }));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(g.waiting(), 5);
        // Somewhere else: at once.
        assert_eq!(g.enter("devdesk").await.1, Duration::ZERO);
        drop(closed);
        for c in calls {
            c.await.unwrap();
        }
        let want: Vec<_> = (0..5).flat_map(|i| [(i, "went"), (i, "ended")]).collect();
        assert_eq!(*went.lock().unwrap(), want);
        assert_eq!(g.waiting(), 0);
    }

    /// A call that comes as the held ones are still going waits behind
    /// them: it doesn't overtake what was sent before it.
    #[tokio::test]
    async fn a_call_after_the_update_waits_for_the_held_ones_before_it() {
        let g = gate();
        let closed = g.close("vps", Duration::from_secs(1), LONG).await.unwrap();
        let first = tokio::spawn(async move { gate().enter("vps").await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(closed);
        let (first_way, _) = first.await.unwrap();
        let late = tokio::spawn(async move { gate().enter("vps").await.1 });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!late.is_finished(), "behind the held call still under way");
        drop(first_way);
        assert!(late.await.unwrap() > Duration::ZERO);
        // Once none is left, calls go at once again.
        assert_eq!(g.enter("vps").await.1, Duration::ZERO);
    }

    /// A held call given up (its caller stopped) holds up none after it.
    #[tokio::test]
    async fn a_held_call_given_up_holds_up_none_after_it() {
        let g = gate();
        let closed = g.close("vps", Duration::from_secs(1), LONG).await.unwrap();
        let given_up = tokio::spawn(async move { gate().enter("vps").await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let next = tokio::spawn(async move { gate().enter("vps").await.1 });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(g.waiting(), 2);
        given_up.abort();
        let _ = given_up.await;
        assert_eq!(g.waiting(), 1);
        drop(closed);
        assert!(next.await.unwrap() > Duration::ZERO);
        assert_eq!(g.waiting(), 0);
        assert_eq!(g.under_way("vps"), 0);
    }

    #[tokio::test]
    async fn an_update_waits_for_the_calls_it_would_cut_off() {
        let g = gate();
        let (there, _) = g.enter("vps").await;
        let (here, _) = g.enter("").await;
        // vps's update: only vps's call is waited for.
        let closing = tokio::spawn(async move {
            let started = Instant::now();
            let c = gate().close("vps", Duration::from_secs(10), LONG).await;
            (c.is_some(), started.elapsed())
        });
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!closing.is_finished(), "vps's call is still under way");
        // A new call there waits meanwhile: nothing new starts as it drains.
        let late = tokio::spawn(async move { gate().enter("vps").await.1 });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(!late.is_finished());
        drop(there);
        let (ok, took) = closing.await.unwrap();
        assert!(ok);
        assert!(took >= Duration::from_millis(400), "{took:?}");
        assert_eq!(g.under_way(""), 1, "this computer's call goes on");
        drop(here);
        // The closing task's guard is gone with it: the late call goes.
        late.await.unwrap();
        assert!(!g.holds("vps"));
    }

    #[tokio::test]
    async fn this_computers_update_waits_for_every_call() {
        let g = gate();
        let (there, _) = g.enter("vps").await;
        let closing = tokio::spawn(async move {
            gate()
                .close("", Duration::from_secs(10), LONG)
                .await
                .is_some()
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !closing.is_finished(),
            "a machine's call runs through this computer's core"
        );
        drop(there);
        assert!(closing.await.unwrap());
    }

    #[tokio::test]
    async fn an_update_that_cant_drain_in_time_opens_the_gate_again() {
        let g = gate();
        let (_long, _) = g.enter("vps").await;
        assert!(
            g.close("vps", Duration::from_millis(300), LONG)
                .await
                .is_none()
        );
        assert!(!g.holds("vps"), "nothing stays held");
        let (_next, waited) = g.enter("vps").await;
        assert_eq!(waited, Duration::ZERO);
    }

    /// An update already running (a stopped Sheepy's) holds the calls at
    /// once, whatever is under way, for at most its limit.
    #[tokio::test]
    async fn an_update_already_running_holds_at_once_for_its_limit() {
        let g = gate();
        let (under_way, _) = g.enter("vps").await;
        let held = g.hold("vps", Duration::from_millis(300));
        assert!(g.holds("vps") && !g.holds("devdesk"));
        let before = Instant::now();
        let (_way, waited) = g.enter("vps").await;
        assert!(waited > Duration::ZERO && before.elapsed() >= Duration::from_millis(300));
        drop(under_way);
        drop(held);
        let _again = g.hold("", LONG);
        assert!(g.holds("devdesk"));
    }

    #[tokio::test]
    async fn the_gate_opens_when_the_update_ends_whatever_way_it_ends() {
        let g = gate();
        let task = tokio::spawn(async move {
            let _closed = gate()
                .close("vps", Duration::from_secs(1), LONG)
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(g.holds("vps"));
        task.abort();
        let _ = task.await;
        assert!(!g.holds("vps"), "an update stopped part way holds nothing");
    }
}
