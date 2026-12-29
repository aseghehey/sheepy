// /status in Sheepy's chat (Claude Code has none there): what Sheepy knows
// about the session, as a short list.
export function StatusCard({ rows, onClose }: { rows: [string, string | null | undefined][]; onClose: () => void }) {
  const shown = rows.filter(([, v]) => v != null && String(v).trim() !== "");
  return (
    <div className="question status-card" role="dialog" aria-label="Session status"
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="question-head"><span>Status</span></div>
      <dl className="status-rows">
        {shown.map(([k, v]) => (
          <div key={k} className="status-row"><dt>{k}</dt><dd>{v}</dd></div>
        ))}
      </dl>
      <div className="question-keys"><button onClick={onClose}>Close</button></div>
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
