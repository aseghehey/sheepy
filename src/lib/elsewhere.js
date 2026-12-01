// Sessions running outside Sheepy ("elsewhere"): what a machine's discovery
// found, less the ones in Sheepy's own terminals. Plain functions, tested in
// test/elsewhere.test.js.

import { terminalOfLive } from "./palette.js";

/**
 * The sessions to list for `machine` (null: this computer) from its
 * discovery answer: not in one of Sheepy's terminals, with a conversation to
 * show (a log), the busy ones first, then by name. Each gets a `label` and
 * an `address` of its own.
 */
export function elsewhere(found, machine, terminals) {
  const out = [];
  for (const s of found ?? []) {
    if (!s || !s.log || !Number.isFinite(s.pid)) continue;
    if (terminalOfLive({ pid: s.pid, ancestors: s.ancestors ?? [] }, machine, terminals)) continue;
    out.push({
      ...s,
      machine: machine ?? null,
      label: s.title || baseOf(s.cwd) || `${s.agent} ${s.pid}`,
      address: `elsewhere:${machine ?? "local"}:${s.pid}`,
      busy: s.status === "busy" || s.status === "waiting",
    });
  }
  return out.sort((a, b) => Number(b.busy) - Number(a.busy) || a.label.localeCompare(b.label));
}

const baseOf = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";

/** The target that opens one read-only in the conversation pane. */
export function elsewhereTarget(s) {
  return {
    kind: "external", address: s.address, machine: s.machine, pid: s.pid, file: s.log, agent: s.agent,
    title: s.label, app: s.app ?? null, cwd: s.cwd ?? "", session: s.session ?? "",
  };
}
