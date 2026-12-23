//! Keeps herdr-core at least at the release this Sheepy was checked with
//! (`herdr-core.json`: the release workflow stamps herdr-core's latest
//! published release of the protocol generation Sheepy speaks into it): on
//! this computer first, with herdr-core's own `update --version`, then on
//! each machine it reaches that's older, with `machine update` (which
//! copies this computer's herdr-core there over its ssh line). Both keep
//! the terminals, and the agents in them, running; the event feed starts
//! again by itself (`watch_terminals`).
//!
//! It never passes `--force`, so herdr-core refuses a release of another
//! protocol generation, and never goes back to an older release.
//!
//! The session reconciler runs it, as one of its actions
//! (sessions/watch.rs, with `SHEEPY_RECONCILE=1`): while it runs, and while
//! each machine settles after, nothing is decided about that machine's
//! sessions.

use crate::hc;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

/// The herdr-core release this build of Sheepy was checked with.
const PINNED: &str = include_str!("../herdr-core.json");

/// How often it looks again while a machine is still to be brought up to
/// date (out of reach, or waiting to be tried again): it's updated within
/// minutes of coming back.
pub const LOOK_AGAIN: Duration = Duration::from_secs(120);

/// How long an update here may take: herdr-core downloads the release,
/// swaps it in and restarts.
const UPDATE_LIMIT: Duration = Duration::from_secs(600);

/// How long a machine's update may take before it's given up on (its line
/// stalled, say): its own, so one that hangs holds up no other. herdr-core
/// swaps the new release in whole or not at all, so one stopped part way
/// still runs its old release, and is tried again later.
const MACHINE_LIMIT: Duration = if cfg!(test) {
    Duration::from_secs(2)
} else {
    Duration::from_secs(300)
};

/// How long the machines may take to come back after this computer's
/// herdr-core restarted (they're "connecting" meanwhile), and how often
/// it looks. One that isn't back by then is in the queue (`Queue`).
const RECONNECT_LIMIT: Duration = if cfg!(test) {
    Duration::from_secs(30)
} else {
    Duration::from_secs(90)
};
const RECONNECT_EVERY: Duration = Duration::from_secs(2);

/// How long a machine whose update failed waits before it's tried again:
/// 2, 5, 15 and 30 minutes, then every hour.
fn backoff(failures: u32) -> Duration {
    let minutes = match failures {
        0 | 1 => 2,
        2 => 5,
        3 => 15,
        4 => 30,
        _ => 60,
    };
    Duration::from_secs(minutes * 60)
}

/// The machines still to bring up to date: their failures, when each may
/// be tried again, and the error the window was last told of. One out of
/// reach waits in it too, and is tried as soon as it's back.
#[derive(Debug, Default)]
pub struct Queue {
    retry: std::collections::HashMap<String, Retry>,
    waiting: std::collections::BTreeSet<String>,
}

#[derive(Debug)]
struct Retry {
    failures: u32,
    at: Instant,
    told: Option<String>,
}

impl Queue {
    /// Whether a machine is still to be brought up to date.
    pub fn pending(&self) -> bool {
        !self.waiting.is_empty()
    }

    /// The machines still to be brought up to date.
    pub fn waiting(&self) -> Vec<String> {
        self.waiting.iter().cloned().collect()
    }

    /// Whether `machine` may be tried now.
    fn due(&self, machine: &str, now: Instant) -> bool {
        self.retry.get(machine).is_none_or(|r| now >= r.at)
    }

    /// The steps the window is to hear of: every update, and a failure the
    /// first time or when its error changed (not again at each try).
    pub fn untold(&mut self, steps: &[Step]) -> Vec<Step> {
        steps
            .iter()
            .filter(|s| match (&s.on, &s.error) {
                (Some(m), Some(e)) => match self.retry.get_mut(m) {
                    Some(r) if r.told.as_ref() == Some(e) => false,
                    Some(r) => {
                        r.told = Some(e.clone());
                        true
                    }
                    None => true,
                },
                _ => true,
            })
            .cloned()
            .collect()
    }
}

use tokio::time::Instant;

/// The herdr-core release this Sheepy wants at least (`0.1.23`).
pub fn wanted() -> String {
    serde_json::from_str::<Value>(PINNED)
        .ok()
        .and_then(|v| v["version"].as_str().map(str::to_string))
        .unwrap_or_default()
}

/// A version's three numbers: `hc 0.1.21`, `0.1.21` or `0.1.21-rc.1`.
fn numbers(v: &str) -> Option<[u64; 3]> {
    let v = v.trim();
    let v = v.strip_prefix("hc ").unwrap_or(v);
    let mut parts = v.split(['.', '-']).map(|p| p.parse::<u64>().ok());
    Some([parts.next()??, parts.next()??, parts.next()??])
}

/// Whether `a` is an older release than `b`. Either unreadable: not older,
/// so nothing is updated on a guess.
pub fn older(a: &str, b: &str) -> bool {
    matches!((numbers(a), numbers(b)), (Some(a), Some(b)) if a < b)
}

/// The version alone: `hc 0.1.21` is `0.1.21`.
fn plain(v: &str) -> String {
    let v = v.trim();
    v.strip_prefix("hc ").unwrap_or(v).to_string()
}

/// One update done or tried: where (None: this computer), from which
/// release, to which, or why it couldn't.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    pub on: Option<String>,
    pub from: String,
    pub to: Option<String>,
    pub error: Option<String>,
}

/// herdr-core's error in plain words: its JSON error, else the last line
/// it printed, else its exit code.
fn said(out: &hc::Out) -> String {
    if let Some(e) = hc::CoreError::parse(&out.stderr).or_else(|| hc::CoreError::parse(&out.stdout))
    {
        return e.words();
    }
    out.stderr
        .trim()
        .lines()
        .last()
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("herdr-core exited with {}", out.code))
}

/// herdr-core with `args`, ended after `limit`.
async fn run_for(args: &[&str], limit: Duration) -> Result<hc::Out, String> {
    tokio::time::timeout(limit, hc::run(args))
        .await
        .map_err(|_| {
            format!(
                "herdr-core took longer than {} minutes",
                limit.as_secs() / 60
            )
        })?
}

/// This computer's herdr-core release, if it runs.
async fn version_here() -> Option<String> {
    let out = run_for(&["--version"], Duration::from_secs(20))
        .await
        .ok()?;
    let v = out.stdout.trim();
    (out.ok() && v.starts_with("hc ") && numbers(v).is_some()).then(|| plain(v))
}

/// Brings herdr-core up to `wanted` here, then on every machine it reaches
/// that's older and is due (`queue`: one that failed waits its backoff):
/// what it did. Nothing when herdr-core isn't installed (Sheepy's setup
/// installs it) or everything is up to date. Machines wait while this
/// computer's is older: they'd get its release. The queue keeps the older
/// machines not yet done, reachable or not, for the next look.
pub async fn bring_up(wanted: &str, queue: &mut Queue) -> Vec<Step> {
    let mut steps = vec![];
    if numbers(wanted).is_none() {
        return steps;
    }
    let Some(here) = version_here().await else {
        return steps;
    };
    if older(&here, wanted) {
        let step = match run_for(&["update", "--version", wanted, "--json"], UPDATE_LIMIT).await {
            Ok(out) if out.ok() => match version_here().await {
                Some(now) if !older(&now, wanted) => Step {
                    on: None,
                    from: here.clone(),
                    to: Some(now),
                    error: None,
                },
                now => Step {
                    on: None,
                    from: here.clone(),
                    to: None,
                    error: Some(format!(
                        "it's still {} after updating",
                        now.as_deref().unwrap_or("not running")
                    )),
                },
            },
            Ok(out) => Step {
                on: None,
                from: here.clone(),
                to: None,
                error: Some(said(&out)),
            },
            Err(e) => Step {
                on: None,
                from: here.clone(),
                to: None,
                error: Some(e),
            },
        };
        let failed = step.error.is_some();
        steps.push(step);
        if failed {
            return steps;
        }
    }
    // Just restarted here: its machines reconnect first.
    let wait = if steps.is_empty() {
        Duration::ZERO
    } else {
        RECONNECT_LIMIT
    };
    let older = older_machines(wanted, wait).await;
    queue.waiting = older.iter().map(|m| m.name.clone()).collect();
    queue.retry.retain(|name, _| queue.waiting.contains(name));
    let now = Instant::now();
    // Each on its own, at once, each with its own limit.
    let mut updates = tokio::task::JoinSet::new();
    for m in older
        .into_iter()
        .filter(|m| m.reachable && queue.due(&m.name, now))
    {
        let wanted = wanted.to_string();
        updates.spawn(async move {
            let step = machine_update(&m.name, &m.version, &wanted).await;
            (m.name, step)
        });
    }
    let mut done = vec![];
    while let Some(Ok(d)) = updates.join_next().await {
        done.push(d);
    }
    done.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, step) in done {
        if step.error.is_none() {
            queue.retry.remove(&name);
            queue.waiting.remove(&name);
        } else {
            let r = queue.retry.entry(name).or_insert(Retry {
                failures: 0,
                at: now,
                told: None,
            });
            r.failures += 1;
            r.at = Instant::now() + backoff(r.failures);
        }
        steps.push(step);
    }
    steps
}

/// Updates `name` (on `from`) to `wanted`: what came of it.
async fn machine_update(name: &str, from: &str, wanted: &str) -> Step {
    let step = |to: Option<String>, error: Option<String>| Step {
        on: Some(name.to_string()),
        from: from.to_string(),
        to,
        error,
    };
    match run_for(&["machine", "update", name, "--json"], MACHINE_LIMIT).await {
        Ok(out) if out.ok() => {
            let now = serde_json::from_str::<Value>(out.stdout.trim())
                .ok()
                .and_then(|v| v["version"].as_str().map(plain));
            match now {
                Some(now) if older(&now, wanted) => {
                    step(None, Some(format!("it's still {now} after updating")))
                }
                now => step(Some(now.unwrap_or_else(|| wanted.to_string())), None),
            }
        }
        Ok(out) => step(None, Some(said(&out))),
        Err(_) => step(
            None,
            Some(format!(
                "no answer within {} s; it's tried again later",
                MACHINE_LIMIT.as_secs()
            )),
        ),
    }
}

/// A machine whose herdr-core is older than wanted.
#[derive(Debug)]
struct Older {
    name: String,
    version: String,
    /// Connected now: it can be updated.
    reachable: bool,
}

/// The machines herdr-core knows whose herdr-core is older than `wanted`,
/// once none is "connecting" (for at most `wait`), and whether each is
/// reachable now. Not one shared from someone else's core (only they can
/// update it). One whose release herdr-core doesn't know (out of reach
/// since before it said) counts as older until it says.
async fn older_machines(wanted: &str, wait: Duration) -> Vec<Older> {
    let until = Instant::now() + wait;
    let listed = loop {
        let listed: Value =
            match run_for(&["machine", "ls", "--json"], Duration::from_secs(30)).await {
                Ok(out) => serde_json::from_str(out.stdout.trim()).unwrap_or_default(),
                Err(_) => Value::Null,
            };
        let connecting = listed["machines"]
            .as_array()
            .is_some_and(|ms| ms.iter().any(|m| m["state"] == "connecting"));
        if !connecting || Instant::now() + RECONNECT_EVERY > until {
            break listed;
        }
        tokio::time::sleep(RECONNECT_EVERY).await;
    };
    listed["machines"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| m["network"] != true)
        .filter_map(|m| {
            let name = m["name"].as_str()?.to_string();
            let reachable = m["state"] == "connected";
            let version = m["version"].as_str().map(plain);
            match version {
                Some(v) if older(&v, wanted) => Some(Older {
                    name,
                    version: v,
                    reachable,
                }),
                // Connected and saying no release it can be read by: left alone.
                Some(_) => None,
                None if reachable => None,
                None => Some(Older {
                    name,
                    version: "unknown".into(),
                    reachable,
                }),
            }
        })
        .collect()
}

/// What the window is told of `steps`: one line for the updates done (by
/// release), then one per update that couldn't be.
pub fn notices(steps: &[Step]) -> Vec<crate::sessions::act::Notice> {
    let where_ = |on: &Option<String>| on.clone().unwrap_or_else(|| "this computer".into());
    let mut done: Vec<(String, Vec<String>)> = vec![];
    for s in steps.iter().filter(|s| s.error.is_none()) {
        let Some(to) = &s.to else { continue };
        match done.iter_mut().find(|(t, _)| t == to) {
            Some((_, places)) => places.push(where_(&s.on)),
            None => done.push((to.clone(), vec![where_(&s.on)])),
        }
    }
    let in_words = |items: &[String]| match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    };
    let mut out: Vec<crate::sessions::act::Notice> = done
        .iter()
        .map(|(to, places)| crate::sessions::act::Notice {
            key: format!("herdr-core:{to}"),
            text: format!("herdr-core updated to {to} on {}.", in_words(places)),
            failed: false,
            ..Default::default()
        })
        .collect();
    for s in steps {
        if let Some(e) = &s.error {
            out.push(crate::sessions::act::Notice {
                key: format!("herdr-core:{}", where_(&s.on)),
                text: format!("Couldn't update herdr-core on {}: {e}", where_(&s.on)),
                failed: true,
                ..Default::default()
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hc::fake::{Herdr, Home};

    #[test]
    fn the_pinned_release_is_a_release() {
        let v = wanted();
        assert!(numbers(&v).is_some(), "{v:?}");
        assert_eq!(v.split('.').count(), 3, "{v}");
        let pinned: Value = serde_json::from_str(PINNED).unwrap();
        assert!(pinned["generation"].as_u64().is_some(), "{pinned}");
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(older("hc 0.1.21", "0.1.23"));
        assert!(older("0.1.9", "0.1.10"), "numbers, not text");
        assert!(older("0.9.99", "1.0.0"));
        assert!(!older("0.1.23", "0.1.23"));
        assert!(!older("hc 0.2.0", "0.1.23"));
        assert!(
            !older("0.1.23-rc.1", "0.1.23"),
            "a pre-release counts as its release"
        );
        // Unreadable either side: not older, so nothing is updated on a guess.
        for (a, b) in [
            ("", "0.1.23"),
            ("hc", "0.1.23"),
            ("0.1", "0.1.23"),
            ("0.1.21", "latest"),
            ("x.1.2", "0.1.23"),
        ] {
            assert!(!older(a, b), "{a:?} {b:?}");
        }
        assert_eq!(plain("hc 0.1.21\n"), "0.1.21");
    }

    /// A herdr-core stand-in: this computer's release in `$HERDR_STAND_IN/here`
    /// (`update` writes the release it was asked for there), the machines
    /// `machines` lists, and `machine update` answering `machine_update`.
    fn stand_in(here: &str, update: &str, machines: &str, machine_update: &str) -> Herdr {
        Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo {here} > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) {update} ;;
  machine) case "$2" in
    ls) printf '%s\n' '{machines}' ;;
    update) {machine_update} ;;
  esac ;;
  *) echo '{{"error":{{"kind":"usage","message":"not this"}}}}' >&2; exit 2 ;;
esac"#
        ))
    }

    fn calls(herdr: &Herdr) -> Vec<String> {
        herdr.calls().iter().map(|c| c.join(" ")).collect()
    }

    const UPDATES: &str = r#"echo "$3" > "$s/here"; echo '{"was":"hc 0.1.21","now":"hc 0.1.23","restarted":true,"pid":1}'"#;
    const MACHINE_UPDATES: &str = r#"echo "{\"machine\":\"$3\",\"version\":\"hc 0.1.23\"}""#;

    #[tokio::test]
    async fn updates_here_then_every_older_machine_it_reaches() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"devdesk","state":"connected","version":"0.1.21"},
            {"name":"box","state":"connected","version":"0.1.23"},
            {"name":"newer","state":"connected","version":"0.2.0"},
            {"name":"asleep","state":"needs_login","version":"0.1.20"},
            {"name":"shared","state":"connected","version":"0.1.20","network":true},
            {"name":"unknown","state":"connected","version":null},
            {"name":"vps","state":"connected","version":"hc 0.1.22"}]}"#
            .replace('\n', " ");
        let herdr = stand_in("0.1.21", UPDATES, &machines, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut Queue::default()).await;
        let step = |on: Option<&str>, from: &str| Step {
            on: on.map(str::to_string),
            from: from.into(),
            to: Some("0.1.23".into()),
            error: None,
        };
        assert_eq!(
            steps,
            [
                step(None, "0.1.21"),
                step(Some("devdesk"), "0.1.21"),
                step(Some("vps"), "0.1.22"),
            ]
        );
        // The machines update at the same time: in either order.
        let mut got = calls(&herdr);
        got[4..].sort();
        assert_eq!(
            got,
            [
                "--version",
                "update --version 0.1.23 --json",
                "--version",
                "machine ls --json",
                "machine update devdesk --json",
                "machine update vps --json",
            ],
            "never --force, and only the older machines it reaches"
        );
    }

    /// The machines are "connecting" for a while after this computer's
    /// herdr-core restarted: it waits for them, then updates them.
    #[tokio::test]
    async fn after_updating_here_it_waits_for_the_machines_to_reconnect() {
        let _home = Home::new();
        let connecting = r#"{"machines":[{"name":"devdesk","state":"connecting","version":null}]}"#;
        let back = r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        // The first two looks find it connecting.
        let listing = format!(
            r#"n=$(cat "$s/looks" 2>/dev/null || echo 0); echo $((n + 1)) > "$s/looks"; if [ "$n" -lt 2 ]; then printf '%s\n' '{connecting}'; else printf '%s\n' '{back}'; fi"#
        );
        let herdr = Herdr::new(&format!(
            r#"s="$HERDR_STAND_IN"; [ -e "$s/here" ] || echo 0.1.21 > "$s/here"
case "$1" in
  --version) echo "hc $(cat "$s/here")" ;;
  update) {UPDATES} ;;
  machine) case "$2" in ls) {listing} ;; update) {MACHINE_UPDATES} ;; esac ;;
esac"#
        ));
        let steps = bring_up("0.1.23", &mut Queue::default()).await;
        assert_eq!(
            steps
                .iter()
                .map(|s| (s.on.clone(), s.to.clone()))
                .collect::<Vec<_>>(),
            [
                (None, Some("0.1.23".to_string())),
                (Some("devdesk".to_string()), Some("0.1.23".to_string())),
            ]
        );
        let looks = calls(&herdr)
            .iter()
            .filter(|c| *c == "machine ls --json")
            .count();
        assert_eq!(looks, 3, "looked until it was back");
    }

    /// Nothing updated here: no waiting; a connecting machine waits for the
    /// next look.
    #[tokio::test]
    async fn with_nothing_updated_here_a_connecting_machine_waits_its_turn() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connecting","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", machines, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut Queue::default()).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
    }

    #[tokio::test]
    async fn up_to_date_here_and_there_does_nothing() {
        let _home = Home::new();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.23"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", machines, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut Queue::default()).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
        // Newer than wanted: never back.
        let herdr = stand_in("0.2.0", "exit 9", r#"{"machines":[]}"#, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut Queue::default()).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
    }

    #[tokio::test]
    async fn a_refused_update_here_leaves_the_machines_alone() {
        let _home = Home::new();
        let refused = r#"echo '{"error":{"kind":"refused","message":"hc 0.2.0 speaks protocol generation 2, this hc 1: apps built for it would stop working","hint":"update the apps that use hc first, then hc update --force"}}' >&2; exit 1"#;
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.21", refused, machines, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut Queue::default()).await;
        assert_eq!(steps.len(), 1, "{steps:?}");
        assert_eq!(steps[0].on, None);
        assert_eq!(steps[0].to, None);
        assert_eq!(
            steps[0].error.as_deref(),
            Some(
                "hc 0.2.0 speaks protocol generation 2, this hc 1: apps built for it would stop working; update the apps that use hc first, then hc update --force"
            )
        );
        assert_eq!(
            calls(&herdr),
            ["--version", "update --version 0.1.23 --json"]
        );
    }

    #[tokio::test]
    async fn an_update_that_left_it_older_says_so() {
        let _home = Home::new();
        // Says it updated, but the release is the same: a package manager's
        // copy first on PATH, say.
        let lies = r#"echo '{"updated":false}'"#;
        let herdr = stand_in("0.1.21", lies, r#"{"machines":[]}"#, "exit 9");
        let steps = bring_up("0.1.23", &mut Queue::default()).await;
        assert_eq!(
            steps,
            [Step {
                on: None,
                from: "0.1.21".into(),
                to: None,
                error: Some("it's still 0.1.21 after updating".into()),
            }]
        );
        assert_eq!(
            calls(&herdr),
            ["--version", "update --version 0.1.23 --json", "--version"]
        );
    }

    #[tokio::test]
    async fn a_machine_that_fails_doesnt_stop_the_next() {
        let _home = Home::new();
        let machines = r#"{"machines":[
            {"name":"a","state":"connected","version":"0.1.21"},
            {"name":"b","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let one_fails = r#"if [ "$3" = a ]; then echo 'ssh: connection reset' >&2; echo '{"error":{"kind":"install_failed","message":"on a: connection reset","hint":"nothing was changed there"}}' >&2; exit 1; fi; echo '{"machine":"b","version":"hc 0.1.23"}'"#;
        let _herdr = stand_in("0.1.23", "exit 9", &machines, one_fails);
        let steps = bring_up("0.1.23", &mut Queue::default()).await;
        assert_eq!(
            steps,
            [
                Step {
                    on: Some("a".into()),
                    from: "0.1.21".into(),
                    to: None,
                    error: Some("on a: connection reset; nothing was changed there".into()),
                },
                Step {
                    on: Some("b".into()),
                    from: "0.1.21".into(),
                    to: Some("0.1.23".into()),
                    error: None,
                },
            ]
        );
    }

    #[tokio::test]
    async fn without_herdr_core_or_a_release_nothing_runs() {
        let _home = Home::new();
        // Not installed (no stand-in): setup installs it; nothing to update.
        assert_eq!(bring_up("0.1.23", &mut Queue::default()).await, []);
        // Something else answering --version.
        let herdr = Herdr::new("echo 'command not found'");
        assert_eq!(bring_up("0.1.23", &mut Queue::default()).await, []);
        assert_eq!(calls(&herdr), ["--version"]);
        // An unreadable release wanted: nothing is run at all.
        let herdr = stand_in("0.1.21", UPDATES, r#"{"machines":[]}"#, "exit 9");
        assert_eq!(bring_up("", &mut Queue::default()).await, []);
        assert_eq!(calls(&herdr), Vec::<String>::new());
    }

    #[tokio::test]
    async fn an_unreadable_machine_list_updates_no_machine() {
        let _home = Home::new();
        let herdr = stand_in("0.1.23", "exit 9", "not json", "exit 9");
        assert_eq!(bring_up("0.1.23", &mut Queue::default()).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
    }

    /// A machine out of reach (its login expired, it's asleep) waits in the
    /// queue, so it's looked at again in minutes, not an hour; once it's
    /// back it's updated and leaves the queue.
    #[tokio::test]
    async fn a_machine_out_of_reach_waits_in_the_queue_until_its_back() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let away = r#"{"machines":[
            {"name":"devdesk","state":"needs_login","version":"0.1.21"},
            {"name":"asleep","state":"unreachable","version":null},
            {"name":"stuck","state":"connecting","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let herdr = stand_in("0.1.23", "exit 9", &away, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut queue).await, []);
        assert_eq!(
            calls(&herdr),
            ["--version", "machine ls --json"],
            "nothing tried"
        );
        assert!(queue.pending());
        assert_eq!(
            queue.waiting.iter().collect::<Vec<_>>(),
            ["asleep", "devdesk", "stuck"]
        );
        // Back: updated, and out of the queue.
        let back = r#"{"machines":[
            {"name":"devdesk","state":"connected","version":"0.1.21"},
            {"name":"asleep","state":"connected","version":"0.1.23"},
            {"name":"stuck","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let _herdr = stand_in("0.1.23", "exit 9", &back, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut queue).await;
        assert_eq!(
            steps
                .iter()
                .map(|s| (s.on.as_deref().unwrap(), s.to.as_deref()))
                .collect::<Vec<_>>(),
            [("devdesk", Some("0.1.23")), ("stuck", Some("0.1.23"))]
        );
        assert!(!queue.pending(), "{queue:?}");
    }

    /// One that hangs is given up on after its limit, holds up no other
    /// (they run at once), and is tried again after its backoff, not at the
    /// next look.
    #[tokio::test]
    async fn a_machine_that_hangs_is_given_up_on_and_tried_again_later() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let machines = r#"{"machines":[
            {"name":"hangs","state":"connected","version":"0.1.21"},
            {"name":"fine","state":"connected","version":"0.1.21"}]}"#
            .replace('\n', " ");
        let hangs = r#"if [ "$3" = hangs ]; then exec sleep 20; fi; echo "{\"machine\":\"$3\",\"version\":\"hc 0.1.23\"}""#;
        let herdr = stand_in("0.1.23", "exit 9", &machines, hangs);
        let started = std::time::Instant::now();
        let steps = bring_up("0.1.23", &mut queue).await;
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "not waiting on it: {:?}",
            started.elapsed()
        );
        assert_eq!(
            steps,
            [
                Step {
                    on: Some("fine".into()),
                    from: "0.1.21".into(),
                    to: Some("0.1.23".into()),
                    error: None
                },
                Step {
                    on: Some("hangs".into()),
                    from: "0.1.21".into(),
                    to: None,
                    error: Some("no answer within 2 s; it's tried again later".into()),
                },
            ]
        );
        assert!(queue.pending());
        let r = &queue.retry["hangs"];
        assert_eq!(r.failures, 1);
        assert!(
            r.at > Instant::now() + Duration::from_secs(100),
            "waits about 2 minutes"
        );
        // The next look, before then: not tried again.
        let before = calls(&herdr).len();
        let still = r#"{"machines":[{"name":"hangs","state":"connected","version":"0.1.21"}]}"#;
        let herdr = stand_in("0.1.23", "exit 9", still, "exit 9");
        assert_eq!(bring_up("0.1.23", &mut queue).await, []);
        assert_eq!(calls(&herdr), ["--version", "machine ls --json"]);
        assert!(before > 0);
        // Once due, tried again.
        queue.retry.get_mut("hangs").unwrap().at = Instant::now();
        let _herdr = stand_in("0.1.23", "exit 9", still, MACHINE_UPDATES);
        let steps = bring_up("0.1.23", &mut queue).await;
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].to.as_deref(), Some("0.1.23"));
        assert!(!queue.pending());
    }

    #[test]
    fn the_window_hears_the_updates_together_and_each_failure() {
        let step = |on: Option<&str>, to: Option<&str>, error: Option<&str>| Step {
            on: on.map(String::from),
            from: "0.1.22".into(),
            to: to.map(String::from),
            error: error.map(String::from),
        };
        let n = notices(&[
            step(None, Some("0.1.23"), None),
            step(Some("devdesk"), Some("0.1.23"), None),
            step(Some("vps"), Some("0.1.23"), None),
            step(Some("box"), None, Some("disk full")),
        ]);
        let texts: Vec<(&str, bool)> = n.iter().map(|n| (n.text.as_str(), n.failed)).collect();
        assert_eq!(
            texts,
            [
                (
                    "herdr-core updated to 0.1.23 on this computer, devdesk and vps.",
                    false
                ),
                ("Couldn't update herdr-core on box: disk full", true),
            ]
        );
        assert!(notices(&[]).is_empty());
    }

    #[test]
    fn failures_back_off_to_an_hour() {
        let mins: Vec<u64> = (1..=7).map(|n| backoff(n).as_secs() / 60).collect();
        assert_eq!(mins, [2, 5, 15, 30, 60, 60, 60]);
    }

    /// The window hears of a failure once, and again only when it changes;
    /// every update, always.
    #[tokio::test]
    async fn a_failure_is_told_once_until_it_changes() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let fails = |why: &str| {
            format!(
                r#"echo '{{"error":{{"kind":"install_failed","message":"{why}","hint":""}}}}' >&2; exit 1"#
            )
        };
        let try_once = async |queue: &mut Queue, script: &str| {
            let _herdr = stand_in("0.1.23", "exit 9", machines, script);
            if let Some(r) = queue.retry.get_mut("devdesk") {
                r.at = Instant::now();
            }
            let steps = bring_up("0.1.23", queue).await;
            queue.untold(&steps).len()
        };
        assert_eq!(
            try_once(&mut queue, &fails("disk full")).await,
            1,
            "the first time"
        );
        assert_eq!(
            try_once(&mut queue, &fails("disk full")).await,
            0,
            "not again"
        );
        assert_eq!(
            try_once(&mut queue, &fails("connection reset")).await,
            1,
            "a new error"
        );
        assert_eq!(queue.retry["devdesk"].failures, 3);
        assert_eq!(try_once(&mut queue, MACHINE_UPDATES).await, 1, "the update");
        assert!(queue.retry.is_empty());
    }

    #[tokio::test]
    async fn a_machine_still_old_after_its_update_failed() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let machines =
            r#"{"machines":[{"name":"devdesk","state":"connected","version":"0.1.21"}]}"#;
        let same = r#"echo '{"machine":"devdesk","version":"hc 0.1.21"}'"#;
        let _herdr = stand_in("0.1.23", "exit 9", machines, same);
        let steps = bring_up("0.1.23", &mut queue).await;
        assert_eq!(
            steps[0].error.as_deref(),
            Some("it's still 0.1.21 after updating")
        );
        assert!(queue.pending());
    }

    /// A machine that's gone from the list (removed) leaves the queue.
    #[tokio::test]
    async fn a_removed_machine_leaves_the_queue() {
        let _home = Home::new();
        let mut queue = Queue::default();
        let away = r#"{"machines":[{"name":"old","state":"unreachable","version":"0.1.21"}]}"#;
        let _herdr = stand_in("0.1.23", "exit 9", away, "exit 9");
        bring_up("0.1.23", &mut queue).await;
        assert!(queue.pending());
        let _herdr = stand_in("0.1.23", "exit 9", r#"{"machines":[]}"#, "exit 9");
        bring_up("0.1.23", &mut queue).await;
        assert!(!queue.pending());
    }
}
