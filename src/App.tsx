import { useEffect, useMemo, useRef, useState } from "react";
import { core, type Facts } from "./lib/core";
import { hosts, mergeFacts, withMoves, pendingMoves, agentOf } from "./lib/sessions.js";
import { withHelperStates, helperMachines, helperOf, outdatedHelpers } from "./lib/helper.js";
import { openSessions, remember, forget, toReopen, endedOnPurpose } from "./lib/revive.js";
import { Sidebar, type Target } from "./components/Sidebar";
import { Chat } from "./components/Chat";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Palette } from "./components/Palette";
import { CommandPalette } from "./components/CommandPalette";
import { useView } from "./components/ViewMenu";
import { useModels } from "./components/ModelMenu";
import { isUnread, markRead, markUnread, noticeNew, parseSeen } from "./lib/unread.js";
import { elsewhere } from "./lib/elsewhere.js";
import { setupNeeds } from "./lib/setup.js";
import { Setup } from "./components/Setup";
import { Markdown } from "./components/Markdown";
import { AgentSettings } from "./components/AgentSettings";
import type { Machine } from "./lib/core";

export default function App() {
  const [facts, setFacts] = useState<Facts | null>(null);
  const [coreError, setCoreError] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | null>(() => {
    try { return JSON.parse(localStorage.getItem("target") ?? "null"); } catch { return null; }
  });
  // Session log files by terminal address, once found (sub-agents live beside them).
  const [logs, setLogs] = useState<Record<string, string>>({});

  useEffect(() => {
    core.terminals().then((f) => setFacts((p) => mergeFacts(p, f))).catch((e) => setCoreError(String(e)));
    const off = core.onTerminals((f) => { setFacts((p) => mergeFacts(p, f)); setCoreError(null); });
    return () => { off.then((u) => u()); };
  }, []);

  useEffect(() => { localStorage.setItem("target", JSON.stringify(target)); }, [target]);

  const [view, setView] = useView();

  // The machines herdr-core reaches and their state (its events don't carry them).
  const [machineList, setMachineList] = useState<Machine[]>([]);
  useEffect(() => {
    const load = () => core.machines().then((m) => setMachineList(m.machines ?? [])).catch(() => {});
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);
  const machines = machineList.length ? machineList : (facts?.machines ?? []);

  // ⌘K: the command palette. ⌘⇧F: search every session (or Archived).
  const [commands, setCommands] = useState(false);
  const [search, setSearch] = useState<null | "search" | "archived">(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); setSearch(null); setCommands((p) => !p); }
      else if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === "r") { e.preventDefault(); window.location.reload(); }
      else if (e.metaKey && e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); setCommands(false); setSearch((s) => (s ? null : "search")); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  // Development only: open a session on request (see watch_snapshot_requests).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const off = import("@tauri-apps/api/event").then((ev) => ev.listen<string>("dev-open", (e) => setTarget({ kind: "session", address: e.payload, title: e.payload })));
    return () => { off.then((u) => u()); };
  }, []);

  // A newer Sheepy was installed while this one runs: offer to restart into it.
  const [newer, setNewer] = useState(false);
  useEffect(() => {
    if (import.meta.env.DEV) return;
    const check = () => core.newerInstalled().then(setNewer).catch(() => {});
    check();
    const t = setInterval(check, 60000);
    return () => clearInterval(t);
  }, []);
  // A newer release on GitHub: offered, installed with one click (the same
  // checksum-checked installer), and restarted into. Asked at start and
  // every 6 hours; "Later" hides that version until the next one. "What's
  // new" shows the release's notes.
  const [release, setRelease] = useState<{ latest: string; notes?: string | null; state: "offer" | "updating" | "failed"; error?: string } | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  useEffect(() => {
    const check = () => core.updateCheck()
      .then((r) => {
        if (!r?.newer || !r.latest || localStorage.getItem("update.later") === r.latest) return;
        setRelease((x) => (x?.state === "updating" ? x : { latest: r.latest!, notes: r.notes ?? null, state: "offer" }));
      })
      .catch(() => {});
    check();
    const t = setInterval(check, 6 * 3600 * 1000);
    return () => clearInterval(t);
  }, []);
  const update = async () => {
    if (!release) return;
    setRelease({ ...release, state: "updating" });
    try { await core.updateInstall(); } catch (e) { setRelease({ ...release, state: "failed", error: String(e) }); }
  };
  const reachable = useMemo(() => [null, ...machines.filter((m) => m.state === "connected").map((m) => m.name)], [machines]);

  // Moving sessions to a group shows at once; herdr-core's next picture
  // (asked for right away) confirms it, and a failed move goes back.
  const [moves, setMoves] = useState<Record<string, string>>({});
  useEffect(() => { setMoves((m) => (Object.keys(m).length ? (pendingMoves(facts?.terminals ?? [], m) as Record<string, string>) : m)); }, [facts]);
  const regroup = async (addresses: string[], group: string) => {
    setMoves((m) => ({ ...m, ...Object.fromEntries(addresses.map((a) => [a, group])) }));
    try {
      await Promise.all(addresses.map((a) => core.setGroup(a, group)));
    } catch (e) {
      setMoves((m) => Object.fromEntries(Object.entries(m).filter(([a]) => !addresses.includes(a))));
      throw e;
    } finally {
      core.refreshNow().catch(() => {});
    }
  };
  // Sessions Sheepy's helper runs: their state, read from each machine with
  // one every few seconds, as their terminals' status (lib/helper.js).
  const [helperStates, setHelperStates] = useState<Record<string, any[]>>({});
  // Joined as one key ("" alone is this computer, so the list itself says if there are any).
  const helperList = helperMachines(facts?.terminals ?? []);
  const helperHosts = JSON.stringify(helperList);
  useEffect(() => {
    if (!helperList.length) return;
    let alive = true;
    const read = () => helperList.forEach((m) => core.agentStates(m || null)
      .then((l) => { if (alive) setHelperStates((s) => ({ ...s, [m]: l ?? [] })); }).catch(() => {}));
    read();
    const t = setInterval(read, 2500);
    return () => { alive = false; clearInterval(t); };
  }, [helperHosts]);
  const terms = useMemo(() => withHelperStates(facts?.terminals ?? [], helperStates), [facts, helperStates]);
  // Once per machine: the folders of helpers that ended are cleared.
  const cleaned = useRef(new Set<string>());
  useEffect(() => {
    for (const m of Object.keys(helperStates)) {
      if (cleaned.current.has(m)) continue;
      cleaned.current.add(m);
      const running = (facts?.terminals ?? []).filter((t: any) => t.state === "live" && (t.address.includes("/") ? t.address.split("/")[0] : "") === m)
        .map((t: any) => helperOf(t)?.key).filter(Boolean) as string[];
      core.agentClean(m || null, running).catch(() => {});
    }
  }, [helperStates]);
  // Sessions on an older helper (Sheepy was updated) move to this one's
  // once idle: the same conversation, folder, group and name.
  const updating = useRef(new Set<string>());
  useEffect(() => {
    for (const t of outdatedHelpers(terms)) {
      const h = (t as any).helper;
      if (updating.current.has(h.key)) continue;
      updating.current.add(h.key);
      core.agentRestart(t.address, h.key, h.agent, h.session, t.foreground?.cwd ?? (t as any).cwd ?? "", t.title || null, (t as any).labels?.["sheepy.group"] || null)
        .then((address) => { setTarget((x) => (x && x.address === t.address ? { ...x, address } : x)); core.refreshNow().catch(() => {}); })
        .catch((e) => console.warn("couldn't update", t.address, e));
    }
  }, [terms]);
  const list = useMemo(() => hosts(withMoves(terms, moves), machines, { byFolder: view.groupBy !== "none" }), [terms, moves, machines, view.groupBy]);
  // Each session's model and effort, from its log (and changes made here).
  const models = useModels(facts?.terminals ?? []);
  const terminal = target ? terms.find((t: any) => t.address === target.address) ?? null : null;

  // Setting up: the setup screen on its own when your computer lacks herdr-core or
  // any agent (or from ⌘K); encontra installed quietly where it's missing.
  const [setup, setSetup] = useState<"checking" | "first" | "asked" | "hidden">("checking");
  useEffect(() => {
    core.setupStatus().then((s) => setSetup(setupNeeds(s).show ? "first" : "hidden")).catch(() => setSetup("hidden"));
    const ask = () => setSetup("asked");
    window.addEventListener("sheepy:setup", ask);
    return () => window.removeEventListener("sheepy:setup", ask);
  }, []);
  // The agents' own settings, per machine (⌘K or the sidebar's gear).
  const [settings, setSettings] = useState(false);
  useEffect(() => {
    const open = () => setSettings(true);
    window.addEventListener("sheepy:agent-settings", open);
    return () => window.removeEventListener("sheepy:agent-settings", open);
  }, []);
  const [notices, setNotices] = useState<{ id: string; text: string; failed: boolean }[]>([]);
  const tried = useRef(new Set<string>());
  useEffect(() => {
    if (setup === "checking" || setup === "first") return;
    for (const m of reachable) {
      const key = m ?? "";
      if (tried.current.has(key)) continue;
      tried.current.add(key);
      // Its agents' programs, found now rather than when a session starts.
      core.prewarm(m).catch(() => {});
      core.ensureEncontra(m)
        .then((done) => {
          if (!done) return;
          setNotices((n) => [...n, { id: `e:${key}`, text: done, failed: false }]);
          setTimeout(() => setNotices((n) => n.filter((x) => x.id !== `e:${key}`)), 6000);
        })
        .catch((e) => setNotices((n) => [...n, { id: `e:${key}`, text: String(e), failed: true }]));
    }
  }, [reachable.join(","), setup]);

  // Sessions running outside Sheepy, on each machine it reaches: asked
  // every 15 s and on coming back to the window, Sheepy's own left out.
  const [found, setFound] = useState<Record<string, any[]>>({});
  useEffect(() => {
    let alive = true;
    const look = () => reachable.forEach((m) => core.discover(m)
      .then((a) => {
        // Only a list counts: anything else is nothing found, not a crash.
        const list = Array.isArray(a?.sessions) ? a.sessions : [];
        if (alive) setFound((f) => ({ ...f, [m ?? ""]: list }));
      })
      .catch(() => {}));
    look();
    const t = setInterval(look, 15000);
    window.addEventListener("focus", look);
    return () => { alive = false; clearInterval(t); window.removeEventListener("focus", look); };
  }, [reachable.join(",")]);
  // Sessions that end without being closed (the machine or herdr-core
  // restarting) come back (lib/revive.js): what's open is remembered, and on
  // each machine, once its sessions and discovery are known, the ones no
  // longer running anywhere are reopened, in the chat, in their folder and group.
  const [memory, setMemory] = useState<Record<string, any>>(() => { try { return JSON.parse(localStorage.getItem("open.sessions") ?? "{}"); } catch { return {}; } });
  const openNow = useMemo(() => openSessions(terms, logs, found), [terms, logs, found]);
  // Sessions being closed: still running for a moment, not remembered again.
  const closing = useRef(new Set<string>());
  const save = (next: Record<string, any>) => { localStorage.setItem("open.sessions", JSON.stringify(next)); return next; };
  useEffect(() => {
    if (!facts) return;
    const live = new Set((terms as any[]).filter((t) => t.state === "live").map((t) => t.address as string));
    for (const a of closing.current) if (!live.has(a)) closing.current.delete(a);
    setMemory((m) => save(remember(m, openNow, Date.now(), [...closing.current])));
  }, [openNow]);
  // A session whose agent quit while its machine's herdr-core kept running
  // ended on purpose: forgotten, not brought back.
  const lastTerms = useRef<any[] | null>(null);
  useEffect(() => {
    if (!facts) return;
    const before = lastTerms.current;
    lastTerms.current = terms;
    if (!before) return;
    setMemory((m) => { const gone = endedOnPurpose(m, before, terms); return gone.length ? save(forget(m, gone)) : m; });
  }, [terms]);
  const reopened = useRef(new Set<string>());
  useEffect(() => {
    if (!facts) return;
    const withHelpers = new Set(helperMachines(facts.terminals ?? []));
    for (const m of reachable) {
      const key = m ?? "";
      if (reopened.current.has(key) || !(key in found) || (withHelpers.has(key) && !(key in helperStates))) continue;
      reopened.current.add(key);
      const list = toReopen(memory, openNow, m, (found[key] ?? []).map((x: any) => x?.session).filter(Boolean));
      if (!list.length) continue;
      const id = `reopen:${key}`;
      const where = m ?? "this computer";
      setNotices((n) => [...n, { id, text: `Reopening ${list.length} session${list.length === 1 ? "" : "s"} on ${where} that ended…`, failed: false }]);
      (async () => {
        let done = 0;
        const queue = [...list];
        const work = async () => {
          for (let s = queue.shift(); s; s = queue.shift()) {
            try {
              const address = await core.resume(m, s.cwd ?? "", s.session, s.title ?? undefined, s.agent);
              if (s.group) await core.setGroup(address, s.group).catch(() => {});
              done += 1;
            } catch (e) { console.warn("couldn't reopen", s.session, e); }
          }
        };
        await Promise.all([work(), work(), work()]);
        core.refreshNow().catch(() => {});
        setNotices((n) => [...n.filter((x) => x.id !== id), { id, text: done === list.length ? `Reopened ${done} session${done === 1 ? "" : "s"} on ${where}.` : `Reopened ${done} of ${list.length} sessions on ${where}; the rest are in Archived (⌘⇧F).`, failed: done < list.length }]);
        if (done === list.length) setTimeout(() => setNotices((n) => n.filter((x) => x.id !== id)), 8000);
      })();
    }
  }, [facts, found, reachable.join(","), helperStates]);
  const outside = useMemo(() => {
    const out: Record<string, any[]> = {};
    for (const [m, list] of Object.entries(found)) out[m] = elsewhere(list, m || null, terms);
    return out;
  }, [found, facts]);

  // Read and unread: which sessions changed since the person last looked.
  const [seen, setSeen] = useState(() => parseSeen(localStorage.getItem("seen")));
  // Each session's turn count, so a reply after the last look counts however its status settles.
  const turns = useMemo(() => Object.fromEntries(terms.map((t: any) => [t.address, t.turn])), [terms]);
  useEffect(() => { localStorage.setItem("seen", JSON.stringify(seen)); }, [seen]);
  useEffect(() => { setSeen((s) => noticeNew(s, terms)); }, [terms]);
  // The open session is being read: when it's opened, and as it changes
  // while the window has the person's attention.
  useEffect(() => {
    if (!target || (typeof document.hasFocus === "function" && !document.hasFocus())) return;
    setSeen((s) => markRead(s, target.address, Date.now(), turns));
  }, [target?.address, terminal?.status_ms, terminal?.turn]);
  useEffect(() => {
    const focus = () => { if (target) setSeen((s) => markRead(s, target.address, Date.now(), turns)); };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [target?.address]);
  // ⌘K: this session unread, or every session read.
  useEffect(() => {
    const unread = () => { if (target) setSeen((s) => markUnread(s, target.address)); };
    const allRead = () => setSeen((s) => markRead(s, (facts?.terminals ?? []).map((t) => t.address), Date.now(), turns));
    window.addEventListener("sheepy:mark-unread", unread);
    window.addEventListener("sheepy:mark-all-read", allRead);
    return () => { window.removeEventListener("sheepy:mark-unread", unread); window.removeEventListener("sheepy:mark-all-read", allRead); };
  }, [target?.address, facts]);

  return (
    <div className={`app ${view.sidebar ? "" : "no-sidebar"}`}>
      {/* The sidebar hidden (⌃⌘S): a button to bring it back, past the window's buttons. */}
      {!view.sidebar && (
        <button className="head-btn sidebar-show" title="Show sidebar (⌃⌘S)" aria-label="Show sidebar" onClick={() => setView({ sidebar: true })}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M9 4v16" /></svg>
        </button>
      )}
      {newer && (
        <div className="update-bar">
          A newer version of Sheepy is installed.
          <button onClick={() => core.restart()}>Restart now</button>
          <button className="link" onClick={() => setNewer(false)}>Later</button>
        </div>
      )}
      {(setup === "first" || setup === "asked") && (
        <Setup onReady={() => (setup === "first" ? window.location.reload() : setSetup("hidden"))} onClose={setup === "asked" ? () => setSetup("hidden") : undefined} />
      )}
      {notices.length > 0 && (
        <div className="notices" role="status">
          {notices.map((n) => (
            <div key={n.id} className={`banner ${n.failed ? "" : "info"}`}>
              {n.text}
              {n.failed && <button className="link" onClick={() => setNotices((x) => x.filter((y) => y.id !== n.id))}>Dismiss</button>}
            </div>
          ))}
        </div>
      )}
      {release && (
        <div className="update-bar" role="status">
          {release.state === "updating" ? `Updating to Sheepy ${release.latest}… it restarts when done.`
            : release.state === "failed" ? `Couldn't update: ${release.error}`
            : `Sheepy ${release.latest.replace(/^v/, "")} is available.`}
          {release.state !== "updating" && <button onClick={update}>{release.state === "failed" ? "Try again" : "Update"}</button>}
          {release.notes && <button className="link" aria-expanded={notesOpen} onClick={() => setNotesOpen(!notesOpen)}>{notesOpen ? "Hide what's new" : "What's new"}</button>}
          {release.state !== "updating" && <button className="link" onClick={() => { localStorage.setItem("update.later", release.latest); setRelease(null); }}>Later</button>}
          {notesOpen && release.notes && <div className="update-notes"><Markdown text={release.notes} /></div>}
        </div>
      )}
      {settings && <AgentSettings machines={reachable} onClose={() => setSettings(false)} />}
      <Palette open={search !== null} tab={search ?? "search"} onClose={() => setSearch(null)} machines={reachable} known={machines} terminals={facts?.terminals ?? []} onOpen={setTarget} />
      <CommandPalette open={commands} onClose={() => setCommands(false)} hosts={list} view={view} setView={setView}
        onOpen={setTarget} onSearch={(tab) => { setCommands(false); setSearch(tab); }} />
      <ErrorBoundary label="sidebar">
      <Sidebar
        hosts={list}
        target={target}
        logs={logs}
        onSelect={setTarget}
        onRegroup={regroup}
        unread={(t) => isUnread(t, seen)}
        elsewhere={outside}
        onMarkRead={(addresses) => setSeen((s) => markRead(s, addresses, Date.now(), turns))}
        onMarkUnread={(address) => setSeen((s) => markUnread(s, address))}
        onClosed={(addresses) => {
          setTarget((t) => (t && addresses.includes(t.address) ? null : t));
          // Closed on purpose: not to be reopened.
          for (const a of addresses) closing.current.add(a);
          setMemory((m) => save(forget(m, addresses)));
        }}
        error={coreError}
        machines={machines}
        hidden={!view.sidebar}
        onHide={() => setView({ sidebar: false })}
        width={view.sidebarWidth}
        onResize={(px) => setView({ sidebarWidth: px })}
      />
      </ErrorBoundary>
      <main className="main">
        {target ? (
          <ErrorBoundary key={target.kind === "subagent" ? `${target.address}:${target.id}` : target.address} label="conversation">
          <Chat
            key={target.kind === "subagent" ? `${target.address}:${target.id}` : target.address}
            target={target}
            terminal={terminal}
            onLog={(address, file) => setLogs((l) => (l[address] === file ? l : { ...l, [address]: file }))}
            onOpenSubagent={(t) => setTarget(t)}
            view={view}
            setView={setView}
            model={models.shown(target.address)}
            onModelChanged={(c) => { models.changed(target.address, c); setTimeout(models.read, 1500); }}
            outside={(outside[target.kind === "external" ? target.machine ?? "" : (target.address.includes("/") ? target.address.split("/")[0] : "")] ?? [])}
            // A session that's no longer running there (its terminal gone, or a
            // shell now): what Sheepy remembered of it, to resume it.
            ended={target.kind === "session" && facts && !(terminal && agentOf(terminal)) ? Object.values(memory).find((m: any) => m.address === target.address) ?? null : null}
          />
          </ErrorBoundary>
        ) : (
          <div className="empty" data-tauri-drag-region>
            <div className="empty-body">{view.sidebar ? "Pick a session on the left, or start one with +." : "Show the sidebar (⌃⌘S) to pick a session, or start one from ⌘K."}</div>
          </div>
        )}
      </main>
    </div>
  );
}
