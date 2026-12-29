//! What Sheepy keeps of its sessions (docs/design/sessions.md, "What
//! Sheepy keeps"): only what herdr-core can't. A session with a terminal,
//! live or finished, is that terminal and its labels (view.rs); herdr-core
//! keeps a finished one a day at most, so this keeps
//!
//!   - `archive`: one row per conversation that has no terminal any more,
//!     closed by the person or ended, written when its end is final, so
//!     Resume and Reopen work after herdr-core forgets it. A session is
//!     known across its terminals by its agent's own conversation id
//!     (machine, agent, agent_session_id): Sheepy has no ids of its own;
//!   - `forks`: which conversation was forked from which, and through
//!     what point: written once when the fork is made, never changed, so
//!     it outlives every terminal (the `sheepy.forked_from` label is only
//!     its mirror on a live terminal; where they differ, this wins);
//!   - `extras`: typed values kept per conversation (a pin, a note, a
//!     setting), for what's added later without a migration each time;
//!   - `session` in `actions` and `events`: that conversation id, or
//!     the terminal's address while it has none yet;
//!   - `actions`: a journal of the actions that take more than one step
//!     (the person's close, reopen, move to the chat and move to a
//!     terminal; the reconciler's helper move, start again, second copy
//!     stopped, end then archive, and herdr-core update: act.rs names each
//!     kind), so one left part way is finished;
//!   - `events`: what happened, for "why";
//!   - `reconciler`: which Sheepy acts on its own, and its heartbeat.
//!
//! Every write is one transaction, `synchronous=FULL` in WAL mode, so a
//! write that returned is on disk. A copy is kept each day (`backup`, the
//! last `KEEP_BACKUPS`); a file that fails SQLite's checks on opening is
//! set aside and the newest good copy put in its place.

use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// The schema's version (`PRAGMA user_version`).
pub const VERSION: i64 = 2;

/// How many daily copies are kept.
pub const KEEP_BACKUPS: usize = 7;
/// How old the newest copy may be before another is made.
pub const BACKUP_EVERY_MS: i64 = 24 * 3600 * 1000;
/// How long the record keeps an event (`Record::trim`); the event log keeps
/// every one (`Record::log_events`).
pub const KEEP_EVENTS_MS: i64 = 30 * 24 * 3600 * 1000;
/// Events the record reads however old they are: kept. `migrated_files`
/// says today's files were taken in for the last time (migrate.rs `DONE`).
pub const KEPT_EVENTS: [&str; 1] = ["migrated_files"];

pub const SCHEMA: &str = r#"
CREATE TABLE archive (
  machine          TEXT NOT NULL,
  agent            TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  title            TEXT,
  grp              TEXT,
  closed           INTEGER NOT NULL CHECK (closed IN (0, 1)),
  why              TEXT NOT NULL,
  ended            INTEGER NOT NULL,
  PRIMARY KEY (machine, agent, agent_session_id)
);

CREATE TABLE forks (
  machine          TEXT NOT NULL,
  agent            TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  parent           TEXT NOT NULL,
  at               TEXT,
  made             INTEGER NOT NULL,
  PRIMARY KEY (machine, agent, agent_session_id),
  CHECK (parent <> agent_session_id)
);

CREATE TABLE extras (
  machine          TEXT NOT NULL,
  agent            TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  key              TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  kind             TEXT NOT NULL CHECK (kind IN ('text', 'int', 'bool', 'json')),
  value            TEXT NOT NULL CHECK (
    (kind = 'text') OR
    (kind = 'int' AND CAST(value AS INTEGER) || '' = value) OR
    (kind = 'bool' AND value IN ('0', '1')) OR
    (kind = 'json' AND json_valid(value))),
  changed          INTEGER NOT NULL,
  PRIMARY KEY (machine, agent, agent_session_id, key)
);

CREATE TABLE actions (
  id          INTEGER PRIMARY KEY,
  session     TEXT,
  machine     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('running', 'waiting')),
  step        TEXT,
  detail      TEXT NOT NULL DEFAULT '{}',
  attempts    INTEGER NOT NULL DEFAULT 0,
  retry_at    INTEGER,
  error       TEXT,
  started     INTEGER NOT NULL
);
CREATE UNIQUE INDEX actions_one_per_session ON actions (machine, session) WHERE session IS NOT NULL;

CREATE TABLE reconciler (
  one    INTEGER PRIMARY KEY CHECK (one = 1),
  app    TEXT NOT NULL,
  pid    INTEGER NOT NULL,
  since  INTEGER NOT NULL,
  beat   INTEGER NOT NULL
);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  at          INTEGER NOT NULL,
  session     TEXT,
  machine     TEXT NOT NULL,
  what        TEXT NOT NULL,
  detail      TEXT,
  by          TEXT NOT NULL CHECK (by IN ('person', 'observer', 'reconciler', 'migration')),
  app         TEXT NOT NULL
);
CREATE INDEX events_session ON events (session, at);
CREATE INDEX events_what ON events (what, at);
"#;

#[derive(Debug, PartialEq)]
pub enum Error {
    /// A newer Sheepy's file, opened to read only.
    ReadOnly,
    /// No such row.
    Missing,
    Db(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::ReadOnly => write!(f, "a newer Sheepy's record: update Sheepy to change it"),
            Error::Missing => write!(f, "not in the record"),
            Error::Db(e) => write!(f, "{e}"),
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Error {
        Error::Db(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum By {
    Person,
    Reconciler,
    Migration,
}

impl By {
    pub fn as_str(self) -> &'static str {
        match self {
            By::Person => "person",
            By::Reconciler => "reconciler",
            By::Migration => "migration",
        }
    }
}

/// A session with no terminal any more.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct Archived {
    /// `""`: this computer.
    pub machine: String,
    pub agent: String,
    /// The agent's own id for the conversation (never shown).
    pub agent_session_id: String,
    pub cwd: String,
    pub title: Option<String>,
    pub grp: Option<String>,
    /// Closed by the person (else it ended).
    pub closed: bool,
    /// How it ended, in words (herdr-core's reason, or "closed in Sheepy").
    pub why: String,
    pub ended: i64,
}

/// A fork: conversation `agent_session_id` was forked from `parent`
/// (through point `at`; None: all of it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct Fork {
    pub machine: String,
    pub agent: String,
    pub agent_session_id: String,
    pub parent: String,
    pub at: Option<String>,
    pub made: i64,
}

/// A value kept for a conversation (`extras`), of its kind: the room the
/// plan keeps for per-conversation features (decision 17 allows it as the
/// model's table; nothing outside tests writes one yet).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum Extra {
    Text(String),
    Int(i64),
    Bool(bool),
    Json(Value),
}

#[cfg_attr(not(test), allow(dead_code))]
impl Extra {
    fn stored(&self) -> (&'static str, String) {
        match self {
            Extra::Text(s) => ("text", s.clone()),
            Extra::Int(n) => ("int", n.to_string()),
            Extra::Bool(b) => ("bool", if *b { "1" } else { "0" }.into()),
            Extra::Json(v) => ("json", v.to_string()),
        }
    }
    fn read(kind: &str, v: &str) -> Option<Extra> {
        Some(match kind {
            "text" => Extra::Text(v.into()),
            "int" => Extra::Int(v.parse().ok()?),
            "bool" => Extra::Bool(v == "1"),
            "json" => Extra::Json(serde_json::from_str(v).ok()?),
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Action {
    pub id: i64,
    /// Its conversation id, or its terminal's address.
    pub session: Option<String>,
    pub machine: String,
    pub kind: String,
    pub state: String,
    /// The last step done (a close: `killed`, `archived`).
    pub step: Option<String>,
    /// What it needs to be finished by another Sheepy (the session's
    /// labels, its address).
    pub detail: Value,
    pub attempts: i64,
    pub retry_at: Option<i64>,
    pub error: Option<String>,
    pub started: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Event {
    pub id: i64,
    pub at: i64,
    pub session: Option<String>,
    pub machine: String,
    pub what: String,
    pub detail: Value,
    pub by: String,
    pub app: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Beat {
    pub app: String,
    pub pid: i64,
    pub since: i64,
    pub beat: i64,
}

pub struct Record {
    conn: Connection,
    /// Opened to read only: a newer Sheepy's schema.
    pub read_only: bool,
    app: String,
    /// What opening it did besides (a copy put back): for the log.
    pub restored: Option<String>,
    /// Where every event is written too, as it's recorded (`events_dir`):
    /// None for a record only read, or in memory.
    log: Option<PathBuf>,
}

impl Record {
    /// The record at `path` (made when it isn't there), as Sheepy `app`
    /// writes it. A newer schema than this one knows is opened to read
    /// only. A file that fails its checks is set aside (`.broken-<ms>`)
    /// and the newest copy in `backups/` beside it that passes them put in
    /// its place; with none, it's refused.
    pub fn open(path: &Path, app: &str) -> Result<Record> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| Error::Db(e.to_string()))?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        // A file that isn't a database can't say its version: it fails its
        // checks below.
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0);
        if version > VERSION {
            drop(conn);
            let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.busy_timeout(std::time::Duration::from_secs(5))?;
            return Ok(Record {
                conn,
                read_only: true,
                app: app.into(),
                restored: None,
                log: None,
            });
        }
        let checked_here = checked_once()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(path);
        let check = if checked_here {
            Ok(Ok(()))
        } else {
            checked(&conn)
        };
        // The check couldn't run (the file busy, an I/O error, no memory):
        // that says nothing of the file, so it's left as it is.
        let check =
            check.map_err(|e| Error::Db(format!("{} couldn't be checked: {e}", path.display())))?;
        if let Err(problem) = check {
            drop(conn);
            let aside = path.with_extension(format!("db.broken-{}", now_ms()));
            let _ = std::fs::rename(path, &aside);
            // Its log goes with it: never beside the copy put back, whose
            // pages it isn't, and kept, as it may hold changes.
            for x in ["-wal", "-shm"] {
                let _ = std::fs::rename(with_suffix(path, x), with_suffix(&aside, x));
            }
            let Some(good) = newest_good_backup(&backups_dir(path)) else {
                return Err(Error::Db(format!(
                    "{} failed its check ({problem}) and no copy passes it; it's at {}",
                    path.display(),
                    aside.display()
                )));
            };
            std::fs::copy(&good, path).map_err(|e| Error::Db(e.to_string()))?;
            let mut r = Record::open(path, app)?;
            let note = format!(
                "{} failed its check ({problem}): put back from {}; the broken file is at {}",
                path.display(),
                good.display(),
                aside.display()
            );
            r.note(
                None,
                "",
                "restored",
                &json!({"why": note}),
                By::Reconciler,
                now_ms(),
            )?;
            r.restored = Some(note);
            return Ok(r);
        }
        let mut r = Record::ready(conn, app)?;
        r.log = Some(events_dir(path));
        // What's in it and not in the event log yet (all of it, the first
        // time): written there before anything else happens.
        r.log_events();
        checked_once()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(path.to_path_buf());
        Ok(r)
    }

    /// The record at `path` to read only, as it is: nothing made, checked
    /// or put back (the reconciler's `open` does those). For the window,
    /// which reads it often, beside the Sheepy that writes it.
    pub fn reader(path: &Path) -> Result<Record> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        Ok(Record {
            conn,
            read_only: true,
            app: String::new(),
            restored: None,
            log: None,
        })
    }

    /// Runs `sql` on the record's own connection (tests that break it).
    #[cfg(test)]
    pub(crate) fn exec(&self, sql: &str) {
        self.conn.execute_batch(sql).unwrap();
    }

    /// A record in memory (tests; trying things out).
    #[cfg(test)]
    pub fn in_memory(app: &str) -> Result<Record> {
        Record::ready(Connection::open_in_memory()?, app)
    }

    fn ready(conn: Connection, app: &str) -> Result<Record> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        // Every commit waits for the disk, WAL or not: a write that
        // returned survives a power cut.
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        match version {
            0 => conn.execute_batch(&format!(
                "BEGIN; {SCHEMA} PRAGMA user_version = {VERSION}; COMMIT;"
            ))?,
            1 => migrate_v1(&conn, app)?,
            _ => {}
        }
        Ok(Record {
            conn,
            read_only: false,
            app: app.into(),
            restored: None,
            log: None,
        })
    }

    /// SQLite's `synchronous` setting now (2: FULL).
    #[cfg(test)]
    pub fn synchronous(&self) -> Result<i64> {
        Ok(self
            .conn
            .query_row("PRAGMA synchronous", [], |r| r.get(0))?)
    }

    fn tx<T>(&mut self, f: impl FnOnce(&Transaction, &str) -> Result<T>) -> Result<T> {
        if self.read_only {
            return Err(Error::ReadOnly);
        }
        let app = self.app.clone();
        // Written at once: two Sheepys (or a Sheepy's loops) that read then
        // write never meet half way, which a deferred one can't wait out.
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let out = f(&tx, &app)?;
        tx.commit()?;
        self.log_events();
        Ok(out)
    }

    /// Writes every event recorded since the event log's last one to it
    /// (`<folder>/events/<year>-<month>.jsonl`, a JSON line each, by the
    /// month it happened in), so the whole timeline can be read again from
    /// those files once the record has let old events go (`trim`). Under
    /// the log's own lock, so two Sheepys (or a Sheepy and
    /// `sheepy-sessions`) never write the same event twice; after the
    /// event's commit, so an event rolled back is never in it. A failure
    /// is logged and tried again with the next event: nothing is trimmed
    /// until it's written (`logged`).
    fn log_events(&self) {
        let Some(dir) = &self.log else { return };
        if let Err(e) = self.log_events_to(dir) {
            log::warn!("the event log in {}: {e}", dir.display());
        }
    }

    fn log_events_to(&self, dir: &Path) -> std::io::Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(dir)?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join(".lock"))?;
        lock.lock()?;
        let from = logged(dir);
        let io = |e: rusqlite::Error| std::io::Error::other(e.to_string());
        let mut q = self
            .conn
            .prepare(
                "SELECT id, at, session, machine, what, detail, by, app FROM events
                 WHERE id > ?1 ORDER BY id",
            )
            .map_err(io)?;
        let rows = q
            .query_map([from], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    json!({
                        "id": r.get::<_, i64>(0)?,
                        "at": r.get::<_, i64>(1)?,
                        "session": r.get::<_, Option<String>>(2)?,
                        "machine": r.get::<_, String>(3)?,
                        "what": r.get::<_, String>(4)?,
                        "detail": serde_json::from_str::<Value>(&r.get::<_, String>(5)?)
                            .unwrap_or(Value::Null),
                        "by": r.get::<_, String>(6)?,
                        "app": r.get::<_, String>(7)?,
                    }),
                ))
            })
            .map_err(io)?;
        let mut last = from;
        let mut files: std::collections::BTreeMap<String, std::fs::File> = Default::default();
        for row in rows {
            let (id, at, line) = row.map_err(io)?;
            let name = format!("{}.jsonl", year_month(at));
            let f = match files.entry(name) {
                std::collections::btree_map::Entry::Occupied(f) => f.into_mut(),
                std::collections::btree_map::Entry::Vacant(v) => {
                    let path = dir.join(v.key());
                    v.insert(
                        std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(path)?,
                    )
                }
            };
            writeln!(f, "{line}")?;
            last = id;
        }
        if last == from {
            return Ok(());
        }
        for f in files.values() {
            f.sync_all()?;
        }
        // Then how far it got: written whole, so it's never half a number.
        // Stopped between the two, the next one writes those events again
        // (each line has its id: read them once each).
        let tmp = dir.join(".logged");
        std::fs::write(&tmp, last.to_string())?;
        std::fs::rename(&tmp, dir.join("logged"))?;
        Ok(())
    }

    /// Lets go of the events older than `KEEP_EVENTS_MS` at `now` that are
    /// in the event log already (`log_events`), but for the ones the record
    /// still reads however old (`KEPT_EVENTS`). How many went. A record
    /// without an event log keeps all of them.
    pub fn trim(&mut self, now: i64) -> Result<usize> {
        let Some(dir) = self.log.clone() else {
            return Ok(0);
        };
        self.log_events();
        let upto = logged(&dir);
        let kept = KEPT_EVENTS
            .iter()
            .map(|w| format!("'{w}'"))
            .collect::<Vec<_>>()
            .join(", ");
        self.tx(|tx, _| {
            Ok(tx.execute(
                &format!("DELETE FROM events WHERE at < ?1 AND id <= ?2 AND what NOT IN ({kept})"),
                params![now - KEEP_EVENTS_MS, upto],
            )?)
        })
    }

    /// Conversation `a` has no terminal any more: archived, replacing the
    /// row it had.
    pub fn archive_put(&mut self, a: &Archived, by: By, now: i64) -> Result<()> {
        self.archive_put_with(a, by, now, &[])
    }

    /// `archive_put`, and `history` (what, detail, when) written under the
    /// conversation in the same transaction: both, or neither.
    pub fn archive_put_with(
        &mut self,
        a: &Archived,
        by: By,
        now: i64,
        history: &[(&str, Value, i64)],
    ) -> Result<()> {
        self.tx(|tx, app| {
            for (what, detail, at) in history {
                event_in(
                    tx,
                    app,
                    *at,
                    Some(&a.agent_session_id),
                    &a.machine,
                    what,
                    detail,
                    by,
                )?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO archive (machine, agent, agent_session_id, cwd, title, grp,
                   closed, why, ended)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    a.machine,
                    a.agent,
                    a.agent_session_id,
                    a.cwd,
                    a.title,
                    a.grp,
                    a.closed,
                    a.why,
                    a.ended
                ],
            )?;
            event_in(
                tx,
                app,
                now,
                Some(&a.agent_session_id),
                &a.machine,
                "archived",
                &json!({"agent": a.agent, "closed": a.closed, "why": a.why}),
                by,
            )
        })
    }

    /// Conversation `asid` of `agent` on `machine` runs again: out of the
    /// archive. Whether it was there.
    pub fn archive_remove(
        &mut self,
        machine: &str,
        agent: &str,
        asid: &str,
        why: &str,
        by: By,
        now: i64,
    ) -> Result<bool> {
        self.tx(|tx, app| {
            let n = tx.execute(
                "DELETE FROM archive WHERE machine = ?1 AND agent = ?2 AND agent_session_id = ?3",
                params![machine, agent, asid],
            )?;
            if n > 0 {
                event_in(
                    tx,
                    app,
                    now,
                    Some(asid),
                    machine,
                    "unarchived",
                    &json!({"agent": agent, "why": why}),
                    by,
                )?;
            }
            Ok(n > 0)
        })
    }

    pub fn archived(&self) -> Result<Vec<Archived>> {
        let mut q = self.conn.prepare(&format!(
            "SELECT {ARCHIVE_COLS} FROM archive ORDER BY ended DESC, machine, agent, agent_session_id"
        ))?;
        Ok(q.query_map([], archive_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// The archived conversation `asid` of `agent` on `machine`.
    pub fn archived_conversation(
        &self,
        machine: &str,
        agent: &str,
        asid: &str,
    ) -> Result<Option<Archived>> {
        Ok(self
            .conn
            .query_row(
                &format!(
                    "SELECT {ARCHIVE_COLS} FROM archive WHERE machine = ?1 AND agent = ?2 AND agent_session_id = ?3"
                ),
                params![machine, agent, asid],
                archive_row,
            )
            .optional()?)
    }

    /// Conversation `f.agent_session_id` was forked from `f.parent`:
    /// written once. A second write of the same link is nothing; one that
    /// says another parent is refused (a link never changes).
    pub fn fork_put(&mut self, f: &Fork, by: By, now: i64) -> Result<()> {
        self.tx(|tx, app| {
            let before: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT parent, at FROM forks WHERE machine = ?1 AND agent = ?2 AND agent_session_id = ?3",
                    params![f.machine, f.agent, f.agent_session_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            match before {
                Some((p, at)) if p == f.parent && at == f.at => return Ok(()),
                Some(_) => return Err(Error::Db("a fork's parent never changes".into())),
                None => {}
            }
            tx.execute(
                "INSERT INTO forks (machine, agent, agent_session_id, parent, at, made) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![f.machine, f.agent, f.agent_session_id, f.parent, f.at, now],
            )?;
            event_in(
                tx,
                app,
                now,
                Some(&f.agent_session_id),
                &f.machine,
                "forked",
                &json!({"agent": f.agent, "parent": f.parent, "at": f.at}),
                by,
            )
        })
    }

    pub fn forks(&self) -> Result<Vec<Fork>> {
        let mut q = self.conn.prepare(
            "SELECT machine, agent, agent_session_id, parent, at, made FROM forks ORDER BY made, agent_session_id",
        )?;
        Ok(q.query_map([], |r| {
            Ok(Fork {
                machine: r.get(0)?,
                agent: r.get(1)?,
                agent_session_id: r.get(2)?,
                parent: r.get(3)?,
                at: r.get(4)?,
                made: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
    }

    /// Sets `key` of a conversation to `value` (None: removes it). The
    /// file checks the value is of its kind.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn extra_set(
        &mut self,
        (machine, agent, asid): (&str, &str, &str),
        key: &str,
        value: Option<&Extra>,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, _| {
            match value {
                None => tx.execute(
                    "DELETE FROM extras WHERE machine = ?1 AND agent = ?2 AND agent_session_id = ?3 AND key = ?4",
                    params![machine, agent, asid, key],
                )?,
                Some(v) => {
                    let (kind, text) = v.stored();
                    tx.execute(
                        "INSERT OR REPLACE INTO extras (machine, agent, agent_session_id, key, kind, value, changed)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                        params![machine, agent, asid, key, kind, text, now],
                    )?
                }
            };
            Ok(())
        })
    }

    /// A conversation's values, by key.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn extras(
        &self,
        (machine, agent, asid): (&str, &str, &str),
    ) -> Result<std::collections::BTreeMap<String, Extra>> {
        let mut q = self.conn.prepare(
            "SELECT key, kind, value FROM extras WHERE machine = ?1 AND agent = ?2 AND agent_session_id = ?3",
        )?;
        let rows: Vec<(String, String, String)> = q
            .query_map(params![machine, agent, asid], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|(k, kind, v)| Some((k, Extra::read(&kind, &v)?)))
            .collect())
    }

    /// Writes `what` down, by `by`.
    pub fn note(
        &mut self,
        session: Option<&str>,
        machine: &str,
        what: &str,
        detail: &Value,
        by: By,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| event_in(tx, app, now, session, machine, what, detail, by))
    }

    /// Begins action `kind` (on session `session`, None: on a machine):
    /// its id, or None when the session has an unfinished action already.
    pub fn action_begin(
        &mut self,
        session: Option<&str>,
        machine: &str,
        kind: &str,
        detail: &Value,
        by: By,
        now: i64,
    ) -> Result<Option<i64>> {
        self.tx(|tx, app| {
            if let Some(s) = session
                && tx
                    .query_row(
                        "SELECT 1 FROM actions WHERE machine = ?1 AND session = ?2",
                        params![machine, s],
                        |_| Ok(()),
                    )
                    .optional()?
                    .is_some()
            {
                return Ok(None);
            }
            tx.execute(
                "INSERT INTO actions (session, machine, kind, state, detail, started) VALUES (?1, ?2, ?3, 'running', ?4, ?5)",
                params![session, machine, kind, detail.to_string(), now],
            )?;
            let id = tx.last_insert_rowid();
            event_in(
                tx,
                app,
                now,
                session,
                machine,
                "action",
                &json!({"id": id, "kind": kind, "detail": detail}),
                by,
            )?;
            Ok(Some(id))
        })
    }

    /// Action `id` did step `step`.
    pub fn action_step(&mut self, id: i64, step: &str) -> Result<()> {
        self.tx(|tx, _| {
            tx.execute(
                "UPDATE actions SET step = ?1 WHERE id = ?2",
                params![step, id],
            )?;
            Ok(())
        })
    }

    /// Action `id`'s detail is `detail` now: what another Sheepy needs to
    /// finish it, as it stands.
    pub fn action_detail(&mut self, id: i64, detail: &Value) -> Result<()> {
        self.tx(|tx, _| {
            tx.execute(
                "UPDATE actions SET detail = ?1 WHERE id = ?2",
                params![detail.to_string(), id],
            )?;
            Ok(())
        })
    }

    /// Action `id` runs again (it was waiting).
    pub fn action_again(&mut self, id: i64) -> Result<()> {
        self.tx(|tx, _| {
            tx.execute(
                "UPDATE actions SET state = 'running', retry_at = NULL WHERE id = ?1",
                [id],
            )?;
            Ok(())
        })
    }

    /// Action `id` failed with `error` (`waiting_only`: it only waits, a
    /// busy machine, say, which isn't counted): tried again at `retry_at`.
    pub fn action_failed(
        &mut self,
        id: i64,
        error: &str,
        retry_at: i64,
        waiting_only: bool,
        now: i64,
    ) -> Result<i64> {
        self.tx(|tx, app| {
            let (session, machine, attempts): (Option<String>, String, i64) = tx
                .query_row(
                    "SELECT session, machine, attempts FROM actions WHERE id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            let attempts = if waiting_only { attempts } else { attempts + 1 };
            tx.execute(
                "UPDATE actions SET state = 'waiting', attempts = ?1, retry_at = ?2, error = ?3 WHERE id = ?4",
                params![attempts, retry_at, error, id],
            )?;
            event_in(
                tx,
                app,
                now,
                session.as_deref(),
                &machine,
                "action_failed",
                &json!({"id": id, "error": error, "attempts": attempts, "retry_at": retry_at}),
                By::Reconciler,
            )?;
            Ok(attempts)
        })
    }

    /// Action `id` is done (`outcome`: acted, dropped, …).
    pub fn action_finished(
        &mut self,
        id: i64,
        outcome: &str,
        detail: &Value,
        by: By,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let Some((session, machine, kind)): Option<(Option<String>, String, String)> = tx
                .query_row(
                    "SELECT session, machine, kind FROM actions WHERE id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?
            else {
                return Ok(());
            };
            tx.execute("DELETE FROM actions WHERE id = ?1", [id])?;
            event_in(
                tx,
                app,
                now,
                session.as_deref(),
                &machine,
                outcome,
                &json!({"id": id, "kind": kind, "detail": detail}),
                by,
            )
        })
    }

    pub fn actions(&self) -> Result<Vec<Action>> {
        let mut q = self
            .conn
            .prepare(&format!("SELECT {ACTION_COLS} FROM actions ORDER BY id"))?;
        Ok(q.query_map([], action_row)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// The conversations on `machine` an action finished on at `since` or
    /// later (done, dropped or failed: its row gone from `actions`).
    pub fn finished_since(&self, machine: &str, since: i64) -> Result<HashSet<String>> {
        let mut q = self.conn.prepare(
            "SELECT DISTINCT session FROM events
             WHERE what IN ('acted', 'dropped', 'failed') AND at >= ?2 AND machine = ?1
               AND session IS NOT NULL",
        )?;
        Ok(q.query_map(params![machine, since], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// This Sheepy (`pid`, acting since `since`) is the one that acts.
    pub fn beat(&mut self, pid: u32, since: i64, now: i64) -> Result<()> {
        self.tx(|tx, app| {
            tx.execute(
                "INSERT INTO reconciler (one, app, pid, since, beat) VALUES (1, ?1, ?2, ?3, ?4)
                 ON CONFLICT (one) DO UPDATE SET app = ?1, pid = ?2, since = ?3, beat = ?4",
                params![app, pid, since, now],
            )?;
            Ok(())
        })
    }

    pub fn heartbeat(&self) -> Result<Option<Beat>> {
        Ok(self
            .conn
            .query_row(
                "SELECT app, pid, since, beat FROM reconciler WHERE one = 1",
                [],
                |r| {
                    Ok(Beat {
                        app: r.get(0)?,
                        pid: r.get(1)?,
                        since: r.get(2)?,
                        beat: r.get(3)?,
                    })
                },
            )
            .optional()?)
    }

    /// The latest `limit` events (of session `session`; of kind `what`),
    /// oldest first.
    pub fn events(
        &self,
        session: Option<&str>,
        what: Option<&str>,
        limit: i64,
    ) -> Result<Vec<Event>> {
        let mut q = self.conn.prepare(
            "SELECT id, at, session, machine, what, detail, by, app FROM events
             WHERE (?1 IS NULL OR session = ?1) AND (?2 IS NULL OR what = ?2)
             ORDER BY id DESC LIMIT ?3",
        )?;
        let mut out: Vec<Event> = q
            .query_map(params![session, what, limit], |r| {
                let detail: Option<String> = r.get(5)?;
                Ok(Event {
                    id: r.get(0)?,
                    at: r.get(1)?,
                    session: r.get(2)?,
                    machine: r.get(3)?,
                    what: r.get(4)?,
                    detail: detail
                        .and_then(|d| serde_json::from_str(&d).ok())
                        .unwrap_or(Value::Null),
                    by: r.get(6)?,
                    app: r.get(7)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        out.reverse();
        Ok(out)
    }

    /// A copy of the record into `backups/` beside `path` (its file), with
    /// SQLite's backup API, when the newest is a day old or there's none;
    /// the oldest beyond `KEEP_BACKUPS` removed. The copy made, if one was.
    pub fn backup(&self, path: &Path, now: i64) -> Result<Option<PathBuf>> {
        let dir = backups_dir(path);
        std::fs::create_dir_all(&dir).map_err(|e| Error::Db(e.to_string()))?;
        let list = backups_in(&dir);
        if let Some((at, _)) = list.last()
            && now - at < BACKUP_EVERY_MS
        {
            return Ok(None);
        }
        let to = dir.join(format!("sessions-{now}.db"));
        let tmp = dir.join(format!(".sessions-{now}.db"));
        {
            let mut dst = Connection::open(&tmp)?;
            let b = rusqlite::backup::Backup::new(&self.conn, &mut dst)?;
            b.run_to_completion(256, std::time::Duration::from_millis(5), None)?;
        }
        std::fs::rename(&tmp, &to).map_err(|e| Error::Db(e.to_string()))?;
        let mut list = backups_in(&dir);
        while list.len() > KEEP_BACKUPS {
            let (_, old) = list.remove(0);
            let _ = std::fs::remove_file(old);
        }
        Ok(Some(to))
    }
}

/// Where the event log of the record at `path` is: `events/` beside it.
pub fn events_dir(path: &Path) -> PathBuf {
    path.parent().unwrap_or(Path::new(".")).join("events")
}

/// The id of the last event written to the event log in `dir` (0: none).
fn logged(dir: &Path) -> i64 {
    std::fs::read_to_string(dir.join("logged"))
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}

/// `ms` (Unix time, UTC) as `YYYY-MM`.
fn year_month(ms: i64) -> String {
    // Howard Hinnant's days-to-civil.
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}")
}

/// Where the copies of the record at `path` are kept.
pub fn backups_dir(path: &Path) -> PathBuf {
    path.parent().unwrap_or(Path::new(".")).join("backups")
}

/// The copies in `dir`, oldest first: (when, file).
fn backups_in(dir: &Path) -> Vec<(i64, PathBuf)> {
    let mut out: Vec<(i64, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let at = name
                .strip_prefix("sessions-")?
                .strip_suffix(".db")?
                .parse()
                .ok()?;
            Some((at, e.path()))
        })
        .collect();
    out.sort();
    out
}

/// The newest copy in `dir` that passes SQLite's checks.
fn newest_good_backup(dir: &Path) -> Option<PathBuf> {
    backups_in(dir).into_iter().rev().map(|(_, p)| p).find(|p| {
        Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()
            .is_some_and(|c| checked(&c) == Ok(Ok(())))
    })
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// The first record (sessions, runs, machines: phase 1 and 2, with ids of
/// Sheepy's own) to this one: each conversation with no run still going is
/// archived (closed if it was wanted closed); the ones running are their
/// terminals now. The history is kept, each event under its conversation;
/// the old tables go.
fn migrate_v1(conn: &Connection, app: &str) -> Result<()> {
    let now = now_ms();
    conn.execute_batch("BEGIN;")?;
    let r = (|| -> Result<()> {
        conn.execute_batch(
            "CREATE TABLE archive (
               machine TEXT NOT NULL, agent TEXT NOT NULL, agent_session_id TEXT NOT NULL, cwd TEXT NOT NULL,
               title TEXT, grp TEXT,
               closed INTEGER NOT NULL CHECK (closed IN (0, 1)), why TEXT NOT NULL, ended INTEGER NOT NULL,
               PRIMARY KEY (machine, agent, agent_session_id));
             CREATE TABLE forks (
               machine TEXT NOT NULL, agent TEXT NOT NULL, agent_session_id TEXT NOT NULL, parent TEXT NOT NULL,
               at TEXT, made INTEGER NOT NULL, PRIMARY KEY (machine, agent, agent_session_id),
               CHECK (parent <> agent_session_id));
             CREATE TABLE extras (
               machine TEXT NOT NULL, agent TEXT NOT NULL, agent_session_id TEXT NOT NULL,
               key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
               kind TEXT NOT NULL CHECK (kind IN ('text', 'int', 'bool', 'json')),
               value TEXT NOT NULL CHECK (
                 (kind = 'text') OR (kind = 'int' AND CAST(value AS INTEGER) || '' = value) OR
                 (kind = 'bool' AND value IN ('0', '1')) OR (kind = 'json' AND json_valid(value))),
               changed INTEGER NOT NULL, PRIMARY KEY (machine, agent, agent_session_id, key));
             INSERT OR IGNORE INTO forks (machine, agent, agent_session_id, parent, at, made)
               SELECT s.machine, s.agent, s.agent_session_id, p.agent_session_id, s.forked_at, s.changed
               FROM sessions s JOIN sessions p ON p.id = s.forked_from_id
               WHERE s.agent_session_id IS NOT NULL AND p.agent_session_id IS NOT NULL
                 AND s.agent_session_id <> p.agent_session_id;
             INSERT OR IGNORE INTO archive (machine, agent, agent_session_id, cwd, title, grp,
                 closed, why, ended)
               SELECT s.machine, s.agent, s.agent_session_id, s.cwd, s.title, s.grp,
                 s.intent = 'closed',
                 CASE WHEN s.intent = 'closed' THEN 'closed in Sheepy' ELSE 'ended' END,
                 COALESCE((SELECT max(r.ended) FROM runs r WHERE r.session_id = s.id), s.changed)
               FROM sessions s
               WHERE s.agent_session_id IS NOT NULL
                 AND (s.intent = 'closed'
                      OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.ended IS NULL));
             CREATE TABLE events2 (
               id INTEGER PRIMARY KEY, at INTEGER NOT NULL, session TEXT, machine TEXT NOT NULL,
               what TEXT NOT NULL, detail TEXT,
               by TEXT NOT NULL CHECK (by IN ('person', 'observer', 'reconciler', 'migration')), app TEXT NOT NULL);
             INSERT INTO events2 (id, at, session, machine, what, detail, by, app)
               SELECT e.id, e.at, COALESCE((SELECT s.agent_session_id FROM sessions s WHERE s.id = e.session_id), e.session_id),
                 e.machine, e.what, e.detail, e.by, e.app FROM events e;
             DROP TABLE events;
             ALTER TABLE events2 RENAME TO events;
             CREATE INDEX events_session ON events (session, at);
             CREATE INDEX events_what ON events (what, at);
             DROP TABLE actions;
             DROP TABLE runs;
             DROP TABLE machines;
             DROP TABLE sessions;
             CREATE TABLE actions (
               id INTEGER PRIMARY KEY, session TEXT, machine TEXT NOT NULL, kind TEXT NOT NULL,
               state TEXT NOT NULL CHECK (state IN ('running', 'waiting')), step TEXT,
               detail TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER,
               error TEXT, started INTEGER NOT NULL);
             CREATE UNIQUE INDEX actions_one_per_session ON actions (machine, session) WHERE session IS NOT NULL;",
        )?;
        conn.execute(
            "INSERT INTO events (at, session, machine, what, detail, by, app) VALUES (?1, NULL, '', 'schema', ?2, 'migration', ?3)",
            params![now, json!({"from": 1, "to": VERSION}).to_string(), app],
        )?;
        conn.execute_batch(&format!("PRAGMA user_version = {VERSION};"))?;
        Ok(())
    })();
    match r {
        Ok(()) => {
            conn.execute_batch("COMMIT;")?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

#[allow(clippy::too_many_arguments)] // one event's fields
fn event_in(
    tx: &Transaction,
    app: &str,
    at: i64,
    session: Option<&str>,
    machine: &str,
    what: &str,
    detail: &Value,
    by: By,
) -> Result<()> {
    tx.execute(
        "INSERT INTO events (at, session, machine, what, detail, by, app) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![at, session, machine, what, detail.to_string(), by.as_str(), app],
    )?;
    Ok(())
}

const ARCHIVE_COLS: &str = "machine, agent, agent_session_id, cwd, title, grp, closed, why, ended";

fn archive_row(r: &rusqlite::Row) -> rusqlite::Result<Archived> {
    Ok(Archived {
        machine: r.get(0)?,
        agent: r.get(1)?,
        agent_session_id: r.get(2)?,
        cwd: r.get(3)?,
        title: r.get(4)?,
        grp: r.get(5)?,
        closed: r.get(6)?,
        why: r.get(7)?,
        ended: r.get(8)?,
    })
}

const ACTION_COLS: &str =
    "id, session, machine, kind, state, step, detail, attempts, retry_at, error, started";

fn action_row(r: &rusqlite::Row) -> rusqlite::Result<Action> {
    let detail: String = r.get(6)?;
    Ok(Action {
        id: r.get(0)?,
        session: r.get(1)?,
        machine: r.get(2)?,
        kind: r.get(3)?,
        state: r.get(4)?,
        step: r.get(5)?,
        detail: serde_json::from_str(&detail).unwrap_or(Value::Null),
        attempts: r.get(7)?,
        retry_at: r.get(8)?,
        error: r.get(9)?,
        started: r.get(10)?,
    })
}

/// The records this process has checked (`checked`) and opened: a full
/// check reads every page, so it's made once per process, when the record
/// is first opened, not on each of a person's actions.
fn checked_once() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>> {
    static CHECKED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::OnceLock::new();
    CHECKED.get_or_init(Default::default)
}

/// SQLite's own checks of a file, its pages and its foreign keys: Ok(Err)
/// with what's wrong when it fails them, Err when they couldn't be made
/// (busy, I/O, memory), which says nothing of the file.
fn checked(conn: &Connection) -> std::result::Result<std::result::Result<(), String>, String> {
    let ran = (|| -> rusqlite::Result<std::result::Result<(), String>> {
        let ok: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if ok != "ok" {
            return Ok(Err(ok));
        }
        let mut st = conn.prepare("PRAGMA foreign_key_check")?;
        let bad = st.query_map([], |r| r.get::<_, String>(0))?.count();
        if bad > 0 {
            return Ok(Err(format!("{bad} rows point at nothing")));
        }
        Ok(Ok(()))
    })();
    match ran {
        Ok(found) => Ok(found),
        Err(e) if broken(&e) => Ok(Err(e.to_string())),
        Err(e) => Err(e.to_string()),
    }
}

/// Whether SQLite's error `e` says the file itself is bad: not a database,
/// or damaged.
fn broken(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn tempdir() -> std::path::PathBuf {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "sheepy-record-{}-{}-{}",
            std::process::id(),
            now_ms(),
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    pub(crate) fn archived(asid: &str, closed: bool) -> Archived {
        Archived {
            agent: "claude".into(),
            machine: "devdesk".into(),
            cwd: "/srv/shop".into(),
            agent_session_id: asid.into(),
            title: Some("Fix the build".into()),
            why: if closed {
                "closed in Sheepy".into()
            } else {
                "exited".into()
            },
            closed,
            ended: 5,
            ..Default::default()
        }
    }

    #[test]
    fn it_waits_for_the_disk_on_every_commit() {
        let dir = tempdir();
        let r = Record::open(&dir.join("sessions.db"), "t").unwrap();
        assert_eq!(r.synchronous().unwrap(), 2, "FULL");
        let mode: String = r
            .conn
            .query_row("PRAGMA journal_mode", [], |x| x.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
    }

    #[test]
    fn one_row_per_conversation_the_latest_winning() {
        let mut r = Record::in_memory("t").unwrap();
        r.archive_put(&archived("c1", false), By::Reconciler, 1)
            .unwrap();
        // Closed later: the same conversation, one row.
        r.archive_put(&archived("c1", true), By::Person, 2).unwrap();
        // The same id on another machine is another conversation.
        let mut there = archived("c1", false);
        there.machine = String::new();
        r.archive_put(&there, By::Reconciler, 3).unwrap();
        assert_eq!(r.archived().unwrap().len(), 2);
        let a = r
            .archived_conversation("devdesk", "claude", "c1")
            .unwrap()
            .unwrap();
        assert!(a.closed);
        assert!(
            r.archive_remove("devdesk", "claude", "c1", "resumed", By::Person, 4)
                .unwrap()
        );
        assert!(
            !r.archive_remove("devdesk", "claude", "c1", "resumed", By::Person, 5)
                .unwrap()
        );
        assert_eq!(r.archived().unwrap().len(), 1);
        let whats: Vec<String> = r
            .events(Some("c1"), None, 10)
            .unwrap()
            .into_iter()
            .map(|e| e.what)
            .collect();
        assert_eq!(whats, ["archived", "archived", "archived", "unarchived"]);
    }

    #[test]
    fn one_action_at_a_time_per_session_its_steps_kept() {
        let mut r = Record::in_memory("t").unwrap();
        let id = r
            .action_begin(
                Some("s1"),
                "",
                "close",
                &json!({"address": "t1"}),
                By::Person,
                1,
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            r.action_begin(Some("s1"), "", "move_helper", &json!({}), By::Reconciler, 2)
                .unwrap(),
            None
        );
        r.action_step(id, "killed").unwrap();
        let a = &r.actions().unwrap()[0];
        assert_eq!(
            (a.step.as_deref(), &a.detail["address"]),
            (Some("killed"), &json!("t1"))
        );
        assert_eq!(r.action_failed(id, "busy", 10, true, 3).unwrap(), 0);
        assert_eq!(r.action_failed(id, "no", 10, false, 4).unwrap(), 1);
        r.action_again(id).unwrap();
        r.action_finished(id, "acted", &json!({}), By::Person, 5)
            .unwrap();
        assert!(r.actions().unwrap().is_empty());
    }

    /// What an action finished on, since when, per machine: done, dropped
    /// or failed alike; one still in the journal (waiting) isn't finished.
    #[test]
    fn the_conversations_an_action_finished_on_lately_are_known() {
        let mut r = Record::in_memory("t").unwrap();
        let begun = |r: &mut Record, s: &str, machine: &str, at: i64| {
            r.action_begin(Some(s), machine, "close", &json!({}), By::Person, at)
                .unwrap()
                .unwrap()
        };
        let done = begun(&mut r, "s1", "vps", 1);
        r.action_finished(done, "acted", &json!({}), By::Person, 10)
            .unwrap();
        let dropped = begun(&mut r, "s2", "vps", 1);
        r.action_finished(dropped, "dropped", &json!({}), By::Reconciler, 20)
            .unwrap();
        let failed = begun(&mut r, "s3", "vps", 1);
        r.action_finished(failed, "failed", &json!({}), By::Person, 30)
            .unwrap();
        let waits = begun(&mut r, "s4", "vps", 1);
        r.action_failed(waits, "no", 99, false, 40).unwrap();
        let elsewhere = begun(&mut r, "s5", "devdesk", 1);
        r.action_finished(elsewhere, "acted", &json!({}), By::Person, 50)
            .unwrap();
        r.note(
            Some("s6"),
            "vps",
            "violation",
            &json!({}),
            By::Reconciler,
            60,
        )
        .unwrap();
        let since = |at| {
            let mut v: Vec<String> = r.finished_since("vps", at).unwrap().into_iter().collect();
            v.sort();
            v
        };
        assert_eq!(since(0), ["s1", "s2", "s3"]);
        assert_eq!(since(20), ["s2", "s3"]);
        assert_eq!(since(31), Vec::<String>::new());
    }

    #[test]
    fn a_fork_is_written_once_and_never_changed() {
        let mut r = Record::in_memory("t").unwrap();
        let f = Fork {
            machine: "".into(),
            agent: "claude".into(),
            agent_session_id: "child".into(),
            parent: "parent".into(),
            at: Some("m3".into()),
            made: 0,
        };
        r.fork_put(&f, By::Person, 7).unwrap();
        r.fork_put(&f, By::Reconciler, 8).unwrap();
        let other = Fork {
            parent: "someone-else".into(),
            ..f.clone()
        };
        assert!(r.fork_put(&other, By::Reconciler, 9).is_err());
        let all = r.forks().unwrap();
        assert_eq!(
            (all.len(), all[0].parent.as_str(), all[0].made),
            (1, "parent", 7)
        );
        // Its own parent: refused by the file itself.
        let me = Fork {
            agent_session_id: "x".into(),
            parent: "x".into(),
            ..f
        };
        assert!(r.fork_put(&me, By::Person, 10).is_err());
    }

    #[test]
    fn extras_keep_their_kind_and_the_file_checks_it() {
        let mut r = Record::in_memory("t").unwrap();
        let c = ("", "claude", "c-1");
        r.extra_set(c, "pinned", Some(&Extra::Bool(true)), 1)
            .unwrap();
        r.extra_set(c, "order", Some(&Extra::Int(-3)), 1).unwrap();
        r.extra_set(c, "note", Some(&Extra::Text("look at the CI".into())), 1)
            .unwrap();
        r.extra_set(c, "settings", Some(&Extra::Json(json!({"model": "x"}))), 1)
            .unwrap();
        let got = r.extras(c).unwrap();
        assert_eq!(got["pinned"], Extra::Bool(true));
        assert_eq!(got["order"], Extra::Int(-3));
        assert_eq!(got["settings"], Extra::Json(json!({"model": "x"})));
        r.extra_set(c, "note", None, 2).unwrap();
        assert!(!r.extras(c).unwrap().contains_key("note"));
        // What isn't of its kind never gets in, whoever writes it.
        let bad = r.conn.execute(
            "INSERT INTO extras VALUES ('', 'claude', 'c-1', 'n', 'int', '12abc', 1)",
            [],
        );
        assert!(bad.is_err());
        let bad = r.conn.execute(
            "INSERT INTO extras VALUES ('', 'claude', 'c-1', 'j', 'json', '{nope', 1)",
            [],
        );
        assert!(bad.is_err());
    }

    #[test]
    fn a_copy_a_day_seven_kept() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        let r = Record::open(&path, "t").unwrap();
        let day = BACKUP_EVERY_MS;
        assert!(r.backup(&path, day).unwrap().is_some());
        assert!(
            r.backup(&path, day + 1000).unwrap().is_none(),
            "not a day yet"
        );
        for n in 2..12 {
            assert!(r.backup(&path, n * day).unwrap().is_some());
        }
        let left = backups_in(&backups_dir(&path));
        assert_eq!(left.len(), KEEP_BACKUPS);
        assert_eq!(left[0].0, 5 * day, "the oldest went");
    }

    #[test]
    fn a_broken_file_is_set_aside_and_the_newest_good_copy_put_back() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        {
            let mut r = Record::open(&path, "t").unwrap();
            r.archive_put(&archived("c1", true), By::Person, 1).unwrap();
            r.backup(&path, 100).unwrap().unwrap();
            r.archive_put(&archived("c2", true), By::Person, 2).unwrap();
        }
        // A newer copy that's broken itself: passed over.
        std::fs::write(
            backups_dir(&path).join(format!("sessions-{}.db", 100 + BACKUP_EVERY_MS)),
            b"not a database",
        )
        .unwrap();
        forget_checked(&path);
        std::fs::write(&path, b"SQLite format 3\0 but the rest is gone").unwrap();
        for x in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(with_suffix(&path, x));
        }
        let r = Record::open(&path, "t").unwrap();
        assert!(r.restored.as_deref().unwrap().contains("put back from"));
        let ids: Vec<String> = r
            .archived()
            .unwrap()
            .into_iter()
            .map(|a| a.agent_session_id)
            .collect();
        assert_eq!(ids, ["c1"], "as of the copy");
        assert!(
            std::fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().contains("broken")),
            "the broken one kept aside"
        );
    }

    /// A check that couldn't run (the file locked by another writer past
    /// the wait) says nothing of the file: it's refused for now, left in
    /// place, nothing set aside or put back.
    #[test]
    fn a_file_that_cant_be_checked_now_is_left_as_it_is() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        let other = Connection::open(&path).unwrap();
        other
            .execute_batch("PRAGMA journal_mode = DELETE; CREATE TABLE x (a); BEGIN EXCLUSIVE; INSERT INTO x VALUES (1);")
            .unwrap();
        let got = Record::open(&path, "t");
        assert!(
            matches!(&got, Err(Error::Db(e)) if e.contains("couldn't be checked")),
            "{:?}",
            got.err()
        );
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!names.iter().any(|n| n.contains("broken")), "{names:?}");
        other.execute_batch("COMMIT").unwrap();
        let n: i64 = other
            .query_row("SELECT count(*) FROM x", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "the file is as it was");
    }

    /// The full check is made once per process: a person's actions, which
    /// open the record each time, don't read every page again.
    #[test]
    fn the_check_is_made_once_per_process() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        drop(Record::open(&path, "t").unwrap());
        assert!(checked_once().lock().unwrap().contains(&path));
        drop(Record::open(&path, "t").unwrap());
    }

    /// As if this process hadn't opened `path` (a test that breaks a file
    /// it opened).
    pub(crate) fn forget_checked(path: &Path) {
        checked_once().lock().unwrap().remove(path);
    }

    #[test]
    fn a_broken_file_with_no_good_copy_is_refused() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        std::fs::write(&path, b"SQLite format 3\0 garbage").unwrap();
        assert!(matches!(Record::open(&path, "t"), Err(Error::Db(_))));
    }

    #[test]
    fn a_newer_sheepys_file_is_only_read() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(&format!("PRAGMA user_version = {};", VERSION + 1))
                .unwrap();
        }
        let mut r = Record::open(&path, "t").unwrap();
        assert!(r.read_only);
        assert_eq!(
            r.note(None, "", "x", &json!({}), By::Person, 1),
            Err(Error::ReadOnly)
        );
    }

    /// The first record's schema, as phase 1 and 2 made it.
    const V1: &str = r#"
CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, machine TEXT NOT NULL, cwd TEXT NOT NULL,
  agent_session_id TEXT, intent TEXT NOT NULL, title TEXT, title_by_person INTEGER NOT NULL DEFAULT 0,
  grp TEXT, archived INTEGER NOT NULL DEFAULT 0, forked_from_id TEXT REFERENCES sessions (id), forked_at TEXT,
  changed INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1);
CREATE TABLE runs (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions (id), machine TEXT NOT NULL,
  terminal_id TEXT, holder_id TEXT, helper_key TEXT, helper_version INTEGER, started_by TEXT NOT NULL,
  started INTEGER NOT NULL, ended INTEGER, end_kind TEXT, status TEXT, seen INTEGER NOT NULL);
CREATE TABLE actions (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions (id), machine TEXT NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, error TEXT,
  started INTEGER NOT NULL);
CREATE TABLE machines (name TEXT PRIMARY KEY, state TEXT NOT NULL, holder_ids TEXT NOT NULL DEFAULT '[]',
  settled INTEGER, seen INTEGER NOT NULL);
CREATE TABLE reconciler (one INTEGER PRIMARY KEY CHECK (one = 1), app TEXT NOT NULL, pid INTEGER NOT NULL,
  since INTEGER NOT NULL, beat INTEGER NOT NULL);
CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, session_id TEXT, machine TEXT NOT NULL,
  what TEXT NOT NULL, detail TEXT, by TEXT NOT NULL, app TEXT NOT NULL);
PRAGMA user_version = 1;
INSERT INTO sessions VALUES ('p', 'claude', '', '/a', 'c-p', 'closed', 'Parent', 0, NULL, 0, NULL, NULL, 1, 1);
INSERT INTO sessions VALUES ('f', 'claude', '', '/a', 'c-f', 'open', 'Fork', 0, 'G', 0, 'p', 'm1', 2, 1);
INSERT INTO sessions VALUES ('r', 'codex', 'devdesk', '/b', 'c-r', 'open', NULL, 0, NULL, 0, NULL, NULL, 3, 1);
INSERT INTO runs VALUES (1, 'f', '', 't1', 'h', NULL, NULL, 'sheepy', 1, 9, 'quit', NULL, 9);
INSERT INTO runs VALUES (2, 'r', 'devdesk', 't2', 'h', NULL, NULL, 'sheepy', 1, NULL, NULL, 'idle', 9);
INSERT INTO sessions VALUES ('n', 'claude', '', '/c', NULL, 'closed', NULL, 0, NULL, 0, NULL, NULL, 4, 1);
INSERT INTO events VALUES (1, 1, 'p', '', 'created', '{}', 'person', 'old');
"#;

    #[test]
    fn the_first_record_becomes_the_archive_and_its_history_stays() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        Connection::open(&path).unwrap().execute_batch(V1).unwrap();
        let r = Record::open(&path, "t").unwrap();
        let v: i64 = r
            .conn
            .query_row("PRAGMA user_version", [], |x| x.get(0))
            .unwrap();
        assert_eq!(v, VERSION);
        let mut all = r.archived().unwrap();
        all.sort_by(|a, b| a.agent_session_id.cmp(&b.agent_session_id));
        let got: Vec<(&str, bool, &str, i64)> = all
            .iter()
            .map(|a| {
                (
                    a.agent_session_id.as_str(),
                    a.closed,
                    a.why.as_str(),
                    a.ended,
                )
            })
            .collect();
        // The one still running ("c-r") is its terminal's now, and one with
        // no conversation has nothing to resume: neither is archived.
        assert_eq!(
            got,
            [
                ("c-f", false, "ended", 9),
                ("c-p", true, "closed in Sheepy", 1)
            ]
        );
        let forks = r.forks().unwrap();
        assert_eq!(
            forks
                .iter()
                .map(|f| (
                    f.agent_session_id.as_str(),
                    f.parent.as_str(),
                    f.at.as_deref()
                ))
                .collect::<Vec<_>>(),
            [("c-f", "c-p", Some("m1"))]
        );
        let tables: Vec<String> = r
            .conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap()
            .query_map([], |x| x.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            tables,
            [
                "actions",
                "archive",
                "events",
                "extras",
                "forks",
                "reconciler"
            ]
        );
        let whats: Vec<String> = r
            .events(None, None, 10)
            .unwrap()
            .into_iter()
            .map(|e| e.what)
            .collect();
        assert_eq!(whats, ["created", "schema"]);
        // Each old event under its conversation now.
        assert_eq!(r.events(Some("c-p"), None, 10).unwrap().len(), 1);
    }

    /// The event log's lines in `dir`, every file's, in the order written.
    fn log_lines(dir: &Path) -> Vec<Value> {
        let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
            .map(|d| d.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        files.retain(|p| p.extension().is_some_and(|x| x == "jsonl"));
        files.sort();
        files
            .iter()
            .flat_map(|f| {
                std::fs::read_to_string(f)
                    .unwrap()
                    .lines()
                    .map(|l| serde_json::from_str(l).unwrap())
                    .collect::<Vec<Value>>()
            })
            .collect()
    }

    fn ids(lines: &[Value]) -> Vec<i64> {
        let mut v: Vec<i64> = lines.iter().map(|l| l["id"].as_i64().unwrap()).collect();
        v.sort();
        v
    }

    fn all_ids(r: &Record) -> Vec<i64> {
        let mut v: Vec<i64> = r
            .events(None, None, 10_000)
            .unwrap()
            .iter()
            .map(|e| e.id)
            .collect();
        v.sort();
        v
    }

    /// 2026-11-30 and 2026-12-01, UTC, at noon.
    const NOV: i64 = 1_796_040_000_000;
    const DEC: i64 = 1_796_126_400_000;

    #[test]
    fn months_are_read_in_utc() {
        assert_eq!(year_month(0), "1970-01");
        assert_eq!(year_month(NOV), "2026-11");
        assert_eq!(year_month(DEC), "2026-12");
        assert_eq!(
            year_month(DEC - 12 * 3600 * 1000 - 1),
            "2026-11",
            "a ms before midnight"
        );
        assert_eq!(year_month(DEC - 12 * 3600 * 1000), "2026-12");
        assert_eq!(year_month(951_782_400_000), "2000-02", "2000-02-29");
        assert_eq!(year_month(951_868_800_000), "2000-03");
        assert_eq!(year_month(1_709_164_800_000), "2024-02", "2024-02-29");
        assert_eq!(year_month(4_102_444_800_000), "2100-01");
    }

    /// Every event recorded is in the event log once, with all it says, in
    /// the file of the month it happened in; what's recorded before the
    /// log is there (an older Sheepy's) goes in when the record is opened.
    #[test]
    fn every_event_is_in_the_event_log_once_by_its_month() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        let log = events_dir(&path);
        {
            let mut r = Record::open(&path, "first").unwrap();
            r.note(
                Some("c1"),
                "vps",
                "would",
                &json!({"kind": "retry"}),
                By::Reconciler,
                NOV,
            )
            .unwrap();
        }
        // As if from a Sheepy without the log: none of it there yet.
        std::fs::remove_dir_all(&log).unwrap();
        let mut r = Record::open(&path, "second").unwrap();
        assert_eq!(ids(&log_lines(&log)), all_ids(&r), "all of it, at open");
        let id = r
            .action_begin(
                Some("c2"),
                "",
                "close",
                &json!({"why": "asked"}),
                By::Person,
                DEC,
            )
            .unwrap()
            .unwrap();
        r.action_step(id, "ended").unwrap();
        r.note(
            None,
            "devdesk",
            "violation",
            &json!({"kind": "two_copies"}),
            By::Reconciler,
            DEC,
        )
        .unwrap();
        let lines = log_lines(&log);
        assert_eq!(ids(&lines), all_ids(&r), "each once");
        for e in r.events(None, None, 100).unwrap() {
            let l = lines.iter().find(|l| l["id"] == e.id).unwrap();
            assert_eq!(
                (
                    l["at"].as_i64(),
                    l["session"].as_str(),
                    l["machine"].as_str(),
                    l["what"].as_str(),
                    &l["detail"],
                    l["by"].as_str(),
                    l["app"].as_str()
                ),
                (
                    Some(e.at),
                    e.session.as_deref(),
                    Some(e.machine.as_str()),
                    Some(e.what.as_str()),
                    &e.detail,
                    Some(e.by.as_str()),
                    Some(e.app.as_str())
                ),
            );
        }
        let nov = std::fs::read_to_string(log.join("2026-11.jsonl")).unwrap();
        assert!(
            nov.contains("\"would\"") && !nov.contains("violation"),
            "{nov}"
        );
        let dec = std::fs::read_to_string(log.join("2026-12.jsonl")).unwrap();
        assert!(
            dec.contains("violation") && !dec.contains("\"would\""),
            "{dec}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// What a transaction wrote and then rolled back never reaches the log.
    #[test]
    fn an_event_rolled_back_isnt_logged() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        let mut r = Record::open(&path, "t").unwrap();
        let failed: Result<()> = r.tx(|tx, app| {
            event_in(
                tx,
                app,
                DEC,
                Some("c1"),
                "",
                "acted",
                &json!({}),
                By::Reconciler,
            )?;
            Err(Error::Missing)
        });
        assert!(failed.is_err());
        r.note(Some("c1"), "", "would", &json!({}), By::Reconciler, DEC)
            .unwrap();
        let lines = log_lines(&events_dir(&path));
        assert_eq!(ids(&lines), all_ids(&r));
        assert!(lines.iter().all(|l| l["what"] != "acted"), "{lines:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Two Sheepys on one record (or a Sheepy and sheepy-sessions), each
    /// writing: every event once in the log, whichever wrote it.
    #[test]
    fn two_writers_log_each_event_once() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        let mut a = Record::open(&path, "a").unwrap();
        let mut b = Record::open(&path, "b").unwrap();
        let threads: Vec<_> = [("a", 0), ("b", 1)]
            .into_iter()
            .map(|(name, n)| {
                let mut r = if n == 0 {
                    std::mem::replace(&mut a, Record::in_memory("x").unwrap())
                } else {
                    std::mem::replace(&mut b, Record::in_memory("x").unwrap())
                };
                std::thread::spawn(move || {
                    for i in 0..40 {
                        r.note(
                            Some(name),
                            "",
                            "would",
                            &json!({"i": i}),
                            By::Reconciler,
                            DEC,
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let r = Record::open(&path, "c").unwrap();
        let lines = log_lines(&events_dir(&path));
        assert_eq!(all_ids(&r).len(), 80);
        assert_eq!(ids(&lines), all_ids(&r), "each once");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A record only read, or a newer Sheepy's, writes no log.
    #[test]
    fn a_record_only_read_writes_no_log() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        drop(Record::open(&path, "t").unwrap());
        std::fs::remove_dir_all(events_dir(&path)).unwrap();
        let r = Record::reader(&path).unwrap();
        assert!(r.events(None, None, 10).is_ok());
        assert!(!events_dir(&path).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A month on, events go from the record, but not before they're in the
    /// log, nor the ones it reads however old; the log keeps them all.
    #[test]
    fn the_record_lets_go_of_month_old_events_once_logged() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        let mut r = Record::open(&path, "t").unwrap();
        let now = DEC + KEEP_EVENTS_MS;
        let note = |r: &mut Record, what: &str, at: i64| {
            r.note(Some("c1"), "", what, &json!({}), By::Reconciler, at)
                .unwrap();
        };
        note(&mut r, "would", DEC - 1);
        note(&mut r, KEPT_EVENTS[0], DEC - 1);
        note(&mut r, "acted", DEC);
        note(&mut r, "retried", now - 1);
        let logged_before = log_lines(&events_dir(&path));
        // The log can't be written now (its month's file can't be opened):
        // what isn't in it stays.
        let log = events_dir(&path);
        let blocked = log.join(format!("{}.jsonl", year_month(DEC - 2)));
        std::fs::rename(&blocked, dir.join("kept.jsonl")).unwrap();
        std::fs::create_dir(&blocked).unwrap();
        note(&mut r, "would", DEC - 2);
        assert_eq!(r.trim(now).unwrap(), 1, "only what the log had");
        assert!(
            r.events(None, Some("would"), 10)
                .unwrap()
                .iter()
                .any(|e| e.at == DEC - 2),
            "not logged: kept"
        );
        std::fs::remove_dir(&blocked).unwrap();
        std::fs::rename(dir.join("kept.jsonl"), &blocked).unwrap();
        assert_eq!(r.trim(now).unwrap(), 1, "logged now, so it goes too");
        let left: Vec<String> = r
            .events(None, None, 10)
            .unwrap()
            .into_iter()
            .map(|e| e.what)
            .collect();
        assert_eq!(left.len(), 3, "{left:?}");
        for w in [KEPT_EVENTS[0], "acted", "retried"] {
            assert!(left.iter().any(|x| x == w), "{w} kept: {left:?}");
        }
        let lines = log_lines(&log);
        assert_eq!(
            lines.len(),
            logged_before.len() + 1,
            "the log keeps every one"
        );
        assert_eq!(ids(&lines).len(), 5);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The events the record reads however old: the migration's last one.
    #[test]
    fn the_migrations_end_is_kept_however_old() {
        assert!(KEPT_EVENTS.contains(&crate::sessions::migrate::DONE));
    }
}
