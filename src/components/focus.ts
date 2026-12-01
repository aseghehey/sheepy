import { useEffect, useRef } from "react";

/** While `open`, remembers what had the focus; on closing, gives it back. */
export function useReturnFocus(open: boolean) {
  const was = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    was.current = document.activeElement as HTMLElement | null;
    return () => { const el = was.current; if (el && document.contains(el)) setTimeout(() => el.focus(), 0); };
  }, [open]);
}
