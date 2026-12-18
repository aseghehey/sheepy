// What's typed and not sent in a Claude Code terminal (its input box, read
// from the screen), to keep the same as the chat's message box: a terminal
// holds one draft, and a send from the chat waits while it's there. Plain
// functions, tested in test/draft.test.js.

// A rule across the screen; the box's top one may end with the session's
// name ("──── Brie Otter ─").
const RULE = /^─{20,}(?:\s.*)?$/;
const PROMPT = /^❯[ \u00a0]?/;
// Columns of a box row Claude Code doesn't write in: its prompt and margin.
const BOX_MARGIN = 4;
// Characters a terminal draws two columns wide: CJK (Chinese, Japanese,
// Korean), fullwidth forms, most emoji.
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;

/** The columns `text` takes on a terminal's screen. */
function columns(text) {
  let n = 0;
  for (const ch of text) n += WIDE.test(ch) ? 2 : 1;
  return n;
}

/**
 * How a box row goes on from the row above it: "" where the terminal broke
 * a word too long for the row (or wide characters) at its edge, " " where
 * Claude Code moved a word that didn't fit to the next row, else a line
 * break, typed.
 */
function joinOf(above, row, width) {
  if (!above || !row) return "\n";
  const used = columns(above);
  const last = [...above].pop();
  const first = row.trimStart()[0];
  const broken = (used >= width && !/\s/.test(above)) || (used >= width - 1 && WIDE.test(last) && WIDE.test(first));
  if (broken) return "";
  const word = row.trimStart().split(/\s/)[0];
  return used + 1 + columns(word) > width ? " " : "\n";
}

/**
 * The text in Claude Code's input box on this screen: "" when it's empty,
 * null when there's no input box (a menu, a question, another program).
 * Its lines as typed: a row Claude Code wrapped is joined back to the one
 * above; a blank line is kept.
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
  const width = columns(lines[top].trimEnd()) - BOX_MARGIN;
  const rows = lines.slice(top + 1, bottom).map((l, i) => (i === 0 ? l.replace(PROMPT, "") : l.replace(/^ {2}/, "")).replace(/\u00a0/g, " ").trimEnd());
  let text = "";
  rows.forEach((row, i) => {
    const join = i === 0 ? "" : joinOf(rows[i - 1], row, width);
    text += join === "\n" ? `\n${row}` : `${join}${row.trimStart()}`;
  });
  return text.replace(/\n+$/, "");
}

// How many characters, at most, one row of a box takes: a guess on the
// low side, so a long line gets keys enough for every row it wraps to.
const ROW_GUESS = 60;

/**
 * The keys that empty a draft of `text`, on each row it may take: to the
 * row's end (the cursor may be anywhere in it), then Ctrl+U for the row and
 * again for the break before it. More than enough, since one more in an
 * empty box does nothing; whether it worked is seen on the screen after.
 */
export function clearKeys(text) {
  const t = String(text ?? "");
  const rows = t.split("\n").length + Math.ceil(t.length / ROW_GUESS);
  return Array.from({ length: rows }, () => ["ctrl+e", "ctrl+u", "ctrl+u"]).flat();
}

// Keys that leave the text as it is: the cursor moved (Left, Right, Home,
// End, by word), the mouse, the window's focus.
const MOVES = /\x1b\[<[0-9;]*[Mm]|\x1b\[[0-9;]*[CDHFIO]|\x1b\[[145678](?:;[0-9]+)?~|\x1bO[CDHF]|\x1b[bf]|[\x01\x02\x05\x06]/g;
// Keys that take text away, send it (Enter) or only break a line: Delete,
// Option+Backspace, Shift+Enter, Esc, Backspace, Ctrl+C, D, H, K, U, W.
const EDITS = /\x1b\[3(?:;[0-9]+)?~|\x1b[\x7f\b\r]|[\r\x03\x04\b\x0b\x15\x17\x7f\x1b]/g;

/**
 * What typing `data` into a terminal (as xterm sends it) does to its
 * draft: "adds" when it may put text in (typing, a paste, Tab taking a
 * suggestion, Up or Down taking one from history, Ctrl+Y), "edits" when it
 * only takes text away or sends it, null when it only moves the cursor.
 */
export function keyEffect(data) {
  const rest = String(data ?? "").replace(MOVES, "");
  if (!rest) return null;
  return rest.replace(EDITS, "") ? "adds" : "edits";
}

const compact = (text) => [...String(text ?? "").replace(/\s+/g, "")];

/**
 * Whether two drafts are the same text, whatever their spacing: a screen
 * can't show where a line wrapped, or a space that ends one.
 */
export function sameDraft(a, b) {
  return compact(a).join("") === compact(b).join("");
}

/** Whether deleting from `from` could leave `text`: its characters, in order (spacing aside). */
export function leftOf(text, from) {
  const want = compact(text);
  let found = 0;
  for (const ch of compact(from)) if (found < want.length && ch === want[found]) found++;
  return found === want.length;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * `text` as one paste, which Claude Code takes as text, line breaks and
 * all. Markers in the text are taken out: an end marker would end the paste
 * there, and the rest would arrive as keys.
 */
export function bracketedPaste(text) {
  return `${PASTE_START}${String(text).split(PASTE_END).join("").split(PASTE_START).join("")}${PASTE_END}`;
}

/** `step`'s answer, or the reason "took longer than N s" once `ms` have passed without one. */
export function inTime(step, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(`took longer than ${ms / 1000} s`), ms); });
  return Promise.race([step, late]).finally(() => clearTimeout(timer));
}
