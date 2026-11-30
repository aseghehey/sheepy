// Read and unread sessions, as in a mail app. A session is unread when the
// agent finished a turn (or asked something) after the person last looked
// at it, or when the person marked it unread. Plain functions, tested in
// test/unread.test.js; the window keeps `seen` in localStorage.
//
// seen: { [address]: { at: ms, unread?: true } }

import { statusOf } from "./sessions.js";

/** Whether a session is unread. A session never seen before isn't (no flood on first run). */
export function isUnread(t, seen) {
  const rec = seen?.[t?.address];
  if (!rec) return false;
  if (rec.unread) return true;
  const s = statusOf(t);
  return (s === "done" || s === "blocked") && Number(t?.status_ms ?? 0) > rec.at;
}

/** Seen now (opened, or marked read). */
export function markRead(seen, addresses, now = Date.now()) {
  const out = { ...(seen ?? {}) };
  for (const a of [].concat(addresses ?? [])) out[a] = { at: now };
  return out;
}

/** Marked unread by the person: stays unread until it's opened or marked read. */
export function markUnread(seen, address, now = Date.now()) {
  return { ...(seen ?? {}), [address]: { at: seen?.[address]?.at ?? now, unread: true } };
}

/**
 * Sessions seen for the first time start as read, as of their last change;
 * the list stays small (the newest `keep`).
 */
export function noticeNew(seen, terminals, now = Date.now(), keep = 500) {
  let out = seen ?? {};
  let changed = false;
  for (const t of terminals ?? []) {
    if (!t?.address || out[t.address]) continue;
    if (!changed) { out = { ...out }; changed = true; }
    out[t.address] = { at: Math.max(Number(t.status_ms ?? 0), 0) || now };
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
