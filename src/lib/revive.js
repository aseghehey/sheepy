// Sessions that ended without being closed or quit (the machine restarted,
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

/**
 * The memory after seeing what's open now: kept, updated, old ones dropped.
 * `closing`: addresses of sessions being closed, still running for a moment;
 * not remembered again (a close takes seconds, and would be undone).
 */
export function remember(memory, open, now = Date.now(), closing = []) {
  const skip = new Set(closing);
  const out = {};
  for (const [k, v] of Object.entries(memory ?? {})) if (v && now - (v.seen ?? 0) < KEEP_MS) out[k] = v;
  for (const [k, v] of Object.entries(open ?? {})) {
    if (skip.has(v.address)) continue;
    out[k] = { ...(out[k] ?? {}), ...v, title: v.title || out[k]?.title || null };
  }
  return out;
}

const agentTerminal = (t) => {
  if (t?.state !== "live") return false;
  const a = agentOf(t);
  return a === "claude" || a === "codex";
};

/**
 * The sessions that ended on purpose between two looks at the terminals
 * (`before`, `now`): the remembered ones whose agent was running and isn't
 * any more (quit with /exit, ended in its terminal, closed elsewhere) while
 * their machine's herdr-core kept going: another terminal there that was
 * live before still is. When every terminal of a machine goes at once (it
 * or herdr-core restarted, or it can't be reached) nothing is said to have
 * ended: those sessions are the ones to bring back. Their addresses.
 */
export function endedOnPurpose(memory, before, now) {
  const key = (t) => `${t.address}@${t.created_ms ?? ""}`;
  const liveNow = new Set((now ?? []).filter((t) => t?.state === "live").map(key));
  const agentsNow = new Set((now ?? []).filter(agentTerminal).map((t) => t.address));
  const kept = new Set(); // machines ("" here) whose herdr-core kept running
  for (const t of before ?? []) if (t?.state === "live" && liveNow.has(key(t))) kept.add(machineOf(t.address) ?? "");
  const wasAgent = new Set((before ?? []).filter(agentTerminal).map((t) => t.address));
  return Object.values(memory ?? {})
    .filter((v) => v?.address && wasAgent.has(v.address) && !agentsNow.has(v.address) && kept.has(v.machine ?? ""))
    .map((v) => v.address);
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
