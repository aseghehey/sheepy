# Sessions: the plan to finish

The work on branch `session-truth`, and what's left. Read
`docs/design/sessions.md` first (the design), then this. Everything here
is agreed with the maintainer; ask before changing a decision.

## The model, in one paragraph

herdr-core is the source of truth for every session that has a terminal.
Sheepy is an interface to it: it creates, revives, renames, regroups,
forks and ends sessions through herdr-core, and stores nothing herdr-core
already holds. A live or recently finished session is its herdr-core
terminal and its labels. Sheepy's own database keeps only what herdr-core
can't: the archive (sessions with no terminal any more), forks (links
between conversations, forever), room for per-conversation features, a
journal for multi-step actions, history, and backups.

## Decisions (agreed)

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
    to herdr-core.
14. **herdr-core updates:** only herdr-core's latest release; this
    computer first, then each machine, one at a time, never while an action
    runs there, retried with backoff; after each, compare the terminal list
    before and after (by identity) and stop the rollout on any loss.
    Messages sent during a core restart are held and sent once (an id the
    helper ignores if seen).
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

## Where the code is

- `src-tauri/src/sessions/`: record (database), observe, decide, act,
  check, watch (loops, lock), migrate, the CLI's logic; `bin/sheepy-sessions.rs`.
- `src-tauri/src/sheepy_agent.py`: the helper (OSC 7501 / 7577 go here).
- `scripts/sheepy-test.sh`: the test setup ("Sheepy Test", macOS);
  `scripts/real-machine.sh`, `scripts/real-update.sh`: real herdr-core,
  isolated, two homes, one as a machine (work on Linux; run in CI).
- The latest commit (`WIP: …`) says what's done, half-done and failing.

## What's left

See the WIP commit's body for the exact state. In order:

1. Finish the model change (decisions 1–6): remove what it makes
   unnecessary (runs and machines tables, UUIDv7, intent/fact
   duplication), labels as truth, archive, forks table, the extensible
   per-conversation table.
2. Helper: OSC 7501 status, OSC 7577 resume, `--keep` (decision 3), with
   a real herdr-core test: kill the holder, herdr-core brings the helper
   back on the same conversation, Sheepy doesn't also resume it.
3. Per-machine loops on the event stream, fast start (8, 9), with the
   start times measured.
4. Re-read before acting, crash retries, notifications, backups (10–12).
5. Outside sessions and Move to chat (7), tested on Linux with `claude`
   started over plain ssh outside herdr-core, in a test folder.
6. Updates as in 14, with the before/after terminal comparison.
7. Forks disabled before the first message (6); no id in any text the
   window renders (1).
8. A soak script (`scripts/soak.sh`) that only ever touches a test setup
   (refuse otherwise): kill helpers, restart the test core, drop a test
   machine's connection, `check` after each; log to a file.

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
