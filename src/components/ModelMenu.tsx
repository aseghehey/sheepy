import { useCallback, useEffect, useMemo, useState } from "react";
import { core, machineOf } from "../lib/core";
import type { AgentModel } from "../lib/core";
import { DEFAULT_AGENT, agentNamed, can } from "../lib/agents.js";
import type { AgentId } from "../lib/agents.js";
import { agentOf } from "../lib/sessions.js";
import { hasModelMenu, knownModels, shownModel } from "../lib/models.js";

export type ModelLog = { model: string | null; effort: string | null; at: string | null };
export type ModelChange = { model?: string; effort?: string; at: number };
export type Shown = { model: string | null; effort: string | null; pending: boolean; id?: string | null };

/**
 * Each session's model and effort, by terminal address: read
 * from its log every 20 s (one call per machine), with the changes made
 * from here shown at once.
 */
export function useModels(terminals: any[]) {
  const [logs, setLogs] = useState<Record<string, ModelLog>>({});
  const [changes, setChanges] = useState<Record<string, ModelChange>>({});
  // Sessions with a process, by machine.
  const byMachine = useMemo(() => {
    const out: Record<string, { address: string; pid: number }[]> = {};
    for (const t of terminals ?? []) {
      const pid = t?.foreground?.pid;
      if (!pid || !agentOf(t)) continue;
      (out[machineOf(t.address) ?? ""] ??= []).push({ address: t.address, pid });
    }
    return out;
  }, [terminals]);
  const key = JSON.stringify(byMachine);
  const read = useCallback(async () => {
    const found: Record<string, ModelLog> = {};
    await Promise.all(Object.entries(byMachine).map(async ([m, list]) => {
      try {
        const got = await core.models(m || null, list.map((s) => s.pid));
        for (const g of got) {
          const s = list.find((x) => x.pid === g.pid);
          if (s) found[s.address] = { model: g.model, effort: g.effort, at: g.at };
        }
      } catch { /* a machine out of reach: keep what was known */ }
    }));
    setLogs((l) => ({ ...l, ...found }));
  }, [key]);
  useEffect(() => {
    read();
    const t = setInterval(read, 20000);
    return () => clearInterval(t);
  }, [read]);
  const shown = useCallback((address: string): Shown => shownModel(logs[address], changes[address]), [logs, changes]);
  const changed = useCallback((address: string, c: Omit<ModelChange, "at">) => {
    setChanges((all) => ({ ...all, [address]: { ...all[address], ...c, at: Date.now() } }));
  }, []);
  return { shown, changed, read };
}

// The chat header's model and effort: two dropdowns, showing what the session
// runs with. Claude Code: a choice goes in as /model or /effort, as if typed
// (/model is then also the default for new sessions). Codex: a model goes in
// as /model (this session only); its effort changes only when it starts, so
// that restarts the session on the same conversation, after asking.
// `apply`: a session Sheepy's helper runs changes its model and effort
// through the agent's protocol (both live, Codex's effort too).
export function ModelMenu({ address, machine = null, agent = DEFAULT_AGENT, status, shown, onChanged, onRestart, apply }: {
  address: string; machine?: string | null; agent?: AgentId; status: string; shown: Shown;
  onChanged: (c: { model?: string; effort?: string }) => void;
  onRestart?: (effort: string) => void;
  apply?: (c: { model?: string; effort?: string }) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const { models, effortsOf } = useOffers(agent, machine);
  const ready = status === "idle" || status === "done" || status === "error";
  const send = async (command: string, change: { model?: string; effort?: string }) => {
    setError(null);
    try {
      if (apply) await apply(change); else await core.send(address, command);
      onChanged(change);
    } catch (e) { setError(String(e).replace(/^blocked: /, "")); }
  };
  const busyNote = ready ? undefined : `${agentNamed(agent).short} is ${status === "blocked" ? "waiting on a question" : "working"}: change these once it's ready`;

  const current = models.find((m) => m.id === shown.id) ? shown.id! : "";
  const efforts = effortsOf(shown.id ?? null);
  // An effort set only as the agent starts: the session is restarted for it.
  const restarts = can(agent, "restartsForEffort") && !apply;
  // An agent with no models known has no menu.
  if (!hasModelMenu(agent)) return null;
  return (
    <div className={`model-picker ${shown.pending ? "pending" : ""}`} title={busyNote}>
      <select aria-label="Model" value={current} disabled={!ready}
        onChange={(e) => { const id = e.target.value; if (id) send(`/model ${id}`, { model: id }); }}>
        {!current && <option value="">{shown.model ?? "Model"}</option>}
        {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
      <select aria-label="Effort" value={shown.effort && efforts.includes(shown.effort) ? shown.effort : ""} disabled={!ready || (restarts && !onRestart)}
        onChange={(e) => {
          const x = e.target.value;
          if (!x) return;
          if (restarts) onRestart?.(x);
          else send(`/effort ${x}`, { effort: x });
        }}>
        {!(shown.effort && efforts.includes(shown.effort)) && <option value="">{shown.effort ?? "Effort"}</option>}
        {efforts.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
      {error && <span className="banner">{error}</span>}
    </div>
  );
}

/**
 * The models and efforts to offer for an agent on a machine: what its
 * program offers there, or what Sheepy knows of it (`knownModels`: Claude
 * Code's aliases, none for an agent with neither). `effortsOf(model)`: the
 * efforts a model takes (every one there is, for a model that isn't listed).
 * `asking`: its program hasn't answered yet.
 */
export function useOffers(agent: AgentId, machine: string | null) {
  const asks = can(agent, "asksForModels");
  const [offered, setOffered] = useState<AgentModel[] | null>(null);
  useEffect(() => {
    setOffered(null);
    if (!asks) return;
    let alive = true;
    modelsOf(agent, machine).then((m) => { if (alive) setOffered(m); }).catch(() => { if (alive) setOffered([]); });
    return () => { alive = false; };
  }, [agent, asks, machine]);
  if (!asks) {
    const known = knownModels(agent);
    return { models: known.models, effortsOf: () => known.efforts, asking: false };
  }
  const list = offered ?? [];
  return {
    models: list.map((m) => ({ id: m.slug, label: m.name })),
    effortsOf: (model: string | null) => list.find((m) => m.slug === model)?.efforts ?? [...new Set(list.flatMap((m) => m.efforts))],
    asking: offered === null,
  };
}

/** An agent's models on a machine, asked once while Sheepy runs. */
const asked = new Map<string, Promise<AgentModel[]>>();
function modelsOf(agent: AgentId, machine: string | null) {
  const key = `${agent}:${machine ?? ""}`;
  const known = asked.get(key);
  if (known) return known;
  const p = core.agentModels(machine, agent).then((r) => (Array.isArray(r?.models) ? r.models : []));
  p.catch(() => asked.delete(key));
  asked.set(key, p);
  return p;
}
