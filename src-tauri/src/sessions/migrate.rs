//! The record from today's files (docs/design/sessions-plan.md, decision
//! 23): `~/.sheepy/sheepy.db` (release builds) and `sheepy-dev.db`
//! (development builds), each opened to read only and never changed.
//!
//! Every session in them goes to the archive, once: closed if it was
//! closed in either after it was last opened (where the files disagree,
//! the later change wins; the release's on a tie), and closed too when only
//! the development build knew it. None is started again on its own: one
//! that runs is its terminal (view.rs), and its archive row goes when the
//! reconciler tidies. Forks are both files' links; each file's history
//! becomes events by `migration`. A conversation the archive has already
//! is left as it is.

use super::record::{Archived, By, Fork, Record, Result};
use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// Today's files, in `dir` (`~/.sheepy`): the release's first, which wins
/// a tie.
pub fn old_files(dir: &Path) -> Vec<PathBuf> {
    [RELEASE, DEV].iter().map(|f| dir.join(f)).collect()
}

const RELEASE: &str = "sheepy.db";
const DEV: &str = "sheepy-dev.db";

/// The event that says the files were migrated.
pub const DONE: &str = "migrated_files";

#[derive(Debug, Clone)]
struct Old {
    file: String,
    session: String,
    machine: String,
    agent: Option<String>,
    cwd: Option<String>,
    title: Option<String>,
    grp: Option<String>,
    state: String,
    why: Option<String>,
    changed: i64,
}

#[derive(Debug, Clone)]
struct OldEvent {
    file: String,
    at: i64,
    session: String,
    machine: String,
    from: Option<String>,
    to: String,
    why: Option<String>,
}

#[derive(Debug, Clone)]
struct OldFork {
    session: String,
    machine: String,
    agent: Option<String>,
    parent: String,
    at: Option<String>,
    made: i64,
}

#[derive(Default)]
struct Read {
    sessions: Vec<Old>,
    events: Vec<OldEvent>,
    forks: Vec<OldFork>,
}

/// What a migration did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Summary {
    pub files: Vec<String>,
    pub unreadable: Vec<String>,
    pub archived: usize,
    /// In the archive already: left as they were.
    pub kept: usize,
    pub events: usize,
    pub forks: usize,
}

/// Whether the files were migrated into `record` already.
pub fn done(record: &Record) -> Result<bool> {
    Ok(!record.events(None, Some(DONE), 1)?.is_empty())
}

/// Migrates today's files (`files`; missing ones are passed over) into
/// `record`, once: run again, it does nothing.
pub fn once(record: &mut Record, files: &[PathBuf], now: i64) -> Result<Option<Summary>> {
    if done(record)? {
        return Ok(None);
    }
    let s = migrate(record, files)?;
    record.note(
        None,
        "",
        DONE,
        &json!({"files": s.files, "unreadable": s.unreadable, "archived": s.archived,
                "kept": s.kept, "forks": s.forks, "events": s.events}),
        By::Migration,
        now,
    )?;
    Ok(Some(s))
}

/// Today's `state` and `why` in words for the archive.
fn why_of(old: &Old, closed: bool) -> String {
    if let Some(w) = old.why.as_deref().filter(|w| !w.trim().is_empty()) {
        return w.trim().to_string();
    }
    match old.state.as_str() {
        _ if closed && old.file == DEV && old.state != "closed" => {
            "known only to a development build".into()
        }
        "closed" | "closing" => "closed in Sheepy".into(),
        "quit" => "its agent quit".into(),
        "lost" => "it was lost".into(),
        _ => "from Sheepy's earlier record".into(),
    }
}

/// Every session and fork of `files` into `record`'s archive and forks.
pub fn migrate(record: &mut Record, files: &[PathBuf]) -> Result<Summary> {
    let mut summary = Summary::default();
    let mut read = Read::default();
    for path in files {
        if !path.exists() {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        match read_file(path, &name) {
            Ok(r) => {
                read.sessions.extend(r.sessions);
                read.events.extend(r.events);
                read.forks.extend(r.forks);
                summary.files.push(name);
            }
            Err(e) => summary.unreadable.push(format!("{name}: {e}")),
        }
    }
    // Per (machine, conversation): the later change, the release's on a
    // tie (it's read first).
    let mut latest: BTreeMap<(String, String), Old> = BTreeMap::new();
    let mut in_release: HashSet<(String, String)> = HashSet::new();
    for s in &read.sessions {
        let key = (s.machine.clone(), s.session.clone());
        if s.file == RELEASE {
            in_release.insert(key.clone());
        }
        match latest.get(&key) {
            Some(have) if have.changed >= s.changed => {}
            _ => {
                latest.insert(key, s.clone());
            }
        }
    }
    for (key, old) in &latest {
        let agent = old.agent.clone().unwrap_or_else(|| "claude".into());
        if record
            .archived_conversation(&old.machine, &agent, &old.session)?
            .is_some()
        {
            summary.kept += 1;
            continue;
        }
        let closed =
            matches!(old.state.as_str(), "closed" | "closing") || !in_release.contains(key);
        record.archive_put(
            &Archived {
                machine: old.machine.clone(),
                agent: agent.clone(),
                agent_session_id: old.session.clone(),
                cwd: old.cwd.clone().unwrap_or_default(),
                title: old.title.clone(),
                grp: old.grp.clone(),
                closed,
                why: why_of(old, closed),
                ended: old.changed,
            },
            By::Migration,
            old.changed,
        )?;
        summary.archived += 1;
        // Its history, from both files, once.
        let mut seen = HashSet::new();
        let mut history: Vec<&OldEvent> = read
            .events
            .iter()
            .filter(|e| e.machine == old.machine && e.session == old.session)
            .collect();
        history.sort_by_key(|e| e.at);
        for e in history {
            if !seen.insert((e.at, e.from.clone(), e.to.clone(), e.why.clone())) {
                continue;
            }
            record.note(
                Some(&old.session),
                &old.machine,
                "migrated",
                &json!({"from": e.from, "to": e.to, "why": e.why, "file": e.file}),
                By::Migration,
                e.at,
            )?;
            summary.events += 1;
        }
    }
    // Forks: both files' (the release's first); a link is written once.
    let agent_of = |machine: &str, session: &str| {
        latest
            .get(&(machine.to_string(), session.to_string()))
            .and_then(|o| o.agent.clone())
    };
    let mut linked = HashSet::new();
    for f in &read.forks {
        if f.session == f.parent || !linked.insert((f.machine.clone(), f.session.clone())) {
            continue;
        }
        let agent = f
            .agent
            .clone()
            .or_else(|| agent_of(&f.machine, &f.session))
            .unwrap_or_else(|| "claude".into());
        let fork = Fork {
            machine: f.machine.clone(),
            agent,
            agent_session_id: f.session.clone(),
            parent: f.parent.clone(),
            at: f.at.clone(),
            made: f.made,
        };
        match record.fork_put(&fork, By::Migration, f.made) {
            Ok(()) => summary.forks += 1,
            // The record has another parent for it: the record's stays.
            Err(super::record::Error::Db(e)) => log::info!("a fork from today's files: {e}"),
            Err(e) => return Err(e),
        }
    }
    Ok(summary)
}

fn read_file(path: &Path, name: &str) -> rusqlite::Result<Read> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let mut out = Read::default();
    let mut q = conn.prepare(
        "SELECT session, machine, agent, cwd, title, grp, state, why, changed FROM sessions",
    )?;
    out.sessions = q
        .query_map([], |r| {
            Ok(Old {
                file: name.into(),
                session: r.get(0)?,
                machine: r.get(1)?,
                agent: r.get(2)?,
                cwd: r.get(3)?,
                title: r.get(4)?,
                grp: r.get(5)?,
                state: r.get(6)?,
                why: r.get(7)?,
                changed: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut q =
        conn.prepare("SELECT at, session, machine, from_state, to_state, why FROM events")?;
    out.events = q
        .query_map([], |r| {
            Ok(OldEvent {
                file: name.into(),
                at: r.get(0)?,
                session: r.get(1)?,
                machine: r.get(2)?,
                from: r.get(3)?,
                to: r.get(4)?,
                why: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    // A file from before forks were kept has no forks table; one from
    // before forks had an agent, no agent.
    let forks = conn
        .prepare("SELECT session, machine, agent, parent, at, made FROM forks")
        .map(|q| (q, true))
        .or_else(|_| {
            conn.prepare("SELECT session, machine, NULL, parent, at, made FROM forks")
                .map(|q| (q, false))
        });
    if let Ok((mut q, _)) = forks {
        out.forks = q
            .query_map([], |r| {
                Ok(OldFork {
                    session: r.get(0)?,
                    machine: r.get(1)?,
                    agent: r.get(2)?,
                    parent: r.get(3)?,
                    at: r.get(4)?,
                    made: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::record::tests::tempdir;

    /// One of today's files, as store.rs makes them.
    fn old_file(
        dir: &Path,
        name: &str,
        rows: &[(&str, &str, &str, i64)],
        forks: &[(&str, &str, Option<&str>)],
    ) -> PathBuf {
        let path = dir.join(name);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (session TEXT PRIMARY KEY, machine TEXT NOT NULL DEFAULT '', agent TEXT, address TEXT,
               cwd TEXT, title TEXT, grp TEXT, state TEXT NOT NULL, why TEXT, holder TEXT, seen INTEGER NOT NULL DEFAULT 0,
               changed INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, session TEXT NOT NULL,
               machine TEXT NOT NULL DEFAULT '', from_state TEXT, to_state TEXT NOT NULL, why TEXT);
             CREATE TABLE forks (session TEXT PRIMARY KEY, machine TEXT NOT NULL DEFAULT '', parent TEXT NOT NULL,
               at TEXT, agent TEXT, cwd TEXT, title TEXT, made INTEGER NOT NULL DEFAULT 0);",
        )
        .unwrap();
        for (session, machine, state, changed) in rows {
            conn.execute(
                "INSERT INTO sessions (session, machine, agent, address, cwd, title, grp, state, holder, seen, changed)
                 VALUES (?1, ?2, 'claude', 't1', '/srv/shop', 'A name', 'WIP', ?3, 'h1', ?4, ?4)",
                rusqlite::params![session, machine, state, changed],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (at, session, machine, from_state, to_state, why) VALUES (?1, ?2, ?3, NULL, ?4, 'w')",
                rusqlite::params![changed, session, machine, state],
            )
            .unwrap();
        }
        for (session, parent, at) in forks {
            conn.execute(
                "INSERT INTO forks (session, machine, parent, at, made) VALUES (?1, '', ?2, ?3, 5)",
                rusqlite::params![session, parent, at],
            )
            .unwrap();
        }
        path
    }

    fn row<'a>(r: &'a [Archived], asid: &str) -> &'a Archived {
        r.iter().find(|a| a.agent_session_id == asid).unwrap()
    }

    #[test]
    fn both_files_go_to_the_archive_the_later_change_winning() {
        let dir = tempdir();
        let release = old_file(
            &dir,
            RELEASE,
            &[
                ("a1", "", "open", 100),
                ("b2", "devdesk", "quit", 300),
                ("c3", "", "lost", 50),
                ("d4", "", "closed", 400),
            ],
            &[("c3", "a1", Some("m7"))],
        );
        // Closed in the development build after the release last opened
        // it; reopened there before the release's quit; one only it knew.
        let dev = old_file(
            &dir,
            DEV,
            &[
                ("a1", "", "closed", 200),
                ("b2", "devdesk", "open", 250),
                ("d4", "", "open", 500),
                ("e5", "vps", "open", 600),
            ],
            &[("c3", "a1", Some("m7")), ("e5", "a1", None)],
        );
        let before = (
            std::fs::read(&release).unwrap(),
            std::fs::read(&dev).unwrap(),
        );
        let mut r = Record::in_memory("t").unwrap();
        let s = migrate(
            &mut r,
            &[release.clone(), dev.clone(), dir.join("missing.db")],
        )
        .unwrap();
        assert_eq!((s.archived, s.forks, s.files.len()), (5, 2, 2));
        let a = r.archived().unwrap();
        assert!(
            row(&a, "a1").closed,
            "closed in either after it was last opened stays closed"
        );
        assert_eq!(row(&a, "a1").ended, 200);
        let b2 = row(&a, "b2");
        assert!(!b2.closed);
        assert_eq!(
            (b2.machine.as_str(), b2.why.as_str()),
            ("devdesk", "its agent quit")
        );
        assert!(!row(&a, "c3").closed);
        assert!(
            !row(&a, "d4").closed,
            "opened again in the development build after the close"
        );
        let e5 = row(&a, "e5");
        assert!(e5.closed, "known only to a development build");
        assert_eq!(
            (e5.cwd.as_str(), e5.title.as_deref(), e5.grp.as_deref()),
            ("/srv/shop", Some("A name"), Some("WIP"))
        );
        let forks = r.forks().unwrap();
        assert_eq!(forks.len(), 2);
        let c3 = forks.iter().find(|f| f.agent_session_id == "c3").unwrap();
        assert_eq!(
            (c3.parent.as_str(), c3.at.as_deref(), c3.made),
            ("a1", Some("m7"), 5)
        );
        // History from both files, by migration, at the time it happened.
        let ev = r.events(Some("a1"), Some("migrated"), 10).unwrap();
        assert_eq!(ev.len(), 2);
        assert!(ev.iter().all(|e| e.by == "migration"));
        assert_eq!(ev.iter().map(|e| e.at).collect::<Vec<_>>(), [100, 200]);
        // Today's files are untouched.
        assert_eq!(
            before,
            (
                std::fs::read(&release).unwrap(),
                std::fs::read(&dev).unwrap()
            )
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn it_runs_once_and_leaves_what_the_archive_has() {
        let dir = tempdir();
        let release = old_file(
            &dir,
            RELEASE,
            &[("a1", "", "open", 100), ("b2", "", "quit", 100)],
            &[],
        );
        let mut r = Record::in_memory("t").unwrap();
        // The archive knows b2 already, closed since.
        r.archive_put(
            &Archived {
                machine: "".into(),
                ..crate::sessions::record::tests::archived("b2", true)
            },
            By::Person,
            900,
        )
        .unwrap();
        let s = once(&mut r, std::slice::from_ref(&release), 1_000)
            .unwrap()
            .unwrap();
        assert_eq!((s.archived, s.kept), (1, 1));
        assert!(
            row(&r.archived().unwrap(), "b2").closed,
            "the record's word stays"
        );
        assert!(done(&r).unwrap());
        assert_eq!(once(&mut r, &[release], 2_000).unwrap(), None);
        assert_eq!(r.archived().unwrap().len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_fork_the_record_links_elsewhere_keeps_the_records_parent() {
        let dir = tempdir();
        let release = old_file(
            &dir,
            RELEASE,
            &[("c3", "", "open", 100)],
            &[("c3", "a1", None)],
        );
        let mut r = Record::in_memory("t").unwrap();
        r.fork_put(
            &Fork {
                machine: "".into(),
                agent: "claude".into(),
                agent_session_id: "c3".into(),
                parent: "z9".into(),
                at: None,
                made: 1,
            },
            By::Reconciler,
            1,
        )
        .unwrap();
        let s = migrate(&mut r, &[release]).unwrap();
        assert_eq!(s.forks, 0);
        assert_eq!(r.forks().unwrap()[0].parent, "z9");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_from_before_forks_and_an_unreadable_one() {
        let dir = tempdir();
        let release = old_file(&dir, RELEASE, &[("a1", "", "open", 100)], &[]);
        Connection::open(&release)
            .unwrap()
            .execute_batch("DROP TABLE forks;")
            .unwrap();
        let junk = dir.join(DEV);
        std::fs::write(&junk, b"not a database").unwrap();
        let mut r = Record::in_memory("t").unwrap();
        let s = migrate(&mut r, &[release, junk]).unwrap();
        assert_eq!((s.archived, s.files.len(), s.unreadable.len()), (1, 1, 1));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn why_says_how_it_was_left() {
        let old = |file: &str, state: &str, why: Option<&str>| Old {
            file: file.into(),
            session: "a".into(),
            machine: "".into(),
            agent: None,
            cwd: None,
            title: None,
            grp: None,
            state: state.into(),
            why: why.map(String::from),
            changed: 0,
        };
        assert_eq!(
            why_of(&old(RELEASE, "closed", None), true),
            "closed in Sheepy"
        );
        assert_eq!(why_of(&old(RELEASE, "quit", None), false), "its agent quit");
        assert_eq!(why_of(&old(RELEASE, "lost", None), false), "it was lost");
        assert_eq!(
            why_of(&old(RELEASE, "open", None), false),
            "from Sheepy's earlier record"
        );
        assert_eq!(
            why_of(&old(DEV, "open", None), true),
            "known only to a development build"
        );
        assert_eq!(
            why_of(&old(DEV, "open", Some(" lost on vps ")), true),
            "lost on vps"
        );
    }
}
