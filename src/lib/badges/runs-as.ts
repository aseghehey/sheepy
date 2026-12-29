// The agent of its own the session runs as (Claude Code's `claude --agent`),
// when it runs as one: "oncall". The chat's header shows it too, where it's
// switched; here it's one more thing the session is.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { agentNamed } from "../agents.js";

export default function runsAs(view: ChatView): BadgeSpec[] {
  const name = view.runsAs?.trim();
  if (!name) return [];
  return [{ id: "runs-as", tone: "accent", icon: "AgentIcon", label: name, title: `Runs as ${agentNamed(view.agent).label}'s ${name} agent`, order: ORDER.who + 2 }];
}
