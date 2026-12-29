<p align="center">
  <img src="assets/logo.png" width="128" alt="Sheepy's logo">
</p>

<h1 align="center">Sheepy</h1>

<p align="center">
  A Mac app for chatting with your Claude Code, Codex and Kiro sessions, on this computer and over ssh.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="docs/usage.md">Guide</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="https://github.com/aseghehey/sheepy/releases">Releases</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/chat-dark.png">
    <img src="docs/screenshots/chat-light.png" width="900" alt="Sheepy: sessions grouped by machine and project in the sidebar, and a conversation with Claude Code open beside them">
  </picture>
</p>

Sheepy shows every session as a live conversation. Send messages, answer
an agent's questions, stop it, read its sub-agents, and search
everything your agents have said, without switching terminal tabs.

## Install

On an Apple silicon Mac:

```sh
curl -fsSL https://raw.githubusercontent.com/aseghehey/sheepy/main/install.sh | sh
```

You also need [Claude Code](https://docs.claude.com/en/docs/claude-code/setup),
[Codex](https://github.com/openai/codex) or [Kiro](https://kiro.dev/docs/cli/)
(any of them, or all), signed in once from a terminal. When Sheepy first opens, it installs what it needs in one click
and asks for no password: [herdr-core](https://github.com/herdrdev/herdr-core)
to run the agents' terminals, and [encontra](https://github.com/aseghehey/encontra)
for search. Both go in `~/.local/bin`.

> [!NOTE]
> Apple hasn't notarized Sheepy. The installer clears the download flag for you. If you
> download the zip by hand, run `xattr -dr com.apple.quarantine /Applications/Sheepy.app` once.

## Features

- **Every session, one window.** Sessions are listed by machine and group,
  and each one shows whether it's working, waiting for you, or has replied
  since you last looked.
- **Other machines.** Any host in `~/.ssh/config` shows up under **+**.
  Sheepy connects to it and sets it up the same way as this computer.
- **Talk back.** Send messages, paste screenshots, and answer the agent's
  questions and permission prompts from a card. Press <kbd>Esc</kbd> to stop it.
- **Files beside the chat.** Files an agent mentions are links. They open in a
  side panel, with Markdown drawn as GitHub draws it, and you can comment
  on their text for the agent to answer.
- **Fork.** Fork a whole conversation, or from any message, into a new session.
- **Sessions you started elsewhere.** Sessions you started in a terminal, an
  editor or tmux show up too. Read them here, or continue them in Sheepy.
- **Search and history.** Search what was said in every session on every
  machine, and resume finished ones.
- **The agent's own screen.** Switch a session from **Chat** to **Terminal**
  to watch and type into the agent's terminal, live.
- **A real terminal.** A shell opens at the bottom of the window in the
  session's folder, for anything the agent can't do on its own.

<table>
  <tr>
    <td><img src="docs/screenshots/new-session.png" alt="The new session palette: choose a folder, host, group, agent, model and effort"></td>
    <td><img src="docs/screenshots/viewer.png" alt="A Markdown file the agent wrote, open beside the conversation"></td>
  </tr>
  <tr>
    <td align="center">Start a session on any machine</td>
    <td align="center">Open the files an agent mentions</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/terminal.png" alt="The Terminal view: Claude Code's own screen for the same session, live"></td>
  </tr>
  <tr>
    <td colspan="2" align="center">Or switch to the agent's own terminal</td>
  </tr>
</table>

## Shortcuts

| | |
|---|---|
| <kbd>⌘</kbd> <kbd>K</kbd> | Every action and every session |
| <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>F</kbd> | Search all sessions |
| <kbd>⌘</kbd> <kbd>F</kbd> | Find in this conversation |
| <kbd>Esc</kbd> | Stop the agent |
| <kbd>⌘</kbd> <kbd>[</kbd> / <kbd>⌘</kbd> <kbd>]</kbd> | Back and forward between sessions |
| <kbd>⌃</kbd> <kbd>`</kbd> | Show or hide the terminal |
| <kbd>⌃</kbd> <kbd>⌘</kbd> <kbd>S</kbd> | Show or hide the sidebar |
| <kbd>⌃</kbd> <kbd>Tab</kbd> / <kbd>⌃</kbd> <kbd>⇧</kbd> <kbd>Tab</kbd> | Next and previous session |
| <kbd>⌘</kbd> <kbd>1</kbd>…<kbd>9</kbd> | A session in the sidebar (⌘9: the last) |
| <kbd>⌘</kbd> <kbd>N</kbd> | New session |
| <kbd>⌘</kbd> <kbd>/</kbd> | Every shortcut, and changing them |

The [guide](docs/usage.md) covers the rest: groups, unread, forks,
comments, sub-agents and timings.

## How it works

Sheepy is a [Tauri](https://tauri.app) app. Its Rust side drives herdr-core,
which runs each agent in a terminal, on this computer or over ssh. The chat
is drawn in macOS's own WebKit, from the logs the agents already
write, so text editing, spelling, dictation and accessibility work as they
do in any Mac app.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
covers building, the tests, how the pieces fit together, and how releases go out.
