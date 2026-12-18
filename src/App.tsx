import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { core, machineOf, type Facts } from "./lib/core";
import { hosts, mergeFacts, withMoves, pendingMoves, agentOf, sessionTitle, isLeftShell } from "./lib/sessions.js";
import { withHelperStates, helperMachines, helperOf, outdatedHelpers } from "./lib/helper.js";
import { openSessions, observe, missing, settle, holderStale, toReopen, markClosing, closeFailed, fromMemory, applied, recordAt } from "./lib/revive.js";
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
import { Markdown, OpenFile } from "./components/Markdown";
import { Viewer, useViewer } from "./components/Viewer";
import { AgentSettings } from "./components/AgentSettings";
import { ThemeGallery } from "./components/ThemeGallery";
import { Timings } from "./components/Timings";
import { useNotify, NotifyNotices, NotifyOffer, NotificationSettings } from "./components/Notifications";
import { ShellPanel } from "./components/ShellPanel";
import { isShellKey } from "./lib/view.js";
import { EMPTY_HISTORY, navigate, goBack, goForward, forget, moved, historyKey } from "./lib/history.js";
import { newLinks, forkOf, forkedAddresses, forkParents, parentAddress, sessionOf } from "./lib/forks.js";
import { checkDue, UPDATE_EVERY } from "./lib/update.js";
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

  // Back and forward between the conversations looked at (lib/history.js):
  // going to one with `go` is a step; ⌘[ ⌘], the mouse's side buttons and
  // the header's ‹ › walk them. Kept in refs too, so a key press reads the latest.
  const [history, setHistoryState] = useState(EMPTY_HISTORY);
  const historyNow = useRef(EMPTY_HISTORY);
  const targetNow = useRef(target);
  targetNow.current = target;
  const setHistory = (h: typeof EMPTY_HISTORY) => { historyNow.current = h; setHistoryState(h); };
  const go = (next: Target) => {
    setHistory(navigate(historyNow.current, targetNow.current, next, { replace: Boolean((next as any).resumed) }));
    targetNow.current = next;
    setTarget(next);
  };
  const step = (dir: number) => {
    const r = dir < 0 ? goBack(historyNow.current, targetNow.current) : goForward(historyNow.current, targetNow.current);
    if (!r) return;
    setHistory(r.history);
    targetNow.current = r.target;
    setTarget(r.target);
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => { const dir = historyKey(e); if (dir) { e.preventDefault(); step(dir); } };
    // Buttons 3 and 4: a mouse's back and forward.
    const mouse = (e: MouseEvent) => { if (e.button === 3 || e.button === 4) { e.preventDefault(); step(e.button === 3 ? -1 : 1); } };
    const back = () => step(-1);
    const forward = () => step(1);
    window.addEventListener("keydown", key);
    window.addEventListener("mouseup", mouse);
    window.addEventListener("sheepy:back", back);
    window.addEventListener("sheepy:forward", forward);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("mouseup", mouse);
      window.removeEventListener("sheepy:back", back);
      window.removeEventListener("sheepy:forward", forward);
    };
  }, []);

  const [view, setView] = useView();
  // Files an agent pointed to, open beside the conversation.
  const viewer = useViewer();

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
  // The terminal panel (⌃`, ⌘K, the header's button): a shell where the open session runs.
  const [shell, setShell] = useState(false);
  useEffect(() => {
    // Caught before the shell itself sees it, which would take ⌃` as a key of its own.
    const key = (e: KeyboardEvent) => { if (isShellKey(e)) { e.preventDefault(); e.stopPropagation(); setShell((p) => !p); } };
    const toggle = () => setShell((p) => !p);
    window.addEventListener("keydown", key, true);
    window.addEventListener("sheepy:toggle-shell", toggle);
    return () => { window.removeEventListener("keydown", key, true); window.removeEventListener("sheepy:toggle-shell", toggle); };
  }, []);
  // Development only: open a session on request (see watch_snapshot_requests).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const off = import("@tauri-apps/api/event").then((ev) => ev.listen<string>("dev-open", (e) => go({ kind: "session", address: e.payload, title: e.payload })));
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
  // checksum-checked installer), and restarted into. Asked at start, every
  // hour, and when the window comes to the front after 15 minutes
  // (lib/update.js); "Later" hides that version until the next one.
  // "What's new" shows the release's notes.
  const [release, setRelease] = useState<{ latest: string; notes?: string | null; state: "offer" | "updating" | "failed"; error?: string } | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  useEffect(() => {
    let last = 0;
    const check = () => {
      last = Date.now();
      core.updateCheck()
        .then((r) => {
          if (!r?.newer || !r.latest || localStorage.getItem("update.later") === r.latest) return;
          setRelease((x) => (x?.state === "updating" ? x : { latest: r.latest!, notes: r.notes ?? null, state: "offer" }));
        })
        .catch(() => {});
    };
    const focused = () => { if (checkDue(last, Date.now())) check(); };
    check();
    const t = setInterval(check, UPDATE_EVERY);
    window.addEventListener("focus", focused);
    return () => { clearInterval(t); window.removeEventListener("focus", focused); };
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
  // once that ends nothing running (outdatedHelpers): the same
  // conversation, folder, group and name.
  const updating = useRef(new Set<string>());
  useEffect(() => {
    for (const t of outdatedHelpers(terms)) {
      const h = (t as any).helper;
      if (updating.current.has(h.key)) continue;
      updating.current.add(h.key);
      core.agentRestart(t.address, h.key, h.agent, h.session, t.foreground?.cwd ?? (t as any).cwd ?? "", t.title || null, (t as any).labels?.["sheepy.group"] || null)
        .then((address) => {
          setTarget((x) => (x && x.address === t.address ? { ...x, address } : x));
          setHistory(moved(historyNow.current, t.address, address));
          core.refreshNow().catch(() => {});
        })
        .catch((e) => console.warn("couldn't update", t.address, e));
    }
  }, [terms]);
  const list = useMemo(() => hosts(withMoves(terms, moves), machines, { byFolder: view.groupBy !== "none" }), [terms, moves, machines, view.groupBy]);
  // Each session's model and effort, from its log (and changes made here).
  const models = useModels(facts?.terminals ?? []);
  const terminal = target ? terms.find((t: any) => t.address === target.address) ?? null : null;
  // A message to a session from outside its chat (comments published in the
  // viewer), sent the way its message box sends: through Sheepy's helper for
  // a session it runs, else typed into its terminal, where a busy agent
  // queues it. Its chat shows it as queued.
  const termsNow = useRef(terms);
  termsNow.current = terms;
  const tellSession = useCallback(async (address: string, text: string) => {
    const t: any = termsNow.current.find((x: any) => x.address === address);
    if (!t || t.state !== "live" || !agentOf(t)) throw new Error("the session this file was opened from isn't running");
    const h = helperOf(t);
    if (h) await core.agentCommand(machineOf(address), h.key, { c: "send", text });
    else await core.send(address, text);
    window.dispatchEvent(new CustomEvent("sheepy:sent", { detail: { address, text } }));
  }, []);
  const agentNameOf = useCallback((address: string | null) => {
    const t: any = address ? termsNow.current.find((x: any) => x.address === address) : null;
    const a = t ? agentOf(t) ?? t.agent : null;
    return a === "codex" ? "Codex" : a === "claude" ? "Claude" : "Agent";
  }, []);
  // Where the open session runs: its machine (null: this computer) and folder.
  const shellMachine = !target ? null : target.kind === "external" ? target.machine : (target.address.includes("/") ? target.address.split("/")[0] : null);
  const shellCwd = !target ? null : target.kind === "external" ? target.cwd || null : ((terminal as any)?.foreground?.cwd ?? (terminal as any)?.cwd ?? null);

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
  const [timings, setTimings] = useState(false);
  // Every theme drawn as the window (⌘K "Theme gallery…", or the Aa menu).
  const [gallery, setGallery] = useState(false);
  useEffect(() => {
    const open = () => setGallery(true);
    window.addEventListener("sheepy:themes", open);
    return () => window.removeEventListener("sheepy:themes", open);
  }, []);
  useEffect(() => {
    const open = () => setTimings(true);
    window.addEventListener("sheepy:timings", open);
    return () => window.removeEventListener("sheepy:timings", open);
  }, []);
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
  // Sessions lost to a restart (their machine's or herdr-core's) come back;
  // ones closed in Sheepy or ended on purpose don't (lib/revive.js). Each
  // session's record and state are kept in SQLite (src-tauri/src/store.rs).
  const [records, setRecords] = useState<Record<string, any> | null>(null);
  const recordsNow = useRef<Record<string, any>>({});
  const commit = (changes: any[]) => {
    if (!changes.length) return;
    recordsNow.current = applied(recordsNow.current, changes);
    setRecords(recordsNow.current);
    core.storeApply(changes).catch((e) => console.warn("couldn't keep the sessions' states", e));
  };
  useEffect(() => {
    core.storeSessions().then((list) => {
      recordsNow.current = Object.fromEntries((list ?? []).map((r: any) => [r.session, r]));
      setRecords(recordsNow.current);
      // What Sheepy remembered before it kept records.
      let old = null;
      try { old = JSON.parse(localStorage.getItem("open.sessions") ?? "null"); } catch { /* unreadable: nothing */ }
      if (old) { commit(fromMemory(old).filter((c) => !recordsNow.current[c.record.session])); localStorage.removeItem("open.sessions"); }
    }).catch((e) => { console.warn("couldn't read the sessions' states", e); setRecords({}); });
  }, []);
  // Each machine's herdr-core holder id ({ id, at }: read when), every 30 s
  // and when a missing session needs it.
  const [holders, setHolders] = useState<Record<string, { id: string; at: number }>>({});
  const readingHolder = useRef(new Set<string>());
  const readHolder = (m: string | null) => {
    const key = m ?? "";
    if (readingHolder.current.has(key)) return;
    readingHolder.current.add(key);
    const at = Date.now();
    core.herdrHolder(m).then((id) => { if (id) setHolders((h) => ({ ...h, [key]: { id, at } })); })
      .catch(() => {}).finally(() => readingHolder.current.delete(key));
  };
  useEffect(() => {
    const look = () => reachable.forEach(readHolder);
    look();
    const t = setInterval(look, 30000);
    return () => clearInterval(t);
  }, [reachable.join(",")]);
  const openNow = useMemo(() => openSessions(terms, logs, found), [terms, logs, found]);
  // Which sessions are forks of which (lib/forks.js): kept once a fork has
  // its own id; its sidebar row says it's one, its chat links to its parent.
  const [forks, setForks] = useState<Record<string, any>>({});
  useEffect(() => {
    core.storeForks().then((list) => setForks((f) => ({ ...Object.fromEntries((list ?? []).map((x: any) => [x.session, x])), ...f })))
      .catch((e) => console.warn("couldn't read the forks", e));
  }, []);
  useEffect(() => {
    const links = newLinks(terms, forks, recordsNow.current);
    if (!links.length) return;
    setForks((f) => ({ ...f, ...Object.fromEntries(links.map((l) => [l.session, l])) }));
    for (const l of links) core.storeFork(l).catch((e) => console.warn("couldn't keep the fork", l.session, e));
  }, [terms]);
  const forked = useMemo(() => forkedAddresses(terms, logs, forks), [terms, logs, forks]);
  const parents = useMemo(() => forkParents(terms, logs, forks, openNow), [terms, logs, forks, openNow]);
  // Every session's name now (running, and remembered): a fork's is a new one.
  const names = useMemo(() => [...terms.map((t: any) => t.title), ...Object.values(records ?? {}).map((r: any) => r.title)].filter(Boolean) as string[],
    [terms, records]);
  // The open conversation's parent, when it's a fork: opened where it runs,
  // else resumed (in its folder and group), as a step Back returns from.
  const targetSession = target?.kind === "session"
    ? (terminal ? sessionOf(terminal, logs) : records ? recordAt(records, target.address)?.session ?? null : null) : null;
  const forkLink = target?.kind === "session" ? forkOf(targetSession, terminal, forks, records ?? {}) : null;
  const openParent = async () => {
    if (!forkLink) return;
    const here = parentAddress(forkLink, openNow);
    const r = recordsNow.current[forkLink.parent];
    const title = r?.title ?? forkLink.title ?? "";
    if (here) return go({ kind: "session", address: here, title: (openNow as Record<string, any>)[forkLink.parent]?.title ?? title });
    const address = await core.resume(forkLink.machine, r?.cwd ?? forkLink.cwd ?? "", forkLink.parent, title || undefined,
      (r?.agent ?? forkLink.agent) === "codex" ? "codex" : undefined);
    if (r?.group) await core.setGroup(address, r.group).catch(() => {});
    core.refreshNow().catch(() => {});
    go({ kind: "session", address, title });
  };
  useEffect(() => { if (facts && records) commit(observe(recordsNow.current, openNow, holders)); }, [openNow, holders, records !== null]);
  // A machine's sessions are known once discovery and its helpers' states are.
  const known = (m: string | null) => {
    const key = m ?? "";
    return key in found && (!helperMachines(facts?.terminals ?? []).includes(key) || key in helperStates);
  };
  const sessionsOf = (list: any[] | undefined) => (list ?? []).map((x: any) => x?.session).filter(Boolean) as string[];
  // Sessions no longer open, since when (by machine), settled once they've
  // stayed gone a few seconds and the machine's holder was read after.
  const since = useRef<Record<string, Record<string, number>>>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!facts || !records) return;
    for (const k of Object.keys(since.current)) if (!reachable.includes(k || null)) delete since.current[k];
    const liveAgents = (terms as any[]).filter((t) => t.state === "live" && (agentOf(t) === "claude" || agentOf(t) === "codex")).map((t) => t.address as string);
    let waiting = false;
    for (const m of reachable) {
      const key = m ?? "";
      if (!known(m)) continue;
      const gone = missing(recordsNow.current, m, { open: openNow, liveAgents, elsewhere: sessionsOf(found[key]) }, since.current[key]);
      since.current[key] = gone;
      if (!Object.keys(gone).length) continue;
      waiting = true;
      if (holderStale(gone, holders[key])) readHolder(m);
      commit(settle(recordsNow.current, m, gone, holders[key]));
    }
    if (!waiting) return;
    const t = setTimeout(() => setTick((n) => n + 1), 2000);
    return () => clearTimeout(t);
  }, [facts, openNow, found, helperStates, holders, records, tick, reachable.join(",")]);
  // The lost ones are reopened, in the chat, in their folder and group (each
  // tried once a run; one that won't is in Archived).
  const reopenTried = useRef(new Set<string>());
  useEffect(() => {
    if (!facts || !records) return;
    for (const m of reachable) {
      if (!known(m)) continue;
      const list = toReopen(recordsNow.current, m, { tried: [...reopenTried.current], elsewhere: sessionsOf(found[m ?? ""]) });
      if (!list.length) continue;
      for (const s of list) reopenTried.current.add(s.session);
      const id = `reopen:${m ?? ""}:${Date.now()}`;
      const where = m ?? "this computer";
      const n = list.length;
      setNotices((x) => [...x, { id, text: `herdr-core or ${m ? m : "this computer"} restarted: reopening ${n} session${n === 1 ? "" : "s"}…`, failed: false }]);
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
        setNotices((x) => [...x.filter((y) => y.id !== id), { id, text: done === n ? `Reopened ${done} session${done === 1 ? "" : "s"} on ${where}.` : `Reopened ${done} of ${n} sessions on ${where}; the rest are in Archived (⌘⇧F).`, failed: done < n }]);
        if (done === n) setTimeout(() => setNotices((x) => x.filter((y) => y.id !== id)), 8000);
      })();
    }
  }, [records, found, helperStates, reachable.join(",")]);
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
  // Notifications (components/Notifications.tsx): a session that needs the
  // person, is done, or stopped; on the Mac or here, and the dock's badge.
  const openSession = (address: string) => {
    const t: any = termsNow.current.find((x: any) => x.address === address);
    go({ kind: "session", address, title: t ? sessionTitle(t) : address });
  };
  const notify = useNotify({ terms, open: target?.kind === "session" ? target.address : null, unread: (t) => isUnread(t, seen), onOpen: openSession, release: release?.latest ?? null });
  const [notifySettings, setNotifySettings] = useState(false);
  useEffect(() => {
    const open = () => setNotifySettings(true);
    const mute = () => { const t = target && termsNow.current.find((x: any) => x.address === target.address); if (t) notify.toggleMute(t); };
    window.addEventListener("sheepy:notifications", open);
    window.addEventListener("sheepy:toggle-mute", mute);
    return () => { window.removeEventListener("sheepy:notifications", open); window.removeEventListener("sheepy:toggle-mute", mute); };
  }, [target?.address, notify.muted]);
  // ⌘K: this session unread, or every session read.
  useEffect(() => {
    const unread = () => { if (target) setSeen((s) => markUnread(s, target.address)); };
    const allRead = () => setSeen((s) => markRead(s, (facts?.terminals ?? []).map((t) => t.address), Date.now(), turns));
    window.addEventListener("sheepy:mark-unread", unread);
    window.addEventListener("sheepy:mark-all-read", allRead);
    return () => { window.removeEventListener("sheepy:mark-unread", unread); window.removeEventListener("sheepy:mark-all-read", allRead); };
  }, [target?.address, facts]);

  return (
    <OpenFile.Provider value={viewer.open}>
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
      {(notices.length > 0 || notify.notices.length > 0 || notify.offer) && (
        <div className="notices" role="status">
          <NotifyOffer offer={notify.offer} onTurnOn={notify.turnOn} onNotNow={notify.notNow} />
          <NotifyNotices notices={notify.notices} onOpen={openSession} onDismiss={notify.dismiss} onExpire={notify.expire} />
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
      {timings && <Timings onClose={() => setTimings(false)} />}
      {notifySettings && <NotificationSettings settings={notify.settings} onChange={notify.setSettings} muted={notify.muted}
        onUnmute={(k) => notify.setMuted(notify.muted.filter((x) => x !== k))} terms={terms} onClose={() => setNotifySettings(false)}
        permission={notify.permission} onTurnOn={notify.turnOn} />}
      {gallery && <ThemeGallery theme={view.theme} onPick={(theme) => setView({ theme })} onClose={() => setGallery(false)} />}
      <Palette open={search !== null} tab={search ?? "search"} onClose={() => setSearch(null)} machines={reachable} known={machines} terminals={facts?.terminals ?? []} onOpen={go} />
      <CommandPalette open={commands} onClose={() => setCommands(false)} hosts={list} view={view} setView={setView}
        onOpen={go} onSearch={(tab) => { setCommands(false); setSearch(tab); }} />
      <ErrorBoundary label="sidebar">
      <Sidebar
        hosts={list}
        target={target}
        logs={logs}
        forked={forked}
        forkParents={parents}
        onSelect={go}
        onRegroup={regroup}
        unread={(t) => isUnread(t, seen)}
        elsewhere={outside}
        onMarkRead={(addresses) => setSeen((s) => markRead(s, addresses, Date.now(), turns))}
        onMarkUnread={(address) => setSeen((s) => markUnread(s, address))}
        onClosed={(addresses) => {
          setTarget((t) => (t && addresses.includes(t.address) ? null : t));
          setHistory(forget(historyNow.current, addresses));
          // Closed on purpose: not to be reopened.
          commit(markClosing(recordsNow.current, addresses));
        }}
        onCloseFailed={(addresses, why) => commit(closeFailed(recordsNow.current, addresses, `couldn't be closed: ${why}`))}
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
            onOpenSubagent={go}
            onBack={history.back.length ? () => step(-1) : undefined}
            onForward={history.forward.length ? () => step(1) : undefined}
            view={view}
            setView={setView}
            shell={shell}
            model={models.shown(target.address)}
            onModelChanged={(c) => { models.changed(target.address, c); setTimeout(models.read, 1500); }}
            outside={(outside[target.kind === "external" ? target.machine ?? "" : (target.address.includes("/") ? target.address.split("/")[0] : "")] ?? [])}
            // A session that's no longer running there (its terminal gone, or a
            // shell now): what Sheepy remembered of it, to resume it. Not a
            // shell Sheepy left, whose conversation it moved on.
            ended={target.kind === "session" && facts && !(terminal && (agentOf(terminal) || isLeftShell(terminal))) ? recordAt(records, target.address) : null}
            forkOf={forkLink}
            names={names}
            onOpenParent={openParent}
          />
          </ErrorBoundary>
        ) : (
          <div className="empty" data-tauri-drag-region>
            <div className="empty-body">{view.sidebar ? "Pick a session on the left, or start one with +." : "Show the sidebar (⌃⌘S) to pick a session, or start one from ⌘K."}</div>
          </div>
        )}
        <ErrorBoundary label="terminal">
          <ShellPanel open={shell} machine={shellMachine} cwd={shellCwd} onClose={() => setShell(false)}
            height={view.shellHeight} onResize={(px) => setView({ shellHeight: px })} />
        </ErrorBoundary>
      </main>
      {viewer.tabs.length > 0 && (
        <ErrorBoundary label="viewer">
          <Viewer tabs={viewer.tabs} active={viewer.active} onSelect={viewer.select} onClose={viewer.close} onCloseAll={viewer.closeAll}
            onOpen={viewer.open} width={view.viewerWidth} onResize={(px) => setView({ viewerWidth: px })}
            onTell={tellSession} agentNameOf={agentNameOf} />
        </ErrorBoundary>
      )}
    </div>
    </OpenFile.Provider>
  );
}
