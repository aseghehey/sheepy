// Which agent the session is: its own icon (agents.json `badge`), in its
// colour (lib/agentTones.js), its name on hover. First after the title, and
// the last to go as the sidebar narrows. Never the agent of its own a
// Claude Code session runs as: that's the chat's to say.
import { ROW_ORDER, type RowBadgeSpec, type RowView } from "../rowBadges";
import { AGENTS, isAgent } from "../agents.js";
import { toneOf } from "../agentTones.js";

export default function agent(row: RowView): RowBadgeSpec[] {
  if (!isAgent(row.agent)) return [];
  const id = row.agent as keyof typeof AGENTS;
  const { label, badge } = AGENTS[id];
  if (!badge?.icon) return [];
  return [{ id: "agent", tone: toneOf(id), icon: badge.icon, label, order: ROW_ORDER.who, priority: 80 }];
}
