import { useCallback, useEffect, useMemo, useState } from "react";
import { core, machineOf } from "../lib/core";
import { agentOf } from "../lib/sessions.js";
import { EFFORTS, MODEL_CHOICES, shownModel } from "../lib/models.js";
import { plainError } from "../lib/errors.js";

export type ModelLog = { model: string | null; effort: string | null; at: string | null };
export type ModelChange = { model?: string; effort?: string; at: number };
export type Shown = { model: string | null; effort: string | null; pending: boolean; id?: string | null };

/**
 * Each Claude Code session's model and effort, by terminal address: read
 * from its log every 20 s (one call per machine), with the changes made
 * from here shown at once.
 */
export function useModels(terminals: any[]) {
  const [logs, setLogs] = useState<Record<string, ModelLog>>({});
  const [changes, setChanges] = useState<Record<string, ModelChange>>({});
  // Claude Code sessions with a process, by machine.
  const byMachine = useMemo(() => {
    const out: Record<string, { address: string; pid: number }[]> = {};
    for (const t of terminals ?? []) {
      const pid = t?.foreground?.pid;
      if (!pid || (agentOf(t) !== "claude" && agentOf(t) !== "codex")) continue;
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
export function ModelMenu({ address, machine = null, agent = "claude", status, shown, onChanged, onRestart, apply }: {
  address: string; machine?: string | null; agent?: "claude" | "codex"; status: string; shown: Shown;
  onChanged: (c: { model?: string; effort?: string }) => void;
  onRestart?: (effort: string) => void;
  apply?: (c: { model?: string; effort?: string }) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [codex, setCodex] = useState<{ slug: string; name: string; efforts: string[] }[]>([]);
  useEffect(() => {
    if (agent !== "codex") return;
    let alive = true;
    codexModelsOf(machine).then((m) => { if (alive) setCodex(m); }).catch(() => {});
    return () => { alive = false; };
  }, [agent, machine]);
  const ready = status === "idle" || status === "done" || status === "error";
  const send = async (command: string, change: { model?: string; effort?: string }) => {
    setError(null);
    try {
      if (apply) await apply(change); else await core.send(address, command);
      onChanged(change);
    } catch (e) { setError(plainError(String(e).replace(/^blocked: /, ""))); }
  };
  const busyNote = ready ? undefined : `${agent === "codex" ? "Codex" : "Claude"} is ${status === "blocked" ? "waiting on a question" : "working"}: change these once it's ready`;

  // The options: Claude Code's aliases; Codex's own models on that machine.
  const models = agent === "codex"
    ? codex.map((m) => ({ id: m.slug, label: m.name }))
    : MODEL_CHOICES.filter((m) => m.id !== "default").map((m) => ({ id: m.id, label: m.label }));
  const current = models.find((m) => m.id === shown.id) ? shown.id! : "";
  const efforts = agent === "codex"
    ? (codex.find((m) => m.slug === shown.id)?.efforts ?? [...new Set(codex.flatMap((m) => m.efforts))])
    : EFFORTS;
  return (
    <div className={`model-picker ${shown.pending ? "pending" : ""}`} title={busyNote}>
      <select aria-label="Model" value={current} disabled={!ready}
        onChange={(e) => { const id = e.target.value; if (id) send(`/model ${id}`, { model: id }); }}>
        {!current && <option value="">{shown.model ?? "Model"}</option>}
        {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
      <select aria-label="Effort" value={shown.effort && efforts.includes(shown.effort) ? shown.effort : ""} disabled={!ready || (agent === "codex" && !onRestart && !apply)}
        onChange={(e) => {
          const x = e.target.value;
          if (!x) return;
          if (agent === "codex" && !apply) onRestart?.(x);
          else send(`/effort ${x}`, { effort: x });
        }}>
        {!(shown.effort && efforts.includes(shown.effort)) && <option value="">{shown.effort ?? "Effort"}</option>}
        {efforts.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
      {error && <span className="banner">{error}</span>}
    </div>
  );
}

/** Codex's models on a machine, asked once per machine while Sheepy runs. */
const codexCache = new Map<string, Promise<{ slug: string; name: string; efforts: string[] }[]>>();
export function codexModelsOf(machine: string | null) {
  const key = machine ?? "";
  if (!codexCache.has(key)) {
    const p = core.codexModels(machine).then((r) => (Array.isArray(r?.models) ? r.models : []));
    p.catch(() => codexCache.delete(key));
    codexCache.set(key, p);
  }
  return codexCache.get(key)!;
}
