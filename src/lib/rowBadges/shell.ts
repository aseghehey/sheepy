// A shell Sheepy left where it moved a conversation on: the terminal icon.
// Hides in a narrow sidebar.
import { ROW_ORDER, type RowBadgeSpec, type RowView } from "../rowBadges";

export default function shell(row: RowView): RowBadgeSpec[] {
  if (!row.shell || row.closing) return [];
  return [{ id: "shell", tone: "neutral", icon: "TerminalIcon", label: "Shell",
    title: "A shell Sheepy left here when it moved the conversation on: close it once what runs in it is done", order: ROW_ORDER.what + 1, priority: 30 }];
}
