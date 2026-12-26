// Sessions running outside Sheepy ("elsewhere"): what a machine's discovery
// found, less the ones in Sheepy's own terminals. Plain functions, tested in
// test/elsewhere.test.js.

import { terminalOfLive } from "./palette.js";
import { AGENTS } from "./sessions.js";

/**
 * The sessions to list for `machine` (null: this computer) from its
 * discovery answer: not in one of Sheepy's terminals, with a conversation to
 * show (a log), the busy ones first, then by name. Each gets a `label` (its
 * title, else its folder's name, else its agent's: never its process id) and
 * an `address` of its own. `duplicate`: the same conversation also runs in
 * one of Sheepy's terminals (two copies writing one conversation; the
 * agent may lock it to one of them).
 */
export function elsewhere(found, machine, terminals) {
  const out = [];
  const mine = (s) => terminalOfLive({ pid: s.pid, ancestors: s.ancestors ?? [] }, machine, terminals);
  const inSheepy = new Set((found ?? []).filter((s) => s && s.session && Number.isFinite(s.pid) && mine(s)).map((s) => s.session));
  for (const s of found ?? []) {
    if (!s || !s.log || !Number.isFinite(s.pid)) continue;
    if (mine(s)) continue;
    out.push({
      ...s,
      machine: machine ?? null,
      label: s.title || baseOf(s.cwd) || AGENTS[s.agent]?.label || "Session",
      address: `elsewhere:${machine ?? "local"}:${s.pid}`,
      busy: s.status === "busy" || s.status === "waiting",
      duplicate: Boolean(s.session && inSheepy.has(s.session)),
    });
  }
  return out.sort((a, b) => Number(b.duplicate) - Number(a.duplicate) || Number(b.busy) - Number(a.busy) || a.label.localeCompare(b.label));
}

const baseOf = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";

/** The target that opens one read-only in the conversation pane. */
export function elsewhereTarget(s) {
  return {
    kind: "external", address: s.address, machine: s.machine, pid: s.pid, file: s.log, agent: s.agent,
    title: s.label, app: s.app ?? null, cwd: s.cwd ?? "", session: s.session ?? "", duplicate: Boolean(s.duplicate),
    status: s.status ?? null,
  };
}

/**
 * Why session `s` can't be moved to the chat yet, as the agent's own record
 * says (Claude Code's `status`), or the machine's latest look (`gone`: not
 * in it), or null: only while it's idle (decision 7).
 * Sheepy checks again before it ends anything (lib.rs `can_take_over`).
 */
export function notYet(s) {
  if (s?.status === "busy") return "It's working there: move it to the chat once it's idle.";
  if (s?.status === "waiting") return "It's waiting for an answer there: answer it, then move it to the chat.";
  if (s?.status === "gone") return "It isn't running there as it was any more: it ended, or started again. Look for it in the sidebar.";
  return null;
}
