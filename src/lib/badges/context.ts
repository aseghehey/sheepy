// How full the session's context is: the share of its window, the tokens in
// the tooltip, warn once it's within one compaction buffer of where the agent
// compacts, danger once it's there (lib/doing.js contextLevel).
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { contextLevel, tokens } from "../doing.js";

const TONES: Record<string, string> = { ok: "neutral", high: "warn", full: "danger" };
const n = (x: number) => x.toLocaleString("en-US");

export default function context(view: ChatView): BadgeSpec[] {
  const c = contextLevel(view.usage, view.agent ?? "claude");
  if (!c) return [];
  const name = view.agentName ?? "The agent";
  const label = c.pct != null ? `${c.pct}% context` : `${tokens(c.used)} tokens`;
  const lines = [c.used == null ? `${c.pct}% of its context used` : c.max ? `${n(c.used)} of ${n(c.max)} tokens of context used (${c.pct}%)` : `${n(c.used)} tokens of context used`];
  if (c.threshold != null && c.max) {
    lines.push(c.level === "full" ? `${name} compacts the conversation now: it's past ${n(c.threshold)}`
      : `${name} compacts the conversation at ${n(c.threshold)} (${Math.round((100 * c.threshold) / c.max)}%)`);
  }
  return [{ id: "context", tone: TONES[c.level], label, title: lines.join("\n"), order: ORDER.context, priority: c.level === "ok" ? 25 : 80 }];
}
