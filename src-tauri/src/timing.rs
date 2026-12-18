//! How long things take: starting a session, resuming one, forking,
//! restarting, a chat's first page. Each is logged as it ends, with its
//! steps, and kept in the store; ⌘K's "How long things take" sums them up.

use serde::Serialize;
use std::time::Instant;
use tauri::{AppHandle, Manager};

/// What's timed.
pub const KINDS: &[&str] = &["new", "resume", "fork", "restart", "open"];

/// A thing being timed, step by step: each `step` is the time since the
/// one before (or the start).
pub struct Clock {
    start: Instant,
    last: Instant,
    steps: Vec<(String, u64)>,
}

impl Default for Clock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock {
    pub fn new() -> Self {
        let now = Instant::now();
        Clock {
            start: now,
            last: now,
            steps: Vec::new(),
        }
    }

    /// Ends step `name`: the time since the last.
    pub fn step(&mut self, name: &str) {
        let now = Instant::now();
        self.steps
            .push((name.into(), (now - self.last).as_millis() as u64));
        self.last = now;
    }

    /// A step timed elsewhere (the agent's own start, say), kept as it is.
    pub fn add(&mut self, name: &str, ms: u64) {
        self.steps.push((name.into(), ms));
    }

    pub fn ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }

    pub fn steps(&self) -> &[(String, u64)] {
        &self.steps
    }
}

/// Logs how long `kind` took on `machine` (and its steps) and keeps it for
/// ⌘K's "How long things take".
pub fn timed<T, R: tauri::Runtime>(
    app: &AppHandle<R>,
    kind: &str,
    machine: Option<&str>,
    result: &Result<T, String>,
    clock: &Clock,
) {
    let store = app.try_state::<crate::store::Store>();
    record(
        store.as_deref(),
        kind,
        machine,
        result.is_ok(),
        clock.ms(),
        clock.steps(),
    );
}

/// Logs that `kind` on `machine` took `ms` (and its steps), and keeps it
/// in `store` when there's one.
pub fn record(
    store: Option<&crate::store::Store>,
    kind: &str,
    machine: Option<&str>,
    ok: bool,
    ms: u64,
    steps: &[(String, u64)],
) {
    log::info!(
        "timing: {kind} on {} {} in {}",
        machine.unwrap_or("this computer"),
        if ok { "done" } else { "failed" },
        describe(ms, steps)
    );
    if let Some(store) = store {
        crate::store::keep_timing(
            store,
            &Timing {
                at: crate::store::now(),
                kind: kind.into(),
                machine: machine.map(String::from),
                ms,
                steps: steps.to_vec(),
                ok,
            },
        );
    }
}

/// "2410 ms (look 12 ms, start 140 ms, ready 2258 ms)".
pub fn describe(ms: u64, steps: &[(String, u64)]) -> String {
    if steps.is_empty() {
        return format!("{ms} ms");
    }
    let parts: Vec<String> = steps.iter().map(|(n, s)| format!("{n} {s} ms")).collect();
    format!("{ms} ms ({})", parts.join(", "))
}

/// One kind's times on one machine, over the last weeks.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Summary {
    pub kind: String,
    pub machine: Option<String>,
    pub count: usize,
    pub failed: usize,
    pub p50: u64,
    pub p90: u64,
    pub max: u64,
    /// When the last was, Unix ms.
    pub last: i64,
    /// Each step's median, in the order they come.
    pub steps: Vec<(String, u64)>,
}

/// A timing as kept: when, what, where, how long, its steps, whether it worked.
#[derive(Debug, Clone, PartialEq)]
pub struct Timing {
    pub at: i64,
    pub kind: String,
    pub machine: Option<String>,
    pub ms: u64,
    pub steps: Vec<(String, u64)>,
    pub ok: bool,
}

/// The value at fraction `p` of sorted `v` (nearest rank); 0 for none.
pub fn percentile(v: &[u64], p: f64) -> u64 {
    if v.is_empty() {
        return 0;
    }
    let rank = ((p * v.len() as f64).ceil() as usize).clamp(1, v.len());
    v[rank - 1]
}

/// The timings summed up by kind and machine, in KINDS' order then by
/// machine (this computer first). Times are of those that worked; failures
/// are counted.
pub fn summarize(all: &[Timing]) -> Vec<Summary> {
    let mut keys: Vec<(String, Option<String>)> = Vec::new();
    for t in all {
        let k = (t.kind.clone(), t.machine.clone());
        if !keys.contains(&k) {
            keys.push(k);
        }
    }
    let order = |k: &str| KINDS.iter().position(|x| *x == k).unwrap_or(KINDS.len());
    keys.sort_by(|a, b| {
        order(&a.0)
            .cmp(&order(&b.0))
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    keys.into_iter()
        .map(|(kind, machine)| {
            let of: Vec<&Timing> = all
                .iter()
                .filter(|t| t.kind == kind && t.machine == machine)
                .collect();
            let good: Vec<&&Timing> = of.iter().filter(|t| t.ok).collect();
            let mut ms: Vec<u64> = good.iter().map(|t| t.ms).collect();
            ms.sort_unstable();
            let mut names: Vec<String> = Vec::new();
            for t in &good {
                for (n, _) in &t.steps {
                    if !names.contains(n) {
                        names.push(n.clone());
                    }
                }
            }
            let steps = names
                .into_iter()
                .map(|n| {
                    let mut v: Vec<u64> = good
                        .iter()
                        .filter_map(|t| t.steps.iter().find(|(m, _)| *m == n).map(|(_, s)| *s))
                        .collect();
                    v.sort_unstable();
                    let median = percentile(&v, 0.5);
                    (n, median)
                })
                .collect();
            Summary {
                count: of.len(),
                failed: of.len() - good.len(),
                p50: percentile(&ms, 0.5),
                p90: percentile(&ms, 0.9),
                max: ms.last().copied().unwrap_or(0),
                last: of.iter().map(|t| t.at).max().unwrap_or(0),
                steps,
                kind,
                machine,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(
        kind: &str,
        machine: Option<&str>,
        ms: u64,
        steps: &[(&str, u64)],
        ok: bool,
        at: i64,
    ) -> Timing {
        Timing {
            at,
            kind: kind.into(),
            machine: machine.map(String::from),
            ms,
            steps: steps.iter().map(|(n, s)| (n.to_string(), *s)).collect(),
            ok,
        }
    }

    #[test]
    fn percentiles_by_nearest_rank() {
        assert_eq!(percentile(&[], 0.5), 0);
        assert_eq!(percentile(&[7], 0.9), 7);
        let v: Vec<u64> = (1..=10).collect();
        assert_eq!(percentile(&v, 0.5), 5);
        assert_eq!(percentile(&v, 0.9), 9);
        assert_eq!(percentile(&v, 1.0), 10);
        assert_eq!(percentile(&v, 0.0), 1);
    }

    #[test]
    fn a_clock_times_each_step_from_the_last() {
        let mut c = Clock::new();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let before_look = Instant::now();
        c.step("look");
        c.add("agent", 1234);
        c.step("start");
        // At most the time since just before "look", however slow the
        // machine; from the start it would be 20 ms more.
        let since_look = before_look.elapsed().as_millis() as u64;
        let s = c.steps();
        assert_eq!(s.len(), 3);
        assert!(s[0].1 >= 20);
        assert_eq!(s[1], ("agent".into(), 1234));
        assert!(
            s[2].1 <= since_look,
            "from the step before, not from the start"
        );
        assert!(c.ms() >= 20);
    }

    #[test]
    fn a_clock_by_default_is_a_new_one() {
        let c = Clock::default();
        assert_eq!(c.steps(), &[] as &[(String, u64)]);
    }

    #[test]
    fn a_timing_is_kept_in_the_store_when_there_is_one() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::store::init(&conn).unwrap();
        let store = crate::store::Store(std::sync::Mutex::new(Some(conn)));
        let steps = vec![("look".to_string(), 10), ("start".to_string(), 1490)];
        let before = crate::store::now();
        record(Some(&store), "fork", Some("vps"), false, 1500, &steps);
        let after = crate::store::now();
        // Without a store it's only logged.
        record(None, "fork", Some("vps"), true, 1, &steps);
        let guard = store.0.lock().unwrap();
        let mut kept = crate::store::timings(guard.as_ref().unwrap(), 0).unwrap();
        assert_eq!(kept.len(), 1);
        let at = kept[0].at;
        assert!((before..=after).contains(&at), "kept when it ended: {at}");
        kept[0].at = 0;
        assert_eq!(
            kept,
            vec![Timing {
                at: 0,
                kind: "fork".into(),
                machine: Some("vps".into()),
                ms: 1500,
                steps,
                ok: false,
            }]
        );
    }

    #[test]
    fn described_with_its_steps() {
        assert_eq!(describe(5, &[]), "5 ms");
        assert_eq!(
            describe(2410, &[("look".into(), 12), ("ready".into(), 2258)]),
            "2410 ms (look 12 ms, ready 2258 ms)"
        );
    }

    #[test]
    fn summed_up_by_kind_and_machine_failures_counted_apart() {
        let all = vec![
            t("open", None, 800, &[("read", 790)], true, 5),
            t(
                "new",
                Some("devdesk"),
                1600,
                &[("start", 100), ("ready", 1500)],
                true,
                1,
            ),
            t(
                "new",
                None,
                3000,
                &[("look", 10), ("start", 200), ("ready", 2790)],
                true,
                2,
            ),
            t(
                "new",
                None,
                14000,
                &[("look", 50), ("start", 150), ("ready", 13800)],
                true,
                3,
            ),
            t("new", None, 20000, &[("ready", 20000)], false, 4),
            t(
                "new",
                None,
                2800,
                &[("look", 30), ("start", 100), ("ready", 2670)],
                true,
                6,
            ),
        ];
        let s = summarize(&all);
        let keys: Vec<(&str, Option<&str>)> = s
            .iter()
            .map(|x| (x.kind.as_str(), x.machine.as_deref()))
            .collect();
        assert_eq!(
            keys,
            vec![("new", None), ("new", Some("devdesk")), ("open", None)]
        );
        let local = &s[0];
        assert_eq!((local.count, local.failed), (4, 1));
        assert_eq!(
            (local.p50, local.p90, local.max),
            (3000, 14000, 14000),
            "the failed one's 20 s isn't a time"
        );
        assert_eq!(local.last, 6);
        assert_eq!(
            local.steps,
            vec![
                ("look".into(), 30),
                ("start".into(), 150),
                ("ready".into(), 2790)
            ]
        );
        assert_eq!(s[1].p50, 1600);
    }

    #[test]
    fn nothing_timed_nothing_summed() {
        assert!(summarize(&[]).is_empty());
        let only_failed = summarize(&[t("fork", None, 20000, &[], false, 1)]);
        assert_eq!(
            (
                only_failed[0].count,
                only_failed[0].failed,
                only_failed[0].p50,
                only_failed[0].max
            ),
            (1, 1, 0, 0)
        );
        assert!(only_failed[0].steps.is_empty());
    }
}
