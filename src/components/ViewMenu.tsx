import { useEffect, useRef, useState } from "react";
import { FONTS, SIZES, WIDTHS, ZOOMS, THEMES, GROUPINGS, parseView, stepZoom, isSidebarKey, DEFAULT_VIEW } from "../lib/view.js";
import { NAMINGS } from "../lib/names.js";

export type View = typeof DEFAULT_VIEW;

/** The view, kept across sessions and restarts; ⌘+ / ⌘− / ⌘0 zoom the conversation. */
export function useView() {
  const [view, setViewState] = useState<View>(() => parseView(localStorage.getItem("view")));
  const setView = (change: Partial<View>) => setViewState((v) => {
    const next = { ...v, ...change };
    localStorage.setItem("view", JSON.stringify(next));
    return next;
  });
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSidebarKey(e)) { e.preventDefault(); setViewState((v) => save({ ...v, sidebar: !v.sidebar })); return; }
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      if (e.key === "=" || e.key === "+") { e.preventDefault(); setViewState((v) => save({ ...v, zoom: stepZoom(v.zoom, 1) })); }
      else if (e.key === "-") { e.preventDefault(); setViewState((v) => save({ ...v, zoom: stepZoom(v.zoom, -1) })); }
      else if (e.key === "0") { e.preventDefault(); setViewState((v) => save({ ...v, zoom: 1 })); }
    };
    const save = (v: View) => { localStorage.setItem("view", JSON.stringify(v)); return v; };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  // Light, dark, or as the Mac is set.
  useEffect(() => { document.documentElement.dataset.theme = view.theme; }, [view.theme]);
  return [view, setView] as const;
}

// "Aa": font, text size, column width and zoom.
export function ViewMenu({ view, setView }: { view: View; setView: (c: Partial<View>) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className="view-menu" ref={box}>
      <button className={`head-btn ${open ? "on" : ""}`} title="Font, width, appearance, sidebar, names and zoom" onClick={() => setOpen(!open)}>Aa</button>
      {open && (
        <div className="popover">
          <div className="pop-heading">Font</div>
          <span className="select pop-select">
            <select aria-label="Font" value={view.font} onChange={(e) => setView({ font: e.target.value })}>
              {FONTS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            </select>
          </span>
          <div className="pop-heading">Text size</div>
          <div className="pop-row">
            <select aria-label="Text size" value={view.size} onChange={(e) => setView({ size: Number(e.target.value) })}>
              {SIZES.map((s) => <option key={s} value={s}>{s === 14 ? "14 px (default)" : `${s} px`}</option>)}
            </select>
          </div>
          <div className="pop-heading">Width</div>
          <div className="seg">
            {WIDTHS.map((w) => (
              <button key={w.id} className={view.width === w.id ? "on" : ""} onClick={() => setView({ width: w.id })}>{w.label}</button>
            ))}
          </div>
          <div className="pop-heading">Appearance</div>
          <span className="select pop-select">
            <select aria-label="Theme" value={view.theme} onChange={(e) => setView({ theme: e.target.value })}>
              {[...new Set(THEMES.map((t) => t.family))].map((family) => (
                <optgroup key={family} label={family === "Sheepy" ? "Sheepy" : family}>
                  {THEMES.filter((t) => t.family === family).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </optgroup>
              ))}
            </select>
          </span>
          <button className="link pop-link" onClick={() => { setOpen(false); window.dispatchEvent(new Event("sheepy:themes")); }}>All themes…</button>
          <div className="pop-heading">Sidebar</div>
          <div className="seg">
            {GROUPINGS.map((g) => (
              <button key={g.id} className={view.groupBy === g.id ? "on" : ""} onClick={() => setView({ groupBy: g.id })}>{g.id === "folder" ? "By folder" : "Newest first"}</button>
            ))}
          </div>
          <div className="pop-heading">New sessions' names</div>
          <div className="seg">
            {NAMINGS.map((n) => (
              <button key={n.id} className={view.naming === n.id ? "on" : ""} title={n.id === "random" ? "A cheese and an animal, like “Manchego Axolotl”" : "Named from the first message"}
                onClick={() => setView({ naming: n.id })}>{n.id === "random" ? "Random" : "From the chat"}</button>
            ))}
          </div>
          <div className="pop-heading">Zoom</div>
          <div className="pop-row">
            <select value={view.zoom} onChange={(e) => setView({ zoom: Number(e.target.value) })}>
              {ZOOMS.map((z) => <option key={z} value={z}>{Math.round(z * 100)}%</option>)}
            </select>
          </div>
          <div className="pop-hint">⌘+ and ⌘− zoom, ⌘0 resets</div>
        </div>
      )}
    </div>
  );
}
