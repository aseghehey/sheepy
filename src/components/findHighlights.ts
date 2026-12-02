import { useEffect, type RefObject } from "react";
import { matchRanges } from "../lib/find.js";

/** Whether this window can highlight text without changing it (CSS Custom Highlights). */
export const canHighlight = () => typeof (globalThis as any).CSS?.highlights?.set === "function" && typeof (globalThis as any).Highlight === "function";

/**
 * Highlights just the searched-for words in the conversation under `root`:
 * every match ("sheepy-find"), and those in the entry being looked at
 * ("sheepy-find-current", its data-index). Drawn over the text, so the
 * messages themselves aren't changed; drawn again as messages scroll into
 * view or change.
 */
export function useFindHighlights(root: RefObject<HTMLElement | null>, words: string[], current: number | null) {
  const key = words.join("\u0000");
  useEffect(() => {
    const el = root.current;
    if (!el || !canHighlight()) return;
    const api = (globalThis as any).CSS.highlights;
    const H = (globalThis as any).Highlight;
    const clear = () => { api.delete("sheepy-find"); api.delete("sheepy-find-current"); };
    if (!words.length) { clear(); return; }
    let frame = 0;
    const paint = () => {
      frame = 0;
      const all: Range[] = [];
      const now: Range[] = [];
      el.querySelectorAll(".entry").forEach((entry) => {
        const here = current != null && entry.getAttribute("data-index") === String(current);
        const walk = document.createTreeWalker(entry, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          // Not the message's own buttons (Copy).
          if ((n.parentElement as HTMLElement | null)?.closest("button")) continue;
          for (const [s, e] of matchRanges(n.nodeValue ?? "", words)) {
            const r = document.createRange();
            r.setStart(n, s);
            r.setEnd(n, e);
            (here ? now : all).push(r);
          }
        }
      });
      api.set("sheepy-find", new H(...all));
      api.set("sheepy-find-current", new H(...now));
    };
    paint();
    const watch = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(paint); });
    watch.observe(el, { childList: true, subtree: true, characterData: true });
    return () => { watch.disconnect(); if (frame) cancelAnimationFrame(frame); clear(); };
  }, [root, key, current]);
}
