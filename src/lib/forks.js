// Forks: sessions started from another's conversation, so far or up to a
// message in it. Which session is a fork of which is the record's
// (src-tauri/src/sessions/record.rs: forks), read in sessions_state while
// Sheepy acts. Until release 3 (decision 26) the window also keeps it in
// today's store (src-tauri/src/store.rs: forks), and reads it there while
// Sheepy only watches. A fork's helper says so while it runs
// (`helper.fork`: the parent; `helper.forkAt`: the point), its own id
// coming once it has one (Claude Code: with its first message). Tested in
// test/forks.test.js.
import { sessionOfLog } from "./sessions.js";

const machineOf = (address) => (address?.includes("/") ? address.split("/")[0] : null);
/** Whether `x` is an id: a string with something in it. */
const isId = (x) => typeof x === "string" && x !== "";
/** The sessions in a sessions_state answer: none when it has no list, and only objects. */
const sessionsOfState = (state) => (Array.isArray(state?.sessions) ? state.sessions : []).filter((s) => s && typeof s === "object");

/** A terminal's session id: its helper's, else its log's. */
export function sessionOf(t, logs = {}) {
  return t?.helper?.session ?? sessionOfLog(logs[t?.address]) ?? null;
}

/**
 * The links to keep ({ session, machine, parent, at, agent, cwd, title }):
 * forks whose helpers now know their own id, not kept yet. `records`: what
 * Sheepy remembers of sessions (by id), for the parent's name.
 */
export function newLinks(terms, forks = {}, records = {}) {
  const out = [];
  for (const t of terms ?? []) {
    const h = t?.helper;
    if (!h?.fork || !h.session || h.session === h.fork || forks[h.session]) continue;
    out.push({
      session: h.session,
      machine: machineOf(t.address),
      parent: h.fork,
      at: h.forkAt ?? null,
      agent: h.agent ?? null,
      cwd: t.foreground?.cwd ?? t.cwd ?? null,
      title: records[h.fork]?.title ?? null,
    });
  }
  return out;
}

/**
 * What the record has of each session in `state` (sessions_state), by its
 * conversation id, in the shape of today's records (store.rs sessions):
 * { session, machine, agent, cwd, title, group }. While Sheepy acts, a
 * fork's parent is named and resumed from it. `machine` is null for this
 * computer (the record's ""). A missing or malformed state has none.
 * @returns {Record<string, { session: string, machine: string | null, agent: string | null, cwd: string | null, title: string | null, group: string | null }>}
 */
export function recordsIn(state) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const s of sessionsOfState(state)) {
    if (!isId(s.agent_session_id)) continue;
    out[s.agent_session_id] = { session: s.agent_session_id, machine: s.machine || null, agent: s.agent || null,
      cwd: s.cwd || null, title: s.title || null, group: s.grp || null };
  }
  return out;
}

/**
 * The record's fork links in `state` (sessions_state, as view.rs
 * `sessions` gives them: the record's link, else the fork's label, else its
 * helper's), by the fork's conversation id, in the shape newLinks keeps:
 * { session, machine, parent, at, agent, cwd, title }. One for each session
 * there with an id of its own and another session as its parent
 * (`forked_from`); `title` is the parent's name as the record has it.
 * `machine` is null for this computer. A missing or malformed state has
 * none.
 * @returns {Record<string, { session: string, machine: string | null, parent: string, at: string | null, agent: string | null, cwd: string | null, title: string | null }>}
 */
export function linksOf(state) {
  const known = recordsIn(state);
  /** @type {Record<string, any>} */
  const out = {};
  for (const s of sessionsOfState(state)) {
    const session = s.agent_session_id;
    const parent = s.forked_from;
    if (!isId(session) || !isId(parent) || parent === session) continue;
    out[session] = { session, machine: s.machine || null, parent, at: s.forked_at || null, agent: s.agent || null,
      cwd: s.cwd || null, title: known[parent]?.title ?? null };
  }
  return out;
}

/**
 * What `session` was forked from ({ parent, at, title, machine, cwd, agent }),
 * or null. A fork that has no id of its own yet is known by its helper.
 */
export function forkOf(session, terminal, forks = {}, records = {}) {
  const kept = session ? forks[session] : null;
  if (kept) return { parent: kept.parent, at: kept.at ?? null, title: records[kept.parent]?.title ?? kept.title ?? null,
    machine: kept.machine ?? null, cwd: kept.cwd ?? null, agent: kept.agent ?? null };
  const h = terminal?.helper;
  if (!h?.fork) return null;
  return { parent: h.fork, at: h.forkAt ?? null, title: records[h.fork]?.title ?? null,
    machine: machineOf(terminal.address), cwd: terminal.foreground?.cwd ?? terminal.cwd ?? null, agent: h.agent ?? null };
}

/** The addresses of the terminals running forks: their sidebar rows say so. */
export function forkedAddresses(terms, logs = {}, forks = {}) {
  const out = new Set();
  for (const t of terms ?? []) {
    if (t?.helper?.fork) { out.add(t.address); continue; }
    const s = sessionOf(t, logs);
    if (s && forks[s]) out.add(t.address);
  }
  return out;
}

/**
 * Where a fork's parent is open now (`open`: revive.js' openSessions, by
 * session id): its terminal's address, if it's on the fork's machine.
 */
export function parentAddress(link, open = {}) {
  const o = link ? open[link.parent] : null;
  return o && (o.machine ?? null) === (link.machine ?? null) ? o.address : null;
}

/**
 * Each open fork's parent, where that's open on the fork's machine: fork
 * address → parent address (the sidebar shows a fork under its parent).
 */
export function forkParents(terms, logs = {}, forks = {}, open = {}) {
  const out = new Map();
  for (const t of terms ?? []) {
    const link = forkOf(sessionOf(t, logs), t, forks);
    const p = link ? parentAddress(link, open) : null;
    if (p && p !== t.address) out.set(t.address, p);
  }
  return out;
}

/**
 * A group's sessions in their order, each fork right after its parent (when
 * the parent is in the group) and one level deeper: [{ session, depth }].
 * A fork whose parent is elsewhere stays where it is, at the top level.
 */
export function nestForks(sessions, parents = new Map()) {
  const list = sessions ?? [];
  const here = new Set(list.map((s) => s.address));
  const kids = new Map();
  const roots = [];
  for (const s of list) {
    const p = parents?.get?.(s.address);
    if (p && p !== s.address && here.has(p)) {
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(s);
    } else roots.push(s);
  }
  const out = [];
  const seen = new Set();
  const walk = (s, depth) => {
    if (seen.has(s.address)) return;
    seen.add(s.address);
    out.push({ session: s, depth });
    for (const k of kids.get(s.address) ?? []) walk(k, depth + 1);
  };
  for (const s of roots) walk(s, 0);
  // Forks of each other in a loop (it can't happen, but): still all shown.
  for (const s of list) walk(s, 0);
  return out;
}
