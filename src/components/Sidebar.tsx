import { useEffect, useState } from "react";
import { pressable } from "./pressable";
import { elsewhereTarget } from "../lib/elsewhere.js";
import { clampSidebar, cardPlace, SIDEBAR_MIN, SIDEBAR_MAX, DEFAULT_VIEW } from "../lib/view.js";
import { Reconnect } from "./Reconnect";
import { NewSessionPalette } from "./NewSessionPalette";
import { ErrorBoundary } from "./ErrorBoundary";
import { core, machineOf } from "../lib/core";
import { subagentRow, visibleSubagents, orderGroups, moveGroup } from "../lib/sessions.js";
import { Machines, useHealth, Health } from "./Machines";
import { Confirm, type ConfirmRequest } from "./Confirm";

export type Target =
  | { kind: "session"; address: string; title: string; jump?: { offset: number; words: string }; resumed?: boolean }
  | { kind: "subagent"; address: string; id: string; file: string; title: string; parentTitle: string }
  | { kind: "external"; address: string; machine: string | null; pid: number; file: string; agent: string; title: string; app: string | null; cwd: string; session: string; duplicate?: boolean };

interface Session { address: string; title: string; status: string; activity: string | null; machine: string | null; cwd?: string | null; terminal?: any; agent?: string }
interface Win { id: string; name: string; space: string; machine: string | null; status: string; sessions: Session[] }

export function StatusDot({ status }: { status: string }) {
  return <span className={`dot dot-${status}`} title={status} />;
}

function useFolded() {
  const [folded, setFolded] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem("folded") ?? "[]")); } catch { return new Set(); }
  });
  const toggle = (id: string) => setFolded((f) => {
    const n = new Set(f);
    n.has(id) ? n.delete(id) : n.add(id);
    localStorage.setItem("folded", JSON.stringify([...n]));
    return n;
  });
  return [folded, toggle] as const;
}

/** A session's sub-agents, read when it's open (and every 10 s while it is). */
function SubAgents({ session, file, target, onSelect }: { session: Session; file: string; target: Target | null; onSelect: (t: Target) => void }) {
  const [rows, setRows] = useState<ReturnType<typeof subagentRow>[] | null>(null);
  const [all, setAll] = useState(false);
  // Collapsed unless the person opened it for this session (kept).
  const key = `subagents.open:${session.address}`;
  const [open, setOpenState] = useState(() => localStorage.getItem(key) === "1");
  const setOpen = (on: boolean) => { setOpenState(on); setAll(false); if (on) localStorage.setItem(key, "1"); else localStorage.removeItem(key); };
  useEffect(() => {
    let alive = true;
    const load = () => core.subagents(machineOf(session.address), file)
      // Running ones first, then the newest.
      .then((l) => { if (alive) setRows(l.map(subagentRow).sort((a: any, b: any) => Number(a.finished) - Number(b.finished) || b.mtime - a.mtime)); })
      .catch(() => { if (alive) setRows([]); });
    load();
    const t = setInterval(load, 10000);
    return () => { alive = false; clearInterval(t); };
  }, [session.address, file]);
  if (!rows?.length) return null;
  const current = target?.kind === "subagent" && target.address === session.address ? target.id : null;
  const { shown, running, total, more } = visibleSubagents(rows, { open, all, current });
  return (
    <div className="subagents">
      <button className="row sub subagents-head" aria-expanded={open} onClick={() => setOpen(!open)}
        title={open ? "Collapse sub-agents" : "Expand sub-agents"}>
        <span className={`chev ${open ? "open" : ""}`}>›</span>
        <span className="label">Sub-agents</span>
        <span className="meta">{running ? `${running} running · ${total}` : total}</span>
      </button>
      {shown.map((r) => {
        const on = current === r.id;
        return (
          <button key={r.id} className={`row sub ${on ? "on" : ""}`} title={r.title}
            onClick={() => onSelect({ kind: "subagent", address: session.address, id: r.id, file: r.file, title: r.title, parentTitle: session.title })}>
            <span className="tree">└</span>
            <span className={`dot ${r.finished ? "dot-done" : "dot-working"}`} />
            <span className="label">{r.title}</span>
            {r.type && r.type !== "general-purpose" && <span className="meta">{r.type}</span>}
          </button>
        );
      })}
      {open && (more > 0 || all) && (
        <button className="row sub more" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${total} sub-agents`}
        </button>
      )}
    </div>
  );
}


interface Host { id: string; name: string; machine: string | null; status: string; groups: Win[] }

export function Sidebar({ hosts, target, logs, onSelect, onRegroup, unread = () => false, onMarkRead, onMarkUnread, onClosed, error, machines, hidden = false, onHide, width = 280, onResize, elsewhere = {} }: {
  hosts: Host[]; target: Target | null; logs: Record<string, string>; onSelect: (t: Target) => void;
  onRegroup: (addresses: string[], group: string) => Promise<void>;
  hidden?: boolean; onHide?: () => void; width?: number; onResize?: (px: number) => void;
  elsewhere?: Record<string, any[]>;
  unread?: (t: any) => boolean; onMarkRead?: (addresses: string[]) => void; onMarkUnread?: (address: string) => void;
  onClosed: (addresses: string[]) => void; error: string | null; machines: { name: string; state: string }[];
}) {
  const [resizing, setResizing] = useState(false);
  const [folded, toggle] = useFolded();
  const down = machines.filter((m) => m.state !== "connected");
  const stateOf = (name: string | null) => (name === null ? "connected" : machines.find((m) => m.name === name)?.state ?? "unknown");
  const health = useHealth(hosts.filter((h) => stateOf(h.machine) === "connected").map((h) => h.machine));
  // The health card beside a host's name, placed in the window (the list
  // scrolls and clips what sticks out of it).
  const [hoverHost, setHoverHost] = useState<{ id: string; left: number; top: number } | null>(null);
  const [sshHosts, setSshHosts] = useState<string[]>([]);
  useEffect(() => { core.sshHosts().then(setSshHosts).catch(() => {}); }, []);
  const choices = [...new Set([...machines.map((m) => m.name), ...sshHosts])].sort();
  const [starting, setStarting] = useState<{ machine: string | null; folder: string; group: string } | null>(null);
  useEffect(() => {
    const open = () => setStarting({ machine: null, folder: "", group: "" });
    window.addEventListener("sheepy:new-session", open);
    return () => window.removeEventListener("sheepy:new-session", open);
  }, []);
  // Moving sessions: drag one onto a group of its host (or onto "New group").
  const [dragging, setDragging] = useState<Session | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null); // the session going into a new group
  const [groupName, setGroupName] = useState("");
  // Renaming a group: every session in it takes the new name.
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  // Sessions being closed show "Closing…"; closed ones leave the list at once,
  // without waiting for herdr-core's next picture.
  const [closing, setClosing] = useState<Set<string>>(new Set());
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const mark = (set: typeof setClosing, list: string[], on: boolean) => set((s) => {
    const n = new Set(s);
    list.forEach((a) => (on ? n.add(a) : n.delete(a)));
    return n;
  });
  const folders = (machine: string | null) => [...new Set(hosts.filter((h) => h.machine === machine).flatMap((h) => h.groups.flatMap((g) => g.sessions.map((s) => s.cwd ?? "")))).values()].filter(Boolean).sort();
  const closeSessions = (list: Session[], what: string) => setConfirm({
    title: `Close ${what}?`,
    body: `${list.length === 1 ? "Its Claude Code session ends" : `${list.length} Claude Code sessions end`} and ${list.length === 1 ? "its terminal is" : "their terminals are"} removed. The conversation stays in its log: you can resume it from Archived (⌘⇧F).`,
    action: list.length === 1 ? "Close session" : `Close ${list.length} sessions`,
    run: async () => {
      const addresses = list.map((s) => s.address);
      mark(setClosing, addresses, true);
      onClosed(addresses);
      const results = await Promise.allSettled(list.map((s) => core.closeSession(s.address)));
      const done = list.filter((_, i) => results[i].status === "fulfilled").map((s) => s.address);
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      mark(setClosing, addresses, false);
      mark(setClosed, done, true);
      core.refreshNow().catch(() => {});
      setMoveError(failed.length ? `${failed.length} of ${list.length} didn't close: ${String(failed[0].reason)}` : null);
    },
  });
  // From the command palette: close the open session, or its whole group.
  useEffect(() => {
    const find = () => {
      for (const h of hosts) for (const g of h.groups) for (const s of g.sessions) if (s.address === target?.address) return { g, s };
      return null;
    };
    const one = () => { const f = find(); if (f) closeSessions([f.s], `“${f.s.title}”`); };
    const all = () => { const f = find(); if (f) closeSessions(f.g.sessions, `the group “${f.g.name}”`); };
    window.addEventListener("sheepy:close-session", one);
    window.addEventListener("sheepy:close-group", all);
    return () => { window.removeEventListener("sheepy:close-session", one); window.removeEventListener("sheepy:close-group", all); };
  });
  const move = (address: string, group: string) => { setMoveError(null); onRegroup([address], group).catch((e) => setMoveError(String(e))); };
  const renameGroup = async (g: Win, name: string) => {
    setRenaming(null);
    const clean = name.replace(/\s+/g, " ").trim();
    if (!clean || clean === g.name) return;
    setMoveError(null);
    try { await onRegroup(g.sessions.map((s) => s.address), clean); } catch (e) { setMoveError(String(e)); }
  };

  // The person's order of a host's groups (drag a group's header onto another).
  const [order, setOrder] = useState<Record<string, string[]>>(() => {
    try { return JSON.parse(localStorage.getItem("group.order") ?? "{}"); } catch { return {}; }
  });
  const [draggingGroup, setDraggingGroup] = useState<{ host: string; id: string } | null>(null);
  const reorder = (h: Host, id: string, before: string) => {
    const ids = orderGroups(h.groups, order[h.id]).map((g: Win) => g.id);
    const next = { ...order, [h.id]: moveGroup(ids, id, before) };
    setOrder(next);
    localStorage.setItem("group.order", JSON.stringify(next));
  };

  const group = (h: Host, w: Win) => {
    const open = !folded.has(w.id);
    const first = w.sessions[0];
    const canDrop = dragging && dragging.machine === h.machine;
    const canReorder = draggingGroup && draggingGroup.host === h.id && draggingGroup.id !== w.id;
    const sessions = w.sessions.filter((s) => !closed.has(s.address));
    if (!sessions.length && w.sessions.length) return null;
    return (
      <div key={w.id} className={`window ${over === w.id ? "drop" : ""}`}
        onDragOver={(e) => { if (canDrop || canReorder) { e.preventDefault(); setOver(w.id); } }}
        onDragLeave={() => setOver((o) => (o === w.id ? null : o))}
        onDrop={(e) => {
          e.preventDefault(); setOver(null);
          if (canReorder) reorder(h, draggingGroup!.id, w.id);
          else if (canDrop) move(dragging!.address, w.name);
        }}>
        <div className="window-head">
          {renaming?.id === w.id ? (
            <input className="rename small" autoFocus value={renaming.name}
              onChange={(e) => setRenaming({ id: w.id, name: e.target.value })}
              onKeyDown={(e) => { if (e.key === "Enter") renameGroup(w, renaming.name); else if (e.key === "Escape") setRenaming(null); }}
              onBlur={() => setRenaming(null)} />
          ) : (
            <button className="window-toggle" onClick={() => toggle(w.id)} onDoubleClick={() => setRenaming({ id: w.id, name: w.name })}
              title="Double-click to rename · drag to reorder" draggable
              onDragStart={(e) => { e.dataTransfer.setData("text/plain", w.id); e.dataTransfer.effectAllowed = "move"; setDraggingGroup({ host: h.id, id: w.id }); }}
              onDragEnd={() => { setDraggingGroup(null); setOver(null); }}>
              <span className={`chev ${open ? "open" : ""}`}>›</span>
              <span className="label">{w.name}</span>
              {(() => { const n = sessions.filter((x) => !(target?.address === x.address) && unread(x.terminal)).length; return n ? <span className="count unread-count" title={`${n} unread`}>{n}</span> : <span className="count">{sessions.length}</span>; })()}
              {!open && w.status !== "idle" && <StatusDot status={w.status} />}
            </button>
          )}
          <button className="add" title={`New session in ${w.name}`}
            onClick={() => setStarting({ machine: h.machine, folder: first?.cwd ?? "", group: w.name })}>+</button>
          <button className="add close" title={`Close every session in ${w.name}…`}
            onClick={() => closeSessions(w.sessions, `the group “${w.name}”`)}>×</button>
        </div>
        {open && sessions.map((s) => {
          const on = target?.address === s.address;
          const isClosing = closing.has(s.address);
          const isNew = !on && unread(s.terminal);
          return (
            <div key={s.address}>
              <button className={`row ${on && target?.kind === "session" ? "on" : ""} ${isClosing ? "closing" : ""} ${isNew ? "unread" : ""}`} title={s.activity ?? s.title}
                draggable
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", s.address); e.dataTransfer.effectAllowed = "move"; setDragging(s); }}
                onDragEnd={() => { setDragging(null); setOver(null); }}
                onClick={() => onSelect({ kind: "session", address: s.address, title: s.title })}>
                <StatusDot status={s.status} />
                <span className="label">{isClosing ? `Closing ${s.title}…` : s.title}</span>
                {isNew && <span className="unread-dot" aria-label="Unread" />}
                {!isClosing && (onMarkRead || onMarkUnread) && (
                  <span className="row-x row-mark" title={isNew ? "Mark as read" : "Mark as unread"} aria-label={isNew ? "Mark as read" : "Mark as unread"}
                    {...pressable(() => { if (isNew) onMarkRead?.([s.address]); else onMarkUnread?.(s.address); })}>
                    {isNew ? (
                      // Mark as read: an opened envelope.
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 10.5 12 4l9 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19z" /><path d="m3 10.5 9 6 9-6" />
                      </svg>
                    ) : (
                      // Mark as unread: a closed envelope.
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="5.5" width="18" height="13" rx="1.5" /><path d="m3.5 6.5 8.5 6.5 8.5-6.5" />
                      </svg>
                    )}
                  </span>
                )}
                <span className="row-x" title="Close this session…" aria-label={`Close ${s.title}`}
                  {...pressable(() => closeSessions([s], `“${s.title}”`))}>×</span>
              </button>
              {on && logs[s.address] && s.agent !== "codex" && <SubAgents session={s} file={logs[s.address]} target={target} onSelect={onSelect} />}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    // Hidden, it keeps its place in the tree (its palettes and shortcuts still
    // work) and folds to nothing.
    <aside className={`sidebar ${hidden ? "hidden" : ""} ${resizing ? "resizing" : ""}`} aria-hidden={hidden || undefined}
      style={hidden ? undefined : { width }}>
      {!hidden && onResize && <ResizeHandle width={width} onResize={onResize} onDragging={setResizing} />}
      <div className="sidebar-head" data-tauri-drag-region>
        <span style={{ flex: 1 }} data-tauri-drag-region />
        {onHide && (
          <button className="head-btn" title="Hide sidebar (⌃⌘S)" aria-label="Hide sidebar" onClick={onHide}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M9 4v16" /></svg>
          </button>
        )}
        <button className="head-btn" title="Agent settings" aria-label="Agent settings" onClick={() => window.dispatchEvent(new Event("sheepy:agent-settings"))}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></svg>
        </button>
        <button className="head-btn" title="New session" onClick={() => setStarting({ machine: null, folder: "", group: "" })}>+</button>
        <button className="head-btn" title="Search conversations (⌘⇧F)" onClick={() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, shiftKey: true }))}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        </button>
      </div>
      {error && <div className="banner">herdr-core: {error}</div>}
      {moveError && <div className="banner">{moveError}</div>}
      {down.map((m) => (
        <div key={m.name} className="banner">
          {m.state === "needs_login" ? <>{m.name} needs a login. Refresh your credentials, then <Reconnect machine={m.name} onConnected={() => core.refreshNow().catch(() => {})} /></> : <>{m.name} is {m.state}</>}
        </div>
      ))}
      {starting && (
        <ErrorBoundary label="new session form">
        <NewSessionPalette hosts={choices} initial={starting} folders={folders}
          groups={(m) => hosts.filter((h) => h.machine === m).flatMap((h) => h.groups.map((g) => g.name))}
          onDone={() => setStarting(null)}
          onStarted={(address, title) => { core.refreshNow().catch(() => {}); onSelect({ kind: "session", address, title }); }} />
        </ErrorBoundary>
      )}
      <div className="sidebar-list">
        {hosts.every((h) => !h.groups.length) && !error && <div className="hint">No Claude Code sessions yet. Start one with +.</div>}
        {hosts.map((h) => {
          const open = !folded.has(h.id);
          const st = stateOf(h.machine);
          return (
            <div key={h.id} className="host">
              <div className="host-head"
                onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHoverHost({ id: h.id, ...cardPlace(r, 92) }); }}
                onMouseLeave={() => setHoverHost((x) => (x?.id === h.id ? null : x))}>
                <button className="host-toggle" onClick={() => toggle(h.id)}>
                  <span className={`chev ${open ? "open" : ""}`}>›</span>
                  <span className={`dot ${st === "connected" ? "dot-done" : st === "connecting" ? "dot-working" : "dot-blocked"}`} />
                  <span className="label">{h.name}</span>
                  {!open && h.status !== "idle" && <StatusDot status={h.status} />}
                </button>
                <button className="add" title={`New session on ${h.name}`}
                  onClick={() => setStarting({ machine: h.machine, folder: "", group: "" })}>+</button>
                {hoverHost?.id === h.id && st === "connected" && (
                  <div className="health-card" role="tooltip" style={{ left: hoverHost.left, top: hoverHost.top }}>
                    <Health s={health[h.machine ?? ""] as any} />
                  </div>
                )}
              </div>
              {open && orderGroups(h.groups, order[h.id]).map((w: Win) => group(h, w))}
              {open && !h.groups.length && <div className="hint indent">No sessions</div>}
              {open && (elsewhere[h.machine ?? ""] ?? []).length > 0 && (() => {
                // Sessions running outside Sheepy on this host: shown unless folded.
                const list = elsewhere[h.machine ?? ""];
                const shown = !folded.has(`elsewhere:${h.id}`);
                const busy = list.filter((x: any) => x.busy).length;
                return (
                  <div className="window elsewhere">
                    <div className="window-head">
                      <button className="window-toggle" aria-expanded={shown} onClick={() => toggle(`elsewhere:${h.id}`)}
                        title="Claude Code and Codex sessions running outside Sheepy (a terminal app, an editor, tmux)">
                        <span className={`chev ${shown ? "open" : ""}`}>›</span>
                        <span className="label">Sessions outside Sheepy</span>
                        <span className="count">{busy ? `${busy} busy · ${list.length}` : list.length}</span>
                      </button>
                    </div>
                    {shown && list.map((x: any) => (
                      <button key={x.address} className={`row ${target?.address === x.address ? "on" : ""}`} title={`${x.label} · ${x.app ?? "elsewhere"} · ${x.cwd ?? ""}`}
                        onClick={() => onSelect(elsewhereTarget(x) as Target)}>
                        <span className={`dot ${x.busy ? "dot-working" : "dot-idle"}`} />
                        <span className="label">{x.label}</span>
                        <span className={`row-model ${x.duplicate ? "warn" : ""}`}>{x.duplicate ? "Also open in Sheepy" : [x.agent === "codex" ? "Codex" : null, x.app].filter(Boolean).join(" · ")}</span>
                      </button>
                    ))}
                  </div>
                );
              })()}
              {open && dragging && dragging.machine === h.machine && (
                <div className={`new-group ${over === `new:${h.id}` ? "drop" : ""}`}
                  onDragOver={(e) => { e.preventDefault(); setOver(`new:${h.id}`); }}
                  onDragLeave={() => setOver((o) => (o === `new:${h.id}` ? null : o))}
                  onDrop={(e) => { e.preventDefault(); setOver(null); setNaming(dragging.address); setGroupName(""); }}>
                  Drop here for a new group
                </div>
              )}
            </div>
          );
        })}
        {naming && (
          <form className="new-group-name" onSubmit={(e) => { e.preventDefault(); if (groupName.trim()) move(naming, groupName); setNaming(null); }}>
            <input autoFocus value={groupName} placeholder="Name the new group" onChange={(e) => setGroupName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") setNaming(null); }} onBlur={() => setNaming(null)} />
          </form>
        )}
      </div>
      <Machines live={machines} />
      <Confirm request={confirm} onClose={() => setConfirm(null)} />
    </aside>
  );
}

// The sidebar's right edge: drag it to make the sidebar wider or narrower
// (kept with the view), double-click it for the usual width. With the
// keyboard: ←/→ by 10 pixels, Shift for 40.
function ResizeHandle({ width, onResize, onDragging }: { width: number; onResize: (px: number) => void; onDragging: (on: boolean) => void }) {
  const start = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = width;
    onDragging(true);
    const move = (m: MouseEvent) => onResize(clampSidebar(w0 + m.clientX - x0));
    const up = () => {
      onDragging(false);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  return (
    <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"
      aria-valuemin={SIDEBAR_MIN} aria-valuemax={SIDEBAR_MAX} aria-valuenow={width} tabIndex={0}
      title="Drag to resize · double-click for the usual width"
      onMouseDown={start}
      onDoubleClick={() => onResize(DEFAULT_VIEW.sidebarWidth)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        if (e.key === "ArrowLeft") { e.preventDefault(); onResize(clampSidebar(width - step)); }
        else if (e.key === "ArrowRight") { e.preventDefault(); onResize(clampSidebar(width + step)); }
      }} />
  );
}
