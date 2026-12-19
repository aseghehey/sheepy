import { useEffect, useRef } from "react";

// What a dialog that just closed is giving the focus back to. A dialog
// opened by another one's command (⌘K → Keyboard shortcuts…) opens after
// the first one's field has gone, with the focus nowhere: it gives the
// focus back to this instead.
let returning: HTMLElement | null = null;

const nothingFocused = () => !document.activeElement || document.activeElement === document.body;

/**
 * While `open`, remembers what had the focus; on closing, gives it back.
 * It gives it back only if nothing else took it meanwhile, such as a
 * dialog or the find bar that the closing dialog's command opened.
 */
export function useReturnFocus(open: boolean) {
  const was = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    was.current = nothingFocused() ? returning : (document.activeElement as HTMLElement);
    return () => {
      const el = was.current;
      if (!el || !document.contains(el)) return;
      returning = el;
      // Once the dialog has left the page, which leaves the focus on the body.
      setTimeout(() => {
        if (returning === el) returning = null;
        if (nothingFocused() && document.contains(el)) el.focus();
      }, 0);
    };
  }, [open]);
}
