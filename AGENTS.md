# How Sheepy's code is written

These are the rules for code in this repository, for people and for coding
agents (`CLAUDE.md` links here). How to set up, run the tests, open a pull
request and release is in [CONTRIBUTING.md](CONTRIBUTING.md); how Sheepy
works is in its [How it works](CONTRIBUTING.md#how-it-works).

The aim: code that is **modular, readable and as simple as it can be**.
Behind every rule are the tenets of
[docs/design/sessions-plan.md](docs/design/sessions-plan.md), in order:
truthful, reliable, simple. Where a rule and the code disagree, the code is
behind: [docs/design/modularity-plan.md](docs/design/modularity-plan.md)
says how it catches up. Don't copy the old shape into new code.

## Where things go

One file owns each thing. Put new code where its owner is; if nothing owns
it, make a module that does, rather than adding to the biggest file.

| Path | Owns |
|---|---|
| `src-tauri/src/lib.rs` | The Tauri commands (thin: read the arguments, call a module, answer) and `run`, the app's setup. Everything else in it today is moving out (the plan). |
| `src-tauri/src/hc.rs` | Talking to herdr-core and running programs, here or on a machine (`local_command`, `sh`, `exec`). `hc/fake.rs` is the tests' fake home and herdr-core stand-in. |
| `src-tauri/src/sessions/` | The session record and the reconciler: `view` (what herdr-core says), `record`, `decide`, `act`, `check`, `watch` (a loop per machine), `cli`, `migrate`. `mod.rs` says which is which. |
| `src-tauri/src/person.rs` | The person's own actions on sessions, journaled so the reconciler leaves them be. |
| `src-tauri/src/agent.rs`, `agent/<agent>.rs` | What each agent does its own way, on the Rust side (`trait Behaviour`). |
| `src-tauri/src/agentd.rs` | Starting Sheepy's chat helper and talking to it. |
| `src-tauri/src/sheepy_agent.py`, `agents/<agent>/run.py` | The chat helper, run on the session's machine (`Runner`). |
| `src-tauri/src/logs.rs`, `agents.py`, `agents/<agent>/find.py` | Finding, reading and following agents' logs (`Finder`). |
| `src-tauri/src/{files,comments,settings,setup,core_update,notify,store,timing,pty,stay,asks}.rs` | One job each, said in the `//!` at the top of the file. |
| `src/App.tsx` | The window's layout and the state every part shares. |
| `src/components/` | One component per file, with the hooks only it uses (`useComments` in `Comments.tsx`). |
| `src/lib/` | Plain logic, no drawing: pure functions the components call. |
| `src/lib/core.ts` | The window's one door to the Rust commands. |
| `src/lib/agents.json`, `src/lib/agents/<agent>/` | What each agent is and can do (read by both sides), and its window-side parts. |
| `test/`, `ui-test/` | Logic tests (`node --test`) and screen tests (vitest, jsdom; `ui-test/tauri.ts` answers the commands). |
| `scripts/` | Build, release, coverage and test tools. Not shipped. |

## Size

- **A file stays under 800 lines**, tests included. `test/file-size.test.js`
  fails on one that's longer. Today's longer files are listed in it; the
  list only shrinks: split a file to take it off, never add one to it.
  *Why:* 800 is the 90th percentile of today's files (744 lines) rounded
  up, so nine in ten already fit; the ones past it hold several jobs each
  (`lib.rs` holds about twenty).
- **A function stays under about 60 lines** (95% of the Rust side's already
  are). A longer one does several steps: name each as a function.
  `copies_in` in `lib.rs` (258 lines) is what to avoid.
- **Split by responsibility, not by size.** A file that grows two jobs
  becomes a folder module: `notify.rs` with `notify/center.rs`, which picks
  `center/mac.rs` or `center/none.rs`; `sessions/` with a `mod.rs` that
  says what each part does. A module's tests can go beside it
  (`sessions/act.rs` declares `#[cfg(test)] pub(crate) mod tests;`, in
  `sessions/act/tests.rs`).
- **A component draws one thing.** State and effects go in a `useX` hook
  named for what it gives (`useViewer`, `useModels`); logic goes to
  `src/lib/`.

## One way to do each thing

When there's a way, use it; when there are two, remove one.

- **Extension points are files or table rows, not edits all over.** A badge
  above the message box is one file in `src/lib/badges/` whose default
  export is a pure function from `ChatView` to `BadgeSpec[]`; the row finds
  it by its file (`import.meta.glob` in `badges.ts`). An agent is a set of
  answers in its own files, chosen by name from a table (`Agent::ALL`,
  `READERS`, `RUNNERS`, `FINDERS`): [docs/agents.md](docs/agents.md).
- **Ask what an agent can do, never which it is.** `features` in
  `agents.json` (`can(agent, "…")`), not `if agent === "claude"`.
- **A Rust command** is listed in three places: `generate_handler!` in
  `lib.rs`, `COMMANDS` in `src-tauri/build.rs` and `allow-<name>` in
  `src-tauri/capabilities/default.json`. A test checks they match. The
  window calls it through `src/lib/core.ts`, nowhere else.
- **Programs are started through `hc::local_command`** (or
  `pty::terminal_command` for a terminal), so a test runs them in its fake
  home. `clippy.toml` forbids `Command::new` and the like elsewhere.

## Names and comments

- **Name things in the app's words**, the same word for the same thing
  everywhere: session, terminal, machine, helper, holder, chat. Functions
  say what they do or answer: `end_and_remove`, `still_runs_it`,
  `can_take_over`. No `data`, `info`, `handle`, `util`, `manager`.
- **Every module, type and function has a doc comment saying what it is**,
  in a sentence or two (`//!` at the top of each Rust file).
- **Comments say why, not what.** The code says what. Say where a fact
  comes from: `end_and_remove` cites the herdr-core source it relies on
  (`api.rs terminal_rm`). No commented-out code; delete it.
- **Words on screen and in errors are plain**: what happened and what the
  person can do, as `It's open in Sheepy already: “<name>” on <machine>, in
  the sidebar.`

## Errors: say them, and fail open

- **Never hide a failure.** Say what failed, where, in plain words, or say
  that it isn't known yet ("checking…"). No silent `catch {}` or `let _ =`
  on something the person relies on.
- **Fail open: a failure never locks the person out of their sessions.** A
  helper that crashed can be ended and its session resumed (PR #122). A
  badge provider that throws gives no badges and the others still show. A
  part of the window that throws (the sidebar, the conversation, the
  viewer) is caught by its own `ErrorBoundary`; the rest goes on.
- **Fail closed where it's about trust**: a download whose checksum doesn't
  match is never run (`setup.rs`); a settings file that wouldn't parse is
  never written (`settings.rs`).
- **Rust:** return `Result`; `unwrap` and `expect` only where the code
  proves it can't fail, with a comment saying why. Nothing from outside the
  process (a machine, a file, herdr-core, a log) is unwrapped.

## No arbitrary constants

Every wait, retry, timeout and limit is a named constant whose doc comment
says where its number comes from: measured, derived from another, or taken
from the program it waits on.

- `READY_SECS` (`lib.rs`): 60 s, because a held helper's two hung checks
  end by 45.2 s; the slowest measured start was 29.5 s (`SLOWEST_START_MS`).
- `BUDGET` (`sessions/budget.rs`): 4 calls at once to a machine, a quarter
  of the 16 herdr-core runs there at once.
- `REOPEN_AGAIN_MS`, `REOPEN_FOR_MS` (`src/lib/revive.js`): a machine
  loop's retry schedule, for 10 minutes, `GRACE_MS` in `sessions/check.rs`,
  past which an action is stuck, not slow.

If you can't say where a number comes from, measure it first
(`timing.rs` logs how long things take). Tests don't sleep for a fixed time:
they wait until something happens (`test/patience.js`).

## Tests with every change

- **Every change comes with a test that fails without it.** Run the new
  test on the code before your change and watch it fail; say so in the
  commit. A refactor changes no test: the same tests pass before and after.
- **Test through what doesn't move**: a command's answer, the CLI's output,
  the window as drawn, what's asked of herdr-core (the stand-in's log), not
  private helpers a refactor may rename.
- **Never touch real state.** Rust tests run in a fake home with a
  herdr-core stand-in (`hc/fake.rs`; see
  [CONTRIBUTING.md](CONTRIBUTING.md#tests)); nothing reads your home folder,
  your sessions or a real herdr-core, except the `real_*` tests, each in an
  isolated herdr-core of its own.
- **Corner cases are tests too**: an empty list, a machine that's slow or
  gone, a crash part way, a second Sheepy. Coverage is held to 90% per part,
  with nothing hidden from the measurement.

## Simple

- **Build what's needed now.** No abstraction for a second case that
  doesn't exist yet. A trait earns its place with two implementations;
  the second may be the tests' (`act::Hands`: the app's in `lib.rs`, a
  fake in `sessions/act/tests.rs`).
- **No option where one behaviour is right**, no flag nobody turns, no
  copy of state herdr-core already holds.
- **Delete more than you add.** Dead code, unused exports and stale
  comments go in the change that makes them so.
- **No new dependency** for what a few lines or the standard library do.
  The helper's Python has none at all.

## Rust

- `cargo fmt`, and `cargo clippy --all-targets --locked -- -D warnings`
  clean. An `#[allow(...)]` says why on its line, as `hc.rs` does: `// The
  one place programs are made.`
- **Modules are declared private** in `lib.rs` (`mod hc;`), so what they
  make `pub` stays in the crate. Only `sessions` is `pub`, for the
  `sheepy-sessions` binary. Inside a module, an item is private unless
  another module uses it.
- **A command's body is a few lines**: parse, call a module's function,
  map its error to the window's text. The work lives in the module.
- Code that only a Mac build compiles (`#[cfg(target_os = "macos")]`) is
  kept to the smallest file (`notify/center/mac.rs`): CI's Linux build
  can't measure it.

## TypeScript and React

- **Components** are function components with typed props. A file is one
  component, named as the file (`Sidebar.tsx`'s `Sidebar`), and the small
  parts only it draws. Keep its body to what it draws; move the rest to a
  hook or `src/lib/`.
- **Hooks** start with `use` and are named for what they give. One stays
  in its component's file while it's small, and gets a file of its own
  beside it once it grows or a second component uses it. An effect does
  one thing and cleans up what it starts (listeners, timers).
- **`src/lib/`** is pure functions over plain data, `.js` with JSDoc where
  `test/` tests it (`node --test` runs it without a build), `.ts` where only
  the window and `ui-test/` use it (`badges.ts`). No React in `src/lib/`.
- **Rust is called only from `src/lib/core.ts`**, typed there. (The
  `invoke` calls left in `Notifications.tsx` and `main.tsx` are moving
  there.)
- `npm run typecheck` is strict. `any` only where JSON arrives, narrowed
  right after.

## The helper's Python

- **Python 3.7 and the standard library only.** It's sent to each machine
  as text and run there; nothing can be installed.
- **Versioned.** A pull request that changes the chat helper (any file in
  `HELPER`, `agentd.rs`) sets `VERSION` in `sheepy_agent.py` and
  `HELPER_VERSION` in `src/lib/helper.js` to **main's number plus one**,
  at its last merge with `main`, and again if `main` moves first.
  *Why:* Sheepy restarts only helpers older than its own version; a
  branch that lands second at the same number never reaches the helpers
  already running. `test/helper.test.js` checks the two numbers match,
  and, where the clone has `origin/main`, that a helper changed since the
  branch met main is above main's; a shallow clone (CI's) skips that, so
  compare with `origin/main` before merging there.
- **One file per job per agent** (`agents/<agent>/run.py`, `find.py`),
  joined at build time; an agent's own names start with its name
  (`kiro_leases`).

## Public repository

This repository is public. Nothing in it, its commits or its pull requests
may name an employer or its internal tools, hosts, logins, people or paths,
or carry a real session id, token or home folder. Example machines are
`devhost` and `vps`, never a real host's name or alias. Use made-up ones
for the rest too: the folder `/srv/shop`, ids such as
`11111111-2222-4333-8444-555555555555`. Scan your diff for such names
before you push. Dependencies come from the public npm registry and
crates.io.

## Pull requests

Small, one change each, with its tests, a **Release notes** section and a
detailed commit body: see [CONTRIBUTING.md](CONTRIBUTING.md#pull-requests).
