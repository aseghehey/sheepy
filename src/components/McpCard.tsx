import { useState } from "react";
import { agentNamed, can } from "../lib/agents.js";
import type { AgentId } from "../lib/agents.js";

/** A server as the helper tells it (sheepy_agent.py: mcp_claude, mcp_codex). */
export interface McpServer { name: string; status: string; scope?: string | null; tools: number; error?: string | null }

// /mcp in Sheepy's chat (the agents' own /mcp is a screen they draw only in
// a terminal): the session's MCP servers as its helper reads them (each one's
// state, tools and error), and reconnecting them. Claude Code reconnects one
// server at a time; Codex reloads them all together; Kiro only lists them.
export function McpCard({ agent, servers, error, refreshing = false, onRefresh, onReconnect, onClose }: {
  agent: AgentId;
  refreshing?: boolean;
  servers: McpServer[] | null;
  error: string | null;
  onRefresh: () => void;
  onReconnect: (name: string | null) => void;
  onClose: () => void;
}) {
  // Reconnecting: the server's name (or "*" for all), until a new list or
  // error comes back (the one it was asked with, so it ends in that render).
  const [asked, setAsked] = useState<{ name: string; servers: McpServer[] | null; error: string | null } | null>(null);
  const busy = asked && asked.servers === servers && asked.error === error ? asked.name : null;
  const setBusy = (name: string | null) => setAsked(name ? { name, servers, error } : null);
  const reconnect = (name: string | null) => { setBusy(name ?? "*"); onReconnect(name); };
  return (
    <div className="question status-card mcp-card" role="dialog" aria-label="MCP servers"
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="question-head"><span>MCP servers</span>{refreshing && servers !== null && <span className="mcp-refreshing" role="status">Refreshing…</span>}</div>
      {servers === null && !error && <div className="hint">Asking {agentNamed(agent).label}…</div>}
      {servers && servers.length === 0 && <div className="hint">No MCP servers.</div>}
      {servers && servers.length > 0 && (
        <ul className="mcp-list">
          {servers.map((s) => (
            <li key={s.name} className="mcp-row">
              <span className={`mcp-dot ${s.status}`} aria-hidden="true" />
              <span className="mcp-name" title={s.name}>{s.name}</span>
              <span className="mcp-meta">{[STATES[s.status] ?? s.status, s.status === "connected" ? `${s.tools} tool${s.tools === 1 ? "" : "s"}` : null, s.scope].filter(Boolean).join(" · ")}</span>
              {can(agent, "reconnectsMcp") && s.status !== "disabled" && (
                <button disabled={busy !== null} aria-label={`Reconnect ${s.name}`} onClick={() => reconnect(s.name)}>
                  {busy === s.name ? "Reconnecting…" : "Reconnect"}
                </button>
              )}
              {s.error && <div className="mcp-error">{s.error}</div>}
            </li>
          ))}
        </ul>
      )}
      {error && <div className="mcp-error" role="alert">{error}</div>}
      <div className="question-keys">
        {can(agent, "reloadsMcp") && servers && servers.length > 0 && (
          <button disabled={busy !== null} onClick={() => reconnect(null)}>{busy ? "Reloading…" : "Reload all"}</button>
        )}
        <button disabled={busy !== null} onClick={() => { setBusy(null); onRefresh(); }}>Refresh</button>
        <button onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

const STATES: Record<string, string> = { connected: "Connected", starting: "Starting", failed: "Failed", "needs-auth": "Needs sign-in", disabled: "Disabled" };
