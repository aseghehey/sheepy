//! `sheepy-sessions`: the session record from a terminal, to look at it and
//! try it on copies. Reads herdr-core and the helpers' states, and writes
//! only the record it's given; it never starts, stops or sends anything.
//!
//! ```text
//! sheepy-sessions [--db FILE] [--old DIR] migrate | observe | show | would | check | events [SESSION]
//! ```
//!
//! `--db`: the record (`~/.sheepy/sessions.db`); `--old`: where today's
//! files are (`~/.sheepy`).

use super::record::{Record, Run, Session, now_ms};
use super::{check, decide, migrate, observe, watch};
use std::collections::HashMap;
use std::path::PathBuf;

const USAGE: &str = "usage: sheepy-sessions [--db FILE] [--old DIR] migrate | observe | show | would | check | events [SESSION]";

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
    if !["migrate", "observe", "show", "would", "check", "events"].contains(&command.as_str()) {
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

fn run(args: &[String]) -> Result<String, String> {
    let a = parse(args, crate::hc::home())?;
    let mut record = Record::open(
        &a.db,
        &format!("sheepy-sessions {}", env!("CARGO_PKG_VERSION")),
    )
    .map_err(|e| e.to_string())?;
    let now = now_ms();
    let pretty = |v: &serde_json::Value| serde_json::to_string_pretty(v).unwrap() + "\n";
    match a.command.as_str() {
        "migrate" => {
            let s = migrate::sync(&mut record, &migrate::old_files(&a.old))
                .map_err(|e| e.to_string())?;
            Ok(format!("{s:#?}\n"))
        }
        "observe" => {
            let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
            let facts = rt.block_on(observe::gather_all());
            let applied = observe::apply(&mut record, &facts, now).map_err(|e| e.to_string())?;
            let mut out = format!("{applied:?}\n");
            for m in &facts {
                out += &format!(
                    "{}: {}, {} agent terminals{}, holders {:?} (current {:?}), {} helpers",
                    if m.name.is_empty() {
                        "this Mac"
                    } else {
                        &m.name
                    },
                    m.state,
                    m.terminals.len(),
                    if m.listed { "" } else { " (not all listed)" },
                    m.holders.as_deref().unwrap_or_default(),
                    m.current_holder,
                    m.helpers.len()
                );
                if !m.untold.is_empty() {
                    out += &format!(", untold: {}", m.untold.join(" "));
                }
                out += "\n";
                for e in &m.errors {
                    out += &format!("  error: {e}\n");
                }
            }
            Ok(out)
        }
        "show" => show(&record, now),
        "would" => {
            let plans = decide::decide(
                &record.sessions().map_err(|e| e.to_string())?,
                &record.runs().map_err(|e| e.to_string())?,
                &record.machines().map_err(|e| e.to_string())?,
                &record.actions().map_err(|e| e.to_string())?,
                watch::helper_version(),
                now,
            );
            Ok(pretty(&serde_json::to_value(plans).unwrap()))
        }
        "check" => {
            let v = check::check(
                &record.sessions().map_err(|e| e.to_string())?,
                &record.runs().map_err(|e| e.to_string())?,
                &record.machines().map_err(|e| e.to_string())?,
                &record.actions().map_err(|e| e.to_string())?,
                &[],
                now,
            );
            Ok(pretty(&serde_json::to_value(v).unwrap()))
        }
        "events" => {
            let ev = record
                .events(a.rest.first().map(String::as_str), None, 500)
                .map_err(|e| e.to_string())?;
            Ok(ev
                .iter()
                .map(|e| serde_json::to_string(e).unwrap() + "\n")
                .collect())
        }
        _ => unreachable!(),
    }
}

/// Every session, its forks under it, and its runs.
fn show(record: &Record, now: i64) -> Result<String, String> {
    let sessions = record.sessions().map_err(|e| e.to_string())?;
    let runs = record.runs().map_err(|e| e.to_string())?;
    let machines: HashMap<String, super::record::Machine> = record
        .machines()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|m| (m.name.clone(), m))
        .collect();
    let mut kids: HashMap<&str, Vec<&Session>> = HashMap::new();
    let ids: std::collections::HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
    let mut roots = vec![];
    for s in &sessions {
        match s.forked_from_id.as_deref().filter(|p| ids.contains(p)) {
            Some(p) => kids.entry(p).or_default().push(s),
            None => roots.push(s),
        }
    }
    let mut out = String::new();
    for m in machines.values() {
        out += &format!(
            "machine {}: {}, seen {}s ago, settled {}\n",
            if m.name.is_empty() {
                "(this Mac)"
            } else {
                &m.name
            },
            m.state,
            (now - m.seen) / 1000,
            m.settled
                .map(|s| format!("{}s ago", (now - s) / 1000))
                .unwrap_or_else(|| "never".into())
        );
    }
    fn line(
        out: &mut String,
        s: &Session,
        depth: usize,
        runs: &[Run],
        machines: &HashMap<String, super::record::Machine>,
        kids: &HashMap<&str, Vec<&Session>>,
    ) {
        let pad = "  ".repeat(depth);
        *out += &format!(
            "{pad}{} {} {}@{} {} {}\n",
            s.id,
            s.intent.as_str(),
            s.agent,
            if s.machine.is_empty() {
                "mac"
            } else {
                &s.machine
            },
            s.agent_session_id.as_deref().unwrap_or("-"),
            s.title.as_deref().unwrap_or("")
        );
        for r in runs.iter().filter(|r| r.session_id == s.id) {
            let state = match (r.end_kind, machines.get(&r.machine)) {
                (Some(k), _) => k.as_str().to_string(),
                (None, Some(m)) if decide::live(r, m) => "live".into(),
                (None, _) => "undecided".into(),
            };
            *out += &format!(
                "{pad}  run {} {} {} by {} status {} helper {:?}\n",
                r.id,
                r.terminal_id.as_deref().unwrap_or("-"),
                state,
                r.started_by.as_str(),
                r.status.as_deref().unwrap_or("-"),
                r.helper_version
            );
        }
        for k in kids.get(s.id.as_str()).into_iter().flatten() {
            line(out, k, depth + 1, runs, machines, kids);
        }
    }
    for s in roots {
        line(&mut out, s, 0, &runs, &machines, &kids);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::record::tests::tempdir;
    use crate::sessions::record::{By, Intent, NewSession};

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
            parse(&words("stop"), Some("/h".into()))
                .unwrap_err()
                .starts_with("no command stop")
        );
        assert_eq!(parse(&[], Some("/h".into())).unwrap_err(), USAGE);
        assert_eq!(
            parse(&words("--db"), Some("/h".into())).unwrap_err(),
            "--db needs a file"
        );
    }

    #[test]
    fn show_nests_forks_under_their_session() {
        let dir = tempdir();
        let db = dir.join("s.db");
        let mut r = Record::open(&db, "t").unwrap();
        let parent = r
            .create(
                &NewSession {
                    agent: "claude".into(),
                    cwd: "/srv/shop".into(),
                    title: Some("Fix".into()),
                    ..Default::default()
                },
                By::Person,
                1,
            )
            .unwrap();
        r.create(
            &NewSession {
                agent: "claude".into(),
                cwd: "/srv/shop".into(),
                forked_from_id: Some(parent.clone()),
                ..Default::default()
            },
            By::Person,
            2,
        )
        .unwrap();
        let s = r.session(&parent).unwrap().unwrap();
        r.set_intent(&parent, s.rev, Intent::Closed, "x", By::Person, 3)
            .unwrap();
        drop(r);
        let out = run(&[
            String::from("--db"),
            db.display().to_string(),
            "show".into(),
        ])
        .unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert!(
            lines[0].starts_with(&parent) && lines[0].contains(" closed claude@mac - Fix"),
            "{out}"
        );
        assert!(
            lines[1].starts_with("  ") && lines[1].contains(" open claude@mac"),
            "{out}"
        );
        let ev = run(&[
            String::from("--db"),
            db.display().to_string(),
            "events".into(),
            parent,
        ])
        .unwrap();
        assert_eq!(ev.lines().count(), 2, "{ev}");
    }
}
