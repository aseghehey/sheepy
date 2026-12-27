// What the window's own decider (src/lib/revive.js, as src/App.tsx runs it
// in a release, where the window decides: decision 28) makes of what it
// was given while herdr-core was updated: real-update.sh's trace, written
// by src-tauri/src/sessions/real_update.rs, one look a second at the
// terminals herdr-core's feed gave, each machine's helpers' states and
// holder, and each machine's reach. It must find every chat open, none
// ended, quit or lost, and reopen nothing.
//
//   node scripts/legacy-decider-replay.mjs trace.json
//
// Tested in test/legacy-decider-replay.test.js.

import { readFileSync } from "node:fs";
import { agentOf } from "../src/lib/sessions.js";
import { withHelperStates } from "../src/lib/helper.js";
import { openSessions, observe, missing, settle, toReopen, applied } from "../src/lib/revive.js";
import { updatingNow } from "../src/lib/reconciler.js";

/** herdr_holder's answer as the window takes it (src/lib/core.ts). */
export function holderOf(h) {
  if (typeof h === "string") return { id: h, live: [h] };
  return h?.id ? { id: h.id, live: Array.isArray(h.live) ? h.live : [h.id] } : null;
}

/**
 * The window's decider over `trace` ({ machines, looks }), as App.tsx's
 * effects run it at each look: the records' changes it made (each with
 * when), the sessions it would reopen, and the records after. `holdOff`
 * false: as if it didn't hold off while herdr-core is updated (decision
 * 28), to see what that would have done.
 */
export function replay(trace, { holdOff = true } = {}) {
  let records = {};
  const holders = {};
  const since = {};
  const changes = [];
  const reopened = [];
  const machines = (trace.machines ?? [""]).map((m) => m || null);
  const found = Object.fromEntries(machines.map((m) => [m ?? "", []]));
  for (const look of trace.looks ?? []) {
    const now = look.at;
    const commit = (list) => {
      for (const c of list) changes.push({ at: now, session: c.record.session, from: c.from, to: c.record.state, why: c.record.why });
      records = applied(records, list, now);
    };
    const terms = withHelperStates(look.terminals ?? [], look.helpers ?? {});
    for (const [m, h] of Object.entries(look.holders ?? {})) {
      const held = holderOf(h);
      if (held) holders[m] = { ...held, at: now };
    }
    const reach = holdOff ? look.reach ?? {} : {};
    const open = openSessions(terms, {}, found, now);
    commit(observe(records, open, holders, now));
    const liveAgents = terms.filter((t) => t.state === "live" && (agentOf(t) === "claude" || agentOf(t) === "codex")).map((t) => t.address);
    for (const m of machines) {
      const key = m ?? "";
      if (updatingNow(reach, m)) { delete since[key]; continue; }
      const gone = missing(records, m, { open, liveAgents, elsewhere: [] }, since[key], now);
      since[key] = gone;
      if (Object.keys(gone).length) commit(settle(records, m, gone, holders[key], now));
    }
    for (const m of machines) {
      if (updatingNow(reach, m)) continue;
      const list = toReopen(records, m, { tried: reopened.map((r) => r.session) }, now);
      for (const r of list) reopened.push({ at: now, session: r.session, machine: m });
    }
  }
  return { changes, reopened, records };
}

/** What's wrong in a replay of `trace`: [] when every chat stayed open. */
export function wrong(trace, result = replay(trace)) {
  const out = [];
  for (const c of result.changes) if (c.to !== "open") out.push(`${c.session}: ${c.from ?? "new"} -> ${c.to} (${c.why}) at ${c.at}`);
  for (const r of result.reopened) out.push(`${r.session} reopened on ${r.machine ?? "this computer"} at ${r.at}`);
  for (const id of trace.chats ?? []) {
    if (result.records[id]?.state !== "open") out.push(`${id} isn't open: ${JSON.stringify(result.records[id] ?? null)}`);
  }
  if (!(trace.looks ?? []).length) out.push("nothing was traced");
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const trace = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const updating = (trace.looks ?? []).filter((l) => Object.values(l.reach ?? {}).some((r) => r?.now === "updating")).length;
  const bad = wrong(trace);
  const without = replay(trace, { holdOff: false });
  console.log(`the window's decider, over ${trace.looks.length} looks (${updating} while herdr-core was updated): ` +
    `${bad.length ? "wrong" : "every chat open, none ended or lost, nothing reopened"}; ` +
    `without holding off it would have made ${without.changes.filter((c) => c.to !== "open").length} other changes and reopened ${without.reopened.length}`);
  if (bad.length) {
    console.error(bad.join("\n"));
    process.exit(1);
  }
}
