// Which agent runs the session: its own icon on a soft tint of its colour,
// and its name. Both are the agent's (agents.json `badge`, its tone from
// lib/agentTones.js), so a new agent brings its own.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { AGENTS, isAgent } from "../agents.js";
import { toneOf } from "../agentTones.js";

export default function agent(view: ChatView): BadgeSpec[] {
  if (!isAgent(view.agent)) return [];
  const id = view.agent as keyof typeof AGENTS;
  const { label, badge } = AGENTS[id];
  return [{ id: "agent", tone: toneOf(id), icon: badge.icon, label, title: `${label} runs this session`, order: ORDER.who }];
}
