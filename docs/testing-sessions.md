# Trying the session reconciler by hand: Sheepy Test

Sheepy Test is a copy of Sheepy that runs beside the installed one with the
session reconciler acting (docs/design/sessions.md, "Rolling out", phase 2;
`src-tauri/src/sessions/act.rs`). It never uses the installed Sheepy's
folder, herdr-core or sessions:

| | Installed Sheepy | Sheepy Test |
|---|---|---|
| App | Sheepy (`dev.sheepy.chat`) | `~/.sheepy-test/Sheepy Test.app` (`dev.sheepy.chat.test`) |
| Its folder, here and on machines | `~/.sheepy` | `~/.sheepy-test` |
| herdr-core | `~/.local/bin/herdr-core` | `~/.sheepy-test/bin/herdr-core`, here and on the machine |
| Core | the default one | `HC_SESSION=sheepy-test` (its own terminals only) |
| The reconciler | watches | acts (`SHEEPY_RECONCILE=1`) |
| herdr-core updates | as before | only when asked |

These settings are built into Sheepy Test (`SHEEPY_TEST_BUILD=1`), so it
keeps to them however it's opened. Its record starts from copies of the
installed Sheepy's files with every session closed: they're in Archived, and
reopened only when you reopen one. Sheepy's check that a conversation isn't
running anywhere else still looks at every process on the machine, so Sheepy
Test never starts a second copy of a conversation that runs in the installed
Sheepy or a terminal.

On the machine (`devdesk` below; `SHEEPY_TEST_MACHINE`), the test core
reaches its herdr-core through `~/.sheepy-test/bin/sheepy-test-via`, which
turns herdr-core's `~/.local/bin` into `~/.sheepy-test/bin` and refuses any
line that still names `.local/bin`: `hc machine update` writes to
`~/.local/bin`, and would otherwise replace the machine's own herdr-core.

## Setting it up

```sh
sh scripts/sheepy-test.sh setup     # herdr-core 0.1.22 here and on devdesk, the cores, the build, the record
sh scripts/sheepy-test.sh open
```

`status` shows both cores, their releases and binaries' sha256, and the
reconciler's heartbeat. `check` runs the record's check (`sheepy-sessions
check`): run it after each step below; it should find nothing off.
`sessions` lists the record's sessions and unfinished actions; `events
<session id>` one session's history. `hc ...` is the test core's `hc`.
Sheepy Test's log is `~/Library/Logs/dev.sheepy.chat.test/`.

## What to try

After each step: what the window shows, then `sh scripts/sheepy-test.sh check`.

1. **New sessions.** Start one on this computer and one on devdesk. Each
   shows in the sidebar; `sessions` lists each, wanted open, with a live run.
2. **Close one.** It ends, and stays closed: `sessions` shows it wanted
   closed, and the reconciler doesn't start it again. Close one while it's
   working: the same.
3. **Reopen it** from Archived (⌘⇧F). It comes back in its folder; `sessions`
   shows it wanted open.
4. **Fork one.** The fork appears under its parent; `sessions` shows its
   `forked_from_id`.
5. **Bring one in from a terminal.** In a terminal of the test core
   (`sh scripts/sheepy-test.sh hc run --bg --cwd ~/some/folder -- claude`,
   or a shell opened in Sheepy Test), start Claude Code and say something.
   It shows in the sidebar as a terminal; choose "Move to chat". It goes on
   in the chat, the same conversation.
6. **Restart a chat session** with another effort (the chat's menu). It
   stays in the chat, through a new helper (not a plain terminal).
7. **A lost session.** Stop the test core with sessions running
   (`sh scripts/sheepy-test.sh hc server stop`, then `hc server start`).
   Their terminals are gone with their holder: after the machine settles
   (30 s) the reconciler reopens each, once, and says so. `events <id>`
   shows `acting`, then `acted`.
8. **Update herdr-core** with sessions running: `sh scripts/sheepy-test.sh
   update-herdr`. Sheepy Test updates this computer's to 0.1.23, then
   devdesk's, one at a time. Each waits while an action runs there, and
   after each update every terminal that was running is looked up again
   by its address and start. It says "herdr-core updated to 0.1.23 on
   this computer and devdesk". The sessions keep running, the same
   processes; nothing is reopened or ended. `status` shows 0.1.23 on
   both, and devdesk's own `~/.local/bin/herdr-core` unchanged. A
   message sent in the chat while devdesk's core restarts is held, then
   arrives once.
9. **Quit Sheepy Test part way** through something (a reopen, a move) and
   open it again: it finishes what was left (`sessions` shows no action left
   once it's done).

The window doesn't decide anything itself: the notices at the top are the
reconciler's (what it did, once; what it couldn't, once per error, with when
it tries again).

## Taking it down

```sh
sh scripts/sheepy-test.sh teardown
```

Quits Sheepy Test, stops its cores here and on devdesk, and removes
`~/.sheepy-test` and those cores' state (`~/.local/state/herdr-core/sheepy-test`),
here and there. Nothing of the installed Sheepy is touched.
