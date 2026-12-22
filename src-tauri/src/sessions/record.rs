//! The record of every session (docs/design/sessions.md): one SQLite file
//! per Mac, `~/.sheepy/sessions.db`, for every Sheepy. What the person wants
//! (`sessions`: intent) and what is (`runs`, `machines`: facts), what the
//! reconciler is doing (`actions`), who it is (`reconciler`), and everything
//! that happened (`events`). The only code that opens the file: each change
//! is one function and one transaction that writes the row and its event
//! together, or neither. A change of a session names the `rev` it was made
//! from; one made from an older rev is refused (`Error::Conflict`).

// The changes the window makes (intent, names, groups) and the reconciler's
// errors are used from phase 2 on; phase 1 tests them.
#![cfg_attr(not(test), allow(dead_code))]

use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;

/// The schema's version (`PRAGMA user_version`). Migrations only add.
pub const VERSION: i64 = 1;

pub const SCHEMA: &str = r#"
CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  agent            TEXT NOT NULL,
  machine          TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  agent_session_id TEXT,
  intent           TEXT NOT NULL CHECK (intent IN ('open', 'closed')),
  title            TEXT,
  title_by_person  INTEGER NOT NULL DEFAULT 0 CHECK (title_by_person IN (0, 1)),
  grp              TEXT,
  archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  forked_from_id   TEXT REFERENCES sessions (id),
  forked_at        TEXT,
  changed          INTEGER NOT NULL,
  rev              INTEGER NOT NULL DEFAULT 1,
  CHECK (forked_at IS NULL OR forked_from_id IS NOT NULL),
  CHECK (forked_from_id IS NULL OR forked_from_id <> id)
);
CREATE UNIQUE INDEX sessions_agent_session
  ON sessions (agent, machine, agent_session_id) WHERE agent_session_id IS NOT NULL;

CREATE TABLE runs (
  id             INTEGER PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions (id),
  machine        TEXT NOT NULL,
  terminal_id    TEXT,
  holder_id      TEXT,
  helper_key     TEXT,
  helper_version INTEGER,
  started_by     TEXT NOT NULL CHECK (started_by IN ('reconciler', 'sheepy', 'outside')),
  started        INTEGER NOT NULL,
  ended          INTEGER,
  end_kind       TEXT CHECK (end_kind IN ('quit', 'closed', 'lost', 'replaced')),
  status         TEXT,
  seen           INTEGER NOT NULL,
  CHECK ((ended IS NULL) = (end_kind IS NULL))
);
CREATE UNIQUE INDEX runs_one_live
  ON runs (session_id) WHERE ended IS NULL AND started_by = 'reconciler';
CREATE UNIQUE INDEX runs_terminal
  ON runs (machine, terminal_id) WHERE terminal_id IS NOT NULL AND ended IS NULL;
CREATE INDEX runs_session ON runs (session_id);

CREATE TABLE actions (
  id          INTEGER PRIMARY KEY,
  session_id  TEXT REFERENCES sessions (id),
  machine     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('running', 'waiting')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  retry_at    INTEGER,
  error       TEXT,
  started     INTEGER NOT NULL
);
CREATE UNIQUE INDEX actions_one_per_session ON actions (session_id) WHERE session_id IS NOT NULL;

CREATE TABLE machines (
  name        TEXT PRIMARY KEY,
  state       TEXT NOT NULL,
  holder_ids  TEXT NOT NULL DEFAULT '[]',
  settled     INTEGER,
  seen        INTEGER NOT NULL
);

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
  session_id  TEXT,
  machine     TEXT NOT NULL,
  what        TEXT NOT NULL,
  detail      TEXT,
  by          TEXT NOT NULL CHECK (by IN ('person', 'observer', 'reconciler', 'migration')),
  app         TEXT NOT NULL
);
CREATE INDEX events_session ON events (session_id, at);
CREATE INDEX events_what ON events (what, at);
"#;

#[derive(Debug, PartialEq)]
pub enum Error {
    /// The session changed since `rev` was read: it's at this one now.
    Conflict {
        rev: i64,
    },
    /// A newer Sheepy's file, opened to read only.
    ReadOnly,
    /// No such session or run.
    Missing,
    Db(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Conflict { rev } => write!(f, "it changed meanwhile (now at {rev})"),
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
pub enum Intent {
    Open,
    Closed,
}

impl Intent {
    pub fn as_str(self) -> &'static str {
        match self {
            Intent::Open => "open",
            Intent::Closed => "closed",
        }
    }
    fn parse(s: &str) -> Intent {
        if s == "closed" {
            Intent::Closed
        } else {
            Intent::Open
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StartedBy {
    /// By the reconciler's own action: at most one live per session.
    Reconciler,
    /// A terminal a Sheepy labelled (its window, an older Sheepy).
    Sheepy,
    /// Nothing of Sheepy's: the person's own terminal.
    Outside,
}

impl StartedBy {
    pub fn as_str(self) -> &'static str {
        match self {
            StartedBy::Reconciler => "reconciler",
            StartedBy::Sheepy => "sheepy",
            StartedBy::Outside => "outside",
        }
    }
    fn parse(s: &str) -> StartedBy {
        match s {
            "reconciler" => StartedBy::Reconciler,
            "sheepy" => StartedBy::Sheepy,
            _ => StartedBy::Outside,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EndKind {
    /// The agent ended (its helper said so, or its terminal ended while its
    /// holder kept running): not reopened.
    Quit,
    /// Sheepy closed it.
    Closed,
    /// Its terminal went with its holder (herdr-core or the machine
    /// restarted): reopened while it's wanted open.
    Lost,
    /// Stopped to start again (a helper move): the next run follows.
    Replaced,
}

impl EndKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EndKind::Quit => "quit",
            EndKind::Closed => "closed",
            EndKind::Lost => "lost",
            EndKind::Replaced => "replaced",
        }
    }
    pub fn parse(s: &str) -> Option<EndKind> {
        match s {
            "quit" => Some(EndKind::Quit),
            "closed" => Some(EndKind::Closed),
            "lost" => Some(EndKind::Lost),
            "replaced" => Some(EndKind::Replaced),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum By {
    Person,
    Observer,
    Reconciler,
    Migration,
}

impl By {
    pub fn as_str(self) -> &'static str {
        match self {
            By::Person => "person",
            By::Observer => "observer",
            By::Reconciler => "reconciler",
            By::Migration => "migration",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Session {
    pub id: String,
    pub agent: String,
    pub machine: String,
    pub cwd: String,
    pub agent_session_id: Option<String>,
    pub intent: Intent,
    pub title: Option<String>,
    pub title_by_person: bool,
    pub grp: Option<String>,
    pub archived: bool,
    pub forked_from_id: Option<String>,
    pub forked_at: Option<String>,
    pub changed: i64,
    pub rev: i64,
}

/// A session to make.
#[derive(Debug, Clone, Default)]
pub struct NewSession {
    /// Its id; a new UUIDv7 when None.
    pub id: Option<String>,
    pub agent: String,
    pub machine: String,
    pub cwd: String,
    pub agent_session_id: Option<String>,
    pub closed: bool,
    pub title: Option<String>,
    pub title_by_person: bool,
    pub grp: Option<String>,
    pub forked_from_id: Option<String>,
    pub forked_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Run {
    pub id: i64,
    pub session_id: String,
    pub machine: String,
    pub terminal_id: Option<String>,
    pub holder_id: Option<String>,
    pub helper_key: Option<String>,
    pub helper_version: Option<i64>,
    pub started_by: StartedBy,
    pub started: i64,
    pub ended: Option<i64>,
    pub end_kind: Option<EndKind>,
    pub status: Option<String>,
    pub seen: i64,
}

/// A run to record.
#[derive(Debug, Clone)]
pub struct NewRun {
    pub session_id: String,
    pub machine: String,
    pub terminal_id: Option<String>,
    pub holder_id: Option<String>,
    pub helper_key: Option<String>,
    pub helper_version: Option<i64>,
    pub started_by: StartedBy,
    pub started: i64,
    pub status: Option<String>,
    /// Recorded as ended already (a migrated end).
    pub ended: Option<(i64, EndKind)>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Machine {
    pub name: String,
    pub state: String,
    pub holder_ids: Vec<String>,
    pub settled: Option<i64>,
    pub seen: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Action {
    pub id: i64,
    pub session_id: Option<String>,
    pub machine: String,
    pub kind: String,
    pub state: String,
    pub attempts: i64,
    pub retry_at: Option<i64>,
    pub error: Option<String>,
    pub started: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Event {
    pub id: i64,
    pub at: i64,
    pub session_id: Option<String>,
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
}

impl Record {
    /// The record at `path` (made when it isn't there), as Sheepy `app`
    /// (version and build, e.g. "0.3.0-dev") writes it. A newer schema than
    /// this one knows is opened to read only. A file that fails its
    /// checks is left as it is, copied beside it, and refused.
    pub fn open(path: &Path, app: &str) -> Result<Record> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| Error::Db(e.to_string()))?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > VERSION {
            drop(conn);
            let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.busy_timeout(std::time::Duration::from_secs(5))?;
            return Ok(Record {
                conn,
                read_only: true,
                app: app.into(),
            });
        }
        if let Err(problem) = checked(&conn) {
            drop(conn);
            let aside = path.with_extension(format!("db.broken-{}", now_ms()));
            let _ = std::fs::copy(path, &aside);
            return Err(Error::Db(format!(
                "{} failed its check ({problem}); a copy is at {}",
                path.display(),
                aside.display()
            )));
        }
        Record::ready(conn, app)
    }

    /// A record in memory (tests; trying things out).
    pub fn in_memory(app: &str) -> Result<Record> {
        Record::ready(Connection::open_in_memory()?, app)
    }

    fn ready(conn: Connection, app: &str) -> Result<Record> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 0 {
            conn.execute_batch(&format!(
                "BEGIN; {SCHEMA} PRAGMA user_version = {VERSION}; COMMIT;"
            ))?;
        }
        Ok(Record {
            conn,
            read_only: false,
            app: app.into(),
        })
    }

    fn tx<T>(&mut self, f: impl FnOnce(&Transaction, &str) -> Result<T>) -> Result<T> {
        if self.read_only {
            return Err(Error::ReadOnly);
        }
        let app = self.app.clone();
        let tx = self.conn.transaction()?;
        let out = f(&tx, &app)?;
        tx.commit()?;
        Ok(out)
    }

    /// Makes a session: its id.
    pub fn create(&mut self, s: &NewSession, by: By, now: i64) -> Result<String> {
        self.tx(|tx, app| create_in(tx, app, s, by, now, "created"))
    }

    /// Wants session `id` open or closed, from its `rev`: its new rev.
    pub fn set_intent(
        &mut self,
        id: &str,
        rev: i64,
        intent: Intent,
        why: &str,
        by: By,
        now: i64,
    ) -> Result<i64> {
        self.change(id, rev, by, now, "intent", |s| {
            let before = json!({"intent": s.intent.as_str()});
            (
                "intent = ?1".into(),
                vec![intent.as_str().to_string().into()],
                before,
                json!({"intent": intent.as_str(), "why": why}),
            )
        })
    }

    /// Names session `id` (None: no name of its own); `by_person`: a name
    /// the person gave, which the agent's never replaces.
    pub fn rename(
        &mut self,
        id: &str,
        rev: i64,
        title: Option<&str>,
        by_person: bool,
        by: By,
        now: i64,
    ) -> Result<i64> {
        let title_v: rusqlite::types::Value = title.map(|t| t.to_string()).into();
        self.change(id, rev, by, now, "renamed", |s| {
            (
                "title = ?1, title_by_person = ?2".into(),
                vec![title_v, i64::from(by_person).into()],
                json!({"title": s.title, "by_person": s.title_by_person}),
                json!({"title": title, "by_person": by_person}),
            )
        })
    }

    pub fn set_group(
        &mut self,
        id: &str,
        rev: i64,
        grp: Option<&str>,
        by: By,
        now: i64,
    ) -> Result<i64> {
        let v: rusqlite::types::Value = grp.map(|g| g.to_string()).into();
        self.change(id, rev, by, now, "grouped", |s| {
            (
                "grp = ?1".into(),
                vec![v],
                json!({"grp": s.grp}),
                json!({"grp": grp}),
            )
        })
    }

    pub fn set_archived(
        &mut self,
        id: &str,
        rev: i64,
        archived: bool,
        by: By,
        now: i64,
    ) -> Result<i64> {
        self.change(id, rev, by, now, "archived", |s| {
            (
                "archived = ?1".into(),
                vec![i64::from(archived).into()],
                json!({"archived": s.archived}),
                json!({"archived": archived}),
            )
        })
    }

    /// The agent's own id for session `id`, once it gives one: written once.
    pub fn set_agent_session_id(
        &mut self,
        id: &str,
        agent_session_id: &str,
        by: By,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let s = session_in(tx, id)?.ok_or(Error::Missing)?;
            if s.agent_session_id.as_deref() == Some(agent_session_id) {
                return Ok(());
            }
            if s.agent_session_id.is_some() {
                return Err(Error::Db(format!("{id} has its agent's id already")));
            }
            tx.execute(
                "UPDATE sessions SET agent_session_id = ?1, changed = ?2, rev = rev + 1 WHERE id = ?3",
                params![agent_session_id, now, id],
            )?;
            event_in(tx, app, now, Some(id), &s.machine, "agent_id", &json!({"agent_session_id": agent_session_id}), by)
        })
    }

    fn change(
        &mut self,
        id: &str,
        rev: i64,
        by: By,
        now: i64,
        what: &str,
        set: impl FnOnce(&Session) -> (String, Vec<rusqlite::types::Value>, Value, Value),
    ) -> Result<i64> {
        self.tx(|tx, app| {
            let s = session_in(tx, id)?.ok_or(Error::Missing)?;
            if s.rev != rev {
                return Err(Error::Conflict { rev: s.rev });
            }
            let (assign, mut values, before, after) = set(&s);
            let n = values.len();
            values.push(now.into());
            values.push(id.to_string().into());
            values.push(rev.into());
            let sql = format!(
                "UPDATE sessions SET {assign}, changed = ?{}, rev = rev + 1 WHERE id = ?{} AND rev = ?{}",
                n + 1,
                n + 2,
                n + 3
            );
            let changed = tx.execute(&sql, rusqlite::params_from_iter(values))?;
            if changed != 1 {
                return Err(Error::Conflict { rev: s.rev });
            }
            event_in(tx, app, now, Some(id), &s.machine, what, &json!({"before": before, "after": after}), by)?;
            Ok(rev + 1)
        })
    }

    /// Records a run of a session: its id.
    pub fn run_started(&mut self, r: &NewRun, by: By, now: i64) -> Result<i64> {
        self.tx(|tx, app| run_in(tx, app, r, by, now))
    }

    /// Run `run` seen again, now: its status and helper's version as seen.
    /// An event when its status changed.
    pub fn run_seen(
        &mut self,
        run: i64,
        status: Option<&str>,
        helper_version: Option<i64>,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let r = run_by_id(tx, run)?.ok_or(Error::Missing)?;
            tx.execute(
                "UPDATE runs SET seen = ?1, status = ?2, helper_version = COALESCE(?3, helper_version) WHERE id = ?4",
                params![now, status, helper_version, run],
            )?;
            if r.status.as_deref() != status {
                event_in(
                    tx,
                    app,
                    now,
                    Some(&r.session_id),
                    &r.machine,
                    "status",
                    &json!({"run": run, "terminal": r.terminal_id, "before": r.status, "after": status}),
                    By::Observer,
                )?;
            }
            Ok(())
        })
    }

    /// Run `run` ended, as `kind` says, for `why`.
    pub fn run_ended(
        &mut self,
        run: i64,
        kind: EndKind,
        why: &str,
        by: By,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let r = run_by_id(tx, run)?.ok_or(Error::Missing)?;
            if r.ended.is_some() {
                return Ok(());
            }
            tx.execute(
                "UPDATE runs SET ended = ?1, end_kind = ?2 WHERE id = ?3",
                params![now, kind.as_str(), run],
            )?;
            event_in(
                tx,
                app,
                now,
                Some(&r.session_id),
                &r.machine,
                "run_ended",
                &json!({"run": run, "terminal": r.terminal_id, "end": kind.as_str(), "why": why}),
                by,
            )
        })
    }

    /// Machine `name` as observed now: its state, its live holders, and
    /// whether its terminals were listed (`listed`: its facts are fresh).
    /// It settles again (`settled`) when it comes back, or a holder appears
    /// (herdr-core started again there).
    pub fn machine_seen(
        &mut self,
        name: &str,
        state: &str,
        holder_ids: Option<&[String]>,
        listed: bool,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let before = machine_in(tx, name)?;
            let connected = state == "connected";
            let holders: Vec<String> = match (holder_ids, &before) {
                (Some(h), _) => h.to_vec(),
                (None, Some(b)) => b.holder_ids.clone(),
                (None, None) => vec![],
            };
            let came_back = connected && before.as_ref().is_none_or(|b| b.state != "connected");
            let new_holder = holder_ids.is_some()
                && before
                    .as_ref()
                    .is_some_and(|b| holders.iter().any(|h| !b.holder_ids.contains(h)));
            let settled = if came_back || new_holder {
                Some(now)
            } else if connected {
                before.as_ref().and_then(|b| b.settled)
            } else {
                None
            };
            let seen = if listed { now } else { before.as_ref().map_or(0, |b| b.seen) };
            tx.execute(
                "INSERT INTO machines (name, state, holder_ids, settled, seen) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (name) DO UPDATE SET state = ?2, holder_ids = ?3, settled = ?4, seen = ?5",
                params![name, state, serde_json::to_string(&holders).unwrap_or_default(), settled, seen],
            )?;
            if before.as_ref().is_none_or(|b| b.state != state) || new_holder {
                event_in(
                    tx,
                    app,
                    now,
                    None,
                    name,
                    "machine",
                    &json!({"before": before.map(|b| json!({"state": b.state, "holders": b.holder_ids})), "state": state, "holders": holders}),
                    By::Observer,
                )?;
            }
            Ok(())
        })
    }

    /// Machine `name` (every machine: None) settles again from now:
    /// herdr-core is being updated there, so nothing is decided from its
    /// facts until it has been back a while.
    pub fn unsettle(&mut self, name: Option<&str>, now: i64) -> Result<()> {
        self.tx(|tx, _| {
            tx.execute(
                "UPDATE machines SET settled = ?1 WHERE (?2 IS NULL OR name = ?2) AND settled IS NOT NULL",
                params![now, name],
            )?;
            Ok(())
        })
    }

    /// An event of its own: what the reconciler would do, a violation, an
    /// adoption…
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

    /// Writes down action `kind` on `machine` (for `session`, if it's one
    /// session's) before it runs: its id, or None when the session has an
    /// unfinished action already (one thing at a time per session).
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
            let taken = match session {
                Some(s) => tx
                    .query_row("SELECT 1 FROM actions WHERE session_id = ?1", [s], |_| {
                        Ok(())
                    })
                    .optional()?
                    .is_some(),
                None => false,
            };
            if taken {
                return Ok(None);
            }
            tx.execute(
                "INSERT INTO actions (session_id, machine, kind, state, attempts, started) VALUES (?1, ?2, ?3, 'running', 0, ?4)",
                params![session, machine, kind, now],
            )?;
            let id = tx.last_insert_rowid();
            let mut d = detail.clone();
            if let Some(o) = d.as_object_mut() {
                o.insert("action".into(), json!(id));
                o.insert("kind".into(), json!(kind));
            }
            event_in(tx, app, now, session, machine, "acting", &d, by)?;
            Ok(Some(id))
        })
    }

    /// Action `id` is being tried again, now.
    pub fn action_again(&mut self, id: i64) -> Result<()> {
        self.tx(|tx, _| {
            let n = tx.execute(
                "UPDATE actions SET state = 'running', retry_at = NULL WHERE id = ?1",
                [id],
            )?;
            if n == 1 { Ok(()) } else { Err(Error::Missing) }
        })
    }

    /// Action `id` failed with `error`: it waits until `retry_at`.
    /// `counts`: a failure of its own (not the machine being busy or out of
    /// reach, which only waits), an event and one more attempt.
    pub fn action_failed(
        &mut self,
        id: i64,
        error: &str,
        retry_at: i64,
        counts: bool,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let a = action_in(tx, id)?.ok_or(Error::Missing)?;
            let attempts = a.attempts + i64::from(counts);
            tx.execute(
                "UPDATE actions SET state = 'waiting', attempts = ?1, retry_at = ?2, error = ?3 WHERE id = ?4",
                params![attempts, retry_at, error, id],
            )?;
            if counts {
                event_in(
                    tx,
                    app,
                    now,
                    a.session_id.as_deref(),
                    &a.machine,
                    "action_failed",
                    &json!({"action": id, "kind": a.kind, "attempts": attempts, "error": error, "retry_at": retry_at}),
                    By::Reconciler,
                )?;
            }
            Ok(())
        })
    }

    /// Action `id` is finished (`what`: "acted", done; "dropped", no longer
    /// needed or given up): deleted, and recorded in `events`.
    pub fn action_finished(
        &mut self,
        id: i64,
        what: &str,
        detail: &Value,
        by: By,
        now: i64,
    ) -> Result<()> {
        self.tx(|tx, app| {
            let a = action_in(tx, id)?.ok_or(Error::Missing)?;
            tx.execute("DELETE FROM actions WHERE id = ?1", [id])?;
            let mut d = detail.clone();
            if let Some(o) = d.as_object_mut() {
                o.insert("action".into(), json!(id));
                o.insert("kind".into(), json!(a.kind));
                o.insert("attempts".into(), json!(a.attempts));
            }
            event_in(
                tx,
                app,
                now,
                a.session_id.as_deref(),
                &a.machine,
                what,
                &d,
                by,
            )
        })
    }

    /// The reconciler's heartbeat: this process (`pid`), there since `since`.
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

    pub fn sessions(&self) -> Result<Vec<Session>> {
        let mut st = self
            .conn
            .prepare(&format!("SELECT {SESSION_COLS} FROM sessions ORDER BY id"))?;
        let rows = st.query_map([], session_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn session(&self, id: &str) -> Result<Option<Session>> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE id = ?1"),
                [id],
                session_row,
            )
            .optional()?)
    }

    /// The session of the agent's own id `agent_session_id` on `machine`.
    pub fn find(
        &self,
        agent: &str,
        machine: &str,
        agent_session_id: &str,
    ) -> Result<Option<Session>> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE agent = ?1 AND machine = ?2 AND agent_session_id = ?3"),
                params![agent, machine, agent_session_id],
                session_row,
            )
            .optional()?)
    }

    pub fn runs(&self) -> Result<Vec<Run>> {
        let mut st = self
            .conn
            .prepare(&format!("SELECT {RUN_COLS} FROM runs ORDER BY id"))?;
        let rows = st.query_map([], run_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn machines(&self) -> Result<Vec<Machine>> {
        let mut st = self
            .conn
            .prepare("SELECT name, state, holder_ids, settled, seen FROM machines ORDER BY name")?;
        let rows = st.query_map([], machine_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn actions(&self) -> Result<Vec<Action>> {
        let mut st = self
            .conn
            .prepare(&format!("SELECT {ACTION_COLS} FROM actions ORDER BY id"))?;
        let rows = st.query_map([], action_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The latest `limit` events (of `session` when given; of `what` when
    /// given), oldest first.
    pub fn events(
        &self,
        session: Option<&str>,
        what: Option<&str>,
        limit: i64,
    ) -> Result<Vec<Event>> {
        let mut st = self.conn.prepare(
            "SELECT id, at, session_id, machine, what, detail, by, app FROM events
             WHERE (?1 IS NULL OR session_id = ?1) AND (?2 IS NULL OR what = ?2)
             ORDER BY id DESC LIMIT ?3",
        )?;
        let rows = st.query_map(params![session, what, limit], |r| {
            let detail: Option<String> = r.get(5)?;
            Ok(Event {
                id: r.get(0)?,
                at: r.get(1)?,
                session_id: r.get(2)?,
                machine: r.get(3)?,
                what: r.get(4)?,
                detail: detail
                    .and_then(|d| serde_json::from_str(&d).ok())
                    .unwrap_or(Value::Null),
                by: r.get(6)?,
                app: r.get(7)?,
            })
        })?;
        let mut out: Vec<Event> = rows.collect::<rusqlite::Result<_>>()?;
        out.reverse();
        Ok(out)
    }

    /// Several changes in one transaction (the migration's).
    pub(crate) fn batch<T>(&mut self, f: impl FnOnce(&mut Batch) -> Result<T>) -> Result<T> {
        self.tx(|tx, app| f(&mut Batch { tx, app }))
    }
}

/// Changes made in one transaction (`Record::batch`).
pub(crate) struct Batch<'a> {
    tx: &'a Transaction<'a>,
    app: &'a str,
}

impl Batch<'_> {
    pub fn create(&mut self, s: &NewSession, by: By, now: i64) -> Result<String> {
        create_in(self.tx, self.app, s, by, now, "created")
    }
    pub fn run(&mut self, r: &NewRun, by: By, now: i64) -> Result<i64> {
        run_in(self.tx, self.app, r, by, now)
    }
    pub fn event(
        &mut self,
        at: i64,
        session: Option<&str>,
        machine: &str,
        what: &str,
        detail: &Value,
        by: By,
    ) -> Result<()> {
        event_in(self.tx, self.app, at, session, machine, what, detail, by)
    }
    pub fn find(
        &self,
        agent: &str,
        machine: &str,
        agent_session_id: &str,
    ) -> Result<Option<Session>> {
        Ok(self
            .tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE agent = ?1 AND machine = ?2 AND agent_session_id = ?3"),
                params![agent, machine, agent_session_id],
                session_row,
            )
            .optional()?)
    }
    /// Session `id` as today's window last left it (phase 1: the window
    /// still decides): its intent, name and group, changed at `changed`.
    pub fn mirror(
        &mut self,
        id: &str,
        intent: Intent,
        title: Option<&str>,
        grp: Option<&str>,
        changed: i64,
    ) -> Result<()> {
        let s = self
            .tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE id = ?1"),
                [id],
                session_row,
            )
            .optional()?
            .ok_or(Error::Missing)?;
        let title = if s.title_by_person {
            s.title.as_deref()
        } else {
            title.or(s.title.as_deref())
        };
        if s.intent == intent && s.title.as_deref() == title && s.grp.as_deref() == grp {
            return Ok(());
        }
        self.tx.execute(
            "UPDATE sessions SET intent = ?1, title = ?2, grp = ?3, changed = ?4, rev = rev + 1 WHERE id = ?5",
            params![intent.as_str(), title, grp, changed, id],
        )?;
        event_in(
            self.tx,
            self.app,
            changed,
            Some(id),
            &s.machine,
            "mirrored",
            &json!({"before": {"intent": s.intent.as_str(), "title": s.title, "grp": s.grp},
                    "after": {"intent": intent.as_str(), "title": title, "grp": grp}}),
            By::Migration,
        )
    }

    pub fn session(&self, id: &str) -> Result<Option<Session>> {
        Ok(self
            .tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE id = ?1"),
                [id],
                session_row,
            )
            .optional()?)
    }

    /// Whether a live run is in `terminal` on `machine` already.
    pub fn terminal_taken(&self, machine: &str, terminal: &str) -> Result<bool> {
        Ok(self
            .tx
            .query_row(
                "SELECT 1 FROM runs WHERE machine = ?1 AND terminal_id = ?2 AND ended IS NULL",
                params![machine, terminal],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    pub fn link_fork(&mut self, id: &str, parent: &str, at: Option<&str>) -> Result<()> {
        self.tx.execute(
            "UPDATE sessions SET forked_from_id = ?1, forked_at = ?2 WHERE id = ?3 AND forked_from_id IS NULL",
            params![parent, at, id],
        )?;
        Ok(())
    }
}

fn create_in(
    tx: &Transaction,
    app: &str,
    s: &NewSession,
    by: By,
    now: i64,
    what: &str,
) -> Result<String> {
    let id =
        s.id.clone()
            .unwrap_or_else(|| super::uuid7::new(now.max(0) as u64));
    let intent = if s.closed {
        Intent::Closed
    } else {
        Intent::Open
    };
    tx.execute(
        "INSERT INTO sessions (id, agent, machine, cwd, agent_session_id, intent, title, title_by_person, grp,
           forked_from_id, forked_at, changed, rev)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1)",
        params![
            id,
            s.agent,
            s.machine,
            s.cwd,
            s.agent_session_id,
            intent.as_str(),
            s.title,
            i64::from(s.title_by_person),
            s.grp,
            s.forked_from_id,
            s.forked_at,
            now
        ],
    )?;
    event_in(
        tx,
        app,
        now,
        Some(&id),
        &s.machine,
        what,
        &json!({"agent": s.agent, "cwd": s.cwd, "agent_session_id": s.agent_session_id, "intent": intent.as_str(),
                "forked_from_id": s.forked_from_id}),
        by,
    )?;
    Ok(id)
}

fn run_in(tx: &Transaction, app: &str, r: &NewRun, by: By, now: i64) -> Result<i64> {
    let (ended, kind) = match r.ended {
        Some((at, k)) => (Some(at), Some(k.as_str())),
        None => (None, None),
    };
    tx.execute(
        "INSERT INTO runs (session_id, machine, terminal_id, holder_id, helper_key, helper_version, started_by,
           started, ended, end_kind, status, seen)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            r.session_id,
            r.machine,
            r.terminal_id,
            r.holder_id,
            r.helper_key,
            r.helper_version,
            r.started_by.as_str(),
            r.started,
            ended,
            kind,
            r.status,
            now
        ],
    )?;
    let id = tx.last_insert_rowid();
    event_in(
        tx,
        app,
        now,
        Some(&r.session_id),
        &r.machine,
        "run_started",
        &json!({"run": id, "terminal": r.terminal_id, "holder": r.holder_id, "helper": r.helper_key,
                "started_by": r.started_by.as_str(), "ended": kind}),
        by,
    )?;
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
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
        "INSERT INTO events (at, session_id, machine, what, detail, by, app) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![at, session, machine, what, detail.to_string(), by.as_str(), app],
    )?;
    Ok(())
}

const SESSION_COLS: &str = "id, agent, machine, cwd, agent_session_id, intent, title, title_by_person, grp, archived, \
                            forked_from_id, forked_at, changed, rev";

fn session_row(r: &rusqlite::Row) -> rusqlite::Result<Session> {
    let intent: String = r.get(5)?;
    Ok(Session {
        id: r.get(0)?,
        agent: r.get(1)?,
        machine: r.get(2)?,
        cwd: r.get(3)?,
        agent_session_id: r.get(4)?,
        intent: Intent::parse(&intent),
        title: r.get(6)?,
        title_by_person: r.get::<_, i64>(7)? != 0,
        grp: r.get(8)?,
        archived: r.get::<_, i64>(9)? != 0,
        forked_from_id: r.get(10)?,
        forked_at: r.get(11)?,
        changed: r.get(12)?,
        rev: r.get(13)?,
    })
}

fn session_in(tx: &Transaction, id: &str) -> Result<Option<Session>> {
    Ok(tx
        .query_row(
            &format!("SELECT {SESSION_COLS} FROM sessions WHERE id = ?1"),
            [id],
            session_row,
        )
        .optional()?)
}

const RUN_COLS: &str = "id, session_id, machine, terminal_id, holder_id, helper_key, helper_version, started_by, \
                        started, ended, end_kind, status, seen";

fn run_row(r: &rusqlite::Row) -> rusqlite::Result<Run> {
    let by: String = r.get(7)?;
    let kind: Option<String> = r.get(10)?;
    Ok(Run {
        id: r.get(0)?,
        session_id: r.get(1)?,
        machine: r.get(2)?,
        terminal_id: r.get(3)?,
        holder_id: r.get(4)?,
        helper_key: r.get(5)?,
        helper_version: r.get(6)?,
        started_by: StartedBy::parse(&by),
        started: r.get(8)?,
        ended: r.get(9)?,
        end_kind: kind.as_deref().and_then(EndKind::parse),
        status: r.get(11)?,
        seen: r.get(12)?,
    })
}

const ACTION_COLS: &str =
    "id, session_id, machine, kind, state, attempts, retry_at, error, started";

fn action_row(r: &rusqlite::Row) -> rusqlite::Result<Action> {
    Ok(Action {
        id: r.get(0)?,
        session_id: r.get(1)?,
        machine: r.get(2)?,
        kind: r.get(3)?,
        state: r.get(4)?,
        attempts: r.get(5)?,
        retry_at: r.get(6)?,
        error: r.get(7)?,
        started: r.get(8)?,
    })
}

fn action_in(tx: &Transaction, id: i64) -> Result<Option<Action>> {
    Ok(tx
        .query_row(
            &format!("SELECT {ACTION_COLS} FROM actions WHERE id = ?1"),
            [id],
            action_row,
        )
        .optional()?)
}

fn run_by_id(tx: &Transaction, id: i64) -> Result<Option<Run>> {
    Ok(tx
        .query_row(
            &format!("SELECT {RUN_COLS} FROM runs WHERE id = ?1"),
            [id],
            run_row,
        )
        .optional()?)
}

fn machine_row(r: &rusqlite::Row) -> rusqlite::Result<Machine> {
    let holders: String = r.get(2)?;
    Ok(Machine {
        name: r.get(0)?,
        state: r.get(1)?,
        holder_ids: serde_json::from_str(&holders).unwrap_or_default(),
        settled: r.get(3)?,
        seen: r.get(4)?,
    })
}

fn machine_in(tx: &Transaction, name: &str) -> Result<Option<Machine>> {
    Ok(tx
        .query_row(
            "SELECT name, state, holder_ids, settled, seen FROM machines WHERE name = ?1",
            [name],
            machine_row,
        )
        .optional()?)
}

/// SQLite's own checks of a file: its pages, and its foreign keys.
fn checked(conn: &Connection) -> std::result::Result<(), String> {
    let ok: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if ok != "ok" {
        return Err(ok);
    }
    let mut st = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(|e| e.to_string())?;
    let bad = st
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .count();
    if bad > 0 {
        return Err(format!("{bad} rows point at nothing"));
    }
    Ok(())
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

    fn new_session(asid: &str) -> NewSession {
        NewSession {
            agent: "claude".into(),
            machine: "devdesk".into(),
            cwd: "/srv/shop".into(),
            agent_session_id: Some(asid.into()),
            ..Default::default()
        }
    }

    fn run_of(session: &str, terminal: &str, by: StartedBy) -> NewRun {
        NewRun {
            session_id: session.into(),
            machine: "devdesk".into(),
            terminal_id: Some(terminal.into()),
            holder_id: Some("h1".into()),
            helper_key: None,
            helper_version: None,
            started_by: by,
            started: 10,
            status: Some("idle".into()),
            ended: None,
        }
    }

    #[test]
    fn a_session_is_made_with_a_v7_id_and_its_event() {
        let mut r = Record::in_memory("0.3.0-test").unwrap();
        let id = r
            .create(&new_session("a1"), By::Person, 1_700_000_000_000)
            .unwrap();
        assert!(super::super::uuid7::is_v7(&id));
        let s = r.session(&id).unwrap().unwrap();
        assert_eq!(
            (s.intent, s.rev, s.agent_session_id.as_deref()),
            (Intent::Open, 1, Some("a1"))
        );
        let ev = r.events(Some(&id), None, 10).unwrap();
        assert_eq!(ev.len(), 1);
        assert_eq!(
            (ev[0].what.as_str(), ev[0].by.as_str(), ev[0].app.as_str()),
            ("created", "person", "0.3.0-test")
        );
    }

    #[test]
    fn a_change_from_an_old_rev_is_refused_and_nothing_is_written() {
        let mut r = Record::in_memory("t").unwrap();
        let id = r.create(&new_session("a1"), By::Person, 1).unwrap();
        // Two windows read rev 1; one closes it.
        assert_eq!(
            r.set_intent(&id, 1, Intent::Closed, "closed in Sheepy", By::Person, 2)
                .unwrap(),
            2
        );
        // The other, with its old copy, writes "open" over it: refused.
        assert_eq!(
            r.set_intent(&id, 1, Intent::Open, "a stale window", By::Person, 3),
            Err(Error::Conflict { rev: 2 })
        );
        let s = r.session(&id).unwrap().unwrap();
        assert_eq!((s.intent, s.rev, s.changed), (Intent::Closed, 2, 2));
        let whats: Vec<String> = r
            .events(Some(&id), None, 10)
            .unwrap()
            .into_iter()
            .map(|e| e.what)
            .collect();
        assert_eq!(whats, ["created", "intent"]);
    }

    #[test]
    fn each_change_bumps_rev_and_says_before_and_after() {
        let mut r = Record::in_memory("t").unwrap();
        let id = r.create(&new_session("a1"), By::Person, 1).unwrap();
        let rev = r
            .rename(&id, 1, Some("Fix the build"), true, By::Person, 2)
            .unwrap();
        let rev = r.set_group(&id, rev, Some("WIP"), By::Person, 3).unwrap();
        let rev = r.set_archived(&id, rev, true, By::Person, 4).unwrap();
        assert_eq!(rev, 4);
        let s = r.session(&id).unwrap().unwrap();
        assert_eq!(
            (
                s.title.as_deref(),
                s.title_by_person,
                s.grp.as_deref(),
                s.archived
            ),
            (Some("Fix the build"), true, Some("WIP"), true)
        );
        let ev = r.events(Some(&id), Some("renamed"), 10).unwrap();
        assert_eq!(ev[0].detail["before"]["title"], Value::Null);
        assert_eq!(ev[0].detail["after"]["title"], "Fix the build");
        assert_eq!(
            r.set_group("nope", 1, None, By::Person, 5),
            Err(Error::Missing)
        );
    }

    #[test]
    fn the_database_refuses_what_the_rules_forbid() {
        let mut r = Record::in_memory("t").unwrap();
        let id = r.create(&new_session("a1"), By::Person, 1).unwrap();
        // One session per agent session.
        assert!(matches!(
            r.create(&new_session("a1"), By::Person, 2),
            Err(Error::Db(_))
        ));
        // A fork of itself.
        let mut own = new_session("a2");
        own.id = Some("017f22e2-79b0-7cc3-98c4-dc0c0c07398f".into());
        own.forked_from_id = own.id.clone();
        assert!(matches!(r.create(&own, By::Person, 3), Err(Error::Db(_))));
        // A fork point without a parent.
        let mut point = new_session("a3");
        point.forked_at = Some("m1".into());
        assert!(matches!(r.create(&point, By::Person, 3), Err(Error::Db(_))));
        // A parent that isn't there.
        let mut orphan = new_session("a4");
        orphan.forked_from_id = Some("missing".into());
        assert!(matches!(
            r.create(&orphan, By::Person, 3),
            Err(Error::Db(_))
        ));
        // Two live runs the reconciler started: the second refused.
        r.run_started(&run_of(&id, "t1", StartedBy::Reconciler), By::Reconciler, 4)
            .unwrap();
        assert!(matches!(
            r.run_started(&run_of(&id, "t2", StartedBy::Reconciler), By::Reconciler, 5),
            Err(Error::Db(_))
        ));
        // A second copy found running (not the reconciler's) is a fact: kept.
        r.run_started(&run_of(&id, "t3", StartedBy::Sheepy), By::Observer, 6)
            .unwrap();
        // Two live runs in one terminal: refused; once ended, its id may come again.
        assert!(matches!(
            r.run_started(&run_of(&id, "t3", StartedBy::Outside), By::Observer, 7),
            Err(Error::Db(_))
        ));
        let t3 = r
            .runs()
            .unwrap()
            .into_iter()
            .find(|x| x.terminal_id.as_deref() == Some("t3"))
            .unwrap();
        r.run_ended(t3.id, EndKind::Quit, "its agent ended", By::Observer, 8)
            .unwrap();
        r.run_started(&run_of(&id, "t3", StartedBy::Outside), By::Observer, 9)
            .unwrap();
        // An end without its kind, and the other way round.
        assert!(
            r.conn
                .execute("UPDATE runs SET ended = 5 WHERE end_kind IS NULL", [])
                .is_err()
        );
    }

    #[test]
    fn a_run_seen_again_records_a_status_change_once() {
        let mut r = Record::in_memory("t").unwrap();
        let id = r.create(&new_session("a1"), By::Person, 1).unwrap();
        let run = r
            .run_started(&run_of(&id, "t1", StartedBy::Sheepy), By::Observer, 2)
            .unwrap();
        r.run_seen(run, Some("idle"), Some(7), 3).unwrap();
        r.run_seen(run, Some("blocked:auth"), None, 4).unwrap();
        r.run_seen(run, Some("blocked:auth"), None, 5).unwrap();
        let ev = r.events(Some(&id), Some("status"), 10).unwrap();
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].detail["after"], "blocked:auth");
        let run = &r.runs().unwrap()[0];
        assert_eq!(
            (run.seen, run.helper_version, run.status.as_deref()),
            (5, Some(7), Some("blocked:auth"))
        );
        // Ended once: a second end changes nothing.
        r.run_ended(run.id, EndKind::Lost, "its holder is gone", By::Observer, 6)
            .unwrap();
        r.run_ended(run.id, EndKind::Quit, "later", By::Observer, 7)
            .unwrap();
        let run = &r.runs().unwrap()[0];
        assert_eq!((run.ended, run.end_kind), (Some(6), Some(EndKind::Lost)));
    }

    #[test]
    fn a_machine_settles_when_it_comes_back_or_a_holder_appears() {
        let mut r = Record::in_memory("t").unwrap();
        let h1 = vec!["h1".to_string()];
        r.machine_seen("devdesk", "connected", Some(&h1), true, 10)
            .unwrap();
        let m = &r.machines().unwrap()[0];
        assert_eq!((m.settled, m.seen), (Some(10), 10));
        r.machine_seen("devdesk", "connected", Some(&h1), true, 20)
            .unwrap();
        assert_eq!(r.machines().unwrap()[0].settled, Some(10), "nothing new");
        // herdr-core updated: the old holder keeps its terminals, a new one starts.
        let both = vec!["h1".to_string(), "h2".to_string()];
        r.machine_seen("devdesk", "connected", Some(&both), true, 30)
            .unwrap();
        assert_eq!(r.machines().unwrap()[0].settled, Some(30));
        // Out of reach: not settled, its facts as old as they were.
        r.machine_seen("devdesk", "unreachable", None, false, 40)
            .unwrap();
        let m = &r.machines().unwrap()[0];
        assert_eq!(
            (m.state.as_str(), m.settled, m.seen, m.holder_ids.len()),
            ("unreachable", None, 30, 2)
        );
        r.machine_seen("devdesk", "connected", Some(&both), true, 50)
            .unwrap();
        assert_eq!(r.machines().unwrap()[0].settled, Some(50));
        let changes = r.events(None, Some("machine"), 10).unwrap();
        assert_eq!(
            changes.len(),
            4,
            "first seen, a new holder, out of reach, back"
        );
    }

    #[test]
    fn a_newer_sheepys_file_is_read_and_never_written() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        {
            let mut r = Record::open(&path, "t").unwrap();
            r.create(&new_session("a1"), By::Person, 1).unwrap();
            r.conn
                .pragma_update(None, "user_version", VERSION + 1)
                .unwrap();
        }
        let mut r = Record::open(&path, "t").unwrap();
        assert!(r.read_only);
        assert_eq!(r.sessions().unwrap().len(), 1);
        assert_eq!(
            r.create(&new_session("a2"), By::Person, 2),
            Err(Error::ReadOnly)
        );
        assert_eq!(r.beat(1, 1, 1), Err(Error::ReadOnly));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_fails_its_check_is_copied_aside_and_refused() {
        let dir = tempdir();
        let path = dir.join("sessions.db");
        {
            let mut r = Record::open(&path, "t").unwrap();
            let id = r.create(&new_session("a1"), By::Person, 1).unwrap();
            r.run_started(&run_of(&id, "t1", StartedBy::Sheepy), By::Observer, 2)
                .unwrap();
            // A run whose session is gone, written with the checks off.
            r.conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            r.conn.execute("DELETE FROM sessions", []).unwrap();
        }
        let Err(Error::Db(e)) = Record::open(&path, "t") else {
            panic!("opened")
        };
        assert!(
            e.contains("failed its check") && e.contains("point at nothing"),
            "{e}"
        );
        let aside: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("broken"))
            .collect();
        assert_eq!(aside.len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_heartbeat_is_one_row() {
        let mut r = Record::in_memory("0.3.0").unwrap();
        assert_eq!(r.heartbeat().unwrap(), None);
        r.beat(42, 100, 110).unwrap();
        r.beat(42, 100, 125).unwrap();
        assert_eq!(
            r.heartbeat().unwrap(),
            Some(Beat {
                app: "0.3.0".into(),
                pid: 42,
                since: 100,
                beat: 125
            })
        );
    }

    #[test]
    fn the_agents_id_is_written_once() {
        let mut r = Record::in_memory("t").unwrap();
        let mut fork = new_session("x");
        fork.agent_session_id = None;
        let id = r.create(&fork, By::Person, 1).unwrap();
        r.set_agent_session_id(&id, "b2", By::Observer, 2).unwrap();
        r.set_agent_session_id(&id, "b2", By::Observer, 3).unwrap();
        assert!(r.set_agent_session_id(&id, "c3", By::Observer, 4).is_err());
        assert_eq!(r.find("claude", "devdesk", "b2").unwrap().unwrap().id, id);
    }

    pub(crate) fn tempdir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sheepy-record-{}",
            super::super::uuid7::new(now_ms() as u64)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
