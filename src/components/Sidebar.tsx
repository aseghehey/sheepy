import { useEffect, useRef, useState, type CSSProperties } from "react";
import { pressable } from "./pressable";
import { elsewhereTarget } from "../lib/elsewhere.js";
import { clampSidebar, cardPlace, SIDEBAR_MIN, SIDEBAR_MAX, DEFAULT_VIEW } from "../lib/view.js";
import { Reconnect } from "./Reconnect";
import { NewSessionPalette } from "./NewSessionPalette";
import { ErrorBoundary } from "./ErrorBoundary";
import { core, machineOf } from "../lib/core";
import { subagentRow, visibleSubagents, orderGroups, moveGroup, sidebarSessions, stepSession } from "../lib/sessions.js";
import { nestForks } from "../lib/forks.js";
import { timeOf, violationLines } from "../lib/reconciler.js";
import { useShortcutHint } from "./Shortcuts";
import { feature } from "../lib/features.js";
import { Machines, useHealth, Health } from "./Machines";
import { Confirm, type ConfirmRequest } from "./Confirm";
import { PlusIcon, CloseIcon, SearchIcon, SidebarIcon, SlidersIcon, MailIcon, MailOpenIcon, ChevronIcon } from "./icons";

export type Target =
  | { kind: "session"; address: string; title: string; jump?: { offset: number; words: string }; resumed?: boolean }
  | { kind: "subagent"; address: string; id: string; file: string; title: string; parentTitle: string }
  | { kind: "external"; address: string; machine: string | null; pid: number; file: string; agent: string; title: string; app: string | null; cwd: string; session: string; duplicate?: boolean; status?: string | null };

// `shell`: a shell Sheepy left when it moved the conversation on (lib/sessions.js isLeftShell).
interface Session { address: string; title: string; status: string; activity: string | null; machine: string | null; cwd?: string | null; terminal?: any; agent?: string | null; shell?: boolean }
// A group: the person's own (`own`), a folder's (`folder`), or all of a host's (neither).
interface Win { id: string; name: string; machine: string | null; status: string; own?: boolean; folder?: string | null; sessions: Session[] }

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
        <span className={`chev ${open ? "open" : ""}`}><ChevronIcon /></span>
        <span className="label">{total === 1 ? "1 sub-agent" : `${total} sub-agents`}</span>
        {running > 0 && <span className="meta">{running} running</span>}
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

export function Sidebar({ hosts, target, logs, forked, forkParents, onSelect, onRegroup, unread = () => false, onMarkRead, onMarkUnread, onClosed, onCloseFailed, error, machines, reach = {}, violations = {}, hidden = false, onHide, width = 280, onResize, elsewhere = {} }: {
  hosts: Host[]; target: Target | null; logs: Record<string, string>; onSelect: (t: Target) => void;
  // The addresses of sessions that are forks of another (lib/forks.js).
  forked?: Set<string>;
  // Each open fork's parent's address: a fork is shown under its parent.
  forkParents?: Map<string, string>;
  onRegroup: (addresses: string[], group: string) => Promise<void>;
  hidden?: boolean; onHide?: () => void; width?: number; onResize?: (px: number) => void;
  elsewhere?: Record<string, any[]>;
  // What Sheepy knows of each machine's sessions (lib/reconciler.js reachOf), by name ("": this computer).
  reach?: Record<string, { now: string; why?: string; retry_at?: number | null }>;
  // What Sheepy's check last found wrong on each machine (lib/reconciler.js violationsOf), by name ("": this computer).
  violations?: Record<string, { kind: string; session: string | null }[]>;
  unread?: (t: any) => boolean; onMarkRead?: (addresses: string[]) => void; onMarkUnread?: (address: string) => void;
  onClosed: (addresses: string[]) => void; onCloseFailed?: (addresses: string[], why: string) => void; error: string | null; machines: { name: string; state: string }[];
}) {
  const [resizing, setResizing] = useState(false);
  const sidebarKey = useShortcutHint("sidebar");
  const searchKey = useShortcutHint("search");
  const [folded, toggle] = useFolded();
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
  const shellEnds = "Its shell ends, with anything still running in it, and its terminal is removed.";
  const closeSessions = (list: Session[], what: string) => setConfirm({
    title: `Close ${what}?`,
    body: list.length === 1 && list[0].shell ? shellEnds
      : `${list.length === 1 ? "Its Claude Code session ends" : `${list.length} Claude Code sessions end`} and ${list.length === 1 ? "its terminal is" : "their terminals are"} removed. The conversation stays in its log: you can resume it from Archived${searchKey}.${list.some((s) => s.shell) ? " A shell among them ends with anything still running in it." : ""}`,
    action: list.length === 1 ? (list[0].shell ? "Close terminal" : "Close session") : `Close ${list.length} sessions`,
    run: async () => {
      const addresses = list.map((s) => s.address);
      mark(setClosing, addresses, true);
      onClosed(addresses);
      const results = await Promise.allSettled(list.map((s) => core.closeSession(s.address)));
      const done = list.filter((_, i) => results[i].status === "fulfilled").map((s) => s.address);
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length) onCloseFailed?.(list.filter((_, i) => results[i].status === "rejected").map((s) => s.address), String(failed[0].reason));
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

  // Shortcuts (lib/keys.js): the previous or next session as listed here,
  // or the next unread one, even in a folded group (which then unfolds); or
  // the nth one shown. Sessions being closed are passed over. The listeners
  // read the sidebar as last drawn (`drawn`), so a key pressed just after
  // a new list arrives goes by it.
  const drawn = useRef({ hosts, order, folded, closed, closing, forkParents, target, unread, onSelect, toggle });
  drawn.current = { hosts, order, folded, closed, closing, forkParents, target, unread, onSelect, toggle };
  useEffect(() => {
    const listed = () => {
      const d = drawn.current;
      return sidebarSessions(d.hosts, { order: d.order, folded: d.folded, closed: d.closed, nest: (s) => nestForks(s, d.forkParents) });
    };
    const open = (row: { session: Session; folds: string[] } | undefined) => {
      if (!row) return;
      const d = drawn.current;
      for (const id of row.folds) d.toggle(id);
      d.onSelect({ kind: "session", address: row.session.address, title: row.session.title });
    };
    const step = (e: Event) => {
      const { dir, unread: only } = (e as CustomEvent).detail ?? {};
      const d = drawn.current;
      const rows = listed();
      const staying = (s: Session) => !d.closing.has(s.address);
      const ok = only ? (s: Session) => staying(s) && d.unread(s.terminal) : staying;
      const next = stepSession(rows, d.target?.address ?? null, dir, { ok, folded: Boolean(only) });
      open(rows.find((r) => r.session === next));
    };
    // The ninth: the last one, as in Safari's tabs.
    const nth = (e: Event) => {
      const rows = listed().filter((r) => !r.hidden);
      const n = Number((e as CustomEvent).detail);
      open(n === 9 ? rows[rows.length - 1] : rows[n - 1]);
    };
    window.addEventListener("sheepy:step-session", step);
    window.addEventListener("sheepy:session-at", nth);
    return () => { window.removeEventListener("sheepy:step-session", step); window.removeEventListener("sheepy:session-at", nth); };
  }, []);

  const group = (h: Host, w: Win) => {
    const open = !folded.has(w.id);
    const first = w.sessions[0];
    // Into the person's own group; back to its folder's (or the one list) out of one.
    const canDrop = dragging && dragging.machine === h.machine && !w.sessions.some((s) => s.address === dragging.address)
      && (w.own || w.folder == null || dragging.cwd === w.folder);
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
          else if (canDrop) move(dragging!.address, w.own ? w.name : "");
        }}>
        <div className="window-head">
          {renaming?.id === w.id ? (
            <input className="rename small" autoFocus value={renaming.name}
              onChange={(e) => setRenaming({ id: w.id, name: e.target.value })}
              onKeyDown={(e) => { if (e.key === "Enter") renameGroup(w, renaming.name); else if (e.key === "Escape") setRenaming(null); }}
              onBlur={() => setRenaming(null)} />
          ) : (
            <button className="window-toggle" onClick={() => toggle(w.id)} onDoubleClick={() => setRenaming({ id: w.id, name: w.name })}
              title={w.own ? "Double-click to rename · drag to reorder" : `${w.folder || "Every session on this host, newest first"} · double-click to make it a group of your own · drag to reorder`} draggable
              onDragStart={(e) => { e.dataTransfer.setData("text/plain", w.id); e.dataTransfer.effectAllowed = "move"; setDraggingGroup({ host: h.id, id: w.id }); }}
              onDragEnd={() => { setDraggingGroup(null); setOver(null); }}>
              <span className={`chev ${open ? "open" : ""}`}><ChevronIcon /></span>
              <span className="label">{w.name}</span>
              {!open && w.status !== "idle" && <StatusDot status={w.status} />}
              <span className="slot">{(() => { const n = sessions.filter((x) => !(target?.address === x.address) && unread(x.terminal)).length; return n ? <span className="count unread-count" title={`${n} unread`}>{n}</span> : <span className="count">{sessions.length}</span>; })()}</span>
            </button>
          )}
          {/* Shown on hover, over the row's right end (they take no room). */}
          <span className="actions">
            <button className="add" title={`New session in ${w.name}`}
              onClick={() => setStarting({ machine: h.machine, folder: first?.cwd ?? "", group: w.own ? w.name : "" })}><PlusIcon size={13} /></button>
            <button className="add close" title={`Close every session in ${w.name}…`}
              onClick={() => closeSessions(w.sessions, `the group “${w.name}”`)}><CloseIcon size={12} /></button>
          </span>
        </div>
        {open && sessions.length > 0 && <div className="window-rows">{nestForks(sessions, forkParents).map(({ session: s, depth }) => {
          const on = target?.address === s.address;
          const isClosing = closing.has(s.address);
          const isNew = !on && unread(s.terminal);
          return (
            <div key={s.address} className={depth ? "fork-child" : undefined} style={depth ? ({ "--depth": Math.min(depth, 4) } as CSSProperties) : undefined}>
              <button className={`row ${on && target?.kind === "session" ? "on" : ""} ${isClosing ? "closing" : ""} ${isNew ? "unread" : ""}`} title={s.activity ?? s.title}
                draggable
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", s.address); e.dataTransfer.effectAllowed = "move"; setDragging(s); }}
                onDragEnd={() => { setDragging(null); setOver(null); }}
                onClick={() => onSelect({ kind: "session", address: s.address, title: s.title })}>
                {/* One sign per row: a dot only while it works or needs you; unread is bold. */}
                {s.status === "working" || s.status === "blocked" || s.status === "error" ? <StatusDot status={s.status} /> : <span className="dot-space" aria-hidden="true" />}
                <span className="label">{isClosing ? `Closing ${s.title}…` : s.title}</span>
                {forked?.has(s.address) && !isClosing && <span className="row-tag" title="A fork of another conversation">Forked</span>}
                {s.shell && !isClosing && <span className="row-tag" title="A shell Sheepy left here when it moved the conversation on: close it once what runs in it is done">Shell</span>}
                <span className="slot">{isNew && <span className="unread-dot" aria-label="Unread" />}</span>
                {!isClosing && (onMarkRead || onMarkUnread) && (
                  <span className="row-x row-mark" title={isNew ? "Mark as read" : "Mark as unread"} aria-label={isNew ? "Mark as read" : "Mark as unread"}
                    {...pressable(() => { if (isNew) onMarkRead?.([s.address]); else onMarkUnread?.(s.address); })}>
                    {/* Mark as read: an opened envelope; as unread: a closed one. */}
                    {isNew ? <MailOpenIcon size={13} /> : <MailIcon size={13} />}
                  </span>
                )}
                <span className="row-x" title="Close this session…" aria-label={`Close ${s.title}`}
                  {...pressable(() => closeSessions([s], `“${s.title}”`))}><CloseIcon size={11} /></span>
              </button>
              {on && logs[s.address] && s.agent !== "codex" && feature("sidebarSubagents") && <SubAgents session={s} file={logs[s.address]} target={target} onSelect={onSelect} />}
            </div>
          );
        })}</div>}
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
          <button className="head-btn" title={`Hide sidebar${sidebarKey}`} aria-label="Hide sidebar" onClick={onHide}><SidebarIcon /></button>
        )}
        <button className="head-btn" title="Agent settings" aria-label="Agent settings" onClick={() => window.dispatchEvent(new Event("sheepy:agent-settings"))}><SlidersIcon /></button>
        <button className="head-btn" title="New session" aria-label="New session" onClick={() => setStarting({ machine: null, folder: "", group: "" })}><PlusIcon /></button>
        <button className="head-btn" title={`Search conversations${searchKey}`} aria-label="Search conversations" onClick={() => window.dispatchEvent(new Event("sheepy:search"))}><SearchIcon /></button>
      </div>
      {error && <div className="banner">herdr-core: {error}</div>}
      {moveError && <div className="banner">{moveError}</div>}
      {starting && (
        <ErrorBoundary label="new session form">
        <NewSessionPalette hosts={choices} initial={starting} folders={folders}
          taken={hosts.flatMap((h) => h.groups.flatMap((g: Win) => g.sessions.map((x) => x.title)))}
          groups={(m) => hosts.filter((h) => h.machine === m).flatMap((h) => h.groups.map((g) => g.name))}
          onDone={() => setStarting(null)}
          onStarted={(address, title) => { core.refreshNow().catch(() => {}); onSelect({ kind: "session", address, title }); }} />
        </ErrorBoundary>
      )}
      <div className="sidebar-list">
        {/* Said once: nowhere has a session yet, or under the one machine that has none. */}
        {hosts.every((h) => !h.groups.length) && !error && <div className="hint">No sessions yet. Start one with +.</div>}
        {hosts.map((h) => {
          const open = !folded.has(h.id);
          const st = stateOf(h.machine);
          // Sheepy's own knowledge of its sessions, once herdr-core reaches
          // it: not known yet, its last look failed (decision 8), or
          // herdr-core is being updated there (decision 28). An update is
          // said whatever the line's state: a machine's line reconnects as
          // its herdr-core restarts, and that's the update, not an outage.
          const updating = reach[h.machine ?? ""]?.now === "updating";
          const known = st === "connected" || updating ? reach[h.machine ?? ""] : undefined;
          // What Sheepy's check last found wrong there (decision 22), whatever
          // its state now: a violation is never hidden.
          const checkLines = violationLines(violations[h.machine ?? ""]);
          return (
            <div key={h.id} className="host">
              <div className="host-head"
                onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHoverHost({ id: h.id, ...cardPlace(r, 92) }); }}
                onMouseLeave={() => setHoverHost((x) => (x?.id === h.id ? null : x))}>
                <button className="host-toggle" onClick={() => toggle(h.id)}>
                  <span className={`chev ${open ? "open" : ""}`}><ChevronIcon /></span>
                  {st !== "connected" && !updating && <span className={`dot ${st === "connecting" ? "dot-working" : "dot-blocked"}`} title={st} />}
                  <span className="label">{h.name}</span>
                  {known?.now === "checking" && <span className="host-checking">checking…</span>}
                  {known?.now === "updating" && <span className="host-checking" title="herdr-core is being updated: its sessions run on">updating…</span>}
                  {!open && h.status !== "idle" && <span className="slot"><StatusDot status={h.status} /></span>}
                </button>
                <span className="actions">
                  <button className="add" title={`New session on ${h.name}`}
                    onClick={() => setStarting({ machine: h.machine, folder: "", group: "" })}><PlusIcon size={13} /></button>
                </span>
                {hoverHost?.id === h.id && st === "connected" && (
                  <div className="health-card" role="tooltip" style={{ left: hoverHost.left, top: hoverHost.top }}>
                    <Health s={health[h.machine ?? ""] as any} />
                  </div>
                )}
              </div>
              {known?.now === "down" && known.why && (
                <div className="host-note" role="status">{known.why}{known.retry_at ? `: Sheepy looks again at ${timeOf(known.retry_at)}.` : ""}</div>
              )}
              {h.machine && st !== "connected" && st !== "connecting" && !(updating && st !== "needs_login") && (
                <div className="host-note">
                  {st === "needs_login" ? <>Needs a login: refresh your credentials, then <Reconnect machine={h.machine} onConnected={() => core.refreshNow().catch(() => {})} /></> : <>Out of reach ({st})</>}
                </div>
              )}
              {checkLines.length > 0 && (
                <div className="host-note" role="status">{checkLines.map((line, i) => <div key={i}>{line}</div>)}</div>
              )}
              {open && orderGroups(h.groups, order[h.id]).map((w: Win) => group(h, w))}
              {open && !h.groups.length && !hosts.every((x) => !x.groups.length) && <div className="hint indent">No sessions</div>}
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
                        <span className={`chev ${shown ? "open" : ""}`}><ChevronIcon /></span>
                        <span className="label">Sessions outside Sheepy</span>
                        <span className="count">{busy ? `${busy} busy · ${list.length}` : list.length}</span>
                      </button>
                    </div>
                    {shown && list.length > 0 && <div className="window-rows">{list.map((x: any) => (
                      <button key={x.address} className={`row ${target?.address === x.address ? "on" : ""}`} title={`${x.label} · ${x.app ?? "elsewhere"} · ${x.cwd ?? ""}`}
                        onClick={() => onSelect(elsewhereTarget(x) as Target)}>
                        <span className={`dot ${x.busy ? "dot-working" : "dot-idle"}`} />
                        <span className="label">{x.label}</span>
                        <span className={`row-model ${x.duplicate ? "warn" : ""}`}>{x.duplicate ? "Also open in Sheepy" : [x.agent === "codex" ? "Codex" : null, x.app].filter(Boolean).join(" · ")}</span>
                      </button>
                    ))}</div>}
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
      <Machines />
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
