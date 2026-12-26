//! What Sheepy remembers about sessions, in SQLite (~/.sheepy/sheepy.db;
//! sheepy-dev.db for development builds): each session's last known state,
//! and every change of state with why, so it's always possible to say why a
//! session was or wasn't brought back after a restart.
//!
//! The window decides (src/lib/revive.js); this keeps what it decided.
//! States: open (running), closing (closed in Sheepy, its terminal still
//! ending), closed, quit (ended while its machine's herdr-core kept
//! running), lost (its terminals went with herdr-core or the machine: to
//! reopen). And which sessions are forks of which (never forgotten: a
//! fork names its parent as long as it's around). And how long things
//! took (src/timing.rs), for a month.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

use crate::timing::{KINDS, Summary, Timing, summarize};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS sessions (
  session TEXT PRIMARY KEY,
  machine TEXT NOT NULL DEFAULT '',
  agent   TEXT,
  address TEXT,
  cwd     TEXT,
  title   TEXT,
  grp     TEXT,
  state   TEXT NOT NULL,
  why     TEXT,
  holder  TEXT,
  seen    INTEGER NOT NULL DEFAULT 0,
  changed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY,
  at         INTEGER NOT NULL,
  session    TEXT NOT NULL,
  machine    TEXT NOT NULL DEFAULT '',
  from_state TEXT,
  to_state   TEXT NOT NULL,
  why        TEXT
);
CREATE INDEX IF NOT EXISTS events_session ON events (session, at);
CREATE TABLE IF NOT EXISTS forks (
  session TEXT PRIMARY KEY,
  machine TEXT NOT NULL DEFAULT '',
  parent  TEXT NOT NULL,
  at      TEXT,
  agent   TEXT,
  cwd     TEXT,
  title   TEXT,
  made    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS timings (
  at      INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  machine TEXT NOT NULL DEFAULT '',
  ms      INTEGER NOT NULL,
  steps   TEXT NOT NULL DEFAULT '[]',
  ok      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS timings_at ON timings (at);
"#;

const STATES: [&str; 5] = ["open", "closing", "closed", "quit", "lost"];

/// A session as remembered. `machine`: None for this computer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub session: String,
    pub machine: Option<String>,
    pub agent: Option<String>,
    pub address: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub group: Option<String>,
    pub state: String,
    pub why: Option<String>,
    pub holder: Option<String>,
    #[serde(default)]
    pub seen: i64,
    #[serde(default)]
    pub changed: i64,
}

/// A record written, and the state it had before (an event when it differs).
#[derive(Debug, Clone, Deserialize)]
pub struct Change {
    pub record: Record,
    pub from: Option<String>,
}

/// One change of a session's state.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Event {
    pub at: i64,
    pub session: String,
    pub machine: Option<String>,
    pub from: Option<String>,
    pub to: String,
    pub why: Option<String>,
}

/// A fork: `session`, started from `parent`'s conversation (through `at`,
/// a message's or a turn's id, when from a point in it), in the same folder
/// on the same machine. `title`: the parent's name when it was forked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Fork {
    pub session: String,
    pub machine: Option<String>,
    pub parent: String,
    pub at: Option<String>,
    pub agent: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    #[serde(default)]
    pub made: i64,
}

pub struct Store(pub Mutex<Option<Connection>>);

impl Store {
    /// The store at its usual place; none (and Sheepy remembers nothing) if
    /// it can't be opened.
    pub fn open_default() -> Store {
        Store::open_in(crate::hc::home().as_deref())
    }

    /// The store in `home`'s .sheepy folder; none without a home folder or
    /// when it can't be opened.
    pub fn open_in(home: Option<&std::path::Path>) -> Store {
        let name = if cfg!(debug_assertions) {
            "sheepy-dev.db"
        } else {
            "sheepy.db"
        };
        let conn = home.and_then(|home| {
            let dir = home.join(crate::hc::local_dir_name());
            std::fs::create_dir_all(&dir).ok()?;
            match open(&dir.join(name)) {
                Ok(c) => Some(c),
                Err(e) => {
                    log::error!("couldn't open the session store: {e}");
                    None
                }
            }
        });
        Store(Mutex::new(conn))
    }

    /// The sessions remembered, once what's old at `now` is forgotten: two
    /// weeks unseen and not running; events are kept a month.
    pub fn sessions(&self, now: i64) -> Result<Vec<Record>, String> {
        with(self, |c| {
            let _ = prune(c, now - 14 * DAY_MS, now - 30 * DAY_MS);
            load(c).map_err(|e| e.to_string())
        })
    }

    pub fn apply(&self, changes: &[Change], now: i64) -> Result<(), String> {
        with(self, |c| apply(c, changes, now))
    }

    /// A session's events (every session's without one), newest first: 200
    /// unless `limit` says.
    pub fn events(&self, session: Option<&str>, limit: Option<i64>) -> Result<Vec<Event>, String> {
        with(self, |c| {
            events(c, session, limit.unwrap_or(200)).map_err(|e| e.to_string())
        })
    }

    pub fn forks(&self) -> Result<Vec<Fork>, String> {
        with(self, |c| forks(c).map_err(|e| e.to_string()))
    }

    pub fn add_fork(&self, fork: &Fork, now: i64) -> Result<(), String> {
        with(self, |c| add_fork(c, fork, now))
    }

    /// How long things took over the month before `now`, summed up.
    pub fn timings(&self, now: i64) -> Result<Vec<Summary>, String> {
        with(self, |c| {
            timings(c, now - 30 * DAY_MS)
                .map(|t| summarize(&t))
                .map_err(|e| e.to_string())
        })
    }
}

/// A day, in milliseconds.
const DAY_MS: i64 = 24 * 3600 * 1000;

pub fn open(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(3))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    init(&conn)?;
    Ok(conn)
}

pub fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA)
}

fn machine_key(m: &Option<String>) -> String {
    m.clone().unwrap_or_default()
}

pub fn load(conn: &Connection) -> rusqlite::Result<Vec<Record>> {
    let mut q = conn.prepare(
        "SELECT session, machine, agent, address, cwd, title, grp, state, why, holder, seen, changed
         FROM sessions ORDER BY changed",
    )?;
    let rows = q.query_map([], |r| {
        let machine: String = r.get(1)?;
        Ok(Record {
            session: r.get(0)?,
            machine: (!machine.is_empty()).then_some(machine),
            agent: r.get(2)?,
            address: r.get(3)?,
            cwd: r.get(4)?,
            title: r.get(5)?,
            group: r.get(6)?,
            state: r.get(7)?,
            why: r.get(8)?,
            holder: r.get(9)?,
            seen: r.get(10)?,
            changed: r.get(11)?,
        })
    })?;
    rows.collect()
}

/// Writes the records, all or none; a change of state is kept as an event.
pub fn apply(conn: &mut Connection, changes: &[Change], now: i64) -> Result<(), String> {
    for c in changes {
        if !STATES.contains(&c.record.state.as_str()) {
            return Err(format!("not a session state: {}", c.record.state));
        }
        if c.record.session.trim().is_empty() {
            return Err("a session without its id".into());
        }
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for c in changes {
        let r = &c.record;
        let before: Option<String> = tx
            .query_row(
                "SELECT state FROM sessions WHERE session = ?1",
                [&r.session],
                |x| x.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let moved = before.as_deref() != Some(r.state.as_str());
        tx.execute(
            "INSERT INTO sessions (session, machine, agent, address, cwd, title, grp, state, why, holder, seen, changed)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT (session) DO UPDATE SET machine = ?2, agent = ?3, address = ?4, cwd = ?5, title = ?6,
               grp = ?7, state = ?8, why = ?9, holder = ?10, seen = ?11,
               changed = CASE WHEN state = ?8 THEN changed ELSE ?12 END",
            params![
                r.session,
                machine_key(&r.machine),
                r.agent,
                r.address,
                r.cwd,
                r.title,
                r.group,
                r.state,
                r.why,
                r.holder,
                r.seen,
                if r.changed > 0 { r.changed } else { now },
            ],
        )
        .map_err(|e| e.to_string())?;
        if moved {
            tx.execute(
                "INSERT INTO events (at, session, machine, from_state, to_state, why) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![now, r.session, machine_key(&r.machine), before.or_else(|| c.from.clone()), r.state, r.why],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

pub fn forks(conn: &Connection) -> rusqlite::Result<Vec<Fork>> {
    let mut q = conn.prepare(
        "SELECT session, machine, parent, at, agent, cwd, title, made FROM forks ORDER BY made",
    )?;
    let rows = q.query_map([], |r| {
        let machine: String = r.get(1)?;
        Ok(Fork {
            session: r.get(0)?,
            machine: (!machine.is_empty()).then_some(machine),
            parent: r.get(2)?,
            at: r.get(3)?,
            agent: r.get(4)?,
            cwd: r.get(5)?,
            title: r.get(6)?,
            made: r.get(7)?,
        })
    })?;
    rows.collect()
}

/// Keeps that `f.session` is a fork of `f.parent`. A session is forked once:
/// what's known of it already stays.
pub fn add_fork(conn: &Connection, f: &Fork, now: i64) -> Result<(), String> {
    if f.session.trim().is_empty() || f.parent.trim().is_empty() {
        return Err("a fork without its session or its parent".into());
    }
    if f.session == f.parent {
        return Err("a session isn't a fork of itself".into());
    }
    conn.execute(
        "INSERT INTO forks (session, machine, parent, at, agent, cwd, title, made)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (session) DO NOTHING",
        params![
            f.session,
            machine_key(&f.machine),
            f.parent,
            f.at,
            f.agent,
            f.cwd,
            f.title,
            if f.made > 0 { f.made } else { now },
        ],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Keeps a timing (of a kind in timing::KINDS).
pub fn add_timing(conn: &Connection, t: &Timing) -> Result<(), String> {
    if !KINDS.contains(&t.kind.as_str()) {
        return Err(format!("not a kind of timing: {}", t.kind));
    }
    let steps = serde_json::to_string(&t.steps).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO timings (at, kind, machine, ms, steps, ok) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            t.at,
            t.kind,
            machine_key(&t.machine),
            t.ms as i64,
            steps,
            t.ok
        ],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// The timings since `since` (Unix ms), oldest first.
pub fn timings(conn: &Connection, since: i64) -> rusqlite::Result<Vec<Timing>> {
    let mut q = conn.prepare(
        "SELECT at, kind, machine, ms, steps, ok FROM timings WHERE at >= ?1 ORDER BY at",
    )?;
    let rows = q.query_map([since], |r| {
        let machine: String = r.get(2)?;
        let steps: String = r.get(4)?;
        let ms: i64 = r.get(3)?;
        Ok(Timing {
            at: r.get(0)?,
            kind: r.get(1)?,
            machine: (!machine.is_empty()).then_some(machine),
            ms: ms.max(0) as u64,
            steps: serde_json::from_str(&steps).unwrap_or_default(),
            ok: r.get(5)?,
        })
    })?;
    rows.collect()
}

/// Sessions no longer open and unchanged since `before` are forgotten,
/// and events older than `events_before`.
pub fn prune(conn: &Connection, before: i64, events_before: i64) -> rusqlite::Result<usize> {
    let n = conn.execute(
        "DELETE FROM sessions WHERE state <> 'open' AND state <> 'closing' AND changed < ?1 AND seen < ?1",
        [before],
    )?;
    conn.execute("DELETE FROM events WHERE at < ?1", [events_before])?;
    conn.execute("DELETE FROM timings WHERE at < ?1", [events_before])?;
    Ok(n)
}

/// A session's events, newest first (or every session's, `limit` of them).
pub fn events(
    conn: &Connection,
    session: Option<&str>,
    limit: i64,
) -> rusqlite::Result<Vec<Event>> {
    let mut q = conn.prepare(
        "SELECT at, session, machine, from_state, to_state, why FROM events
         WHERE ?1 IS NULL OR session = ?1 ORDER BY at DESC, id DESC LIMIT ?2",
    )?;
    let rows = q.query_map(params![session, limit], |r| {
        let machine: String = r.get(2)?;
        Ok(Event {
            at: r.get(0)?,
            session: r.get(1)?,
            machine: (!machine.is_empty()).then_some(machine),
            from: r.get(3)?,
            to: r.get(4)?,
            why: r.get(5)?,
        })
    })?;
    rows.collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn with<T>(
    store: &Store,
    f: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = store
        .0
        .lock()
        .map_err(|_| "the session store is unavailable".to_string())?;
    let conn = guard
        .as_mut()
        .ok_or("the session store couldn't be opened")?;
    f(conn)
}

#[tauri::command]
pub fn store_sessions(store: tauri::State<'_, Store>) -> Result<Vec<Record>, String> {
    store.sessions(now_ms())
}

#[tauri::command]
pub fn store_apply(store: tauri::State<'_, Store>, changes: Vec<Change>) -> Result<(), String> {
    store.apply(&changes, now_ms())
}

#[tauri::command]
pub fn store_events(
    store: tauri::State<'_, Store>,
    session: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<Event>, String> {
    store.events(session.as_deref(), limit)
}

#[tauri::command]
pub fn store_forks(store: tauri::State<'_, Store>) -> Result<Vec<Fork>, String> {
    store.forks()
}

#[tauri::command]
pub fn store_fork(store: tauri::State<'_, Store>, fork: Fork) -> Result<(), String> {
    store.add_fork(&fork, now_ms())
}

/// Keeps a timing, if the store is there (nothing is lost but the timing
/// when it isn't).
pub fn keep_timing(store: &Store, t: &Timing) {
    if let Err(e) = with(store, |c| add_timing(c, t)) {
        log::debug!("couldn't keep a timing: {e}");
    }
}

pub fn now() -> i64 {
    now_ms()
}

/// How long things took over the last month, summed up.
#[tauri::command]
pub fn store_timings(store: tauri::State<'_, Store>) -> Result<Vec<Summary>, String> {
    store.timings(now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fork(session: &str, parent: &str) -> Fork {
        Fork {
            session: session.into(),
            machine: Some("devdesk".into()),
            parent: parent.into(),
            at: Some("a1".into()),
            agent: Some("claude".into()),
            cwd: Some("/srv/shop".into()),
            title: Some("Brie Otter".into()),
            made: 0,
        }
    }

    #[test]
    fn a_fork_names_its_parent_and_keeps_what_was_first_known() {
        let c = mem();
        add_fork(&c, &fork("f1", "p1"), 10).unwrap();
        let mut again = fork("f1", "p2");
        again.title = None;
        add_fork(&c, &again, 20).unwrap();
        let mut local = fork("f2", "f1");
        local.machine = None;
        local.at = None;
        add_fork(&c, &local, 30).unwrap();
        let got = forks(&c).unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].parent, "p1", "a session is forked once");
        assert_eq!(got[0].title.as_deref(), Some("Brie Otter"));
        assert_eq!(got[0].made, 10);
        assert_eq!(got[1].machine, None, "this computer is no machine");
        assert_eq!(got[1].at, None, "a fork of all of it");
    }

    #[test]
    fn a_fork_needs_its_session_and_another_parent() {
        let c = mem();
        assert!(add_fork(&c, &fork("", "p1"), 1).is_err());
        assert!(add_fork(&c, &fork("f1", " "), 1).is_err());
        assert!(add_fork(&c, &fork("f1", "f1"), 1).is_err());
        assert!(forks(&c).unwrap().is_empty());
    }

    #[test]
    fn forks_outlive_pruning() {
        let c = mem();
        add_fork(&c, &fork("f1", "p1"), 1).unwrap();
        prune(&c, i64::MAX, i64::MAX).unwrap();
        assert_eq!(forks(&c).unwrap().len(), 1);
    }

    fn rec(session: &str, state: &str) -> Record {
        Record {
            session: session.into(),
            machine: Some("devdesk".into()),
            agent: Some("claude".into()),
            address: Some("devdesk/t1".into()),
            cwd: Some("/srv/shop".into()),
            title: Some("Brie Otter".into()),
            group: None,
            state: state.into(),
            why: None,
            holder: Some("h1".into()),
            seen: 10,
            changed: 0,
        }
    }

    fn mem() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        c
    }

    #[test]
    fn records_come_back_as_written_and_a_change_of_state_is_an_event() {
        let mut c = mem();
        apply(
            &mut c,
            &[Change {
                record: rec("s1", "open"),
                from: None,
            }],
            100,
        )
        .unwrap();
        let mut later = rec("s1", "open");
        later.address = Some("devdesk/t9".into());
        apply(
            &mut c,
            &[Change {
                record: later,
                from: Some("open".into()),
            }],
            200,
        )
        .unwrap();
        let mut gone = rec("s1", "quit");
        gone.address = Some("devdesk/t9".into());
        gone.why = Some("ended while herdr-core kept running".into());
        apply(
            &mut c,
            &[Change {
                record: gone,
                from: Some("open".into()),
            }],
            300,
        )
        .unwrap();
        let got = load(&c).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].state, "quit");
        assert_eq!(got[0].address.as_deref(), Some("devdesk/t9"));
        assert_eq!(got[0].changed, 300, "when its state last changed");
        let ev = events(&c, Some("s1"), 10).unwrap();
        assert_eq!(ev.len(), 2, "the address change isn't a change of state");
        assert_eq!(
            (ev[0].from.as_deref(), ev[0].to.as_str()),
            (Some("open"), "quit")
        );
        assert_eq!(
            ev[0].why.as_deref(),
            Some("ended while herdr-core kept running")
        );
        assert_eq!((ev[1].from.as_deref(), ev[1].to.as_str()), (None, "open"));
    }

    #[test]
    fn this_computer_is_no_machine() {
        let mut c = mem();
        let mut r = rec("s1", "open");
        r.machine = None;
        apply(
            &mut c,
            &[Change {
                record: r,
                from: None,
            }],
            1,
        )
        .unwrap();
        assert_eq!(load(&c).unwrap()[0].machine, None);
        assert_eq!(events(&c, None, 5).unwrap()[0].machine, None);
    }

    #[test]
    fn nothing_is_written_when_one_change_is_wrong() {
        let mut c = mem();
        let bad = [
            Change {
                record: rec("s1", "open"),
                from: None,
            },
            Change {
                record: rec("s2", "vanished"),
                from: None,
            },
        ];
        assert!(apply(&mut c, &bad, 1).is_err());
        assert!(load(&c).unwrap().is_empty());
        assert!(
            apply(
                &mut c,
                &[Change {
                    record: rec(" ", "open"),
                    from: None
                }],
                1
            )
            .is_err()
        );
    }

    #[test]
    fn old_ended_sessions_are_pruned_but_never_open_ones() {
        let mut c = mem();
        apply(
            &mut c,
            &[
                Change {
                    record: rec("old-quit", "quit"),
                    from: None,
                },
                Change {
                    record: rec("old-open", "open"),
                    from: None,
                },
                Change {
                    record: rec("new-lost", "lost"),
                    from: None,
                },
            ],
            50,
        )
        .unwrap();
        c.execute(
            "UPDATE sessions SET changed = 5, seen = 5 WHERE session <> 'new-lost'",
            [],
        )
        .unwrap();
        assert_eq!(prune(&c, 20, 0).unwrap(), 1);
        let left: Vec<String> = load(&c).unwrap().into_iter().map(|r| r.session).collect();
        assert_eq!(left, vec!["old-open".to_string(), "new-lost".to_string()]);
        prune(&c, 0, 1000).unwrap();
        assert!(events(&c, None, 10).unwrap().is_empty(), "old events go");
    }

    #[test]
    fn a_store_on_disk_keeps_what_was_written() {
        let dir = crate::hc::fake::Folder::new();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");
        let _ = std::fs::remove_file(&path);
        {
            let mut c = open(&path).unwrap();
            apply(
                &mut c,
                &[Change {
                    record: rec("s1", "lost"),
                    from: None,
                }],
                1,
            )
            .unwrap();
        }
        let c = open(&path).unwrap();
        assert_eq!(load(&c).unwrap()[0].state, "lost");
    }

    fn in_memory() -> Store {
        Store(Mutex::new(Some(mem())))
    }

    /// The database's name in a development build (the tests' kind).
    const DEV_DB: &str = "sheepy-dev.db";

    #[test]
    fn the_store_is_kept_in_the_homes_sheepy_folder_and_found_again() {
        let home = crate::hc::fake::Home::new();
        let store = Store::open_default();
        store
            .apply(
                &[Change {
                    record: rec("s1", "open"),
                    from: None,
                }],
                100,
            )
            .unwrap();
        let names: Vec<String> = std::fs::read_dir(home.join(".sheepy"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".db"))
            .collect();
        assert_eq!(names, [DEV_DB]);
        drop(store);
        let again = Store::open_default();
        let mut want = rec("s1", "open");
        want.changed = 100;
        assert_eq!(again.sessions(200).unwrap(), vec![want]);
    }

    #[test]
    fn without_a_store_nothing_is_remembered_and_each_call_says_so() {
        let home = crate::hc::fake::Folder::new();
        // A home that's a file, and a database that's a folder: no store.
        std::fs::write(home.join("file"), "").unwrap();
        std::fs::create_dir_all(home.join("db/.sheepy").join(DEV_DB)).unwrap();
        for store in [
            Store::open_in(None),
            Store::open_in(Some(&home.join("file"))),
            Store::open_in(Some(&home.join("db"))),
        ] {
            assert!(store.0.lock().unwrap().is_none());
            let no = "the session store couldn't be opened".to_string();
            assert_eq!(store.sessions(1), Err(no.clone()));
            assert_eq!(store.apply(&[], 1), Err(no.clone()));
            assert_eq!(store.events(None, None), Err(no.clone()));
            assert_eq!(store.forks(), Err(no.clone()));
            assert_eq!(store.add_fork(&fork("f1", "p1"), 1), Err(no.clone()));
            assert_eq!(store.timings(1), Err(no));
            // A timing is only lost.
            keep_timing(&store, &timing("new", None, 1, 5, true));
        }
    }

    #[test]
    fn a_store_whose_lock_was_poisoned_is_unavailable() {
        let store = in_memory();
        std::thread::scope(|s| {
            let _ = s
                .spawn(|| {
                    let _held = store.0.lock().unwrap();
                    panic!("a panic while holding the store");
                })
                .join();
        });
        assert_eq!(
            store.forks(),
            Err("the session store is unavailable".to_string())
        );
    }

    #[test]
    fn listing_sessions_forgets_the_old_ended_ones_first() {
        let store = in_memory();
        let now = 100 * DAY_MS;
        let mut old = rec("old-quit", "quit");
        old.seen = now - 15 * DAY_MS;
        old.changed = now - 15 * DAY_MS;
        let mut recent = rec("recent-quit", "quit");
        recent.seen = now - 13 * DAY_MS;
        recent.changed = now - 13 * DAY_MS;
        let mut running = rec("old-open", "open");
        running.seen = now - 20 * DAY_MS;
        running.changed = now - 20 * DAY_MS;
        let changes: Vec<Change> = [old, recent.clone(), running.clone()]
            .into_iter()
            .map(|record| Change { record, from: None })
            .collect();
        store.apply(&changes, now - 40 * DAY_MS).unwrap();
        // Ordered by when their state last changed.
        assert_eq!(store.sessions(now).unwrap(), vec![running, recent]);
        assert_eq!(
            store.events(None, None).unwrap(),
            Vec::<Event>::new(),
            "events older than a month go"
        );
    }

    #[test]
    fn events_forks_and_timings_through_the_store() {
        let store = in_memory();
        for (n, state) in ["open", "quit", "lost"].into_iter().enumerate() {
            store
                .apply(
                    &[Change {
                        record: rec("s1", state),
                        from: None,
                    }],
                    10 + n as i64,
                )
                .unwrap();
        }
        let event = |at: i64, from: Option<&str>, to: &str| Event {
            at,
            session: "s1".into(),
            machine: Some("devdesk".into()),
            from: from.map(String::from),
            to: to.into(),
            why: None,
        };
        assert_eq!(
            store.events(Some("s1"), None).unwrap(),
            vec![
                event(12, Some("quit"), "lost"),
                event(11, Some("open"), "quit"),
                event(10, None, "open")
            ]
        );
        assert_eq!(
            store.events(None, Some(1)).unwrap(),
            vec![event(12, Some("quit"), "lost")]
        );
        assert_eq!(store.events(Some("s2"), None).unwrap(), vec![]);

        store.add_fork(&fork("f1", "s1"), 77).unwrap();
        let mut made = fork("f1", "s1");
        made.made = 77;
        assert_eq!(store.forks().unwrap(), vec![made]);

        let now = 100 * DAY_MS;
        keep_timing(&store, &timing("new", None, now - 31 * DAY_MS, 9000, true));
        keep_timing(&store, &timing("new", None, now - 1000, 3000, true));
        keep_timing(&store, &timing("new", None, now - 500, 20000, false));
        assert_eq!(
            store.timings(now).unwrap(),
            vec![Summary {
                kind: "new".into(),
                machine: None,
                count: 2,
                failed: 1,
                p50: 3000,
                p90: 3000,
                max: 3000,
                last: now - 500,
                steps: vec![("start".into(), 100), ("ready".into(), 2900)],
            }],
            "the last month's, the older one left out"
        );
    }

    fn timing(kind: &str, machine: Option<&str>, at: i64, ms: u64, ok: bool) -> Timing {
        Timing {
            at,
            kind: kind.into(),
            machine: machine.map(String::from),
            ms,
            steps: vec![
                ("start".into(), 100),
                ("ready".into(), ms.saturating_sub(100)),
            ],
            ok,
        }
    }

    #[test]
    fn timings_are_kept_with_their_steps_and_read_back_since_a_time() {
        let c = mem();
        add_timing(&c, &timing("new", None, 10, 3000, true)).unwrap();
        add_timing(&c, &timing("new", Some("devdesk"), 20, 1600, true)).unwrap();
        add_timing(&c, &timing("fork", None, 30, 20000, false)).unwrap();
        let all = timings(&c, 0).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].machine, None, "this computer: no machine");
        assert_eq!(all[1].machine.as_deref(), Some("devdesk"));
        assert_eq!(
            all[0].steps,
            vec![("start".to_string(), 100), ("ready".to_string(), 2900)]
        );
        assert!(!all[2].ok);
        let later: Vec<i64> = timings(&c, 20).unwrap().iter().map(|t| t.at).collect();
        assert_eq!(later, vec![20, 30]);
    }

    #[test]
    fn a_timing_of_no_known_kind_is_refused() {
        let c = mem();
        assert!(add_timing(&c, &timing("teleport", None, 1, 5, true)).is_err());
        assert!(add_timing(&c, &timing("", None, 1, 5, true)).is_err());
        assert!(timings(&c, 0).unwrap().is_empty());
    }

    #[test]
    fn steps_that_dont_read_are_none_and_old_timings_go_with_old_events() {
        let c = mem();
        c.execute(
            "INSERT INTO timings (at, kind, machine, ms, steps, ok) VALUES (5, 'open', '', 40, 'not json', 1)",
            [],
        )
        .unwrap();
        add_timing(&c, &timing("open", None, 2000, 40, true)).unwrap();
        assert!(timings(&c, 0).unwrap()[0].steps.is_empty());
        prune(&c, 0, 1000).unwrap();
        let left: Vec<i64> = timings(&c, 0).unwrap().iter().map(|t| t.at).collect();
        assert_eq!(left, vec![2000]);
    }
}
