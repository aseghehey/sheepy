// The model it runs on, by its short name, and its effort when it has one:
// "Opus 5.5 · high", "fast-model". Neutral. Pressed, it opens the model and
// effort picker, where the chat can change them (`pick-model`). Its icon,
// a chip, is what's left of it where the row is too narrow for its words.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { NO_EFFORT, modelName } from "../models.js";

export default function model(view: ChatView): BadgeSpec[] {
  const name = modelName(view.model);
  if (!name) return [];
  const none = Array.isArray(view.efforts) && view.efforts.length === 0;
  const effort = none ? null : view.effort?.trim() || null;
  const about = [`Model: ${view.model}`, effort ? `Effort: ${effort}` : none ? NO_EFFORT : null, view.pickModel ? "Click to change" : null];
  return [{
    id: "model", tone: "neutral", icon: "ModelIcon", label: effort ? `${name} · ${effort}` : name, title: about.filter(Boolean).join("\n"),
    ...(view.pickModel ? { action: "pick-model" } : {}), order: ORDER.who + 1, priority: 35,
  }];
}
