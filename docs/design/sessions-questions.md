# Sessions: open questions

Questions that came up while carrying out `sessions-plan.md`, where the plan
didn't settle them. Each was chosen by the tenets (truthful, then reliable,
then simple) and the work went on; the choice is said here and in the commit
that made it. Answer any of them and the code follows.

## 1. herdr-core's `identity` isn't an id

Decision 1 says a live session is its terminal: "address, plus herdr-core's
`identity` and `created_ms`". In herdr-core 0.1.23 a terminal's `identity` is
the program identity it reports to the agent (what `TERM_PROGRAM` says), the
same for every terminal, not something that tells one terminal from another.

**Chosen:** a terminal is its address plus its `created_ms` (an address can be
used again, a start time can't, on one core). Every action reads the terminal
again and acts only when both still match. `identity` isn't used.

## 2. The window's own revive goes through the person's Reopen

`src/lib/revive.js` (today's deciding code, to be removed in the third
release, decision 26) starts sessions again on its own, through the same
`resume` command the person's Reopen uses. That command now writes the
journal as the person's action (`By::Person`, kind `reopen`) and takes the
conversation out of the archive once it runs.

**Chosen:** left as it is until the window's deciding code goes (decision 26):
the revive's starts are recorded as the person's. Once acting is the only path
the revive is removed with it.

## 3. A close's archive row with the conversation running

Something starts a conversation the person closed (another Sheepy without the
record, a `claude --resume` in a terminal). The archive says closed; herdr-core
says it runs.

**Chosen:** shown as it is (running, from herdr-core) and written down as a
`closed_running` violation; the closed row is never tidied away on its own
(decision 22: "never silently fixed"). Only an end's row (not a close's) goes
when its conversation runs again. A Reopen by the person takes the row away.

## 4. Sessions only the development build knew, still running

Decision 23 migrates them as closed. One that still runs in herdr-core shows
as running (herdr-core is the truth) and its closed row is a `closed_running`
violation until it ends or is reopened.

**Chosen:** as decision 23 says. The violation is the honest picture of a
record that disagrees with herdr-core.

*Note, once the window showed violations (db1963b):* its words said "“name”
was closed in Sheepy", which nobody did for one of these. They now say what
the record holds: "“name” is closed in Sheepy's record, but it runs here."
The violation itself stays, as chosen.

## 5. An end's notice when Sheepy stops between the archive and the notice

The archive row of a final end is written, then the notice goes to the
window. Sheepy ending between the two loses the notice; the next Sheepy finds
the row and tells nothing again ("told once").

**Chosen:** accepted for now: the session shows as ended with Resume either
way, only the notification is lost. Telling it again on every start would tell
old ends again.

## 6. A failed close and the terminal's `keep`

A close turns `keep` off, then kills. If the kill fails, the terminal would be
left running without `keep`, so herdr-core wouldn't recover it after a crash.

**Chosen:** a close that fails turns `keep` back on for a terminal that had it
(lib.rs `end_terminal`), so a failed close leaves the session as it was.

*Superseded in step 4 (be4565e):* a close is a plain kill, which is final
whether the terminal is kept or not (decision 4), so `keep` is never turned
off and a failed close leaves it untouched (lib.rs `end_terminal`).

## 7. When a machine's connection began

herdr-core's `machine ls --json` says when a machine that isn't connected went
away (`since_ms`), not when a connected one connected. Decision 10 counts
facts only from the current connection, once settled.

**Chosen:** a connection begins when Sheepy first sees the machine
`connected` (read every 5 s). A drop and reconnect between two reads is
missed; each action still reads its terminal again over the connection there
is, so nothing acts on what was. To propose upstream: a connection's start in
`machine ls` and an event when a machine's state changes.

## 8. Notices the window doesn't show yet

The reconciler's notices now carry the conversation, the machine and whether
the session can be resumed from it (`resume`), so an end's notice can offer
Resume. The window shows them as before until step 7.

## 9. Today's window store and step 1's "no stored copy" check

`src-tauri/src/store.rs` (`~/.sheepy/sheepy.db`) is the window's store
today: each session's state, address, holder and when it was last seen,
which `src/lib/revive.js` decides from. That is a stored copy of herdr-core's
state, the thing step 1 removes. Decision 26 keeps today's deciding code
through releases 1 and 2 and removes it in release 3, and the window reads
that store until then.

**Chosen:** the store stays until release 3, with `revive.js`. Step 1's check
covers the new model: `sessions/`, `person.rs` and the labels Sheepy writes.
In those, a grep finds no Sheepy id and no column that copies a terminal's
state. The commit lists the greps.

## 10. What the new record misses while Sheepy only watches

In release 1 the reconciler doesn't act, so it doesn't write the archive row
of a final end or a new fork's link. Today's window keeps both in today's
files. The migration ran once, at the first start, so a session that ended
or a fork made after that would be missing from the record by release 3.

**Chosen:** until a Sheepy acts, each start takes in whatever is new in
today's files (`migrate::catch_up`): conversations the archive doesn't have
yet, links the record doesn't have, and their history. Nothing in the record
is changed. The first start that acts takes them in one last time and marks
them done; after that they're never read again. Release 1 stays
watching-only (nothing touches herdr-core) and nothing is lost by release 3.
A development build started once with `SHEEPY_RECONCILE=1` on the same home
marks the files done too; the test setup has a home of its own.

## 11. Fork labels on every terminal of a fork

Decision 1 puts `sheepy.forked_from` and `sheepy.forked_at` on each terminal
Sheepy starts. A fork's own start has them now, and so does a restart, which
carries the old terminal's labels. A fork resumed from the archive or moved
between the chat and a terminal starts from arguments that don't include the
link.

**Chosen:** the record is the truth (decision 6) and the view reads it first.
The reconciler writes the record's link onto a terminal of Sheepy's that
lacks it (`LabelFork`, read again first), rather than adding the link to
every start path. A label that names another parent is never overwritten:
it's the check's `fork_mismatch`. Until the reconciler acts, such a terminal
just has no mirror, which the view doesn't need.

## 12. When "closed after it was last opened" is a tie

Decision 23 archives a session as closed when either file closed it after it
was last opened. The files' rows and histories give those times. A close at
the same millisecond as an open doesn't say which came last.

**Chosen:** not closed. It shows as ended with Resume, and nothing starts on
its own.

## 13. How herdr-core starts a helper again

herdr-core starts a kept terminal again from the command its program
reported (OSC 7577). That command can have at most 64 arguments, no control
characters, and must fit in an 8192-byte report. Sheepy starts the helper
with its whole source as an argument (`python3 -I -c <source>`), which can't
be reported.

**Chosen:** a three-line boot (`helper_boot.py`) runs the source Sheepy
passes and gives it to the helper. The helper keeps a copy of it in its own
folder (`~/.sheepy/agents/<key>/helper.py`, readable by the person alone)
and reports `python3 -I <that copy> …` on the conversation it has now, with
its model and effort. The copy is always the helper this Sheepy came with,
and it goes when the folder does. Nothing is installed on a machine ahead of
time.

## 14. What a restart or an update's move keeps

An update with a new helper moves every idle session to it, and the person
doesn't see that happen. A restart from the chat sends only the effort the
person picked.

**Chosen:** both keep the model and effort the helper ran with, as its last
state says. A restart's own choice wins. For Claude Code that's the model its
start named (for example `claude-opus-5-5`), so a session stays on that model
when the person's default changes later. Starting it as a new session uses
the new default.

## 15. A helper's ask in herdr-core's status

herdr-core's status has a blocked state with a kind: permission, question or
auth.

**Chosen:** the helper says blocked with `question` while its oldest open
ask is a question (Claude Code's AskUserQuestion, Codex's user input, an MCP
server's elicitation) and `permission` for everything else. It never says
`auth`: the helper has no ask for signing in (an MCP server that needs one
shows in the chat's list of servers), and decision 19 is about agents in
plain terminals.

## 16. The window, while Sheepy only watches, and a helper herdr-core couldn't bring back

When herdr-core can't start a helper again (lost again at once, ended by a
signal, its folder gone), the terminal is left with a shell at its prompt.
The reconciler's view calls that `not_recovered`, and decide would stop and
archive it. While Sheepy only watches (release 1), today's window still
decides, and it shows such a terminal as an open session whose helper has
stopped.

**Chosen for now:** unchanged in step 2. Step 7 (the window) shows the view's
`not_recovered` as ended, with Resume.

## 17. What the window says of a machine it can't vouch for

herdr-core keeps a machine's last-known terminals while it can't reach the
machine, and herdr-core's own words for the machine's state are connected,
connecting, needs_login, needs_update and unreachable.

**Chosen:** every session comes with what's known of its machine (`reach`).
`live`: herdr-core's picture is in, and the machine's helpers were read in
its current connection. `checking`: not known yet, which covers Sheepy just
started, herdr-core still dialing, or the first read still to come. `down`:
herdr-core can't reach it (its own words), or Sheepy's last look failed
(that error, and when it's tried again). A session's state counts as
current only when its machine is `live`; otherwise the window shows the
machine's word ("checking…", "vps isn't answering") on it. When herdr-core
is busy with all it runs there at once, Sheepy tries again in a second and
doesn't show a failure.

## 18. How start times are measured

Decision 9's targets are the window under 0.5 s and this computer live in
about 1 s.

**Chosen:** the measurement covers Sheepy's side: the window's first read
of sessions (the record plus what's known) and each machine until it's
live, against a real herdr-core and machine, with 500 ended sessions in the
record. Two runs on Linux gave 9 ms for the first read, 53–55 ms for this
computer and 114–116 ms for the machine. The app's own start and the
window's paint aren't in it; a Mac review can time those.

## 19. A close or a start whose answer never came

A reply can be lost after herdr-core carried the call out ("lost the line
to vps during the call; it may have happened there", remote.rs:143-147),
or the machine can go away mid-action. Sheepy then doesn't know whether
the kill or the start happened.

**Chosen:** Sheepy reads the terminal again before saying anything. When
it still can't tell, it says so ("Sheepy can't tell whether it closed …:
it's shown as it is once vps answers"), and the action waits in the
journal, marked unsure. Once the machine answers, herdr-core's picture
decides. A close of a chat that still runs is dropped, not done later:
the person may have gone on with the chat, and closing again is one
click. A start that runs is done, and its archive row goes. A start
that doesn't run is dropped, never started again, so there's no second
copy.

## 20. The check, just after an action

herdr-core's events about a close or a start can come after the reply,
so for a moment the picture still shows the conversation as it was.

**Chosen:** for 30 s after an action finishes on a conversation (the
hold the planner already keeps after acting), the check doesn't judge it
closed-but-running or lost, as it already skipped conversations with an
action in flight. Two copies of one conversation are judged as always.
A real fault in that window is reported up to 30 s later.

## 21. What "reorder" means in the fault tests

Step 4 asks the tests to drop, delay and reorder herdr-core's answers.

**Chosen:** besides dropped machines, single failed calls and lost
replies, each step's reply is made 1.5 s late while the reconciler's
passes run every 300 ms. The passes' answers then come before the
action's own, and in a reopen, the calls it makes at once answer in
another order. Random reordering over a long run is left to the soak
(step 8).

## 22. The exact command, and ids never shown

Decision 1 says ids are never shown to the person. Decision 7 says that
when Move to chat has ended the old copy but can't resume the
conversation, Sheepy shows the exact `claude --resume …` command. That
command contains the conversation's id.

**Chosen:** decision 7, for that one message. It covers that case, and
the command is the only way on that doesn't depend on Sheepy. The id
appears only inside a command to copy ("run `cd /srv/shop && claude
--resume …` on vps"), never as a name or a label. The same goes for the
move whose end can't be confirmed ("It may have ended there …").

## 23. Idle, for an agent that keeps no record

Move to chat waits until the agent is idle (decision 7). Claude Code's
own record says so (`~/.claude/sessions/<pid>.json`, `status`: busy,
waiting, idle). Codex keeps no record like it.

**Chosen:** for Codex, the last turn event in its log decides. If the
last one is `task_started`, with no `task_complete` or `turn_aborted`
after it, a turn is running and the move waits. A Codex that crashed in
the middle of a turn, then was resumed, looks busy until its next turn
ends. The person can quit it and resume it from Archived. A Claude Code
whose record Sheepy can't tie to its process (no record, or one written
before the process started, on macOS) can't be told apart from an idle
one, so it moves. The window disables the button while the record says
busy or waiting. Sheepy checks again just before it ends anything.

## 24. A move whose chat can't begin once the old copy has ended

Decision 7 says: once the old copy has ended, resume at once, and if
that fails, retry and show the exact command. The chat was readied held,
so it begins in two calls: a label that makes it the conversation's
terminal, then the helper's "begin". When the machine drops between or
during them, the chat can be neither begun nor removed. Labelled, it is
in the sidebar but holds (its agent never started), and it ends on its
own after 5 minutes.

**Chosen:** the chat that holds is the one to go on in. A chat that was
started held, is labelled with the conversation, and whose helper has no
conversation in its state yet hasn't begun: it runs nothing of the
conversation. Resuming the conversation (from Archived, or the
reconciler finishing the move) begins that chat instead of starting
another one, and begin is safe to send twice. The person is told: "It
ended there. Its chat here couldn't begin (…). Once vps answers, resume
it from Archived (⌘⇧F), or run `cd /srv/shop && claude --resume …` on
vps." An unlabelled one is never the conversation's, so a resume starts
a new chat and the held one ends on its own.

## 25. What starts a rollout again once a loss stopped it

Decision 14 says to stop the rollout on any loss, and doesn't say what
starts it again. The terminals it lost are gone either way. The next
machine's update might lose its terminals too, or it might not.

**Chosen:** the stop lasts as long as the Sheepy that saw the loss runs.
No other machine is updated, and none is tried again. The window is told
once: "herdr-core on vps lost 2 terminals as it updated to 0.1.23: no
other machine is updated until Sheepy starts again." The record's
herdr_core event names the terminals. When Sheepy starts again, the
rollout goes on from where it is, one machine at a time, each checked
the same way. A terminal list that can't be looked at in time after an
update stops it the same way: the update can't be shown to have kept
them. The same goes for a machine still reconnecting after 2 minutes.

**I'd suggest, later:** a "Try again" on that notice, and keeping the
stop in the record across restarts until the person asks. Both need a
place in the window and a stored flag, which no step here has.

## 26. What the window says of an end, and where

Decision 4 says an end without a close is "shown as ended with Resume,
and a notification". It doesn't say what reaches the Mac, or how the
person turns it off.

**Chosen:** the reconciler's notice carries the conversation (its
machine, agent, folder, name and group; act.rs `Notice.conversation`),
so its **Resume** starts it again where it was without reading anything
else. The window shows the notice with why, and keeps it until it's
resumed or dismissed. The Mac gets one only while Sheepy is in the
background, and it says the session's name and where it ended, not why:
the why can hold its agent's error, and Notification Center keeps what
it's shown (as for the other signals, notifications.md). A new row in
the notification settings, **Ended**, chooses Mac and Sheepy (the
default) or Sheepy only; there's no Off, since the notice in the window
is the only place the end is said. While the reconciler acts, a chat
open on a session that ended reads its end from the record (the
archive's row) with Resume, as today's window does from its own files.

**I'd suggest, later:** taking the Mac's notification back once the
session is resumed, as Needs you's are once answered.

## 27. When a session has had its first message

Decision 6 disables Fork until the session's first message. Claude Code
writes no log before it, so "no log" is enough there. Codex's helper
knows its thread's log from the start, before anything is said in it.

**Chosen:** a session can be forked once it has a log, and that log,
once read, has something in it. While the log is still being read, Fork
works (there's a log, so there's a conversation, nearly always). Before
that, Fork shows dimmed, says "Send a message first: there's no
conversation to fork yet." as its tooltip, and says the same in the chat
when clicked or asked for from ⌘K. It isn't the `disabled` attribute:
a tooltip on a disabled button doesn't show everywhere, and this one
explains itself.

## 28. Where a machine's reach shows

Step 3 gave every session its machine's reach (`sessions_state`: live,
checking, or down with why), for the window to take up.

**Chosen:** under the machine in the sidebar, where its sessions are:
"checking…" beside its name until its sessions are known, and Sheepy's
own failed look as a note under it ("vps didn't answer within 30 s:
Sheepy looks again at 09:05."). Only while herdr-core says the machine is
connected: when herdr-core can't reach it, the sidebar already says so
in herdr-core's words, and saying it twice would be noise. The sessions
stay listed as herdr-core has them. The window looks at the record every
5 s, and every second while a machine is still being checked.


## 29. A helper killed by a signal

The soak (step 8) found it: herdr-core 0.1.23 doesn't start a kept helper
killed by a signal again from the command the helper reported (OSC 7577),
as it does when the helper's holder is lost. It opens a shell in the
helper's place, in the same terminal, labels and all. Sheepy's view calls
that `not_recovered`, and until now the reconciler ended the shell and
archived the session at once ("herdr-core couldn't start it again"), with
Resume. That's a session ended without the person's say for a crash, against
tenet 2 and decision 11 (a helper that fails is started again with backoff,
then told).

**Chosen:** a kept helper herdr-core put a shell in place of counts as a
helper that failed. The reconciler ends the shell (read again first: only
while it's still a shell at its prompt, so nothing the person started in it
ends) and starts the conversation again, after 5 s, then 30 s. Once two
retries in 30 minutes are spent, it's ended, archived and told, as a failed
helper is: "its helper stopped and didn't come back; it was started again 2
times". The same check guards the archive's end of a shell. When the start
fails once the shell was ended, that end (Sheepy's own, which herdr-core
reports as `killed`) is still the helper's: the `retried` event names the
terminal, and the next pass starts it again rather than taking it for a
stop outside Sheepy. herdr-core's
part is an upstream proposal (sessions.md): start a kept program killed by a
signal again from its OSC 7577 command, with a limit on how often.


## 30. Where a check violation shows

Decision 22 says a violation is recorded and shown, never mended. The
check wrote each one once as a `violation` event, but the window didn't
show them: only `sheepy-sessions check` and `events` did, in a terminal.

**Chosen:** under its machine in the sidebar, where the machine's reach
shows (question 28): a note in the reach note's look, with a line for
each violation the machine's last check found, its session named in
quotes: "“name” runs twice here." Each kind has its own words; a kind the
window doesn't know reads "Sheepy's check found a problem with “name”:
its kind". A violation without a session's name says "a session"
(`fork_mismatch` always, `lost` mostly). At most 5 lines, then "and N
more". The list is the last check's: a machine that hasn't settled keeps
it, a check that finds nothing empties it, and it goes when herdr-core no
longer lists the machine. It shows whatever the machine's state, and
while the machine is folded, so nothing found is hidden. Nothing is
fixed, stopped or hidden because of one, the `violation` events are as
they were, and there's no new notice. No ids or addresses (decision 1):
the session is named as the record names it, and a violation's `about`
stays in its event.


## 31. Open in terminal, left part way

The plan says how a move to the chat goes when it fails part way (decision
7), but not Open in terminal. Until now Open in terminal wasn't journaled.
It stopped the helper, removed the chat's terminal, then started the
terminal. A Sheepy killed between the remove and the start left no
terminal and no archive row, so the session was gone from Sheepy (tenet
2). Meanwhile the reconciler could also take the chat's end for an end
outside Sheepy and archive it, with an "ended" notice.

**Chosen:** Open in terminal is journaled as `to_terminal`, like a move to
the chat. While it runs, the reconciler leaves the session alone. A
failure before the helper stopped finishes it: nothing changed, and the
chat runs on. Once the chat stopped, a terminal that can't start leaves
the action waiting. The person reads "It ended in the chat, but couldn't
go on in a terminal. … The conversation is kept: resume it from Archived
(⌘⇧F)." The acting reconciler finishes it in a terminal of its own, which
is what the person asked for, never in the chat (decision 18's lesson: a
session isn't moved between the chat and a terminal without the person's
say). If the conversation runs already, in Sheepy (the terminal started)
or outside it, nothing more is started (act.rs `finish`). Without an
acting reconciler, the action waits, and the check names it once it's
stuck (`action_stuck`).

*Superseded by question 32:* without an acting reconciler, the action is
let go, not left waiting.

## 32. What the journal holds while Sheepy only watches

A person's actions are journaled in every Sheepy (decision 4), and only a
Sheepy that acts finishes one that's waiting or left part way (act.rs
`settle`, `finish`). The app ships watching only (decision 26, release 1),
and the Sheepy that runs the loops holds the lock, so while it runs no
other acts. A move to a terminal or to the chat, a reopen or a restart
that failed once the old copy had stopped stays waiting; so does a close
whose terminal couldn't be removed, and one Sheepy left part way. Each was
then shown as stuck for good ("Sheepy's action on “name” hasn't
finished."). It also hid the conversation from the check's `lost` and
`closed_running`. And the first Sheepy that acts, weeks later, would
finish it: a move to a terminal or a retry would start a conversation
nobody had asked for since.

**Chosen:** a Sheepy that only watches lets go of what's due on its
machines' conversations on each pass. That covers an action left part way
(its Sheepy gone), or one waiting whose time has come. Each is written
down as `dropped`, why "this Sheepy only watches: nothing here carries it
out" (watch.rs `let_go`). This runs before the check looks, so none is
shown stuck. The person was told when it failed, and in this mode the
window decides as `main` does. Untouched: an action not yet due, one that
runs in a live Sheepy, and a herdr-core update's, whose look at the
terminal list after is still owed (decision 14).

Tenets: truthful, because the journal no longer holds what nothing will
do; reliable, because nothing is started long after. The other ways: end a
person's failed action as failed when the Sheepy doesn't act (person.rs
`end`). That misses a close whose terminal couldn't be removed and one
left part way. Or show `action_stuck` only while acting, which hides the
journal instead of mending it.

