import { useCallback, useEffect, useMemo, useState } from "react";
import { core, machineOf } from "../lib/core";
import { can } from "../lib/agents.js";
import type { AgentId } from "../lib/agents.js";
import { agentOf } from "../lib/sessions.js";
import { shownModel } from "../lib/models.js";
import { effortsFor, withCurrent } from "../lib/modelSource.js";
import { lastModels, modelsFor } from "../lib/offers";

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

/**
 * The models and efforts to offer for an agent on a machine, as its program
 * lists them there (lib/offers.ts modelsFor: the last list at once, then the
 * current one), with the session's own model (`current`) among them.
 * `effortsOf(model)`: the efforts a model takes (every one there is, for a
 * model the list doesn't say). `asking`: nothing's known yet and its program
 * hasn't answered. `error`: why its program couldn't be asked just now (the
 * list is then the last one it gave). `standard`: what a session gets
 * without choosing.
 */
export function useOffers(agent: AgentId, machine: string | null, current: string | null = null) {
  const [offer, setOffer] = useState(() => lastModels(agent, machine));
  const [asking, setAsking] = useState(true);
  useEffect(() => {
    let alive = true;
    setOffer(lastModels(agent, machine));
    setAsking(true);
    modelsFor(agent, machine).then((o) => { if (alive) { setOffer(o); setAsking(false); } });
    return () => { alive = false; };
  }, [agent, machine]);
  const models = withCurrent(offer.models, current);
  return {
    models,
    effortsOf: (model: string | null) => effortsFor(models, model),
    asking: asking && !offer.models.length && can(agent, "asksForModels"),
    error: offer.error,
    standard: offer.standard,
  };
}
