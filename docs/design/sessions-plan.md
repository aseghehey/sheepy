# Sessions: the plan to finish

You're finishing the work on branch `session-truth`. This file says what
to build, how to judge it, and when it's done. Read it all before
starting. `docs/design/sessions.md` is background (it still describes an
older model); where the two differ, this file wins.

## Tenets

Every change is judged by these three, in this order. When two pull
apart, the earlier one wins.

1. **Truthful.** What Sheepy shows is what herdr-core and the agents say,
   right now, or it says plainly that it doesn't know yet ("checking…",
   "devdesk isn't answering"). Never guess, never show something stale as
   current, never hide a failure or a check violation. herdr-core is the
   source of truth for anything with a terminal; Sheepy keeps no copy of
   it that could disagree.
   *Test:* for any field on screen, can you name the one place it comes
   from? If two places could each answer, delete one.
2. **Reliable.** A session is never lost, never duplicated, never
   revived after a close, and never ended without the person's say,
   whatever crashes, restarts, drops or reorders. Every action re-reads
   what it depends on just before acting, is safe to retry, and leaves the
   world as it was if it fails partway. One slow machine never holds up
   another.
   *Test:* kill any process at any line of the action; is every session
   still where it was or where it was going?
3. **Simple.** The smallest design that's truthful and reliable. Use
   what herdr-core already does (labels, `--keep`, statuses, the events
   stream, finished-terminal records) instead of rebuilding it. Delete
   more than you add: no Sheepy ids, no copied state, no table or column
   nobody reads, no option where one behaviour is right.
   *Test:* could this be removed and the first two tenets still hold?
   Then remove it.

## Your task

Get `session-truth` to the model below, working end to end against an
isolated real herdr-core, with every check passing. Work through the
steps in order; each ends in one or more tested commits, pushed. A step
is done only when its "done when" holds.

0. **Make it build.** Start from the WIP commit (see "State at
   hand-off"): port `act.rs`, `check.rs`, `cli.rs`, `watch.rs`,
   `migrate.rs`, `scenarios.rs`, `person.rs` and `lib.rs` to the new
   record and view; delete `observe.rs` and `uuid7.rs`.
   *Done when* all checks in "Rules" pass.
1. **The model** (decisions 1–6, 16, 17, 23): labels as truth, archive,
   forks table, the per-conversation table; nothing left that copies
   herdr-core's state; migration from today's files.
   *Done when* a grep finds no Sheepy id and no stored copy of a
   terminal's state, and migration tests cover both old databases.
2. **The helper** (3, 18): OSC 7501 status, OSC 7577 resume, `--keep`,
   `HELPER_VERSION` 8; restart, effort and model through the helper.
   *Done when* a real herdr-core test kills the holder, herdr-core brings
   the helper back on the same conversation, and Sheepy doesn't also
   resume it.
3. **Per-machine loops and fast start** (8, 9, 20).
   *Done when* a test with one machine stalled shows the other machines
   live and the stalled one's error on its own sessions; start times are
   measured and written in the commit.
4. **Acting safely** (10–13, 19, 21, 22): re-read before acting, crash
   retries, end notifications with Resume, backups, the lock, the check on
   every pass.
   *Done when* failure-injection tests (27) drop, delay and reorder
   herdr-core's answers at each step of close, resume and fork, and the
   check stays empty.
5. **Outside sessions and Move to chat** (7).
   *Done when* `claude` started over plain ssh outside herdr-core, in a
   test folder, shows read-only; Move to chat brings it in with the same
   conversation; a failure at any step leaves the old copy running.
6. **herdr-core updates and new machines** (14, 24, 25, 28, 29).
   *Done when* `scripts/real-update.sh` passes with the before/after
   terminal comparison, and adding a machine from scratch installs
   herdr-core.
7. **The window** (1, 6): Fork disabled before the first message, end
   notifications, outside sessions in the sidebar, no id in any rendered
   text (fix `resume_in_terminal`).
   *Done when* component tests cover each.
8. **Soak** (27): `scripts/soak.sh`, refusing to run against anything but
   a test setup: kill helpers, restart the test core, drop a test
   machine's connection, `check` after each, log to a file.
   *Done when* an hour's run logs an empty check every time.
9. **Docs:** rewrite `docs/design/sessions.md` to this model, with a
   table of what Sheepy stores now against before, and herdr-core gaps as
   upstream proposals; update `docs/testing-sessions.md`.

**When you're unsure:** don't change an agreed decision and don't stop.
Write the question, what you'd suggest and why in
`docs/design/sessions-questions.md`, take the choice that best fits the
tenets, say so in the commit, and carry on.

**When you finish** (or stop): push, and write `HANDOFF.md` at the
branch root: what's done per step, what isn't, every test that fails and
why, anything macOS-only to try on a Mac, and the open questions.

## The model, in one paragraph

herdr-core is the source of truth for every session that has a terminal.
Sheepy is an interface to it: it creates, revives, renames, regroups,
forks and ends sessions through herdr-core, and stores nothing herdr-core
already holds. A live or recently finished session is its herdr-core
terminal and its labels. Sheepy's own database keeps only what herdr-core
can't: the archive (sessions with no terminal any more), forks (links
between conversations, forever), room for per-conversation features, a
journal for multi-step actions, history, and backups.

## Decisions (agreed; the step list cites them by number)

1. **No ids of Sheepy's own.** A live session is its terminal: address,
   plus herdr-core's `identity` and `created_ms` (an address can be
   reused). Across terminals, a session is the agent's conversation id:
   (machine, agent, agent_session_id). Labels on each terminal Sheepy
   starts: `sheepy.agent_session_id` (once known), `sheepy.title`,
   `sheepy.group`, `sheepy.forked_from`, `sheepy.forked_at`. Ids are never
   shown to the person.
2. **herdr-core decides what runs and how it ended:** its `state`,
   `reason` (exited, killed, holder_lost, stopped_by_restart,
   server_stop, host_shutdown, signaled), exit code, OSC 7501 `status`,
   holders. Sheepy never copies these as truth (an in-memory cache for
   display is fine) and never compares holders to guess.
3. **herdr-core recovers lost helpers.** Helpers start with `--keep` and
   report an OSC 7577 resume command that resumes the same conversation
   under the helper, and their real state through OSC 7501. Sheepy never
   resumes a session herdr-core will recover; it acts only on final ends.
4. **Close** = kill the terminal (reason `killed`, final), write the
   archive row (closed), then `rm` it. **Resume/reopen** = a new terminal
   with the same labels and `--keep`; the archive row goes once it's live;
   the old finished terminal is removed. **Ended without a close** = shown
   as ended with Resume, and a notification: "‘Name’ ended on <machine>
   (why). Sheepy no longer runs it."
5. **herdr-core keeps finished terminals 24 h at most** (`RETAIN_MS`,
   `MAX_FINISHED` 500 in terminals.rs): the archive row is written when an
   end is final, so Resume works after that.
6. **Forks** are a permanent table of links, written once at fork time,
   never edited; the label is a mirror (a mismatch is a check violation).
   **Forking is disabled until the session's first message** ("Send a
   message first").
7. **Outside sessions** (Claude Code / Codex running outside herdr-core,
   on any machine Sheepy knows): found from the agents' own records of
   which process runs which conversation (`~/.claude/sessions/<pid>.json`,
   Codex's) and processes; shown live, read-only, "running in your
   terminal"; not stored. **Move to chat** only when the person clicks it
   for that session (never automatic, no setting), only while the agent is
   idle, and nothing ends until everything is ready: prepare the herdr-core
   terminal, helper, agent program and sign-in while the old copy runs (any
   failure: stop, old copy untouched), then end the old copy gracefully and
   resume at once; if that fails, retry and show the exact
   `claude --resume …` command.
8. **Per-machine loops** on one `hc events --json` stream per core (it
   starts with a full snapshot). A slow or unreachable machine shows its
   error on its own sessions and retries in the background (5 s, 15 s,
   30 s, then every minute); no other machine waits for it.
9. **Fast start:** the window shows the last-known state at once (archive
   plus the last snapshot), each machine "checking…", then fills in per
   machine. Targets: window under 0.5 s, this computer live about 1 s.
10. **Before every action, re-read exactly what it depends on** (that
    terminal, that helper, whether the conversation runs anywhere: the
    machine-wide copy check). Facts count only from a machine's current
    connection after it settled. No age limits.
11. **Helper crash** (error exit, not `/exit`, not a close): resumed
    automatically with backoff; after 2 failures, the notification with the
    error.
12. **Database:** SQLite, WAL, `synchronous=FULL`, one transaction per
    change with its event, compare-and-set where two writers could meet,
    integrity check on open, daily rotating backups (7) with restore from
    the newest good one.
13. **Automatic actions** (helper moves, herdr-core updates, crash
    retries) run in one Sheepy per Mac, under an OS lock; development builds
    only with `SHEEPY_RECONCILE=1`. Everything a person does goes straight
    to herdr-core. The one exception: herdr-core's update runs in a
    release that only watches too, under the same lock (decision 28).
14. **herdr-core updates:** only herdr-core's latest release; this
    computer first, then each machine, one at a time, never while an action
    runs there, retried with backoff; after each, compare the terminal list
    before and after (by identity) and stop the rollout on any loss.
    Never `--force`, never back to an older one. Messages sent during a
    core restart are held and sent once (an id the helper ignores if
    seen). Nobody using Sheepy notices one: decision 28.
15. **No fork of herdr-core.** Anything missing goes in
    `docs/design/sessions.md` as an upstream proposal, with a workaround.
16. **One record for every Sheepy on a Mac**, development builds
    included: the same database, the same state; only automatic actions
    are gated (decision 13).
17. **Schema:** only what something reads; names say what they are
    (`agent_session_id`, `…_id` for references); values from elsewhere
    aren't constrained (`agent` is any agent, not only claude or codex;
    a machine's state is whatever herdr-core says); values Sheepy defines
    are checked.
18. **Restart, effort and model changes stay in the chat:** they go
    through the helper, never into a plain terminal (a restart from the
    chat once moved a session out of its helper without saying so).
19. **A blocked status from an error, not a question:** a terminal agent
    (not under the helper) shown `blocked` with kind `auth` gets the
    person's message anyway (`send --force`); never for a question or a
    permission dialog. Expired credentials on a machine: one notice for the
    machine, not one per session.
20. **A budget per machine:** at most 4 calls at once to a machine;
    herdr-core's "16 execs are running already" means try again shortly,
    never "failed".
21. **Second copies:** one Sheepy started after the first is stopped; one
    started outside Sheepy is shown, not stopped.
22. **A check on every pass:** one copy per conversation, closed stays
    closed, nothing open without a terminal or archive row, no stuck
    action, fork links match; a violation is recorded and shown, never
    silently fixed.
23. **Migration from today's files** (`~/.sheepy/sheepy.db`,
    `sheepy-dev.db`, read only, never changed): every session goes to the
    archive (closed if closed in either after it was last opened; sessions
    only the development build knew, closed); none is resumed on its own;
    forks are the union; history kept as events.
24. **Adding a machine** installs herdr-core there (`machine add
    --install`, the latest release, checksum-checked); test it from
    scratch.
25. **herdr-core protocol generation changes** are never applied on their
    own (herdr-core refuses them); if one comes, it's a planned move of
    each idle session, one at a time.
26. **Rollout in three releases:** watching only (compare with today's
    behaviour on real sessions), then acting behind a setting, then the
    only path, with today's deciding code (`src/lib/revive.js` and the
    window's effects that act) removed.
27. **Tests that break things on purpose:** the stand-in drops, delays
    and reorders herdr-core's answers; the isolated real herdr-core in CI;
    a soak run that must keep the check empty.
28. **herdr-core updates with zero downtime.** "Zero downtime" means:
    while herdr-core is updated on this computer and then on a machine,
    with sessions running, nobody using Sheepy can tell, except for an
    "updating…" beside the machine. Each part is checked against the real
    herdr-core by `scripts/real-update.sh`
    (`src-tauri/src/sessions/real_update.rs`):
    - every agent is the same process, and every terminal keeps its
      address and start time (pids, `created_ms`, before and after);
    - a message, keys, an interrupt or a read given during the update is
      done once, never failed: it waits and then goes (each counted on the
      other side, exactly once);
    - typing in a terminal's view (`pty.rs`) goes in once, in order; the
      view stays open;
    - the event feed resumes with nothing missed: the picture after it
      equals herdr-core's own (`events` afresh);
    - no session shows as ended, lost, down or "not answering"; a machine
      shows only Live or Updating, and is Live after;
    - nothing is reopened, retried, archived or started twice: the record
      has only the update, herdr-core is given no run, kill, rm or label,
      each agent started once;
    - the same for the window's own decider (`src/lib/revive.js`, what a
      release runs): `scripts/legacy-decider-replay.mjs` replays what the
      window was given during the update and must find nothing ended or
      lost and reopen nothing;
    - herdr-core doesn't answer for less than 10 s at a time, measured by
      calls Sheepy doesn't hold.

    **What herdr-core does in its update** (0.1.22 to 0.1.23, measured,
    isolated cores on a Mac, a call every 50 ms not held by Sheepy): the
    core here doesn't answer for 0.49–1.09 s, a machine's for 0.55–0.86 s
    (2–3.2 s with the computer loaded, load averages of 30–50); a call under
    way when the core restarts is cut off (`the core restarted while this
    ran (an update?)`, `lost the line to vps during the call`); a view
    (`attach`) of a terminal here ends, exit 0, saying `[lost the core; it
    keeps t1 running: hc attach t1]`; keys typed in a view of a terminal
    on the machine while its line reconnects are dropped; the event feed
    ends and starts again with a new `seq`; `server status` has no
    current holder for a moment. Its terminals, programs and holders are
    untouched.

    **How Sheepy bridges it** (`src-tauri/src/hc/hold.rs`,
    `core_update.rs`): before it updates a place (this computer, `""`, or
    machine M) it closes a gate for it: calls already under way there
    finish first (at most 90 s, else the update waits for the next look),
    and new ones wait for as long as the update runs: until it's back,
    at most that update's own limit (`core_update::update_limit`, the sum
    of its steps' limits: here 90 + 600 + 20 + 90 + 30 = 830 s, a machine
    90 + 300 + 90 + 30 = 510 s), then go anyway. The held ones go in the
    order they came, each once the one before it to the same place has
    ended, so a person's sends and keys reach herdr-core as made. A
    read cut off by a restart is asked again (every 250 ms, for 15 s at
    most); a send, keys or an interrupt is never given twice (they wait
    at the gate, so none is under way). What a person does waits
    instead of being refused, then goes on only with the terminal it
    meant (its address and start, read again after the wait; a send,
    keys or interrupt that waited checks the start Sheepy's picture had
    when it was made): one that ended meanwhile, its address now
    another's, is left alone and the person told. A machine being updated is
    `Reach::Updating`: the window shows "updating…", and neither decider
    takes anything missing there as lost (the window's holds off,
    `updatingNow`). A holder is `{id, live}`: no current holder for a
    moment isn't a new one. A view attaches again when herdr-core cut it
    off (`ATTACH_AGAIN`, 30 s at most), and what's typed in it waits while
    the gate is closed for its place, then goes in order. The feed starts
    again at once. An update called off before it ran (an action began,
    or a call under way didn't end in time) isn't shown as one.

    **A Sheepy that stops mid-update** (crashed, killed, quit): herdr-core's
    `update` or `machine update` process outlives it, and its restart
    would cut off the next Sheepy's calls. So the update's journal step
    says whose it is and which process runs it: `updating <until>
    <pid>:<start> <process> <place>`, the process `-` (not begun), `?`
    (being begun) or `<pid>@<start>` (`core_update::run_noted` notes it as
    soon as it's spawned, its start looked up while it runs, so the look
    never makes the update longer; its output goes to files, not pipes,
    so it doesn't die with the Sheepy). A process is told by its pid and its
    start (`core_update/process.rs`: `/proc/<pid>/stat`'s field 22 on
    Linux, `ps -o stat= -o lstart=` on macOS; a zombie counts as ended),
    so a pid given out again isn't it, as STOP tells its processes. The
    next Sheepy, at its start and at each look (`watch::Updates::left`),
    finds a step whose Sheepy is gone (`core_update::left_update`):
    - its process runs, the same start, within the step's own limit:
      the Sheepy closes its own gate for that place at once (no drain:
      nothing of its own is under way yet; `hold::Gate::hold`), shows the
      place updating, makes the step its own, and holds its calls exactly
      as if it ran the update itself. It looks at the process every
      200 ms (`process_every`, the same as a line coming back,
      `back_every`): the gate opens as soon as the process ends and the
      place answers again, or at the step's own limit (the one its Sheepy
      set: `update_limit`, 830 s here, 510 s on a machine). Then the usual
      checks after an update: herdr-core's release there, and the
      terminals against the ones the stopped Sheepy noted before it began
      (in its action, `Around::before`), else this Sheepy's own picture; a
      loss halts the rollout. The rest of the rollout (its other machines)
      goes at the next look.
    - it fails open: the gate stays open, and calls go as usual, if the
      process is gone, or has another start; the step can't be read (any
      part of it malformed); the process can't be told (no `/proc`, `ps`
      fails or says something unexpected); or the step's limit has passed.
      A stale or broken step never holds a call. The step is then cleared.
    - being begun (`?`: the Sheepy stopped between spawning it and noting
      its pid, a few milliseconds): nothing is held, and no update of this
      Sheepy's starts until the step's limit has passed. Not begun (`-`):
      cleared at once.

    A write (send, keys, interrupt, close) cut off by a restart anyway
    (one under way as this Sheepy started, before it saw the step) is
    never sent again: it could arrive twice. It fails with `unsure: It may
    not have gone through…` (`hc::MAYBE_NOT`), which the window shows as
    a note, not an error, keeping the text in the box
    (`src/lib/errors.js` `unsure`, `Composer.tsx`). A chat message is
    already safe: it goes to the helper as a named command, tried again
    under the same name when herdr-core cut it off, and the helper does
    each name once (`agentd.rs` `command`, `sheepy_agent.py` `TAKEN`). A
    terminal's write would need herdr-core's help (a proposal below).

    Checked against the real herdr-core by `scripts/real-crash.sh`
    (`src-tauri/src/sessions/real_crash.rs`), for this computer, then a
    machine: a Sheepy (A, a process of its own, watching only) begins the
    update and is killed (SIGKILL) as soon as its journal names
    herdr-core's update process; the next one (B) starts and sends,
    presses keys and reads, here and on the machine, through the restart.
    herdr-core's update takes a second or two on a quiet computer, so it
    waits, at its download here and before its restart on the machine
    (stand-ins for curl and ssh that then run the real thing), until B
    is in use: the kill always lands mid-update, and B's calls always
    meet the restart. Every message and key lands exactly once, none
    fails, the terminals keep their address and start, herdr-core ends
    at the release wanted, and its silence past Sheepy's gate is under
    10 s (`SILENCE`, real_update.rs's bound). Measured on a Mac (0.1.22
    to 0.1.23, two runs, load averages 13–20): A named the process 1–8 ms
    after spawning it; B held its calls 2.2–3.7 s here and 1.6–4.8 s on
    the machine; herdr-core didn't answer for 0.63–1.0 s at most; no call
    failed (75 and 48). In Linux CI (run 52388051496): A named it in
    under 1 ms; B held its calls 0.83 s here and 0.47 s on the machine;
    herdr-core didn't answer for 0.14 s at most; 135 calls, none failed.
    On the code before this, B never
    holds its calls (the test fails there, "B didn't hold its calls for
    the update A left").

    **In a release** (watching only, decision 26), the update runs too:
    without it, nobody on a release would get herdr-core's updates. It's
    safe there because the window's decider holds off for a machine
    shown updating, and the update is the only thing a watching Sheepy
    does, under the reconciler's lock (one per Mac). Main's rules stand:
    one place at a time, this computer first; never while an action runs
    there; the terminals compared after each; halt on any loss; never
    `--force`, never back.

    **Proposals to herdr-core** (decision 15): an update that starts the
    new core before the old one lets go (no gap at all); a view that
    stays attached across it; keys typed while a machine's line
    reconnects kept, not dropped; an id on a write (`send --id`, `keys
    --id`) that herdr-core does once, so one cut off by a restart can be
    sent again safely. herdr-core 0.1.23 hands its terminals' programs to
    the next core (their holders keep them: "Planned restart (e.g. after
    an update): screens are saved, programs keep running, the next core
    adopts them"), but not its socket or its connections: the old core
    closes them ("the core restarted while this ran (an update?)"), and
    a new call waits for the next core to listen. Nothing in its update
    passes a listening socket on (its `update --help` and messages, read
    from the release); handing the socket over (the next core started
    with it, before the old one lets go) is the first proposal.
29. **A herdr-core Sheepy doesn't work with blocks the release.** The
    release carries one herdr-core: the pinned one
    (`src-tauri/herdr-core.json`), or a newer one of the same generation
    `scripts/herdr-core-pick.mjs` picks, and never one older than the
    previous Sheepy release carried (that one, then). What it's picked
    from is known first or the run stops (`scripts/herdr-core-inputs.sh`):
    herdr-core's latest release, and the previous Sheepy release's
    `herdr-core.json` (its asset, else its tag's file); one that can't be
    read is an error, never a fallback. Its checks
    (`scripts/herdr-core-gate.sh`, in CI's real-machine job, on every
    run, a release's too) run Sheepy's real tests against exactly that
    one: `scripts/real-machine.sh`, then `scripts/real-update.sh` from
    each older release a person may update from: what the previous
    Sheepy release carried (always, when it's older), the newest older
    of the pinned one and its `previous`, and the oldest (`oldest`);
    then `scripts/real-crash.sh` from the first of them (a Sheepy killed
    mid-update, decision 28). Any failure stops the release, naming herdr-core's
    release, the script and the failing tests; nothing is skipped and
    nothing falls back. Every command, flag, field, label, OSC report and
    error of herdr-core's Sheepy relies on is listed with the real tests
    that give it the real one (`scripts/herdr-core-interface.mjs`): a
    command or flag in Sheepy's code that isn't listed fails
    `test/herdr-core-interface.test.js`, and one listed that the real
    tests didn't give the real one fails the gate. A scheduled run
    (`.github/workflows/herdr-core-latest.yml`, daily) checks herdr-core's
    latest of the generation the same way, from the same releases (the
    real upgrade path from the previous Sheepy release). The gate is shown to catch
    breaks: with `SHEEPY_REAL_BREAK` the real tests talk to herdr-core
    through `scripts/herdr-core-break.py`, which renames `created_ms`
    (caught by `real_machine_observed`), refuses `run --keep`
    (`real_close_ends_a_kept_chat_for_good`), changes the error's shape
    (`real_machine_open_and_not_open`), or keeps the core from answering
    for 30 s after its update
    (`real_update_here_then_the_machine_nothing_noticed`).

## Where the code is

- `src-tauri/src/sessions/`: record (database), observe, decide, act,
  check, watch (loops, lock), migrate, the CLI's logic; `bin/sheepy-sessions.rs`.
- `src-tauri/src/sheepy_agent.py`: the helper (OSC 7501 / 7577 go here).
- `scripts/sheepy-test.sh`: the test setup ("Sheepy Test", macOS);
  `scripts/real-machine.sh`, `scripts/real-update.sh`,
  `scripts/real-crash.sh`: real herdr-core, isolated, two homes, one as a
  machine (work on Linux; run in CI).
- The latest commit (`WIP: …`) says what's done, half-done and failing.

## Out of scope here

Pinning the herdr-core version in the release and app workflows, and a fix
to the helper's shell environment, are on a separate branch that isn't
pushed. Don't redo them; `core_update.rs` reads `src-tauri/herdr-core.json`
as it is.

## What can and can't be done on Linux

Everything but running the macOS app: the Rust side and its tests, the
window's code and its tests (vitest, jsdom), the helper, and real
herdr-core tests (`scripts/real-machine.sh`, `scripts/real-update.sh`, two
isolated homes, one as a machine) all run on Linux, as CI does. The
window's behaviour is tested through its component tests; the app itself
(`scripts/sheepy-test.sh`, macOS only) is built and tried by the
maintainer's agent on a Mac, which also covers macOS-only paths (`ps` and
`lsof` instead of `/proc`, notifications). Write for both: where a path
differs on macOS, test it with the stand-in, and note it in the commit for
the Mac review.

## Rules

- **Never touch real sessions.** Work and test only against isolated
  herdr-cores (own HOME or `HC_SESSION`, own socket, none of the caller's
  `HC_` variables) as `scripts/real-machine.sh` does. Never stop, restart,
  update or send to a herdr-core you didn't start for the test, nor its
  terminals; never modify `~/.sheepy`, an installed Sheepy, or the
  machine's own herdr-core binary.
- **Tests with every change**, covering corner cases; show a new test
  fails on the old code. Checks before each commit: `cargo fmt --check`,
  `cargo clippy --all-targets --locked -- -D warnings`, `cargo test
  --locked`, `npm run typecheck`, `npm test` (Node ≥ 22.13).
- **Public repository:** no company names, internal tools or hosts in
  code, tests, docs or commits; generic examples (`vps`, `devdesk`,
  `/srv/shop`). Public npm registry only.
- **Commits:** detailed bodies (what, why, how verified). Push to
  `session-truth` only; don't open a PR or merge: the maintainer's own
  agent tests and reviews it first.

## State at hand-off (WIP commit `ec90241`)

**The crate doesn't compile at this commit**; no checks have run on it.
The last commit that builds and passes is `32c744e` (phase 2, before the
model change).

- **Done, with unit tests, not yet compiled:** `sessions/record.rs`
  (schema v2: archive, forks, typed per-conversation key/value, actions
  journal, events, reconciler heartbeat; no Sheepy ids; `synchronous=FULL`;
  daily backups, 7 kept, restore on a failed integrity check; migration
  from v1), `sessions/view.rs` (herdr-core's picture from `events --json`,
  snapshot then every change; sessions from it, helper states, archive and
  forks; tells a terminal herdr-core is recovering from a kept helper that
  came back as a shell; second copies; fork-label mismatches),
  `sessions/decide.rs` (per machine, only once its current connection
  settled: relabel the conversation id, keep the fork link, archive and
  notify once on a final end, helper retry 5 s then 30 s then notify,
  tidy after a resume, stop a second copy, move an idle session off an
  older helper; never resumes what herdr-core recovers).
- **To port to the new record** (the WIP commit's body says what each
  needs): `act.rs` (re-read the terminal with `hc get`, matching
  `created_ms`, before each action), `check.rs` (on the view), `cli.rs`,
  `watch.rs` (per-machine loops on the view), `migrate.rs`,
  `scenarios.rs`, `person.rs` and `lib.rs` (close = journal, kill, archive
  as closed, `rm`). Delete `observe.rs` and `uuid7.rs`. Add rusqlite's
  `backup` feature in `Cargo.toml`.
- **Not started:** the helper's OSC 7501 / 7577 reports (the helper copies
  itself to `helper.py` so the resume command fits), `HELPER_VERSION` 8,
  `--keep` for helpers; the window (fast start, Fork disabled before the
  first message, end notifications with Resume, outside sessions in the
  sidebar, opt-in Move to chat, no id in any rendered text); checking
  whether `claude --resume` and Codex's resume keep the conversation id;
  rewriting `docs/design/sessions.md` to the new model, with a table of
  what Sheepy stores now against before; the soak script;
  `docs/testing-sessions.md`.
- **Known issues:** `hc ls --json` has no labels (the events snapshot
  does, and remote machines' terminals come through the local core's
  stream): write this up as an upstream proposal. `resume_in_terminal` in
  `lib.rs` puts the first 8 characters of the conversation id in a
  visible label, against decision 1.
- **Known test failures on macOS only** (they fail on `main` too, from
  the machine's environment): `files::tests` (5), the stand-in's
  `terminals_run_their_programs_here_and_on_machines_as_herdr_core_does`,
  `logs::tests::codex_logs_gone_or_odd_are_passed_over`, and four of the
  process-look tests. CI runs on Linux; there they pass.
