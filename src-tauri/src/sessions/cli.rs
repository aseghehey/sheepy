//! `sheepy-sessions`: the sessions from a terminal, to look at them and try
//! the record on copies. It reads herdr-core (a snapshot of its picture,
//! its machines) and the helpers' states, and writes only the record it's
//! given; only `close` changes anything, as closing in Sheepy does. In a
//! test setup (SHEEPY_DIR names one, `hc::test_setup`), `resume` and `run`
//! act too, for the soak (scripts/soak.sh): `resume` as the window's
//! Resume, `run` the reconciler itself, without a window.
//!
//! ```text
//! sheepy-sessions [--db FILE] [--old DIR] migrate | show | would | check | events [CONVERSATION] | close ADDRESS | resume [--on MACHINE] FOLDER CONVERSATION | run
//! ```
//!
//! `show`, `would` and `check` take each connected machine as settled: they
//! say what the reconciler would find, not what it did (`events`).
//!
//! `--db`: the record (`~/.sheepy/sessions.db`); `--old`: where today's
//! files are (`~/.sheepy`). `run` keeps its record where Sheepy does, in
//! its folder.

use super::decide::{self, MachineNow};
use super::record::{Record, now_ms};
use super::view::{self, Helpers, Picture};
use super::{act, check, migrate, watch};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;

const USAGE: &str = "usage: sheepy-sessions [--db FILE] [--old DIR] migrate | show | would | check | events [CONVERSATION] | close ADDRESS | resume [--on MACHINE] FOLDER CONVERSATION | run";

const COMMANDS: [&str; 8] = [
    "migrate", "show", "would", "check", "events", "close", "resume", "run",
];

/// Why `resume` and `run` don't start outside a test setup: they act on
/// sessions as Sheepy does, and the person's are Sheepy's own.
const TEST_SETUP_ONLY: &str =
    "resume and run act on sessions: only in a test setup (SHEEPY_DIR=.sheepy-<name>)";

const RESUME_USAGE: &str = "usage: sheepy-sessions resume [--on MACHINE] FOLDER CONVERSATION";

#[derive(Debug)]
struct Args {
    db: PathBuf,
    old: PathBuf,
    command: String,
    rest: Vec<String>,
}

fn parse(args: &[String], home: Option<PathBuf>) -> Result<Args, String> {
    let dir = home.map(|h| h.join(crate::hc::dir_name()));
    let (mut db, mut old) = (dir.as_ref().map(|d| d.join("sessions.db")), dir);
    let mut words = vec![];
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--db" => db = Some(it.next().ok_or("--db needs a file")?.into()),
            "--old" => old = Some(it.next().ok_or("--old needs a folder")?.into()),
            "-h" | "--help" => return Err(USAGE.into()),
            _ => words.push(a.clone()),
        }
    }
    let mut words = words.into_iter();
    let command = words.next().ok_or(USAGE)?;
    if !COMMANDS.contains(&command.as_str()) {
        return Err(format!("no command {command}\n{USAGE}"));
    }
    Ok(Args {
        db: db.ok_or("no home folder: say --db")?,
        old: old.ok_or("no home folder: say --old")?,
        command,
        rest: words.collect(),
    })
}

/// The command line's entry.
pub fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(out) => print!("{out}"),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    }
}

/// herdr-core's picture and machines now, and each connected machine's
/// helpers, every connected machine taken as settled.
struct Look {
    picture: Picture,
    machines: BTreeMap<String, MachineNow>,
    helpers: Helpers,
}

async fn look(now: i64) -> Result<Look, String> {
    let mut picture = Picture::default();
    picture.apply(&crate::picture_now().await?);
    let listed = crate::hc::run(&["machine", "ls", "--json"]).await?;
    let listed: Value = serde_json::from_str(listed.stdout.trim()).unwrap_or(Value::Null);
    let mut machines =
        watch::machines_now(&BTreeMap::new(), &listed, Ok(()), now - decide::SETTLE_MS);
    let mut helpers = Helpers::new();
    for m in machines.values_mut().filter(|m| m.state == "connected") {
        let on = (!m.name.is_empty()).then_some(m.name.as_str());
        match crate::agentd::states(on).await {
            Ok(list) => {
                m.helpers_at = Some(now);
                for h in list {
                    if let Some(k) = h["key"].as_str() {
                        helpers.insert((m.name.clone(), k.to_string()), h.clone());
                    }
                }
            }
            Err(e) => m.error = Some(e),
        }
    }
    Ok(Look {
        picture,
        machines,
        helpers,
    })
}

fn rt() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())
}

fn run(args: &[String]) -> Result<String, String> {
    run_as(args, act::acting())
}

/// `run`, as a Sheepy that acts (`acts`) or only watches.
fn run_as(args: &[String], acts: bool) -> Result<String, String> {
    let a = parse(args, crate::hc::home())?;
    if matches!(a.command.as_str(), "resume" | "run") {
        return acting(&a, crate::hc::test_setup());
    }
    // Commands that only read take the record as it is, beside the Sheepy
    // that writes it: nothing checked, put back or written.
    let mut record = if matches!(a.command.as_str(), "migrate" | "close") {
        Record::open(
            &a.db,
            &format!("sheepy-sessions {}", env!("CARGO_PKG_VERSION")),
        )
    } else {
        Record::reader(&a.db)
    }
    .map_err(|e| format!("{}: {e}", a.db.display()))?;
    let now = now_ms();
    let pretty = |v: &Value| serde_json::to_string_pretty(v).unwrap_or_default() + "\n";
    let e = |e: super::record::Error| e.to_string();
    match a.command.as_str() {
        "migrate" => {
            // As a Sheepy does: one that acts for the last time, one that
            // only watches taking in what's new, so the app goes on taking
            // in today's files until the first Sheepy that acts.
            let s = migrate::catch_up(&mut record, &migrate::old_files(&a.old), acts, now)
                .map_err(e)?;
            Ok(match s {
                Some(s) => format!("{s:#?}\n"),
                None => "migrated already\n".into(),
            })
        }
        "events" => {
            let ev = record
                .events(a.rest.first().map(String::as_str), None, 500)
                .map_err(e)?;
            Ok(ev
                .iter()
                .map(|e| serde_json::to_string(e).unwrap_or_default() + "\n")
                .collect())
        }
        "close" => {
            let address = a.rest.first().ok_or("close needs a terminal's address")?;
            rt()?.block_on(crate::person::close(
                &mut record,
                &crate::Hands,
                address,
                &now_ms,
            ))?;
            Ok(format!("{address} closed\n"))
        }
        "show" | "would" | "check" => {
            let l = rt()?.block_on(look(now))?;
            let archive = record.archived().map_err(e)?;
            let forks = record.forks().map_err(e)?;
            let actions = record.actions().map_err(e)?;
            Ok(match a.command.as_str() {
                "show" => show(&l, &archive, &forks, &actions),
                "would" => {
                    let retries = Default::default();
                    let known = decide::Known {
                        archive: &archive,
                        forks: &forks,
                        actions: &actions,
                        retries: &retries,
                        helper_version: watch::helper_version(),
                    };
                    let sessions = view::sessions(&l.picture, &l.helpers, &archive, &forks);
                    let plans: Vec<decide::Plan> = l
                        .machines
                        .values()
                        .flat_map(|m| {
                            decide::decide(m, &sessions, &l.picture, &l.helpers, &known, now)
                        })
                        .collect();
                    pretty(&json!(plans))
                }
                _ => {
                    let v: Vec<check::Violation> = l
                        .machines
                        .values()
                        .filter(|m| decide::settled(m, now))
                        .map(|m| {
                            let lately = record
                                .finished_since(&m.name, now - act::HOLD_MS)
                                .map_err(e)?;
                            Ok(check::check(
                                &m.name,
                                &l.picture,
                                &l.helpers,
                                &archive,
                                &forks,
                                &actions,
                                &lately,
                                &Default::default(),
                                now,
                            ))
                        })
                        .collect::<Result<Vec<_>, String>>()?
                        .into_iter()
                        .flatten()
                        .collect();
                    pretty(&json!(v))
                }
            })
        }
        _ => Err(USAGE.into()),
    }
}

/// `resume` and `run`, only in a test setup (`test_setup`).
fn acting(a: &Args, test_setup: bool) -> Result<String, String> {
    if !test_setup {
        return Err(TEST_SETUP_ONLY.into());
    }
    if a.command == "resume" {
        let (machine, folder, conversation) = resume_words(&a.rest)?;
        let address = rt()?.block_on(crate::reopen(
            &mut crate::timing::Clock::new(),
            machine,
            folder,
            conversation,
            None,
            None,
        ))?;
        return Ok(format!("{address}\n"));
    }
    let dir = crate::hc::sheepy_dir().ok_or("no home folder")?;
    if a.db != dir.join("sessions.db") || !a.rest.is_empty() {
        return Err(format!(
            "usage: sheepy-sessions run (its record is Sheepy's, {})",
            dir.join("sessions.db").display()
        ));
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(reconcile(dir))?;
    Ok(String::new())
}

/// `resume`'s words: `[--on MACHINE] FOLDER CONVERSATION`.
fn resume_words(rest: &[String]) -> Result<(Option<String>, String, String), String> {
    let (machine, rest) = match rest {
        [on, machine, rest @ ..] if on == "--on" => (Some(machine.clone()), rest),
        _ => (None, rest),
    };
    match rest {
        [folder, conversation] => Ok((machine, folder.clone(), conversation.clone())),
        _ => Err(RESUME_USAGE.into()),
    }
}

/// The reconciler without a window, in Sheepy's folder `dir`: herdr-core's
/// events into its picture, as the window's follower puts them
/// (`crate::follow_core`), and its loops as Sheepy runs them, acting with
/// SHEEPY_RECONCILE=1. Each notice it would show is printed, a line of
/// JSON. Until it's stopped.
async fn reconcile(dir: PathBuf) -> Result<(), String> {
    eprintln!(
        "the reconciler {}, in {}",
        if act::acting() {
            "acts"
        } else {
            "only watches (SHEEPY_RECONCILE isn't 1)"
        },
        dir.display()
    );
    tokio::spawn(async {
        loop {
            if let Err(e) = crate::follow_core(crate::EVENTS_QUIET, |_| {}).await {
                eprintln!("herdr-core's events: {e}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
    let app = format!("sheepy-sessions {}", env!("CARGO_PKG_VERSION"));
    let tell = |n: act::Notice| println!("{}", json!(n));
    watch::watch(dir, app, tell, watch::global()).await
}

/// Each machine, then its sessions (a fork under its parent), then the
/// journal.
fn show(
    l: &Look,
    archive: &[super::record::Archived],
    forks: &[super::record::Fork],
    actions: &[super::record::Action],
) -> String {
    let sessions = view::sessions(&l.picture, &l.helpers, archive, forks);
    let mut out = String::new();
    for m in l.machines.values() {
        out += &format!(
            "machine {}: {}{}\n",
            decide::place(&m.name),
            m.state,
            m.error
                .as_deref()
                .or(m.why.as_deref())
                .map(|e| format!(" ({e})"))
                .unwrap_or_default()
        );
        let mine: Vec<&view::Session> = sessions.iter().filter(|s| s.machine == m.name).collect();
        let parents: std::collections::HashSet<&str> = mine
            .iter()
            .filter_map(|s| s.agent_session_id.as_deref())
            .collect();
        let roots = mine.iter().filter(|s| {
            s.forked_from
                .as_deref()
                .is_none_or(|p| !parents.contains(p))
        });
        for s in roots {
            line(&mut out, s, &mine, 1);
        }
    }
    for a in actions {
        out += &format!(
            "action {} {} on {} {} {}{}\n",
            a.id,
            a.kind,
            decide::place(&a.machine),
            a.session.as_deref().unwrap_or("-"),
            a.state,
            a.error
                .as_deref()
                .map(|e| format!(": {e}"))
                .unwrap_or_default()
        );
    }
    out
}

fn line(out: &mut String, s: &view::Session, all: &[&view::Session], depth: usize) {
    let now = match &s.now {
        view::Now::Running { status, kind } => format!(
            "running {}{}",
            status.as_deref().unwrap_or("-"),
            kind.as_deref().map(|k| format!(":{k}")).unwrap_or_default()
        ),
        view::Now::Recovering { reason } => format!("recovering ({reason})"),
        view::Now::Ended { reason, .. } => format!("ended ({reason})"),
        view::Now::Archived { closed, why, .. } => {
            format!("{} ({why})", if *closed { "closed" } else { "archived" })
        }
    };
    *out += &format!(
        "{}{} {} {} {} {}{}\n",
        "  ".repeat(depth),
        s.address.as_deref().unwrap_or("-"),
        now,
        s.agent,
        s.agent_session_id.as_deref().unwrap_or("-"),
        s.name(),
        if s.sheepys { "" } else { " (outside Sheepy)" }
    );
    if let Some(c) = &s.agent_session_id {
        for k in all
            .iter()
            .filter(|k| k.forked_from.as_deref() == Some(c.as_str()))
        {
            line(out, k, all, depth + 1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::record::tests::{archived, tempdir};
    use crate::sessions::record::{By, Fork};

    fn words(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn its_words_are_read() {
        let a = parse(&words("--db /x/s.db show"), Some("/home/me".into())).unwrap();
        assert_eq!(
            (a.db, a.old, a.command),
            (
                PathBuf::from("/x/s.db"),
                PathBuf::from("/home/me/.sheepy"),
                "show".into()
            )
        );
        let a = parse(&words("events abc --old /o"), None).unwrap_err();
        assert_eq!(a, "no home folder: say --db");
        let a = parse(&words("--db d --old /o events abc"), None).unwrap();
        assert_eq!(
            (a.old, a.rest),
            (PathBuf::from("/o"), vec!["abc".to_string()])
        );
        assert!(
            parse(&words("observe"), Some("/h".into()))
                .unwrap_err()
                .starts_with("no command observe")
        );
        assert_eq!(parse(&[], Some("/h".into())).unwrap_err(), USAGE);
        assert_eq!(
            parse(&words("--db"), Some("/h".into())).unwrap_err(),
            "--db needs a file"
        );
        assert_eq!(
            parse(&words("--old"), Some("/h".into())).unwrap_err(),
            "--old needs a folder"
        );
    }

    /// `resume` and `run` act on sessions as Sheepy does: never outside a
    /// test setup, which a test build never is (`hc::dir_name`).
    #[test]
    fn resume_and_run_act_only_in_a_test_setup() {
        for w in ["run", "resume /srv/shop c1", "resume --on vps /srv/shop c1"] {
            let a = parse(&words(w), Some("/h".into())).unwrap();
            assert_eq!(acting(&a, false).unwrap_err(), TEST_SETUP_ONLY, "{w}");
            let mut given = words("--db /x/sessions.db --old /x");
            given.extend(words(w));
            assert_eq!(run(&given).unwrap_err(), TEST_SETUP_ONLY, "{w}");
        }
    }

    #[test]
    fn resumes_words_are_read() {
        let read = |s: &str| resume_words(&words(s));
        assert_eq!(
            read("--on vps /srv/shop c1"),
            Ok((Some("vps".into()), "/srv/shop".into(), "c1".into()))
        );
        assert_eq!(
            read("/srv/shop c1"),
            Ok((None, "/srv/shop".into(), "c1".into()))
        );
        for bad in [
            "",
            "/srv/shop",
            "--on",
            "--on vps /srv/shop",
            "/srv/shop c1 c2",
            "--on vps /srv/shop c1 c2",
        ] {
            assert_eq!(read(bad), Err(RESUME_USAGE.into()), "{bad:?}");
        }
    }

    /// `run` keeps its record where Sheepy keeps it, so the window and
    /// `show` read what it did: another record, or more words, are refused
    /// before anything runs.
    #[test]
    fn run_keeps_its_record_in_sheepys_folder() {
        let home = crate::hc::fake::Home::new();
        let mine = home.join(".sheepy/sessions.db");
        let wanted = format!(
            "usage: sheepy-sessions run (its record is Sheepy's, {})",
            mine.display()
        );
        for w in [
            "--db /x/sessions.db run".to_string(),
            format!("--db {} run now", mine.display()),
        ] {
            let a = parse(&words(&w), crate::hc::home()).unwrap();
            assert_eq!(acting(&a, true).unwrap_err(), wanted, "{w}");
        }
    }

    #[test]
    fn migrate_runs_once_and_events_are_listed() {
        let dir = tempdir();
        let db = dir.join("sessions.db");
        let args = |w: &[&str]| {
            let mut v = vec![
                "--db".to_string(),
                db.to_string_lossy().into_owned(),
                "--old".into(),
                dir.to_string_lossy().into_owned(),
            ];
            v.extend(w.iter().map(|x| x.to_string()));
            v
        };
        // Only watching: what's new is taken in, each time, and the
        // catch-up isn't ended.
        assert!(
            run_as(&args(&["migrate"]), false)
                .unwrap()
                .contains("archived: 0")
        );
        assert!(
            run_as(&args(&["migrate"]), false)
                .unwrap()
                .contains("archived: 0")
        );
        assert_eq!(run(&args(&["events"])).unwrap(), "");
        // Acting: for the last time.
        assert!(
            run_as(&args(&["migrate"]), true)
                .unwrap()
                .contains("archived: 0")
        );
        assert_eq!(
            run_as(&args(&["migrate"]), true).unwrap(),
            "migrated already\n"
        );
        let ev = run(&args(&["events"])).unwrap();
        assert_eq!(ev.lines().count(), 1, "{ev}");
        assert!(ev.contains(migrate::DONE));
        assert!(run(&args(&["close"])).unwrap_err().contains("address"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The commands that only read neither make, check nor put back the
    /// record: a broken one is left as it is for the Sheepy that writes it.
    #[test]
    fn reading_commands_leave_the_record_as_it_is() {
        let dir = tempdir();
        let db = dir.join("sessions.db");
        let args = |w: &str| {
            vec![
                "--db".to_string(),
                db.to_string_lossy().into_owned(),
                "--old".into(),
                dir.to_string_lossy().into_owned(),
                w.to_string(),
            ]
        };
        assert!(run(&args("events")).is_err(), "no record: nothing made");
        assert!(!db.exists());
        drop(Record::open(&db, "t").unwrap());
        let backups = dir.join("backups");
        std::fs::create_dir_all(&backups).unwrap();
        std::fs::copy(&db, backups.join("sessions-1.db")).unwrap();
        crate::sessions::record::tests::forget_checked(&db);
        std::fs::write(&db, b"SQLite format 3\0 but the rest is gone").unwrap();
        assert!(run(&args("events")).is_err());
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!names.iter().any(|n| n.contains("broken")), "{names:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn show_nests_forks_under_their_parent_and_lists_the_journal() {
        let mut picture = Picture::default();
        picture.apply(&json!({"seq": 1, "terminals": [
            crate::sessions::act::tests::chat("vps/t1", Some("parent"), None),
        ]}));
        let machines = watch::machines_now(
            &BTreeMap::new(),
            &json!({"machines": [{"name": "vps", "state": "connected"}]}),
            Ok(()),
            1,
        );
        let l = Look {
            picture,
            machines,
            helpers: Helpers::new(),
        };
        let mut child = archived("child", true);
        child.machine = "vps".into();
        let forks = [Fork {
            machine: "vps".into(),
            agent: "claude".into(),
            agent_session_id: "child".into(),
            parent: "parent".into(),
            at: None,
            made: 1,
        }];
        let mut r = Record::in_memory("t").unwrap();
        r.action_begin(Some("parent"), "vps", "close", &json!({}), By::Person, 1)
            .unwrap();
        let out = show(&l, &[child], &forks, &r.actions().unwrap());
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "machine this computer: connected");
        assert_eq!(lines[1], "machine vps: connected");
        assert_eq!(
            lines[2],
            "  vps/t1 running idle claude parent Fix the build"
        );
        assert_eq!(
            lines[3],
            "    - closed (closed in Sheepy) claude child Fix the build"
        );
        assert_eq!(lines[4], "action 1 close on vps parent running");
    }

    /// `show`, `would`, `check` and `close` on herdr-core's stand-in, which
    /// runs what it's asked: a session running here, one whose program
    /// ended (archived, `would` says), a conversation closed long ago (the
    /// record's) and an action under way. The reading commands say so and
    /// change nothing; `close` ends the running one, as closing in Sheepy
    /// does.
    #[test]
    fn the_commands_read_herdr_core_and_the_record_and_close_ends_a_session() {
        let _home = crate::hc::fake::Home::new();
        let _herdr = crate::hc::fake::Herdr::with_terminals("");
        let start = |conversation: &str, program: &[&str]| -> String {
            let label = format!("{}={conversation}", view::CONVERSATION_LABEL);
            let mut args = vec!["run", "--bg", "--json", "--keep", "--label", &label, "--"];
            args.extend(program);
            let out = rt().unwrap().block_on(crate::hc::run(&args)).unwrap();
            assert!(out.ok(), "{out:?}");
            let v: Value = serde_json::from_str(out.stdout.trim()).unwrap();
            v["address"].as_str().unwrap().to_string()
        };
        let running = start("c-running", &["sleep", "600"]);
        let ended = start("c-ended", &["sh", "-c", "exit 0"]);
        let gone = || {
            let out = rt()
                .unwrap()
                .block_on(crate::hc::run(&["get", &ended, "--json"]));
            out.is_ok_and(|o| o.stdout.contains("\"finished\"") || o.stdout.contains("exited"))
        };
        let waiting = std::time::Instant::now();
        while !gone() {
            assert!(
                waiting.elapsed() < std::time::Duration::from_secs(10),
                "it ends"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let dir = tempdir();
        let db = dir.join("sessions.db");
        {
            let mut r = Record::open(&db, "t").unwrap();
            let mut closed = archived("c-closed", true);
            closed.machine = String::new();
            r.archive_put(&closed, By::Person, 5).unwrap();
            r.action_begin(
                Some("c-running"),
                "",
                "close",
                &json!({}),
                By::Person,
                now_ms(),
            )
            .unwrap();
        }
        let args = |w: &[&str]| {
            let mut v = vec![
                "--db".to_string(),
                db.to_string_lossy().into_owned(),
                "--old".into(),
                dir.to_string_lossy().into_owned(),
            ];
            v.extend(w.iter().map(|x| x.to_string()));
            v
        };
        let before = std::fs::read(&db).unwrap();
        let shown = run(&args(&["show"])).unwrap();
        let lines: Vec<&str> = shown.lines().collect();
        assert_eq!(lines[0], "machine this computer: connected", "{shown}");
        assert!(
            lines.iter().any(|l| l.starts_with(&format!("  {running} running "))
                && l.contains("c-running")),
            "{shown}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l.starts_with(&format!("  {ended} ended (")) && l.contains("c-ended")),
            "{shown}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l.starts_with("  - closed (closed in Sheepy) claude c-closed")),
            "{shown}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l.starts_with("action 1 close on this computer c-running")),
            "{shown}"
        );
        let would: Vec<Value> = serde_json::from_str(&run(&args(&["would"])).unwrap()).unwrap();
        assert!(
            would
                .iter()
                .any(|p| p["kind"] == "archive" && p["address"] == ended.as_str()),
            "{would:?}"
        );
        let found: Value = serde_json::from_str(&run(&args(&["check"])).unwrap()).unwrap();
        assert!(found.is_array(), "{found}");
        assert_eq!(std::fs::read(&db).unwrap(), before, "only read");
        assert_eq!(
            run(&args(&["close", &running])).unwrap(),
            format!("{running} closed\n")
        );
        let after = run(&args(&["show"])).unwrap();
        assert!(
            !after
                .lines()
                .any(|l| l.starts_with(&format!("  {running} running "))),
            "{after}"
        );
        let r = Record::reader(&db).unwrap();
        assert!(
            r.archived()
                .unwrap()
                .iter()
                .any(|a| a.agent_session_id == "c-running" && a.closed),
            "closed, in the record"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
