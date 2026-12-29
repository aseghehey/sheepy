// The agent's background tasks (commands and sub-agents it left running), as
// its helper lists them (lib/doing.js): how many still run, each in the
// tooltip, and a button that lists them all with their state.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { runningTasks, taskState, taskText } from "../doing.js";

export default function background(view: ChatView): BadgeSpec[] {
  const tasks = view.doing?.tasks ?? [];
  if (!tasks.length) return [];
  const now = view.now ?? Date.now();
  const running = runningTasks(view.doing).length;
  const label = running ? `${running} in background` : `${tasks.length} background ${tasks.length === 1 ? "task" : "tasks"} done`;
  const title = tasks.map((t: any) => `${taskText(t)}: ${taskState(t, now)}`).join("\n");
  return [{ id: "background", tone: running ? "accent" : "neutral", label, title, busy: running > 0, action: "tasks", order: ORDER.doing + 10, priority: running ? 40 : 10 }];
}
