# Sheepy

A chat for your coding agents. Sheepy shows the conversations of your
Claude Code and Codex sessions, on this Mac and on other machines you reach
over ssh, live, and lets you talk to them: send messages, answer their
questions, stop them, read their sub-agents, search everything they said.

## Install

On an Apple silicon Mac:

```sh
curl -fsSL https://raw.githubusercontent.com/aseghehey/sheepy/main/install.sh | sh
```

That puts Sheepy in /Applications and opens it. On first launch Sheepy
checks what it needs and installs it with one click, with no password
(everything goes in your home folder):

- [herdr-core](https://github.com/herdrdev/herdr-core), which runs your
  agents' terminals, from its official installer.
- [encontra](https://github.com/aseghehey/encontra), for search and long
  conversations, from its release (checksum-checked).

You bring an agent: [Claude Code](https://docs.claude.com/en/docs/claude-code/setup)
(`npm install -g @anthropic-ai/claude-code`) and/or
[Codex](https://github.com/openai/codex) (`npm install -g @openai/codex`),
signed in once from a terminal. Then press **+** to start a session.

Other machines: hosts in your `~/.ssh/config` show up in **+**. Picking one
connects it and sets it up the same way (herdr-core when it connects,
encontra the first time Sheepy reaches it). ⌘K → *Check setup…* shows the
state of this Mac at any time.

The app isn't notarized by Apple; the installer clears the download flag
for it. Downloading the zip from the releases page by hand, run
`xattr -dr com.apple.quarantine /Applications/Sheepy.app` once.

It's a [Tauri](https://tauri.app) app: a Rust side that drives herdr-core,
and a web window (macOS's own WebKit) for the chat, so text works the way it
does in any Mac app: editing keys, right-click, spelling, Look Up, Services,
dictation, accessibility.

## How it works

- **Sessions** come from `herdr-core events --json`, which sends every
  terminal (its program, status, the window it's in) whenever anything
  changes. Sessions are grouped by their window (Herdr's space and tab).
- **A session's log** is found from its Claude Code process
  (`~/.claude/sessions/<pid>.json` names the session; its log is
  `~/.claude/projects/*/<session>.jsonl`), on whichever machine it runs.
- **Following a log** uses encontra on that machine: the end of the log
  first, then `follow --wait`, which returns as soon as new lines are written
  (a plain `tail` every two seconds without encontra).
- **Sub-agents** are the `agent-<id>.jsonl` logs beside a session, with the
  `.meta.json` Claude Code writes for each (what it was asked, its type,
  whether it finished). Each Task call in the conversation links to its own.
- **Sending** types into the agent's terminal (`herdr-core send`); questions
  and permission menus are answered with its keys (`herdr-core keys`).

## Develop

Two builds, side by side, each with its own settings:

```sh
npm install
npm run app:dev      # "Sheepy Dev": reloads as you edit; may break while you work
npm run app:stable   # "Sheepy" in /Applications, built from what's committed
```

The stable build comes from a committed revision (HEAD, or a tag, branch or
commit: `npm run app:stable -- <ref>`) in a temporary clean checkout, so
uncommitted work can't reach it. Use it day to day; update it when a change
is committed and works in Sheepy Dev.

Needs herdr-core (`~/.local/bin/herdr-core`) and, for live logs and search,
encontra on each machine ([encontra](https://github.com/aseghehey/encontra), at `~/.local/bin/encontra`);
the app installs both itself (see Install).

## Releasing

Bump `version` in `src-tauri/tauri.conf.json` and `package.json`, commit,
then `git tag -a v0.2.0 -m "Sheepy 0.2.0" && git push origin v0.2.0`. The
Release workflow builds Sheepy.app for Apple silicon and attaches it,
zipped with its checksum, to a GitHub release, which `install.sh` installs.

## Tests

```sh
npm run check        # everything CI runs, in order
npm run typecheck    # TypeScript, the app and its tests
npm run test:logic   # plain logic (test/): transcripts, questions, sessions, paths, models, queue
npm run test:ui      # the screens (ui-test/), drawn in jsdom with Tauri stood in
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

The screen tests answer the app's Tauri commands from `ui-test/tauri.ts`, so
they draw the real window (sidebar, conversation parts, palettes) without
herdr-core or a machine to reach. Add a test with every change.

CI (`.github/workflows/ci.yml`) runs all of it on every pull request and
push to `main`; a failure blocks the merge.
