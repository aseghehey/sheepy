import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { core } from "../lib/core";

// A session's own terminal screen: the agent's UI as it draws it, attached
// over herdr-core (src-tauri/src/pty.rs). Typing goes to it; it fits the
// pane; closing it only detaches. Its colours follow the window's theme.
// `onTyped`: each key typed into it, as xterm sends it; `onStarted`: once
// it's attached, with its id (for core.terminalInput).
export function TerminalView({ address, onTyped, onStarted }: { address: string; onTyped?: (data: string) => void; onStarted?: (id: string) => void }) {
  const [ended, setEnded] = useState(false);
  return (
    <div className="terminal-view">
      <Screen name={`pty:${address}`} start={(id, cols, rows) => core.terminalOpen(id, address, cols, rows)} onEnded={setEnded} onTyped={onTyped} onStarted={onStarted} />
      {ended && <div className="terminal-ended">The terminal ended or was detached.</div>}
    </div>
  );
}

/**
 * An xterm.js screen over one of the Rust side's pseudo-terminals: `start`
 * opens it as the id given, its output comes as "pty" events, typing and
 * resizes go back, and it's closed when the screen goes (or `name` or
 * `again` changes, which starts a new one). While not `shown` it keeps
 * running unseen, and isn't resized to nothing.
 */
export function Screen({ name, start, shown = true, again = 0, onEnded, onTyped, onStarted }: {
  name: string;
  start: (id: string, cols: number, rows: number) => Promise<void>;
  shown?: boolean;
  again?: number;
  onEnded?: (ended: boolean) => void;
  onTyped?: (data: string) => void;
  onStarted?: (id: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const startRef = useRef(start);
  startRef.current = start;
  const endedRef = useRef(onEnded);
  endedRef.current = onEnded;
  const typedRef = useRef(onTyped);
  typedRef.current = onTyped;
  const startedRef = useRef(onStarted);
  startedRef.current = onStarted;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    endedRef.current?.(false);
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
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try { fit.fit(); } catch { /* not laid out yet */ }
    const id = `${name}:${Date.now()}`;
    let alive = true;
    // Started once it draws: before that the attach hasn't taken the
    // terminal raw, and keys sent then (Ctrl+U) the terminal itself eats.
    let drawn = false;
    const off = core.onPty((e) => {
      if (!alive || e.id !== id) return;
      if (e.data) {
        const bytes = Uint8Array.from(atob(e.data), (c) => c.charCodeAt(0));
        term.write(bytes);
        if (!drawn) { drawn = true; startedRef.current?.(id); }
      }
      if (e.exit) endedRef.current?.(true);
    });
    startRef.current(id, term.cols, term.rows).then(() => {},
      (err) => { term.write(`\r\n${String(err)}\r\n`); endedRef.current?.(true); });
    const typed = term.onData((d) => { typedRef.current?.(d); core.terminalInput(id, d).catch(() => {}); });
    const resized = new ResizeObserver(() => {
      // Hidden (the panel closed): left at its size, not squeezed to nothing.
      if (el.clientWidth === 0 && el.clientHeight === 0) return;
      try { fit.fit(); } catch { return; }
      core.terminalResize(id, term.cols, term.rows).catch(() => {});
    });
    resized.observe(el);
    term.focus();
    return () => {
      alive = false;
      termRef.current = null;
      resized.disconnect();
      typed.dispose();
      off.then((u) => u());
      core.terminalClose(id).catch(() => {});
      term.dispose();
    };
  }, [name, again]);
  useEffect(() => { if (shown) termRef.current?.focus(); }, [shown]);
  return <div className="terminal-screen" ref={box} />;
}
