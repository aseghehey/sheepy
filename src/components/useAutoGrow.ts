import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How tall the message box grows before it scrolls inside itself: at most
 * `lines` lines of text, and never more than `share` of the chat's height,
 * whichever is less.
 *
 * Measured in the demo window (a line is 14px × 1.45 ≈ 20.3px, plus 11.7px
 * of padding): 10 lines is 215px. That is the cap in a 13" window (chat about
 * 900px tall, a quarter is 226px), a full screen (1380px) and a window split
 * in half (same height, narrower). With the terminal panel open (chat about
 * 620px) a quarter, 156px or 7 lines, is the smaller, so the conversation
 * keeps most of what's left. It was a third of the window: 304px in the 13"
 * window, 462px full screen, and half the chat with the panel open.
 */
export const TEXT_ROOM = { lines: 10, share: 0.25 } as const;

/**
 * The most the box may be tall, in its own CSS pixels: `TEXT_ROOM` of a
 * chat `chat` pixels tall, for lines `line` pixels tall and `padding` pixels
 * of padding (top and bottom): whole lines, or the chat's share in whole
 * pixels, and never less than one line.
 */
export function textCap(chat: number, line: number, padding = 0): number {
  return Math.max(line + padding, Math.min(TEXT_ROOM.lines * line + padding, Math.floor(chat * TEXT_ROOM.share)));
}

/** A computed style's line height in pixels (`normal` and unitless ones from its font size). */
function lineHeight(s: CSSStyleDeclaration): number {
  const px = s.lineHeight.endsWith("px") ? parseFloat(s.lineHeight) : NaN;
  if (Number.isFinite(px)) return px;
  const font = parseFloat(s.fontSize) || 14;
  const factor = parseFloat(s.lineHeight);
  return font * (Number.isFinite(factor) ? factor : 1.45);
}

/** The zoom `el` is drawn at: its own and its ancestors' `zoom`, multiplied. */
function zoomOf(el: Element): number {
  let zoom = 1;
  for (let n: Element | null = el; n; n = n.parentElement) zoom *= parseFloat(getComputedStyle(n).zoom) || 1;
  return zoom;
}

/**
 * The size of the chat `ref`'s element is in (its nearest `.chat`, else the
 * window), in CSS pixels, measured again as it changes (the terminal panel
 * opening, the window resized).
 */
function useChatSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const chat = ref.current?.closest(".chat") as HTMLElement | null;
    const measure = () => {
      const r = chat?.getBoundingClientRect();
      const next = { width: r?.width || window.innerWidth, height: r?.height || window.innerHeight };
      setSize((was) => (was.width === next.width && was.height === next.height ? was : next));
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = chat && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(chat!);
    return () => { window.removeEventListener("resize", measure); ro?.disconnect(); };
  }, [ref]);
  return size;
}

/**
 * Grows the text area `ref` holds with `text`, up to `textCap` of its chat,
 * and shrinks it back as text goes (to one line once a message is sent).
 * Measured again whenever the text or the chat's size changes, since a
 * narrower chat wraps more.
 *
 * - Its height is whole lines plus its padding, exactly: scrollHeight is
 *   rounded to a pixel (34 for one 20.3px line and 11.7px of padding), so
 *   the lines are counted from it and the height worked out again. Adding a
 *   pixel or two instead put them all below the text, off the button's
 *   centre line.
 * - No scroll bar until the text is taller than the cap. It's measured with
 *   none (one would narrow the text and wrap it more, so the height would
 *   depend on whether one showed).
 * - Where the text was scrolled to is kept across the measure, so the height
 *   never jumps and the caret stays where the editor put it; with the caret
 *   at the end (typing on, or a paste), the end is shown.
 */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, text: string): void {
  const chat = useChatSize(ref);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const s = getComputedStyle(el);
    const line = lineHeight(s);
    const padding = (parseFloat(s.paddingTop) || 0) + (parseFloat(s.paddingBottom) || 0);
    const max = textCap(chat.height / zoomOf(el), line, padding);
    const top = el.scrollTop;
    el.style.overflowY = "hidden";
    el.style.height = "auto";
    const needed = Math.max(1, Math.round((el.scrollHeight - padding) / line)) * line + padding;
    const scrolls = needed > max;
    el.style.height = `${Math.min(needed, max)}px`;
    el.style.overflowY = scrolls ? "auto" : "hidden";
    el.scrollTop = scrolls && el.selectionEnd === el.value.length ? el.scrollHeight : top;
  }, [ref, text, chat]);
}
