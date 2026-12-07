// Sessions that ended without being closed (the machine restarted,
// herdr-core did) come back: Sheepy remembers each open session's
// conversation, where it ran and its name and group, and reopens the ones
// no longer running anywhere. Plain functions, tested in test/revive.test.js;
// the window keeps the memory in localStorage.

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

/** The memory after seeing what's open now: kept, updated, old ones dropped. */
export function remember(memory, open, now = Date.now()) {
  const out = {};
  for (const [k, v] of Object.entries(memory ?? {})) if (v && now - (v.seen ?? 0) < KEEP_MS) out[k] = v;
  for (const [k, v] of Object.entries(open ?? {})) out[k] = { ...(out[k] ?? {}), ...v, title: v.title || out[k]?.title || null };
  return out;
}

/** The memory without sessions the person closed (by their addresses). */
export function forget(memory, addresses) {
  const gone = new Set([].concat(addresses ?? []));
  return Object.fromEntries(Object.entries(memory ?? {}).filter(([, v]) => !gone.has(v.address)));
}

/**
 * The sessions to reopen on `machine` (null: this computer): remembered,
 * not open now in Sheepy (`open`) and not running anywhere else there
 * (`elsewhereSessions`: the sessions discovery found).
 */
export function toReopen(memory, open, machine, elsewhereSessions = []) {
  const running = new Set([...Object.keys(open ?? {}), ...elsewhereSessions]);
  return Object.values(memory ?? {}).filter((v) => (v.machine ?? null) === (machine ?? null) && !running.has(v.session));
}
