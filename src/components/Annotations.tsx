import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { parseAnnos } from "../lib/anno.js";
import { pointAt } from "./annoHighlights";
import { anchorIn } from "./AnnoMarks";

/** Where a queued annotation's quote is in the conversation (lib/anno.js anchorOf): its entry, and the quote as drawn there with the text around it. */
export interface Anchor { entry: string; quote: string; prefix: string; suffix: string }
export interface Anno { id: string; quote: string; comment: string; anchor?: Anchor | null }

/**
 * A session's queued annotations, kept across restarts, and what the dock,
 * its badge and the conversation share about them: the one pointed at
 * (`hot`: its marker, or its row in the badge's menu, by the pointer, the
 * keys or the focus), whether the badge's menu is open and at which row
 * (`menu`; `n` counts the times it's asked for, so asking again opens it
 * again), and the one open in the dock for editing (`editing`, `opened`
 * counting the times it's asked for, so asking again takes the focus
 * again). That one is still being written: it's left out of the badge and
 * its menu (`finished`) until it's done.
 */
export function useAnnotations(address: string) {
  const key = `annos:${address}`;
  const [annos, setAnnos] = useState<Anno[]>(() => parseAnnos(localStorage.getItem(key)) as Anno[]);
  useEffect(() => {
    if (annos.length) localStorage.setItem(key, JSON.stringify(annos));
    else localStorage.removeItem(key);
  }, [key, annos]);
  const [hot, setHot] = useState<string | null>(null);
  useEffect(() => pointAt(hot), [hot]);
  useEffect(() => () => pointAt(null), []);
  const [menu, setMenu] = useState<{ id: string | null; n: number } | null>(null);
  const [open, setOpen] = useState<{ id: string; n: number } | null>(null);
  const editing = open?.id ?? null;
  const forget = (id: string | null) => {
    setHot((h) => (id == null || h === id ? null : h));
    setOpen((o) => (id == null || o?.id === id ? null : o));
  };
  const add = (quote: string, comment = "", anchor: Anchor | null = null) =>
    setAnnos((l) => [...l, { id: `${Date.now()}-${l.length}`, quote: quote.trim(), comment, anchor }]);
  const update = (id: string, comment: string) => setAnnos((l) => l.map((a) => (a.id === id ? { ...a, comment } : a)));
  const remove = (id: string) => { setAnnos((l) => l.filter((a) => a.id !== id)); forget(id); };
  const clear = () => { setAnnos([]); forget(null); setMenu(null); };
  /** `id` pointed at (`on`), or no longer. */
  const point = (id: string, on: boolean) => setHot((h) => (on ? id : h === id ? null : h));
  /** The badge's menu, open at `id`'s row (null: the first). */
  const showMenu = (id: string | null = null) => setMenu((m) => ({ id, n: (m?.n ?? 0) + 1 }));
  const closeMenu = () => setMenu(null);
  /** `id` opened in the dock to edit, the menu closed; `finish` folds it back into the badge. */
  const edit = (id: string) => { setMenu(null); setOpen((o) => ({ id, n: (o?.n ?? 0) + 1 })); };
  const finish = () => setOpen(null);
  /** The finished ones, each with its number (its place in the queue, as its marker says): what the badge counts and its menu lists. */
  const finished = annos.map((a, i) => ({ a, n: i + 1 })).filter(({ a }) => a.id !== editing);
  return { annos, finished, add, update, remove, clear, hot, point, menu, showMenu, closeMenu, editing, opened: open?.n ?? 0, edit, finish };
}

/** A session's annotations and what's done with them (useAnnotations). */
export type Notes = ReturnType<typeof useAnnotations>;

interface Picked { text: string; x: number; y: number; anchor: Anchor | null }

/**
 * The “” button at a highlight inside `root`'s replies, and the comment box
 * it opens there. Enter puts the quote and comment in the queue; Escape
 * cancels. The highlight is read when the mouse is let go, so the button
 * always quotes exactly what's highlighted; where it is goes with it
 * (AnnoMarks.tsx anchorIn), for its marker to find it again.
 */
export function QuoteLayer({ root, onAdd }: { root: React.RefObject<HTMLElement | null>; onAdd: (quote: string, comment: string, anchor: Anchor | null) => void }) {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [composing, setComposing] = useState<Picked | null>(null);
  const [comment, setComment] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  // Where the comment box is: by the highlight at first, kept inside the
  // window by its real size, moved by dragging its top strip.
  const frame = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const inside = (left: number, top: number) => {
    const w = frame.current?.offsetWidth ?? 360, h = frame.current?.offsetHeight ?? 160;
    return { left: Math.max(8, Math.min(left, window.innerWidth - w - 8)), top: Math.max(8, Math.min(top, window.innerHeight - h - 8)) };
  };
  useLayoutEffect(() => {
    if (!composing) return setAt(null);
    setAt(inside(composing.x - 160, composing.y + 8));
  }, [composing]);
  useEffect(() => {
    if (!composing) return;
    const keep = () => setAt((p) => (p ? inside(p.left, p.top) : p));
    window.addEventListener("resize", keep);
    return () => window.removeEventListener("resize", keep);
  }, [composing]);
  const drag = (e: React.MouseEvent) => {
    if (e.button !== 0 || !at) return;
    e.preventDefault();
    const dx = e.clientX - at.left, dy = e.clientY - at.top;
    const move = (m: MouseEvent) => setAt(inside(m.clientX - dx, m.clientY - dy));
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  useEffect(() => {
    const read = () => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || !text || sel.rangeCount === 0) return setPicked(null);
      const range = sel.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
      // Only highlights in the conversation's replies and messages.
      if (!el || !root.current?.contains(el) || !el.closest(".msg-row")) return setPicked(null);
      const rects = range.getClientRects();
      const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
      setPicked({ text, x: last.right, y: last.bottom, anchor: anchorIn(range) });
    };
    const up = () => setTimeout(read, 0);
    const keyup = (e: KeyboardEvent) => { if (e.shiftKey || e.key === "a") read(); };
    const changed = () => { if (!window.getSelection()?.toString().trim()) setPicked(null); };
    document.addEventListener("mouseup", up);
    document.addEventListener("keyup", keyup);
    document.addEventListener("selectionchange", changed);
    const scroller = root.current?.querySelector("[data-virtuoso-scroller]");
    const hide = () => setPicked(null);
    scroller?.addEventListener("scroll", hide, { passive: true });
    return () => {
      document.removeEventListener("mouseup", up);
      document.removeEventListener("keyup", keyup);
      document.removeEventListener("selectionchange", changed);
      scroller?.removeEventListener("scroll", hide);
    };
  }, [root]);

  useEffect(() => { if (composing) box.current?.focus(); }, [composing]);

  const commit = () => {
    if (composing) onAdd(composing.text, comment.trim(), composing.anchor);
    setComposing(null);
    setComment("");
  };

  const clamp = (x: number, w: number) => Math.max(8, Math.min(x, window.innerWidth - w - 8));
  // Drawn at the window's top level: inside the conversation its fixed
  // place would be scaled by the conversation's zoom, off where it belongs.
  return createPortal(
    <>
      {picked && !composing && (
        <button className="quote-pill" style={{ left: clamp(picked.x + 4, 44), top: picked.y + 4 }}
          title="Quote this (then comment)"
          onMouseDown={(e) => { e.preventDefault(); setComposing(picked); setPicked(null); window.getSelection()?.removeAllRanges(); }}>
          “”
        </button>
      )}
      {composing && (
        <div ref={frame} className="quote-box" role="dialog" aria-label="Comment on the quote"
          style={{ left: at?.left ?? clamp(composing.x - 160, 360), top: at?.top ?? Math.min(composing.y + 8, window.innerHeight - 200) }}>
          <div className="quote-grip" onMouseDown={drag} title="Drag to move">
            <span>Quote</span>
          </div>
          <div className="quote-text">{composing.text}</div>
          <textarea ref={box} rows={2} value={comment} placeholder="Comment (optional)" spellCheck
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); }
              else if (e.key === "Escape") { e.preventDefault(); setComposing(null); setComment(""); }
            }} />
          <div className="quote-actions">
            <span className="hint">Enter adds it to the queue · Esc cancels</span>
            <button onClick={() => { setComposing(null); setComment(""); }}>Cancel</button>
            <button className="primary" onClick={commit}>Add</button>
          </div>
        </div>
      )}
    </>,
    document.body,
  );
}
