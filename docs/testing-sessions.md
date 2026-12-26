# Trying the session reconciler by hand: Sheepy Test

Sheepy Test is a copy of Sheepy that runs beside the installed one with the
session reconciler acting (docs/design/sessions.md, "Rollout";
`src-tauri/src/sessions/act.rs`). It never uses the installed Sheepy's
folder, herdr-core or sessions:

| | Installed Sheepy | Sheepy Test |
|---|---|---|
| App | Sheepy (`dev.sheepy.chat`) | `~/.sheepy-test/Sheepy Test.app` (`dev.sheepy.chat.test`) |
| Its folder, here and on machines | `~/.sheepy` | `~/.sheepy-test` |
| herdr-core | `~/.local/bin/herdr-core` | `~/.sheepy-test/bin/herdr-core`, here and on the machine |
| Core | the default one | `HC_SESSION=sheepy-test` (its own terminals only) |
| The reconciler | watches | acts (`SHEEPY_RECONCILE=1`) |
| herdr-core updates | the installed Sheepy's own | only when asked |

These settings are built into Sheepy Test (`SHEEPY_TEST_BUILD=1`, lib.rs
`test_build_settings`), so it keeps to them however it's opened. Its record
starts from copies of the installed Sheepy's files with every session
closed: they're in Archived, and reopened only when you reopen one. It
lists no sessions running outside Sheepy, since it has a herdr-core of its
own. Sheepy's check that a conversation isn't running anywhere else still
looks at every process on the machine, so Sheepy Test never starts a
second copy of a conversation that runs in the installed Sheepy or a
terminal.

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
check`): run it after each step below; it should print `[]`. `sessions`
lists each machine, its sessions (a fork under its parent) and the
unfinished actions (`sheepy-sessions show`), one line each:

```
machine devdesk: connected
  devdesk/t4 running idle claude <conversation> Fix the cart
  - closed (closed in Sheepy) claude <conversation> shop
```

`events <conversation>` is one conversation's history (its id, as
`sessions` shows it). `close ADDRESS` closes a session as Sheepy does.
`hc ...` is the test core's `hc`. Sheepy Test's log is
`~/Library/Logs/dev.sheepy.chat.test/`.

## What to try

After each step: what the window shows, then `sh scripts/sheepy-test.sh check`.

1. **New sessions.** Start one on this computer and one on devdesk. Each
   shows in the sidebar, by its name; `sessions` lists each `running`.
   Until its first message, the chat's Fork is dimmed: "Send a message
   first: there's no conversation to fork yet." After it, `sessions`
   shows its conversation, and its terminal carries it
   (`sh scripts/sheepy-test.sh hc get <address> --json`: the label
   `sheepy.agent_session_id`).
2. **Close one.** It ends and stays closed: `sessions` shows it
   `closed (closed in Sheepy)`, with no terminal, and the reconciler
   doesn't start it again. Close one while it's working: the same. A close
   tells nothing.
3. **Reopen it** from Archived (⇧⌘F). It comes back in its folder and
   group, in the chat; `sessions` shows it `running`, and `events
   <conversation>` shows `unarchived` ("it runs again").
4. **Fork one.** The fork appears under its parent, in the sidebar and in
   `sessions`. Once it has its own conversation, the record has the link:
   `events <fork's conversation>` shows `forked`.
5. **Move a terminal session to the chat.** In a terminal of the test core
   (`sh scripts/sheepy-test.sh hc run --bg --cwd ~/some/folder -- claude`,
   or a shell opened in Sheepy Test), start Claude Code and say something.
   It shows in the sidebar as a terminal. Open it and choose ⌘K, "Move this
   session to Sheepy's chat". It goes on in the chat, the same
   conversation; `sessions` shows one copy. Sheepy Test lists no session
   outside Sheepy, so an outside session's Move to chat (dimmed while it's
   working or waiting for an answer) is tried on a real machine by
   `scripts/real-machine.sh`.
6. **Restart a chat session** with another effort (the chat's menu). It
   stays in the chat, through a new helper (not a plain terminal).
7. **Sessions that stop.** Each of these, with sessions running:
   - **herdr-core restarts:** `sh scripts/sheepy-test.sh hc server stop`,
     then `sh scripts/sheepy-test.sh hc server start`. Each chat comes
     back on its conversation: herdr-core starts its helper again
     (meanwhile `sessions` may show it `recovering`, and Sheepy leaves it
     alone), or, if a shell comes back in its place, the reconciler
     starts it again as below.
   - **A helper killed:** for a chat on this computer, its helper's pid is
     `pid` in `sh scripts/sheepy-test.sh hc get <address> --json`; `kill
     -KILL <pid>`. herdr-core puts a shell in the helper's place;
     5 s later the reconciler ends that shell (only while it's at its
     prompt) and starts the conversation again. The chat goes on; `events
     <conversation>` shows `retried`. Kill it again: it's started again
     30 s after. Kill it a third time within 30 minutes: it's ended and
     archived, and the notice at the top says "“name” ended on this
     computer (its helper stopped and didn't come back; it was started
     again 2 times). Sheepy no longer runs it.", with Resume.
   - **Its agent quits:** choose "Open in terminal" in a chat, then type
     `/exit` in that terminal. Its end is final: it's archived and told at
     once ("… ended on this computer (its agent quit). Sheepy no longer
     runs it."), with Resume.

   An end's notice stays until you dismiss it. With Sheepy Test in the
   background, the Mac shows it too: the session's name, then "It ended on
   this computer: Sheepy no longer runs it." Notifications, "A session
   ended without a close: Sheepy no longer runs it", chooses "Mac and
   Sheepy" (the default) or "Sheepy only". The ended chat says "This
   session isn't running any more (…). Its conversation is kept." Resume,
   in the notice or the chat, brings it back in its folder and group.
8. **Update herdr-core** with sessions running: `sh scripts/sheepy-test.sh
   update-herdr`. Sheepy Test updates this computer's to 0.1.23, then
   devdesk's, one at a time; meanwhile the top says "Updating herdr-core…
   sessions are left alone until it's done." Each waits while an action
   runs there, and after each update every terminal that was running is
   looked up again by its address and start. It says "herdr-core updated
   to 0.1.23 on this computer and devdesk." The sessions keep running, the
   same processes; nothing is reopened or ended. `status` shows 0.1.23 on
   both, and devdesk's own `~/.local/bin/herdr-core` unchanged. A message
   sent in the chat while devdesk's core restarts is held, then arrives
   once.
9. **Quit Sheepy Test part way** through something (a reopen, a move) and
   open it again: it finishes what was left (`sessions` shows no action
   left once it's done).
10. **Opening it, and a machine away.** Open Sheepy Test: the archive
    shows at once, and each machine reads "checking…" beside its name
    until Sheepy knows its sessions, then they fill in. A machine Sheepy
    can't look at shows why under its name, and when it looks again
    ("…: Sheepy looks again at 14:05."); herdr-core's own note shows when
    it can't reach the machine. Nothing is decided about a machine's
    sessions until it's back and settled.
11. **No ids.** Throughout, sessions are named by title or folder: no
    conversation id shows in the sidebar, the chat, the notices or the
    Mac's notifications. The one exception is a command to copy (`claude
    --resume …`) in a failed move to the chat's error.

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

## The soak

The soak breaks things on purpose for a while, with the reconciler acting,
and checks after each break that everything is as it should be. It needs
no Sheepy Test and no machine: it makes its own setup, on Linux or macOS,
with python3 and cargo.

```sh
sh scripts/soak.sh 10                  # ten minutes
sh scripts/soak.sh                     # an hour
sh scripts/soak.sh 60 /tmp/soak.log    # an hour, its log there
```

It builds `sheepy-sessions` from the checkout, then makes two homes under
/tmp: this computer, and the machine `vps` (a second home, reached with
`--via`, no ssh). Each gets the herdr-core release Sheepy wants (downloaded
and checked against its pinned sha256) and a stand-in Claude Code; Sheepy's
folder is `.sheepy-soak`. Nothing of the installed Sheepy or the
computer's own herdr-core is used, and it removes its homes when it ends.

It runs the reconciler without a window (`sheepy-sessions run`), resumes
two chats here and two on vps (`sheepy-sessions resume`; both work only in
a test setup), then, round after round: kills a helper here, cuts vps's
line for 20 s, kills a helper on vps, restarts herdr-core here, then on
vps. After each round it waits until every machine is connected, every
chat runs and nothing is under way (at most `SOAK_WAIT` seconds, 300 by
default), then `sheepy-sessions check` must print `[]`, and the
reconciler must have written no new violation. A chat archived after its
retries is resumed, as you would.

The log (`/tmp/sheepy-soak-<time>.log` by default) has a line for each
round ("round 3 (a helper killed on vps): check empty, no violation"),
each notice, and, for a round that isn't clean, the check's answer and
`sessions`'s. At the end it prints one line, "soak: 12 rounds, every check
empty (log: …)" (exit 0) or "soak: 2 of 12 rounds not as they should be
(log: …)" (exit 1); the log's last line says the same.

## Sheepy Shadow: your real sessions, read only

`sh scripts/sheepy-shadow.sh build`, then `sh scripts/sheepy-shadow.sh open`
(macOS). It runs beside your own Sheepy, on your real herdr-core and every
machine it knows, and shows what this checkout makes of your real sessions:
each machine's reach, the record's check, what's archived, forks. It changes
nothing: every program it runs goes through `hc::shadow_check`, which lets
through only herdr-core's reading commands, `ps`, `lsof`, `id`, `ssh -G` and
scripts marked as reading (`hc::sh_read`); it never acts, its window decides
nothing and it tells nothing on the Mac. Its own files are in
`~/.sheepy-shadow`, with a fresh copy of your Sheepy's records at each
`open`. What it refused is in its log
(`~/Library/Logs/dev.sheepy.chat.shadow/Sheepy.log`, "Sheepy Shadow
refused"). `teardown` removes it.
