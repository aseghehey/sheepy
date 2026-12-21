// Read and unread sessions, as in a mail app. A session is unread when the
// agent's latest reply hasn't been opened: it finished a turn (or asked
// something) after the person last looked, or the person marked it unread.
// It stays unread until it's opened, whatever its status does meanwhile.
// Plain functions, tested in test/unread.test.js; the window keeps `seen`
// in localStorage.
//
// seen: { [address]: { at: ms, turn?: n, unread?: true } }. `turn` is the
// terminal's turn count (herdr-core's) when it was last looked at.

import { statusOf } from "./sessions.js";

/** Whether a session is unread. A session never seen before isn't (no flood on first run). */
export function isUnread(t, seen) {
  const rec = seen?.[t?.address];
  if (!rec) return false;
  if (rec.unread) return true;
  const s = statusOf(t);
  // Still working on it: not a reply yet.
  if (s === "working") return false;
  // A turn the person hasn't seen, finished (it stays unread when the status
  // later settles from done to idle).
  if (Number.isFinite(rec.turn) && Number.isFinite(t?.turn) && t.turn > rec.turn) return true;
  return (s === "done" || s === "blocked" || s === "error") && Number(t?.status_ms ?? 0) > rec.at;
}

/** Seen now (opened, or marked read), as of each one's turn (`turns`: by address). */
export function markRead(seen, addresses, now = Date.now(), turns = {}) {
  const out = { ...(seen ?? {}) };
  for (const a of [].concat(addresses ?? [])) {
    const turn = turns?.[a];
    out[a] = Number.isFinite(turn) ? { at: now, turn } : { at: now };
  }
  return out;
}

/** Marked unread by the person: stays unread until it's opened or marked read. */
export function markUnread(seen, address, now = Date.now()) {
  return { ...(seen ?? {}), [address]: { at: seen?.[address]?.at ?? now, unread: true } };
}

/**
 * Sessions seen for the first time: one whose agent finished and no one has
 * looked at it yet (herdr-core's "done") starts unread; any other starts
 * read, as of its last change and turn. The list stays small (the newest
 * `keep`).
 */
export function noticeNew(seen, terminals, now = Date.now(), keep = 500) {
  let out = seen ?? {};
  let changed = false;
  for (const t of terminals ?? []) {
    if (!t?.address) continue;
    // Seen before its turns were known (a helper's state is read a moment
    // after its terminal): its turns as they are now are the ones seen, so
    // a later turn makes it unread.
    const had = out[t.address];
    if (had) {
      if (!Number.isFinite(had.turn) && !had.unread && Number.isFinite(t.turn)) {
        if (!changed) { out = { ...out }; changed = true; }
        out[t.address] = { ...had, turn: t.turn };
      }
      continue;
    }
    if (!changed) { out = { ...out }; changed = true; }
    const at = Math.max(Number(t.status_ms ?? 0), 0) || now;
    const fresh = statusOf(t) === "done";
    const rec = { at: fresh ? at - 1 : at };
    if (Number.isFinite(t.turn)) rec.turn = fresh ? t.turn - 1 : t.turn;
    out[t.address] = rec;
  }
  const keys = Object.keys(out);
  if (keys.length > keep) {
    const newest = keys.sort((a, b) => (out[b].at ?? 0) - (out[a].at ?? 0)).slice(0, keep);
    out = Object.fromEntries(newest.map((k) => [k, out[k]]));
    changed = true;
  }
  return changed ? out : seen ?? {};
}

/** How many of `sessions` ([{ terminal }]) are unread. */
export function unreadCount(sessions, seen) {
  return (sessions ?? []).filter((s) => isUnread(s.terminal ?? s, seen)).length;
}

/** Reads `seen` back from storage; anything odd is nothing. */
export function parseSeen(stored) {
  try {
    const v = JSON.parse(stored ?? "null");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, r]) => r && typeof r === "object" && Number.isFinite(r.at)));
  } catch { return {}; }
}
