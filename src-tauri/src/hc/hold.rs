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
//! waits (at most `hold_limit`), then goes as usual: to the person it's a
//! slower answer, never an error.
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

/// The longest a call waits for an update to end before it goes all the
/// same: herdr-core's own swap and restart takes a second or two (and its
/// clients wait 15 s for a new core), a machine's a few more for the copy.
pub fn hold_limit() -> Duration {
    crate::core_update::limit(Duration::from_secs(5), Duration::from_secs(120))
}

/// The gate: where it's closed, and the calls under way by where they go.
#[derive(Default)]
pub struct Gate {
    state: Mutex<State>,
    changed: Notify,
}

#[derive(Default)]
struct State {
    /// Where it's closed, and how many times (each `Closed` once).
    closed: BTreeMap<String, usize>,
    /// The calls under way, by where they go.
    under_way: HashMap<String, usize>,
}

impl State {
    fn holds(&self, target: &str) -> bool {
        self.closed.contains_key("") || self.closed.contains_key(target)
    }

    /// The calls under way that an update of `scope` would cut off.
    fn cut_off_by(&self, scope: &str) -> usize {
        match scope {
            "" => self.under_way.values().sum(),
            m => self.under_way.get(m).copied().unwrap_or(0),
        }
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

/// A call under way: counted until it's dropped.
#[must_use = "the call counts as under way only while this is kept"]
pub struct UnderWay {
    gate: &'static Gate,
    target: String,
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        {
            let mut st = self.gate.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(n) = st.under_way.get_mut(&self.target) {
                *n -= 1;
                if *n == 0 {
                    st.under_way.remove(&self.target);
                }
            }
        }
        self.gate.changed.notify_waiters();
    }
}

/// The gate closed for an update of `scope`: open again when dropped
/// (whatever becomes of the update, a panic too).
#[must_use = "the gate opens again as soon as this is dropped"]
pub struct Closed {
    gate: &'static Gate,
    scope: String,
}

impl Drop for Closed {
    fn drop(&mut self) {
        {
            let mut st = self.gate.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(n) = st.closed.get_mut(&self.scope) {
                *n -= 1;
                if *n == 0 {
                    st.closed.remove(&self.scope);
                }
            }
        }
        self.gate.changed.notify_waiters();
    }
}

impl Gate {
    /// Waits while the gate is closed for `target`, for at most `limit`,
    /// then counts the call as under way. How long it waited, too (zero:
    /// it didn't).
    pub async fn enter(&'static self, target: &str, limit: Duration) -> (UnderWay, Duration) {
        let started = Instant::now();
        let until = started + limit;
        let mut held = false;
        loop {
            // Registered before the state is read: an opening between the
            // two still wakes it.
            let opened = self.changed.notified();
            {
                let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
                if !st.holds(target) || Instant::now() >= until {
                    *st.under_way.entry(target.to_string()).or_default() += 1;
                    let way = UnderWay {
                        gate: self,
                        target: target.to_string(),
                    };
                    let waited = if held {
                        started.elapsed()
                    } else {
                        Duration::ZERO
                    };
                    return (way, waited);
                }
            }
            held = true;
            let _ = tokio::time::timeout_at(until, opened).await;
        }
    }

    /// Closes the gate for an update of `scope` (`""`: this computer, and
    /// so every machine; else that machine), then waits for the calls under
    /// way that it would cut off, for at most `drain`. None, the gate open
    /// again, if they hadn't all ended by then: the update waits for
    /// another time.
    pub async fn close(&'static self, scope: &str, drain: Duration) -> Option<Closed> {
        {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            *st.closed.entry(scope.to_string()).or_default() += 1;
        }
        let closed = Closed {
            gate: self,
            scope: scope.to_string(),
        };
        let until = Instant::now() + drain;
        loop {
            let ended = self.changed.notified();
            if self
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .cut_off_by(scope)
                == 0
            {
                return Some(closed);
            }
            if tokio::time::timeout_at(until, ended).await.is_err() {
                return None;
            }
        }
    }

    /// Whether calls to `target` wait now.
    pub fn holds(&self, target: &str) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .holds(target)
    }

    /// How many calls are under way to `target`.
    #[cfg(test)]
    pub fn under_way(&self, target: &str) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .under_way
            .get(target)
            .copied()
            .unwrap_or(0)
    }
}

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
        let closed = g.close("vps", Duration::from_secs(1)).await.unwrap();
        assert!(g.holds("vps") && !g.holds("") && !g.holds("devdesk"));
        // Elsewhere: at once.
        let (here, waited) = g.enter("", hold_limit()).await;
        assert_eq!(waited, Duration::ZERO);
        drop(here);
        let held = tokio::spawn(async move {
            let (_way, waited) = gate().enter("vps", hold_limit()).await;
            waited
        });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(!held.is_finished(), "held while it's closed");
        drop(closed);
        let waited = held.await.unwrap();
        assert!(waited >= Duration::from_millis(700), "{waited:?}");
        assert!(!g.holds("vps"));
    }

    #[tokio::test]
    async fn this_computers_update_holds_every_call() {
        let g = gate();
        let closed = g.close("", Duration::from_secs(1)).await.unwrap();
        for t in ["", "vps", "devdesk"] {
            assert!(g.holds(t), "{t}");
        }
        let held = tokio::spawn(async move { gate().enter("devdesk", hold_limit()).await.1 });
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!held.is_finished());
        drop(closed);
        assert!(held.await.unwrap() >= Duration::from_millis(500));
    }

    #[tokio::test]
    async fn a_call_held_past_its_limit_goes_all_the_same() {
        let g = gate();
        let _closed = g.close("vps", Duration::from_secs(1)).await.unwrap();
        let (_way, waited) = g.enter("vps", Duration::from_millis(400)).await;
        assert!(waited >= Duration::from_millis(400), "{waited:?}");
        assert_eq!(g.under_way("vps"), 1, "and it counts as under way");
    }

    #[tokio::test]
    async fn an_update_waits_for_the_calls_it_would_cut_off() {
        let g = gate();
        let (there, _) = g.enter("vps", hold_limit()).await;
        let (here, _) = g.enter("", hold_limit()).await;
        // vps's update: only vps's call is waited for.
        let closing = tokio::spawn(async move {
            let started = Instant::now();
            let c = gate().close("vps", Duration::from_secs(10)).await;
            (c.is_some(), started.elapsed())
        });
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!closing.is_finished(), "vps's call is still under way");
        // A new call there waits meanwhile: nothing new starts as it drains.
        let late = tokio::spawn(async move { gate().enter("vps", hold_limit()).await.1 });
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
        let (there, _) = g.enter("vps", hold_limit()).await;
        let closing =
            tokio::spawn(async move { gate().close("", Duration::from_secs(10)).await.is_some() });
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
        let (_long, _) = g.enter("vps", hold_limit()).await;
        assert!(g.close("vps", Duration::from_millis(300)).await.is_none());
        assert!(!g.holds("vps"), "nothing stays held");
        let (_next, waited) = g.enter("vps", hold_limit()).await;
        assert_eq!(waited, Duration::ZERO);
    }

    #[tokio::test]
    async fn the_gate_opens_when_the_update_ends_whatever_way_it_ends() {
        let g = gate();
        let task = tokio::spawn(async move {
            let _closed = gate().close("vps", Duration::from_secs(1)).await.unwrap();
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(g.holds("vps"));
        task.abort();
        let _ = task.await;
        assert!(!g.holds("vps"), "an update stopped part way holds nothing");
    }
}
