import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { core } from "../lib/core";

// A session's own terminal screen: the agent's UI as it draws it, attached
// over herdr-core (src-tauri/src/pty.rs). Typing goes to it; it fits the
// pane; closing it only detaches. Its colours follow the window's theme.
export function TerminalView({ address }: { address: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setEnded(false);
    const css = getComputedStyle(document.documentElement);
    const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    const term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      macOptionIsMeta: true,
      scrollback: 5000,
      theme: { background: v("--bg", "#1c1c1e"), foreground: v("--fg", "#f5f5f7"), cursor: v("--accent", "#0a84ff"), selectionBackground: v("--selected", "rgba(10,132,255,0.3)") },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try { fit.fit(); } catch { /* not laid out yet */ }
    const id = `pty:${address}:${Date.now()}`;
    let alive = true;
    const off = core.onPty((e) => {
      if (!alive || e.id !== id) return;
      if (e.data) {
        const bytes = Uint8Array.from(atob(e.data), (c) => c.charCodeAt(0));
        term.write(bytes);
      }
      if (e.exit) setEnded(true);
    });
    core.terminalOpen(id, address, term.cols, term.rows).catch((err) => term.write(`\r\n${String(err)}\r\n`));
    const typed = term.onData((d) => { core.terminalInput(id, d).catch(() => {}); });
    const resized = new ResizeObserver(() => {
      try { fit.fit(); } catch { return; }
      core.terminalResize(id, term.cols, term.rows).catch(() => {});
    });
    resized.observe(el);
    term.focus();
    return () => {
      alive = false;
      resized.disconnect();
      typed.dispose();
      off.then((u) => u());
      core.terminalClose(id).catch(() => {});
      term.dispose();
    };
  }, [address]);
  return (
    <div className="terminal-view">
      <div className="terminal-screen" ref={box} />
      {ended && <div className="terminal-ended">The terminal ended or was detached.</div>}
    </div>
  );
}
