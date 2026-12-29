// The agent of its own the session runs as (Claude Code's `claude --agent`),
// when it runs as one: "oncall". The chat's header shows it too; pressed,
// either opens the list to switch to another (`switch-agent`), where the
// chat can switch. Kept whole long as the row narrows: it's who you're
// messaging.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { agentNamed } from "../agents.js";

export default function runsAs(view: ChatView): BadgeSpec[] {
  const name = view.runsAs?.trim();
  if (!name) return [];
  const about = `Runs as ${agentNamed(view.agent).label}'s ${name} agent`;
  return [{
    id: "runs-as", tone: "accent", icon: "AgentIcon", label: name, title: view.switchAgent ? `${about}: switch to another` : about,
    ...(view.switchAgent ? { action: "switch-agent" } : {}), order: ORDER.who + 2, priority: 85,
  }];
}
