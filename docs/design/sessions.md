# Sessions: herdr-core is the truth

Sheepy runs agent sessions (Claude Code, Codex) on this computer and on
machines it reaches over ssh. This doc says how Sheepy knows what each
session is, what it keeps, and what it does on its own. The plan, with its
numbered decisions, is `sessions-plan.md`; the choices made while building
it are `sessions-questions.md` (cited here as "question N"); trying it by
hand is `../testing-sessions.md`.

## Words used here

- **herdr-core**: the program that keeps terminals running, on this
  computer and on each machine, whether Sheepy runs or not. Sheepy drives
  it through its command line (src-tauri/src/hc.rs `bin`: `SHEEPY_HC`,
  else `~/.local/bin/herdr-core`, else the one on the PATH).
- **Machine**: a computer herdr-core reaches over ssh, by its name (`vps`,
  `devdesk`). This computer is `""` in the code and "this computer" on
  screen (decide.rs `place`).
- **Terminal**: one of herdr-core's. It has an address (`t3` here, `vps/t3`
  on vps), a start time (`created_ms`), a state (`live` or `finished`),
  the reason and exit code it finished with, and labels: names and values
  Sheepy writes on it.
- **Holder**: herdr-core's process that holds the terminals. A **kept**
  terminal (`run --keep`) is one herdr-core starts again when it loses it
  with its holder.
- **Conversation**: an agent's conversation, known by the agent's own id
  for it (Claude Code's session id, Codex's thread id). The code calls the
  id `agent_session_id`.
- **Session**: a conversation as Sheepy shows it: running in a terminal,
  or ended and kept in the archive.
- **Helper**: `src-tauri/src/sheepy_agent.py`, which runs the agent for
  Sheepy's chat, in a kept terminal. A session in a plain terminal has
  none.
- **The record**: `sessions.db`, Sheepy's own SQLite file
  (src-tauri/src/sessions/record.rs).
- **The reconciler**: the loops that compare what herdr-core says with the
  record and act on the difference (src-tauri/src/sessions/).
- **Final end**: an end herdr-core won't undo: the terminal finished, and
  herdr-core won't start it again.

## herdr-core is the truth

herdr-core is the source of truth for every session that has a terminal.
Sheepy is an interface to it: it starts, resumes, regroups, forks and ends
sessions through herdr-core, and keeps nothing herdr-core already holds. A
live or recently finished session is its terminal and its labels
(sessions/view.rs). Sheepy's record keeps only what herdr-core can't: the
archive (sessions with no terminal any more), forks (links between
conversations, forever), room for per-conversation features, a journal of
the actions that take more than one step, history, and backups.

Three tenets decide every question, in this order (sessions-plan.md):

1. **Truthful.** What Sheepy shows is what herdr-core and the agents say
   now, or it says plainly that it doesn't know yet ("checking…").
2. **Reliable.** A session is never lost, never duplicated, never started
   again after a close, and never ended without the person's say, whatever
   crashes, restarts or drops.
3. **Simple.** The smallest design that's truthful and reliable, using
   what herdr-core already does.

herdr-core decides what runs and how it ended: a terminal's `state`, its
`reason` (`exited`, `killed`, `signaled`, `holder_lost`,
`stopped_by_restart`, `server_stop`, `host_shutdown`, `spawn_pending`),
its exit code, and the status its program reports. Sheepy holds these in
memory to show them and keeps no copy of them that could disagree; once
herdr-core forgets a finished terminal, the archive keeps why it ended.

A helper tells herdr-core two things (the header of sheepy_agent.py):

- **Its status** (OSC 7501, a control sequence a program prints to its
  terminal): `working`; `blocked` with kind `question` (the agent asks)
  or `permission` (it wants a permission), never `auth`; or `idle`.
- **How to resume it** (OSC 7577): the command that starts the same
  conversation under the helper again, with its model and effort. The
  helper sends it at start, on every change, and every 30 s. herdr-core
  takes at most 64 arguments in an 8192-byte report, so the helper runs
  from a copy of itself in its folder (`~/.sheepy/agents/<key>/helper.py`,
  readable by the person alone), started by a three-line boot
  (helper_boot.py; question 13).

When a helper's holder is lost, herdr-core starts the helper again from
that command, on the same conversation. Sheepy does nothing meanwhile: it
acts only on final ends.

## Identity

Sheepy has no ids of its own.

- A live session is its terminal: its address and its `created_ms`. An
  address can be used again; a start time can't, on one herdr-core
  (question 1). Every action reads the terminal again and acts only when
  both still match (act.rs `same`).
- Across terminals (a restart, a resume, a move to the chat) a session is
  its conversation: machine, agent and `agent_session_id`. That's the key
  of the archive, the forks and the extras.
- The conversation's id comes from, in order: the helper's state file, the
  terminal's `sheepy.agent_session_id` label, then a `--resume <id>` in
  its command line or its foreground program's (view.rs `session_of`).
  The reconciler writes the label as soon as the id is known, and again
  when it changes (`/clear` starts a new conversation): decide.rs
  `Plan::Label`. The label `sheepy.session`, which today's Sheepy writes,
  is read, never written, and removed when the terminal is labelled again.
- A chat before its first message has no conversation yet: it's its
  terminal alone. The journal and the history name it by its address until
  it has one.
- Its agent is its `sheepy.agent` label, else the helper's, else its
  program's name.
- Its name is its title, else its folder's name (act.rs
  `Conversation::name`; src/lib/reconciler.js `conversationName`). An id is
  never a name or a label on screen. It appears in one place: inside a
  command to copy, in the errors of a move to the chat that can't go on by
  itself (lib.rs `resume_command`; question 22).

## What Sheepy keeps

For each fact about a session, where it lived before (what `main` keeps
today, in `~/.sheepy/sheepy.db` for the app and `sheepy-dev.db` for
development builds: src-tauri/src/store.rs) and where it lives now.

| Fact | Before: `sheepy.db`, `sheepy-dev.db` | Now |
|---|---|---|
| What runs, and where | `sessions.state` `open`, with `address`, `holder` (the herdr-core holder it ran under) and `seen` (when the window last saw it): the window's copy | herdr-core: a `live` terminal, its address, `created_ms` and `pid`; its status; the helper's state file. Nothing in the record |
| How it ended | `state` `quit` or `lost`, with `why` | herdr-core's finished terminal (`reason`, `exit_code`, `finished_ms`), for a day at most; then `archive.why` and `archive.ended`, written once the end is final |
| Closed or not | `state` `closing`, then `closed` | the journal's close while its terminal ends; then `archive.closed` = 1, why "closed in Sheepy" |
| Its name | `sessions.title` | the `sheepy.title` label; `archive.title` once it has no terminal |
| Its group | `sessions.grp` | the `sheepy.group` label; `archive.grp` |
| Its folder, machine, agent | `sessions.cwd`, `machine`, `agent` | herdr-core's `cwd`, the terminal's machine, the `sheepy.agent` label; the archive's columns |
| Its conversation id | `sessions.session`, the table's key; the `sheepy.session` label | the `sheepy.agent_session_id` label and the helper's state; with machine and agent, the key of `archive`, `forks` and `extras` |
| Fork links | `forks`: `session`, `parent`, `at`, the parent's `title`, `made` | the record's `forks`, written once, never changed; on a live fork's terminal, the labels `sheepy.forked_from` and `sheepy.forked_at` mirror it |
| Its helper | nothing | the labels `sheepy.helper` (its key, which names its folder) and `sheepy.agent` |
| History | `events`: each change of `state` (`from_state`, `to_state`, `why`) | herdr-core's events while it has a terminal; the record's `events`: what Sheepy did and saw, and who did it |
| A step under way | the `closing` state alone | `actions`, the journal |
| Which Sheepy acts | none: each window decided (src/lib/revive.js) | `reconciler.lock` in Sheepy's folder; the record's `reconciler` row, with its heartbeat |
| Per-conversation values | nothing | `extras` (nothing writes it yet) |
| How long things took | `timings`, for a month | the same `timings` in `sheepy.db` (store.rs, timing.rs) |

Until this Sheepy acts (see "Rollout"), the window keeps today's files as
`main` does, and the record takes in what's new in them at each start
("From today's files"). The window also goes on writing new fork links to
`sheepy.db`, acting or not (App.tsx `newLinks`), so a Sheepy that stops
acting finds them there; it reads them only while this Sheepy doesn't
act. While it acts, every fork link the window shows is the record's,
from `sessions_state` (src/lib/forks.js `linksOf`): a fork's Forked tag
and its place under its parent in the sidebar, and "Forked from …" in its
chat. So is what the window knows of a parent that isn't running: its
name, and the folder and group it's resumed in (`recordsIn`); a parent
that runs is as herdr-core has it now. Until the record's first answer
there are no links. A fork whose own id isn't known yet is a fork by its
helper's word (`helper.fork`), acting or not.

## The record

`sessions.db` in Sheepy's folder: `~/.sheepy`, or the folder SHEEPY_DIR
names (hc.rs `dir_name`: `.sheepy` followed by letters, digits, `-` or `_`,
as a test setup's `~/.sheepy-test`). One record for every Sheepy on a Mac,
the app and development builds alike. Schema version 2 (record.rs
`SCHEMA`, `VERSION`); `Record::open` brings a version 1 record, which only
development builds of this work wrote, up to 2 (`migrate_v1`).

### `archive`: sessions with no terminal

One row per conversation that has no terminal any more, written when its
end is final, so Resume works after herdr-core forgets it, and a close
stays a close.

- `machine`, `agent`, `agent_session_id`: the conversation (the key).
- `cwd`: its folder, to resume it there.
- `title`, `grp`: its name and group, as its terminal's labels had them.
- `closed`: 1 when the person closed it, 0 when it ended on its own.
- `why`: why it ended, in words for people ("closed in Sheepy", "its
  agent quit"; "End notices").
- `ended`: when. A row written at or after a finished terminal's end means
  that end is told already; view.rs shows the row then, not the terminal.

The person's close writes a closed row (person.rs); the reconciler writes
an ended one (decide.rs `Plan::Archive`); the migration writes both kinds.
A row goes when its conversation runs again: a resume removes it
(person.rs `end`, "it runs again"), and the reconciler removes an ended
one (`Plan::Tidy`). A close's row with its conversation running is never
tidied away: it's the `closed_running` violation (question 3).

### `forks`: links between conversations

- `machine`, `agent`, `agent_session_id`: the fork's conversation.
- `parent`: the conversation it was forked from (never itself).
- `at`: the point it was forked at (a message's or a turn's id), or none
  for the whole conversation.
- `made`: when.

Written once and never changed: another parent for the same fork is
refused ("a fork's parent never changes"). The reconciler writes it from a
live terminal's `sheepy.forked_from` label once the fork has its own
conversation (`Plan::Fork`); the migration brings today's links. The label
is a mirror. A fork's terminal without it gets it back from the record
(`Plan::LabelFork`: a terminal herdr-core started again keeps its labels,
but a new one for the same fork has none); a label that disagrees is the
`fork_mismatch` violation, and the record wins (view.rs `sessions`).

### `extras`: values per conversation

`machine`, `agent`, `agent_session_id`, `key` (1 to 64 characters),
`kind` (`text`, `int`, `bool` or `json`), `value` (checked against its
kind) and `changed`. Room for what's added later (a pin, a note, a
setting) without a change of schema. Nothing outside the tests writes it
yet.

### `actions`: the journal

An action that takes more than one step is written down while it runs, so
the reconciler leaves its session alone meanwhile, and one a Sheepy left
part way is finished.

- `id`; `machine`; `kind`: `close`, `reopen`, `take_over` (a move to the
  chat), `to_terminal` (Open in terminal), `move_helper` (to another
  helper, or a restart in the chat), `retry`, `stop_copy`, `archive` (a
  shell ended, then the archive row) or `core_update`.
- `session`: the conversation, or the terminal's address before it has
  one. One unfinished action per session on a machine (the index
  `actions_one_per_session`).
- `state`: `running`, or `waiting` to be tried again.
- `step`: how far it got (`ended`, `archived`; `unsure` when a reply was
  lost and Sheepy can't tell what happened).
- `detail`: its owner (the pid and start of the Sheepy doing it), the
  terminal's address and `created_ms`, the conversation (machine, agent,
  id, folder, title, group), and the kind's own values.
- `attempts`, `retry_at`, `error`: for one that failed and waits.
- `started`.

A finished action's row is deleted, and its outcome written as an event:
`acted`, `dropped` (no longer needed, with why) or `failed`.

### `reconciler`: which Sheepy acts

One row: `app` (which Sheepy), `pid`, `since` and `beat`, its heartbeat,
written every 5 s by the reconciler's main loop (watch.rs). The window
says when it's over a minute old ("The window").

### `events`: history

`at`, `session` (the conversation, or an address), `machine`, `what`,
`detail` (JSON), `by` and `app` (which Sheepy wrote it), indexed by
session and by what. `by` is `person`, `reconciler` or `migration`; the
schema also allows `observer`, which nothing writes. What's written:
`archived`, `unarchived`, `forked`, `labelled`, `labelled_fork`,
`action`, `action_failed`, `acted`, `dropped`, `failed`, `retried`,
`herdr_core` (a step of an update), `violation`, `would` (what a Sheepy
that only watches would do), `migrated`, `migrated_new`,
`migrated_files` and `restored`. `sheepy-sessions events CONVERSATION`
prints one session's.

Every event is also written, as it's recorded, to the event log beside
the record: `events/<year>-<month>.jsonl` (UTC), one JSON line each with
all its fields and its `id`, in the order recorded. It's written after
the event's commit, under the log's own lock, so two writers never write
one twice and an event rolled back is never in it; `events/logged` says
how far it got (a Sheepy stopped between the two may write a few again:
read each `id` once). A record opened by a Sheepy from before the log
writes everything it holds there first. Sheepy never removes the log.
Once a day, after the copy, the record lets go of events over 30 days old
(`trim`, `KEEP_EVENTS_MS`) that are in the log already, but for
`migrated_files`, which it reads however old. So the whole timeline is
the log's files; the record holds the last month and what it still
reads.

### How it's written

SQLite in WAL mode with `synchronous=FULL`: a write that returned is on
disk. Every change is one transaction with its event. A write waits up to
5 s for another writer. On opening, SQLite's integrity and foreign-key
checks run; a file that fails them is set aside (`sessions.db.broken-<ms>`)
and the newest good copy put in its place (a `restored` event); with no
good copy, it isn't opened. A copy is made each day (`backup`, SQLite's
backup API) in `backups/`, the last 7 kept (`KEEP_BACKUPS`). A record of a
newer schema than this Sheepy knows opens to read only ("a newer Sheepy's
record: update Sheepy to change it"). The window reads with
`Record::reader`: read only, without the checks, so it never waits on
them.

## What Sheepy does on its own

The reconciler (src-tauri/src/sessions/watch.rs, decide.rs, act.rs,
check.rs) runs in the app, or without a window as `sheepy-sessions run` in
a test setup.

### Which Sheepy, and whether it acts

- One per Mac: the Sheepy holding `reconciler.lock` in Sheepy's folder (an
  OS file lock) runs the loops. Another one tries the lock every 5 s
  (`LOCK_RETRY`). Every Sheepy writes the person's actions, lock or not.
- The app always runs the loops; a development build only with
  `SHEEPY_RECONCILE=1` (watch.rs `enabled`).
- It acts only with `SHEEPY_RECONCILE=1` (act.rs `acting`). Otherwise it
  only watches: it writes what it would do, once each while it holds, as
  `would` events, and changes nothing.

### What it sees

- herdr-core's picture from the window's `events --json` stream: a full
  snapshot, labels and command lines included, then every change, for
  this computer's terminals and every machine's (lib.rs `follow_core`
  feeds watch.rs `seen`; view.rs `Picture`).
- Each machine's state from `machine ls --json`, every 5 s
  (`MACHINES_EVERY`).
- Each machine's helpers' state files, in one call per machine (agentd.rs
  `STATES`), waited for 30 s at most (`HELPERS_WAIT`).
- The archive, the forks and the journal, from the record.

### One loop per machine

Each machine (this computer too) has its own loop on its own connection to
the record. It runs a pass at least every 15 s (`EVERY`), sooner when
herdr-core's picture changes there, and not twice within 2 s
(`AT_LEAST`). A machine whose look fails keeps its error on its own
sessions and is tried again after 5 s, 15 s, 30 s, then every minute
(watch.rs `retry_after`); no other machine waits for it.

A machine's facts count only once it has **settled**: connected for 10 s
in its current connection, its helpers read in that connection (decide.rs
`settled`, `SETTLE_MS`). A connection begins when Sheepy first sees it
connected (question 7). Nothing is decided or checked on a machine until
then, nor while herdr-core is updated there.

### A pass

1. Decide (decide.rs `decide`): a plan for each of the machine's sessions
   that needs one. A session with an action under way is skipped.
2. Check (check.rs), on a settled machine. What it finds is kept for the
   window ("The check on every pass").
3. Act on the plans (act.rs `act`), or write them as `would` events.

The plans:

- **Label**: a running session of Sheepy's whose conversation isn't its
  `sheepy.agent_session_id` label gets the label.
- **LabelFork**: a running fork whose terminal has no fork label gets the
  record's link as labels.
- **Fork**: a running terminal labelled as a fork the record doesn't have:
  the link is written.
- **Tidy**: a conversation that runs again loses its ended archive row
  ("it runs again"), and its old finished terminals are removed.
- **MoveHelper**: a session on an older helper (its `VERSION`, now 14)
  moves to the current one while idle: idle in the helper's state, and
  idle or no status in herdr-core's. It goes on with the model and effort
  its turns ran on ("Restart in the chat" below).
- **Retry**: a failed helper is started again (below).
- **Archive**: a final end that isn't a close is archived and told ("End
  notices").
- **StopCopy**: a conversation running twice, where a later copy carries
  Sheepy's labels: that copy is stopped and the oldest kept ("Stopped a
  second copy of “name” on vps: one copy runs."). A copy outside Sheepy
  is never stopped.

A live terminal herdr-core is starting again (no pid yet, with a reason)
is **recovering**: Sheepy leaves it to herdr-core.

### A helper that fails

A helper's state names its pid, its machine's boot (`boot`: Linux's
`/proc/sys/kernel/random/boot_id`, a Mac's `kern.bootsessionuuid`) and
when its process began (`started`). Whether it still runs (agentd.rs
`helper_runs`, under `RUNNING_WITH`, `STATE_OF` and `CLEAN`): not if its
state names another boot than the machine's now (a restart ended it,
whatever has its pid now); else its pid runs and its command line names
its folder. Where ps can't be asked, a running pid is taken to be the
helper, and said to be unsure. A state without `boot` (older helpers) is
told by its pid and command line alone. The helper writes its state whole
and on disk (a temporary file, fsync, then put in place: 0.5 ms more a
write, measured), and a state or event it can't write (a full disk) is said
once on its terminal while the helper and its agent go on; the next change
writes it in full. How each way a helper can end is seen:

| How it ended | What's left | How it's seen |
|---|---|---|
| Its machine restarted | its state, not exited, an old pid | `boot` differs: gone at once; else its pid runs nothing, or another program (command line) |
| herdr-core restarted | its state, not exited | herdr-core starts it again from its OSC 7577 report (its terminal is `recovering` meanwhile); its old pid runs nothing |
| Killed (any signal) | its state, not exited | its pid runs nothing: `gone`; a shell in its kept terminal's place is `not_recovered` |
| No python3 | no state | its terminal ends at once (exit 127): `wait_ready` says so, and the session starts in a terminal |
| A full disk | the last state, whole | it goes on; the state is written once it can be |
| A state half written | none: written whole, on disk first | a state that can't be read claims nothing (`RUNNING_WITH` matches its text) and goes with its folder after 25 hours (`CLEAN`) |

A helper has failed when its terminal finished with an error, a non-zero
exit code, or by a signal; or when herdr-core put a shell in the kept
helper's place (decide.rs `crashed`). herdr-core does that for a helper
killed by a signal, one lost again at once, or one whose folder is gone
(question 29). view.rs calls such a terminal `not_recovered`: a live
terminal with a helper's key, at its shell's prompt (`at_its_shell`,
herdr-core's own test).

- It's started again after 5 s, then after 30 s (`retry_after_ms`), on the
  same conversation, the way Resume starts one (`Hands::start`, lib.rs
  `resume_grouped`): in the chat, else in a terminal.
- A shell in its place is ended first, read again just before, and only
  while it's still at its prompt; one that runs something is left as it
  is ("its terminal runs something now: left as it is", act.rs
  `end_shell`).
- Each retry is a `retried` event: the terminal (its address and
  `created_ms`), whether its shell was ended first (`stop`), and where the
  conversation started, or why it didn't. watch.rs `retries` reads the
  last 500 into `decide::Retried`. Retries count within 30 minutes
  (`RETRY_WINDOW_MS`); a start that fails counts too.
- When the start fails after Sheepy ended the shell, herdr-core reports
  that end as `killed`. It's still the helper's: decide.rs takes a
  finished terminal a `retried` event names, by address and `created_ms`,
  for `not_recovered`, so it's started again, then archived in the
  helper's words, never "it was stopped outside Sheepy". A later terminal
  at the same address, killed by the person, is still a stop.
- After 2 retries (`RETRIES`) it's ended, archived and told: "its helper
  stopped and didn't come back; it was started again 2 times".

An agent that quit with code 0 (`/exit`), a kill, and a session in a plain
terminal aren't retried: their end is final, archived and told at once.

### Acting

- In a pass, the journal's due actions on that machine come first, then
  the plans: 4 at most (`PER_PASS`).
- Each one reads its terminal again (`get`) and acts only while it's the
  same terminal in the state the plan saw. A start first checks the
  conversation runs nowhere, on the whole machine (lib.rs `open_in`).
- Plans of one step (a label, a fork's link, an archive row, a tidy) take
  no journal row. Retry, StopCopy, MoveHelper and an Archive that ends a
  shell are journaled.
- After acting on a conversation, nothing more is planned for it for 30 s
  (`HOLD_MS`), so herdr-core's picture catches up first.
- An outcome is `acted`, `dropped` (no longer needed), waiting (herdr-core
  busy: again in 15 s, `WAIT_MS`), or failed: tried again after 2, 5, 15,
  then 30 minutes, then every hour (`backoff_ms`), and told once per
  error: "Couldn't move “name” on vps: No route to host. Sheepy tries
  again in 2 minutes."

### The check on every pass

On a settled machine, every pass checks (check.rs):

- `two_copies`: a conversation runs twice;
- `closed_running`: closed in Sheepy, yet it runs;
- `lost`: it had a terminal last pass, and has neither a terminal nor an
  archive row now;
- `action_stuck`: an action older than 10 minutes (`GRACE_MS`);
- `fork_mismatch`: a terminal's fork label isn't the record's.

Conversations with an action under way, or one finished in the last 30 s,
aren't judged closed-but-running or lost (question 20); two copies are
judged always. Each violation is written once as a `violation` event while
it holds; nothing mends it. `sheepy-sessions check` and `events` show
them, and the soak counts them.

What each machine's last check found is kept for the window (watch.rs
`keep_violations`, in `Known`). A pass on a machine that hasn't settled
leaves the list as it is; a check that finds nothing empties it. When
herdr-core no longer lists the machine, the list goes with its loop. The
window shows each violation under its machine ("The window"; question 30).

## What the person does

Every Sheepy does these, lock or not, straight to herdr-core (person.rs,
lib.rs). A journaled one refuses while another action runs on the session:
"Sheepy is busy with it (move helper): try again in a moment."

- **Close** (person.rs `close`): the terminal is read, the close is
  journaled, the terminal is killed (final, kept or not), the conversation
  is archived as closed ("closed in Sheepy"), then the terminal is
  removed. A kill that fails while the terminal still runs is an error
  ("Couldn't close it: …"). When the machine can't be read to tell, the
  close waits in the journal, marked unsure: "Sheepy can't tell whether it
  closed (…): it's shown as it is once vps answers." (question 19). A
  remove that fails is left to the reconciler, or to herdr-core within a
  day.
- **Resume, Reopen** (lib.rs `reopen`, journaled as `reopen`): refused if
  the conversation runs anywhere on the machine. What holds it is said
  (lib.rs `Holder`, `open_already`):
  - a live terminal there, which the sidebar shows: "It's open in Sheepy
    already: “Fix the cart” on vps, in the sidebar.";
  - a chat's helper whose state says it runs it, its process its own
    (agentd.rs `RUNNING_WITH`), with no live terminal carrying its key,
    which nothing shows: "It's open in Sheepy already, but in nothing
    Sheepy shows: chat helper 6b133875abcd on vps has it, running for 2
    days, with no terminal of its own. End that helper to go on with it
    here." The error carries the helper as JSON (`unseen_error`), and the
    window offers "End that helper and resume" (App.tsx, from wherever the
    resume came: core.ts `resume`), or, for a Move to chat, "End that
    helper and move it" (core.ts `takeOver`, lib.rs `take_over_through`).
    That resume or move (`clear`) looks again, and only if that same
    helper still holds it unseen, asks it to stop (as the chat's stop
    does, 20 s), and ends it if it doesn't (agentd.rs `RETIRE`): only when
    its state still names that pid and its command line (/proc's, else
    ps's) says it's that helper. The helper starts its agent with a plain
    Popen, with no group of its own, so the processes under it are found
    by their parents and frozen (STOP) from the helper down until a look
    finds none new; each then gets TERM, and KILL after 5 s. Its state is
    marked exited (`"cleared": true`) only once none of them runs; one
    that started again with another pid, one that can't be told to be the
    helper, or one whose processes can't be listed is left as it is, said,
    and nothing starts. A holder the sidebar shows is never ended this
    way. A dismissed notice of a hidden holder isn't said again with each
    automatic try; it goes once the session runs. "Running for" counts
    from the helper's start (its state's `started`); a helper older than
    that field says when its state last changed instead. One working on a
    turn, or waiting on a question to the person (its state's `state`),
    says so, as ending it ends that turn or drops that question, and the
    window asks before it ends it ("End it anyway"). The reconciler
    (`SHEEPY_RECONCILE=1`) doesn't count a session such a helper holds as
    open (act.rs `held_unseen`, lib.rs `HELD_UNSEEN`): its reopen or retry
    waits, the archive row stays and no try is counted, until the person
    ends that helper.

  A chat readied for a move whose begin never came is begun by the resume;
  one that can't begin (its helper gone) is removed, and the conversation
  starts afresh, as a move does when its begin fails. It starts in Sheepy's chat (a kept helper), else in a
  kept terminal of its own (`resume_in_terminal`), in its folder and
  group, with its title and conversation labels and `where=Resumed /
  <name>` (`resumed_name`: its title, else its folder, else its agent).
  Once it runs, its archive row goes. A chat's helper, new or resumed,
  that doesn't take messages within 60 s (lib.rs `READY_SECS`, twice the
  slowest start measured; its derivation is there) is stopped and the
  session starts in a terminal; one that fails or ends says so and is
  given up on at once.
- **Restart in the chat** with another model or effort: through its
  helper, never into a plain terminal (lib.rs `restart_in_helper`,
  journaled as the person's `move_helper`). A restart and a helper move
  keep the model and effort the helper ran with, as its last state says; a
  restart's own choice wins (question 14). A Codex helper's state says the
  model its turns run on from helper 12; before it, it said the one Codex
  answered with as the thread began (its config's for a new thread, its
  last turn's for a resumed one), while the turns ran on the one the helper
  was started with. So for those, the model is its terminal's `--model`,
  unless its state's differs from the one its last `ready` event gave: one
  chosen since (lib.rs `settings_of`). The new helper also tells Codex the
  model as the thread starts, resumes or forks.
- **Fork**: a new conversation from the parent's, whole or through a
  point, started with the labels `sheepy.forked_from` and
  `sheepy.forked_at`; the reconciler writes its link once it has its own
  conversation. Fork is dimmed until the chat's first message ("The
  window").
- **Regroup**: its terminal's `sheepy.group` label (lib.rs `set_group`).
- **Move to chat** (journaled as `take_over`): from a session outside
  Sheepy ("Outside sessions"), or from a terminal session (⌘K, "Move this
  session to Sheepy's chat"). Sheepy readies the chat first: a helper
  started held (`--hold 1`), which checks the agent's program and its
  sign-in and waits, while the conversation goes on where it runs. Then
  it ends it there and begins the chat on the same conversation. If
  anything fails before the end, it goes on running there. If the chat
  can't begin after the end, the action stays in the journal and the
  conversation is started again (by a Sheepy that acts: "Reliability");
  the error gives the command that goes on with it ("… run
  `cd /srv/shop && claude --resume …` on vps").
- **Open in terminal** (journaled as `to_terminal`): the helper stops,
  and the same conversation goes on in a kept terminal of its own, in its
  folder and group (lib.rs `agent_to_terminal`). If anything fails before
  the helper stopped, it goes on in the chat. Once the chat stopped, a
  terminal that can't start leaves the action in the journal, and the
  person reads "It ended in the chat, but couldn't go on in a terminal.
  … The conversation is kept: resume it from Archived (⌘⇧F)." A
  reconciler that acts then starts it in a terminal, never in the chat,
  unless it runs already (act.rs `finish`, question 31); one that only
  watches lets it go (question 32).

A message the person sends to a terminal agent that herdr-core shows
blocked by a sign-in error goes again with `--force`, only in a Sheepy
that acts; never one blocked by a question or a permission (lib.rs
`send_as`).

## End notices

A final end that isn't a close is archived and told once (act.rs
`ended_notice`):

> “Fix the cart” ended on vps (its agent quit). Sheepy no longer runs it.

with Resume; it stays until dismissed. The words for why (decide.rs
`why_words`):

| herdr-core's reason | Why |
|---|---|
| `exited`, code 0 | its agent quit |
| `exited`, code N | its agent stopped with code N |
| `killed` | it was stopped outside Sheepy |
| `signaled` | its agent was stopped by a signal |
| `holder_lost` | herdr-core lost its terminal |
| `host_shutdown` | the computer shut down |
| `server_stop` | herdr-core was stopped |
| `stopped_by_restart` | herdr-core restarted |
| `spawn_pending` | it didn't start |
| a shell in a kept helper's place | its helper stopped and didn't come back |

The helper's own error follows, when it left one ("its agent stopped with
code 1: …"). A failed helper's retries tell nothing; once they're spent its
why ends "; it was started again 2 times". A close tells nothing. If
Sheepy stops between the archive row and the notice, the notice is lost;
the session still shows ended, with Resume (question 5).

- **On the Mac** (src/lib/notify.js `endedNote`), when Sheepy isn't in
  front: the session's name, then "It ended on vps: Sheepy no longer runs
  it." Notifications has the row "A session ended without a close: Sheepy
  no longer runs it", with "Mac and Sheepy" (the default) or "Sheepy only"
  (Notifications.tsx).
- **In the chat**: "This session isn't running any more (its agent quit).
  Its conversation is kept." with Resume (Chat.tsx), from its archive row
  (src/lib/reconciler.js `endedIn`), in a Sheepy that acts.
- **Resume** from the notice resumes it in its folder and group, then
  opens it; an error shows on the notice (App.tsx).

## herdr-core updates and new machines

Sheepy wants the herdr-core release in `src-tauri/herdr-core.json`
(0.1.23, protocol generation 1). The reconciler, when it acts, brings
herdr-core up to it (src-tauri/src/core_update.rs):

- When: at its start and every hour (watch.rs `UPDATE_EVERY`); with
  `SHEEPY_CORE_UPDATE=ask`, only when the file `update-herdr-core` appears
  in Sheepy's folder. While a machine is still to be updated, it looks
  again every 2 minutes (`LOOK_AGAIN`).
- One at a time, this computer first (herdr-core's `update --version`, up
  to 10 minutes), then each machine that's older, by name (`machine
  update`, which copies this computer's herdr-core there; up to 5 minutes
  each). Never while an action runs there, and only once its picture has
  settled. The machines have 90 s to reconnect after this computer's
  herdr-core restarts.
- Never `--force`: herdr-core refuses a release of another protocol
  generation. Never an older release.
- After each, every terminal that was live is looked up by its address
  and start. One gone, or ended by the restart, stops the rollout until
  Sheepy starts again: "herdr-core on vps lost 2 terminals as it updated
  to 0.1.23: no other machine is updated until Sheepy starts again."
  Otherwise: "herdr-core updated to 0.1.23 on this computer and vps."
- While a machine is updated, and while it settles after, nothing is
  decided about its sessions; the window says "Updating herdr-core…
  sessions are left alone until it's done." A failed update is tried again
  after 2, 5, 15, 30, then 60 minutes.
- A message sent in the chat while a machine's herdr-core restarts is
  held and sent once: agentd.rs tries a command again every 2 s for up to
  90 s, and the helper ignores a command it has taken already (it keeps
  the last 1000 commands' names).

Adding a machine (the window's Machines, or a new session on a machine
herdr-core doesn't know yet) runs `machine add … --install`, which
installs this computer's herdr-core there, the same bytes: nothing is left
to update.

## Outside sessions

Sheepy finds conversations running outside herdr-core (in another terminal
app, or over plain ssh) on every machine it knows, from the agents' own
records of which process runs which conversation (Claude Code's
`~/.claude/sessions/<pid>.json`, Codex's) and the processes
(src-tauri/src/agents.py). They show live under "Sessions outside Sheepy"
for each machine, read only ("Running in tmux on vps. Read-only here.";
Chat.tsx), named by title, folder or agent, never a pid
(src/lib/elsewhere.js). They're not stored.

- A session is Sheepy's, not outside, when its process or one above it is
  a live terminal's program (its `pid`, known from its start) or what's in
  front there (src/lib/elsewhere.js `underTerminal`). One seen in a
  terminal of Sheepy's stays Sheepy's for that discovery answer once the
  terminal ends (`oursIn`: a move to the chat ends it). After a move, a
  resume or a fork, the machine is looked at again at once, and the copy
  the move ended is dropped from the last answer (core.ts `moved`). So a
  session moving between the chat and a terminal never shows here.
- The reconciler never stops one. Before any start, Sheepy looks at every
  process on the machine (lib.rs `look_for_copies`), so it never starts a
  second copy of a conversation running outside.
- **Move to chat** is only for the person, one session at a time, never
  automatic. It's dimmed while the agent is working ("It's working there:
  move it to the chat once it's idle.") or waiting for an answer ("…
  answer it, then move it to the chat."). It asks first: "Sheepy readies
  its chat here first, while it runs in tmux. Then it ends it there
  (anything unsent there is lost) and resumes the same conversation in the
  chat, in /srv/shop. If anything fails before it ends, it goes on running
  there." A move left part way goes on only once the copy outside has
  ended ("it still runs outside Sheepy: nothing was moved").
- A Sheepy with its own herdr-core (`HC_SESSION` names one, as the test
  setup's does) shows no outside sessions (hc.rs `own_core_only`).

## The window

The window reads `sessions_state` (lib.rs `sessions_state_of`) every 5 s,
every second while a machine is being checked (App.tsx): each machine's
state, reach and violations, the sessions (herdr-core's picture with the archive and
the forks: watch.rs `shown`), the journal's actions by conversation name,
whether this Sheepy acts, and the heartbeat.

- **Fast start.** The first read is the record's archive and whatever is
  known yet. Each machine reads "checking…" until herdr-core's picture has
  come and its helpers were read in its current connection, then fills in.
  On Linux, with 500 ended sessions in the record, the first read took
  9 ms, this computer was live after 53–55 ms and a machine after
  114–116 ms (question 18). The app's own start and paint aren't in those.
- **Reach** (watch.rs `reach`): live; checking (just started, or a new
  connection); or down, with why and when it's looked at again. The
  sidebar shows "checking…" beside a connected machine's name while it's
  checked, and under a machine that's down, a note: "vps isn't answering:
  Sheepy looks again at 14:05." herdr-core's own note shows when it can't
  reach the machine (Sidebar.tsx; question 28).
- **Violations** (lib.rs `violations_shown`, reconciler.js
  `violationsOf`, Sidebar.tsx): under each machine, a note in the reach
  note's look, with a line for each violation its last check found. It
  shows whatever the machine's state, and while the machine is folded:
  - `two_copies`: "“name” runs twice here."
  - `closed_running`: "“name” is closed in Sheepy's record, but it runs here."
    The record's, not "was closed": the migration closes a session only
    the development build knew, which nobody closed (question 4).
  - `lost`: "“name” had a terminal here, and now has neither a terminal
    nor a record of its end."
  - `action_stuck`: "Sheepy's action on “name” hasn't finished."
  - `fork_mismatch`: "“name”'s terminal names another parent than
    Sheepy's record."
  - any other kind: "Sheepy's check found a problem with “name”: its
    kind", its underscores as spaces.

  The name is the session's title, else its folder's name (view.rs
  `name_of`, the one rule for every name a person reads), found among the
  sessions by machine and conversation.
  Without one it's "a session", without quotes ("A session runs twice
  here."): always for `fork_mismatch`, which names no conversation, and
  mostly for `lost`, whose session has left both herdr-core's picture and
  the archive. At most 5 lines (`VIOLATIONS_LISTED`), then "and 3 more".
  Nothing is fixed, stopped or hidden because of one, and there's no
  notice (question 30).
- **Notices** at the top (App.tsx, reconciler.js), in a Sheepy that acts:
  the reconciler's (what it did, once; what it couldn't, once per error,
  with when it tries again); a line for each unfinished action ("Reopening
  “name” on vps…"); and "The Sheepy keeping sessions (sheepy-dev 0.1.0)
  hasn't answered since 14:02." when the heartbeat is over a minute old
  (`STALE_MS`). A failed one stays until dismissed; others go after 8 s.
  A session with no name is "a session" there too, never in quotes ("A
  session ended on vps (…)": act.rs `called`).
- **Sign-in**: sessions waiting on a new sign-in are told as one notice for
  their machine, not one each (src/lib/notify.js).
- **Fork** is dimmed until the chat's first message: "Send a message
  first: there's no conversation to fork yet." (Chat.tsx `FORK_FIRST`,
  `aria-disabled`; question 27).
- **Forks**, in a Sheepy that acts, from the record alone (src/lib/forks.js
  `linksOf`, `recordsIn`): a fork's Forked tag, its place under its
  parent, and its chat's "Forked from …" with its parent's name; a parent
  that isn't running is resumed in the folder and group the record has.
- **No ids**: sessions are shown by name only, in a violation's line too;
  its conversation id and `about` stay in its `violation` event.

A reopen after a restart (the window's, src/lib/revive.js) that fails for
a reason that can clear on its own (Sheepy can't tell yet, a helper's
claim found stale later, another action of Sheepy's on it) is tried again
after 5 s, 15 s, 30 s, then every minute, as a machine that doesn't answer
is looked at again, for 10 minutes from its first try, the time after
which an action is stuck (check.rs `GRACE_MS`): `afterFailure`. One that
runs outside Sheepy isn't tried again; one open where the sidebar shows it
is back. Those not back yet are listed under the notices, by machine, each
with why, when it's tried again (or that Sheepy stopped trying), Resume
and Dismiss. A Resume that fails counts as a try like any other (it
doesn't end the tries left); a dismissed one isn't tried again on its own
or listed. Once a session runs again its tries are forgotten
(`forgetOpen`), so a second restart while Sheepy is open reopens it
afresh.

When this Sheepy doesn't act, the window decides as `main` does:
src/lib/revive.js brings back sessions lost to a restart, from `sheepy.db`
(store.rs), and the window moves idle sessions to a newer helper. When it
acts, the window decides nothing (App.tsx `decides`) and writes only what
the person does.

## From today's files

The record starts from today's files (src-tauri/src/sessions/migrate.rs):
`~/.sheepy/sheepy.db` and `sheepy-dev.db`, opened to read only and never
changed. It reads their `sessions`, `events` and `forks`.

- Every session goes to the archive, unless the archive has its
  conversation already. It's closed if its last close (a `closing` or
  `closed` row, or one in its history) is after its last open in either
  file; a tie isn't a close (question 12). One only the development build
  knew is closed too ("known only to a development build"). The others
  are ended, with why "its agent quit", "it was lost" or "from Sheepy's
  earlier record".
- None is started again on its own. One that runs is its terminal, and
  its archive row goes when the reconciler tidies.
- Forks are both files' links, the app's first; a link the record has
  already stays.
- Each file's history becomes `migrated` events, by `migration`.

When: while this Sheepy doesn't act, each start takes in what's new
(`catch_up`, a `migrated_new` event). The first start that acts takes them
in a last time and marks them done (`migrated_files`); from then on only
the record is kept. `sheepy-sessions migrate` does that last one by hand.

## Reliability

- **Re-read before acting.** Every step reads exactly what it depends on
  just before: the terminal (its address and start), the helper, and
  whether the conversation runs anywhere on the machine. Facts count only
  from a machine's current connection, once it has settled.
- **The journal.** One unfinished action per session. An action's owner
  is the pid and start of the Sheepy doing it; once that process is gone,
  or its pid runs a process that began after that Sheepy acted (act.rs
  `left`, from ps's `etime`: after the Mac restarted, any program may have
  the pid), the next pass finishes it from what's so now (act.rs
  `finish`): a close ends what still runs, archives it and removes it; a
  start (a retry, a move, a reopen, a move to the chat) goes on unless the
  conversation runs, a retry of a helper back as a shell ending the shell
  first; a move to a terminal goes on in a terminal of its own unless the
  conversation runs; a stopped copy is stopped. An unsure close of a chat
  that runs is dropped, not done later; an unsure start is done if the
  conversation runs, else dropped and never started again, so there's no
  second copy (question 19). Only a Sheepy that acts finishes them. One
  that only watches holds the lock, so none would be finished while it
  runs: each pass lets go of what's due on a machine's conversations (left
  part way, or waiting and due), written down as `dropped`, why "this
  Sheepy only watches: nothing here carries it out" (watch.rs `let_go`).
  Kept, it would be done long after by the first Sheepy that acts (a move
  to a terminal started weeks later), and shown stuck until then. A
  herdr-core update's stays (question 32).
- **The record** is written in full or not at all, checked on opening,
  and copied each day ("How it's written").
- **Busy machines.** herdr-core runs at most 16 commands at once on a
  machine and refuses more: "16 execs are running already". That means try
  again, never failed. Sheepy's reads and labels take at most 4 at once
  per machine and try a busy one again 3 times (sessions/budget.rs
  `within`). An action that meets it waits 15 s; a machine's look runs
  again in 1 s (watch.rs `BUSY_AGAIN`).
- **One machine never holds up another**: each has its own loop, record
  connection, errors and retries.

## Testing

- **Unit tests** in each module: decide.rs (each plan), act/tests.rs
  (each plan carried out against hands that play herdr-core, the re-read,
  the journal, an action left part way), check.rs, view.rs, record.rs,
  watch.rs, migrate.rs, cli.rs, person.rs, core_update.rs. scenarios.rs
  runs the reconciler's hands against herdr-core's stand-in
  (src-tauri/src/hc/fake.rs, which keeps terminals as herdr-core does).
- **Faults** (src-tauri/src/tests_faults.rs): at each call of a close, a
  reopen, a fork and a move to the chat, herdr-core's answer is broken one
  way: the machine drops and stays away, it's away for that call alone,
  the reply is lost, or the reply comes late while the reconciler passes
  over the machine (herdr-core's picture showing the call before the
  action knows). Then the reconciler passes until it's done. The check
  finds nothing, nothing is left in the journal, and the person was told
  what became of the session. tests_bring_in.rs runs discovery, Move to
  chat and Resume end to end with the helper and a stand-in Claude Code.
- **Real herdr-core**, isolated, in homes of their own under /tmp, the
  machine `vps` reached with `--via` (no ssh): `scripts/real-machine.sh`
  (a resume's look on a machine, a machine that doesn't answer, a kept
  chat coming back after its holder is killed, a close that's final, Move
  to chat, start times), run in CI on pull requests and pushes; and
  `scripts/real-update.sh` (an update from 0.1.22 with agents running, a
  move to the chat and a reopen finished on the updated cores, a machine
  added from scratch). The releases are checked against pinned sha256s
  (scripts/herdr-release.sh).
- **By hand**: Sheepy Test, a copy of Sheepy that acts, beside the
  installed one on a Mac (`scripts/sheepy-test.sh`;
  `../testing-sessions.md`).
- **The soak** (`sh scripts/soak.sh [MINUTES] [LOG]`, 60 minutes by
  default): the reconciler acts (`sheepy-sessions run`) on two chats here
  and two on `vps`, each started with `sheepy-sessions resume`, while
  things break in turn: a helper killed here, vps's line cut, a helper
  killed on vps, herdr-core restarted here, then on vps. After each,
  once everything has settled, `sheepy-sessions check` must find nothing
  and no new violation event may be written. A chat archived after its
  retries is resumed, as the person would. Its last line says whether
  every check was empty.

`sheepy-sessions` (src-tauri/src/sessions/cli.rs) reads the record and
herdr-core: `migrate`, `show` (each machine, its sessions with forks under
their parents, and the journal), `would`, `check`, `events
[CONVERSATION]`, `close ADDRESS`. `resume [--on MACHINE] FOLDER
CONVERSATION` and `run` act on sessions, so they work only in a test setup
(SHEEPY_DIR names a `.sheepy-<name>` folder).

## herdr-core gaps: upstream proposals

Sheepy uses herdr-core's releases as they are; it never runs a fork of
it. Each gap here has a workaround in Sheepy today, and a proposed change
to herdr-core. Facts about herdr-core's code are as Sheepy's comments cite
them, not verified against its source here.

1. **`ls --json` has no labels or command lines.**
   *Gap:* `ls --json` sums each terminal up without them (herdr-core's
   cli/output.rs:147-160); the events snapshot has them.
   *Effect:* a list can't tell whose a terminal is.
   *Sheepy now:* its picture is the `events --json` stream (lib.rs
   `follow_core`, view.rs `Picture`); a resume's look reads each live
   terminal again with `get` (lib.rs `open_in`).
   *Proposal:* labels and the command line in `ls --json`.

2. **`ls` leaves out a slow machine without saying so.**
   *Gap:* the list of every machine waits 3 s for each (herdr-core's
   api.rs `terminal_list`) and leaves out one that's slower, with nothing
   in the answer to say so. 0.1.23's `ls` has no `--on` to ask one machine
   alone.
   *Effect:* a slow machine's terminals look like none, and a resume could
   start a second copy.
   *Sheepy now:* lib.rs `list_alone` asks `ls --json --on <machine>`, and
   on a usage error asks the machine's own herdr-core through `exec`
   (`OWN_LIST`, 20 s at most).
   *Proposal:* name the machines left out, with why, in `ls --json`, and
   release `ls --on`.

3. **A protocol generation change.**
   *Gap:* a herdr-core of another protocol generation stops apps built
   for the old one working; `update` refuses it without `--force`.
   *Effect:* updating across generations cuts every session off from this
   Sheepy at once.
   *Sheepy now:* core_update.rs never passes `--force` and stays on its
   pinned release. The planned move of each idle session, one at a time
   (decision 25), isn't built.
   *Proposal:* each machine's generation in `machine ls --json`, and a
   core that serves the old generation alongside the new until its last
   client goes.

4. **A kept program killed by a signal comes back as a shell.**
   *Gap:* 0.1.23 starts a kept terminal again from its OSC 7577 command
   only when its holder is lost. A kept helper killed by a signal (or lost
   again at once, or whose folder is gone) gets a shell in its place, in
   the same terminal, labels and all (question 29).
   *Effect:* the session looks live while its agent is gone.
   *Sheepy now:* view.rs calls it `not_recovered` (`at_its_shell`, a copy
   of herdr-core's own test, foreground.rs:168-183 and 246-247); decide.rs
   `crashed` counts it a failed helper; act.rs `end_shell` ends the shell,
   only while at its prompt, and the conversation starts again ("A helper
   that fails").
   *Proposal:* start a kept program killed by a signal again from its OSC
   7577 command, with a limit on how often, and mark a terminal whose
   program couldn't be started again with a reason of its own.

5. **herdr-core's events come after its answers.**
   *Gap:* a `kill` or a `run` answers before the events stream shows it.
   *Effect:* for a moment the picture shows the conversation as it was: a
   close looks still running, a start looks missing.
   *Sheepy now:* nothing more is planned for a conversation for 30 s after
   acting on it (act.rs `HOLD_MS`), and the check skips conversations an
   action finished on in that time (record.rs `finished_since`, check.rs
   `lately`).
   *Proposal:* each answer carries the event sequence number that shows
   it, so a client can wait until its picture has reached it.

6. **"16 execs are running already".**
   *Gap:* herdr-core runs at most 16 commands at once on a machine, and
   refuses the next one with words, not an error kind of its own.
   *Effect:* busy reads as failed unless Sheepy matches the words.
   *Sheepy now:* budget.rs `within` (4 of Sheepy's calls at once per
   machine; a busy one tried again); act.rs `busy` (the action waits
   15 s); watch.rs `BUSY_AGAIN` (decision 20).
   *Proposal:* a `busy` error kind with when to try again, or a queue
   instead of a refusal.

7. **Finished terminals are kept a day at most.**
   *Gap:* herdr-core forgets a finished terminal after 24 h, and keeps at
   most 500 (`RETAIN_MS`, `MAX_FINISHED` in its terminals.rs; decision 5).
   *Effect:* how a session ended, its name and its folder go with it.
   *Sheepy now:* the archive row, written when the end is final
   (decide.rs `Plan::Archive`, person.rs `close`).
   *Proposal:* keep a finished terminal's record (not its output) until
   it's removed, or let `run` say how long.

8. **A reply lost on a dropped line.**
   *Gap:* when the line to a machine drops during a call, herdr-core says
   it may have happened there (its remote.rs:143-147), and nothing tells
   later whether it did.
   *Effect:* Sheepy can't tell whether a close or a start happened.
   *Sheepy now:* lib.rs `may_have_happened`; the journal's `unsure` step;
   act.rs `finish` decides from the picture once the machine answers
   (question 19).
   *Proposal:* an id the client gives a call, and a way to ask what became
   of it once the line is back.

9. **When a machine's connection began.**
   *Gap:* `machine ls --json` says when a machine that isn't connected
   went away (`since_ms`), not when a connected one connected (question
   7).
   *Effect:* a drop and a reconnect between two looks (5 s apart) go
   unseen.
   *Sheepy now:* a connection begins when Sheepy first sees it connected
   (watch.rs `machines_now`); every action still reads its terminal again
   over the connection there is.
   *Proposal:* the connection's start in `machine ls` and in the events
   on a machine's change of state.

10. **A blocked terminal's kind is only in words.**
    *Gap:* herdr-core refuses a `send` to a blocked terminal with the kind
    `blocked`; only the words say which ("t73 is blocked (auth)").
    *Effect:* a sign-in error, where typing is what retries, is told from
    a question by its words.
    *Sheepy now:* lib.rs `blocked_by_auth` and `send_as`.
    *Proposal:* the status's kind as a field of the error.

11. **No id that's never used again.**
    *Gap:* an address can be used again, and `identity` is the program
    identity herdr-core reports to every terminal alike (question 1).
    *Effect:* Sheepy needs two fields to know a terminal.
    *Sheepy now:* address and `created_ms` (act.rs `same`).
    *Proposal:* a terminal id never used again on a core.

## Rollout

In three releases (decision 26):

1. **Watching only.** The app runs the loops, writes what it would do
   (`would` events) and the check's violations, shows the violations under
   each machine, lets go of what's due in the journal ("Reliability"), and
   changes nothing else; the window decides as `main` does,
   and each start takes what's new in today's files into the record. This
   is how the app runs today: acting needs `SHEEPY_RECONCILE=1`, which
   Sheepy Test, development builds and the soak set.
2. **Acting behind a setting.** Not built yet: there's no setting, only
   `SHEEPY_RECONCILE=1`.
3. **The only path**, with today's deciding code removed:
   src/lib/revive.js, the window's effects that act, and store.rs's
   sessions. Not done yet.
