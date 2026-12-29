// While the agent works: what it's doing now, for how long, with a spinner.
// From its helper (lib/doing.js): the step it's on (the latest of those that
// run), and once it has said nothing for longer than it would while still
// running, that it may be stuck (a button that stops it). Else what
// herdr-core's status says, or "Working…".
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { clock, currentStep, fullText, quietness, stepText } from "../doing.js";

export default function activity(view: ChatView): BadgeSpec[] {
  if (view.state !== "working") return [];
  const now = view.now ?? Date.now();
  const name = view.agentName ?? "The agent";
  const quiet = quietness(view.doing, now, view.agent ?? "claude");
  if (quiet?.stuck) {
    return [{ id: "activity", tone: "danger", label: `May be stuck · quiet ${clock(quiet.for)}`, order: ORDER.doing, priority: 90, action: "stop",
      title: `${name} has said nothing for ${clock(quiet.for)}, longer than it would while still working: it may be stuck. Press to stop it.` }];
  }
  const step = currentStep(view.doing);
  if (step) {
    const others = (view.doing?.steps.length ?? 1) - 1;
    const label = `${stepText(step)}${others ? ` +${others}` : ""} · ${clock(now - step.since)}`;
    const all = (view.doing?.steps ?? []).map((s: any) => `${fullText(s)}: ${clock(now - s.since)}`).join("\n");
    return [{ id: "activity", tone: "warn", label, title: `${name} is running:\n${all}`, busy: true, order: ORDER.doing, priority: 90 }];
  }
  const label = view.activity?.trim() || "Working…";
  return [{ id: "activity", tone: "warn", label, title: label === "Working…" ? `${name} is working` : `${name} is working: ${label}`, busy: true, order: ORDER.doing, priority: 90 }];
}
