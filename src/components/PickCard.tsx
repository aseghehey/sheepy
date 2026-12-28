import { useRef, useState } from "react";
import type { AgentId } from "../lib/agents.js";
import { NO_EFFORT } from "../lib/models.js";
import { useOffers } from "./ModelMenu";
import { modelIn } from "../lib/modelSource.js";
import { useCapHeight } from "./badges/BadgePopover";

type Pick = "model" | "effort";

// Fail open: any model's id still goes, typed after /model.
const TYPE_ONE = "Type /model and a model's id to use another.";
type Choice = { id: string; label: string; note?: string };

// /model and /effort in Sheepy's chat: the choices as a card (the models its
// agent lists on that machine, lib/offers.ts, with the session's own; the
// efforts each takes), the current one marked. Picking one applies it; Esc or Close leaves it. It's
// held to the same height as a badge's popover (useCapHeight: 40% of the
// chat, 24rem at most), and only its list scrolls: its heading and Close stay.
//
// `efforts`: the ones its model takes now, as its session says ([] for a
// model with no effort setting), where it says. `onEffort`: the model card's
// way to the effort card, off (saying why) for a model with none.
export function PickCard({ what, agent, machine, current, efforts = null, onPick, onEffort, onClose }: {
  what: Pick; agent: AgentId; machine: string | null; current: { model: string | null; effort: string | null };
  efforts?: string[] | null;
  onPick: (change: { model?: string; effort?: string }) => Promise<void>; onEffort?: () => void; onClose: () => void;
}) {
  const { models, effortsOf, asking, error: unasked } = useOffers(agent, machine, current.model);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices: Choice[] = what === "model" ? models : (efforts ?? effortsOf(current.model)).map((e) => ({ id: e, label: e }));
  // The session's model as the list names it: a log says what an alias
  // stands for ("claude-sonnet-5-6" for "sonnet").
  const on = what === "model" ? modelIn(models, current.model)?.id ?? current.model : current.effort;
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
          <button key={c.id} className={`choice ${c.id === on ? "on" : ""}`} disabled={busy} autoFocus={n === 0} onClick={() => pick(c.id)}>
            <span className="choice-n">{n + 1}</span>
            <span className="choice-body"><span className="choice-label">{c.label}</span>{c.id !== c.label && <span className="choice-desc">{c.id}</span>}</span>
          </button>
        ))}
        {!choices.length && <div className="hint">{asking ? "Reading the models…" : what === "model" ? `Its models couldn't be read. ${TYPE_ONE}` : NO_EFFORT}</div>}
        {what === "model" && unasked && choices.length > 0 && <div className="hint">{`Its models couldn't be read just now: these are the ones it listed last. ${TYPE_ONE}`}</div>}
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
