// Back and forward between the conversations looked at (⌘[ and ⌘], the
// mouse's back and forward buttons, the header's ‹ ›), as in a browser.
// Plain functions over { back, forward }, the targets behind and ahead of
// the open one; tested in test/history.test.js.

/** How many steps back are kept. */
export const HISTORY_MAX = 50;

export const EMPTY_HISTORY = { back: [], forward: [] };

/** What makes two targets the same place: its kind, session and sub-agent. */
export function placeOf(t) {
  if (!t) return "";
  return `${t.kind}:${t.address}${t.kind === "subagent" ? `:${t.id}` : ""}`;
}

/**
 * Going from `current` to `next`: `current` goes behind, and what was ahead
 * is dropped. The same place again changes nothing; `replace` (a session
 * resumed in place of its ended one) swaps the open one without a step.
 */
export function navigate(h, current, next, { replace = false } = {}) {
  if (!next || placeOf(next) === placeOf(current)) return h;
  if (replace || !current) return { back: h.back, forward: [] };
  const back = [...h.back.filter((t) => placeOf(t) !== placeOf(current)), current].slice(-HISTORY_MAX);
  return { back, forward: [] };
}

/** One step back from `current`: { history, target }, or null at the start. */
export function goBack(h, current) {
  if (!h.back.length) return null;
  const target = h.back[h.back.length - 1];
  return { history: { back: h.back.slice(0, -1), forward: current ? [current, ...h.forward] : h.forward }, target };
}

/** One step forward from `current`: { history, target }, or null at the end. */
export function goForward(h, current) {
  if (!h.forward.length) return null;
  const [target, ...rest] = h.forward;
  return { history: { back: current ? [...h.back, current].slice(-HISTORY_MAX) : h.back, forward: rest }, target };
}

/** The history without the sessions at `addresses` (closed), anywhere in it. */
export function forget(h, addresses) {
  const gone = (t) => addresses.includes(t.address);
  return { back: h.back.filter((t) => !gone(t)), forward: h.forward.filter((t) => !gone(t)) };
}

/** The history with a session's address changed (its terminal replaced, same conversation). */
export function moved(h, from, to) {
  const at = (t) => (t.address === from ? { ...t, address: to } : t);
  return { back: h.back.map(at), forward: h.forward.map(at) };
}

