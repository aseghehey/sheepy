import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { core } from "../lib/core";
import { agentRows, agentStore, recentAgents } from "../lib/claudeAgents.js";
import { AgentIcon } from "./icons";
import { useLayer } from "./layers";

type Agent = { name: string; description: string; source: "user" | "project" | "plugin"; plugin: string | null };
type List = { agents: Agent[]; skipped: { path: string; why: string }[]; partial: boolean };
type Row = { kind: "default" } | { kind: "agent"; agent: Agent; heading: string };

// Kept while Sheepy runs: what each machine and folder has, for a short while.
let store = agentStore((machine: string | null, folder: string) => core.claudeAgents(machine, folder));
/** Forgets every machine's agents (for tests). */
export function forgetAgents() {
  store = agentStore((machine: string | null, folder: string) => core.claudeAgents(machine, folder));
}

const CHECK = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>;

/** What New session's agent row says of the agents there, while none is chosen. */
export function agentsSummary(list: List | null, error: string | null, place: string): string {
  if (!list) return error ? `None · couldn't read the agents on ${place}` : `Looking on ${place}…`;
  const n = list.agents.length;
  if (!n) return `No agents on ${place}`;
  return n === 1 ? `None · choose the one agent on ${place}` : `None · choose one of ${n} agents on ${place}`;
}

/**
 * Which Claude Code agent a new session runs as (`claude --agent <name>`):
 * a row of its own in New session, under the other choices, saying how
 * many agents there are for the host and folder (asked as they settle);
 * a click, or ⌘J (`openKey`), opens a searchable list of them — the ones
 * chosen lately, then yours, this project's and each enabled plugin's —
 * or None. Asked again each time it opens; what was known shows meanwhile.
 */
export function AgentChoice({ machine, folder, value, onChange, disabled = false, openKey = 0 }: {
  machine: string | null; folder: string; value: string | null;
  onChange: (name: string | null) => void; disabled?: boolean;
  /** Changed to open the list (New session's ⌘J). */
  openKey?: number;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const place = machine || "this computer";
  const [known, setKnown] = useState<{ list: List | null; error: string | null }>(() => ({ list: store.look(machine, folder).list, error: null }));
  // The agents for the host and folder, once the folder's settled.
  useEffect(() => {
    const now = store.look(machine, folder);
    setKnown({ list: now.list, error: null });
    if (!now.stale) return;
    let alive = true;
    const t = setTimeout(() => {
      store.ask(machine, folder).then((r: any) => { if (alive) setKnown(r.error ? { list: store.look(machine, folder).list, error: r.error } : { list: r.list, error: null }); });
    }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [machine, folder, open]);
  useEffect(() => { if (openKey && !disabled) { setOpen(true); button.current?.focus(); } }, [openKey]);
  const chosen = value ? known.list?.agents.find((a) => a.name === value) : null;
  return (
    <>
      <button ref={button} type="button" className={`agent-choice ${value ? "chosen" : ""}`} disabled={disabled}
        aria-haspopup="listbox" aria-expanded={open} aria-label={`Claude agent: ${value ?? "none"}`}
        title={value ? `The new session runs as Claude Code's ${value} agent` : "Run the new session as one of Claude Code's agents (⌘J)"}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === "ArrowDown" && !open) { e.preventDefault(); setOpen(true); } }}>
        <span className="agent-choice-icon"><AgentIcon size={14} /></span>
        <span className="agent-choice-label">Claude agent</span>
        <span className="agent-choice-value">
          {value ? <><b>{value}</b>{chosen?.description ? <span className="agent-choice-desc"> · {chosen.description}</span> : null}</> : agentsSummary(known.list, known.error, place)}
        </span>
        <span className="keys"><kbd>⌘</kbd><kbd>J</kbd></span>
      </button>
      {open && <AgentList anchor={button} machine={machine} folder={folder} place={place} value={value} align="left"
        onPick={(name) => { onChange(name); setOpen(false); button.current?.focus(); }}
        onClose={(refocus) => { setOpen(false); if (refocus) button.current?.focus(); }} />}
    </>
  );
}

/**
 * The list of Claude Code's agents for `machine` and `folder`, under
 * `anchor`: searchable, by keyboard too; `value` the one chosen (null:
 * none). `title`: what it's for, said above the search ("Switch to…").
 * `align`: its left edge with the anchor's (and at least as wide), or its
 * right edge just inside the palette's or the anchor's. `inside`: it's in a
 * card that places it (badges/BadgePopover.tsx, from a badge), so it's drawn
 * where it is, not placed by its anchor: the card's one .popover-scroll part,
 * where only its list scrolls as the card's height is capped.
 */
export function AgentList({ anchor, machine, folder, place, value, onPick, onClose, title = null, align = "right", inside = false }: {
  anchor: React.RefObject<HTMLElement | null>; machine: string | null; folder: string; place: string; value: string | null;
  onPick: (name: string | null) => void; onClose: (refocus: boolean) => void; title?: string | null; align?: "left" | "right";
  inside?: boolean;
}) {
  const known = store.look(machine, folder);
  const [list, setList] = useState<List | null>(known.list);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(known.stale);
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [at, setAt] = useState<{ left: number; top: number; width: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  const recent = useMemo(() => recentAgents(localStorage), []);

  const ask = () => {
    setAsking(true);
    setError(null);
    let alive = true;
    store.ask(machine, folder).then((r: any) => {
      if (!alive) return;
      setAsking(false);
      if (r.error) setError(r.error);
      else setList(r.list);
    });
    return () => { alive = false; };
  };
  useEffect(() => (known.stale ? ask() : undefined), []);

  // Under its button, kept on the window (it opens out of the palette, so
  // the palette's edge doesn't cut it off). Its right edge just inside the
  // palette's, past the list's rows, so a highlighted row doesn't show
  // beside it.
  useLayoutEffect(() => {
    if (inside) return;
    const r = anchor.current?.getBoundingClientRect();
    if (!r) return;
    const box = anchor.current?.closest(".palette")?.getBoundingClientRect();
    const right = box && box.width > 0 ? box.right - 4 : r.right;
    // At least as wide as a row it opens from (New session's), so it covers
    // the folders under it edge to edge.
    const width = Math.min(Math.max(360, align === "left" ? r.width : 0), window.innerWidth - 16);
    const left = Math.max(8, Math.min(align === "left" ? r.left : right - width, window.innerWidth - width - 8));
    setAt({ left, top: r.bottom + 6, width });
  }, []);
  useEffect(() => { input.current?.focus(); }, []);
  // Escape (wherever the focus is) closes it, back to what opened it; a
  // press anywhere else closes it too (layers.ts). Over anything else open,
  // it closes first.
  useLayer(box, (how) => onClose(how === "escape"), { anchor });

  const rows: Row[] = useMemo(() => agentRows(list?.agents ?? [], query, recent) as Row[], [list, query, recent]);
  // Rows are only the default while nothing's known yet.
  const shown: Row[] = list ? rows : rows.filter((r) => r.kind === "default");
  useEffect(() => {
    // Starts on what's chosen, else the first row.
    const i = shown.findIndex((r) => (r.kind === "default" ? value === null : r.agent.name === value));
    setSel(query || i < 0 ? 0 : i);
  }, [query, list]);
  useEffect(() => { listEl.current?.querySelector(".cmd.on")?.scrollIntoView?.({ block: "nearest" }); }, [sel]);

  const pick = (r: Row | undefined) => { if (r) onPick(r.kind === "default" ? null : r.agent.name); };
  const names = list?.agents.length ?? 0;
  const q = query.trim();
  let note: string | null = null;
  let why: string | null = null;
  if (!list && error) { note = `Couldn't read the agents on ${place}`; why = error; }
  else if (!list) note = `Looking on ${place}…`;
  else if (!names) { note = `No agents on ${place} for this folder`; why = "Claude Code looks in ~/.claude/agents, the project's .claude/agents and enabled plugins' agents."; }
  else if (q && !shown.some((r) => r.kind === "agent")) note = `No agent matches “${q}”`;
  const skipped = list?.skipped.length ?? 0;

  let heading = "";
  const drawn = (
    <div ref={box} className={inside ? "agent-picker inside popover-scroll" : "agent-picker popover"} role={inside ? undefined : "dialog"} aria-label={inside ? undefined : title ?? "Claude agents"}
      style={inside ? undefined : at ? { left: at.left, top: at.top, width: at.width } : { visibility: "hidden" }}
      onMouseDown={(e) => e.stopPropagation()}>
      {title && <div className="pop-heading agent-title">{title}</div>}
      <input ref={input} className="agent-search" value={query} placeholder="Find an agent" aria-label="Find an agent" spellCheck={false}
        role="combobox" aria-expanded="true" aria-controls="agent-list" aria-activedescendant={shown[sel] ? `agent-${sel}` : undefined}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(shown.length - 1, s + 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
          else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); pick(shown[sel]); }
          else if (e.key === "Tab") onClose(false);
        }} />
      <div className="agent-rows" ref={listEl} role="listbox" id="agent-list" aria-label="Agents" aria-busy={!list && !error}>
        {shown.map((r, i) => {
          const group = r.kind === "agent" ? r.heading : "";
          const head = group && group !== heading ? group : null;
          heading = group || heading;
          const chosen = r.kind === "default" ? value === null : r.agent.name === value;
          return (
            <div key={r.kind === "default" ? "\u0000default" : r.agent.name}>
              {head && <div className="pop-heading">{head}</div>}
              <button id={`agent-${i}`} type="button" role="option" aria-selected={i === sel} tabIndex={-1}
                className={`cmd agent-row ${i === sel ? "on" : ""} ${chosen ? "chosen" : ""}`}
                onMouseEnter={() => setSel(i)} onClick={() => pick(r)}>
                <span className="agent-name">{r.kind === "default" ? "None" : r.agent.name}</span>
                <span className="agent-desc">{r.kind === "default" ? "— Claude Code on its own" : r.agent.description}</span>
                <span className="agent-check">{chosen ? CHECK : null}</span>
              </button>
            </div>
          );
        })}
        {note && (
          <div className={`agent-note ${!list && !error ? "looking" : ""}`} role="status">
            <div>{!list && !error && <span className="agent-dot" aria-hidden="true" />}{note}</div>
            {why && <div className="agent-why">{why}</div>}
            {error && <button type="button" className="agent-again" onClick={() => ask()}>Try again</button>}
          </div>
        )}
      </div>
      {list && (skipped > 0 || list.partial || asking || error) && (
        <div className="agent-foot">
          {asking ? <span>Checking {place} again…</span>
            : error ? <span title={error}>Couldn't check again: showing what was there before</span>
            : <>
              {skipped > 0 && <span title={list.skipped.map((s) => `${s.path}: ${s.why}`).join("\n")}>{skipped === 1 ? "1 agent file passed over" : `${skipped} agent files passed over`}</span>}
              {list.partial && <span>Not every file was read (too many, or it took too long)</span>}
            </>}
        </div>
      )}
    </div>
  );
  return inside ? drawn : createPortal(drawn, document.body);
}
