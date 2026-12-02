import { useEffect, useState } from "react";
import { core } from "../lib/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { setupNeeds, type SetupStatus } from "../lib/setup.js";

// First launch (or ⌘K "Check setup"): what Sheepy needs on your computer, and one
// button that installs what it can. herdr-core and encontra install in the
// home folder, nothing asks for a password; Claude Code and Codex each need
// their own sign-in, so they're pointed to rather than installed.
export function Setup({ onReady, onClose }: { onReady: () => void; onClose?: () => void }) {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const check = () => core.setupStatus().then(setStatus).catch((e) => setError(String(e)));
  useEffect(() => { check(); }, []);
  const needs = setupNeeds(status);

  const install = async () => {
    setError(null);
    try {
      for (const item of needs.install) {
        setBusy(item === "herdr-core" ? "Installing herdr-core…" : "Installing encontra…");
        await core.setupInstall(item as "herdr-core" | "encontra", null);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
      await check();
    }
  };

  const row = (ok: boolean, name: string, what: string, detail: string | null, extra?: React.ReactNode) => (
    <div className={`setup-row ${ok ? "ok" : ""}`}>
      <span className="setup-mark" aria-hidden="true">{ok ? "✓" : "○"}</span>
      <div className="setup-text">
        <div className="setup-name">{name} <span className="setup-what">{what}</span></div>
        {detail && <div className="setup-detail">{detail}</div>}
        {extra}
      </div>
    </div>
  );

  return (
    <div className="setup" role="dialog" aria-modal="true" aria-label="Set up Sheepy" data-tauri-drag-region>
      <div className="setup-card">
        <div className="setup-title">{needs.ready ? "Sheepy is ready" : "Set up Sheepy"}</div>
        <div className="setup-lead">
          {needs.ready ? "Everything it needs is on your computer." : "A few things on your computer first. Installing them needs no password: they go in your home folder."}
        </div>
        {!status && !error && <div className="setup-detail">Checking…</div>}
        {status && (
          <div className="setup-list">
            {row(status.herdr_core.installed, "herdr-core", "runs your agents' terminals", status.herdr_core.version ?? "Installed from herdr's official installer")}
            {row(status.encontra.installed, "encontra", "search and long conversations", status.encontra.path ?? "Installed from its GitHub release, checksum-checked")}
            {row(Boolean(status.claude), "Claude Code", "an agent", status.claude ?? null, !status.claude && (
              <div className="setup-detail">
                Install it with <code>npm install -g @anthropic-ai/claude-code</code>, then run <code>claude</code> once to sign in.{" "}
                <button className="link" onClick={() => openUrl("https://docs.claude.com/en/docs/claude-code/setup")}>How</button>
              </div>
            ))}
            {row(Boolean(status.codex), "Codex", "an agent, optional", status.codex ?? null, !status.codex && (
              <div className="setup-detail">
                Optional: <code>npm install -g @openai/codex</code>, then run <code>codex</code> once to sign in.{" "}
                <button className="link" onClick={() => openUrl("https://github.com/openai/codex")}>How</button>
              </div>
            ))}
          </div>
        )}
        {needs.unsupported && <div className="banner">Sheepy's helpers are built for Apple silicon Macs; this one is {status?.arch}.</div>}
        {error && <div className="banner">{error}</div>}
        <div className="form-actions">
          {onClose && <button onClick={onClose}>Close</button>}
          <button onClick={check} disabled={Boolean(busy)}>Check again</button>
          {needs.install.length > 0 ? (
            <button className="primary" onClick={install} disabled={Boolean(busy) || needs.unsupported}>{busy ?? "Set up"}</button>
          ) : (
            <button className="primary" onClick={onReady} disabled={!needs.ready}>{needs.ready ? "Start" : "Waiting for an agent"}</button>
          )}
        </div>
        <div className="setup-foot">Remote machines are set up as you add them: herdr-core when you connect one, encontra the first time Sheepy reaches it.</div>
      </div>
    </div>
  );
}
