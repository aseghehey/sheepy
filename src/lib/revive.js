// Sessions lost to a restart (their machine's, or herdr-core's) come back;
// sessions closed in Sheepy or ended on purpose don't. Sheepy keeps a record
// of each session (its conversation, where it ran, its name and group) and
// its state in SQLite (src-tauri/src/store.rs), with every change of state
// and why. These plain functions decide the changes; tested in
// test/revive.test.js.
//
// States: open (running), closing (closed in Sheepy, its terminal ending),
// closed, quit (its agent ended while its machine's herdr-core kept
// running), lost (to reopen).
//
// What tells a restart from a session that was ended: the id of the
// herdr-core holder on its machine (the process keeping its terminals
// alive), new each time that process starts, which takes every terminal
// with it. A session open under one holder and missing under the same one
// was ended; missing under another, it was lost.

import { agentOf, sessionOfLog } from "./sessions.js";
import { terminalOfLive } from "./palette.js";

/** How long a session is remembered after it was last seen running. */
export const KEEP_MS = 14 * 24 * 3600 * 1000;

const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : null);

/**
 * The open sessions' conversations: { [session]: { session, machine, agent,
 * address, cwd, title, group, seen } }, from the terminals (a helper's
 * session; a terminal's from its log, `logs` by address, or from
 * discovery, `found` by machine, which also lists Sheepy's own).
 */
export function openSessions(terms, logs = {}, found = {}, now = Date.now()) {
  const out = {};
  for (const t of terms ?? []) {
    if (t?.state !== "live") continue;
    const agent = agentOf(t);
    if (agent !== "claude" && agent !== "codex") continue;
    const machine = machineOf(t.address);
    // A fork before its first message shows the conversation it came from,
    // but isn't that session: kept out until it has its own id.
    if (t.helper?.fork && (!t.helper.session || t.helper.session === t.helper.fork)) continue;
    let session = t.helper?.session ?? sessionOfLog(logs[t.address]);
    if (!session) {
      const mine = (found[machine ?? ""] ?? []).find((s) => s?.session && terminalOfLive({ pid: s.pid, ancestors: s.ancestors ?? [] }, machine, [t]));
      session = mine?.session ?? null;
    }
    if (!session) continue;
    out[session] = {
      session, machine, agent, address: t.address,
      cwd: t.foreground?.cwd ?? t.cwd ?? "",
      title: t.title || null,
      group: t.labels?.["sheepy.group"] || null,
      seen: now,
    };
  }
  return out;
}

/** How long a session has to be missing before it has ended (a moment's
 * gap, like a terminal starting over, isn't). */
export const GRACE_MS = 8000;
/** How often a record's "last seen" is written while it stays open. */
export const SEEN_EVERY_MS = 3600 * 1000;
/** How recent a machine's holder id has to be to go on a new record. */
export const HOLDER_FRESH_MS = 45 * 1000;
/** How long a close may take: one still running after it is open again. */
export const CLOSE_MS = 2 * 60 * 1000;

const key = (m) => m ?? "";
const FIELDS = ["machine", "agent", "address", "cwd", "title", "group", "state", "why", "holder", "seen"];

/**
 * The changes ({ record, from }) for what's open now (`open`, from
 * openSessions): each open session's record made current and open, unless
 * it's being closed (for up to CLOSE_MS). `holders`: { [machine, "" here]: { id, at } }; a
 * session is recorded once its machine's holder is known (read in the last
 * HOLDER_FRESH_MS), and its record takes the holder it runs under: the
 * current one when it starts, or when it's in another terminal, or when the
 * one it ran under has gone (herdr-core started it again under the new
 * one). One still in its terminal whose holder still runs keeps it: after a
 * herdr-core update the holder from before keeps its terminals while new
 * ones start under another, and a session of one that dies later was lost,
 * not quit.
 */
export function observe(records, open, holders = {}, now = Date.now()) {
  const out = [];
  for (const s of Object.values(open ?? {})) {
    const r = records?.[s.session];
    const h = holders[key(s.machine)];
    const holder = h?.id && now - (h.at ?? 0) < HOLDER_FRESH_MS ? h.id : null;
    if (!r && !holder) continue;
    const kept = r?.holder && r.address === s.address && holder && Array.isArray(h.live) && h.live.includes(r.holder);
    const stuck = r?.state === "closing" && now - (r.changed ?? 0) > CLOSE_MS;
    const closing = r?.state === "closing" && r.address === s.address && !stuck;
    const why = stuck ? "its close didn't finish" : closing || r?.state === "open" ? r.why
      : r?.state === "lost" ? "reopened after a restart"
      : r ? "open again" : "started";
    const next = {
      session: s.session, machine: s.machine ?? null, agent: s.agent ?? r?.agent ?? null, address: s.address,
      cwd: s.cwd || r?.cwd || null, title: s.title || r?.title || null, group: s.group ?? null,
      state: closing ? "closing" : "open", why: why ?? null, holder: (kept ? r.holder : holder) ?? r?.holder ?? null,
      seen: r && r.state === (closing ? "closing" : "open") && now - (r.seen ?? 0) < SEEN_EVERY_MS ? r.seen : now,
      changed: r?.changed ?? now,
    };
    if (!r || FIELDS.some((k) => (r[k] ?? null) !== (next[k] ?? null))) out.push({ record: next, from: r?.state ?? null });
  }
  return out;
}

/** Closing these sessions (by their terminals' addresses) in Sheepy. */
export function markClosing(records, addresses) {
  const gone = new Set([].concat(addresses ?? []));
  return Object.values(records ?? {})
    .filter((r) => gone.has(r.address) && r.state !== "closing" && r.state !== "closed")
    .map((r) => ({ record: { ...r, state: "closing", why: "closed in Sheepy" }, from: r.state }));
}

/** Closing these failed: they're open still. */
export function closeFailed(records, addresses, why = "couldn't be closed") {
  const back = new Set([].concat(addresses ?? []));
  return Object.values(records ?? {})
    .filter((r) => back.has(r.address) && r.state === "closing")
    .map((r) => ({ record: { ...r, state: "open", why: String(why).slice(0, 200) }, from: r.state }));
}

/**
 * Since when each session of `machine` has been missing ({ [session]: at },
 * kept from the last look, `before`): open or closing, not open now
 * (`open`), its terminal not running an agent any more (`liveAgents`: the
 * addresses of terminals that do; one whose conversation isn't known yet
 * isn't missing) and not running outside Sheepy (`elsewhere`: discovery's
 * sessions there).
 * @param {Record<string, any>} records
 * @param {string | null} machine
 * @param {{ open?: Record<string, any>, liveAgents?: string[], elsewhere?: string[] }} [seen]
 * @param {Record<string, number>} [before]
 * @param {number} [now]
 * @returns {Record<string, number>}
 */
export function missing(records, machine, { open = {}, liveAgents = [], elsewhere = [] } = {}, before = {}, now = Date.now()) {
  const live = new Set(liveAgents);
  const away = new Set(elsewhere);
  /** @type {Record<string, number>} */
  const out = {};
  for (const r of Object.values(records ?? {})) {
    if (key(r.machine) !== key(machine) || (r.state !== "open" && r.state !== "closing")) continue;
    if (open[r.session] || away.has(r.session) || (r.address && live.has(r.address))) continue;
    out[r.session] = before[r.session] ?? now;
  }
  return out;
}

/** Whether `machine`'s holder has to be read again to settle what's missing. */
export function holderStale(since, holder, now = Date.now()) {
  return Object.values(since ?? {}).some((at) => now - at >= GRACE_MS && (holder?.at ?? 0) <= at + GRACE_MS);
}

/**
 * What became of the missing sessions of `machine` (`since`, from
 * missing()) that have been missing GRACE_MS: one being closed is closed;
 * one open, once the machine's holder (`holder`: { id, live, at }) was read
 * after that, quit if the holder it ran under is still running (the current
 * one, or one of `live`: a herdr-core update keeps the holder from before);
 * under another holder (or none known: remembered from before Sheepy kept
 * holders) it was lost.
 */
export function settle(records, machine, since, holder, now = Date.now()) {
  const out = [];
  for (const [session, at] of Object.entries(since ?? {})) {
    const r = records?.[session];
    if (!r || key(r.machine) !== key(machine) || now - at < GRACE_MS) continue;
    if (r.state === "closing") out.push({ record: { ...r, state: "closed", why: "closed in Sheepy" }, from: r.state });
    else if (r.state === "open" && holder?.id && (holder.at ?? 0) > at + GRACE_MS) {
      const quit = Boolean(r.holder) && (r.holder === holder.id || (Array.isArray(holder.live) && holder.live.includes(r.holder)));
      const why = quit ? "its agent ended while herdr-core kept running"
        : r.holder ? "herdr-core or its machine restarted" : "ended before Sheepy kept herdr-core's id";
      out.push({ record: { ...r, state: quit ? "quit" : "lost", why }, from: r.state });
    }
  }
  return out;
}

/**
 * The sessions to reopen on `machine` (null: this computer): lost, seen in
 * the last KEEP_MS, not tried already (`tried`: sessions) and not running
 * outside Sheepy (`elsewhere`: discovery's sessions there).
 * @param {Record<string, any>} records
 * @param {string | null} machine
 * @param {{ tried?: string[], elsewhere?: string[] }} [skip]
 * @param {number} [now]
 */
export function toReopen(records, machine, { tried = [], elsewhere = [] } = {}, now = Date.now()) {
  const skip = new Set([...tried, ...elsewhere]);
  return Object.values(records ?? {}).filter((r) => r.state === "lost" && key(r.machine) === key(machine)
    && !skip.has(r.session) && now - (r.seen ?? 0) < KEEP_MS);
}

/**
 * Records for what Sheepy remembered before it kept them in SQLite (the
 * window's "open.sessions"): open, their holder not known.
 */
export function fromMemory(memory, now = Date.now()) {
  return Object.values(memory ?? {})
    .filter((v) => v && typeof v.session === "string" && v.session && now - (v.seen ?? 0) < KEEP_MS)
    .map((v) => ({
      record: {
        session: v.session, machine: v.machine ?? null, agent: v.agent ?? null, address: v.address ?? null,
        cwd: v.cwd || null, title: v.title || null, group: v.group || null,
        state: "open", why: "remembered from before", holder: null, seen: v.seen ?? now, changed: now,
      },
      from: null,
    }));
}

/** The records ({ [session]: record }) after the changes. */
export function applied(records, changes, now = Date.now()) {
  if (!changes?.length) return records;
  const out = { ...(records ?? {}) };
  for (const { record, from } of changes) out[record.session] = { ...record, changed: from !== record.state ? now : record.changed };
  return out;
}

/** The record of the session last in a terminal (by its address). */
export const recordAt = (records, address) => Object.values(records ?? {}).find((r) => r.address === address) ?? null;
