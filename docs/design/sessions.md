# Sessions: one source of truth

**Tenet.** Sheepy keeps one record of every session, and one part of Sheepy acts on it. What the person asked for (open, closed, its name, its group, what it was forked from) is kept, never guessed. What's running is observed, never kept as truth. Sheepy acts only to bring the two together, one action at a time, and writes down each action before and after it takes it. When it can't tell, it does nothing and says so.

## What went wrong

Today the window decides. Every few seconds it puts a picture together from five sources (herdr-core's terminals, each helper's state file, discovery, the conversation logs, and Sheepy's SQLite file) and decides what to reopen, what was closed, what quit, which helpers to move and which rows are forks. Each Sheepy app has its own SQLite file (`sheepy.db`, `sheepy-dev.db`), and each decides alone.

On 2026-12-18 that went wrong in five ways at once:

1. **Two apps, two records.** Sessions closed in the development build were still open in the installed app's file. When it thought they were lost, it reopened them.
2. **Lost was guessed.** herdr-core is two processes: the core, which Sheepy talks to, and a *holder*, which keeps the terminals running. Each holder has an id, new every time one starts. Sheepy records the holder each session ran under, and when a session goes missing it compares: the same holder still running means the agent ended (quit), a different one means herdr-core restarted and took the terminals with it (lost, so reopen). That rule predates how herdr-core updates now work. `herdr-core update` restarts the core but leaves the holder running, so terminals survive. The old holder is marked no longer current, and the next new terminal starts a new holder beside it. Updating herdr-core (16:46 UTC) kept every terminal. Three hours later, the first new terminals (19:46) started a new holder, and every session that had gone missing in the meantime (here, the ones the helper moves had just stopped) was taken for lost and reopened. They had quit or been closed; nothing had restarted.
3. **Blind overwrites.** Each window keeps its own copy of the records and writes whole records back. The development build's window still had sessions as open that its own file already had as closed or quit, and wrote lost over them. The file took the write without checking what it replaced.
4. **Moving to a new helper ended sessions.** A move stops the old helper, then starts the new one. Many at once ran into herdr-core's limit of 16 commands running at a time on a machine; the starts failed after the stops, and nothing tried again.
5. **Nothing stopped a second copy.** Both apps reopened the same sessions, so several conversations ran in two terminals at once.

Every one of these is a decision made from a partial picture by one of several deciders. The design below removes the several deciders and the guessing.

## One record, whatever runs it

Sessions don't depend on which Sheepy is running, or how many. There is one file per Mac, `~/.sheepy/sessions.db`, and every Sheepy uses it: the installed app, a development build, a second copy. No build has a file of its own and no build keeps session state anywhere else (no window storage, no per-build file). A development build is the same app; it sees and changes the same sessions.

The file holds two kinds of state, kept apart:

| Kind | What | Written by |
|---|---|---|
| **Intent** | What the person wants: a session open or closed, its name, group, archived, what it was forked from | The person's actions only (close, reopen, fork, rename, regroup, archive), from any Sheepy |
| **Facts** | What is: which terminal runs it, under which herdr-core holder, which helper, how a run ended, which machines answer | Only the observer and the reconciler, from herdr-core and the helpers |

Facts never change intent. A terminal that disappears doesn't make a session closed; a session closed in one Sheepy is closed in all of them.

The file is the source of truth for intent and the **aggregate of every source for facts**: herdr-core's terminals and events, each helper's state file, the agent's log, discovery. Each fact is written with the source it came from and when it was seen, so the window shows only this file, and any row can be explained.

## The schema

SQLite, in WAL mode, with foreign keys on and `PRAGMA user_version` for the schema version. Times are Unix milliseconds. `machine` is `''` for this computer, else the herdr-core machine's name. Only what something reads is kept; anything that's only there to explain goes in `events`.

**Ids.** A session's id is a UUIDv7, made by Sheepy when the session is created, before the agent has an id of its own. It's unique on every machine without coordination, and it sorts by creation time, so there's no `created` column. Sheepy puts it on the session's herdr-core terminal as the label `sheepy.session_id`, so the observer matches a terminal to its session by reading it, not by guessing. Rows that never leave this file (runs, actions, events) use SQLite's integer ids.

**Values.** Values Sheepy defines (`intent`, `started_by`, `end_kind`, an action's `state`) are checked. Values from elsewhere aren't: `agent` is whatever agent Sheepy runs (`claude` and `codex` today, more later), and a machine's `state` is whatever herdr-core reports.

```sql
-- A session, as the person sees it. Intent lives here.
CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,        -- UUIDv7, made by Sheepy
  agent            TEXT NOT NULL,           -- 'claude', 'codex', ...
  machine          TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  agent_session_id TEXT,                    -- the agent's own id for the conversation; null until it gives one
  intent           TEXT NOT NULL CHECK (intent IN ('open', 'closed')),
  title            TEXT,
  title_by_person  INTEGER NOT NULL DEFAULT 0 CHECK (title_by_person IN (0, 1)),
  grp              TEXT,
  archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  forked_from_id   TEXT REFERENCES sessions (id),
  forked_at        TEXT,                    -- the agent's id of the message or turn it was forked at; null for all of it
  changed          INTEGER NOT NULL,
  rev              INTEGER NOT NULL DEFAULT 1,  -- +1 at every change; changes are compare-and-set on it
  CHECK (forked_at IS NULL OR forked_from_id IS NOT NULL),
  CHECK (forked_from_id IS NULL OR forked_from_id <> id)
);
-- One Sheepy session per agent session.
CREATE UNIQUE INDEX sessions_agent_session
  ON sessions (agent, machine, agent_session_id) WHERE agent_session_id IS NOT NULL;

-- A run: one terminal a session ran (or runs) in. Facts.
CREATE TABLE runs (
  id             INTEGER PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions (id),
  machine        TEXT NOT NULL,
  terminal_id    TEXT,                    -- herdr-core's; null while it's being started
  holder_id      TEXT,                    -- the herdr-core holder it started under
  helper_key     TEXT,                    -- its helper's key: where its last state is read once the terminal is gone
  helper_version INTEGER,
  started_by     TEXT NOT NULL CHECK (started_by IN ('reconciler', 'sheepy', 'outside')),
  started        INTEGER NOT NULL,
  ended          INTEGER,
  end_kind       TEXT CHECK (end_kind IN ('quit', 'closed', 'lost', 'replaced')),
  status         TEXT,                    -- herdr-core's or the helper's: 'working', 'idle', 'blocked:auth', ...
  seen           INTEGER NOT NULL,        -- when it was last observed
  CHECK ((ended IS NULL) = (end_kind IS NULL))
);
-- The reconciler never starts a second copy: at most one live run it started per session.
CREATE UNIQUE INDEX runs_one_live
  ON runs (session_id) WHERE ended IS NULL AND started_by = 'reconciler';
-- One live run per terminal; herdr-core may give an ended terminal's id to a new one.
CREATE UNIQUE INDEX runs_terminal
  ON runs (machine, terminal_id) WHERE terminal_id IS NOT NULL AND ended IS NULL;
CREATE INDEX runs_session ON runs (session_id);

-- What the reconciler is doing and hasn't finished. Done, a row is deleted and
-- an event says what was done.
CREATE TABLE actions (
  id          INTEGER PRIMARY KEY,
  session_id  TEXT REFERENCES sessions (id),  -- null for a machine's action (a herdr-core update)
  machine     TEXT NOT NULL,
  kind        TEXT NOT NULL,                  -- 'resume', 'stop', 'move_helper', 'update_core'
  state       TEXT NOT NULL CHECK (state IN ('running', 'waiting')),  -- waiting: failed, to try again
  attempts    INTEGER NOT NULL DEFAULT 0,
  retry_at    INTEGER,
  error       TEXT,                           -- the last failure, shown in the window
  started     INTEGER NOT NULL                -- for the check that tells a stuck one
);
-- One unfinished action per session.
CREATE UNIQUE INDEX actions_one_per_session ON actions (session_id) WHERE session_id IS NOT NULL;

-- Each machine as last observed. Facts.
CREATE TABLE machines (
  name          TEXT PRIMARY KEY,       -- '' for this computer
  state         TEXT NOT NULL,          -- herdr-core's: 'connected', 'connecting', ...
  holder_ids    TEXT NOT NULL DEFAULT '[]',  -- JSON: the holders running now
  settled       INTEGER,                -- when its facts became trustworthy again (after connecting or a core restart)
  seen          INTEGER NOT NULL
);

-- The Sheepy acting on the record right now (one row), for the window to show and to tell a stuck one.
CREATE TABLE reconciler (
  one       INTEGER PRIMARY KEY CHECK (one = 1),
  app       TEXT NOT NULL,             -- version and build
  pid       INTEGER NOT NULL,
  since     INTEGER NOT NULL,          -- when it took the lock
  beat      INTEGER NOT NULL           -- its last pass
);

-- Everything that happened, never changed or deleted: the answer to "why is this here?".
CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  at          INTEGER NOT NULL,
  session_id  TEXT,
  machine     TEXT NOT NULL,
  what        TEXT NOT NULL,           -- 'created', 'intent', 'renamed', 'forked', 'run_started', 'run_ended',
                                       -- 'action', 'adopted', 'migrated', ...
  detail      TEXT,                    -- JSON: what changed, and why (an end's reason, an action's error, the fact's source)
  by          TEXT NOT NULL CHECK (by IN ('person', 'observer', 'reconciler', 'migration')),
  app         TEXT NOT NULL            -- which Sheepy wrote it: version and build, e.g. '0.3.0' or '0.3.0-dev'
);
CREATE INDEX events_session ON events (session_id, at);
CREATE INDEX events_what ON events (what, at);
```

**`started_by`.** `reconciler`: a run the reconciler started (from phase 2). `sheepy`: one in a terminal with Sheepy's labels, started by a window before the reconciler acts (today's runs, and so today's duplicates, which the record must be able to hold to show them). `outside`: anything else, such as `claude --resume` typed in a terminal. The one-copy index covers only the reconciler's, which is the code that can promise it.

**Matching, for now.** Today's terminals carry the agent's id (`sheepy.session`), or a helper key whose state file has it, not Sheepy's. Until the reconciler starts runs with `sheepy.session_id`, the observer matches a terminal to its session by `(agent, machine, agent_session_id)`, which the unique index makes one session.

### Why each column is there

Each one is read by something; nothing is kept only to explain (that's `events`).

| Column | Read by |
|---|---|
| `sessions.intent`, `machine`, `cwd`, `agent` | The reconciler: what should run, where, and how to resume it |
| `agent_session_id` | Resuming (`claude --resume <id>`); finding the log; one Sheepy session per agent session |
| `title`, `title_by_person`, `grp`, `archived` | The window; `title_by_person` stops the agent's title replacing a name the person gave |
| `forked_from_id`, `forked_at` | The window, to nest a fork under its parent; resuming a fork before its first message |
| `changed`, `rev` | Compare-and-set; the migration's "later change wins" |
| `runs.terminal_id`, `holder_id`, `seen` | The observer, to match facts to a run; telling lost from quit; fresh enough to act on |
| `runs.helper_key` | Reading the helper's last state (`exited`, why) after its terminal is gone: how a quit is told |
| `runs.helper_version` | Deciding which sessions to move to a new helper |
| `runs.status` | The window; sending to a session blocked by an error, not a dialog (Reliability) |
| `started_by` | The one-copy rule applies to copies Sheepy started; one started outside is shown, not stopped |
| `ended`, `end_kind` | The reconciler: `lost` is reopened, `quit`, `closed` and `replaced` aren't. Without it, every pass would have to work out again how a run ended, from facts that are gone by then (the terminal, the helper's last state). That re-guessing is what went wrong on 2026-12-18. |
| `actions.*` | Below; `started` for the check that an action isn't stuck |
| `machines.*` | Whether to act on a machine yet; which holders are alive |

### Why there's an `actions` table

The incident's worst part was a move that stopped a session, failed to start it again, and forgot about it. `actions` is how the reconciler doesn't forget:

- **Survives a crash or quit.** An action is written before it starts. A Sheepy that took over the lock finds a `running` action and finishes it (a move that stopped the helper but hasn't started the new one starts it) instead of leaving a session stopped.
- **Retries.** A failed action stays, `waiting`, with `retry_at` (2, 5, 15, 30 minutes, then hourly) and its last error.
- **One thing at a time per session.** The unique index refuses a second action on a session while one is unfinished: no resume racing a stop.
- **Shown.** The window shows "restarting", "resuming", "couldn't resume: <error>" from it.

It only holds what's unfinished, usually nothing. Finished actions are deleted and recorded in `events`.

### Where each fact comes from

| Column | Source | When sources disagree |
|---|---|---|
| `intent`, `grp`, `archived` | The person's action | Only the person changes them |
| `title` | The person's rename, else the agent's title from its log | A person's name wins |
| `forked_from_id`, `forked_at` | Sheepy, when the fork is made | Written once |
| `agent_session_id` | The helper's state file, else the agent's log | Written once |
| `runs.terminal_id`, `holder_id`, `machines.*` | herdr-core | herdr-core |
| `end_kind = 'quit'` | The helper's last state (`exited`) | The helper; herdr-core only for `lost` (below) |
| `helper_version` | The helper's state file | The helper |

A terminal the observer finds with no session (one labelled by an older Sheepy, or an agent started outside Sheepy) is **adopted**: a session is created for it, with intent open and an `adopted` event. That's the only time anything but a person's action creates a session, and it never changes an existing session's intent.

### Keeping it consistent

- **One way in.** Only `src-tauri/src/sessions/record.rs` opens the file. Each change is one function (`close`, `reopen`, `fork`, `rename`, `group`, `archive`, `run_started`, `run_ended`, ...) and one transaction that writes the row and its event together, or neither.
- **The database holds the rules that can be held there:** the checks and unique indexes above. A second Sheepy-started live run, a fork of itself, two sessions for one agent session, two unfinished actions for one session: each fails to write, whatever code tries.
- **No lost updates.** A change names the `rev` it was made from. If another Sheepy changed the session in between, the change is refused and the window shows the newer state; nothing is silently overwritten.
- **Every Sheepy sees every change.** The Sheepy that writes tells its window at once; the others check `PRAGMA data_version` twice a second (it changes only when another connection wrote) and reload what changed.
- **Schema versions.** Migrations only add. A Sheepy that finds a newer `user_version` than it knows opens the file read-only and says to update Sheepy, so an old copy can't write what it doesn't understand.
- **Checked at start.** `PRAGMA integrity_check` and `foreign_key_check` on opening; a failed check leaves the file untouched, copies it aside and says so.

## Who acts

Every Sheepy can change intent: closing, reopening, renaming and so on write to the record from whichever Sheepy you used. Only one Sheepy on each Mac *acts* on the record, meaning it starts, stops, resumes or moves sessions. That one is the **reconciler**.

### What the reconciler is

It's not a separate program. It's a background task in the Rust side of a Sheepy app (not in the window, so reloading the window doesn't touch it), and it does two jobs:

- **Observe.** It follows herdr-core's events on every machine and reads the helpers' state files and the agents' logs, and writes what it sees into `runs` and `machines`. Each fact is stored with where it came from and when.
- **Reconcile.** It runs a loop. Each pass reads intent (`sessions`) and facts (`runs`, `machines`), works out with one pure function, `decide(intent, facts) -> actions`, what differs from what you want (the rules below), and takes those actions. Each action goes in `actions` before it runs and again after.

A pass runs whenever something changes (you change intent, herdr-core reports a terminal starting or ending, a helper's state changes), and every 15 seconds anyway in case an event was missed. A pass with nothing to do takes milliseconds. Actions on one machine run one at a time; different machines run side by side.

### Which Sheepy runs it: the lock

The first Sheepy to start takes `~/.sheepy/reconciler.lock`. This is an OS file lock (`flock`) on that file, taken without waiting.

- **How long it's held:** for the whole life of that Sheepy process. It isn't taken per action or per pass. It's taken once at start and kept until that Sheepy quits.
- **When it's released:** the OS releases it the moment the process ends, whether it quit normally, crashed or was killed. Nothing is left behind to clean up: an empty lock file means nothing, and only an actual lock counts.
- **The other Sheepys** try to take it every 5 seconds. When the reconciling one quits, another takes over within 5 seconds. It finishes the unfinished actions the previous one left running (from `actions`) and carries on.
- **A Sheepy that's running but stuck** keeps the lock, because the OS only releases it when the process ends. So the reconciler writes a heartbeat (`reconciler` row: which Sheepy, its pid, last pass) at every pass. A window seeing a heartbeat older than a minute shows "Sheepy (version, pid) holding sessions isn't responding" with a button to quit it.
- **No Sheepy holds it** (for example, only a development build is running): nothing acts, facts aren't updated, and the window says so ("sessions as of 12:04; nothing is keeping them up to date").

This is separate from SQLite's own locking. Every write to `sessions.db` from any Sheepy is a short transaction (milliseconds), and SQLite makes them take turns.

A development build reads and writes the same record as the installed app. It doesn't try to take the lock unless started with `SHEEPY_RECONCILE=1`: it's the same state, but code under development shouldn't act on real sessions until asked to.

The window draws the record and nothing else, and never decides.

## How a run's end is known

Lost is decided from evidence, not inferred from what's missing:

| Evidence | End |
|---|---|
| The helper wrote its last state, `exited` with why (it does today) | **quit**: the agent ended. Not reopened. |
| Sheepy closed it (its `stop` action finished) | **closed** |
| Sheepy stopped it to start it again on a new helper (a `move_helper` action) | **replaced**: the next run follows |
| The terminal is gone, the helper wrote no last state, and the machine's herdr-core says its holder for that terminal is no longer running | **lost**: reopened if intent is open |
| Anything else: the machine is out of reach, herdr-core just restarted, the facts are older than a few seconds | Not decided: the run stays unended (`ended` null) and nothing is done until the facts are in. Unknown is never written as an end. |

herdr-core's holders: a run records the holder its terminal started under. A holder from before an update keeps its terminals, so a run is lost only when *its* holder is gone, not when another one appeared.

## The reconciler's rules

For each session, from its intent and the freshest facts:

| Intent | Facts | Action |
|---|---|---|
| open | one live run | none |
| open | no live run, last run quit | none: shown as ended; the person can reopen it |
| open | no live run, last run lost, seen within 14 days | **resume**, once, on its machine, in its folder, with its name and group |
| open | no live run, last run lost longer ago | **offer** to resume it |
| open | a run not yet decided (above) | none until it's decided |
| open | two or more live runs | **stop** every run Sheepy started after the first, and say so; one started outside Sheepy is shown, not stopped |
| open | one live run, idle on an older helper | **move** it to the current helper |
| closed | a live run | **stop** it (the person closed it; its terminal is still ending, or another app reopened it) |
| closed | no live run | none |
| any | its machine isn't connected | none: wait for it |

Each action checks again just before it runs: still needed, the machine still connected, no live run of the session anywhere (for a resume). An action that fails is tried again later (2, 5, 15, 30 minutes, then hourly) and shown in the window once, not at every try.

## Invariants

These are checked in tests, and the reconciler refuses an action that would break one:

1. **One live run per session**, across every machine. Sheepy can't start a second (`runs_one_live`); a second one started outside Sheepy is recorded and shown, not hidden.
2. **Closed stays closed** until the person reopens it.
3. **No action without fresh facts** from that machine (seen within the last few seconds, after any restart has settled).
4. **Every action is written down before it runs** (in `actions`) and recorded when it finishes (in `events`).
5. **An action never ends a session it can't bring back:** stopping a run to replace it (a helper move) is one action that ends with the session running again, or failed and retried; never one that stops and forgets.

## Moving to a new helper

A move is the reconciler's action, not the window's:

- Only when the helper is idle with nothing in the background or queued (as `outdatedHelpers` decides now).
- One at a time per machine, within herdr-core's limit of commands at once.
- Stop the old helper, start the new one on the same conversation, folder, name and group. If the start fails, the action stays running and the start is tried again until it succeeds or the person closes the session. The session is shown as "restarting", never as ended.
- Never from a development build without `SHEEPY_RECONCILE=1`.

## herdr-core updates

Updating herdr-core (src-tauri/src/core_update.rs) becomes a reconciler action too: while a machine's core is updating and for a short while after (until its machines have reconnected and its facts are fresh), every decision about that machine's sessions waits.

## Machines out of reach

A machine that isn't connected has no facts: its sessions are shown as they were last seen, marked out of reach, and nothing is decided about them. When it's back, the facts are read fresh before any action.

## The window

- Listens for `sessions` and draws it: the sidebar, the forks under their parents, the archived list.
- A session's row comes from one record, so it appears once, even while two runs exist (shown as a problem, being fixed).
- Commands change intent: `session_close`, `session_reopen`, `session_fork`, `session_rename`, `session_group`, `session_archive`. Each returns when the intent is written; the run follows.
- Nothing in the window starts, stops or resumes on its own: no `useEffect` that acts on sessions.

## From today's files

`sessions.db` is made from `sheepy.db` and `sheepy-dev.db` together, in one transaction. While the window still writes to them (phase 1), every pass brings in what's new there the same way, and a later change the window made to a session already in the record (closed, renamed, regrouped) is mirrored to it, keeping a name the person gave:

- A session in either file becomes one row; for intent, the later change wins, so a session closed in either after it was last opened is closed.
- Forks are the union (identical in both today); each becomes `forked_from_id` and `forked_at`.
- Each file's history becomes events with `by = 'migration'`, so nothing is lost from "why".
- Each session's last known state becomes one run, so a session lost before the record existed is known as lost: `open` or `closing`, an unended run in its last terminal (none if another session's run holds that terminal), for the observer to see or end; `quit`, `closed` or `lost`, an ended run of that kind. From then on runs are observed.

The old files are left as they are, unread, for a release. `sessions.db` has a name of its own so an older Sheepy, which still opens `sheepy.db`, can't write into it.

## Reliability

The record and the reconciler fix how Sheepy *decides*. Sheepy also has to keep working when the things under it misbehave: an expired sign-in, a busy machine, a stale status, a crash. Each failure below happened, or was seen, in December 2026.

| Failure | What happened | What Sheepy does |
|---|---|---|
| Two Sheepys deciding | Each reopened what the other had closed, so sessions ran twice | One record, one reconciler (above) |
| A new holder taken for a restart | Sessions that had quit were reopened | Lost needs evidence (above) |
| Stop, then a failed start | Sessions moved to a new helper ended for good | `actions`: the start is retried until it succeeds (above) |
| herdr-core's limit of 16 commands at once on a machine | Starts failed with "16 execs are running already" | A budget per machine (below); that error means try again, not failed |
| A blocked status that's out of date | An agent hit expired credentials once; its terminal stayed "blocked (auth)" after they were refreshed, and every message was refused | Blocked statuses are facts with a kind; an auth block isn't a dialog (below) |
| Restart in the chat leaving the helper | Restarting a session from its chat (to change effort, say) started the agent again in a plain terminal, not under the helper. The chat went on looking the same, but its messages were now typed into the terminal, so a blocked status refused them | Every session in a chat runs under the helper: restart, effort and model changes go through the helper's own restart (`move_helper`, with flags); only "Open in terminal" puts the agent in a terminal, and then its chat says so |
| Code written against an unreleased herdr-core | "Is it open already?" asked `hc ls --on`, which only herdr-core's main branch has; the latest release refuses it, so every take-over on another machine stopped at "can't tell". The stand-in played `--on`, so the tests passed | The stand-in plays the latest release, and every argument Sheepy sends is checked against the real latest herdr-core in CI (`scripts/real-machine.sh`); a newer feature is used only once a release has it, behind a fallback |
| Expired credentials on a machine | Sessions there failed one by one, each with its own error | One notice per machine (below) |
| A development build acting on real sessions | A hot reload changed the helper version and moved sessions | A development build doesn't act unless asked to (above) |
| A Sheepy that crashes or hangs | Its work stopped where it was | Another takes the lock and finishes its actions; a hung one is shown (above) |
| A window holding an old copy | It wrote lost over sessions already closed | Compare-and-set on `rev` (above) |

### A budget per machine

Every call Sheepy makes to a machine (reading helper states, sending, starting, stopping) goes through one queue per machine in the Rust side, at most 4 at once, so Sheepy never uses more than a quarter of herdr-core's 16. Reading facts doesn't need many calls anyway: the observer follows herdr-core's events and reads all helper states on a machine in one call. An action waits for a free slot instead of failing. "16 execs are running already" counts as busy: the call is tried again after a short wait, and is never reported as the action failing.

### Blocked, and why

herdr-core tells a terminal is blocked from what's on its screen: a question, a permission dialog, a sign-in error. Sheepy refuses to type into a blocked terminal, because typing could answer a dialog. That's right for a dialog and wrong for an error message: the agent is at an empty prompt, and typing is what retries.

- `runs.status` keeps herdr-core's status with its kind (`working`, `idle`, `blocked:question`, `blocked:auth`, ...), as a fact like any other.
- For `blocked:auth`, Sheepy sends the person's message anyway, using herdr-core's force option. It never does that for `blocked:question` or a permission dialog: those are answered with the buttons Sheepy shows.
- The agent's own error (the last line on screen) is shown with the session, not only "blocked".
- herdr-core keeping an auth block after the agent is back at its prompt is reported to herdr-core.

Sessions Sheepy runs through its helper don't have this problem: the helper talks to the agent through its protocol, not by typing. A session in a chat must never be in a plain terminal without the person knowing: one found that way (started outside Sheepy, or by an older Sheepy's restart) is shown as "in a terminal", with "Move to chat", which resumes it under a helper.

### A machine's credentials

When the agent's sign-in to its model service fails, it fails for every session on that machine at once. Sheepy shows it once, for the machine: "Claude on devdesk can't sign in: refresh its credentials". It's taken from the first session that reports it, not from each. Sheepy doesn't refresh credentials itself (that's the person's, and their company's, way of signing in), and doesn't retry the sessions' work on its own. When the next message to any session there works, the notice goes.

### Knowing it's right: a check that never stops

Each pass, the reconciler also checks the record against the invariants and the facts. Anything wrong is an event (`what = 'violation'`) and a notice, not a silent fix:

- two live runs of one session;
- a session open for over 10 minutes with no live run and no action for it;
- an action running for over 10 minutes;
- a live run with no session (should have been adopted);
- facts from a connected machine older than a minute.

These should never happen. If one does, there's a record of when and what, instead of finding out from missing sessions.

### Rolling it out

The reconciler takes over from the window in three releases, not one:

1. **Watching.** The record, the observer and the checks ship (`src-tauri/src/sessions/`; `sheepy-sessions` shows them from a terminal). The reconciler works out its actions and records them as `would` events, and what's off as `violation` events, each once while it holds, but takes none; the window still decides as now. Comparing the two shows where they differ, on real sessions, with no risk.
2. **Acting, with a switch.** The reconciler acts; the window stops deciding. Settings has "Sheepy restarts and stops sessions on its own", on by default. Off, the reconciler only shows what it would do, with a button for each.
3. **Only.** The window's deciding code (`src/lib/revive.js` and the effects that act) is removed.

Phase 2 is built behind `SHEEPY_RECONCILE=1` (`src-tauri/src/sessions/act.rs`; the person's actions in `src-tauri/src/person.rs`), without the Settings switch yet, and is tried by hand in Sheepy Test, a copy of Sheepy with its own folder, herdr-core and core (`scripts/sheepy-test.sh`, [docs/testing-sessions.md](../testing-sessions.md)). `scripts/real-update.sh` checks its herdr-core update, a take-over and a resume against a real herdr-core and machine.

## Testing

- The rules as one pure function, `decide(intent, facts) -> actions`, tested for every row of the table and the invariants (property tests over random intents and facts).
- Scenarios against the herdr-core stand-in: two Sheepys at once, a herdr-core update, a holder change, a machine that drops out mid-action, a start that fails after a stop, 20 helper moves at once against a limit of 16, a terminal left blocked by an auth error, a Sheepy killed mid-action, a hung Sheepy holding the lock.
- The checks (Reliability) run after every scenario: a scenario passes only with no violation.
- The real herdr-core in a home of its own, with a machine (scripts/real-machine.sh, in CI) for the lists, records and holders the observer reads.
- No test or development build reaches real sessions.

## Alternatives considered

- **Keep deciding in the window, with one shared file.** Fixes the two-records problem only. Two windows (two apps, or one window reloading) still decide at once.
- **herdr-core's documents** (`doc.get`/`doc.set`: versioned, compare-and-set, kept by each machine's core, with change events). The record would live with the sessions on each machine and be shared by every client, even several Macs. Worth it later; for now its API is internal (not a CLI command), a machine out of reach couldn't have its intent changed, and one Mac with one record is enough.

## Taking over

Taking over a session that runs outside Sheepy (a `claude --resume` in a terminal) becomes a `take_over` action, like a move: it adopts the outside run, then does what a move does. It checks again that the conversation isn't open anywhere else, writes itself to `actions` before stopping anything, stops the outside copy, starts the session in a helper, and, if the start fails, stays and tries again; the session is shown as "taking over", never as ended. A machine whose herdr-core can't answer the check (one too old for a command it needs) fails the action with that reason and leaves the outside copy running.

## Decisions

Each can be changed later; none is built into the schema.

1. A second live run Sheepy didn't start is shown, not stopped.
2. A session lost while its machine was out of reach is reopened when the machine is back if it was seen running within the last 14 days; after that, it's offered.
3. Quitting the agent (`/exit`) leaves the session open and ended, as now.
4. Runs, actions and events keep SQLite's integer ids; only sessions, which leave the file (labels, the window), get a UUIDv7.
5. A development build observes and reconciles only with `SHEEPY_RECONCILE=1`.
