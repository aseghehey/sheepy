import { useRef } from "react";
import { useLayer } from "./layers";

// /status in Sheepy's chat (Claude Code has none there): what Sheepy knows
// about the session, as a short list. Escape closes it wherever the focus
// is, as does a press outside it (layers.ts); the focus goes into it, and
// back to what had it once it closes.
export function StatusCard({ rows, onClose }: { rows: [string, string | null | undefined][]; onClose: () => void }) {
  const shown = rows.filter(([, v]) => v != null && String(v).trim() !== "");
  const box = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useLayer(box, () => onClose(), { focus: close });
  return (
    <div ref={box} className="question status-card" role="dialog" aria-label="Session status">
      <div className="question-head"><span>Status</span></div>
      <dl className="status-rows">
        {shown.map(([k, v]) => (
          <div key={k} className="status-row"><dt>{k}</dt><dd>{v}</dd></div>
        ))}
      </dl>
      <div className="question-keys"><button ref={close} onClick={onClose}>Close</button></div>
    </div>
  );
}

/** "12.3k of 200k (6%)", or "6%": how full a context is. */
export function contextText(c: { used?: number | null; window?: number | null; percent?: number } | null | undefined) {
  if (c?.percent != null) return `${Math.round(c.percent)}%`;
  if (!c || !Number.isFinite(c.used)) return null;
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n));
  return c.window ? `${k(c.used!)} of ${k(c.window)} (${Math.round((100 * c.used!) / c.window)}%)` : k(c.used!);
}
