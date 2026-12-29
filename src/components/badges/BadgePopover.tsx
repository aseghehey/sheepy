import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Room kept between a popover and the window's edges, and between it and its anchor, in CSS pixels. */
export const POPOVER_MARGIN = 8;
export const POPOVER_GAP = 6;

/**
 * How tall a popover may grow, before it scrolls inside itself: about 40%
 * of the chat it opens over (so the conversation and the message box stay
 * in view), and never more than 24rem (about a dozen rows; it follows the
 * text size) or than the room beside its anchor, whichever is least.
 */
export const POPOVER_ROOM = { share: 0.4, capRem: 24 } as const;

/** Where a popover of `pop`'s size goes by `anchor`, in a window `win` wide and tall: above it, else below; never off the window's sides. */
export function placePopover(anchor: { left: number; top: number; bottom: number; width: number }, pop: { width: number; height: number },
  win: { width: number; height: number }, margin = POPOVER_MARGIN, gap = POPOVER_GAP): { left: number; top: number; below: boolean } {
  const below = anchor.top - gap - pop.height < margin && anchor.bottom + gap + pop.height <= win.height - margin;
  const top = below ? anchor.bottom + gap : Math.max(margin, anchor.top - gap - pop.height);
  const left = Math.max(margin, Math.min(anchor.left, win.width - margin - pop.width));
  return { left, top, below };
}

/**
 * The most a card over a chat `chat` pixels tall may be tall (POPOVER_ROOM):
 * the chat's height times its share, or the cap of `rem` pixels a rem,
 * whichever is less. Whole pixels, never negative. A card in the dock (the
 * model picker) is held to this; a popover also to the room by its badge.
 */
export function capHeight(chat: number, rem = 16): number {
  return Math.max(0, Math.floor(Math.min(chat * POPOVER_ROOM.share, POPOVER_ROOM.capRem * rem)));
}

/**
 * The most a popover by `anchor` may be tall: `capHeight` of its chat
 * (`chat` pixels tall), and no more than the larger room of the two beside
 * the anchor in a window `winHeight` tall, so it never covers its anchor.
 */
export function popoverMaxHeight(anchor: { top: number; bottom: number }, chat: number, winHeight: number, rem = 16,
  margin = POPOVER_MARGIN, gap = POPOVER_GAP): number {
  const beside = Math.max(anchor.top - gap - margin, winHeight - margin - anchor.bottom - gap);
  return Math.max(0, Math.floor(Math.min(capHeight(chat, rem), beside)));
}

/** The root's rem, in CSS pixels (16 where it can't be read). */
export const remPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

/**
 * `capHeight` for the card `ref` holds, inside a chat (its nearest `.chat`,
 * else the window), in the card's own CSS pixels (its zoom divided out);
 * measured again as the chat or the window changes size. Null until measured.
 */
export function useCapHeight(ref: { current: HTMLElement | null }): number | null {
  const [max, setMax] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chat = el.closest(".chat") as HTMLElement | null;
    const measure = () => {
      const zoom = parseFloat(getComputedStyle(el).zoom) || 1;
      setMax(capHeight((chat?.getBoundingClientRect().height || window.innerHeight) / zoom, remPx()));
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = chat && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (ro && chat) ro.observe(chat);
    return () => { window.removeEventListener("resize", measure); ro?.disconnect(); };
  }, [ref]);
  return max;
}

/**
 * The element a popover opened from badge `id` anchors to now, in the badge
 * row inside `within`: the badge itself while it's in the row, else the
 * "+N" button it's folded into; null when neither is there (it's gone).
 */
export function badgeAnchor(within: ParentNode | null | undefined, id: string): HTMLElement | null {
  if (!within) return null;
  return (within.querySelector(`.badge-fit [data-badge-id="${CSS.escape(id)}"]`) as HTMLElement | null)
    ?? (within.querySelector(".badge-fit .badge-more") as HTMLElement | null);
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The longest of an element's transitions (duration plus delay), in ms, as its style has them. */
function transitionMs(el: Element): number {
  const s = getComputedStyle(el);
  const ms = (list: string) => list.split(",").map((t) => { const v = parseFloat(t); return Number.isFinite(v) ? (t.trim().endsWith("ms") ? v : v * 1000) : 0; });
  const durations = ms(s.transitionDuration || "0s"), delays = ms(s.transitionDelay || "0s");
  return Math.max(0, ...durations.map((d, i) => d + (delays[i % delays.length] ?? 0)));
}

type Props = {
  anchor: HTMLElement; onClose: () => void; label: string; children: ReactNode; focus?: boolean; className?: string;
  onMouseEnter?: () => void; onMouseLeave?: () => void;
  /** Shown (the default); set false to close it with its transition, rather than unmounting it at once. */
  open?: boolean;
};

/**
 * A small card anchored to `anchor` (a badge, or the "+N" button), floating
 * over the chat without moving anything: above it, or below when there's no
 * room above. It's never taller than `popoverMaxHeight` (a share of the
 * chat, a cap in rem, the room by its anchor). It's a column: content that
 * marks one part `.popover-scroll` (a list) has only that part scroll, so a
 * heading and buttons around it stay in view; with none marked, the whole
 * card scrolls. It places itself again whenever its own size changes (content that
 * loads or grows after it opens), its anchor's or the chat's does, or the
 * window's. Escape or a press outside it (and outside its anchor) calls
 * `onClose`. With `focus` (the default) it takes the focus as it opens, its
 * first control or else itself, and gives it back to the anchor as it closes.
 *
 * It fades and slides in a few pixels as it opens (styles.css), and back out
 * as it closes when its owner sets `open` to false; unmounted, it's gone at
 * once. With reduced motion it neither fades nor slides.
 */
export function BadgePopover({ open = true, ...props }: Props) {
  const [present, setPresent] = useState(open);
  // Opened again while it was closing: it's back, as it is.
  useLayoutEffect(() => { if (open) setPresent(true); }, [open]);
  if (!present && !open) return null;
  return <Card {...props} leaving={!open} onLeft={() => setPresent(false)} />;
}

function Card({ anchor, onClose, label, children, focus = true, className, onMouseEnter, onMouseLeave, leaving, onLeft }: Omit<Props, "open"> & {
  leaving: boolean; onLeft: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; below: boolean; max: number } | null>(null);
  const [shown, setShown] = useState(false);
  const closing = useRef(onClose);
  closing.current = onClose;
  const left = useRef(onLeft);
  left.current = onLeft;

  // Placed before the window paints, and again whenever its size, its
  // anchor's, the chat's or the window's changes: batched to one placing a
  // frame, and only when one of them did change (placing it moves it, which
  // never resizes it, so it can't loop).
  useLayoutEffect(() => {
    if (leaving) return;
    let last = "";
    const place = () => {
      const el = card.current;
      if (!el || !anchor.isConnected) return;
      const a = anchor.getBoundingClientRect();
      const chat = (anchor.closest(".chat") as HTMLElement | null)?.getBoundingClientRect().height || window.innerHeight;
      const max = popoverMaxHeight(a, chat, window.innerHeight, remPx());
      el.style.maxHeight = `${max}px`;
      const r = el.getBoundingClientRect();
      const key = [a.left, a.top, a.bottom, a.width, r.width, r.height, window.innerWidth, window.innerHeight, chat, max].join(",");
      if (key === last) return;
      last = key;
      const p = placePopover(a, { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight });
      setAt({ ...p, max });
    };
    place();
    let frame = 0;
    const soon = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); };
    window.addEventListener("resize", soon);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(soon);
    if (ro) {
      if (card.current) ro.observe(card.current);
      ro.observe(anchor);
      const chat = anchor.closest(".chat");
      if (chat) ro.observe(chat);
    }
    return () => {
      window.removeEventListener("resize", soon);
      ro?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [anchor, leaving]);

  // In, once placed: on the next frame, so it starts from its closed look
  // (styles.css) and moves; with reduced motion, there at once.
  const placed = at != null;
  useLayoutEffect(() => {
    if (!placed || leaving) return;
    if (reducedMotion()) { setShown(true); return; }
    const f = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(f);
  }, [placed, leaving]);

  // Out: its transition plays, then it's gone (at once with none, or reduced motion).
  useLayoutEffect(() => {
    if (!leaving) return;
    setShown(false);
    const el = card.current;
    const ms = el && !reducedMotion() ? transitionMs(el) : 0;
    if (ms < 1) { left.current(); return; }
    const done = (e?: TransitionEvent) => { if (!e || e.target === el) left.current(); };
    el!.addEventListener("transitionend", done);
    const t = setTimeout(done, ms + 50);
    return () => { el!.removeEventListener("transitionend", done); clearTimeout(t); };
  }, [leaving]);

  // Its focus, in a layout effect: as it closes, it's still in the page to
  // ask. Taken as it opens (not again when its anchor changes, as a badge
  // folds into "+N"), without scrolling it; given back to the anchor it has then.
  const anchorNow = useRef(anchor);
  anchorNow.current = anchor;
  useLayoutEffect(() => {
    const el = card.current;
    // Closing, it's still in the page: the focus goes back now (here, after
    // React has put back the focus it had before this commit, not in a cleanup).
    if (leaving) { const to = anchorNow.current; if (el?.contains(document.activeElement) && to.isConnected) to.focus(); return; }
    if (focus && el) ((el.querySelector("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])") as HTMLElement | null) ?? el).focus({ preventScroll: true });
    // Focus that was in it goes back where it came from.
    return () => { const to = anchorNow.current; if (el?.contains(document.activeElement) && to.isConnected) to.focus(); };
  }, [focus, leaving]);

  useEffect(() => {
    if (leaving) return;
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
  }, [anchor, leaving]);

  const style: CSSProperties = { left: at?.left ?? 0, top: at?.top ?? 0, maxHeight: at ? at.max : undefined, visibility: at ? undefined : "hidden" };
  return createPortal(
    <div ref={card} className={`badge-popover${at?.below ? " below" : ""}${className ? ` ${className}` : ""}`} role="dialog" aria-label={label} tabIndex={-1}
      data-open={shown ? "" : undefined} data-closing={leaving ? "" : undefined} aria-hidden={leaving || undefined}
      style={style} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
      {children}
    </div>,
    document.body,
  );
}
