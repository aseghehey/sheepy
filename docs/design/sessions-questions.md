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
