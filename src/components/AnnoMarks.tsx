import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { describe, locate, stackCards } from "../lib/anchor.js";
import { canHighlight } from "./findHighlights";
import { offsetAt, rangeOf, rectOf, textIndex } from "./textIndex";
import { showRanges } from "./annoHighlights";
import type { Anchor, Anno, Notes } from "./Annotations";

// Where queued annotations are in the conversation: their text highlighted in
// place (annoHighlights.ts) and a small numbered marker beside it, the number
// of its row in the annotations badge's menu. The markers are drawn in the entry they mark, so
// they scroll with it, and go and come back with it as the list draws only
// what's in view; they're placed again whenever the entry is drawn anew (a
// reply streaming in, a re-render) or changes size. A quote that isn't
// there any more marks nothing.

/** What an entry's text is read from: not its buttons (Copy, Fork), nor the markers themselves. */
const SKIP = "button, .anno-marks";

/**
 * A marker's size and its gap from the text, in the conversation's CSS
 * pixels: 16px holds a two-digit number in the marker's 10px bold type
 * (about 12px wide) and fits the chat's 28 to 32px of padding beside the
 * text with the 4px gap, so it never covers the text; markers on the same
 * line are stacked that gap apart. The size is --anno-mark in
 * styles/annotations.css too.
 */
export const MARK = { size: 16, gap: 4 } as const;

/** Where a selection made in one entry is, to find it again (null across entries, or outside one). */
export function anchorIn(range: Range): Anchor | null {
  const start = range.startContainer;
  const entry = (start.nodeType === Node.ELEMENT_NODE ? start as Element : start.parentElement)?.closest<HTMLElement>(".entry[data-entry]");
  if (!entry || !entry.contains(range.endContainer)) return null;
  const ix = textIndex(entry, SKIP);
  const d = describe(ix.text, offsetAt(ix, range.startContainer, range.startOffset), offsetAt(ix, range.endContainer, range.endOffset));
  return d ? { entry: entry.dataset.entry ?? "", quote: d.quote, prefix: d.prefix, suffix: d.suffix } : null;
}

type Box = { left: number; top: number; width: number; height: number };
type Place = { id: string; n: number; top: number; left: number; shades: Box[] };
type Mark = { a: Anno; n: number };

/** The visible boxes a range is drawn in; null where nothing says (jsdom draws nothing). */
function linesOf(r: Range): DOMRect[] | null {
  if (typeof r.getClientRects !== "function") return null;
  return [...r.getClientRects()].filter((x) => x.width > 0 || x.height > 0);
}

/**
 * Where each found range's marker goes in `layer` (in its own CSS pixels:
 * the conversation's zoom scales what's measured), beside the start of the
 * message part it's in, centred on its first line; and, where the window
 * can't highlight text, the boxes to shade instead.
 */
function placesOf(layer: HTMLElement, entry: HTMLElement, found: { id: string; n: number; r: Range }[]): Place[] {
  const box = layer.getBoundingClientRect();
  const scale = entry.offsetWidth ? entry.getBoundingClientRect().width / entry.offsetWidth || 1 : 1;
  const local = (x: { left: number; top: number; width: number; height: number }): Box =>
    ({ left: (x.left - box.left) / scale, top: (x.top - box.top) / scale, width: x.width / scale, height: x.height / scale });
  const shade = !canHighlight();
  const out: Place[] = [];
  for (const { id, n, r } of found) {
    const lines = linesOf(r);
    // Drawn nowhere (inside a closed <details>): nothing to mark.
    if (lines && !lines.length) continue;
    const first = local(lines?.[0] ?? rectOf(r) ?? box);
    const part = (r.startContainer.parentElement?.closest(".bubble, .msg-row") as HTMLElement | null) ?? entry;
    out.push({
      id, n, top: first.top + (first.height - MARK.size) / 2, left: local(part.getBoundingClientRect()).left - MARK.size - MARK.gap,
      shades: shade ? (lines ?? []).map(local) : [],
    });
  }
  const tops = stackCards(out.map((p) => ({ id: p.id, want: p.top, height: MARK.size })), null, MARK.gap, -Infinity);
  return out.map((p) => ({ ...p, top: tops[p.id] }));
}

/**
 * Finds `marks` in the entry `layer` is drawn in, highlights them, and says
 * where their markers go; again as the entry is drawn anew or resized, and
 * the highlights taken off when they go.
 */
function useMarkPlaces(layer: RefObject<HTMLDivElement | null>, marks: Mark[]): Place[] {
  const [places, setPlaces] = useState<Place[]>([]);
  // Where each quote was last found, so a quote said twice stays on the same one.
  const was = useRef<Record<string, number>>({});
  const key = marks.map(({ a, n }) => `${a.id}:${n}`).join(" ");
  useLayoutEffect(() => {
    const el = layer.current;
    const entry = el?.parentElement;
    if (!el || !entry || !marks.length) { setPlaces([]); return; }
    const owner = {};
    let frame = 0;
    const place = () => {
      frame = 0;
      const ix = textIndex(entry, SKIP);
      const ranges = new Map<string, Range>();
      const found: { id: string; n: number; r: Range }[] = [];
      for (const { a, n } of marks) {
        const p = locate(ix.text, a.anchor!, was.current[a.id] ?? null);
        const r = rangeOf(ix, p);
        if (!p || !r) continue;
        was.current[a.id] = p.start;
        ranges.set(a.id, r);
        found.push({ id: a.id, n, r });
      }
      showRanges(owner, ranges);
      const next = placesOf(el, entry, found);
      setPlaces((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next));
    };
    const later = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    // Not the markers' own changes: placing them would place them again.
    const watch = new MutationObserver((records) => { if (records.some((m) => !el.contains(m.target))) later(); });
    watch.observe(entry, { childList: true, subtree: true, characterData: true });
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    sized?.observe(entry);
    return () => { watch.disconnect(); sized?.disconnect(); if (frame) cancelAnimationFrame(frame); showRanges(owner, null); };
  }, [key]);
  return places;
}

/**
 * The markers of the annotations whose quotes are in the entry `entry`:
 * each its number, lit with its row in the badge's menu (`notes.hot`),
 * pointed at with the pointer or the focus, and pressed to open the menu
 * at its row (or, for the one open in the dock, to go back to it).
 */
export function AnnoMarks({ entry, notes }: { entry: string; notes: Notes }) {
  const marks = notes.annos.map((a, i) => ({ a, n: i + 1 })).filter(({ a }) => a.anchor?.entry === entry);
  const layer = useRef<HTMLDivElement>(null);
  const places = useMarkPlaces(layer, marks);
  if (!marks.length) return null;
  const byId = new Map(marks.map((m) => [m.a.id, m.a]));
  return (
    <div className="anno-marks" ref={layer}>
      {places.map((p) => {
        const a = byId.get(p.id);
        const hot = notes.hot === p.id;
        return [
          ...p.shades.map((s, i) => <span key={`${p.id}-${i}`} className={`anno-shade ${hot ? "hot" : ""}`} style={s} />),
          <button key={p.id} type="button" className={`anno-mark ${hot ? "hot" : ""}`} style={{ top: p.top, left: p.left }} data-anno={p.id}
            aria-label={`Annotation ${p.n}${a?.comment ? `: ${a.comment}` : ""}`} title={a?.comment || `Annotation ${p.n}`}
            onMouseEnter={() => notes.point(p.id, true)} onMouseLeave={() => notes.point(p.id, false)}
            onFocus={() => notes.point(p.id, true)} onBlur={() => notes.point(p.id, false)}
            // Keeps the conversation's selection, and the focus for the menu to take.
            onMouseDown={(e) => e.preventDefault()}
            // The one being written is open in the dock, not in the menu: back to it.
            onClick={() => (notes.editing === p.id ? notes.edit(p.id) : notes.showMenu(p.id))}>{p.n}</button>,
        ];
      })}
    </div>
  );
}
