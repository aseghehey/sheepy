// Markdown shortcuts for the message box, as edits to its text: each takes
// the text and its selection and gives { from, to, insert, start, end }
// (replace from..to with insert, then select start..end), or null when it
// doesn't apply and the key does what it usually does. Plain functions,
// tested in test/editing.test.js.

// A list item's start: its indent, its marker ("-", "*", "+", "1." "1)"),
// the space after, and a task's box ("[ ] ", "[x] ").
const ITEM = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/;

const lineAt = (text, pos) => {
  const start = text.lastIndexOf("\n", pos - 1) + 1;
  const nl = text.indexOf("\n", pos);
  return { start, end: nl < 0 ? text.length : nl };
};

/**
 * Shift+Enter on a list item: the next item (the next number, a fresh task
 * box); on an empty one, the end of the list (the marker goes).
 */
export function continueList(text, pos) {
  const { start, end } = lineAt(text, pos);
  const line = text.slice(start, end);
  const m = ITEM.exec(line);
  if (!m || pos < start + m[0].length) return null;
  if (!line.slice(m[0].length).trim()) return { from: start, to: end, insert: "", start, end: start };
  const [, indent, marker, gap, box] = m;
  const num = /^(\d+)([.)])$/.exec(marker);
  const next = num ? `${Number(num[1]) + 1}${num[2]}` : marker;
  const insert = `\n${indent}${next}${gap}${box ? "[ ] " : ""}`;
  return { from: pos, to: pos, insert, start: pos + insert.length, end: pos + insert.length };
}

/**
 * Tab (dir 1) and Shift+Tab (-1) on list items: the lines the selection
 * touches go in or out by two spaces. Only when they're all list items.
 */
export function indentList(text, selStart, selEnd, dir) {
  const first = lineAt(text, selStart).start;
  const last = lineAt(text, Math.max(selStart, selEnd - (selEnd > selStart && text[selEnd - 1] === "\n" ? 1 : 0))).end;
  const lines = text.slice(first, last).split("\n");
  if (!lines.every((l) => ITEM.test(l))) return null;
  let shift0 = 0, total = 0;
  const out = lines.map((l, i) => {
    if (dir > 0) { if (i === 0) shift0 = 2; total += 2; return `  ${l}`; }
    const cut = Math.min(2, l.length - l.trimStart().length);
    if (i === 0) shift0 = -cut;
    total -= cut;
    return l.slice(cut);
  });
  if (dir < 0 && total === 0) return { from: first, to: first, insert: "", start: selStart, end: selEnd };
  return { from: first, to: last, insert: out.join("\n"), start: Math.max(first, selStart + shift0), end: Math.max(first, selEnd + total) };
}

/**
 * ⌘B (**), ⌘I (_), ⌘E (`): the selection wrapped in the mark, or unwrapped
 * if it already is; with nothing selected, the marks with the caret
 * between them.
 */
export function toggleMark(text, selStart, selEnd, mark) {
  const n = mark.length;
  const sel = text.slice(selStart, selEnd);
  if (sel.length >= 2 * n && sel.startsWith(mark) && sel.endsWith(mark)) {
    const inner = sel.slice(n, sel.length - n);
    return { from: selStart, to: selEnd, insert: inner, start: selStart, end: selStart + inner.length };
  }
  if (text.slice(selStart - n, selStart) === mark && text.slice(selEnd, selEnd + n) === mark) {
    return { from: selStart - n, to: selEnd + n, insert: sel, start: selStart - n, end: selEnd - n };
  }
  return { from: selStart, to: selEnd, insert: `${mark}${sel}${mark}`, start: selStart + n, end: selEnd + n };
}

/** A web address pasted over selected text: a link, [text](address). */
export function pasteLink(text, selStart, selEnd, pasted) {
  const url = String(pasted ?? "").trim();
  if (selStart === selEnd || !/^https?:\/\/\S+$/i.test(url)) return null;
  const sel = text.slice(selStart, selEnd);
  if (/\n/.test(sel)) return null;
  const insert = `[${sel}](${url})`;
  return { from: selStart, to: selEnd, insert, start: selStart + insert.length, end: selStart + insert.length };
}

/** An edit applied to the text (for tests, and where the editor can't do it itself). */
export function applyEdit(text, e) {
  return text.slice(0, e.from) + e.insert + text.slice(e.to);
}
