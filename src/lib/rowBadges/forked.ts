// A fork of another conversation: the fork icon (the chat header's Fork
// button's). Hides in a narrow sidebar.
import { ROW_ORDER, type RowBadgeSpec, type RowView } from "../rowBadges";

export default function forked(row: RowView): RowBadgeSpec[] {
  if (!row.forked || row.closing) return [];
  return [{ id: "forked", tone: "neutral", icon: "ForkIcon", label: "Forked", title: "A fork of another conversation", order: ROW_ORDER.what, priority: 40 }];
}
