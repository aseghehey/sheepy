import { useShortcutHint } from "./Shortcuts";
import { useEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { clampShell } from "../lib/view.js";
import { Screen } from "./TerminalView";

interface Shell { key: string; machine: string | null; cwd: string | null; again: number; ended: boolean }

/**
 * The terminal panel at the bottom (⌃`, as in VS Code): a shell of the
 * person's own where the open session runs, for what an agent can't do
 * itself (signing in with a password or a security key, say). This computer's login shell,
 * or ssh to the session's machine (src-tauri/src/pty.rs: shell_open). One
 * shell per machine, started the first time the panel shows there; hiding
 * the panel leaves them running, until Sheepy quits.
 */
export function ShellPanel({ open, machine, cwd, onClose, height, onResize }: {
  open: boolean;
  machine: string | null;
  cwd: string | null;
  onClose: () => void;
  height: number;
  onResize: (px: number) => void;
}) {
  const [shells, setShells] = useState<Shell[]>([]);
  const key = machine ?? "";
  useEffect(() => {
    if (!open) return;
    setShells((list) => (list.some((s) => s.key === key) ? list : [...list, { key, machine, cwd, again: 0, ended: false }]));
  }, [open, key]);
  const change = (k: string, c: Partial<Shell>) => setShells((list) => list.map((s) => (s.key === k ? { ...s, ...c } : s)));
  const current = shells.find((s) => s.key === key);

  // Its top edge, dragged to make it taller or shorter.
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ y: number; h: number } | null>(null);
  useEffect(() => {
    if (!dragging) return;
    const move = (e: MouseEvent) => { if (drag.current) onResize(clampShell(drag.current.h + drag.current.y - e.clientY)); };
    const up = () => { drag.current = null; setDragging(false); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
  }, [dragging]);

  const hideHint = useShortcutHint("shell");

  if (!shells.length) return null;
  return (
    <section className={`shell-panel ${dragging ? "resizing" : ""}`} hidden={!open} style={{ height }} aria-label="Terminal panel">
      <div className="shell-resize" role="separator" aria-orientation="horizontal" aria-label="Resize the terminal" tabIndex={0}
        onMouseDown={(e) => { e.preventDefault(); drag.current = { y: e.clientY, h: height }; setDragging(true); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp") { e.preventDefault(); onResize(clampShell(height + 20)); }
          else if (e.key === "ArrowDown") { e.preventDefault(); onResize(clampShell(height - 20)); }
        }} />
      <header className="shell-head">
        <span className="shell-title">Terminal</span>
        <span className="chat-sub">{machine ? `ssh ${machine}` : "this computer"}</span>
        <span style={{ flex: 1 }} />
        {current?.ended && <span className="chat-sub" role="status">The shell ended.</span>}
        <button className="head-btn text" title="End this shell and start a new one" onClick={() => current && change(current.key, { again: current.again + 1, ended: false })}>
          {current?.ended ? "Start again" : "New shell"}
        </button>
        <button className="head-btn" title={`Hide the terminal${hideHint}; its shells keep running`} aria-label="Hide the terminal" onClick={onClose}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </button>
      </header>
      {shells.map((s) => (
        <div key={s.key} className="shell-body" hidden={s.key !== key}>
          <Screen name={`shell:${s.key}`} again={s.again} shown={open && s.key === key}
            start={(id, cols, rows) => core.shellOpen(id, s.machine, s.cwd, cols, rows)}
            onEnded={(ended) => change(s.key, { ended })} />
        </div>
      ))}
    </section>
  );
}
