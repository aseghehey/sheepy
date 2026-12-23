# Handoff: the sessions work on `session-truth`

Steps 0 to 9 of `docs/design/sessions-plan.md` are done on Linux, each in
tested commits pushed to `session-truth`. Step 8's hour-long soak ran
clean: 86 rounds in 60 minutes, every check empty. Reviewing the docs
against the code in step 9 found three gaps against the tenets; one was
that the window didn't show the check's violations, and showing them
brought three more problems to light. Seven commits after step 9 fix all
six, and a flaky test ("After step 9"). What's left is what only a Mac
can show (below). Every choice made along the way is in
`docs/design/sessions-questions.md` (questions 1 to 32), with what was
chosen and why.

Everything here ran on Linux: the Rust tests, the window's component
tests (vitest with jsdom) and the logic tests (node --test), plus real
herdr-core 0.1.22 and 0.1.23 in isolated homes. The macOS app wasn't run.

## Each step

| Step | Commits | Done when (the plan) | How it was shown |
|---|---|---|---|
| 0. Make it build | 6f3947e | All checks pass | fmt, clippy, cargo test (630 passed), typecheck, npm test (744 passed) |
| 1. The model | 2a0d8e9 | No Sheepy id and no stored copy of a terminal's state; migration tests cover both old databases | The step's greps found none; 14 new or changed tests fail on 6f3947e |
| 2. The helper | 09a02f4 | A real herdr-core kills the holder, brings the helper back on the same conversation, and Sheepy doesn't also resume it | `scripts/real-machine.sh`: holder killed with SIGKILL, the session shows recovering then running, the reconciler plans nothing on it |
| 3. Per-machine loops, fast start | 72f5ca9 | One machine stalled: the others live, its error on its own sessions; start times measured | `a_stalled_machine_holds_up_no_other_and_its_error_is_on_its_sessions`; on real herdr-core, the first read took 9 ms, this computer was live in 55 ms, vps in 116 ms (Sheepy's side only) |
| 4. Acting safely | be4565e, 47e554e | Fault tests drop, delay and reorder herdr-core's answers at each step of close, resume and fork, and the check stays empty | `tests_faults`: 12 tests, 64 cases, every check empty; a real close check in `real-machine.sh` |
| 5. Outside sessions, Move to chat | 9dd72bf, 6549b38 | `claude` started outside herdr-core shows read-only; Move to chat brings it in on the same conversation; a failure at any step leaves the old copy running | `real-machine.sh`: an outside `claude` on vps found read-only and moved to a chat in 785 ms, same conversation, the old process ended; `tests_faults` fails each step of the move and the old copy runs on |
| 6. herdr-core updates, new machines | 9279434 | `scripts/real-update.sh` passes with the before/after terminal comparison; adding a machine from scratch installs herdr-core | `real-update.sh`: this computer, then vps, updated 0.1.22 to 0.1.23 with every terminal still there; a machine added from scratch got 0.1.23 |
| 7. The window | 5171c4d | Component tests cover Fork before the first message, end notices, outside sessions in the sidebar, no id in any text | vitest 413 of 413; 12 of the 13 new tests fail on 9279434 (the 13th is a guard that passes there by design) |
| 8. Soak | 8a78130 | An hour's run logs an empty check every time | `sh scripts/soak.sh 60` on 8a78130: 86 rounds in 60 minutes, about 17 each of a helper killed here, one killed on vps, herdr-core restarted here, restarted on vps, and vps's line cut. Every check was empty, with no violation. 19 chats were archived after their 2 retries, told with Resume, and resumed by the soak (decision 11). The log's header says "Sheepy at ?" because git can't read a worktree's gitdir inside the container; the copy was a clean 8a78130 |
| 9. Docs | 080ef2a | sessions.md rewritten to the model, with the stores-now-against-before table and herdr-core gaps as upstream proposals; testing-sessions.md updated | Reviewed against the code; see the commit |

Each commit's body says what changed, why, and how it was checked, and
ends with notes for the Mac review.

## After step 9

Reviewing the docs against the code found three gaps against the tenets,
and showing violations brought three more to light. Each is fixed in its
own commit, with tests that fail on the code before it:

| Commit | What | Why |
|---|---|---|
| 817aea1 | The fault tests no longer demand that a terminal look the action makes only on a slow machine is broken (`SOMETIMES`); a case whose call never came runs again, up to 3 times | The step 9 gate failed once on `a_move_to_chat_whose_machine_drops_at_any_step_is_as_told`: that run made no `get vps/t1 --json` at all (the chat's wait looks at the terminal only while the helper hasn't written its state). A flaky test, not a bug in Sheepy |
| 9331dea | Open in terminal is journaled (`to_terminal`). Once the chat stopped, a terminal that can't start waits in the journal, and the reconciler starts it in a terminal, never in the chat (question 31). The window says every action kind in words | Before, a Sheepy killed mid-move lost the session (tenet 2), and the reconciler could take the chat's end for an end outside Sheepy, with an "ended" notice that wasn't true (tenet 1). The window showed raw kind codes such as "stop_copy" |
| e2f4d24 | While Sheepy acts, the window's fork links, and what it knows of a fork's parent, are the record's alone | Two places answered "Forked from …" (tenet 1): a fork made in a development build had no parent in the installed app once its helper stopped saying so (decision 16) |
| db1963b | The window shows each check violation under its machine, in words, at most five, then "and N more" (question 30) | Decision 22 says a violation is shown; the window showed none |
| 6455f40 | A closed row that runs reads "“name” is closed in Sheepy's record, but it runs here." | The migration closes every session only the development build knew (decision 23), and one that still runs is a violation (question 4). The old words, "was closed in Sheepy", were false for those: nobody closed them (tenet 1) |
| 551bba3 | A Sheepy that only watches lets go of what's due in the journal, written down as `dropped` (question 32) | The app ships watching only, and there nothing finishes a person's failed move, a close whose terminal couldn't be removed, or an action left part way. Each showed "Sheepy's action on “name” hasn't finished." for good, and the first Sheepy to act would have done it weeks later (tenets 1 and 2) |
| 7cdc8f5 | One rule for a session's name (view.rs `name_of`); "a session" is never in quotes, in notices or in the window's list of actions | A session with no name was told as "“a session” ended on vps", as if that were its name (tenet 1), and the rule was written twice |

`scripts/real-machine.sh` and `scripts/real-update.sh` passed again on
9331dea's tree (7 and 3 real tests), since it changes a move. The four
commits after it change no start, move or update, so the scripts weren't
run again.

"Plain ssh" in step 5 is played by a second home on the same computer:
the outside `claude` is started in vps's home (`$b` in
`real-machine.sh`) without herdr-core, and Sheepy reaches vps through
herdr-core's `--via` line, as it would over ssh. No real ssh was used.

## Tests that fail

None on Linux at 7cdc8f5, the last code commit. The last full run of the
checks, on 7cdc8f5 with this file in the tree: cargo fmt --check, cargo clippy --all-targets --locked -- -D
warnings, cargo test --locked (704 passed, 10 ignored), npm run
typecheck and npm test (node: 788 tests, 782 pass, 0 fail, 6 skipped;
vitest: 418 of 418 in 46 files) all passed.

One test was flaky and is fixed: see 817aea1 above.

Not run on Linux, by design:

- 10 Rust tests marked `#[ignore]` need a real herdr-core. They're the
  `real_*` tests in `src-tauri/src/sessions/scenarios.rs` and
  `src-tauri/src/lib.rs`, and `scripts/real-machine.sh` and
  `scripts/real-update.sh` run them. Both scripts exit 0 on 8a78130 and
  on 9331dea's tree.
- 6 node tests skip themselves here: 3 in `test/install.test.js` run only
  on macOS, 2 need coverage.py, and 1 needs a python3 whose SQLite can
  read Codex's database. They skip the same way on `main`.

## On a Mac

The checks that only a Mac can make, with what to look for:

1. Run `scripts/real-machine.sh`, `scripts/real-update.sh` and
   `sh scripts/soak.sh 10`. They download herdr-core's macOS build,
   checked against the sha256 pinned in `scripts/herdr-release.sh`. All
   three should exit 0. In the soak, every round should log "check empty,
   no violation", and a killed helper should come back on its own. If a
   helper comes back as a shell and isn't started again, macOS's
   herdr-core behaves differently from Linux's (question 29).
2. Outside sessions (step 5) use `ps` and `lsof` on macOS, not `/proc`,
   and macOS gives no process start time. Start `claude` in Terminal.app
   or iTerm in a test folder and say something. It should show under This
   computer, read-only. Move to chat should resume it in the chat on the
   same conversation and quit the terminal's `claude`. While it's
   working, the button should be disabled with "It's working there".
3. Notifications (step 7). Start Sheepy with `SHEEPY_RECONCILE=1`, then
   kill a chat's terminal from outside while Sheepy is in the background.
   One macOS notification should say the session's name and "It ended on
   <machine>: Sheepy no longer runs it." Back in Sheepy, the notice
   should have Resume, which brings the chat back in its group. The new
   Ended row in the notification settings should choose Mac and Sheepy,
   or Sheepy only.
4. Fork before a first message: the dimmed Fork button's tooltip should
   show in the app's webview, and a click should say "Send a message
   first" in the chat.
5. Start-up: "checking…" beside each machine should go within about a
   second for this computer, and for each other machine once its helpers
   are read. Please time the app's start to its first paint with a real
   home: step 3 measured only Sheepy's side.
6. The helper's recovery runs the person's login shell (zsh on macOS)
   before it resumes. A helper whose holder is killed should come back on
   the same conversation. Also check that the helper's own copy is
   written with mode 0600 on APFS.
7. Sign-in (step 4): with two plain `claude` sessions on one machine
   whose login has expired, one notification should come ("Sign in again
   on <machine>", "2 sessions wait for it"), not two, and go once both
   are signed in.
8. Open in terminal (9331dea): open a chat in Sheepy Test, choose Open in
   terminal, and check that it goes on in a terminal in the same group.
   Then try it with Claude Code missing on the machine. The person should
   read "It ended in the chat, but couldn't go on in a terminal …". With
   `SHEEPY_RECONCILE=1`, the reconciler should try it in a terminal after
   15 s, then 2 minutes, then 5.
9. Fork links (e2f4d24): quit Sheepy Test. Start a development build with
   Sheepy Test's SHEEPY_DIR, HC_SESSION and SHEEPY_HC, as
   `scripts/sheepy-test.sh` opens the app, and without SHEEPY_RECONCILE.
   In it, fork a chat, send a message in the fork, and restart the fork
   with another model. Quit it and open Sheepy Test: the fork should sit
   under its parent, say Forked, and its chat should say "Forked from
   <parent's name>". Close the parent: the fork's chat should still name
   it, and the name should resume it in its own folder and group.
10. Violations (db1963b): in a Sheepy whose loops run (the app, or a
    development build with `SHEEPY_RECONCILE=1`), run one conversation
    twice on a test machine. Once the machine has settled (10 s), "“Name”
    runs twice here." should show under it in the reach note's red within
    5 s, and go after the next settled pass once one copy ends. Also look
    at a machine that's both down and has violations: two notes stacked
    under it.
11. Watching only (551bba3): open the app on a real home, without
    `SHEEPY_RECONCILE`, and leave it a while. Any note under a machine
    should match `sheepy-sessions check`. The soak and the fault tests
    prove an empty check only while Sheepy acts, and the window's own
    deciding (the `main` path) might make violations the record then
    shows. Then make Open in terminal fail once the chat has stopped, as
    in item 8 (Claude Code missing on the machine), in this app that only
    watches. After about 15 s, `sheepy-sessions events` should show a
    `dropped` event, "this Sheepy only watches: nothing here carries it
    out". Ten minutes on, no "hasn't finished" note should show under the
    machine.

## Open questions

Each of the 32 in `docs/design/sessions-questions.md` was decided by the
tenets (truthful, then reliable, then simple) so the work could go on. The
ones most worth a second look:

- 4: a session only the development build knew is migrated as closed, and
  one still running is a `closed_running` violation. The window now says
  "is closed in Sheepy's record", not "was closed".
- 2: the window's own revive is recorded as the person's Reopen until the
  window's deciding code goes (release 3).
- 5: an end's notice is lost if Sheepy stops between the archive row and
  the notice. The session still shows as ended, with Resume.
- 10: while Sheepy only watches, each start takes in what's new in
  today's files.
- 19: a close or start whose answer never came is read again; if Sheepy
  still can't tell, it says so.
- 20: for 30 s after an action, the check doesn't judge that
  conversation.
- 24: a move whose chat can't begin once the old copy has ended goes on in
  the held chat.
- 25: a rollout stopped by a loss stays stopped for as long as that Sheepy
  runs.
- 26 to 28: where the window says what about an end, a first message and a
  machine's reach.
- 29: herdr-core puts a shell in place of a kept helper killed by a
  signal. Sheepy ends the shell and starts the helper again, twice at
  most in 30 minutes, then archives the session and says so. The fix that
  belongs in herdr-core is an upstream proposal in sessions.md.
- 30: a check violation shows under its machine in the sidebar, one line
  each in words, at most five then "and N more", whatever the machine's
  state and while it's folded. Nothing is fixed, hidden or notified
  because of one, and no ids show. It shows while Sheepy only watches
  too (Mac item 11).
- 31: Open in terminal left part way is finished in a terminal of its
  own, never in the chat; if the conversation runs already, nothing more
  starts. That's in a Sheepy that acts; one that only watches lets it go
  (32).
- 32: a Sheepy that only watches drops what's due in the journal, as
  nothing here would carry it out. In a development setup that switches
  between an acting build and the watching app, the watching one drops
  what the acting one left waiting.

## Found and left as they were

These predate this work and don't block it:

- While Sheepy acts, the names a new fork's random name avoids (App.tsx
  `names`) still come from today's records, so a new fork could take the
  name of a session only the record has. The list isn't shown.
- A fork moved to a plain terminal says Forked in the sidebar only after
  its chat was opened in this window (src/lib/forks.js `sessionOf` knows
  a plain terminal's conversation only from a helper or a log it found).

By design, and worth knowing: a Sheepy that runs no loops shows no reach
and no violations. That's a second one on the Mac, which waits for
`reconciler.lock`, and a development build without `SHEEPY_RECONCILE=1`.

## The computer's own herdr-core (hard rule 1)

Nothing touched the herdr-core this computer runs, or its terminals.
Every test core was a copy of a pinned release under `/tmp`, with its own
HOME and socket, and none of the caller's `HC_` variables.

| Check | Before (2026-12-22 22:00 UTC) | After (2026-12-23 07:54 UTC) |
|---|---|---|
| `sha256sum ~/.local/bin/herdr-core` | 10efdba04b80f46be9c13a68fc28f9293084456f778f60c49f1ed0e4e6eedbee | 10efdba04b80f46be9c13a68fc28f9293084456f778f60c49f1ed0e4e6eedbee (the same) |
| `hc ls --json \| wc -c` | 6136 | 6136 (the same) |

Both match. The size of `hc ls --json` is only a rough check: it would
also change if a session of yours had started, ended or been renamed
meanwhile.
