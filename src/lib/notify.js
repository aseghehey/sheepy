// Notifications: signals, not noise (docs/design/notifications.md). Which
// sessions to tell the person about, and where, from what the helper says
// of each (lib/helper.js) and where the person is. Plain functions, tested
// in test/notify.test.js; the window keeps the memo and does the sending.
//
// Signals: a session needs you (a question it waits on), it's done (idle
// with nothing left running, after work of its own), or it stopped (a turn
// failed, or the agent quit). Nothing else notifies.

import { sessionTitle } from "./sessions.js";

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
/** How a signal may reach the person. */
export const HOWS = ["both", "app", "off"];

export const DEFAULTS = {
  needs: { how: "both", sound: true },
  done: { how: "both", sound: false, wait: 0 },
  stopped: { how: "both", sound: false },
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

/** The number of sessions that need the person, for the dock's badge. */
export function waitingCount(terms, muted = []) {
  const off = new Set(muted);
  return (terms ?? []).filter((t) => t?.state === "live" && asksOf(t).length && !off.has(muteKey(t))).length;
}

/** Whether all there is to know of a session is in: a helper's session once its state is read. */
export const known = (t) => Boolean(t?.address) && (!t.helper || t.helper.state != null);

/**
 * Sessions seen for the first time. Ones there when Sheepy started
 * (`fresh`: within STARTUP of it) are taken as they are, as already told:
 * no replay of what happened before. One that comes later is new, and all
 * it says is news. One whose state isn't read yet waits.
 */
export function prime(memo, terms, { fresh = true } = {}) {
  const out = { asks: { ...(memo?.asks ?? {}) }, done: { ...(memo?.done ?? {}) }, failed: { ...(memo?.failed ?? {}) }, lastDone: memo?.lastDone ?? 0 };
  for (const t of terms ?? []) {
    const a = t?.address;
    if (!known(t) || a in out.asks) continue;
    if (!fresh) {
      out.asks[a] = {};
      out.done[a] = null;
      out.failed[a] = 0;
      continue;
    }
    out.asks[a] = Object.fromEntries(asksOf(t).map((q) => [q.id, "old"]));
    // Work that's over is told; work still going will be, when it ends.
    if (!(a in out.done)) out.done[a] = t.helper && t.helper.state !== "idle" ? null : t.helper?.inputAt ?? null;
    if (!(a in out.failed)) out.failed[a] = t.helper?.failed?.at ?? 0;
  }
  return out;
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
 * address, title, body, sound, id }. Done and Stopped for the Mac within
 * FOLD of the last are held, then go as one.
 */
export function decide(memo, terms, ctx) {
  const m = { asks: { ...(memo?.asks ?? {}) }, done: { ...(memo?.done ?? {}) }, failed: { ...(memo?.failed ?? {}) }, lastDone: memo?.lastDone ?? 0 };
  const muted = new Set(ctx.muted ?? []);
  const out = [];
  const later = [];
  for (const t of terms ?? []) {
    // Only sessions primed (lib's prime): one not yet known says nothing yet.
    if (!t?.address || t.state !== "live" || !(t.address in m.asks)) continue;
    const title = sessionTitle(t) || "A session";
    const off = muted.has(muteKey(t));
    // Needs you: each question once; still unanswered when the person leaves Sheepy, once more on the Mac.
    const before = m.asks[t.address] ?? {};
    const now = {};
    for (const q of asksOf(t)) {
      const was = before[q.id];
      if (was) {
        now[q.id] = was;
        if (was === "app" && !ctx.focused && !off && ctx.settings.needs.how === "both") {
          now[q.id] = "mac";
          out.push({ kind: "needs", to: "mac", address: t.address, title: `${title} needs you`, body: q.text, sound: ctx.settings.needs.sound, id: q.id });
        }
        continue;
      }
      const to = off || looking(ctx, t) ? null : where(ctx.settings.needs.how, ctx);
      now[q.id] = to ?? "seen";
      if (to) out.push({ kind: "needs", to, address: t.address, title: `${title} needs you`, body: q.text, sound: ctx.settings.needs.sound, id: q.id });
    }
    m.asks[t.address] = now;
    // Stopped: a turn that failed, or the agent quitting, unless the person stopped it.
    const f = t.helper?.failed;
    if (f && f.at > (m.failed[t.address] ?? 0)) {
      m.failed[t.address] = f.at;
      const to = off || t.helper.stopped || looking(ctx, t) ? null : where(ctx.settings.stopped.how, ctx);
      if (to) (to === "mac" ? later : out).push({ kind: "stopped", to, address: t.address, title: `${title} stopped`, body: f.text || "Its turn failed", sound: ctx.settings.stopped.sound, id: `failed:${f.at}` });
    }
    // Done: once per message the person sent, when the work is really over and they weren't looking.
    const d = doneState(t, m, ctx);
    if (d === "ready") {
      const to = off || looking(ctx, t) || !ctx.unread(t) ? null : where(ctx.settings.done.how, ctx);
      if (to === "mac" && ctx.now - m.lastDone < FOLD) continue;  // held: folded with the next ones
      m.done[t.address] = t.helper.inputAt;
      if (to) (to === "mac" ? later : out).push({ kind: "done", to, address: t.address, title: `${title} is done`, body: t.helper.reply || "It finished and is waiting for you", sound: ctx.settings.done.sound, id: `done:${t.helper.inputAt}` });
    }
  }
  if (later.length) {
    m.lastDone = ctx.now;
    out.push(...fold(later));
  }
  return { memo: m, out };
}

/** Several Done and Stopped for the Mac at once: one notification, naming them. */
export function fold(list) {
  if (list.length < 2) return list;
  const done = list.filter((n) => n.kind === "done").length;
  const stopped = list.length - done;
  const parts = [done && `${done} session${done === 1 ? "" : "s"} done`, stopped && `${stopped} stopped`].filter(Boolean);
  const names = list.map((n) => n.title.replace(/ (is done|stopped)$/, ""));
  return [{
    kind: stopped ? "stopped" : "done", to: "mac", address: null, title: parts.join(", "),
    body: names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", "),
    sound: list.some((n) => n.sound), id: list.map((n) => n.id).join(","),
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
