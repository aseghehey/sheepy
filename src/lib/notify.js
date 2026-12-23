// Notifications: signals, not noise (docs/design/notifications.md). Which
// sessions to tell the person about, and where, from what the helper says
// of each (lib/helper.js) and where the person is. Plain functions, tested
// in test/notify.test.js; the window keeps the memo and does the sending.
//
// Signals: a session needs you (a question it waits on), it's done (idle
// with nothing left running, after work of its own), it stopped (a turn
// failed), or it ended without a close (the reconciler's notice, decision
// 4: Sheepy no longer runs it). Nothing else notifies. A Mac notification says only the
// session's name and what happened (MAC_SAYS): Notification Center keeps
// what it's shown, and an agent's words can hold a password or a key. A
// notice in the window shows the words, as the chat does. Expired
// credentials on a machine are one notice for the machine, not one per
// session (decision 19).

import { sessionTitle } from "./sessions.js";
import { conversationName } from "./reconciler.js";

/** How much work makes a finished session worth telling: less, and the person saw it come. */
export const MIN_WORK = 30000;
/** How long a background command (a server, a watcher) holds Done back at most. */
export const COMMAND_HOLD = 60000;
/** Done notifications this close together are folded into one. */
export const FOLD = 10000;
/** "Wait after done" choices, ms. */
export const WAITS = [0, 30000, 60000, 300000];
/** Sessions found this soon after Sheepy starts were there before it: what they say isn't news. */
export const STARTUP = 15000;
/** What a Mac notification says under the session's name, for each signal: never the agent's own words. */
export const MAC_SAYS = { needs: "It asks a question", done: "It finished and is waiting for you", stopped: "Its turn failed" };
/** How a signal may reach the person. */
export const HOWS = ["both", "app", "off"];

export const DEFAULTS = {
  needs: { how: "both", sound: true },
  done: { how: "both", sound: false, wait: 0 },
  stopped: { how: "both", sound: false },
  ended: { how: "both", sound: false },
  release: { how: "app", sound: false },
};

/** Settings as saved (JSON text), each value checked; anything else is the default. */
export function parseSettings(text) {
  let saved = {};
  try { saved = JSON.parse(text ?? "{}") ?? {}; } catch { saved = {}; }
  const out = {};
  for (const [kind, d] of Object.entries(DEFAULTS)) {
    const s = saved?.[kind] ?? {};
    out[kind] = {
      how: HOWS.includes(s.how) ? s.how : d.how,
      sound: typeof s.sound === "boolean" ? s.sound : d.sound,
    };
    if ("wait" in d) out[kind].wait = WAITS.includes(s.wait) ? s.wait : d.wait;
  }
  return out;
}

/** What a session's mute is kept by: its helper (which outlives its terminal's address), else its address. */
export function muteKey(t) {
  return t?.helper?.key ?? t?.address ?? null;
}

/** The questions a session waits on: its helper's, or, for one the helper doesn't run, herdr-core's "blocked". */
export function asksOf(t) {
  if (t?.helper) return t.helper.state === "waiting" || t.helper.asks?.length ? (t.helper.asks ?? []) : [];
  const s = typeof t?.status === "object" ? t?.status?.state : t?.status;
  if (s !== "blocked") return [];
  const msg = typeof t?.status === "object" ? t.status?.msg : null;
  return [{ id: `blocked:${t.status_ms ?? 0}`, text: msg || "It's waiting for you" }];
}

/**
 * Whether session `t` waits on a new sign-in: herdr-core's blocked, of the
 * kind auth (its program's credentials expired; herdr-core status.rs), for
 * one the helper doesn't run. A machine's are told as one (`decide`).
 */
export const needsSignIn = (t) => !t?.helper && typeof t?.status === "object" && t?.status?.state === "blocked" && t?.status?.kind === "auth";

/**
 * The sessions sign-in notice `n` is about now: every one on its machine
 * still waiting on a new sign-in, not muted (`muted`: mute keys), whether
 * or not it waited when the notice was told; none, and it's taken back.
 */
export const stillSigningIn = (n, terms, muted = []) => {
  const off = new Set(muted);
  return (terms ?? []).filter((t) => t?.address && t.state === "live" && needsSignIn(t) && !off.has(muteKey(t)) && machineOf(t.address) === n?.machine).map((t) => t.address);
};

/** The number of sessions that need the person, for the dock's badge. */
export function waitingCount(terms, muted = []) {
  const off = new Set(muted);
  return (terms ?? []).filter((t) => t?.state === "live" && asksOf(t).length && !off.has(muteKey(t))).length;
}

/** Whether all there is to know of a session is in: a helper's session once its state is read. */
export const known = (t) => Boolean(t?.address) && (!t.helper || t.helper.state != null);

/**
 * A session's name for the Mac: one the person gave (the helper says so,
 * `named`, or the name Sheepy started it with), else its folder's.
 * Notification Center keeps what it's shown, and other names come from a
 * first message, a model, or a terminal's title, any of which can hold a
 * password or a token. The window shows the full name (sessionTitle).
 */
export function macName(t) {
  if (t?.helper?.named && t.title) return t.title;
  const given = String(t?.labels?.["sheepy.title"] ?? "").trim();
  if (given) return given;
  return String(t?.foreground?.cwd ?? t?.cwd ?? "").split("/").filter(Boolean).pop() ?? "A session";
}

/** A question's notification id: its session's address with the question's request id (Codex numbers them from 0 in each session). */
export const askId = (address, questionId) => `${address}:ask:${questionId}`;

/** Whether session `t` still waits on the question notification `id` is about. */
export const stillAsks = (t, id) => asksOf(t).some((q) => askId(t.address, q.id) === id);

/**
 * Sessions seen for the first time. What a session says is old news, taken
 * as already told, when it's from before Sheepy started (`started`), or
 * doesn't say when, or the session was there as Sheepy started (seen
 * within STARTUP of it, at `now`). The rest is news: a session on a
 * machine reached later tells what happened since Sheepy started. One
 * whose state isn't read yet waits.
 *
 * A question that says when it was asked (`at`) goes by that instead: from
 * before Sheepy started, old; since, news, even in Sheepy's first STARTUP.
 */
export function prime(memo, terms, { now = 0, started = 0 } = {}) {
  const out = { asks: { ...(memo?.asks ?? {}) }, done: { ...(memo?.done ?? {}) }, failed: { ...(memo?.failed ?? {}) }, signIn: { ...(memo?.signIn ?? {}) }, signInAbout: { ...(memo?.signInAbout ?? {}) }, lastDone: memo?.lastDone ?? 0 };
  const there = now - started < STARTUP;
  const isOld = (at) => there || !Number.isFinite(at) || at < started;
  for (const t of terms ?? []) {
    const a = t?.address;
    if (!known(t) || a in out.asks) continue;
    const h = t.helper;
    // Its questions: each by when it was asked, else when its state last changed (a helper's), or its status did (herdr-core's blocked).
    const sessionOld = isOld(h ? h.stateAt : t.status_ms);
    const asked = (q) => ((Number.isFinite(q.at) ? q.at < started : sessionOld) ? "old" : null);
    out.asks[a] = Object.fromEntries(asksOf(t).map((q) => [q.id, asked(q)]).filter(([, was]) => was));
    // Work that was over is told; work still going will be, when it ends.
    if (!(a in out.done)) out.done[a] = h?.state === "idle" && isOld(h.stateAt) ? h.inputAt : null;
    if (!(a in out.failed)) out.failed[a] = isOld(h?.failed?.at) ? (h?.failed?.at ?? 0) : 0;
  }
  return out;
}

const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : "");
const kindOf = (id) => (id.includes(":ask:") ? "needs" : id.includes(":done:") ? "done" : "stopped");

/**
 * What Notification Center still shows of Sheepy's when it starts
 * (`shown`: [{ address, id }]), judged once each one's session is known:
 * `stale`, a question no longer asked or anything about a session that's
 * gone, to take back now; `keep`, still news, with its kind, to take back
 * as the ones sent since are; `wait`, its session's state not read yet, or
 * on a machine not reached yet, to judge on a later look. A fold, about
 * several sessions, is let go: nothing says when it's stale.
 */
export function adoptShown(shown, terms) {
  const out = { stale: [], keep: [], wait: [] };
  const reached = new Set((terms ?? []).map((t) => machineOf(t.address)));
  for (const n of shown ?? []) {
    if (!n?.address) continue;
    const t = (terms ?? []).find((x) => x.address === n.address && x.state === "live");
    if (!reached.has(machineOf(n.address)) || (t && !known(t))) out.wait.push(n);
    else if (!t || (kindOf(n.id) === "needs" && !stillAsks(t, n.id))) out.stale.push(n);
    else out.keep.push({ ...n, kind: kindOf(n.id) });
  }
  return out;
}

/** The memo once the person has dismissed notice `n`: a question in it, or a machine's sign-in, isn't sent to the Mac when they leave Sheepy. */
export function dismissed(memo, n) {
  if (n?.kind === "needs" && typeof n.machine === "string" && memo?.signIn?.[n.machine]) {
    return { ...memo, signIn: { ...memo.signIn, [n.machine]: "seen" } };
  }
  const asks = memo?.asks?.[n?.address];
  if (n?.kind !== "needs" || !asks) return memo;
  const now = Object.fromEntries(Object.entries(asks).map(([id, was]) => [id, was === "app" && askId(n.address, id) === n.id ? "seen" : was]));
  return { ...memo, asks: { ...memo.asks, [n.address]: now } };
}

const looking = (ctx, t) => Boolean(ctx.focused && ctx.open === t.address);

/** Where a signal goes: "mac" (a macOS notification), "app" (a notice in the window), or null. */
function where(how, ctx) {
  if (how === "off") return null;
  if (ctx.focused) return "app";
  return how === "both" ? "mac" : "app";
}

/** Whether a finished session's work is over and worth a Done, now; or why not yet ("wait"), or never ("no"). */
export function doneState(t, memo, ctx) {
  const h = t?.helper;
  if (!h || h.stateAt == null || h.state !== "idle" || !Number.isFinite(h.inputAt)) return "no";
  // A helper that doesn't say whether a turn failed (one from before Sheepy
  // said so, lib/helper.js): its turn may have failed, so it isn't "done".
  if (h.failed === undefined) return "no";
  if (memo.done?.[t.address] === h.inputAt) return "no";
  if (h.stopped || h.queued > 0 || h.asks?.length) return "no";
  if (h.failed && h.failed.at >= h.inputAt) return "no";
  if (h.stateAt - h.inputAt < MIN_WORK) return "no";
  if ((h.background ?? []).some((b) => b.kind === "agent")) return "wait";
  if ((h.background ?? []).length && ctx.now - h.stateAt < COMMAND_HOLD) return "wait";
  if (ctx.now - h.stateAt < (ctx.settings.done.wait ?? 0)) return "wait";
  return "ready";
}

/**
 * One look at every session: the notifications to send now, and the memo
 * to keep. `ctx`: { now, focused, open (the address in view), settings,
 * muted (mute keys), unread (t) => bool }.
 *
 * Notifications: { kind: "needs"|"done"|"stopped", to: "mac"|"app",
 * address, title, body, sound, id }, the id unique among all sessions'.
 * Done and Stopped for the Mac within FOLD of the last are held, then go as
 * one. A Mac notification says the session's macName and MAC_SAYS; a notice,
 * its full name and the agent's words.
 */
export function decide(memo, terms, ctx) {
  const m = { asks: { ...(memo?.asks ?? {}) }, done: { ...(memo?.done ?? {}) }, failed: { ...(memo?.failed ?? {}) }, signIn: {}, lastDone: memo?.lastDone ?? 0 };
  const muted = new Set(ctx.muted ?? []);
  const out = [];
  const later = [];
  // Needs you for a new sign-in, by machine: told as one notice each, below.
  const signingIn = {};
  // Done and Stopped for the Mac this soon after the last are held: told on a later look, folded.
  const held = ctx.now - m.lastDone < FOLD;
  for (const t of terms ?? []) {
    // Only sessions primed (lib's prime): one not yet known says nothing yet.
    if (!t?.address || t.state !== "live" || !(t.address in m.asks)) continue;
    const full = sessionTitle(t) || "A session";
    const titleFor = (to) => (to === "mac" ? macName(t) : full);
    const off = muted.has(muteKey(t));
    // Needs you: each question once; still unanswered when the person leaves Sheepy, once more on the Mac.
    const before = m.asks[t.address] ?? {};
    const now = {};
    const needs = (to, q) => ({ kind: "needs", to, address: t.address, title: `${titleFor(to)} needs you`, body: to === "mac" ? MAC_SAYS.needs : q.text, sound: ctx.settings.needs.sound, id: askId(t.address, q.id) });
    const tell = needsSignIn(t) ? (n) => (signingIn[machineOf(t.address)] ??= []).push(n) : (n) => out.push(n);
    for (const q of asksOf(t)) {
      let was = before[q.id];
      // Shown in the window, then read there (its session opened): not sent again on leaving.
      if (was === "app" && looking(ctx, t)) was = "seen";
      if (was) {
        now[q.id] = was;
        if (was === "app" && !ctx.focused && !off && ctx.settings.needs.how === "both") {
          now[q.id] = "mac";
          tell(needs("mac", q));
        }
        continue;
      }
      const to = off || looking(ctx, t) ? null : where(ctx.settings.needs.how, ctx);
      now[q.id] = to ?? "seen";
      if (to) tell(needs(to, q));
    }
    m.asks[t.address] = now;
    // Stopped: a turn that failed, unless the person stopped it.
    const f = t.helper?.failed;
    if (f && f.at > (m.failed[t.address] ?? 0)) {
      const to = off || t.helper.stopped || looking(ctx, t) ? null : where(ctx.settings.stopped.how, ctx);
      if (!(to === "mac" && held)) {
        m.failed[t.address] = f.at;
        if (to) (to === "mac" ? later : out).push({ kind: "stopped", to, address: t.address, title: `${titleFor(to)} stopped`, body: to === "mac" ? MAC_SAYS.stopped : f.text || MAC_SAYS.stopped, sound: ctx.settings.stopped.sound, id: `${t.address}:failed:${f.at}` });
      }
    }
    // Done: once per message the person sent, when the work is really over and they weren't looking.
    const d = doneState(t, m, ctx);
    if (d === "ready") {
      const to = off || looking(ctx, t) || !ctx.unread(t) ? null : where(ctx.settings.done.how, ctx);
      if (to === "mac" && held) continue;
      m.done[t.address] = t.helper.inputAt;
      if (to) (to === "mac" ? later : out).push({ kind: "done", to, address: t.address, title: `${titleFor(to)} is done`, body: to === "mac" ? MAC_SAYS.done : t.helper.reply || MAC_SAYS.done, sound: ctx.settings.done.sound, id: `${t.address}:done:${t.helper.inputAt}` });
    }
  }
  // Expired credentials: one notice for the machine, kept while any of its
  // sessions waits on a new sign-in; once more on the Mac when the person
  // leaves Sheepy with it unread, as a question is.
  const waiting = signInsOf(terms, muted);
  m.signIn = Object.fromEntries(Object.entries(memo?.signIn ?? {}).filter(([machine]) => waiting[machine]));
  // Who each machine's notice in the window names: when that changes (one
  // more waits, or one signed in), the notice is told again, without a
  // sound, so it never names a session that no longer waits or leaves one
  // out.
  m.signInAbout = Object.fromEntries(Object.entries(waiting).map(([machine, ts]) => [machine, ts.map((t) => t.address).join(" ")]));
  const named = memo?.signInAbout ?? {};
  for (const [machine, told] of Object.entries(signingIn)) {
    const to = told.some((n) => n.to === "mac") ? "mac" : "app";
    const was = m.signIn[machine];
    if (was && !(was === "app" && to === "mac")) continue;
    m.signIn[machine] = to;
    out.push(signInNotice(machine, waiting[machine], to, told.some((n) => n.sound), ctx.now));
  }
  for (const [machine, ts] of Object.entries(waiting)) {
    if (m.signIn[machine] !== "app" || out.some((n) => n.machine === machine) || named[machine] === m.signInAbout[machine]) continue;
    out.push(signInNotice(machine, ts, "app", false, ctx.now));
  }
  if (later.length) {
    m.lastDone = ctx.now;
    out.push(...fold(later));
  }
  return { memo: m, out };
}

/** The live sessions waiting on a new sign-in, not muted, by machine. */
function signInsOf(terms, muted) {
  const by = {};
  for (const t of terms ?? []) {
    if (t?.address && t.state === "live" && needsSignIn(t) && !muted.has(muteKey(t))) (by[machineOf(t.address)] ??= []).push(t);
  }
  return by;
}

/**
 * The one notice for `machine`'s sessions waiting on a new sign-in
 * (`waiting`): on the Mac, how many; in the window, their names. It opens
 * no one session (`address` null); `about` names them, and it's taken back
 * once none still waits (stillSigningIn).
 */
function signInNotice(machine, waiting, to, sound, now) {
  const place = machine || "this computer";
  const wait = waiting.length === 1 ? "waits" : "wait";
  const body = to === "mac" ? `${waiting.length} session${waiting.length === 1 ? "" : "s"} ${wait} for it` : `${listed(waiting.map((t) => sessionTitle(t) || "A session"))} ${wait} for it`;
  return { kind: "needs", to, address: null, machine, title: `Sign in again on ${place}`, body, sound, id: `${place}:sign-in:${now}`, about: waiting.map((t) => t.address) };
}

/** Names in a notification's body: three at most, then how many more. */
function listed(names) {
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
}

/** Several Done and Stopped for the Mac at once: one notification, naming them (`about`: their addresses). */
export function fold(list) {
  if (list.length < 2) return list;
  const done = list.filter((n) => n.kind === "done").length;
  const stopped = list.length - done;
  const parts = [done && `${done} session${done === 1 ? "" : "s"} done`, stopped && `${stopped} stopped`].filter(Boolean);
  const names = list.map((n) => n.title.replace(/ (is done|stopped)$/, ""));
  return [{
    kind: stopped ? "stopped" : "done", to: "mac", address: null, title: parts.join(", "),
    body: listed(names),
    sound: list.some((n) => n.sound), id: list.map((n) => n.id).join(","), about: list.map((n) => n.address),
  }];
}

/**
 * A new release, for the Mac when Sheepy is in the background and the
 * person asked for it; once per version (`told`: the last one told).
 * The update bar in the window shows it either way.
 */
export function releaseNote(version, { focused, settings, told }) {
  if (!version || version === told || focused || settings.release.how !== "both") return null;
  return { kind: "release", to: "mac", address: null, title: `Sheepy ${String(version).replace(/^v/, "")} is ready`, body: "Open Sheepy to update.", sound: settings.release.sound, id: `release:${version}` };
}

/**
 * Whether to ask the person to turn on Mac notifications, and how: "ask"
 * (macOS's own prompt), "settings" (they're off: System Settings), or null
 * (allowed, not known, nothing set to go to the Mac, or they said not now).
 */
export function offerOf({ status, settings, declined }) {
  if (declined) return null;
  const mac = Object.values(settings ?? {}).some((s) => s?.how === "both");
  if (!mac) return null;
  if (status === "unasked") return "ask";
  if (status === "off") return "settings";
  return null;
}

/** The Mac notification id of conversation `c`'s end. */
export const endedId = (c) => `ended:${c?.machine ?? ""}:${c?.agent_session_id}`;

/**
 * The Mac notification of a session that ended without a close (the
 * reconciler's notice `n`, with its conversation), or null: none while
 * Sheepy is in front (the window shows the notice) or when the person keeps
 * them in Sheepy. It says the session's name and where it ended, not why:
 * the why can hold its agent's own error.
 */
export function endedNote(n, { focused, settings }) {
  const c = n?.conversation;
  if (!n?.resume || !c?.agent_session_id || focused || settings?.ended?.how !== "both") return null;
  return {
    kind: "ended", to: "mac", address: null, id: endedId(c),
    title: conversationName(c), body: `It ended on ${c.machine || "this computer"}: Sheepy no longer runs it.`,
    sound: Boolean(settings.ended.sound),
  };
}
