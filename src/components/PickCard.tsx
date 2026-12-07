import { useEffect, useState } from "react";
import { EFFORTS, MODEL_CHOICES } from "../lib/models.js";
import { codexModelsOf } from "./ModelMenu";

type Pick = "model" | "effort";
type Choice = { id: string; label: string; note?: string };

// /model and /effort in Sheepy's chat: the choices as a card (Claude Code's
// aliases, Codex's own models on that machine; the efforts each takes), the
// current one marked. Picking one applies it; Esc or Close leaves it.
export function PickCard({ what, agent, machine, current, onPick, onClose }: {
  what: Pick; agent: "claude" | "codex"; machine: string | null; current: { model: string | null; effort: string | null };
  onPick: (change: { model?: string; effort?: string }) => Promise<void>; onClose: () => void;
}) {
  const [codex, setCodex] = useState<{ slug: string; name: string; efforts: string[] }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (agent !== "codex") return;
    let alive = true;
    codexModelsOf(machine).then((m) => { if (alive) setCodex(m); }).catch(() => {});
    return () => { alive = false; };
  }, [agent, machine]);
  const choices: Choice[] = what === "model"
    ? agent === "codex" ? codex.map((m) => ({ id: m.slug, label: m.name })) : MODEL_CHOICES.filter((m) => m.id !== "default").map((m) => ({ id: m.id, label: m.label }))
    : (agent === "codex" ? (codex.find((m) => m.slug === current.model)?.efforts ?? [...new Set(codex.flatMap((m) => m.efforts))]) : EFFORTS).map((e) => ({ id: e, label: e }));
  const on = what === "model" ? current.model : current.effort;
  const pick = async (id: string) => {
    setBusy(true);
    setError(null);
    try { await onPick(what === "model" ? { model: id } : { effort: id }); onClose(); } catch (e) { setError(String(e)); setBusy(false); }
  };
  return (
    <div className="question pick-card" role="dialog" aria-label={what === "model" ? "Choose the model" : "Choose the effort"}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="question-head"><span>{what === "model" ? "Model" : "Effort"}</span></div>
      <div className="choices">
        {choices.map((c, n) => (
          <button key={c.id} className={`choice ${c.id === on || c.label === on ? "on" : ""}`} disabled={busy} autoFocus={n === 0} onClick={() => pick(c.id)}>
            <span className="choice-n">{n + 1}</span>
            <span className="choice-body"><span className="choice-label">{c.label}</span>{c.id !== c.label && <span className="choice-desc">{c.id}</span>}</span>
          </button>
        ))}
        {!choices.length && <div className="hint">Reading the models…</div>}
      </div>
      {error && <div className="banner">{error}</div>}
      <div className="question-keys"><button onClick={onClose}>Close</button></div>
    </div>
  );
}
