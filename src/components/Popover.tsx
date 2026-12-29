import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLayer } from "./layers";

// A small card that opens from what was pressed (a badge above the message
// box), above it and anchored to it, floating over the chat: on the window
// always (its left edge moved in, its height kept to the room above, the
// rest scrolled), growing upward as what's in it grows. Escape and a press
// outside close it (layers.ts), the focus goes into it as it opens and
// back to what opened it as it closes.
export function Popover({ anchor, label, onClose, children, className = "" }: {
  anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode; className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(anchor);
  opener.current = anchor;
  const [at, setAt] = useState<{ left: number; bottom: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const width = box.current?.offsetWidth ?? 0;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      setAt({ left, bottom: window.innerHeight - r.top + 6, maxHeight: Math.max(120, r.top - 14) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  // The focus goes to what's chosen in it, else the first thing to press.
  const into = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { into.current = box.current?.querySelector<HTMLElement>("button.on, input, button:not(:disabled)") ?? box.current; }, []);
  useLayer(box, () => onClose(), { anchor: opener, focus: into });
  return createPortal(
    <div ref={box} className={`badge-pop popover ${className}`} role="dialog" aria-label={label}
      style={at ? { left: at.left, bottom: at.bottom, maxHeight: at.maxHeight } : { visibility: "hidden" }}>
      {children}
    </div>,
    document.body,
  );
}
