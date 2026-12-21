// What's typed and not sent in a Claude Code terminal (its input box, read
// from the screen), to show in a note over the chat's message box. Plain
// functions, tested in test/draft.test.js.

// A rule across the screen; the box's top one may end with the session's
// name ("──── Brie Otter ─").
const RULE = /^─{20,}(?:\s.*)?$/;
const PROMPT = /^❯[ \u00a0]?/;
// Columns of a box row Claude Code doesn't write in: its prompt and margin.
const BOX_MARGIN = 4;
// Characters a terminal draws two columns wide (Unicode's East Asian Width
// "W" and "F"): CJK (Chinese, Japanese, Korean), fullwidth forms, emoji, and
// the symbols among U+2300-2BFF drawn as emoji (⌚, ⚡, ✅, ❌, ⭐).
const WIDE = new RegExp("[" + [
  "\u1100-\u115f", "\u231a\u231b\u2329\u232a\u23e9-\u23ec\u23f0\u23f3\u25fd\u25fe\u2614\u2615\u2648-\u2653\u267f\u2693",
  "\u26a1\u26aa\u26ab\u26bd\u26be\u26c4\u26c5\u26ce\u26d4\u26ea\u26f2\u26f3\u26f5\u26fa\u26fd\u2705\u270a\u270b\u2728",
  "\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b\u2b1c\u2b50\u2b55",
  "\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff",
  "\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6",
  "\u{1f004}\u{1f0cf}\u{1f18e}\u{1f191}-\u{1f19a}\u{1f200}-\u{1f251}\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}",
  "\u{1f7e0}-\u{1f7eb}\u{1f90c}-\u{1f9ff}\u{1fa70}-\u{1faff}\u{20000}-\u{3fffd}",
].join("") + "]", "u");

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

// Keys that may put text in without typing it: Tab (a suggestion), Ctrl+Y
// (what Ctrl+K took), Ctrl+V (a picture), Up and Down (from history).
const ADDS = /\t|\x19|\x16|\x1b\[[AB]|\x1bO[AB]/;
// Keys that take text away, send it (Enter) or only break a line: Delete,
// Option+Backspace, Shift+Enter, Esc, Backspace, Ctrl+C, D, H, K, U, W.
const EDITS = /\x1b\[3(?:;[0-9]+)?~|\x1b[\x7f\b\r]|^\x1b+$|[\r\x03\x04\b\x0b\x15\x17\x7f]/;

/**
 * What typing `data` into a terminal (as xterm sends it) does to its
 * draft: "adds" when it may put text in (typing, a paste, or a key in
 * ADDS), "edits" when it only takes text away or sends it, null for
 * anything else: the cursor moved, a key that puts in no text (Shift+Tab,
 * Ctrl+O), the mouse, or the terminal's own replies.
 */
export function keyEffect(data) {
  const keys = String(data ?? "");
  if (typedText(keys) || ADDS.test(keys)) return "adds";
  return EDITS.test(keys) ? "edits" : null;
}

const compact = (text) => [...String(text ?? "").replace(/\s+/g, "")];

/** The characters typing `data` (as xterm sends it) puts in: its escape sequences and control keys left out. */
export function typedText(data) {
  return String(data ?? "")
    .replace(/\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-9;<?]*[ -/]*[@-~]|\x1bO.|\x1b./g, "")
    .replace(/[\x00-\x1f\x7f]/g, "");
}

/** How many characters of a draft a note shows. */
const PREVIEW_CHARS = 80;
/** How many combining marks a character keeps: more only stack up. */
const MAX_MARKS = 3;
const TOO_MANY_MARKS = new RegExp(`(\\p{M}{${MAX_MARKS}})\\p{M}+`, "gu");
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Whether `text` is Claude Code's placeholder in an empty input box ('Try "refactor <filepath>"'). */
export function isPlaceholder(text) {
  return /^Try "[^"\n]*"$/.test(String(text ?? "").trim());
}

/**
 * `draft` as a note shows it: its first line with text, as plain text (no
 * control or format characters, which are invisible or reorder the text,
 * no escape sequences, at most MAX_MARKS marks on a character), at most
 * PREVIEW_CHARS characters as a person sees them, and "…" when there's more.
 */
export function draftPreview(draft) {
  const lines = String(draft ?? "").split("\n")
    .map((line) => typedText(line.replace(/\p{Cf}/gu, "").replace(/\s+/g, " ")).replace(/[\x80-\x9f]/g, "").replace(TOO_MANY_MARKS, "$1").trim())
    .filter(Boolean);
  const first = [...characters.segment(lines[0] ?? "")].map((c) => c.segment);
  const cut = first.length > PREVIEW_CHARS || lines.length > 1;
  return first.slice(0, PREVIEW_CHARS).join("").trimEnd() + (cut ? "…" : "");
}

/** Whether deleting from `from` could leave `text`: its characters, in order (spacing aside). */
export function leftOf(text, from) {
  const want = compact(text);
  let found = 0;
  for (const ch of compact(from)) if (found < want.length && ch === want[found]) found++;
  return found === want.length;
}

/** `step`'s answer, or the reason "took longer than N s" once `ms` have passed without one. */
export function inTime(step, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(`took longer than ${ms / 1000} s`), ms); });
  return Promise.race([step, late]).finally(() => clearTimeout(timer));
}
