# Contributing to Sheepy

Thanks for helping. This page covers building Sheepy, testing a change,
and how it's put together. For what Sheepy does, see the
[README](README.md) and the [guide](docs/usage.md).

## Set up

You need an Apple silicon Mac with Node 22, Rust (stable) and Xcode's
command line tools. You also need herdr-core (`~/.local/bin/herdr-core`) and,
for live logs and search, [encontra](https://github.com/aseghehey/encontra)
(`~/.local/bin/encontra`). Sheepy installs both itself on first launch.

There are two builds. They install side by side, and each keeps its own settings:

```sh
npm install
npm run app:dev      # "Sheepy Dev": reloads as you edit, and may break while you work
npm run app:stable   # "Sheepy" in /Applications, built from what's committed
```

The stable build is made from a committed revision in a temporary clean
checkout, so uncommitted work can't end up in it. That's HEAD by default,
or a tag, branch or commit: `npm run app:stable -- <ref>`. Use it day to day,
and update it once a change is committed and works in Sheepy Dev.

## Tests

```sh
npm run check        # everything CI runs, in order
npm run typecheck    # TypeScript, the app and its tests
npm run test:logic   # plain logic (test/): transcripts, questions, sessions, paths, models, unread, setup, install.sh
npm run test:ui      # the screens (ui-test/), drawn in jsdom with Tauri stood in
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

The screen tests answer the app's Tauri commands from `ui-test/tauri.ts`, so
they draw the real window (sidebar, conversation parts, palettes) without
herdr-core or a machine to reach.

The Rust tests never reach your home folder, your shell or herdr-core: each
test makes a fake home and a stand-in for herdr-core as it needs them
(`src-tauri/src/hc/fake.rs` says how). That holds for the library's own
unit tests only, so add Rust tests there, not in `src-tauri/tests/`.

CI (`.github/workflows/ci.yml`) runs all of it on every pull request and
push to `main`; a failure blocks the merge.

## Pull requests

- **Add a test with every change**, in `test/` for logic and in `ui-test/`
  for anything on screen. Run `npm run check` before you push.
- **Write a Release notes section** in the pull request's description, a
  bullet or two for people who use Sheepy. It goes into the release's notes
  and into Sheepy's "What's new". A pull request without one is listed by
  its title.

  ```md
  ## Release notes
  - Slash commands work: /model, /effort and /status show their menus here.
  ```

- **A new Rust command** must be added in three places: `generate_handler!` in
  `src-tauri/src/lib.rs`, `COMMANDS` in `src-tauri/build.rs`, and
  `allow-<name>` in `src-tauri/capabilities/default.json`. A test checks
  that all three match.
- **If the window looks different**, update the screenshots (see below).

## Screenshots

The README's screenshots are of the real window, filled with made-up
sessions (`scripts/screenshots/demo.tsx`) and drawn in headless Chrome:

```sh
npm run screenshots           # all of them, into docs/screenshots/
npm run screenshots -- chat   # only the ones whose name starts with "chat"
```

This needs Google Chrome (or set `CHROME=/path/to/chrome`). To add a
screenshot, add a scene to `SCENES` in `demo.tsx` and an entry to `SHOTS` in
`shoot.mjs`. To see a scene in your browser, run
`npx vite --config scripts/screenshots/vite.config.ts` and open
`http://127.0.0.1:1430/?scene=chat&theme=dark`.

## How it works

Sheepy is a [Tauri](https://tauri.app) app. A Rust side (`src-tauri/`) drives
herdr-core, and a React window (`src/`) draws the chat in macOS's own WebKit.

- **Sessions** come from `herdr-core events --json`, which sends every
  terminal (its program, status, labels) whenever anything changes. A
  session's group is its `sheepy.group` label.
- **A Claude Code session's log** is found from its process
  (`~/.claude/sessions/<pid>.json` names the session; its log is
  `~/.claude/projects/*/<session>.jsonl`), on whichever machine it runs.
- **A Codex session's log** (`~/.codex/sessions/…/rollout-*.jsonl`) has no
  process id in it, so `src-tauri/src/agents.py` finds it on that machine: a
  resumed session's id from its command line, else the log in the process's
  folder that began when the process did. The same script lists Codex's
  models (`codex debug models`) and discovers sessions running outside
  Sheepy.
- **Following a log** uses encontra on that machine: the end of the log
  first, then `follow --wait`, which returns as soon as new lines are written
  (a plain `tail` every two seconds without encontra, and for Codex).
- **The agent's environment**: a chat session's agent starts with what
  your own shell sets (`$SHELL -i -l`, or the account's login shell when
  `$SHELL` is unset, as for a Sheepy started by launchd), so what `~/.zshrc` or `~/.bashrc`
  puts on PATH (node from a version manager, say) is there for it and for
  the MCP servers it starts, as in a terminal. What the shell changed is
  kept for each folder for an hour, so the shell doesn't run at every
  start. It's kept in a temporary folder of yours that the system clears
  (`$TMPDIR/sheepy-shell-env.json` on a Mac, `$XDG_RUNTIME_DIR` on
  Linux), readable by you only, since startup files may export tokens;
  where there's no such folder, nothing is kept. The shell runs again
  for another `$SHELL` or PATH, or as soon as a startup file changes
  (`~/.zshrc` and the like, `/etc/paths.d`); a change in a file those
  read shows within the hour, or at once if you delete the kept file. A
  shell that fails isn't kept. Two variables aren't
  taken from it: `ANTHROPIC_API_KEY`, which chat mode (`claude -p`) would
  always bill where a terminal asks first, and `CLAUDE_CONFIG_DIR`, which
  would put the chat's log where Sheepy doesn't look.
- **Sub-agents** are the `agent-<id>.jsonl` logs beside a session, with the
  `.meta.json` Claude Code writes for each. Each Task call in the
  conversation links to its own.
- **Model and effort** come from each session's latest reply (Claude Code's
  `requestedModel` and `effort`; Codex's turn context).
- **Sending** types into the agent's terminal (`herdr-core send`); questions
  and permission menus are answered with its keys (`herdr-core keys`).
- **Setup** (`src-tauri/src/setup.rs`) installs herdr-core with its official
  installer and encontra from its release, checksum-checked, into
  `~/.local/bin`, on your computer and on each machine as Sheepy first reaches it.
- **Comments** on a file are one append-only JSONL file per document on
  its machine, `~/.sheepy/comments/<hash of its path>.jsonl`, outside any
  repository. Sheepy appends your lines (`src-tauri/src/comments.rs`, which
  writes nowhere else); the agent appends its replies by hand, so lines are
  read forgivingly (`src/lib/comments.js`). Threads find their text again by
  their quote and the text around it (`src/lib/anchor.js`).
- **The window can call only Sheepy's own commands**, each by name (see
  *A new Rust command* above).

## Releasing

Releases go out every morning on their own (the Release workflow, 7 AM CST,
13:00 UTC). If `main` has changed since the latest release, it's built for Apple silicon
and published, zipped with its checksum, as the next version: the latest
release's patch plus one, or the `version` in `src-tauri/tauri.conf.json`
when that's newer (bump it there for a minor or major release). `install.sh`
installs it and the app's updater offers it. **Run workflow** in the
Actions tab releases now the same way. The workflow has no tag trigger,
and a run started on a branch other than `main` stops before it builds.
GitHub runs the workflow file of the commit or branch a run starts from,
so a `v*` tag pushed on a commit from before 2026-12-18 (when the tag
trigger was removed, cb6b491), or **Run workflow** on a branch not updated
from `main` since then, can still release: don't do either. Anyone with write access can also publish or replace a release on
purpose; nothing in the workflow can stop that.

Every release's notes (`scripts/release-notes.mjs`) start with what's new,
taken from the **Release notes** section of each pull request merged since
the previous release. The pull requests and the full changelog follow.
