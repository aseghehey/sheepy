/**
 * How near its end, in pixels, the conversation counts as at its end (the
 * list's `atBottomThreshold` too): four lines of its text (14px × 1.45 ≈
 * 20px each), so a last line half under the dock still counts.
 */
export const AT_END = 80;

/**
 * Runs `change`, which resizes what's in `scroller` (the room kept under the
 * last message for the dock), and, when the scroller was at its end before,
 * scrolls it back there: a conversation being followed stays followed as
 * the dock grows, and its last message stays in view. One scrolled back to
 * read is left where it is.
 */
export function keepEnd(scroller: HTMLElement | null, change: () => void): void {
  const atEnd = scroller != null && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_END;
  change();
  if (atEnd) scroller.scrollTop = scroller.scrollHeight;
}
