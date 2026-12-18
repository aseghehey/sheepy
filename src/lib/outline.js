// The conversation's outline: the person's prompts, to see its shape and
// jump to one. Plain functions, tested in test/outline.test.js.

const MAX = 90;

/** A prompt as the outline shows it: its first line that says something, spaces made single, cut short. */
export function promptLine(text) {
  // Without a quote's marks: a prompt that starts by quoting reads as its words.
  const line = String(text ?? "").split("\n").map((l) => l.replace(/^\s*(?:>\s*)+/, "").replace(/\s+/g, " ").trim()).find((l) => l) ?? "";
  return line.length > MAX ? `${line.slice(0, MAX - 1).trimEnd()}…` : line;
}

/**
 * The prompts in `entries`, in order: [{ index, text, command }]. A prompt
 * that's only an image is "Image"; a slash command is shown as it was typed.
 */
export function outlineOf(entries) {
  const out = [];
  (entries ?? []).forEach((e, index) => {
    if (e?.kind !== "user") return;
    const text = promptLine(e.text) || ((e.images ?? []).length ? "Image" : "");
    if (text) out.push({ index, text, command: Boolean(e.command) });
  });
  return out;
}

/** The prompt the view is in: the last one at or before entry `top`; else the first. -1 for none. */
export function currentOf(items, top) {
  if (!items?.length) return -1;
  let at = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].index <= top) at = i;
    else break;
  }
  return at;
}

/**
 * The prompt the view is reading, from the messages drawn: `rows` is
 * [{ index, top, bottom }] in order, in px from the view's top, `height` the
 * view's, `atEnd` when it's scrolled to the end of a conversation taller
 * than it. At the end: the last prompt (it's the one there, even when an
 * earlier one's answer fills the top). Else the first prompt starting in the
 * view's upper half: one just gone to, or the next one read up to. Else the
 * prompt the message at the view's top answers. -1 for none.
 */
export function readingOf(items, rows, height, atEnd) {
  if (!items?.length) return -1;
  if (atEnd) return items.length - 1;
  const at = new Map(items.map((it, i) => [it.index, i]));
  const drawn = rows ?? [];
  const shown = drawn.find((r) => at.has(r.index) && r.top >= -EDGE && r.top <= Math.max(height, 0) / 2);
  if (shown) return at.get(shown.index);
  const top = drawn.find((r) => r.bottom > EDGE);
  return currentOf(items, top ? top.index : 0);
}

// How far past the view's top a message may start and still count as in it
// (going to a prompt puts it 12 px down; measuring rounds).
const EDGE = 8;

/**
 * How to go to a prompt `distance` px from the top of a view `height` px
 * tall: "glide" (a smooth scroll) when it's near, within two and a half
 * views either way, else "fade" (out, there, in: a long scroll through
 * messages not drawn yet can't be smooth). Not drawn yet (null): "fade".
 */
export function jumpKind(distance, height) {
  if (distance == null || !Number.isFinite(distance) || !(height > 0)) return distance === 0 ? "glide" : "fade";
  return Math.abs(distance) <= height * 2.5 ? "glide" : "fade";
}
