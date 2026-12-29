import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { core, machineOf, type Facts } from "./lib/core";
import { hosts, mergeFacts, withMoves, pendingMoves, agentOf, sessionTitle, isLeftShell } from "./lib/sessions.js";
import { sessionOfLog } from "./lib/logs.js";
import { agentNamed, isAgent } from "./lib/agents.js";
import { withHelperStates, helperMachines, helperOf, outdatedHelpers } from "./lib/helper.js";
import { openSessions, observe, missing, settle, holderStale, toReopen, markClosing, closeFailed, fromMemory, applied, recordAt, afterFailure, afterSuccess, notDue, nextDue, notBack, backAlready, forgetOpen, dismissed } from "./lib/revive.js";
import { Sidebar, type Target } from "./components/Sidebar";
import { Chat } from "./components/Chat";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Palette } from "./components/Palette";
import { CommandPalette, runCommand } from "./components/CommandPalette";
import { Shortcuts, KeysContext, useKeys, recording } from "./components/Shortcuts";
import { pressed, runsAt, inTextField, shortcutHint, chordOf, CANCEL } from "./lib/keys.js";
import { commandList } from "./lib/commands.js";
import { useView } from "./components/ViewMenu";
import { useModels } from "./components/ModelMenu";
import { isUnread, markRead, markUnread, noticeNew, parseSeen } from "./lib/unread.js";
import { elsewhere, oursIn } from "./lib/elsewhere.js";
import { setupNeeds } from "./lib/setup.js";
import { Setup } from "./components/Setup";
import { Markdown, OpenFile } from "./components/Markdown";
import { Viewer, useViewer } from "./components/Viewer";
import { AgentSettings } from "./components/AgentSettings";
import { ThemeGallery } from "./components/ThemeGallery";
import { Timings } from "./components/Timings";
import { useNotify, NotifyNotices, NotifyOffer, NotificationSettings } from "./components/Notifications";
import { ShellPanel } from "./components/ShellPanel";
import { EMPTY_HISTORY, navigate, goBack, goForward, forget, moved } from "./lib/history.js";
import { newLinks, forkOf, forkedAddresses, forkParents, parentAddress, sessionOf, linksOf, recordsIn } from "./lib/forks.js";
import { checkDue, UPDATE_EVERY } from "./lib/update.js";
import { reconcilerLines, conversationName, endedIn, reachOf, checking, violationsOf, runsAgain, loopsOf, windowRole } from "./lib/reconciler.js";
import { plainError, holderOf } from "./lib/errors.js";
import { LogoDefs } from "./components/icons";
import type { Machine } from "./lib/core";

/** A conversation as the reconciler names it (sessions/act.rs `Conversation`): what Resume needs. */
type Conversation = { machine: string; agent: string; agent_session_id: string; cwd: string; title: string | null; grp: string | null };
/** A resume refused because a helper nothing shows holds it (errors.js `holderOf`): what it asked, and that helper's key. */
// `take`: a Move to chat refused (core.ts `takeOver`), of the copy with that pid; else a resume.
// `busy`: the helper is working on a turn or waiting on a question, which
// ending it ends: asked about first.
type Held = { machine: string | null; project: string; session: string; title?: string; agent?: string; key: string; take?: { pid: number }; busy?: "working" | "waiting" | null };
/** A notice in the window: Sheepy's own, or the reconciler's, an end's with Resume, or a refusal with its way through (`held`). */
type Notice = { id: string; text: string; failed: boolean; resume?: Conversation | null; resuming?: boolean; error?: string | null; held?: Held; asking?: boolean };

export default function App() {
  const [facts, setFacts] = useState<Facts | null>(null);
  const [coreError, setCoreError] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | null>(() => {
    try { return JSON.parse(localStorage.getItem("target") ?? "null"); } catch { return null; }
  });
  // Session log files by terminal address, once found (sub-agents live beside them).
  const [logs, setLogs] = useState<Record<string, string>>({});

  useEffect(() => {
    core.terminals().then((f) => setFacts((p) => mergeFacts(p, f))).catch((e) => setCoreError(plainError(e)));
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
    // Buttons 3 and 4: a mouse's back and forward.
    const mouse = (e: MouseEvent) => { if (e.button === 3 || e.button === 4) { e.preventDefault(); step(e.button === 3 ? -1 : 1); } };
    const back = () => step(-1);
    const forward = () => step(1);
    window.addEventListener("mouseup", mouse);
    window.addEventListener("sheepy:back", back);
    window.addEventListener("sheepy:forward", forward);
    return () => {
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
  // The terminal panel (⌃`, ⌘K, the header's button): a shell where the open session runs.
  const [shell, setShell] = useState(false);
  useEffect(() => {
    const toggle = () => setShell((p) => !p);
    const find = () => { setCommands(false); setSearch((s) => (s ? null : "search")); };
    window.addEventListener("sheepy:toggle-shell", toggle);
    window.addEventListener("sheepy:search", find);
    return () => { window.removeEventListener("sheepy:toggle-shell", toggle); window.removeEventListener("sheepy:search", find); };
  }, []);
  // Development only: open a session on request (see watch_snapshot_requests).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const off = import("@tauri-apps/api/event").then((ev) => ev.listen<string>("dev-open", (e) => openSession(e.payload)));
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
    try { await core.updateInstall(); } catch (e) { setRelease({ ...release, state: "failed", error: plainError(e) }); }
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
  // Whether the session reconciler acts (src-tauri/src/sessions/act.rs):
  // then it reopens, stops and moves sessions, and the window decides
  // nothing on its own (`decides`), only writing what the person does.
  // Until it's known, nothing is decided.
  // Who runs the loops can change (one Sheepy quits, another takes the
  // lock): asked again every 5 s.
  const actingNow = useMemo(() => core.sessionsActing().catch(() => null), []);
  const [loops, setLoops] = useState<ReturnType<typeof loopsOf>>(null);
  useEffect(() => {
    let alive = true;
    const keep = (l: ReturnType<typeof loopsOf>) => { if (alive) setLoops((p) => (JSON.stringify(p) === JSON.stringify(l) ? p : l)); };
    actingNow.then(keep);
    const t = setInterval(() => core.sessionsActing().then(keep).catch(() => {}), 5000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  const { decides, fromRecord: acting } = windowRole(loops);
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
    if (!decides) return;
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
  }, [terms, decides]);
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
    return isAgent(a) ? agentNamed(a).short : "Agent";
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
  const [notices, setNotices] = useState<Notice[]>([]);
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
        .catch((e) => setNotices((n) => [...n, { id: `e:${key}`, text: plainError(e), failed: true }]));
    }
  }, [reachable.join(","), setup]);

  // Sessions running outside Sheepy, on each machine it reaches: asked
  // every 15 s and on coming back to the window, Sheepy's own left out.
  const [found, setFound] = useState<Record<string, any[]>>({});
  useEffect(() => {
    let alive = true;
    // Each look at a machine in turn; an answer older than one already
    // taken is passed over (a look begun before a move, answering after
    // the look the move asked for, would bring back the copy it ended).
    const asked: Record<string, number> = {};
    const taken: Record<string, number> = {};
    const lookAt = (m: string | null) => {
      const key = m ?? "";
      const n = (asked[key] = (asked[key] ?? 0) + 1);
      return core.discover(m)
        .then((a) => {
          if (!alive || n < (taken[key] ?? 0)) return;
          taken[key] = n;
          // Only a list counts: anything else is nothing found, not a crash.
          const list = Array.isArray(a?.sessions) ? a.sessions : [];
          setFound((f) => ({ ...f, [key]: list }));
        })
        .catch(() => {});
    };
    const look = () => reachable.forEach(lookAt);
    look();
    const t = setInterval(look, 15000);
    window.addEventListener("focus", look);
    // A move, resume or fork there: the copy it ended is gone from what was
    // found (it isn't outside Sheepy), and the machine is looked at again.
    const moved = (ev: Event) => {
      const { machine = null, ended = null } = (ev as CustomEvent).detail ?? {};
      const key = machine ?? "";
      if (Number.isFinite(ended)) setFound((f) => (f[key] ? { ...f, [key]: f[key].filter((x: any) => x?.pid !== ended) } : f));
      if (alive && reachable.includes(machine)) lookAt(machine);
    };
    window.addEventListener("sheepy:moved", moved);
    return () => { alive = false; clearInterval(t); window.removeEventListener("focus", look); window.removeEventListener("sheepy:moved", moved); };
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
    Promise.all([core.storeSessions(), actingNow.then((l) => Boolean(l?.acts))]).then(([list, isActing]) => {
      recordsNow.current = Object.fromEntries((list ?? []).map((r: any) => [r.session, r]));
      setRecords(recordsNow.current);
      // What Sheepy remembered before it kept records.
      let old = null;
      try { old = JSON.parse(localStorage.getItem("open.sessions") ?? "null"); } catch { /* unreadable: nothing */ }
      if (old && !isActing) { commit(fromMemory(old).filter((c) => !recordsNow.current[c.record.session])); localStorage.removeItem("open.sessions"); }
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
  // The session record as the loops know it now (src-tauri/src/lib.rs
  // `sessions_state`): each machine's reach and what its check found, every
  // session (the archive's too), and what the reconciler is doing. Looked
  // at every 5 s, every second while a machine is still being checked.
  const [reconciler, setReconciler] = useState<{ id: string; text: string; failed: boolean }[]>([]);
  const [record, setRecord] = useState<any>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => core.sessionsState()
      .then((st) => { if (alive) { setRecord(st ?? null); setReconciler(reconcilerLines(st)); } return st; })
      .catch(() => null)
      .then((st) => { if (alive) timer = setTimeout(look, checking(st) ? 1000 : 5000); });
    look();
    return () => { alive = false; clearTimeout(timer); };
  }, []);
  const reach = useMemo(() => reachOf(record), [record]);
  const violations = useMemo(() => violationsOf(record), [record]);
  // Which sessions are forks of which (lib/forks.js): kept once a fork has
  // its own id; its sidebar row says it's one, its chat links to its parent.
  // Today's store keeps them whether Sheepy acts or not, for when it only
  // watches (decision 26).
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
  // While Sheepy acts, what the window shows of forks is the record's alone
  // (decision 6): its links, and what it has of a parent that isn't running
  // (its name, folder and group); one that runs is as it runs now. Until the
  // record's first answer there are no links, only what helpers say.
  const recordLinks = useMemo(() => linksOf(record), [record]);
  const recordSessions = useMemo<Record<string, any>>(() => ({ ...recordsIn(record), ...openNow }), [record, openNow]);
  const shownForks = acting ? recordLinks : forks;
  const shownRecords = acting ? recordSessions : records ?? {};
  const forked = useMemo(() => forkedAddresses(terms, logs, shownForks), [terms, logs, shownForks]);
  const parents = useMemo(() => forkParents(terms, logs, shownForks, openNow), [terms, logs, shownForks, openNow]);
  // Every session's name now (running, and remembered): a fork's is a new one.
  const names = useMemo(() => [...terms.map((t: any) => t.title), ...Object.values(records ?? {}).map((r: any) => r.title)].filter(Boolean) as string[],
    [terms, records]);
  // The open conversation's parent, when it's a fork: opened where it runs,
  // else resumed (in its folder and group), as a step Back returns from.
  // With its terminal gone, the conversation is its log's while Sheepy acts
  // (as its end is read, below), else today's records'.
  const goneSession = (address: string) => (acting ? sessionOfLog(logs[address]) : recordAt(records, address)?.session ?? null);
  const targetSession = target?.kind === "session" ? (terminal ? sessionOf(terminal, logs) : goneSession(target.address)) : null;
  const forkLink = target?.kind === "session" ? forkOf(targetSession, terminal, shownForks, shownRecords) : null;
  const openParent = async () => {
    if (!forkLink) return;
    const here = parentAddress(forkLink, openNow);
    const r = (acting ? recordSessions : recordsNow.current)[forkLink.parent];
    const title = r?.title ?? forkLink.title ?? "";
    if (here) return go({ kind: "session", address: here, title: (openNow as Record<string, any>)[forkLink.parent]?.title ?? title });
    const address = await core.resume(forkLink.machine, r?.cwd ?? forkLink.cwd ?? "", forkLink.parent, title || undefined,
      r?.agent ?? forkLink.agent ?? undefined);
    if (r?.group) await core.setGroup(address, r.group).catch(() => {});
    core.refreshNow().catch(() => {});
    go({ kind: "session", address, title });
  };
  useEffect(() => { if (decides && facts && records) commit(observe(recordsNow.current, openNow, holders)); }, [openNow, holders, records !== null, decides]);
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
    if (!decides || !facts || !records) return;
    for (const k of Object.keys(since.current)) if (!reachable.includes(k || null)) delete since.current[k];
    const liveAgents = (terms as any[]).filter((t) => t.state === "live" && agentOf(t)).map((t) => t.address as string);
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
  }, [facts, openNow, found, helperStates, holders, records, tick, reachable.join(","), decides]);
  // The lost ones are reopened, in the chat, in their folder and group.
  // One that fails for a reason that can clear is tried again, on a
  // bounded schedule (lib/revive.js `afterFailure`); those that couldn't
  // come back yet are listed with why and a Resume (`notBack`).
  const [reopenTries, setReopenTries] = useState<Record<string, any>>({});
  const triesNow = useRef<Record<string, any>>({});
  const reopening = useRef(new Set<string>());
  const noteTry = (change: (t: Record<string, any>) => Record<string, any>) => { triesNow.current = change(triesNow.current); setReopenTries(triesNow.current); };
  const [reopenTick, setReopenTick] = useState(0);
  useEffect(() => {
    const at = nextDue(reopenTries);
    if (at == null) return;
    const t = setTimeout(() => setReopenTick((n) => n + 1), Math.max(0, at - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [reopenTries]);
  useEffect(() => {
    if (!decides || !facts || !records) return;
    for (const m of reachable) {
      if (!known(m)) continue;
      const skip = [...notDue(triesNow.current), ...reopening.current];
      const list = toReopen(recordsNow.current, m, { tried: skip, elsewhere: sessionsOf(found[m ?? ""]) });
      if (!list.length) continue;
      for (const s of list) reopening.current.add(s.session);
      const first = list.filter((s) => !triesNow.current[s.session]);
      const id = `reopen:${m ?? ""}:${Date.now()}`;
      const where = m ?? "this computer";
      const n = first.length;
      if (n) setNotices((x) => [...x, { id, text: `herdr-core or ${m ? m : "this computer"} restarted: reopening ${n} session${n === 1 ? "" : "s"}…`, failed: false }]);
      (async () => {
        let done = 0;
        const queue = [...list];
        const work = async () => {
          for (let s = queue.shift(); s; s = queue.shift()) {
            try {
              const address = await core.resume(m, s.cwd ?? "", s.session, s.title ?? undefined, s.agent);
              if (s.group) await core.setGroup(address, s.group).catch(() => {});
              noteTry((t) => afterSuccess(t, s.session));
              if (first.includes(s)) done += 1;
            } catch (e) {
              console.warn("couldn't reopen", s.session, e);
              // Open where the sidebar shows it: it's back.
              if (backAlready(e)) { noteTry((t) => afterSuccess(t, s.session)); if (first.includes(s)) done += 1; }
              else noteTry((t) => afterFailure(t, s.session, e));
            } finally { reopening.current.delete(s.session); }
          }
        };
        await Promise.all([work(), work(), work()]);
        core.refreshNow().catch(() => {});
        if (!n) return;
        setNotices((x) => [...x.filter((y) => y.id !== id), { id, text: done === n ? `Reopened ${done} session${done === 1 ? "" : "s"} on ${where}.` : `Reopened ${done} of ${n} sessions on ${where}.`, failed: false }]);
        setTimeout(() => setNotices((x) => x.filter((y) => y.id !== id)), 8000);
      })();
    }
  }, [records, found, helperStates, reachable.join(","), decides, reopenTick]);
  // Those that couldn't come back yet, by machine, with why and Resume.
  const notBackYet = useMemo(() => reachable.concat(machines.filter((x) => x.state !== "connected").map((x) => x.name))
    .map((m) => ({ machine: m, items: notBack(records, reopenTries, m) })).filter((g) => g.items.length > 0), [records, reopenTries, machines]);
  const [resumingBack, setResumingBack] = useState<string | null>(null);
  const resumeBack = async (r: any) => {
    setResumingBack(r.session);
    try {
      const address = await core.resume(r.machine ?? null, r.cwd ?? "", r.session, r.title ?? undefined, r.agent);
      if (r.group) await core.setGroup(address, r.group).catch(() => {});
      noteTry((t) => afterSuccess(t, r.session));
      core.refreshNow().catch(() => {});
      go({ kind: "session", address, title: r.title ?? "" });
    } catch (e) {
      // As a reopen's own try: open where the sidebar shows it is back;
      // else tried again on the same schedule (a click too early doesn't
      // end the tries left).
      if (backAlready(e)) noteTry((t) => afterSuccess(t, r.session));
      else noteTry((t) => afterFailure(t, r.session, e));
    } finally { setResumingBack(null); }
  };
  // One the person doesn't want back: not tried again, not listed, until
  // it runs again (`forgetOpen`).
  const dismissBack = (session: string) => noteTry((t) => dismissed(t, session));
  // A resume refused because a helper nothing shows holds it (core.ts
  // `resume`): said, with the way through, ending that helper.
  // Those the person dismissed, by machine, session and helper: not said
  // again (each automatic try finds the same holder) until it runs again.
  const heldDismissed = useRef(new Set<string>());
  const heldId = (h: { machine: string | null; session: string; key: string }) => `${h.machine ?? ""}:${h.session}:${h.key}`;
  useEffect(() => {
    const held = (ev: Event) => {
      const d = (ev as CustomEvent).detail ?? {};
      const h = holderOf(d.error);
      if (!h || !d.session) return;
      if (heldDismissed.current.has(heldId({ machine: d.machine ?? null, session: d.session, key: h.key }))) return;
      const id = `held:${d.machine ?? ""}:${d.session}`;
      const it: Held = { machine: d.machine ?? null, project: d.project ?? "", session: d.session, title: d.title, agent: d.agent, key: h.key, take: d.take, busy: h.busy };
      setNotices((x) => [...x.filter((y) => y.id !== id), { id, text: plainError(d.error), failed: true, held: it }]);
    };
    window.addEventListener("sheepy:held", held);
    return () => window.removeEventListener("sheepy:held", held);
  }, []);
  // A session that runs again: its reopen tries are done with, and what a
  // hidden helper's hold on it said goes, dismissed or not.
  useEffect(() => {
    const open = Object.keys(openNow);
    noteTry((t) => forgetOpen(t, open));
    for (const k of [...heldDismissed.current]) if (open.includes(k.split(":")[1])) heldDismissed.current.delete(k);
    setNotices((x) => (x.some((y) => y.held && open.includes(y.held.session)) ? x.filter((y) => !(y.held && open.includes(y.held.session))) : x));
  }, [openNow]);
  const dismissNotice = (n: Notice) => {
    if (n.held) heldDismissed.current.add(heldId(n.held));
    setNotices((x) => x.filter((y) => y.id !== n.id));
  };
  const endHolder = async (id: string, h: Held) => {
    const mark = (change: Partial<Notice>) => setNotices((x) => x.map((y) => (y.id === id ? { ...y, ...change } : y)));
    mark({ resuming: true, error: null });
    try {
      const address = h.take
        ? await core.takeOver(h.machine, h.take.pid, h.agent ?? "claude", h.session, h.project, h.title ?? null, h.key)
        : await core.resume(h.machine, h.project, h.session, h.title, h.agent, h.key);
      const group = (acting ? recordSessions : recordsNow.current)[h.session]?.group;
      if (group) await core.setGroup(address, group).catch(() => {});
      noteTry((t) => afterSuccess(t, h.session));
      core.refreshNow().catch(() => {});
      setNotices((x) => x.filter((y) => y.id !== id));
      go({ kind: "session", address, title: h.title ?? "" });
    } catch (e) {
      // Another holder found meanwhile replaces this notice (`held`).
      if (!holderOf(e)) mark({ resuming: false, error: plainError(e) });
    }
  };
  // What the reconciler did (each once: sessions/act.rs), and what it's
  // doing now, when it acts. A session that ended without a close comes
  // with Resume (its conversation, `n.conversation`), and goes to the Mac
  // while Sheepy is in the background (decision 4).
  useEffect(() => {
    const off = import("@tauri-apps/api/event").then((ev) => ev.listen<any>("reconciler", (e) => {
      const n = e.payload;
      if (!n || !n.text) return;
      const id = `rc:${n.key}:${Date.now()}`;
      const resume = n.resume && n.conversation?.agent_session_id ? n.conversation : null;
      setNotices((x) => [...x.filter((y) => !y.id.startsWith(`rc:${n.key}:`)), { id, text: n.text, failed: Boolean(n.failed), resume }]);
      if (resume) notifyNow.current.ended(n);
      if (!n.failed) setTimeout(() => setNotices((x) => x.filter((y) => y.id !== id)), 8000);
    }));
    return () => { off.then((f) => f()); };
  }, []);
  // Resume on a notice: the conversation again, in its folder, with its name
  // and group; its notice goes once it runs, or says why it didn't.
  const resumeEnded = async (id: string, c: Conversation) => {
    const mark = (change: Partial<Notice>) => setNotices((x) => x.map((y) => (y.id === id ? { ...y, ...change } : y)));
    mark({ resuming: true, error: null });
    try {
      const address = await core.resume(c.machine || null, c.cwd, c.agent_session_id, c.title ?? undefined, c.agent);
      if (c.grp) await core.setGroup(address, c.grp).catch(() => {});
      core.refreshNow().catch(() => {});
      setNotices((x) => x.filter((y) => y.id !== id));
      notifyNow.current.endedOver(c);
      go({ kind: "session", address, title: conversationName(c) });
    } catch (e) {
      mark({ resuming: false, error: plainError(e) });
    }
  };
  // An "ended" notice whose conversation runs again (resumed from Archived,
  // the chat's banner, a fork's parent link, or elsewhere): no longer so,
  // here or on the Mac.
  useEffect(() => {
    const over = notices.filter((n) => n.resume && !n.resuming && runsAgain(n.resume, record, terms));
    if (!over.length) return;
    for (const n of over) notifyNow.current.endedOver(n.resume!);
    setNotices((x) => x.filter((y) => !over.some((n) => n.id === y.id)));
  }, [notices, record, terms]);
  // The processes each discovery answer has that ran in Sheepy's terminals
  // since it came (elsewhere.js `oursIn`): never outside Sheepy, though
  // their terminal ended since (a move to the chat ends it).
  const ours = useRef<Record<string, { list: any[]; pids: Set<number> }>>({});
  const outside = useMemo(() => {
    const out: Record<string, any[]> = {};
    for (const [m, list] of Object.entries(found)) {
      const before = ours.current[m]?.list === list ? ours.current[m].pids : new Set<number>();
      const pids = oursIn(list, m || null, terms, before);
      ours.current[m] = { list, pids };
      out[m] = elsewhere(list, m || null, terms, pids);
    }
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
    go({ kind: "session", address, title: t ? sessionTitle(t) : "Session" });
  };
  const notify = useNotify({ terms, open: target?.kind === "session" ? target.address : null, unread: (t) => isUnread(t, seen), onOpen: openSession, release: release?.latest ?? null });
  const notifyNow = useRef(notify);
  notifyNow.current = notify;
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

  // Keyboard shortcuts (lib/keys.js), as the person set them: one listener
  // for all of them, before the rest of the window sees the keys, so a
  // terminal doesn't take ⌃` and the message box doesn't take ⌥↑.
  const shortcuts = useKeys();
  const [keysOpen, setKeysOpen] = useState(false);
  const now = useRef({ keys: shortcuts.keys, list, view, setView, go });
  now.current = { keys: shortcuts.keys, list, view, setView, go };
  useEffect(() => {
    const openKeys = () => { setCommands(false); setKeysOpen(true); };
    window.addEventListener("sheepy:shortcuts", openKeys);
    const run = (id: string) => {
      const n = now.current;
      if (id !== "palette") setCommands(false);
      if (id === "palette") { setSearch(null); setCommands((p) => !p); return; }
      if (id === "search") { window.dispatchEvent(new Event("sheepy:search")); return; }
      const step = STEPS.get(id);
      if (step) { window.dispatchEvent(new CustomEvent("sheepy:step-session", { detail: step })); return; }
      const nth = /^session-([1-9])$/.exec(id);
      if (nth) { window.dispatchEvent(new CustomEvent("sheepy:session-at", { detail: Number(nth[1]) })); return; }
      if (id === "find-next" || id === "find-previous" || id === "focus-message") { window.dispatchEvent(new Event(`sheepy:${id}`)); return; }
      const c = commandList(n.list, n.view).find((x) => x.id === id);
      if (c) runCommand(c.run, { onOpen: n.go, onSearch: (tab) => { setCommands(false); setSearch(tab); }, setView: n.setView });
    };
    const press = (e: KeyboardEvent) => {
      if (recording.on || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      const dialog = dialogOf(target);
      if (dialog && chordOf(e) === CANCEL) {
        e.preventDefault();
        e.stopPropagation();
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
        return;
      }
      const hit = pressed(e, now.current.keys);
      if (!hit || !runsAt(hit.chord, placeOf(target))) return;
      e.preventDefault();
      e.stopPropagation();
      run(hit.id);
    };
    window.addEventListener("keydown", press, true);
    return () => { window.removeEventListener("keydown", press, true); window.removeEventListener("sheepy:shortcuts", openKeys); };
  }, []);
  // Palette commands without a shortcut of their own can take one too (a theme, a font).
  const sidebarHint = shortcutHint(shortcuts.keys, "sidebar");
  const paletteHint = shortcutHint(shortcuts.keys, "palette");
  const moreActions = useMemo(() => commandList([], view).map((c) => ({ id: c.id, title: c.title, group: c.group, keys: [] as string[] })), [view]);

  return (
    <KeysContext.Provider value={shortcuts.keys}>
    <OpenFile.Provider value={viewer.open}>
    <div className={`app ${view.sidebar ? "" : "no-sidebar"}`}>
      <LogoDefs />
      {/* The sidebar hidden (⌃⌘S): a button to bring it back, past the window's buttons. */}
      {!view.sidebar && (
        <button className="head-btn sidebar-show" title={`Show sidebar${sidebarHint}`} aria-label="Show sidebar" onClick={() => setView({ sidebar: true })}>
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
      {(notices.length > 0 || notBackYet.length > 0 || reconciler.length > 0 || notify.notices.length > 0 || notify.offer) && (
        <div className="notices" role="status">
          <NotifyOffer offer={notify.offer} onTurnOn={notify.turnOn} onNotNow={notify.notNow} />
          <NotifyNotices notices={notify.notices} onOpen={openSession} onDismiss={notify.dismiss} onExpire={notify.expire} />
          {reconciler.map((n) => (
            <div key={n.id} className={`banner ${n.failed ? "" : "info"}`}>{n.text}</div>
          ))}
          {notBackYet.map((g) => (
            <div key={`not-back:${g.machine ?? ""}`} className="banner not-back">
              {g.items.length === 1 ? "A session" : `${g.items.length} sessions`} on {g.machine ?? "this computer"} couldn't come back after the restart yet:
              <ul>
                {g.items.map(({ record: r, why, next }) => (
                  <li key={r.session}>
                    “{r.title || (r.cwd ?? "").split("/").filter(Boolean).pop() || "A session"}”: {holderOf(why) ? "a chat helper nothing shows holds it (said below)." : plainError(why)}
                    {" "}{next ? `Sheepy tries again at ${new Date(next).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}.` : "Sheepy stopped trying on its own."}
                    {" "}<button disabled={resumingBack !== null} onClick={() => resumeBack(r)}>{resumingBack === r.session ? "Resuming…" : "Resume"}</button>
                    {" "}<button className="link" aria-label={`Dismiss ${r.title || "this session"}`} onClick={() => dismissBack(r.session)}>Dismiss</button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {notices.map((n) => (
            <div key={n.id} className={`banner ${n.failed ? "" : "info"}`}>
              {n.text}
              {n.error && <> Couldn't resume it: {n.error}</>}
              {n.resume && <button disabled={n.resuming} onClick={() => resumeEnded(n.id, n.resume!)}>{n.resuming ? "Resuming…" : "Resume"}</button>}
              {n.held && !n.asking && <button disabled={n.resuming} onClick={() => (n.held!.busy
                ? setNotices((x) => x.map((y) => (y.id === n.id ? { ...y, asking: true } : y)))
                : endHolder(n.id, n.held!))}>{n.resuming ? "Ending it…" : n.held.take ? "End that helper and move it" : "End that helper and resume"}</button>}
              {n.held && n.asking && <>
                {" "}{n.held.busy === "working" ? "Its turn ends with it." : "The question it's waiting on goes with it."}
                {" "}<button disabled={n.resuming} onClick={() => endHolder(n.id, n.held!)}>{n.resuming ? "Ending it…" : "End it anyway"}</button>
                <button className="link" disabled={n.resuming} onClick={() => setNotices((x) => x.map((y) => (y.id === n.id ? { ...y, asking: false } : y)))}>Cancel</button>
              </>}
              {n.failed && <button className="link" onClick={() => dismissNotice(n)}>Dismiss</button>}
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
      {keysOpen && <Shortcuts changes={shortcuts.changes} onChange={shortcuts.set} more={moreActions} onClose={() => setKeysOpen(false)} />}
      {gallery && <ThemeGallery theme={view.theme} onPick={(theme) => setView({ theme })} onClose={() => setGallery(false)} />}
      <Palette open={search !== null} tab={search ?? "search"} onClose={() => setSearch(null)} machines={reachable} known={machines} terminals={facts?.terminals ?? []} onOpen={go} />
      <CommandPalette open={commands} onClose={() => setCommands(false)} hosts={list} view={view} setView={setView} keys={shortcuts.keys}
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
        reach={reach}
        violations={violations}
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
            outside={(outside[target.kind === "external" ? target.machine ?? "" : (target.address.includes("/") ? target.address.split("/")[0] : "")] ?? null)}
            // A session that's no longer running there (its terminal gone, or a
            // shell now): what Sheepy remembered of it, to resume it. Not a
            // shell Sheepy left, whose conversation it moved on.
            ended={target.kind === "session" && facts && !(terminal && (agentOf(terminal) || isLeftShell(terminal)))
              // Acting, from the record the reconciler keeps; else from today's.
              ? (acting ? endedIn(record, machineOf(target.address) ?? "", sessionOfLog(logs[target.address])) : recordAt(records, target.address))
              : null}
            forkOf={forkLink}
            names={names}
            onOpenParent={openParent}
          />
          </ErrorBoundary>
        ) : (
          <div className="empty" data-tauri-drag-region>
            <div className="empty-body">{view.sidebar ? "Pick a session on the left, or start one with +." : `Show the sidebar${sidebarHint} to pick a session, or start one from the commands${paletteHint}.`}</div>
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
    </KeysContext.Provider>
  );
}

// The shortcuts that go up and down the sidebar: which way, and whether only to unread sessions.
const STEPS = new Map([
  ["previous-session", { dir: -1, unread: false }], ["next-session", { dir: 1, unread: false }],
  ["previous-unread", { dir: -1, unread: true }], ["next-unread", { dir: 1, unread: true }],
]);

// Places that use plain keys and Esc themselves, as text fields do: dialogs,
// menus and the file viewer.
const OWN_KEYS = '[role="dialog"], [role="alertdialog"], .popover, .viewer';
// Modal dialogs and confirmations, which sit over the page's menus.
const MODALS = '[aria-modal="true"], [role="alertdialog"]';
// What takes Esc wherever the focus is, while it's open: a modal dialog, a
// confirmation, a menu.
const HOLDS_KEYS = `${MODALS}, .popover`;

// Dialogs and menus, where ⌘. is Cancel, as in every Mac dialog.
const DIALOGS = '[role="dialog"], [role="alertdialog"], .popover';

/** The last match of a selector in the page: the one on top, as they share a layer. */
function topmost(selector: string): HTMLElement | null {
  const open = document.querySelectorAll<HTMLElement>(selector);
  return open[open.length - 1] ?? null;
}

/**
 * The dialog or menu a key press is for: where it was pressed, or, when the
 * focus isn't in one, the dialog on top, else the open menu; or null. Its Esc
 * closes it.
 */
function dialogOf(el: HTMLElement | null): HTMLElement | null {
  if (el?.closest?.(DIALOGS)) return el;
  return topmost(MODALS) ?? topmost(".popover");
}

/** Where a key was pressed, for which shortcuts run there (lib/keys.js runsAt). */
function placeOf(el: HTMLElement | null): "window" | "field" | "terminal" {
  if (el?.closest?.(".xterm")) return "terminal";
  if (inTextField(el) || el?.closest?.(OWN_KEYS) || document.querySelector(HOLDS_KEYS)) return "field";
  return "window";
}
