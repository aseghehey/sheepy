// What the message box says when empty: short, so it fits the box at any
// width. And when the chat is narrow (beside the file panel, or a small
// window), for its header's words.

/** Below this width (px) the chat is narrow: shorter words in its header and message box. */
export const NARROW_CHAT_PX = 600;

/** Whether a chat this wide is narrow. */
export const isNarrow = (width) => Number.isFinite(width) && width > 0 && width < NARROW_CHAT_PX;

/**
 * The message box's placeholder: a question to answer above, a quiet "…"
 * while the agent works (what that means is `waitingNote`, the box's
 * description), else whom it's to.
 */
export function placeholder({ agentName = "Claude", working = false, blocked = false } = {}) {
  if (blocked) return "Answer above, or type your own";
  if (working) return "…";
  return `Message ${agentName}`;
}

/** What a message typed while the agent works does: told to screen readers (the box's description) and on hover. */
export const waitingNote = (agentName = "Claude") => `${agentName} is working: a message waits until it's ready.`;
