// The annotations the person has queued (quotes of the conversation, each
// with a comment), which go with their next message: how many, and a button
// that lists them, to edit or remove one (components/AnnotationsMenu.tsx).
// None, no badge.
import { ORDER, type BadgeSpec, type ChatView } from "../badges";
import { annotationCount } from "../anno.js";

/**
 * 70: above what's about the agent and can wait (context at ease 25,
 * background 40, the default 50), so in a narrow row those shrink and fold
 * into "+N" first, since these are the person's own words about to be sent;
 * below what needs looking at now (context at warn or danger 80, activity
 * 90), which keeps its place before them. No icon: an icon alone is the
 * first thing a short row shrinks a badge to, and the count would go.
 */
export const ANNOTATIONS_PRIORITY = 70;

export default function annotations(view: ChatView): BadgeSpec[] {
  const n = view.annotations ?? 0;
  if (!(n > 0)) return [];
  return [{ id: "annotations", tone: "accent", label: annotationCount(n), action: "annotations",
    title: `${annotationCount(n)} go${n === 1 ? "es" : ""} with your next message. Press to see, edit or remove them.`,
    order: ORDER.context + 10, priority: ANNOTATIONS_PRIORITY }];
}
