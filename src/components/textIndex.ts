// Drawn text as one string, and back: what a quote is found in (lib/anchor.js
// works on the string) and a highlight is drawn from (a DOM Range). Used by
// the viewer's comments and the conversation's annotations, so both find
// text the same way.

/** The text under an element as one string, and which text node each part of it is. */
export type TextIndex = { text: string; nodes: { node: Text; start: number }[] };

/** A part of an index's text: from `start` to `end`. null where a quote wasn't found. */
export type Place = { start: number; end: number } | null;

/** The text under `root`, leaving out text inside what `skip` matches (a code block's Copy button, say). */
export function textIndex(root: HTMLElement, skip: string): TextIndex {
  const nodes: TextIndex["nodes"] = [];
  let text = "";
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if ((n.parentElement as HTMLElement | null)?.closest(skip)) continue;
    nodes.push({ node: n as Text, start: text.length });
    text += n.nodeValue ?? "";
  }
  return { text, nodes };
}

/** A point in the DOM (a text node and a character, or an element and a child) as an offset in the index's text. */
export function offsetAt(ix: TextIndex, node: Node, offset: number): number {
  if (node.nodeType === Node.TEXT_NODE) {
    const e = ix.nodes.find((x) => x.node === node);
    if (e) return e.start + Math.min(offset, (node.nodeValue ?? "").length);
    const parent = node.parentNode;
    return parent ? offsetAt(ix, parent, [...parent.childNodes].indexOf(node as ChildNode)) : ix.text.length;
  }
  const child = node.childNodes[offset] ?? null;
  for (const e of ix.nodes) {
    const after = child
      ? child === e.node || child.contains(e.node) || Boolean(child.compareDocumentPosition(e.node) & Node.DOCUMENT_POSITION_FOLLOWING)
      : !node.contains(e.node) && Boolean(node.compareDocumentPosition(e.node) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (after) return e.start;
  }
  return ix.text.length;
}

/** The DOM range of the index's text from `p.start` to `p.end`; null when there's none. */
export function rangeOf(ix: TextIndex | null, p: Place): Range | null {
  if (!ix || !p || !ix.nodes.length) return null;
  const at = (o: number, end: boolean) => {
    for (const e of ix.nodes) {
      const len = (e.node.nodeValue ?? "").length;
      if (end ? o > e.start && o <= e.start + len : o >= e.start && o < e.start + len) return { node: e.node, offset: o - e.start };
    }
    return null;
  };
  const a = at(p.start, false), b = at(p.end, true);
  if (!a || !b) return null;
  const r = document.createRange();
  r.setStart(a.node, a.offset);
  r.setEnd(b.node, b.offset);
  return r;
}

/** Where a range is drawn (jsdom draws nothing: no rectangles there). */
export const rectOf = (r: Range | null) => (r && typeof r.getBoundingClientRect === "function" ? r.getBoundingClientRect() : null);

/** The last line's rectangle a range is drawn in (where a selection ends). */
export function lastRect(r: Range) {
  const rects = typeof r.getClientRects === "function" ? r.getClientRects() : null;
  return rects?.[rects.length - 1] ?? rectOf(r) ?? { right: 0, bottom: 0, top: 0, left: 0 };
}
