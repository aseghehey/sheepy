//! The record from today's files (docs/design/sessions.md, "From today's
//! files"): `~/.sheepy/sheepy.db` (release builds) and `sheepy-dev.db`
//! (development builds), each opened to read only and never changed.
//!
//! A session in either file becomes one session here, its id a UUIDv7 made
//! from the earliest time either file knows of it; where the files
//! disagree, the later change wins (so one closed in either after it was
//! last opened stays closed). Its last known state becomes a run: one still
//! open, a run not ended yet in the terminal it was last in (which the
//! observer then finds running, or decides how it ended); one that ended,
//! a run ended as it did. Forks are the union of both files'. Each file's
//! history becomes events by `migration`.
//!
//! Run again (each pass, while today's window still decides: phase 1), it
//! makes the sessions it hasn't yet and brings each one's intent, name and
//! group to the window's latest (`mirrored`), unless the person renamed it
//! here. Nothing it made before is made twice.

use super::record::{By, EndKind, Intent, NewRun, NewSession, Record, Result, StartedBy};
use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Today's files, in `dir` (`~/.sheepy`): the release's first, which wins
/// a tie.
pub fn old_files(dir: &Path) -> Vec<PathBuf> {
    ["sheepy.db", "sheepy-dev.db"]
        .iter()
        .map(|f| dir.join(f))
        .collect()
}

#[derive(Debug, Clone)]
struct Old {
    session: String,
    machine: String,
    agent: Option<String>,
    address: Option<String>,
    cwd: Option<String>,
    title: Option<String>,
    grp: Option<String>,
    state: String,
    holder: Option<String>,
    seen: i64,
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
    pub made: usize,
    pub runs: usize,
    pub events: usize,
    pub forks: usize,
    pub mirrored: usize,
}

/// Brings `record` up to today's files (`files`; missing ones are passed
/// over).
pub fn sync(record: &mut Record, files: &[PathBuf]) -> Result<Summary> {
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
    // Per (machine, agent's id): the later change, the release's on a tie.
    let mut latest: BTreeMap<(String, String), Old> = BTreeMap::new();
    let mut earliest: BTreeMap<(String, String), i64> = BTreeMap::new();
    let mut note_time = |key: &(String, String), t: i64| {
        if t > 0 {
            let e = earliest.entry(key.clone()).or_insert(t);
            *e = (*e).min(t);
        }
    };
    for s in &read.sessions {
        let key = (s.machine.clone(), s.session.clone());
        note_time(&key, s.seen);
        note_time(&key, s.changed);
        match latest.get(&key) {
            Some(have) if have.changed >= s.changed => {}
            _ => {
                latest.insert(key, s.clone());
            }
        }
    }
    for e in &read.events {
        note_time(&(e.machine.clone(), e.session.clone()), e.at);
    }
    for f in &read.forks {
        note_time(&(f.machine.clone(), f.session.clone()), f.made);
    }
    record.batch(|b| {
        for (key, old) in &latest {
            let agent = old.agent.clone().unwrap_or_else(|| "claude".into());
            let intent = match old.state.as_str() {
                "closed" | "closing" => Intent::Closed,
                _ => Intent::Open,
            };
            if let Some(have) = b.find(&agent, &old.machine, &old.session)? {
                if old.changed > have.changed {
                    let before = have.rev;
                    b.mirror(
                        &have.id,
                        intent,
                        old.title.as_deref(),
                        old.grp.as_deref(),
                        old.changed,
                    )?;
                    if b.session(&have.id)?.is_some_and(|s| s.rev != before) {
                        summary.mirrored += 1;
                    }
                }
                continue;
            }
            let born = earliest.get(key).copied().unwrap_or(old.changed).max(0);
            let id = super::uuid7::new(born as u64);
            b.create(
                &NewSession {
                    id: Some(id.clone()),
                    agent: agent.clone(),
                    machine: old.machine.clone(),
                    cwd: old.cwd.clone().unwrap_or_default(),
                    agent_session_id: Some(old.session.clone()),
                    closed: intent == Intent::Closed,
                    title: old.title.clone(),
                    title_by_person: false,
                    grp: old.grp.clone(),
                    forked_from_id: None,
                    forked_at: None,
                },
                By::Migration,
                old.changed.max(born),
            )?;
            summary.made += 1;
            // Its last known state, as a run.
            let terminal = old
                .address
                .as_deref()
                .map(|a| a.rsplit('/').next().unwrap_or(a).to_string())
                .filter(|t| !t.is_empty());
            let ended = match old.state.as_str() {
                "quit" => Some(EndKind::Quit),
                "closed" => Some(EndKind::Closed),
                "lost" => Some(EndKind::Lost),
                _ => None,
            };
            // A live run's terminal, unless another session's live run is in
            // it already (a stale record of a reused terminal).
            let terminal = match (&terminal, ended) {
                (Some(t), None) if b.terminal_taken(&old.machine, t)? => None,
                _ => terminal,
            };
            b.run(
                &NewRun {
                    session_id: id.clone(),
                    machine: old.machine.clone(),
                    terminal_id: terminal,
                    holder_id: old.holder.clone(),
                    helper_key: None,
                    helper_version: None,
                    started_by: StartedBy::Sheepy,
                    started: born,
                    status: None,
                    ended: ended.map(|k| (old.changed, k)),
                },
                By::Migration,
                old.seen.max(born),
            )?;
            summary.runs += 1;
            // Its history, from both files, once.
            let mut seen = std::collections::HashSet::new();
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
                b.event(
                    e.at,
                    Some(&id),
                    &old.machine,
                    "migrated",
                    &json!({"from": e.from, "to": e.to, "why": e.why, "file": e.file}),
                    By::Migration,
                )?;
                summary.events += 1;
            }
        }
        // Forks: both files'; linked where both are here.
        for f in &read.forks {
            let child = find_any(b, &f.machine, &f.session)?;
            let parent = find_any(b, &f.machine, &f.parent)?;
            if let (Some(child), Some(parent)) = (child, parent)
                && child.forked_from_id.is_none()
                && child.id != parent.id
            {
                b.link_fork(&child.id, &parent.id, f.at.as_deref())?;
                summary.forks += 1;
            }
        }
        Ok(())
    })?;
    Ok(summary)
}

fn find_any(
    b: &super::record::Batch,
    machine: &str,
    asid: &str,
) -> Result<Option<super::record::Session>> {
    for agent in ["claude", "codex"] {
        if let Some(s) = b.find(agent, machine, asid)? {
            return Ok(Some(s));
        }
    }
    Ok(None)
}

fn read_file(path: &Path, name: &str) -> rusqlite::Result<Read> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let mut out = Read::default();
    let mut q = conn.prepare(
        "SELECT session, machine, agent, address, cwd, title, grp, state, holder, seen, changed FROM sessions",
    )?;
    out.sessions = q
        .query_map([], |r| {
            Ok(Old {
                session: r.get(0)?,
                machine: r.get(1)?,
                agent: r.get(2)?,
                address: r.get(3)?,
                cwd: r.get(4)?,
                title: r.get(5)?,
                grp: r.get(6)?,
                state: r.get(7)?,
                holder: r.get(8)?,
                seen: r.get(9)?,
                changed: r.get(10)?,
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
    // A file from before forks were kept has no forks table.
    if let Ok(mut q) = conn.prepare("SELECT session, machine, parent, at, made FROM forks") {
        out.forks = q
            .query_map([], |r| {
                Ok(OldFork {
                    session: r.get(0)?,
                    machine: r.get(1)?,
                    parent: r.get(2)?,
                    at: r.get(3)?,
                    made: r.get(4)?,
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
        rows: &[(&str, &str, &str, &str, i64)],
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
        for (session, machine, address, state, changed) in rows {
            conn.execute(
                "INSERT INTO sessions (session, machine, agent, address, cwd, title, grp, state, holder, seen, changed)
                 VALUES (?1, ?2, 'claude', ?3, '/srv/shop', 'A name', 'WIP', ?4, 'h1', ?5, ?5)",
                rusqlite::params![session, machine, address, state, changed],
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

    #[test]
    fn both_files_become_one_record_the_later_change_winning() {
        let dir = tempdir();
        let release = old_file(
            &dir,
            "sheepy.db",
            &[
                ("a1", "", "t1", "open", 100),
                ("b2", "devdesk", "devdesk/t9", "quit", 300),
                ("c3", "", "t3", "lost", 50),
            ],
            &[("c3", "a1", Some("m7"))],
        );
        // Closed in the development build after the release last opened it.
        let dev = old_file(
            &dir,
            "sheepy-dev.db",
            &[
                ("a1", "", "t1", "closed", 200),
                ("b2", "devdesk", "devdesk/t9", "open", 250),
            ],
            &[("c3", "a1", Some("m7"))],
        );
        let before = (
            std::fs::read(&release).unwrap(),
            std::fs::read(&dev).unwrap(),
        );
        let mut r = Record::in_memory("t").unwrap();
        let s = sync(
            &mut r,
            &[release.clone(), dev.clone(), dir.join("missing.db")],
        )
        .unwrap();
        assert_eq!((s.made, s.runs, s.forks, s.files.len()), (3, 3, 1, 2));
        let a1 = r.find("claude", "", "a1").unwrap().unwrap();
        assert_eq!(
            a1.intent,
            Intent::Closed,
            "closed in either after it was last opened stays closed"
        );
        // Its id says when it was first known (the earliest time either file has).
        assert_eq!(crate::sessions::uuid7::time_of(&a1.id), Some(100));
        let b2 = r.find("claude", "devdesk", "b2").unwrap().unwrap();
        assert_eq!(b2.intent, Intent::Open);
        let runs = r.runs().unwrap();
        let run = |id: &str| runs.iter().find(|x| x.session_id == id).unwrap().clone();
        assert_eq!(
            (run(&b2.id).end_kind, run(&b2.id).terminal_id.as_deref()),
            (Some(EndKind::Quit), Some("t9"))
        );
        assert_eq!(
            run(&a1.id).end_kind,
            Some(EndKind::Closed),
            "closed by its later record"
        );
        let c3 = r.find("claude", "", "c3").unwrap().unwrap();
        assert_eq!(run(&c3.id).end_kind, Some(EndKind::Lost));
        assert_eq!(
            (c3.forked_from_id.as_deref(), c3.forked_at.as_deref()),
            (Some(a1.id.as_str()), Some("m7"))
        );
        // History from both files, by migration.
        let ev = r.events(Some(&a1.id), Some("migrated"), 10).unwrap();
        assert_eq!(ev.len(), 2);
        assert!(ev.iter().all(|e| e.by == "migration"));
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
    fn run_again_it_makes_nothing_twice_and_follows_the_windows_latest() {
        let dir = tempdir();
        let release = old_file(&dir, "sheepy.db", &[("a1", "", "t1", "open", 100)], &[]);
        let mut r = Record::in_memory("t").unwrap();
        sync(&mut r, std::slice::from_ref(&release)).unwrap();
        let again = sync(&mut r, std::slice::from_ref(&release)).unwrap();
        assert_eq!(
            (again.made, again.runs, again.events, again.mirrored),
            (0, 0, 0, 0)
        );
        assert_eq!(r.sessions().unwrap().len(), 1);
        // The window closes it.
        let conn = Connection::open(&release).unwrap();
        conn.execute(
            "UPDATE sessions SET state = 'closed', changed = 150, grp = 'Done'",
            [],
        )
        .unwrap();
        drop(conn);
        let third = sync(&mut r, std::slice::from_ref(&release)).unwrap();
        assert_eq!(third.mirrored, 1);
        let a1 = r.find("claude", "", "a1").unwrap().unwrap();
        assert_eq!(
            (a1.intent, a1.grp.as_deref(), a1.rev),
            (Intent::Closed, Some("Done"), 2)
        );
        assert_eq!(
            r.events(Some(&a1.id), Some("mirrored"), 5).unwrap().len(),
            1
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_name_the_person_gave_here_isnt_replaced_by_the_windows() {
        let dir = tempdir();
        let release = old_file(&dir, "sheepy.db", &[("a1", "", "t1", "open", 100)], &[]);
        let mut r = Record::in_memory("t").unwrap();
        sync(&mut r, std::slice::from_ref(&release)).unwrap();
        let a1 = r.find("claude", "", "a1").unwrap().unwrap();
        r.rename(&a1.id, a1.rev, Some("Mine"), true, By::Person, 120)
            .unwrap();
        let conn = Connection::open(&release).unwrap();
        conn.execute("UPDATE sessions SET title = 'Theirs', changed = 500", [])
            .unwrap();
        drop(conn);
        sync(&mut r, std::slice::from_ref(&release)).unwrap();
        assert_eq!(
            r.find("claude", "", "a1")
                .unwrap()
                .unwrap()
                .title
                .as_deref(),
            Some("Mine")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn two_stale_records_in_one_terminal_dont_stop_the_migration() {
        let dir = tempdir();
        let release = old_file(
            &dir,
            "sheepy.db",
            &[("a1", "", "t1", "open", 100), ("b2", "", "t1", "open", 200)],
            &[],
        );
        let mut r = Record::in_memory("t").unwrap();
        let s = sync(&mut r, &[release]).unwrap();
        assert_eq!(s.made, 2);
        let terminals: Vec<Option<String>> = r
            .runs()
            .unwrap()
            .into_iter()
            .map(|x| x.terminal_id)
            .collect();
        assert_eq!(
            terminals
                .iter()
                .filter(|t| t.as_deref() == Some("t1"))
                .count(),
            1
        );
        assert!(terminals.contains(&None));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_unreadable_file_is_said_and_the_other_still_read() {
        let dir = tempdir();
        let release = old_file(&dir, "sheepy.db", &[("a1", "", "t1", "open", 100)], &[]);
        let junk = dir.join("sheepy-dev.db");
        std::fs::write(&junk, b"not a database").unwrap();
        let mut r = Record::in_memory("t").unwrap();
        let s = sync(&mut r, &[release, junk]).unwrap();
        assert_eq!((s.made, s.files.len(), s.unreadable.len()), (1, 1, 1));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
