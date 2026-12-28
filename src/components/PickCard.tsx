import { useState } from "react";
import type { AgentId } from "../lib/agents.js";
import { NO_EFFORT } from "../lib/models.js";
import { useOffers } from "./ModelMenu";

type Pick = "model" | "effort";
type Choice = { id: string; label: string; note?: string };

// /model and /effort in Sheepy's chat: the choices as a card (Claude Code's
// aliases, the models another agent offers on that machine; the efforts each takes), the
// current one marked. Picking one applies it; Esc or Close leaves it.
// `efforts`: the ones its model takes now, as its session says ([] for a
// model with no effort setting), where it says. `onEffort`: the model card's
// way to the effort card, off (saying why) for a model with none.
export function PickCard({ what, agent, machine, current, efforts = null, onPick, onEffort, onClose }: {
  what: Pick; agent: AgentId; machine: string | null; current: { model: string | null; effort: string | null };
  efforts?: string[] | null;
  onPick: (change: { model?: string; effort?: string }) => Promise<void>; onEffort?: () => void; onClose: () => void;
}) {
  const { models, effortsOf, asking } = useOffers(agent, machine);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices: Choice[] = what === "model" ? models : (efforts ?? effortsOf(current.model)).map((e) => ({ id: e, label: e }));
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
        {!choices.length && <div className="hint">{asking ? "Reading the models…" : what === "model" ? "Its models couldn't be read." : NO_EFFORT}</div>}
      </div>
      {error && <div className="banner">{error}</div>}
      <div className="question-keys">
        {what === "model" && onEffort && (efforts?.length === 0
          ? <button disabled title={NO_EFFORT}>Effort…</button>
          : <button disabled={busy} onClick={onEffort}>Effort…</button>)}
        <button onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
