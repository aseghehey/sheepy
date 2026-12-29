import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AgentId } from "../lib/agents.js";
import { NO_EFFORT, modelAlias, modelName } from "../lib/models.js";
import { modelIn, withCurrent } from "../lib/modelSource.js";
import { useOffers } from "./ModelMenu";
import { BadgePopover, useCapHeight } from "./badges/BadgePopover";
import { Menu, MenuItem } from "./Menu";
import { useMenuNav } from "./useMenuNav";

type Pick = "model" | "effort";

// Fail open: any model's id still goes, typed after /model.
const TYPE_ONE = "Type /model and a model's id to use another.";
type Choice = { id: string; label: string };

/** An effort as its segment says it: "medium" is "med", the rest as they are. */
export const effortShort = (effort: string) => (effort === "medium" ? "med" : effort);

/**
 * A model as its row says it: its name, and what's in brackets after it
 * ("1M context") as its quieter detail. The name is the one its agent gives
 * it ("Sonnet 5.5"), or, where that's only its id (Kiro's), as people say
 * the id (modelName: "claude-opus-5.5" is "Opus 5.5"); a 1M id with no
 * bracket says "1M context".
 */
export function modelRow(c: Choice): { name: string; more: string | null } {
  const named = c.label && c.label !== c.id ? c.label : modelName(c.id) ?? c.id;
  const bracket = /^(.*?)\s*\(([^)]+)\)$/.exec(named);
  if (bracket) return { name: bracket[1].replace(/\s*\(1M\)$/, ""), more: bracket[2] === "1M" ? "1M context" : bracket[2] };
  return { name: named, more: /\[1m\]$/i.test(c.id) ? "1M context" : null };
}

// /model and /effort in Sheepy's chat, and the model badge's picker: a Menu
// (components/Menu.tsx). Its models are the ones its agent lists on that
// machine (useOffers), with the session's own; a row each, the current one
// checked; the keys (useMenuNav) move along them and Enter picks one, which
// closes it. Under them, in the menu's footer, the efforts the current model
// takes as a segmented control, which changes it in place; none for a model
// without any. `what` "effort" (/effort typed): the efforts as the rows,
// one picked closing it, and why there's none for a model without.
// `efforts`: the ones its model takes now, as its session says ([] for a
// model with no effort setting), where it says. `anchor`: what it opened
// from (the model's badge), above which it floats (BadgePopover: Esc or a
// press outside closes it); else it's a card above the message box, never
// taller than a badge's popover (useCapHeight).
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
  const max = useCapHeight(card);
  const rows: Choice[] = what === "model" ? models : takes.map((e) => ({ id: e, label: e }));
  const chosen = what === "model" ? mine?.id ?? current.model : effort;
  const at = rows.findIndex((c) => c.id === chosen);
  const nameOf = (c: Choice) => (what === "model" ? modelRow(c).name : c.label);

  const apply = async (change: { model?: string; effort?: string }, close: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await onPick(change);
      if (close) onClose();
      else { setEffortNow(change.effort ?? null); setBusy(false); }
    } catch (e) { setError(String(e)); setBusy(false); }
  };
  const pick = (i: number) => {
    const c = rows[i];
    if (!c) return;
    if (what === "model") apply({ model: c.id }, true);
    else apply({ effort: c.id }, true);
  };
  const nav = useMenuNav({ count: rows.length, onPick: pick, labelOf: (i) => nameOf(rows[i]), disabled: () => busy, initial: Math.max(0, at), holdsFocus: true });

  // Inline, the list takes the focus as it opens (in a popover, BadgePopover
  // gives it to its first focusable part: the list).
  useEffect(() => {
    if (!anchor) (card.current?.querySelector(".menu-list") as HTMLElement | null)?.focus({ preventScroll: true });
  }, [anchor]);

  // Along the efforts with ← and →, Home and End.
  const along = (e: KeyboardEvent<HTMLElement>) => {
    const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const now = all.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === "ArrowRight" ? Math.min(all.length - 1, now + 1) : e.key === "ArrowLeft" ? Math.max(0, now - 1)
      : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : null;
    if (to == null || !all.length) return;
    e.preventDefault();
    all[to].focus();
  };

  const hint = what === "model"
    ? !rows.length ? (asking ? "Reading the models…" : `Its models couldn't be read. ${TYPE_ONE}`)
      : unasked ? `Its models couldn't be read just now: these are the ones it listed last. ${TYPE_ONE}` : null
    : !rows.length ? (efforts == null && asking ? "Reading the models…" : NO_EFFORT) : null;
  const segments = what === "model" && takes.length > 0 && (
    <div className="pick-efforts" role="radiogroup" aria-label="Effort" onKeyDown={along}>
      {takes.map((t) => (
        <button key={t} type="button" role="radio" aria-checked={t === effort} title={`Effort: ${t}`} disabled={busy}
          onClick={() => { if (t !== effort) apply({ effort: t }, false); }}>{effortShort(t)}</button>
      ))}
    </div>
  );
  const footer = hint || segments || error ? (
    <>
      {hint && <div className="pick-note">{hint}</div>}
      {segments}
      {error && <div className="banner pick-error">{error}</div>}
    </>
  ) : undefined;
  const label = what === "model" ? "Choose the model" : "Choose the effort";
  const body = (
    <Menu label={what === "model" ? "Models" : "Efforts"} header={what === "model" ? "Model" : "Effort"} footer={footer} listProps={nav.listProps}>
      {rows.map((c, i) => {
        const { name, more } = what === "model" ? modelRow(c) : { name: c.label, more: null };
        return <MenuItem key={c.id} {...nav.itemProps(i)} detail={more ?? undefined} selected={c.id === chosen}>{name}</MenuItem>;
      })}
    </Menu>
  );
  // Opened once its agent's list is known (asking: nothing is yet, not even
  // a list kept): BadgePopover places itself as it opens, by its size then,
  // so it opens at its whole size, above the badge.
  if (anchor) return asking && what === "model" ? null
    : <BadgePopover key={what} anchor={anchor} label={label} onClose={onClose} className="pick-pop">{body}</BadgePopover>;
  return (
    <div ref={card} className="question pick-card" style={max != null ? { maxHeight: max } : undefined} role="dialog" aria-label={label}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      {body}
    </div>
  );
}
