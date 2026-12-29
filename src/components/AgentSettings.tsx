import { useEffect, useState } from "react";
import { core } from "../lib/core";
import { DEFAULT_AGENT, agentId, agentNamed, can } from "../lib/agents.js";
import type { AgentId } from "../lib/agents.js";
import { SETTINGS_AGENTS, getSetting, setSetting, settingsOf } from "../lib/agentSettings.js";
import { useReturnFocus } from "./focus";

// The agents' own settings on a machine: the common ones as dropdowns, and
// "Edit file…" for the whole file. Every save is checked (it has to parse),
// keeps a backup beside the file, and applies to sessions started after it.
export function AgentSettings({ machines, onClose }: { machines: (string | null)[]; onClose: () => void }) {
  const [machine, setMachine] = useState<string>("");
  const [agent, setAgent] = useState<AgentId>(DEFAULT_AGENT);
  const [file, setFile] = useState<{ path: string; text: string; exists: boolean } | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [models, setModels] = useState<{ value: string; label: string }[]>([]);
  useReturnFocus(true);

  const load = async () => {
    setError(null);
    setFile(null);
    setDraft(null);
    try { setFile(await core.agentSettingsRead(machine || null, agent)); } catch (e) { setError(String(e)); }
  };
  useEffect(() => { load(); }, [machine, agent]);
  useEffect(() => {
    if (!can(agent, "asksForModels")) return;
    core.agentModels(machine || null, agent).then((r: any) => setModels((r?.models ?? []).map((m: any) => ({ value: m.slug, label: m.name })))).catch(() => setModels([]));
  }, [agent, machine]);

  const save = async (text: string, what: string) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      await core.agentSettingsWrite(machine || null, agent, text);
      setSaved(`${what} saved. New sessions use it; running ones keep theirs until restarted.`);
      await load();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const change = (key: string, label: string, value: string) => {
    if (!file) return;
    let next: string;
    try { next = setSetting(agent, file.text, key, value); } catch (e) { return setError(`The file doesn't parse, so it can't be changed here: ${String(e)}. Fix it with Edit file.`); }
    save(next, label);
  };

  const fields = settingsOf(agent).map((f) => (f.key === "model" && can(agent, "asksForModels") ? { ...f, options: models } : f));
  // A file that doesn't parse can only be fixed with Edit file.
  const unreadable = (() => { try { if (file) fields.forEach((f) => getSetting(agent, file.text, f.key)); return false; } catch { return true; } })();
  const current = (key: string) => (file && !unreadable ? getSetting(agent, file.text, key) : "");

  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape" && !busy && draft === null) { e.preventDefault(); onClose(); } }}>
      <div className="palette agent-settings" role="dialog" aria-modal="true" aria-label="Agent settings">
        <div className="palette-title">Agent settings</div>
        <div className="new-session-options">
          <label>Host
            <span className="select"><select value={machine} disabled={busy} onChange={(e) => setMachine(e.target.value)}>
              {machines.map((m) => <option key={m ?? ""} value={m ?? ""}>{m ?? "This computer"}</option>)}
            </select></span>
          </label>
          <label>Agent
            <span className="select"><select value={agent} disabled={busy} onChange={(e) => setAgent(agentId(e.target.value))}>
              {SETTINGS_AGENTS.map((id) => <option key={id} value={id}>{agentNamed(id).label}</option>)}
            </select></span>
          </label>
        </div>
        {!file && !error && <div className="hint">Reading…</div>}
        {file && draft === null && (
          <div className="settings-list">
            {unreadable && <div className="banner">{file.path} doesn't parse. Fix it with Edit file.</div>}
            {fields.map((f) => {
              const value = current(f.key);
              const known = f.options.some((o) => o.value === value);
              return (
                <label key={f.key} className="settings-row">
                  <span className="settings-name">{f.label}<span className="settings-help">{f.help}</span></span>
                  <span className="select"><select aria-label={f.label} value={value} disabled={busy || unreadable} onChange={(e) => change(f.key, f.label, e.target.value)}>
                    <option value="">Default</option>
                    {value && !known && <option value={value}>{value}</option>}
                    {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select></span>
                </label>
              );
            })}
            <div className="settings-file">
              <span className="settings-path">{file.path}{file.exists ? "" : " (not there yet)"}</span>
              <button className="link" disabled={busy} onClick={() => setDraft(file.text)}>Edit file…</button>
            </div>
          </div>
        )}
        {file && draft !== null && (
          <div className="settings-edit">
            <textarea aria-label={`Edit ${file.path}`} value={draft} spellCheck={false} disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "s" && e.metaKey) { e.preventDefault(); save(draft, "The file"); }
                else if (e.key === "Escape") { e.preventDefault(); setDraft(null); }
              }} />
            <div className="form-actions">
              <span className="settings-help">Checked before saving; the old file is kept as {file.path.split("/").pop()}.sheepy-backup</span>
              <button disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
              <button className="primary" disabled={busy || draft === file.text} onClick={() => save(draft, "The file")}>{busy ? "Saving…" : "Save"}</button>
            </div>
          </div>
        )}
        {error && <div className="banner">{error}</div>}
        {saved && !error && <div className="banner info">{saved}</div>}
      </div>
    </div>
  );
}
