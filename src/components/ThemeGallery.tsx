import { useEffect, useRef, useState } from "react";
import { themesFor } from "../lib/view.js";
import { useReturnFocus } from "./focus";

type Tone = "all" | "light" | "dark";

// Every theme as a small picture of the window in its colours. Pointing at
// one (or tabbing to it) shows it on the whole window; clicking keeps it.
// Leaving the gallery puts back the theme that was kept.
export function ThemeGallery({ theme, onPick, onClose }: { theme: string; onPick: (id: string) => void; onClose: () => void }) {
  const [tone, setTone] = useState<Tone>("all");
  const [preview, setPreview] = useState<string | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const kept = useRef(theme);
  kept.current = theme;
  useReturnFocus(true);
  useEffect(() => {
    document.documentElement.dataset.theme = preview ?? theme;
  }, [preview, theme]);
  // However it closes, the window ends in the kept theme.
  useEffect(() => () => { document.documentElement.dataset.theme = kept.current; }, []);
  useEffect(() => { grid.current?.querySelector<HTMLButtonElement>("button[aria-pressed='true']")?.focus(); }, []);

  const shown = themesFor(tone);
  const families = [...new Set(shown.map((t) => t.family))];
  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="palette theme-gallery" role="dialog" aria-modal="true" aria-label="Themes">
        <div className="tg-head">
          <div className="palette-title">Themes</div>
          <div className="seg" role="group" aria-label="Show">
            {(["all", "light", "dark"] as Tone[]).map((t) => (
              <button key={t} className={tone === t ? "on" : ""} aria-pressed={tone === t} aria-label={t === "all" ? "All themes" : `${t === "light" ? "Light" : "Dark"} themes only`} onClick={() => setTone(t)}>{t === "all" ? "All" : t === "light" ? "Light" : "Dark"}</button>
            ))}
          </div>
          <button className="link" onClick={onClose}>Done</button>
        </div>
        <div className="tg-grid" ref={grid} onMouseLeave={() => setPreview(null)}>
          {families.map((family) => (
            <section key={family} className="tg-family" aria-label={family}>
              <div className="pop-heading">{family}</div>
              <div className="tg-cards">
                {shown.filter((t) => t.family === family).map((t) => (
                  <button key={t.id} className={`tg-card ${t.id === theme ? "on" : ""}`} aria-pressed={t.id === theme} aria-label={t.label}
                    onMouseEnter={() => setPreview(t.id)} onFocus={() => setPreview(t.id)} onBlur={() => setPreview(null)}
                    onClick={() => { onPick(t.id); setPreview(null); }}>
                    {t.id === "system"
                      ? <span className="tg-split"><Shot id="light" /><Shot id="dark" /></span>
                      : <Shot id={t.id} />}
                    <span className="tg-name">{t.label}</span>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The window in one theme's colours: sidebar, your message, a reply, code, the status dots. */
function Shot({ id }: { id: string }) {
  return (
    <span className="tg-shot" data-theme-preview={id} aria-hidden="true">
      <span className="tg-side"><i className="on" /><i /><i /></span>
      <span className="tg-main">
        <span className="tg-mine">Fix the build</span>
        <span className="tg-text">Done. Tests pass.</span>
        <span className="tg-code"><b className="kw">const</b> <b className="fn">ok</b> = <b className="str">"yes"</b><b className="com"> // 3</b></span>
        <span className="tg-dots"><i className="working" /><i className="blocked" /><i className="done" /></span>
      </span>
    </span>
  );
}
