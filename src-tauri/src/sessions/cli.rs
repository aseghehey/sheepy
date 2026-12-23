//! `sheepy-sessions`: the sessions from a terminal, to look at them and try
//! the record on copies. It reads herdr-core (a snapshot of its picture,
//! its machines) and the helpers' states, and writes only the record it's
//! given; only `close` changes anything, as closing in Sheepy does.
//!
//! ```text
//! sheepy-sessions [--db FILE] [--old DIR] migrate | show | would | check | events [CONVERSATION] | close ADDRESS
//! ```
//!
//! `show`, `would` and `check` take each connected machine as settled: they
//! say what the reconciler would find, not what it did (`events`).
//!
//! `--db`: the record (`~/.sheepy/sessions.db`); `--old`: where today's
//! files are (`~/.sheepy`).

use super::decide::{self, MachineNow};
use super::record::{Record, now_ms};
use super::view::{self, Helpers, Picture};
use super::{act, check, migrate, watch};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;

const USAGE: &str = "usage: sheepy-sessions [--db FILE] [--old DIR] migrate | show | would | check | events [CONVERSATION] | close ADDRESS";

const COMMANDS: [&str; 6] = ["migrate", "show", "would", "check", "events", "close"];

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
    let a = parse(args, crate::hc::home())?;
    let mut record = Record::open(
        &a.db,
        &format!("sheepy-sessions {}", env!("CARGO_PKG_VERSION")),
    )
    .map_err(|e| e.to_string())?;
    let now = now_ms();
    let pretty = |v: &Value| serde_json::to_string_pretty(v).unwrap_or_default() + "\n";
    let e = |e: super::record::Error| e.to_string();
    match a.command.as_str() {
        "migrate" => {
            // As the first Sheepy that acts migrates them: for the last time.
            let s = migrate::catch_up(&mut record, &migrate::old_files(&a.old), true, now)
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
        assert!(run(&args(&["migrate"])).unwrap().contains("archived: 0"));
        assert_eq!(run(&args(&["migrate"])).unwrap(), "migrated already\n");
        let ev = run(&args(&["events"])).unwrap();
        assert_eq!(ev.lines().count(), 1, "{ev}");
        assert!(ev.contains(migrate::DONE));
        assert!(run(&args(&["close"])).unwrap_err().contains("address"));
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
}
