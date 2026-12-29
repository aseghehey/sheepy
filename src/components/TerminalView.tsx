import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { info } from "@tauri-apps/plugin-log";
import { core } from "../lib/core";
import { afterEnd } from "../lib/attach.js";

/** How a screen's program ended, as pty.rs says (absent when it couldn't start). */
export type Ended = { code?: number | null; signal?: string | null; said?: string; closed?: boolean };

// A session's own terminal screen: the agent's UI as it draws it, attached
// over herdr-core (src-tauri/src/pty.rs). Typing goes to it; it fits the
// pane; closing it only detaches. Its colours follow the window's theme.
// An attach that ends by itself while herdr-core says the terminal still
// runs is attached again, a few times a minute at most (src/lib/attach.js);
// the view says the terminal ended only once herdr-core says so.
// `onTyped`: each key typed into it, as xterm sends it; `onStarted`: once
// it has drawn.
export function TerminalView({ address, onTyped, onStarted }: { address: string; onTyped?: (data: string) => void; onStarted?: () => void }) {
  const [ended, setEnded] = useState<{ text: string; retry: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  const tries = useRef<number[]>([]);
  const onEnded = useCallback((isEnded: boolean, how?: Ended) => {
    if (!isEnded) { setEnded(null); return; }
    setEnded({ text: "Its view was cut off: asking herdr-core about the terminal…", retry: false });
    core.terminal(address).then((terminal) => ({ terminal }), (e) => ({ error: String(e) })).then((look) => {
      const now = Date.now();
      const next = afterEnd(look, how, tries.current, now);
      if (next.again) {
        tries.current = [...tries.current, now];
        info(`view of ${address}: its attach ended (${how?.said || "nothing said"}); the terminal still runs, so it's attached again`).catch(() => {});
        setAgain((n) => n + 1);
      } else {
        info(`view of ${address}: its attach ended (${how?.said || "nothing said"}): ${next.text}`).catch(() => {});
        setEnded({ text: next.text, retry: next.retry });
      }
    });
  }, [address]);
  const attachAgain = () => { tries.current = []; setAgain((n) => n + 1); };
  return (
    <div className="terminal-view">
      <Screen name={`pty:${address}`} again={again} start={(id, cols, rows) => core.terminalOpen(id, address, cols, rows)} onEnded={onEnded} onTyped={onTyped} onStarted={onStarted} />
      {ended && (
        <div className="terminal-ended" role="status">
          {ended.text}
          {ended.retry && <> <button className="link" onClick={attachAgain}>Attach again</button></>}
        </div>
      )}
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
  onEnded?: (ended: boolean, how?: Ended) => void;
  onTyped?: (data: string) => void;
  onStarted?: () => void;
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
    // Started once it draws: before that its screen has nothing to read.
    let drawn = false;
    const off = core.onPty((e) => {
      if (!alive || e.id !== id) return;
      if (e.data) {
        const bytes = Uint8Array.from(atob(e.data), (c) => c.charCodeAt(0));
        term.write(bytes);
        if (!drawn) { drawn = true; startedRef.current?.(); }
      }
      if (e.exit) endedRef.current?.(true, { code: e.code, signal: e.signal, said: e.said, closed: e.closed });
    });
    startRef.current(id, term.cols, term.rows).catch((err) => { term.write(`\r\n${String(err)}\r\n`); endedRef.current?.(true); });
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
