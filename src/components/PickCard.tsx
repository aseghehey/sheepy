import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AgentId } from "../lib/agents.js";
import { NO_EFFORT, modelAlias, modelName } from "../lib/models.js";
import { modelIn, withCurrent } from "../lib/modelSource.js";
import { useOffers } from "./ModelMenu";
import { BadgePopover, useCapHeight } from "./badges/BadgePopover";

type Pick = "model" | "effort";

// Fail open: any model's id still goes, typed after /model.
const TYPE_ONE = "Type /model and a model's id to use another.";
type Choice = { id: string; label: string; note?: string };

/** An effort as its segment says it: "medium" is "med", the rest as they are. */
export const effortShort = (effort: string) => (effort === "medium" ? "med" : effort);

/**
 * A model as its row says it: its short name (modelName), and what's in
 * brackets after it ("1M context") as a dim second part, from its label or
 * else from its id ("[1m]").
 */
export function modelRow(c: Choice): { name: string; more: string | null } {
  const bracket = /^(.*?)\s*\(([^)]+)\)$/.exec(c.label);
  const long = /\[1m\]$/i.test(c.id);
  const name = (modelName(c.id) ?? c.label).replace(/\s*\(1M\)$/, "");
  return { name, more: bracket ? bracket[2] : long ? "1M context" : null };
}

const CHECK = (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
);

// /model and /effort in Sheepy's chat, and the model badge's picker: a
// compact card. Its models (Claude Code's aliases, the models another agent
// offers on that machine) in one list, the only part that scrolls
// (.popover-scroll), each a short row with a check on the current one; the
// arrow keys, Home and End move along them and Enter picks one, which
// closes it. Below them, the efforts the current model takes as one
// segmented control, which changes it in place; none for a model without
// any. Esc or a press outside closes it (BadgePopover's, from the badge).
// `what` "effort" (/effort typed): the effort control alone, saying why
// there's none for a model without. `efforts`: the ones its model takes now,
// as its session says ([] for a model with no effort setting), where it
// says. `anchor`: what it opened from (the model's badge), above which it
// floats over the chat; else it's a card above the message box. It's never
// taller than a badge's popover (useCapHeight; BadgePopover caps itself).
export function PickCard({ what, agent, machine, current, efforts = null, onPick, onClose, anchor = null }: {
  what: Pick; agent: AgentId; machine: string | null; current: { model: string | null; effort: string | null };
  efforts?: string[] | null;
  onPick: (change: { model?: string; effort?: string }) => Promise<void>; onClose: () => void;
  anchor?: HTMLElement | null;
}) {
  const { models: listed, effortsOf, asking, error: unasked } = useOffers(agent, machine);
  // The session's model as the list names it (modelIn: by its id, or the
  // model an alias stands for), else the alias a full id is under
  // ("claude-opus-5-5[1m]", "opus[1m]"); else it's added to the list.
  const mine = modelIn(listed, current.model) ?? modelIn(listed, modelAlias(current.model));
  const models = mine ? listed : withCurrent(listed, current.model);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The effort as just changed here, till the session says it.
  const [effortNow, setEffortNow] = useState<string | null>(null);
  const takes = efforts ?? mine?.efforts ?? effortsOf(current.model);
  const effort = effortNow ?? current.effort;
  const card = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const max = useCapHeight(card);
  const choices: Choice[] = what === "model" ? models : [];
  const chosenId = mine?.id ?? (current.model && choices.some((c) => c.id === current.model) ? current.model : null);
  const on = (c: Choice) => c.id === chosenId;

  // The current model's row has the focus as it opens (after the card has
  // put it on its first control), in view.
  const shown = choices.length > 0;
  useEffect(() => {
    if (!shown) return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>(".pick-row") ?? [])];
    const to = rows.find((r) => r.getAttribute("aria-selected") === "true") ?? rows[0];
    to?.focus({ preventScroll: true });
    to?.scrollIntoView?.({ block: "nearest" });
  }, [shown]);

  const apply = async (change: { model?: string; effort?: string }) => {
    setBusy(true);
    setError(null);
    try {
      await onPick(change);
      if (change.model) onClose();
      else { setEffortNow(change.effort ?? null); setBusy(false); }
    } catch (e) { setError(String(e)); setBusy(false); }
  };
  // Up and down the rows (or along the segments), as the agent picker's.
  const move = (e: KeyboardEvent<HTMLElement>, selector: string, keys: [string, string]) => {
    const all = [...(e.currentTarget.querySelectorAll<HTMLElement>(selector))];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = e.key === keys[1] ? Math.min(all.length - 1, at + 1) : e.key === keys[0] ? Math.max(0, at - 1)
      : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : null;
    if (to == null || !all.length) return;
    e.preventDefault();
    all[to].focus();
    all[to].scrollIntoView?.({ block: "nearest" });
  };

  const label = what === "model" ? "Choose the model" : "Choose the effort";
  const body = (
    <>
      <div className="pick-head">{what === "model" ? "Model" : "Effort"}</div>
      {what === "model" && (
        <div className="pick-list popover-scroll" ref={list} role="listbox" aria-label="Models" onKeyDown={(e) => {
          // Enter picks the row it's on (here, so it's picked once, not also as the button's click).
          const row = (e.target as HTMLElement).closest?.(".pick-row") as HTMLButtonElement | null;
          if (e.key === "Enter" && row && !row.disabled) { e.preventDefault(); row.click(); return; }
          move(e, ".pick-row", ["ArrowUp", "ArrowDown"]);
        }}>
          {choices.map((c) => {
            const { name, more } = modelRow(c);
            const chosen = on(c);
            return (
              <button key={c.id} type="button" role="option" aria-label={more ? `${name}, ${more}` : name} aria-selected={chosen} className={`pick-row${chosen ? " chosen" : ""}`} disabled={busy} title={c.id}
                onMouseEnter={(e) => e.currentTarget.focus({ preventScroll: true })} onClick={() => apply({ model: c.id })}>
                <span className="pick-name">{name}</span>
                {more && <span className="pick-more">{more}</span>}
                <span className="pick-check">{chosen ? CHECK : null}</span>
              </button>
            );
          })}
          {!choices.length && <div className="pick-hint">{asking ? "Reading the models…" : `Its models couldn't be read. ${TYPE_ONE}`}</div>}
          {unasked && choices.length > 0 && <div className="pick-hint">{`Its models couldn't be read just now: these are the ones it listed last. ${TYPE_ONE}`}</div>}
        </div>
      )}
      {takes.length > 0 ? (
        <div className="pick-effort" role="radiogroup" aria-label="Effort" onKeyDown={(e) => move(e, "button", ["ArrowLeft", "ArrowRight"])}>
          {takes.map((t) => (
            <button key={t} type="button" role="radio" aria-checked={t === effort} title={`Effort: ${t}`} disabled={busy}
              onClick={() => { if (t !== effort) apply({ effort: t }); }}>{effortShort(t)}</button>
          ))}
        </div>
      ) : what === "effort" && <div className="pick-hint">{efforts == null && asking ? "Reading the models…" : NO_EFFORT}</div>}
      {error && <div className="banner pick-error">{error}</div>}
    </>
  );
  // Opened once its choices are read: BadgePopover places itself as it
  // opens, by its size then, so it opens at its whole size, above the badge.
  if (anchor) return asking && what === "model" && !choices.length ? null
    : <BadgePopover key={what} anchor={anchor} label={label} onClose={onClose} className="pick-pop">{body}</BadgePopover>;
  return (
    <div ref={card} className="question pick-card" style={max != null ? { maxHeight: max } : undefined} role="dialog" aria-label={label}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      {body}
    </div>
  );
}
