# Modularity: the plan to bring the code in line with AGENTS.md

[AGENTS.md](../../AGENTS.md) says how Sheepy's code is written: a file is one
job and under 800 lines, a function under about 60, one way to do each thing.
Much of today's code was written before those rules. This file measures how
far it is from them and lists the small pull requests that close the gap,
in an order that stays out of the way of work in flight.

Every one of these pull requests is a **refactor: no behaviour changes**.
Not the window, the CLI, the record, the error text, the timings, nor what
runs on each machine. Anything found along the way that should behave
differently is noted (at the end) and done separately.

## The audit

Measured on `main` at b33ca42. Lines are `wc -l`; "production" is a Rust
file's lines before its inline `#[cfg(test)] mod tests`; function lengths
are from the `fn` line to its closing brace.

### Files over the 800-line budget

27 of the 311 code files, listed in `test/file-size.test.js`'s
`OVER_BUDGET`, and `test/helper-kiro.test.js`, which PR #129 took to 810
lines (b7b31af) as this went in:

| File | Lines | Production / tests | What's wrong |
|---|---:|---|---|
| `src-tauri/src/lib.rs` | 17,185 | 7,084 / 10,101 | About 20 jobs (below); 61 commands; 208 tests in one module |
| `src-tauri/src/tests_bring_in.rs` | 4,013 | tests | 121 tests in one file |
| `src-tauri/src/hc/fake.rs` | 3,674 | 2,223 / 1,451 | The fake home, the herdr-core stand-in, its answers and processes in one file |
| `src-tauri/src/agentd.rs` | 2,743 | 840 / 1,903 | Tests are two thirds |
| `src-tauri/src/files.rs` | 2,597 | 704 / 1,893 | Tests are three quarters |
| `test/helper-signals.test.js` | 2,321 | tests | One file for every signal test |
| `src-tauri/src/sessions/watch.rs` | 2,247 | 1,211 / 1,036 | `step` 134, `pass` 113, `machine_loop` 106, `watch` 104 lines |
| `src-tauri/src/logs.rs` | 2,066 | 610 / 1,456 | Tests are 70% |
| `src-tauri/src/sessions/record.rs` | 2,028 | 1,294 / 734 | The record and its schema migrations together |
| `test/agents.test.js` | 1,833 | tests | Every agent's finder in one file |
| `src-tauri/src/sessions/act/tests.rs` | 1,735 | tests | 52 tests in one file |
| `src-tauri/src/core_update.rs` | 1,670 | 672 / 998 | |
| `src-tauri/src/sheepy_agent.py` | 1,496 | | The helper's state, its `Doing`, the runners, the login shell's environment and `main` in one part |
| `src/styles.css` | 1,341 | | Every screen's styles in one sheet |
| `src-tauri/src/sessions/scenarios.rs` | 1,295 | tests | One real test is 320 lines |
| `src-tauri/src/pty.rs` | 1,289 | 540 / 749 | |
| `src-tauri/src/sessions/view.rs` | 1,285 | 713 / 572 | `session_of` 118 lines |
| `test/helper-chat.test.js` | 1,258 | tests | |
| `test/helper-kiro.test.js` | 810 | tests | `composer-badges` takes it to about 1,070 |
| `src-tauri/src/hc.rs` | 1,201 | 692 / 509 | |
| `src-tauri/src/sessions/act.rs` | 1,144 | 1,143 / (in `act/tests.rs`) | `carry_out` 306 lines, `finish` 133 |
| `src/components/Chat.tsx` | 1,143 | | `Chat` is one 822-line component: 42 `useState`, 24 `useEffect`, 19 `useRef` |
| `src-tauri/src/setup.rs` | 1,122 | 241 / 881 | Tests are 80% |
| `src-tauri/src/sessions/decide.rs` | 1,002 | 460 / 542 | `decide` 212 lines |
| `src/App.tsx` | 971 | | `App` is one 885-line component: 34 `useState`, 40 `useEffect`, 16 `useRef` |
| `src-tauri/src/notify.rs` | 936 | 434 / 502 | |
| `src-tauri/src/store.rs` | 933 | 484 / 449 | |
| `src-tauri/src/agents/codex/run.py` | 854 | | `CodexRunner` is one 742-line class, 42 methods |

Half of the problem is tests kept inline: in ten of the Rust files above,
moving the tests to a file of their own (as `sessions/act/tests.rs` already
is) brings the production part under the budget.

### Functions over 60 lines

36 of the Rust side's 813 production functions (4%). The longest:

| Function | Lines |
|---|---:|
| `sessions/act.rs` `carry_out` | 306 |
| `lib.rs` `copies_in` | 258 |
| `sessions/decide.rs` `decide` | 212 |
| `lib.rs` `start_session` | 171 |
| `sessions/migrate.rs` `migrate` | 136 |
| `lib.rs` `run` | 135 |
| `sessions/watch.rs` `step` | 134 |
| `sessions/act.rs` `finish` | 133 |
| `sessions/view.rs` `session_of` | 118 |
| `sessions/watch.rs` `pass` | 113 |
| `sessions/cli.rs` `run_as` | 108 |
| `sessions/watch.rs` `machine_loop` | 106 |
| `lib.rs` `restart_timed`, `open_in` | 104 each |
| `person.rs` `close` | 100 |

The window's two big components (`App`, `Chat`) are the same problem in
React: each is one function holding every piece of state its screen has.

### What `lib.rs` holds

Its production part, by job, in file order (lines):

| Job | Lines | Becomes |
|---|---:|---|
| The events stream and the picture (`follow_core`, `fresh_picture`) | 224 | `picture.rs` |
| Sending, keys, the screen, why an agent ended | 192 | `send.rs` |
| Machines, programs on them, ssh's config, a machine's sign-in | 240 + 60 | `machines.rs` |
| Ending and removing terminals (`end_and_remove`, `terminal_now`) | 239 | `ending.rs` |
| Restart and fork | 276 | `restart.rs` |
| The STOP script and its process macros | about 420 | `stop.rs`, with `stop_agent`, `quit_limit` (198) |
| Move to chat (`take_over`) and whether it can (`can_take_over`, `still_runs_it`) | 899 | `take_over.rs`, `take_over/check.rs` |
| Who holds a conversation (`holds`, `Holder`, `unseen_error`, `open_in`) | 500 | `holders.rs` |
| Copies of a conversation elsewhere (`copies_in`), telling processes apart, Codex's command line | 1,391 | `copies.rs`, `processes.rs`, and Codex's words to `agent/codex.rs` |
| Untie, resume, reopen, chat else terminal | 600 | `resume.rs` |
| A new session, starting the helper, waiting for it (`READY_SECS`) | 519 | `start.rs` |
| Pasted images; an agent's settings and restart | 201 | `images.rs`, and into `restart.rs` |
| The reconciler's hands (`impl act::Hands`), `sessions_state` | 220 | `hands.rs` |
| To and from a terminal | 205 | `terminal_moves.rs` |
| Folders and trusting one | 150 | `folders.rs` |
| Development snapshots, the test build | 77 | `dev.rs` |
| Thin commands, module declarations, `run` | about 350 | stays: `lib.rs` is the commands and `run` |

What stays in `lib.rs` is what it should own (AGENTS.md): the module
declarations, the command list and `run`, under 800 lines with
`every_command_is_declared_and_allowed`, which reads `lib.rs` itself and
must stay beside `generate_handler!`.

## Every refactor pull request

- **One move or one split per pull request**, small enough to review in a
  sitting. Its title says it's a move: `Move: holders out of lib.rs`.
- **Mechanical moves first**: code and its tests move together, byte for
  byte; only `mod`, `use` and visibility (`pub(crate)`) lines change.
  Functions are split only after their file has moved, each in a pull
  request of its own.
- **The regression check**, run on the base and on the branch:
  1. every check CI runs (`npm run check`, the coverage floors), green on
     both;
  2. the same tests: `cargo test --locked -- --list` (and the logic and
     screen tests' names) give the same test names on both, by their last
     path part, none lost;
  3. the Rust share of lines run (`scripts/rust-coverage.mjs`) no lower on
     the branch;
  4. for a move, `npm run moved-only -- origin/main`
     (`scripts/moved-only.mjs`, step 0) passes: every line the diff adds is
     one it removes, and every line it removes is added back, apart from
     `mod`, `use` and visibility. Code wrapped again at its new depth counts
     as moved, and is listed; so are new `use` lines and the `//!` lines at
     the top of a new file. Its output goes in the pull request;
  5. for a function split, the function's tests are unchanged and green on
     both, and `cargo mutants` on it leaves no surviving mutant the base
     didn't have;
  6. for the window, the screenshots (`npm run screenshots`) are the same,
     pixel for pixel;
  7. for the helper's Python, the joined script (`HELPER` in `agentd.rs`,
     `AGENTS_PY` in `logs.rs`) is byte-identical, so `VERSION` doesn't move.
- **The file comes off `OVER_BUDGET`** in the same pull request once it
  fits.
- **Release notes**: "None: a refactor, no change to the app."

## What carries over from the host-boundary plan

The `host-boundary` branch has one commit, its plan
(`docs/design/host-plan.md` there), and no code; `main` has moved on
107 commits since. What still applies:

- **No behaviour changes, proven by tests that don't move.** Its
  regression suite drives Sheepy only through what a refactor keeps: the
  commands' names and JSON, the CLI's output, the database files, and the
  herdr-core calls the stand-in logs (`hc/fake.rs`). The check above is
  that idea at the size of a move. For the function splits, where the
  tests don't move at all, it is the suite itself.
- **Seeded mutations**: here, `cargo mutants` on each function split
  (check 5). A mutant that survives is a test to write first, in a pull
  request of its own.
- **herdr-core's details in one place** (its steps 3 to 5): label keys
  (`"sheepy.…"` literals: 28 in `lib.rs`, 28 in `sessions/view.rs`, and in
  `decide.rs`, `check.rs`, `agentd.rs`, `store.rs`, `migrate.rs`), OSC
  report numbers (in eight files) and version checks (in seven) gather in
  `hc/`, and a test fails on one outside it. PR #115's
  `scripts/herdr-core-interface.mjs` already lists every command and flag
  Sheepy gives herdr-core and fails on a new one; this extends it to
  labels, reports and versions. Wave F.

What doesn't, for now:

- **The `Host` trait, `Capabilities` and a second, in-memory host.**
  There is one program that runs Sheepy's terminals, and `hc/fake.rs`
  already stands in for it in tests. A trait for a second program that
  doesn't exist is the speculative abstraction AGENTS.md rules out. Once
  herdr-core's details are in `hc/` (wave F), adding the trait is a small
  change if a second program ever comes.
- **Its "decision 28"**: PR #115 uses that number for herdr-core's
  zero-downtime updates. A host decision, if one is made, takes the next.

## The sequence

Work in flight as this is written, and the files it changes:

- **PR #115** (`herdr-release`): `core_update.rs`, `hc.rs`, `hc/fake.rs`,
  `pty.rs`, `person.rs`, `setup.rs`, `agentd.rs`, `lib.rs`, `sessions/`
  (`watch`, `view`, `record`, `cli`, `scenarios`), small changes to
  `App.tsx` and a few components.
- **`composer-badges`**: `lib.rs` (about 1,100 lines, all through it),
  `agentd.rs`, `agent.rs`, `agent/kiro.rs`, `logs.rs`, the helper's Python,
  `tests_bring_in.rs` and `tests_bring_in/kiro.rs`, `sessions/scenarios.rs`,
  `Chat.tsx`, `App.tsx`, `styles.css`, badges, `CONTRIBUTING.md`'s badges
  section, many tests.
- **`codex-questions`**: the Codex helper (`agents/codex/run.py`) and the
  question cards (`Chat.tsx`, `QuestionCard.tsx`, `AskCard.tsx`).
- **`slash-models`**: slash commands and model lists (`src/lib/slash.js`,
  `src/lib/agents/*/slash.js`, `ModelMenu.tsx`, `src/lib/models.js`, the
  finders' model lists).

`lib.rs` is changed all through by both PR #115 and `composer-badges`, in
its code and its tests, so it is split only once both have landed. Waves
A and B don't wait for that.

### Step 0: the tools (any time)

| # | Scope | Risk |
|---|---|---|
| 0 | `scripts/moved-only.mjs`: reads `git diff <base>...HEAD`, and fails naming each added line that isn't a removed one (whitespace aside), apart from `mod`, `use`, visibility and blank lines. With its test. | None: a script |

### Wave A: files no work in flight touches (any time)

| # | Scope | Risk |
|---|---|---|
| A1 | `files.rs`: its tests to `files/tests.rs`, split by topic under `files/tests/` | Low |
| A2 | `store.rs`, `notify.rs`: their tests to `store/tests.rs`, `notify/tests.rs` | Low |
| A3 | `sessions/decide.rs`: tests to `decide/tests.rs`; `sessions/act/tests.rs` split by topic under `act/tests/` | Low |
| A4 | `test/helper-signals.test.js`: split by topic | Low |
| A5 | The window's last direct `invoke` calls (`Notifications.tsx`'s `notify_*`, `main.tsx`'s `save_snapshot`) into `src/lib/core.ts` | Low: same calls, one door |

### Wave B: after PR #115

| # | Scope | Risk |
|---|---|---|
| B1 | `core_update.rs`, `pty.rs`, `hc.rs`, `setup.rs`: tests to `<module>/tests.rs` | Low |
| B2 | `hc/fake.rs` into `hc/fake/` (home, herdr-core stand-in, answers, processes), `fake.rs` re-exporting what tests use, so no caller changes | Medium: every Rust test uses it |
| B3 | `sessions/watch.rs`, `view.rs`, `record.rs`: tests out; the record's schema migrations (`migrate_v1` and kin) to `record/schema.rs` | Low |

### Wave C: after `composer-badges` (and PR #115)

| # | Scope | Risk |
|---|---|---|
| C1 | `OVER_BUDGET` gets each file's lines at that time as its ceiling: a listed file may shrink, never grow | None |
| C2 | `lib.rs`: `machines.rs`, `ending.rs`, `folders.rs`, `dev.rs`, each with its tests | Low. `include_str!` paths (`stats.sh`) are relative to the file; keep the module beside it |
| C3 | `lib.rs`: `stop.rs` (the STOP script, its macros, `stop_agent`) | Medium: `macro_rules!` are scoped by order; the macros move with their only users |
| C4 | `lib.rs`: `holders.rs` | Low. `HELD_UNSEEN` is read by `sessions/act.rs`; its path changes |
| C5 | `lib.rs`: `processes.rs`, then `copies.rs`; Codex's command-line words to `agent/codex.rs` | Medium: three files from one 1,391-line block, so two pull requests |
| C6 | `lib.rs`: `take_over.rs` and `take_over/check.rs` | Medium: 899 lines, the most cross-calls |
| C7 | `lib.rs`: `resume.rs`, `start.rs`, `restart.rs`, `images.rs` | Medium: what `composer-badges` changed most |
| C8 | `lib.rs`: `picture.rs`, `send.rs`, `hands.rs`, `terminal_moves.rs`; `lib.rs` is the commands and `run` and comes off the list | Low |
| C9 | `tests_bring_in.rs` and `sessions/scenarios.rs` split by topic; `agentd.rs`'s tests out, `retire` to `agentd/retire.rs` | Low |
| C10 | `test/agents.test.js` (by agent), `test/helper-chat.test.js`, `test/helper-kiro.test.js` (by topic) | Low |
| C11 | `styles.css` into `src/styles/` by screen, imported in today's order | Medium: the cascade is order-sensitive; screenshots must match |
| C12 | `App.tsx`: its state into hooks in `src/app/` (the picture and machines, back and forward, updates, sessions outside, reopening after a restart, the record, forks, read and unread, shortcuts); `App` draws the layout | Medium: effects' order; the screen tests and screenshots hold it |

### Wave D: after `codex-questions` and `slash-models`

| # | Scope | Risk |
|---|---|---|
| D1 | `Chat.tsx`: `useTranscript` and `useHelperEvents` to their own files; the entry parts (`EntryView`, `ToolGroup`, `PlainText`, `MessageActions`, `ForkedFrom`, `SavedImage`) to `components/chat/`; find in the conversation, the queue and the chat's actions (take over, restart, fork) as hooks | Medium: most screen tests go through it |
| D2 | `sheepy_agent.py` into parts joined in today's order (`HELPER`): the state, `Doing`, the runners, the login shell's environment, `main` | Low: the joined script is byte-identical (check 7) |
| D3 | `agents/codex/run.py`: measured again once `codex-questions` lands; its question handling to a part of its own | Medium |
| D4 | `logs.rs`: tests to `logs/tests.rs` | Low |

### Wave E: functions (after their file's move)

One function per pull request, longest first: `copies_in`, `carry_out`,
`decide`, `start_session`, `migrate`, `run`, watch's `step`, `pass`,
`machine_loop` and `watch`, `session_of`, `run_as`, `close`, then the
rest over 60 lines. Each is split into named steps, its tests unchanged
(check 5). Medium risk each: this is where behaviour could slip, and why
mutants are run. Last, `clippy.toml` sets `too-many-lines-threshold = 60`
(the 95th percentile) and `-W clippy::too_many_lines` joins CI's clippy,
any function left over carrying an `#[allow]` that says why.

### Wave F: herdr-core's details in `hc/`

Label keys, OSC report numbers and version checks into `hc/` (above), a
test that fails on one outside it, and `herdr-core-interface.mjs` taught
them. After waves C and E, so they move code once. Medium risk: touches
`sessions/view.rs` and `decide.rs`.

## Done when

`OVER_BUDGET` is empty, no production function is over 60 lines without an
`#[allow]` that says why, the window calls Rust only through `core.ts`, and
herdr-core's labels, reports and versions are named only in `hc/`.

## Found along the way (separate changes, not refactors)

- The window tells some errors apart by their text: `mayClear` and
  `backAlready` in `src/lib/revive.js` match "It's open in Sheepy
  already". A structured error, as the hidden holder's JSON already is,
  would keep a reworded message from changing what's retried.
- Four of `lib.rs`'s eight `#[allow(clippy::too_many_arguments)]` don't
  say why (AGENTS.md asks that they do); the function splits will remove
  most of them.
- Tests use the same few UUIDs across files (one appears 97 times); made-up
  ids that look made up would be clearer.
