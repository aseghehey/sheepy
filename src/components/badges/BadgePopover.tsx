import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Where a popover of `pop`'s size goes by `anchor`, in a window `win` wide and tall: above it, else below; never off the window's sides. */
export function placePopover(anchor: { left: number; top: number; bottom: number; width: number }, pop: { width: number; height: number },
  win: { width: number; height: number }, margin = 8, gap = 6): { left: number; top: number; below: boolean } {
  const below = anchor.top - gap - pop.height < margin && anchor.bottom + gap + pop.height <= win.height - margin;
  const top = below ? anchor.bottom + gap : Math.max(margin, anchor.top - gap - pop.height);
  const left = Math.max(margin, Math.min(anchor.left, win.width - margin - pop.width));
  return { left, top, below };
}

/**
 * A small card anchored to `anchor` (a badge, or the "+N" button), floating
 * over the chat without moving anything: above it, or below when there's no
 * room above; placed again as the window or its own size changes. Escape or
 * a press outside it (and outside its anchor) calls `onClose`. With `focus`
 * (the default) it takes the focus as it opens, its first control or else
 * itself, and gives it back to the anchor as it closes.
 */
export function BadgePopover({ anchor, onClose, label, children, focus = true, className, onMouseEnter, onMouseLeave }: {
  anchor: HTMLElement; onClose: () => void; label: string; children: ReactNode; focus?: boolean; className?: string;
  onMouseEnter?: () => void; onMouseLeave?: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; below: boolean } | null>(null);
  const closing = useRef(onClose);
  closing.current = onClose;

  useLayoutEffect(() => {
    const place = () => {
      const el = card.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setAt(placePopover(anchor.getBoundingClientRect(), { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight }));
    };
    place();
    window.addEventListener("resize", place);
    // And as what's in it changes its size (a list read after it opened).
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (ro && card.current) ro.observe(card.current);
    return () => { window.removeEventListener("resize", place); ro?.disconnect(); };
  }, [anchor]);

  // Its focus, in a layout effect: as it closes, it's still in the page to ask.
  useLayoutEffect(() => {
    const el = card.current;
    if (focus && el) ((el.querySelector("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])") as HTMLElement | null) ?? el).focus();
    // Focus that was in it goes back where it came from.
    return () => { if (el?.contains(document.activeElement) && anchor.isConnected) anchor.focus(); };
  }, [anchor, focus]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape is its own only while the focus is with it; elsewhere it's heard and passed on.
      const at = document.activeElement;
      if (card.current?.contains(at) || at === anchor) e.preventDefault();
      closing.current();
    };
    const press = (e: PointerEvent | MouseEvent) => {
      const t = e.target as Node | null;
      if (t && !card.current?.contains(t) && !anchor.contains(t)) closing.current();
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press, true);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", press, true);
    };
  }, [anchor]);

  return createPortal(
    <div ref={card} className={`badge-popover${at?.below ? " below" : ""}${className ? ` ${className}` : ""}`} role="dialog" aria-label={label} tabIndex={-1}
      style={{ left: at?.left ?? 0, top: at?.top ?? 0, visibility: at ? undefined : "hidden" }} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
      {children}
    </div>,
    document.body,
  );
}
