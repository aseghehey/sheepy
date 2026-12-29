// The model it runs on, by its short name, and its effort when it has one:
// "Opus 5.5 · high", "fast-model". Neutral. Pressed, it opens the model and
// effort picker, where the chat can change them (`pick-model`). Its icon,
// a chip, is what's left of it where the row is too narrow for its words.
// Before its model is known (Claude Code says it with its first turn's
// init), a chat that can pick one has it all the same, as its agent's
// default ("Claude's default", as New session says it); one that can't has
// none till it's known.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { NO_EFFORT, defaultModelLabel, modelName } from "../models.js";
import { agentNamed } from "../agents.js";

export default function model(view: ChatView): BadgeSpec[] {
  const known = modelName(view.model);
  if (!known && !view.pickModel) return [];
  const name = known ?? defaultModelLabel(view.agent);
  const none = Array.isArray(view.efforts) && view.efforts.length === 0;
  const effort = none ? null : view.effort?.trim() || null;
  const about = [known ? `Model: ${view.model}` : `Model: ${name}, which ${agentNamed(view.agent).label} says with its first reply`, effort ? `Effort: ${effort}` : none ? NO_EFFORT : null, view.pickModel ? "Click to change" : null];
  return [{
    id: "model", tone: "neutral", icon: "ModelIcon", label: effort ? `${name} · ${effort}` : name, title: about.filter(Boolean).join("\n"),
    ...(view.pickModel ? { action: "pick-model" } : {}), order: ORDER.who + 1, priority: 35,
  }];
}
