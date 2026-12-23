# Notifications: signals, not noise

**Tenet.** A notification has to be worth the interruption. Sheepy notifies only when something needs the person or a piece of work is truly done, never when an agent is just talking. If in doubt, stay quiet: the sidebar's unread marks are always there.

## Signals (the only things that notify)

| Signal | Fires when | Shows in the window (on the Mac: the session's name and what happened only) | Goes away when |
|---|---|---|---|
| **Needs you** | The agent is blocked on a person: a question, a plan or a permission it is waiting on | The question, in the agent's words | It's answered, or the agent withdraws it |
| **Done** | The session is idle with nothing left running, you weren't looking at it, and the work took at least 30 seconds | First line of the final reply | The session is opened |
| **Stopped** | A turn failed for good | The error | The session is opened |
| **Ended** | A session ended without a close and Sheepy no longer runs it (the reconciler's notice, when it acts: decision 4 of `sessions-plan.md`) | Why it ended, with **Resume** | Resumed or dismissed |
| **New release** | The update check finds a new version (once per version) | The version and first note | Updated or dismissed |

"Needs you" is the strongest signal: the agent can't continue without the person. "Done" is filtered harder because agents finish often.

## Noise (never notifies)

- Messages in the middle of a turn: commentary, tool calls and results, progress.
- A pause that isn't the end. Claude Code says "idle" when it ends a turn while background work is still running, and then starts a new turn when that work finishes. Measured: a turn that started a 10-second background command reported a result and idle at 6.7 s ("started") and the real end at 17.5 s ("all done"). Only the second one counts. Sub-agents hold Done back until they finish; a background command (a dev server, a watcher) holds it for at most 1 minute, so a process that never ends can't block Done forever.
- A turn the person stopped themselves, or one with a follow-up already queued (`queued_turn_count`, Codex's queue).
- Retried errors (Codex `error` with `willRetry: true`, Claude Code `api_retry`).
- Questions that don't block (`isBlocking: false` on Codex). Claude Code 2.1.351 has no such flag: every `can_use_tool` blocks.
- Quick exchanges under 30 seconds: a reply that fast is seen anyway. Whether the person is looking does the real filtering: Done never fires for the session that's open while the window has focus.
- Anything about the session that's open while the window has focus.
- Anything already shown: no replay when Sheepy starts, and nothing more from a session that is already unread. A machine reached later (a login, a reconnect) tells only what happened there since Sheepy started, by the helper's own times. Each question goes by when it was asked (the helper writes its time, `at`): one from before Sheepy started is old, and one asked since is news, even in Sheepy's first 15 s. A question the person read in Sheepy, or whose notice they dismissed, isn't sent again on leaving.

## Where the signals come from

Both agents run under Sheepy's helper, which already speaks their protocols: Claude Code's stream-json control protocol (the one its Agent SDK uses) and Codex's app-server. These facts were checked against Claude Code 2.1.351 and Codex 0.178.

| | Claude Code | Codex |
|---|---|---|
| Needs you | `control_request` `can_use_tool` (e.g. AskUserQuestion arrives with `requires_user_interaction: true` and the full question) | `item/commandExecution\|fileChange\|permissions/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request` |
| Withdrawn | `control_cancel_request` | `serverRequest/resolved`, or the end of the turn that asked it (its `turnId`, on any thread). An MCP server's question with no `turnId` stays until it's answered or resolved |
| Truly idle | `session_state_changed: idle` with an empty `background_tasks_changed` set | the main thread's `turn/completed` with nothing queued and no sub-agent's turn running (other threads' turns are its sub-agents) |
| Failed | `result` with `is_error`, except the `error_during_execution` that ends a turn the person stopped (a Stop between turns stops none) | `turn/completed` status `failed`, `error` with `willRetry: false` |

Two facts shape the design:
- **Claude Code only sends `session_state_changed` when `CLAUDE_CODE_SDK_READS_SESSION_STATE=1` is set** (the Agent SDK sets it, and so does Sheepy's helper). Its typings call that event's `idle` the authoritative end of a turn. Without it, `result` is all there is, and it fires at each pause.
- **Claude Code's own `Notification` hook doesn't fire in this mode**: no permission or idle prompt, even after 75 s idle. Sheepy has to decide for itself, which is what this design does.

Codex's own terminal app makes the same call: it notifies on a finished turn only "when the live agent is waiting for the user", keeps at most one pending notification, and lets approvals outrank finished turns.

## Delivery

Each signal goes to one place, picked by where the person is:
- **Sheepy in the background**: a macOS notification, sent through macOS's own notification center (UNUserNotificationCenter, `src-tauri/src/notify.rs`), as are the machine-health alerts. Clicking it opens the session. The notification plugin's older API never registers the app with Notification Center, so its banners don't show; it is kept only for `tauri dev`, which doesn't run from an app bundle.
- **Sheepy in front, another session**: a small in-app notice at the edge of the window, which also opens the session. It goes by itself after 8 s (held while the pointer is on it), so notices never pile up. No macOS banner, so it never shows twice.
- **Sheepy in front, this session**: nothing; the person is looking at it.

Also:
- **One per session**: a session's notifications are grouped under it in Notification Center, and a newer one stands in for older ones (by thread, one per session). Done and Stopped within 10 s of the last one are held and then sent as one ("3 sessions done"). Needs you is never held back.
- **Withdrawn when stale**: opening the session, answering, or the agent resuming removes its notification. Questions answered and sessions opened are taken back from Notification Center, and a folded one ("2 sessions done") once every session it names has been opened in front or closed. When Sheepy starts, it looks at what Notification Center still shows from before: anything about a session that's gone, or a question no longer asked, is taken back once that session's state is read, and the rest is taken back later like the ones sent since.
- **Once more on leaving**: if a Needs you was shown in-app and is still unanswered when the person switches away from Sheepy, it's sent once as a macOS notification.
- **Sound**: the macOS notification sound, for Needs you only by default.
- **No agent text on the Mac**: Notification Center keeps what it's shown, and a question's command, an error or an answer can hold a password, a key or a token. So a macOS notification says only the session's name and what happened, and the name only when the person gave it (`--name`, `/rename`, or the name Sheepy started it with); otherwise the session's folder ("shop needs you"), since a name can also come from the first message, a model, or a terminal's title. The helper says which (`named`); an older helper doesn't, so its sessions show as their folder. The forms are: "Fix checkout needs you" with "It asks a question", "… is done" with "It finished and is waiting for you", "… stopped" with "Its turn failed"; a folded one names the sessions. The in-app notice shows the agent's words, as the chat already does. Hiding secrets by pattern was tried and dropped: there are too many shapes (a key's body, `curl -u user:pass`, `-pPASS`, a token as a URL's user) to catch them all.
- **Permission**: macOS refuses an app that is off in System Settings without asking, and an ad-hoc signed app can lose its permission when an update changes its signature. So Sheepy looks at what macOS allows when it starts and whenever it comes to the front. If something is set to go to the Mac and it isn't allowed, a card says so: "Turn on" brings macOS's prompt, or "Open Settings" goes to Sheepy's notifications in System Settings. "Not now" hides it for good; the Notifications panel still says so. The app bundle is signed ad hoc as a whole (`bundle.macOS.signingIdentity: "-"`): with only the linker's signature on the binary, macOS refuses its notifications.
- **Dock**: the badge counts the sessions that need you (unread replies don't count; the sidebar shows those). The icon bounces once for Needs you while Sheepy is in the background.

## Settings

A Notifications panel (from ⌘K), with one row per signal:

| Signal | How (default) | Sound (default) | Extra |
|---|---|---|---|
| Needs you | macOS and in-app | On | |
| Done | macOS and in-app | Off | **Wait after done**: right away, 30 s, 1 min, 5 min (default: right away). If the person opens the session meanwhile, nothing is sent. |
| Stopped | macOS and in-app | Off | |
| Ended | macOS and in-app (or in-app only) | Off | The Mac's says the session's name and where it ended ("It ended on vps: Sheepy no longer runs it."), not why: the why can hold its agent's error. Only while Sheepy is in the background; the window's notice stays either way. |
| New release | In-app (the update bar) | Off | |

"How" is one of: macOS and in-app, in-app only, off. The 30 s minimum work time stays fixed; it isn't a setting. Each session can also be muted from ⌘K while it's open. macOS's own settings (Focus modes, Sheepy's entry in Notifications) apply on top. Sheepy asks for macOS permission the first time a signal is sent, not at launch.

Sessions not run by the helper (a plain `claude` in a terminal) get Needs you from herdr-core's `blocked` status and nothing else. When that status says the program's credentials expired (herdr-core's kind `auth`), a machine's sessions get one notice for the machine, "Sign in again on vps", not one each: on the Mac how many wait, in the window their names. It isn't sent again while any of them waits, goes once more to the Mac when the person leaves Sheepy with it unread, and is taken back once none waits.

## Changes

1. **Helper** (helper version 7):
   - set `CLAUDE_CODE_SDK_READS_SESSION_STATE=1`, and take state from `session_state_changed`;
   - track background tasks;
   - mark each ask as blocking or not;
   - on Codex, handle `serverRequest/resolved`, ignore retried errors, and take idle from the main thread's `turn/completed` (other threads' turns are its sub-agents).

   Older helpers keep working; their sessions get Needs you only, until they're moved to the new helper.

   The helper also writes `reply` (the first line of a turn's answer), `failed` (the latest turn's failure), each question's `at`, and `named` (its title is a name the person gave), still as version 7, so running sessions aren't restarted for it. A version 7 helper from before writes none of them: the window takes that as "not known", so such a session gets no Done (its turn may have failed) and no Stopped, and its questions go by when its state last changed.
2. **Window**:
   - `src/lib/notify.js`: one plain function from (previous states, new states, focus, open session, settings, mutes, clock) to the notifications to send. It holds every rule above.
   - A small hook sends the notifications (macOS or in-app), plays the sound, sets the badge and handles clicks.
   - The Notifications panel; settings kept with the window's other preferences.
3. **Tests**:
   - a logic test per rule, including "ten messages in one turn: at most one notification" and "background work: Done once, after the real end";
   - helper tests replay recorded protocol streams like the probe above.

## Prior art

A survey of 19 open-source agent tools (Codex, Claude Code, Gemini CLI, Zed, Goose, cmux, opencode, vibe-kanban, Crystal, Aider, Cline, community hooks for Claude Code, and others; read from their code) agrees on the shape:
- two tiers, with needs-you outranking done;
- nothing while the person is looking;
- click opens the session;
- sub-agents and queued follow-ups are skipped.

Most notify on done right away. Claude Code and cmux add a reminder after 60 s idle, which we leave out as noise. The tools that notify on everything, Crystal for example, are the noisy ones. Withdrawing stale notifications (Zed, cmux, opencode) and the 1-minute limit on background commands come from this survey. No other tool requires a minimum amount of work; that rule is ours.

## Decisions

- Done: on by default, after at least 30 seconds of work.
- The dock badge counts only the sessions that need you.
- Codex sub-agents run as threads of their own; while one has a turn in progress it holds Done back, as Claude Code's sub-agents do.
- Claude Code sends idle only once its sub-agents are done, but a background command doesn't hold it (checked against Claude Code 2.1.351). `result` can come several times in one stretch of work, so the helper counts a turn at idle, not at each `result`.
- Out of scope: notifying while Sheepy is quit, or while the Mac is asleep.
