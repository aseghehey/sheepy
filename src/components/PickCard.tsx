import { useRef, useState } from "react";
import type { AgentId } from "../lib/agents.js";
import { useOffers } from "./ModelMenu";
import { useCapHeight } from "./badges/BadgePopover";

type Pick = "model" | "effort";
type Choice = { id: string; label: string; note?: string };

// /model and /effort in Sheepy's chat: the choices as a card (Claude Code's
// aliases, the models another agent offers on that machine; the efforts each takes), the
// current one marked. Picking one applies it; Esc or Close leaves it. It's
// held to the same height as a badge's popover (useCapHeight: 40% of the
// chat, 24rem at most), and only its list scrolls: its heading and Close stay.
export function PickCard({ what, agent, machine, current, onPick, onClose }: {
  what: Pick; agent: AgentId; machine: string | null; current: { model: string | null; effort: string | null };
  onPick: (change: { model?: string; effort?: string }) => Promise<void>; onClose: () => void;
}) {
  const { models, effortsOf, asking } = useOffers(agent, machine);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices: Choice[] = what === "model" ? models : effortsOf(current.model).map((e) => ({ id: e, label: e }));
  const on = what === "model" ? current.model : current.effort;
  const card = useRef<HTMLDivElement>(null);
  const max = useCapHeight(card);
  const pick = async (id: string) => {
    setBusy(true);
    setError(null);
    try { await onPick(what === "model" ? { model: id } : { effort: id }); onClose(); } catch (e) { setError(String(e)); setBusy(false); }
  };
  return (
    <div ref={card} className="question pick-card" style={max != null ? { maxHeight: max } : undefined} role="dialog" aria-label={what === "model" ? "Choose the model" : "Choose the effort"}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="question-head"><span>{what === "model" ? "Model" : "Effort"}</span></div>
      <div className="choices popover-scroll">
        {choices.map((c, n) => (
          <button key={c.id} className={`choice ${c.id === on || c.label === on ? "on" : ""}`} disabled={busy} autoFocus={n === 0} onClick={() => pick(c.id)}>
            <span className="choice-n">{n + 1}</span>
            <span className="choice-body"><span className="choice-label">{c.label}</span>{c.id !== c.label && <span className="choice-desc">{c.id}</span>}</span>
          </button>
        ))}
        {!choices.length && <div className="hint">{asking ? "Reading the models…" : what === "model" ? "Its models couldn't be read." : "This model has no efforts to choose from."}</div>}
      </div>
      {error && <div className="banner">{error}</div>}
      <div className="question-keys"><button onClick={onClose}>Close</button></div>
    </div>
  );
}
