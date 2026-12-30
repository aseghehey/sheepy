import { useLayoutEffect, useRef } from "react";
import type { Notes } from "./Annotations";

/**
 * The annotation open for editing, above the message box: its number, its
 * quote and its comment, ready to type in, and × to remove it. It stays
 * open while it's written; Done, Enter or Escape finish it, and it goes back
 * into the annotations badge (the focus back to the message box). Opened
 * from a row of the badge's menu, or a marker in the conversation through it;
 * while it's open, it isn't in the badge, and its marker brings the focus back to it.
 */
export function AnnotationEditor({ notes }: { notes: Notes }) {
  const i = notes.annos.findIndex((a) => a.id === notes.editing);
  const a = notes.annos[i];
  const input = useRef<HTMLInputElement>(null);
  // Opened (or asked for again, from its marker): its comment takes the focus, the caret at its end.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [a?.id, notes.opened]);
  if (!a) return null;
  const n = i + 1;
  const done = () => { notes.finish(); window.dispatchEvent(new Event("sheepy:focus-message")); };
  return (
    <div className="tray" role="group" aria-label={`Annotation ${n}`}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(); } }}>
      <div className="tray-head">
        <span>Annotation {n} goes with your next message</span>
        <button type="button" className="link" onClick={done}>Done</button>
      </div>
      <div className="tray-list">
        <div className={`tray-item ${notes.hot === a.id ? "hot" : ""}`} data-anno={a.id}>
          <span className="anno-num">{n}</span>
          <div className="quote-text">{a.quote}</div>
          <input ref={input} value={a.comment} placeholder="Comment" aria-label={`Comment on annotation ${n}`} spellCheck
            onFocus={() => notes.point(a.id, true)} onBlur={() => notes.point(a.id, false)}
            onChange={(e) => notes.update(a.id, e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); done(); } }} />
          <button type="button" className="x" aria-label={`Remove annotation ${n}`} title="Remove"
            onClick={() => { notes.remove(a.id); window.dispatchEvent(new Event("sheepy:focus-message")); }}>×</button>
        </div>
      </div>
    </div>
  );
}
