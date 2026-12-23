//! The record from today's files (docs/design/sessions-plan.md, decision
//! 23): `~/.sheepy/sheepy.db` (release builds) and `sheepy-dev.db`
//! (development builds), each opened to read only and never changed.
//!
//! Every session in them goes to the archive: closed if it was closed in
//! either after it was last opened in either (their rows and histories
//! say when), and closed too when only the development build knew it.
//! None is started again on its own: one that runs is its terminal
//! (view.rs), and its archive row goes when the reconciler tidies. Forks
//! are both files' links; each file's history becomes events by
//! `migration`. A conversation the archive has already is left as it is.
//!
//! While the reconciler doesn't act, today's window still decides and
//! keeps those files (store.rs, src/lib/revive.js; decision 26), so each
//! start takes in what's new in them (`catch_up`). The first start that
//! acts takes them in a last time and marks them done (`DONE`): from then
//! on the record alone is kept, and they're never read again.

use super::record::{Archived, By, Fork, Record, Result};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// Today's files, in `dir` (`~/.sheepy`): the release's first, which wins
/// a tie.
pub fn old_files(dir: &Path) -> Vec<PathBuf> {
    [RELEASE, DEV].iter().map(|f| dir.join(f)).collect()
}

const RELEASE: &str = "sheepy.db";
const DEV: &str = "sheepy-dev.db";

/// The event that says the files were migrated for the last time.
pub const DONE: &str = "migrated_files";
/// The event of a start that took something new in from them, before.
pub const TOOK: &str = "migrated_new";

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

/// Takes what's new in today's files (`files`; missing ones are passed
/// over) into `record`, unless they were migrated for the last time
/// already (None). `last`: this Sheepy acts, so this is the last time.
pub fn catch_up(
    record: &mut Record,
    files: &[PathBuf],
    last: bool,
    now: i64,
) -> Result<Option<Summary>> {
    if done(record)? {
        return Ok(None);
    }
    let s = migrate(record, files)?;
    let took = s.archived + s.forks + s.events > 0;
    if last || took {
        record.note(
            None,
            "",
            if last { DONE } else { TOOK },
            &json!({"files": s.files, "unreadable": s.unreadable, "archived": s.archived,
                    "kept": s.kept, "forks": s.forks, "events": s.events}),
            By::Migration,
            now,
        )?;
    }
    Ok(Some(s))
}

/// Today's states of a session closed in Sheepy.
const CLOSED: [&str; 2] = ["closed", "closing"];

/// When a conversation was closed after it was last opened, in either file
/// (`rows`, its row in each; `history`, both files' changes of it), if it
/// was: its last close.
fn closed_since_opened(rows: &[&Old], history: &[&OldEvent]) -> Option<i64> {
    let last = |is: &dyn Fn(&str) -> bool| {
        rows.iter()
            .filter(|r| is(&r.state))
            .map(|r| r.changed)
            .chain(history.iter().filter(|e| is(&e.to)).map(|e| e.at))
            .max()
    };
    let opened = last(&|s| s == "open");
    last(&|s| CLOSED.contains(&s)).filter(|c| opened.is_none_or(|o| *c > o))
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
    // Per (machine, conversation): its rows, the release's first.
    let mut conversations: BTreeMap<(String, String), Vec<&Old>> = BTreeMap::new();
    for s in &read.sessions {
        conversations
            .entry((s.machine.clone(), s.session.clone()))
            .or_default()
            .push(s);
    }
    for rows in conversations.values() {
        // The later change, the release's on a tie.
        let old = rows
            .iter()
            .copied()
            .reduce(|a, b| if b.changed > a.changed { b } else { a })
            .expect("a row at least");
        let field = |f: fn(&Old) -> &Option<String>| {
            f(old)
                .clone()
                .or_else(|| rows.iter().find_map(|r| f(r).clone()))
        };
        let agent = field(|r| &r.agent).unwrap_or_else(|| "claude".into());
        if record
            .archived_conversation(&old.machine, &agent, &old.session)?
            .is_some()
        {
            summary.kept += 1;
            continue;
        }
        let history: Vec<&OldEvent> = read
            .events
            .iter()
            .filter(|e| e.machine == old.machine && e.session == old.session)
            .collect();
        let close = closed_since_opened(rows, &history);
        let dev_only = rows.iter().all(|r| r.file != RELEASE);
        let closed = close.is_some() || dev_only;
        let why = match close {
            Some(_) if !CLOSED.contains(&old.state.as_str()) => "closed in Sheepy".into(),
            _ => why_of(old, closed),
        };
        let ended = close.unwrap_or(old.changed);
        // Its history, from both files, once.
        let mut seen = HashSet::new();
        let mut history = history;
        history.sort_by_key(|e| e.at);
        let history: Vec<(&str, Value, i64)> = history
            .into_iter()
            .filter(|e| seen.insert((e.at, e.from.clone(), e.to.clone(), e.why.clone())))
            .map(|e| {
                let detail = json!({"from": e.from, "to": e.to, "why": e.why, "file": e.file});
                ("migrated", detail, e.at)
            })
            .collect();
        // The row and its history in one transaction: a migration stopped
        // part way leaves a conversation with both or neither, and one
        // with neither is migrated again next time.
        record.archive_put_with(
            &Archived {
                machine: old.machine.clone(),
                agent: agent.clone(),
                agent_session_id: old.session.clone(),
                cwd: field(|r| &r.cwd).unwrap_or_default(),
                title: field(|r| &r.title),
                grp: field(|r| &r.grp),
                closed,
                why,
                ended,
            },
            By::Migration,
            ended,
            &history,
        )?;
        summary.archived += 1;
        summary.events += history.len();
    }
    // Forks: both files' (the release's first); a link is written once,
    // and one the record has already stays as it is.
    let agent_of = |machine: &str, session: &str| {
        conversations
            .get(&(machine.to_string(), session.to_string()))
            .and_then(|rows| rows.iter().find_map(|o| o.agent.clone()))
    };
    let have: HashSet<(String, String)> = record
        .forks()?
        .into_iter()
        .map(|f| (f.machine, f.agent_session_id))
        .collect();
    let mut linked = HashSet::new();
    for f in &read.forks {
        let key = (f.machine.clone(), f.session.clone());
        if f.session == f.parent || have.contains(&key) || !linked.insert(key) {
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

    /// More of a session's history in file `path` (on this computer): its
    /// changes to state `to` at `at`.
    fn add_history(path: &Path, changes: &[(&str, i64, &str)]) {
        let conn = Connection::open(path).unwrap();
        for (session, at, to) in changes {
            conn.execute(
                "INSERT INTO events (at, session, machine, from_state, to_state, why) VALUES (?1, ?2, '', NULL, ?3, NULL)",
                rusqlite::params![at, session, to],
            )
            .unwrap();
        }
    }

    /// Closed in the development build after the release last opened it,
    /// though the release saw it lost later (its terminal had gone with the
    /// close): closed, when the close was. Opened again after a close in
    /// the other file, as only the history says: not closed. The later row
    /// alone said otherwise both times.
    #[test]
    fn closed_after_it_was_last_opened_whichever_file_saw_what_last() {
        let dir = tempdir();
        let release = old_file(
            &dir,
            RELEASE,
            &[("a1", "", "lost", 300), ("b2", "", "closed", 200)],
            &[],
        );
        add_history(&release, &[("a1", 100, "open")]);
        let dev = old_file(
            &dir,
            DEV,
            &[("a1", "", "closed", 200), ("b2", "", "quit", 400)],
            &[],
        );
        add_history(&dev, &[("a1", 50, "open"), ("b2", 300, "open")]);
        let mut r = Record::in_memory("t").unwrap();
        migrate(&mut r, &[release, dev]).unwrap();
        let a = r.archived().unwrap();
        let a1 = row(&a, "a1");
        assert_eq!(
            (a1.closed, a1.why.as_str(), a1.ended),
            (true, "closed in Sheepy", 200)
        );
        let b2 = row(&a, "b2");
        assert_eq!(
            (b2.closed, b2.why.as_str(), b2.ended),
            (false, "its agent quit", 400),
            "reopened at 300, after the close at 200"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A conversation's row and its history are written together: when
    /// its history can't be written, its row isn't either, so the next
    /// migration takes it in whole instead of passing over it as kept.
    #[test]
    fn a_row_and_its_history_are_migrated_together_or_not_at_all() {
        let dir = tempdir();
        let release = old_file(&dir, RELEASE, &[("a1", "", "quit", 300)], &[]);
        add_history(&release, &[("a1", 100, "open")]);
        let mut r = Record::in_memory("t").unwrap();
        r.exec(
            "CREATE TEMP TRIGGER no_history BEFORE INSERT ON events WHEN NEW.what = 'migrated'
             BEGIN SELECT RAISE(ABORT, 'stopped part way'); END;",
        );
        assert!(migrate(&mut r, std::slice::from_ref(&release)).is_err());
        assert!(
            r.archived().unwrap().is_empty(),
            "no row without its history"
        );
        r.exec("DROP TRIGGER no_history;");
        let s = migrate(&mut r, &[release]).unwrap();
        assert_eq!((s.archived, s.kept, s.events), (1, 0, 2));
        assert_eq!(r.events(Some("a1"), Some("migrated"), 10).unwrap().len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A close at the very moment of an open says nothing of which came
    /// last: not closed, so it can be resumed (nothing starts on its own).
    #[test]
    fn a_close_no_later_than_the_last_open_isnt_one() {
        let dir = tempdir();
        let release = old_file(&dir, RELEASE, &[("a1", "", "closed", 100)], &[]);
        add_history(&release, &[("a1", 100, "open")]);
        let mut r = Record::in_memory("t").unwrap();
        migrate(&mut r, &[release]).unwrap();
        assert!(!row(&r.archived().unwrap(), "a1").closed);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Before Sheepy acts, today's window still writes today's files: each
    /// start takes in what's new there (a session and a fork made since),
    /// once; the first start that acts does it a last time, then never.
    #[test]
    fn until_it_acts_each_start_takes_in_whats_new_then_never_again() {
        let dir = tempdir();
        let release = old_file(&dir, RELEASE, &[("a1", "", "open", 100)], &[]);
        let files = std::slice::from_ref(&release);
        let mut r = Record::in_memory("t").unwrap();
        let first = catch_up(&mut r, files, false, 1_000).unwrap().unwrap();
        assert_eq!((first.archived, first.forks), (1, 0));
        let again = catch_up(&mut r, files, false, 2_000).unwrap().unwrap();
        assert_eq!(
            (again.archived, again.kept, again.forks, again.events),
            (0, 1, 0, 0),
            "nothing new"
        );
        assert_eq!(r.events(None, Some(TOOK), 10).unwrap().len(), 1);
        {
            let conn = Connection::open(&release).unwrap();
            conn.execute_batch(
                "INSERT INTO sessions (session, machine, agent, cwd, state, changed)
                   VALUES ('c3', '', 'claude', '/srv/shop', 'quit', 3000);
                 INSERT INTO forks (session, machine, parent, at, made) VALUES ('c3', '', 'a1', NULL, 3000);",
            )
            .unwrap();
        }
        let then = catch_up(&mut r, files, false, 4_000).unwrap().unwrap();
        assert_eq!((then.archived, then.kept, then.forks), (1, 1, 1));
        assert!(!done(&r).unwrap());
        let last = catch_up(&mut r, files, true, 5_000).unwrap().unwrap();
        assert_eq!((last.archived, last.kept), (0, 2));
        assert!(done(&r).unwrap());
        assert_eq!(catch_up(&mut r, files, false, 6_000).unwrap(), None);
        assert_eq!(catch_up(&mut r, files, true, 7_000).unwrap(), None);
        assert_eq!(r.events(None, Some(TOOK), 10).unwrap().len(), 2);
        assert_eq!(r.forks().unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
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
    fn the_last_time_is_once_and_leaves_what_the_archive_has() {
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
        let s = catch_up(&mut r, std::slice::from_ref(&release), true, 1_000)
            .unwrap()
            .unwrap();
        assert_eq!((s.archived, s.kept), (1, 1));
        assert!(
            row(&r.archived().unwrap(), "b2").closed,
            "the record's word stays"
        );
        assert!(done(&r).unwrap());
        assert_eq!(catch_up(&mut r, &[release], true, 2_000).unwrap(), None);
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
