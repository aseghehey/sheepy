# Hosts: the plan for the herdr-core boundary

You're working on branch `host-boundary`, from `main` after the sessions
work merged (PR #111). This file says what to build, how to judge it and
when it's done. Read it all, and `docs/design/sessions-plan.md` (its
tenets and decisions still hold), before starting.

## Why

Sheepy works well with herdr-core, but herdr-core is written into it
everywhere: its command names and flags, its JSON, its labels, its OSC
reports, its machine model, its version quirks. Sheepy should keep
working this well with herdr-core while leaving the door open to another
program like it. That means one boundary, a **host**, with herdr-core as
its one implementation (its adapter), and Sheepy asking the host what it
can do (capabilities) instead of assuming.

This is a refactor. **No behaviour changes.** Not one: the window, the
CLI, the record, the notices, the error text, the timings, what is run on
each machine. Anything that would change behaviour is a separate change,
after this one, and is noted, not made.

## Tenets

From `sessions-plan.md`, in this order: **truthful, reliable, simple**.
For this work, simple means: the boundary is the smallest set of
operations Sheepy uses today, named for what Sheepy needs (not for
herdr-core's commands), with herdr-core's details only in its adapter. No
second implementation beyond the test host, no plugin system, no
configuration to pick a host.

## Decision 28 (add it to `sessions-plan.md`)

28. **A host boundary.** Everything Sheepy asks of the program that runs
    its terminals goes through one trait, `Host` (`src-tauri/src/host/`),
    with herdr-core as its one adapter (`host/herdr_core.rs`). The rest of
    Sheepy names no herdr-core command, flag, JSON field, label key, OSC
    number or version. What a host may or may not do is a capability it
    reports (`Capabilities`: brings back a lost terminal on its own
    report, reports an agent's status, lists another machine's
    terminals, updates itself, keeps finished terminals' records…), read
    once per machine per connection; Sheepy does what it does today when
    a capability is there, and what it does today without it when it
    isn't (as today with herdr-core before 0.1.23). The picture, the
    record, the reconciler, the check and the window don't change.

## Steps

Each step ends green: every check below, and the regression suite on both
the base and the branch.

0. **The regression suite, first, on the base.** Before any refactor
   commit: write it, run it on `main`, and prove it catches bugs (seeded
   mutations, below). Commit it on its own. This step is done when
   `scripts/both.sh` passes on `main` against itself and every seeded
   mutation fails it.
1. **The trait and capabilities**, with herdr-core's adapter calling the
   code that exists today (moved, not rewritten). Nothing calls it yet.
2. **Move the callers**, one area per commit: the picture and its stream
   (`lib.rs` `follow_core`, `fresh_picture`), the machines list, terminal
   operations (`run`, `get`, `ls`, `label`, `kill`, `rm`, `keep`, `read`,
   `send`, `keys`, `interrupt`), exec on a machine (`hc::sh`, `exec`),
   helper start (`start_helper`), Move to chat, updates (`core_update.rs`),
   setup and install (`setup.rs`). After each: the suite on both.
3. **Labels and reports behind the adapter**: `sheepy.*` label keys and
   OSC 7577/7501 become the adapter's (the helper still writes the same
   bytes; the adapter says which, and the capability says whether).
4. **Capabilities instead of version checks**: every place that tests a
   herdr-core version or answer shape (`ls --on`, 0.1.23's resume
   reports, …) asks a capability instead.
5. **The fence**: clippy `disallowed_methods`/`disallowed_types` (as
   today for `Command::new`) so only `host/herdr_core.rs` may call
   `hc::run`, `hc::core_command`, `hc::sh` and friends; a test that greps
   the tree outside `host/` for herdr-core's command names, label keys and
   OSC numbers and fails on any.
6. **The test host** (`host/fake.rs`, test-only): a second `Host` in
   memory, used by the contract tests (below) alongside the herdr-core
   adapter on the stand-in. Not shipped.

## The regression suite (the most important part)

The maintainer's words: the tests must be really good, and green on both
the refactor and the original. So:

- **Black-box, through entry points that don't move.** The suite drives
  Sheepy only through what the refactor must keep: the window's Tauri
  commands (their names and JSON), the `sheepy-sessions` CLI (its words
  and output), the database files (`sessions.db`, `sheepy.db`), and what
  is asked of herdr-core (the stand-in's call log, `hc/fake.rs`, and a
  real herdr-core's, as `real_an_existing_users_sessions_are_left_alone`
  logs it). It never calls an internal function the refactor may rename
  or move. Put it in `src-tauri/tests/` (an integration test crate) or,
  if a command isn't reachable from there, behind one small
  `#[doc(hidden)] pub mod for_tests` that re-exports only those entry
  points; that module is frozen by this plan.
- **What it covers**, at least: every session state and how it shows
  (running, working, waiting, idle, ended each way, recovering,
  archived, closed, outside Sheepy, a fork under its parent); open,
  close, resume, fork, Move to chat, Open in terminal, restart, the
  sign-in notice, the ended notice with Resume; a lost helper; a crash
  and its retries; a machine slow, dropped, reconnecting, unreachable; a
  herdr-core restart; an update here and on a machine, and one that
  fails part way; two Sheepys on one home (the lock); an existing user's
  upgrade (watching only: nothing done, today's files unchanged); a
  newer Sheepy's record (read only); a broken record (set aside once);
  migration. For each: the commands' answers, the record's rows and
  events, and the **exact sequence of herdr-core calls** (golden files,
  reviewed by hand once, on the base).
- **Golden files**: the herdr-core call log and the CLI and command
  outputs, with times, ids and paths normalised. A difference fails the
  test and prints a diff. Regenerating them is a deliberate, reviewed
  step (`SHEEPY_GOLDEN=update`), never done to make a test pass during
  the refactor.
- **`scripts/both.sh`**: checks out the base (`main` at the commit the
  branch started from, or `$BASE`) and the branch into two worktrees,
  copies the suite (and its golden files) from the branch into both, and
  runs it in each. Both must pass. CI runs it on every push to the
  branch, as a job of its own, and the real-herdr-core tests
  (`real-machine.sh`, `real-update.sh`) on both too.
- **Seeded mutations**, before the refactor starts, each one a small
  patch the suite must fail on (kept in `scripts/mutations/`, applied and
  reverted by a script, run in CI on the base weekly or by hand): the
  loops acting while watching; a close that doesn't end its terminal; a
  retry counted when busy; an update while an action runs; a label
  written to the wrong terminal; Move to chat ending the outside copy
  before its chat is ready; a machine's error shown on another's
  sessions; the archive row kept after a resume; a fork shown without its
  parent; a migration that writes today's file. Add more as you find
  gaps: any mutation the suite survives is a test to write.
- **Contract tests for `Host`** (step 6): one set of tests, run against
  the herdr-core adapter on the stand-in, against the real herdr-core
  (ignored, by `real-machine.sh`), and against the test host: each
  operation's answers and errors as Sheepy relies on them. These are in
  addition to the regression suite, not instead of it.
- **Coverage can't drop**: the Rust floor (`scripts/rust-coverage.mjs`,
  90%) holds, and the branch's share of lines is at least the base's.
  Run `cargo mutants` on `host/` and on the files you moved callers out
  of; every surviving mutant is either killed by a new test or
  explained in the commit.

## Checks before each commit

`cargo fmt --check`, `cargo clippy --all-targets --locked -- -D
warnings`, `cargo test --locked`, `npm run typecheck`, `npm test` (Node ≥
22.13), and `scripts/both.sh`.

## Rules

As `sessions-plan.md` says, and:

- **Never touch real sessions.** Only isolated herdr-cores, as
  `scripts/real-machine.sh` makes them.
- **No behaviour changes.** If a golden file would change, stop: either
  the refactor is wrong, or it's a behaviour change for a later commit.
- **Public repository:** no company names, internal tools or hosts;
  generic examples (`vps`, `devdesk`, `/srv/shop`). Public npm registry.
- **Commits:** detailed bodies (what, why, how verified). Push to
  `host-boundary` only; don't open a PR or merge.

**When you finish** (or stop): push, and write `HANDOFF.md` at the
branch's top: what's done, what isn't, each seeded mutation and the test
that catches it, coverage before and after, and anything you found that
should change behaviour later.
