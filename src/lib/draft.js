// What's typed and not sent in a Claude Code terminal (its input box, read
// from the screen), to bring into the chat's message box: a terminal holds
// one draft, and a send from the chat waits while it's there. Plain
// functions, tested in test/draft.test.js.

// A rule across the screen; the box's top one may end with the session's
// name ("──── Brie Otter ─").
const RULE = /^─{20,}(?:\s.*)?$/;
const PROMPT = /^❯[ \u00a0]?/;

/**
 * The text in Claude Code's input box on this screen: "" when it's empty,
 * null when there's no input box (a menu, a question, another program).
 * Its lines as typed: a line Claude Code wrapped (the next word wouldn't
 * fit) is joined back with a space; a blank line is kept.
 */
export function terminalDraft(screen) {
  const lines = String(screen ?? "").replace(/\r/g, "").split("\n");
  // The box: the last two rules on the screen, the prompt right under the first.
  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (RULE.test(lines[i])) { bottom = i; break; }
  if (bottom < 1) return null;
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) if (RULE.test(lines[i])) { top = i; break; }
  if (top < 0 || !PROMPT.test(lines[top + 1] ?? "")) return null;
  // Where Claude Code wraps: the box less its prompt and a margin.
  const width = lines[top].trimEnd().length - 4;
  const rows = lines.slice(top + 1, bottom).map((l, i) => (i === 0 ? l.replace(PROMPT, "") : l.replace(/^ {2}/, "")).replace(/\u00a0/g, " ").trimEnd());
  const out = [];
  for (const row of rows) {
    const prev = out.length ? out[out.length - 1] : null;
    const word = row.trimStart().split(/\s/)[0] ?? "";
    const wrapped = prev && row && word && prev.length + 1 + word.length > width;
    if (wrapped) out[out.length - 1] = `${prev} ${row.trimStart()}`;
    else out.push(row);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join("\n");
}

/**
 * The keys that empty a draft of `text`: Ctrl+U takes a line, then the
 * break before it. More than enough (a wrapped line may take two), since
 * one more in an empty box does nothing.
 */
export function clearKeys(text) {
  const t = String(text ?? "");
  const lines = t.split("\n").length + Math.ceil(t.length / 60);
  return Array(lines * 2 + 1).fill("ctrl+u");
}

/**
 * What a key typed into a terminal (xterm's data) does to its draft: "sent"
 * (Enter, or Ctrl+C, which empties it), "edited" (text, Backspace, a
 * paste), or null (arrows, the mouse: nothing to the draft).
 */
export function draftKey(data) {
  if (data === "\r" || data === "\x03") return "sent";
  if (data === "\x7f" || data === "\b" || data === "\x15" || data === "\x17") return "edited";
  const text = data.replace(/\x1b\[<?[0-9;]*[A-Za-z~]/g, "").replace(/\x1b./g, "");
  return /[^\x00-\x1f\x7f]/.test(text) ? "edited" : null;
}
