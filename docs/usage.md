# Using Sheepy

Everything Sheepy does, part by part. For a first look, see the [README](../README.md).

- **Sidebar**: sessions by host, then group, nested under it; a fork sits
  under the session it came from (drag a session onto a group;
  double-click a group to rename it; drag groups to reorder). Hover a host
  for its CPU, memory and disk. Hide the sidebar with ⌃⌘S, resize it by
  dragging its edge.
- **Unread**: a session whose agent replied since you last opened it is
  bold with a blue dot until you open it; the envelope on a row marks it
  read or unread.
- **Notifications**: Sheepy tells you when a session needs you (a question
  or an OK it waits on), is done (work of 30 seconds or more, and you
  weren't looking), or a turn failed. On the Mac when Sheepy is in the
  background, as a notice in Sheepy when it's in front; clicking one opens
  the session. The dock's badge counts the sessions waiting on you. ⌘K →
  Notifications… sets how each reaches you, its sound, and a wait after
  done; ⌘K mutes the open session.
- **New session** (**+** or ⌘K): a palette. Type a folder's path and pick
  from the folders on that host; Tab or Enter goes in, ⌥⌫ goes up, and a
  folder that isn't there can be created. Choose the host, group, agent
  (Claude Code, Codex or Kiro), model and effort. Codex's and Kiro's models
  are the ones each says it offers on that host.
- **Conversation**: send with Enter (Shift+Enter for a new line); messages
  sent while the agent works show as queued, with why they wait. Claude
  Code reads one at its next step: *Send now* stops the step that runs so it
  reads it at once. Codex's wait for its turn to end: *Send now* puts them
  into the turn. Answer its questions in the card, or type your own answer.
  Stop with Esc. Above the message box, badges show what the agent is doing
  (the command, file or sub-agent, and for how long), its background tasks
  (press for the list, which opens over the chat and scrolls when it's
  long; Esc or a click elsewhere closes it), how full its context is (the tokens and where it
  compacts in the tooltip), and that it may be stuck once it has been quiet
  for longer than it would while working (press to stop it). ⌘F finds in the
  conversation; select text to quote it with a comment. The header shows the
  model and effort, and for Claude Code changes them (`/model`, `/effort`). In
  the chat, `/mcp` lists the session's MCP servers (state, tools, errors)
  and reconnects them (Kiro's are only listed), on any machine, without
  switching to its terminal.
- **Chat and Terminal**: a session Sheepy runs in a terminal shows as a
  chat or as the agent's own screen (the header's *Chat* and *Terminal*).
  For Claude Code, when you go back to *Chat* after typing in the terminal
  and not sending it, a note over the message box shows its first line
  ("Unsent in the terminal: …"). It isn't put in the message box: a message
  sent from the chat is added to what's waiting in the terminal, so a copy
  in both would go twice. Send or clear it in the terminal first.
  - The note stays while you type in the chat, when you look at another
    session and come back, and when you open the terminal and leave it
    without typing.
  - It goes when you come back from typing in the terminal and its input is
    empty, when the conversation shows a newer message from you (sent from
    either place), when a message you send from the chat goes through, when
    Claude Code quits or starts again, or when you close it (×).
  - Sheepy can't see the screen's colours, so it shows no note when it can't
    tell your text from a greyed suggestion: text already in the box when
    you opened the terminal and left as it was, or what's left after
    deleting from text Sheepy didn't see you type. It also shows none for a
    long paste Claude Code shows folded, Claude Code's `!` (shell) and `#`
    (memory) modes, while Claude Code asks a question, or for any terminal
    that isn't Claude Code's (Codex, Kiro, a shell).
  - Sheepy never types into the terminal or changes the message box for
    this, so a send from the chat goes as it always does.
  - The terminal stays running when its view goes: leaving *Terminal* only
    stops showing it. If the view is cut off while the terminal still runs
    (herdr-core restarting, as an update does), Sheepy shows it again by
    itself, up to three times a minute; past that it says the view keeps
    being cut off, with *Attach again*. It says the terminal ended only
    when herdr-core says so, with why (its program exited, it was stopped).
    Each end is in Sheepy's log (*Show logs*): how the view ended, after how
    long, and herdr-core's note on it (never what the agent's screen showed).
  - ⌃\ does nothing in a session's terminal. It's herdr-core's key to
    detach, so the agent would never get it: it would only cut off Sheepy's
    view. Use *Chat* to leave the terminal. In the bottom panel's shell, ⌃\
    goes to the shell as usual.
- **Outline**: hover the conversation, then the ticks at its right edge,
  for a list of your prompts; the one in view is marked, and clicking one
  goes to it.
- **Images**: paste (⌘V) or drop a screenshot into the message box to send
  it with the message. To an agent in a terminal, it's saved on the
  session's machine (`~/.sheepy/images`) and its path added to the message.
- **Files** an agent names are links: they open beside the conversation,
  Markdown drawn as GitHub draws it, redrawn as the file changes.
- **Comments on a file**: select text in it and *Comment*. Drafts are kept
  until you publish them (one, or *Publish all*); the session the file was
  opened from is told, and its agent answers in the thread. Threads sit in
  a margin beside their text (in a list when the viewer is narrow), can be
  resolved and reopened, and say so when their text was deleted.
- **Fork** (the header's fork button, or ⌘K): a new session with the
  conversation so far, in the same folder, machine and group, with a
  random name of its own (its sidebar row says Forked and sits under its
  parent's); the original goes on as it was (Claude Code's
  `--fork-session`, Codex's `thread/fork`, Kiro's `session/fork`). Or from any point: **Fork** on
  a reply (hover it) forks through that reply (Codex and Kiro: through its turn);
  on a message of yours, from before it, with the message in the fork's
  message box to send again or change. A fork's sidebar row says
  **Forked**, and its chat shows where it began, linking to the
  conversation it came from (resumed if it isn't running any more).
  Before a session's first message there's nothing to fork: its Fork is
  dimmed and says "Send a message first".
  Claude Code copies a compacted conversation into its fork only from the
  last compaction; Sheepy shows the rest too, from the original's log
  (**Load earlier messages** goes on into it), to read and copy, not to
  fork from.
- **Sub-agents** fold under their session to the running ones; unfold for
  the newest, or all.
- **Sessions outside Sheepy**: Claude Code, Codex and Kiro sessions running
  outside Sheepy (a terminal app, an editor, tmux) are listed under their host. Read one, or
  *Move to chat* while it's idle: Sheepy readies its chat first, then ends
  it there and resumes it here, same conversation. If anything fails before
  it ends, it goes on running there.
- **Kiro**: sessions of its command line, `kiro-cli`, version 3 of its
  engine (older engines keep their conversations another way, and aren't
  listed). The sessions other programs run through Kiro aren't listed
  either: they're their own work, not conversations of yours. Kiro starts a
  session's log with its first message, so there's nothing to read of one
  just opened elsewhere until you've sent it something.
- **Search** (⇧⌘F): what was said in every session on every machine, and
  *Archived* to resume a finished one.
- **Back and forward** (⌘[ and ⌘], the ‹ › at the top left of the
  conversation, or a mouse's side buttons): between the sessions and
  sub-agents you've looked at, as in a browser.
- **Terminal** (⌃\`, the header's terminal button, or ⌘K): a shell at the
  bottom of the window, as in VS Code, where the open session runs: this
  computer's in the session's folder, or ssh to its machine. For what an
  agent can't do itself, like signing in with a password or a security
  key. Drag its top edge to resize it; hiding it leaves the shell running
  until Sheepy quits.
- **⌘K**: every action and every session. *Check setup…* reopens the setup
  screen; *Show logs* opens Sheepy's log. *How long things take…* shows,
  for each machine over the last 30 days, how long starting, resuming,
  forking, restarting and opening sessions took: the typical time, the
  slow one in ten, the slowest, and each step's typical time. Each one is
  also in the log as a `timing:` line, with its steps.
- **Keyboard shortcuts** (⌘/, or ⌘K): every action and its shortcuts.
  The defaults follow other Mac apps: ⌃Tab and ⌃⇧Tab (or ⇧⌘] and ⇧⌘[) go
  to the next and previous session in the sidebar, ⌘1 to ⌘8 to that one
  and ⌘9 to the last, ⌥⌘A to the next unread one, ⌘N starts a session,
  ⌘, opens agent settings, ⌘. stops the agent (in a dialog or a menu
  it's Cancel, as on every Mac), ⇧⌘U marks the session unread and ⇧⌘A
  marks every session read. Choose *Change* or *Set* on any action and
  press the keys you want; any command in ⌘K (a theme, a font) can take
  one too. A shortcut another action had moves to the new one, and the
  list says so, also when your keyboard reads the same keys as another
  shortcut (⌘& is ⌘1 on a French keyboard). The Mac's own (⌘Q, ⌘W, ⌘C,
  ⌃⌘Space…) and the keys for editing text (⌘←, ⌃A, ⌘B…) are refused. A
  key a dialog uses for itself (⌘S in agent settings, ⌘↩ in a new
  session) is pressed twice to take it. *Show commands* and *Keyboard
  shortcuts…* always keep at least one shortcut with ⌘ or ⌃, as nothing
  else opens them and those work while you type. *Reset* puts an
  action's back, *Reset all* every one. Shortcuts with ⌘ or ⌃ work while
  you type; others only outside text fields, menus and dialogs, and in a
  terminal only ⌘ ones and ⌃\`. On any keyboard, a shortcut works by the
  sign the keys type: ⌘/ is ⇧⌘7 on a German keyboard, ⌘] is ⌥⌘6 there
  and ⌥⇧⌘) on a French one, and ⇧⌘[ is ⌥⌘8 or ⌥⌘( (they type {). A digit
  key is its digit too (⌘& is ⌘1 on a French keyboard), a key that
  types a letter no US key has is that letter (⌘ü, ⌘ù), and a dead key
  is the key a US keyboard has there; a key that wouldn't run the action
  once set (a dead key, for *Stop the agent*) is refused. While the list
  waits for a key, Esc or ⌘. cancels.
  ⌃\` is the key left of 1 on every keyboard. The number pad's + zooms
  in too.

