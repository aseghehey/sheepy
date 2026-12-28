// While the agent works: a busy badge with what it's doing, when known.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";

export default function working(view: ChatView): BadgeSpec[] {
  if (view.state !== "working") return [];
  const label = view.activity?.trim() || "Working…";
  return [{ id: "working", tone: "warn", label, title: label === "Working…" ? "The agent is working" : `The agent is working: ${label}`, busy: true, order: ORDER.doing }];
}
