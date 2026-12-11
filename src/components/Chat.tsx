import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronIcon } from "./icons";
import { useFindHighlights, canHighlight } from "./findHighlights";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { core, machineOf, type Terminal, type SubAgent } from "../lib/core";
import { Transcript } from "../lib/parse.js";
import { statusOf, activityOf, subagentRow, agentOf, lockedElsewhere, sessionOfLog } from "../lib/sessions.js";
import { Markdown, copyToClipboard } from "./Markdown";
import { Composer } from "./Composer";
import { QuestionCard } from "./QuestionCard";
import { isSlash, CODEX_IN_CHAT } from "../lib/slash.js";
import { type Shown } from "./ModelMenu";
import { PickCard } from "./PickCard";
import { StatusDot, type Target } from "./Sidebar";
import { ViewMenu, type View } from "./ViewMenu";
import { Confirm, type ConfirmRequest } from "./Confirm";
import { viewStyle } from "../lib/view.js";
import { QuoteLayer, AnnotationTray, useAnnotations } from "./Annotations";
import { findEntries, queryWords, step } from "../lib/findin.js";
import { markWords, matchRanges } from "../lib/find.js";
import { queuedView, stillPending } from "../lib/queue.js";
import { readEvents, NO_EVENTS } from "../lib/helper.js";
import { toolNames } from "../lib/tools.js";
import { plainError } from "../lib/errors.js";
import { AskCard } from "./AskCard";
import { StatusCard, contextText } from "./StatusCard";
import { TerminalView } from "./TerminalView";

type Entry = any;

/** Follows a log: its transcript, re-read when the log is rewritten. */
/**
 * What the helper running a session says (lib/helper.js readEvents): what
 * it asks, its slash commands, its queue, its latest error, its session and
 * log. Its events file is followed like a log.
 */
function useHelperEvents(machine: string | null, key: string | null) {
  const [state, setState] = useState<ReturnType<typeof readEvents>>(NO_EVENTS as ReturnType<typeof readEvents>);
  useEffect(() => {
    setState(NO_EVENTS as ReturnType<typeof readEvents>);
    if (!key) return;
    const id = `agent:${machine ?? ""}:${key}`;
    let alive = true;
    const off = core.onLog((e) => {
      if (!alive || e.id !== id || !Array.isArray(e.lines)) return;
      const events = e.lines.map((l: any) => { try { return JSON.parse(l.line); } catch { return null; } });
      setState((s) => readEvents(e.first ? NO_EVENTS : s, events));
    });
    core.agentEvents(machine, key).then((file) => { if (alive) core.follow(id, machine, file, true); }).catch(() => {});
    return () => { alive = false; off.then((u) => u()); core.unfollow(id); };
  }, [machine, key]);
  return state;
}

function useTranscript(id: string, machine: string | null, file: string | null, sidechain: boolean, kind: "claude" | "codex" = "claude") {
  const t = useRef<any>(null);
  // Every line read so far, oldest first: rebuilding the transcript with
  // earlier history in front needs them.
  const raw = useRef<{ line: string; at: number }[]>([]);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ loading: boolean; error: string | null; truncated: boolean; from: number; earlier: boolean }>({ loading: true, error: null, truncated: false, from: 0, earlier: false });
  const fromRef = useRef(0);
  useEffect(() => {
    if (!file) return;
    t.current = new Transcript(kind, { sidechain });
    raw.current = [];
    setState({ loading: true, error: null, truncated: false, from: 0, earlier: false });
    let alive = true;
    const off = core.onLog((e) => {
      if (!alive || e.id !== id) return;
      if (e.error) return setState((s) => ({ ...s, loading: false, error: plainError(e.error) }));
      if (e.reset || e.first) { t.current = new Transcript(kind, { sidechain }); raw.current = []; }
      for (const l of e.lines ?? []) { t.current.feed(l.line, l.at); raw.current.push(l); }
      if (e.first) { fromRef.current = e.from ?? 0; setState({ loading: false, error: null, truncated: Boolean(e.truncated), from: e.from ?? 0, earlier: false }); }
      else setState((s) => (s.error ? { ...s, error: null } : s));
      setVersion((v) => v + 1);
    });
    // A sub-agent's log is read as it is (encontra's pages leave out side
    // chains); a session's own, Claude Code's or Codex's, through encontra.
    core.follow(id, machine, file, sidechain).catch((err) => setState((s) => ({ ...s, loading: false, error: plainError(err) })));
    return () => { alive = false; off.then((u) => u()); core.unfollow(id); };
  }, [id, machine, file, sidechain, kind]);

  // Earlier history, page by page (each within encontra's output budget),
  // back to `target` (a log offset) or about 2 MB further. At most 40 pages.
  const loadEarlier = async (target?: number) => {
    if (!file || sidechain || fromRef.current <= 0) return;
    setState((s) => ({ ...s, earlier: true }));
    try {
      let to = fromRef.current;
      const goal = Math.max(0, target ?? to - 2_000_000);
      let got: { line: string; at: number }[] = [];
      for (let pages = 0; to > goal && pages < 40; pages++) {
        const p = await core.page(machine, file, goal, to);
        if (!p?.lines?.length || p.from >= to) { to = Math.min(to, p?.from ?? to); break; }
        got = [...p.lines, ...got];
        to = p.from;
      }
      raw.current = [...got, ...raw.current];
      const tr: any = new Transcript(kind, { sidechain });
      for (const l of raw.current) tr.feed(l.line, l.at);
      t.current = tr;
      fromRef.current = to;
      setState((s) => ({ ...s, from: to, truncated: to > 0, earlier: false }));
      setVersion((v) => v + 1);
    } catch (e) {
      setState((s) => ({ ...s, earlier: false, error: String(e) }));
    }
  };
  return { transcript: t.current, version, loadEarlier, ...state };
}

function ToolGroup({ items, subagents, onOpenSubagent }: { items: any[]; subagents: SubAgent[]; onOpenSubagent: (s: SubAgent) => void }) {
  const [open, setOpen] = useState(false);
  const names = toolNames(items);
  return (
    <div className="tools">
      <button className="tools-head" onClick={() => setOpen(!open)} title={[...new Set(items.map((i) => i.name))].join(", ")}>
        <span className={`chev ${open ? "open" : ""}`}><ChevronIcon /></span>
        <span className="tools-line">{items.length} tool call{items.length === 1 ? "" : "s"} · {names}</span>
      </button>
      {items.filter((i) => i.name === "Task" || i.name === "Agent").map((i) => {
        const sub = subagents.find((s) => s.meta?.toolUseId === i.id);
        return sub ? (
          <button key={i.id} className="subagent-link" onClick={() => onOpenSubagent(sub)}>
            ↳ Sub-agent: {subagentRow(sub).title}
          </button>
        ) : null;
      })}
      {open && items.map((i, n) => (
        <div key={i.id ?? n} className={`tool ${i.error ? "tool-error" : ""}`}>
          <div className="tool-name">{i.name} <span className="tool-summary">{i.summary}</span></div>
          {i.result != null && <pre className="tool-result">{String(i.result).slice(0, 4000)}</pre>}
        </div>
      ))}
    </div>
  );
}

/**
 * What the person wrote, exactly as typed: no Markdown, so `*`, `_` and `#`
 * in a pasted command stay as they are. `words` are marked where the window
 * can't highlight a search itself.
 */
function PlainText({ text, words }: { text: string; words?: string[] }) {
  const ranges = (words?.length ? matchRanges(text, words) : []) as [number, number][];
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([a, b], i) => {
    if (a > at) parts.push(text.slice(at, a));
    parts.push(<mark key={i}>{text.slice(a, b)}</mark>);
    at = b;
  });
  parts.push(text.slice(at));
  return <div className="plain">{parts}</div>;
}

/** Copies a whole message (its text as written, Markdown included). */
function CopyMessage({ text, side }: { text: string; side: "mine" | "theirs" }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`msg-actions ${side}`}>
      <button className={copied ? "done" : ""} title="Copy this message"
        onClick={async () => { await copyToClipboard(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function EntryView({ e, subagents, onOpenSubagent, words }: { e: Entry; subagents: SubAgent[]; onOpenSubagent: (s: SubAgent) => void; words?: string[] }) {
  const mark = (t: string) => (words?.length ? markWords(t, words) : t);
  switch (e.kind) {
    case "user":
      return (
        <div className="msg-row mine">
          <div className={`bubble ${e.command ? "command" : ""}`}>
            {e.text && (e.command ? <code>{e.text}</code> : words?.length ? <PlainText text={e.text} words={words} /> : <Markdown text={e.text} typed />)}
            {(e.images ?? []).map((im: any, i: number) => <img key={i} className="msg-img" src={`data:image/${im.ext ?? "png"};base64,${im.data}`} />)}
          </div>
          {e.text && <CopyMessage text={e.text} side="mine" />}
        </div>
      );
    case "assistant":
      return <div className="msg-row theirs"><Markdown text={mark(e.text)} /><CopyMessage text={e.text} side="theirs" /></div>;
    case "tools":
      return <ToolGroup items={e.items} subagents={subagents} onOpenSubagent={onOpenSubagent} />;
    case "note":
      return <div className={`note ${e.error ? "error" : ""}`} role={e.error ? "alert" : undefined}>{e.text}{e.summary && <details><summary>Summary</summary><Markdown text={e.summary} /></details>}</div>;
    case "output":
      return <pre className="output">{e.text}</pre>;
    case "card":
      return e.card === "context" ? <div className="note">Context: {e.used} / {e.max} ({e.pct}%)</div> : null;
    default:
      return null;
  }
}

export function Chat({ target, terminal, onLog, onOpenSubagent, view, setView, model, onModelChanged, outside = [], ended = null }: {
  target: Target; terminal: Terminal | null;
  outside?: any[];
  ended?: { session: string; machine: string | null; agent: "claude" | "codex"; cwd: string; title: string | null; group: string | null } | null;
  model: Shown; onModelChanged: (c: { model?: string; effort?: string }) => void;
  onLog: (address: string, file: string) => void; onOpenSubagent: (t: Target) => void;
  view: View; setView: (c: Partial<View>) => void;
}) {
  // A session running outside Sheepy ("elsewhere"): read-only, from its log.
  const ext = target.kind === "external" ? target : null;
  const machine = ext ? ext.machine : machineOf(target.address);
  const isSub = target.kind === "subagent";
  const pid = terminal?.foreground?.pid ?? null;

  // A session Sheepy's helper runs (lib/helper.js): its agent through its own
  // protocol. Its log and what it asks come from the helper.
  const helper: { key: string; agent: "claude" | "codex"; session: string | null; log: string | null; model: string | null; effort: string | null } | null =
    !isSub && !ext ? (terminal as any)?.helper ?? null : null;
  const helped = useHelperEvents(machine, helper?.key ?? null);
  const helperLog = helper ? helper.log ?? helped.log : null;
  const tell = (command: Record<string, unknown>) => core.agentCommand(machine, helper!.key, command);

  // A session's log: found from its Claude Code process (again if that changes).
  const [file, setFile] = useState<string | null>(isSub || ext ? (target as any).file : null);
  const [locateError, setLocateError] = useState<string | null>(null);
  const [waitingForLog, setWaitingForLog] = useState(false);
  useEffect(() => {
    if (isSub || ext) return setFile((target as any).file);
    // A helper's session: its log as the helper says (none before its first message).
    if (helper) {
      setFile(helperLog);
      setWaitingForLog(!helperLog);
      if (helperLog) onLog(target.address, helperLog);
      return;
    }
    if (!pid) return;
    // Claude Code writes a session's log with its first message: until then
    // there's none to find, so look again every two seconds.
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => core.locate(target.address, pid)
      .then((f) => {
        if (!alive) return;
        setLocateError(null);
        if (f) { setFile(f); onLog(target.address, f); }
        else { setFile(null); setWaitingForLog(true); timer = setTimeout(look, 2000); }
      })
      .catch((e) => { if (alive) { setLocateError(String(e)); timer = setTimeout(look, 5000); } });
    setWaitingForLog(false);
    look();
    return () => { alive = false; clearTimeout(timer); };
  }, [target.address, pid, isSub, Boolean(helper), helperLog]);

  const followId = isSub ? `sub:${target.address}:${target.id}` : ext ? `ext:${target.address}` : `session:${target.address}`;
  // Which agent this is: Claude Code (sub-agents are Claude's) or Codex.
  const agent: "claude" | "codex" = ext ? (ext.agent === "codex" ? "codex" : "claude") : !isSub && agentOf(terminal) === "codex" ? "codex" : "claude";
  const agentName = agent === "codex" ? "Codex" : "Claude";
  const { transcript, version, loading, error, truncated, from: loadedFrom, earlier, loadEarlier } = useTranscript(followId, machine, file, isSub, agent);
  const entries: Entry[] = useMemo(() => (transcript?.entries ?? []).slice(), [transcript, version]);

  // The session's sub-agents, to link each Task call to its own transcript.
  const [subagents, setSubagents] = useState<SubAgent[]>([]);
  useEffect(() => {
    if (isSub || !file || agent !== "claude") return;
    core.subagents(machine, file).then(setSubagents).catch(() => {});
  }, [file, isSub, machine, agent, Math.floor(version / 20)]);
  const openSub = useCallback((s: SubAgent) => {
    onOpenSubagent({ kind: "subagent", address: target.address, id: s.id, file: s.file, title: subagentRow(s).title, parentTitle: target.title });
  }, [target.address, target.title]);

  const list = useRef<VirtuosoHandle>(null);
  // Entering a conversation: at its latest message. Rows are measured as they
  // draw, so the end moves for a moment; go there again once it has settled.
  const landedFor = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !entries.length || landedFor.current === file) return;
    landedFor.current = file;
    const end = () => list.current?.scrollToIndex({ index: "LAST", align: "end" });
    // Not cleared when more lines arrive meanwhile (that reruns this effect);
    // after the chat closes, list.current is null and they do nothing.
    [50, 250, 700].forEach((ms) => setTimeout(end, ms));
  }, [loading, entries.length, file]);
  const [atBottom, setAtBottom] = useState(true);
  const status = terminal ? statusOf(terminal) : "idle";
  const title = isSub ? target.title : (transcript?.title ?? target.title);

  // Find in the conversation (⌘F): every entry with all the words; Enter goes
  // to the previous (older) match, Shift+Enter to the next.
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(-1);
  const findBox = useRef<HTMLInputElement>(null);
  const hits: number[] = useMemo(() => (finding ? findEntries(entries, query) : []), [finding, query, entries]);
  const words: string[] = useMemo(() => (finding ? queryWords(query) : []), [finding, query]);
  useEffect(() => { if (!jump) setHit(-1); }, [query]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); setFinding(true); setTimeout(() => findBox.current?.select(), 0); }
      else if (e.metaKey && e.key === "g") { e.preventDefault(); go(e.shiftKey ? 1 : -1); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  // Opened from a search hit: load back to it if it's older than what's
  // loaded, then go there with the searched words found.
  const jumped = useRef<string | null>(null);
  const jump = target.kind === "session" ? target.jump : undefined;
  useEffect(() => {
    if (!jump || loading || !transcript) return;
    const key = `${file}:${jump.offset}`;
    if (jumped.current === key) return;
    if (jump.offset < loadedFrom) { jumped.current = `loading:${key}`; loadEarlier(jump.offset); return; }
    const idx = transcript.entryAt(jump.offset);
    if (idx < 0) return;
    jumped.current = key;
    setFinding(true);
    setQuery(jump.words);
    setTimeout(() => {
      list.current?.scrollToIndex({ index: idx, align: "center" });
      const found = findEntries(transcript.entries, jump.words);
      setHit(Math.max(0, found.indexOf(idx)));
    }, 60);
  }, [jump?.offset, loading, version, loadedFrom]);

  const go = (dir: number) => {
    const next = step(hits, hit, dir);
    setHit(next);
    if (next >= 0) list.current?.scrollToIndex({ index: hits[next], align: "center", behavior: "smooth" });
  };
  const notes = useAnnotations(target.address);
  // Messages sent while Claude works: queued (its own queue, as its log
  // says, and what was sent from here) until they're in the conversation.
  const [pending, setPending] = useState<{ id: string; text: string; at: number; working: boolean }[]>([]);
  const busy = status === "working" || status === "blocked";
  useEffect(() => { setPending((p) => { const keep = stillPending(p, transcript?.entries ?? [], Date.now(), busy); return keep.length === p.length ? p : keep; }); }, [version, busy]);
  // Idle again: what's still shown goes once it's 15 s old.
  useEffect(() => {
    if (busy || !pending.length) return;
    const t = setTimeout(() => setPending((p) => stillPending(p, transcript?.entries ?? [], Date.now(), false)), 16000);
    return () => clearTimeout(t);
  }, [busy, pending, transcript]);
  // Continuing a session from elsewhere here.
  const [confirmTake, setConfirmTake] = useState<ConfirmRequest | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [takeError, setTakeError] = useState<string | null>(null);
  // Restarting the session: Claude Code again on this conversation.
  const [confirmRestart, setConfirmRestart] = useState<ConfirmRequest | null>(null);
  const [restarting, setRestarting] = useState(false);
  const doRestart = async (effort: string | null = null) => {
    if (!file) return;
    setRestarting(true);
    try {
      const address = await core.restartSession(target.address, file, null, effort);
      core.refreshNow().catch(() => {});
      onOpenSubagent({ kind: "session", address, title, resumed: true });
    } catch (e) { setRenameError(plainError(e)); } finally { setRestarting(false); }
  };
  const askRestart = () => {
    if (isSub || !file) return;
    if (status === "working" || status === "blocked") {
      setConfirmRestart({
        title: "Restart this session?",
        body: status === "working" ? "The agent is working: restarting stops what it's doing. The conversation continues where it was." : "The agent is waiting on a question, which restarting dismisses. The conversation continues where it was.",
        action: "Restart",
        run: () => doRestart(),
      });
    } else doRestart();
  };
  // Codex locks a conversation to one copy of it: while another still runs,
  // its screen says so and what's sent from here waits. Watched while
  // messages wait, after resuming, and while locked.
  const [locked, setLocked] = useState(false);
  const resumed = target.kind === "session" && target.resumed === true;
  useEffect(() => {
    if (agent !== "codex" || isSub || ext || !terminal) { setLocked(false); return; }
    if (!(pending.length > 0 || locked || resumed)) return;
    let alive = true;
    const look = () => core.screen(target.address, 0).then((scr) => { if (alive) setLocked(lockedElsewhere(scr)); }).catch(() => {});
    look();
    const t = setInterval(look, 3000);
    return () => { alive = false; clearInterval(t); };
  }, [agent, isSub, ext, target.address, pending.length > 0, locked, resumed, Boolean(terminal)]);
  const thisSession = sessionOfLog(file);
  // A menu the person opened with a slash command, shown until it closes.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [target.address]);
  const otherCopy = outside.find((x) => x.session && x.session === thisSession) ?? null;
  const [unlocking, setUnlocking] = useState<string | null>(null);
  const unlock = async (endOther: boolean) => {
    setUnlocking(endOther ? "Ending the other copy…" : "Retrying…");
    try {
      if (endOther && otherCopy) await core.endOutside(machine, otherCopy.pid, otherCopy.agent);
      await core.keys(target.address, ["r"]);
      setTimeout(() => core.screen(target.address, 0).then((scr) => setLocked(lockedElsewhere(scr))).catch(() => {}), 1500);
    } catch (e) { setRenameError(plainError(e)); } finally { setUnlocking(null); }
  };

  // ⌘K's commands for the open Claude Code session (its output style).
  useEffect(() => {
    const run = (e: Event) => {
      const text = (e as CustomEvent<string>).detail;
      if (isSub || ext || agent !== "claude" || typeof text !== "string") return;
      (helper ? tell({ c: "send", text }) : core.send(target.address, text)).catch((err) => setRenameError(plainError(String(err).replace(/^blocked: /, ""))));
    };
    window.addEventListener("sheepy:session-command", run);
    return () => window.removeEventListener("sheepy:session-command", run);
  }, [target.address, isSub, ext, agent]);

  useEffect(() => {
    window.addEventListener("sheepy:restart-session", askRestart);
    return () => window.removeEventListener("sheepy:restart-session", askRestart);
  });
  const conv = useRef<HTMLDivElement>(null);
  // Just the searched-for words highlighted (where the window can; else the
  // matches are made bold).
  const highlighting = canHighlight();
  useFindHighlights(conv, finding ? words : [], hit >= 0 ? hits[hit] ?? null : null);

  // Renaming the session: Claude Code's /rename keeps the name in its log (so
  // search and its own resume list show it). Not while the agent shows a
  // menu, where the typed keys would pick an option.
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const rename = async () => {
    const name = newName.replace(/\s+/g, " ").trim();
    setRenaming(false);
    if (!name || name === title) return;
    if (status === "blocked") return setRenameError("The agent is waiting for an answer; rename the session once it has one.");
    try {
      if (helper) await tell({ c: "send", text: `/rename ${name}` });
      else await core.send(target.address, `/rename ${name}`);
      setRenameError(null);
      if (transcript) { transcript.title = name; transcript.named = true; }
    } catch (e) { setRenameError(plainError(e)); }
  };

  // Moving the conversation between Sheepy's chat (a helper) and a terminal
  // of its own: one runs it at a time (lib: agent_to_terminal / agent_from_terminal).
  const [moving, setMoving] = useState<string | null>(null);
  // A session in a terminal shows its conversation (read from its log) or the
  // terminal itself, the agent's own screen: the person's choice, kept per session.
  const canTerminal = !helper && !isSub && !ext && Boolean(terminal);
  const termKey = `view.term:${target.address}`;
  const [termView, setTermViewState] = useState(false);
  useEffect(() => setTermViewState(localStorage.getItem(termKey) === "1"), [termKey]);
  const setTermView = (on: boolean) => { setTermViewState(on); if (on) localStorage.setItem(termKey, "1"); else localStorage.removeItem(termKey); };
  const showTerminal = canTerminal && termView;
  // The message box floats over the conversation's bottom: its height (as
  // --dock-h on the chat) is the room left under the last message.
  const chatEl = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const docked = !isSub && Boolean(terminal) && !showTerminal;
  useLayoutEffect(() => {
    const el = dock.current;
    const set = (h: number) => chatEl.current?.style.setProperty("--dock-h", `${h}px`);
    if (!el) { set(0); return; }
    set(el.offsetHeight);
    const ro = new ResizeObserver(() => set(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [docked]);
  // In Sheepy's chat, the agent's screen-only commands are Sheepy's own:
  // /status a card, /config Agent settings, a bare /model or /effort its menu.
  const [statusOpen, setStatusOpen] = useState(false);
  const [picking, setPicking] = useState<"model" | "effort" | null>(null);
  useEffect(() => { setStatusOpen(false); setPicking(null); }, [target.address]);
  // The model and effort, changed through the helper (both live).
  const applyModel = async (c: { model?: string; effort?: string }) => {
    if (c.model) await tell({ c: "model", model: c.model });
    else if (agent === "codex") await tell({ c: "effort", effort: c.effort });
    else await tell({ c: "send", text: `/effort ${c.effort}` });
    onModelChanged(c);
  };
  const shownNow = helper && !model.model ? { model: helper.model, effort: helper.effort } : { model: model.id ?? model.model, effort: model.effort };
  const localCommand = (text: string) => {
    const t = text.trim();
    if (t === "/status") { setStatusOpen(true); return true; }
    if (t === "/config") { window.dispatchEvent(new Event("sheepy:agent-settings")); return true; }
    // /model and /effort: their choices as a card; with a name, that one.
    const m = /^\/(model|effort)(?:\s+(\S+))?$/.exec(t);
    if (m) {
      const what = m[1] as "model" | "effort";
      if (m[2]) applyModel(what === "model" ? { model: m[2] } : { effort: m[2] }).catch((e) => setRenameError(plainError(e)));
      else setPicking(what);
      return true;
    }
    return false;
  };
  const group = (terminal as any)?.labels?.["sheepy.group"] || null;
  const cwdHere = terminal?.foreground?.cwd ?? (terminal as any)?.cwd ?? "";
  const moveToTerminal = async () => {
    const session = helper?.session ?? helped.session;
    if (!helper || !session) return;
    setMoving("Opening in a terminal…");
    try {
      const address = await core.agentToTerminal(target.address, helper.key, helper.agent, session, cwdHere, title, group);
      // It opens on the terminal itself: that's what was asked for.
      localStorage.setItem(`view.term:${address}`, "1");
      core.refreshNow().catch(() => {});
      onOpenSubagent({ kind: "session", address, title, resumed: true });
    } catch (e) { setRenameError(plainError(e)); } finally { setMoving(null); }
  };
  const moveToChat = async () => {
    if (!pid || !thisSession) return;
    setMoving("Moving to Sheepy's chat…");
    try {
      const address = await core.agentFromTerminal(target.address, pid, agent, thisSession, cwdHere, title, group);
      core.refreshNow().catch(() => {});
      onOpenSubagent({ kind: "session", address, title });
    } catch (e) { setRenameError(plainError(e)); } finally { setMoving(null); }
  };

  return (
    <div className={`chat ${docked ? "docked" : ""}`} ref={chatEl} style={viewStyle(view) as React.CSSProperties}>
      <header className="chat-head" data-tauri-drag-region>
        {isSub ? (
          <button className="back" onClick={() => onOpenSubagent({ kind: "session", address: target.address, title: target.parentTitle })}>‹ {target.parentTitle}</button>
        ) : <StatusDot status={status} />}
        {renaming ? (
          <input className="rename" autoFocus value={newName} onChange={(e) => setNewName(e.target.value)}
            onBlur={() => setRenaming(false)}
            onKeyDown={(e) => { if (e.key === "Enter") rename(); else if (e.key === "Escape") setRenaming(false); }} />
        ) : (
          <div className={`chat-title ${isSub || ext || agent !== "claude" ? "" : "editable"}`} title={isSub || ext || agent !== "claude" ? undefined : "Double-click to rename the session"}
            onDoubleClick={() => { if (!isSub && !ext && agent === "claude") { setNewName(title); setRenaming(true); } }}>{title}</div>
        )}
        {/* Where it runs, briefly: the machine and the folder's name; the full path on hover. */}
        {(() => {
          const full = (ext ? ext.cwd : terminal?.foreground?.cwd ?? "") || "";
          const folder = full.split("/").filter(Boolean).pop() ?? "";
          const sub = isSub ? "sub-agent" : [ext ? ext.app ?? "Running elsewhere" : null, machine ?? "this computer", folder].filter(Boolean).join(" · ");
          return <div className="chat-sub" style={{ flex: 1 }} title={full ? full.replace(/^\/(local\/)?home\/[^/]+/, "~") : undefined}>{sub}</div>;
        })()}
        <button className={`head-btn ${finding ? "on" : ""}`} title="Find in this conversation (⌘F)" onClick={() => { setFinding(!finding); setTimeout(() => findBox.current?.focus(), 0); }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        </button>
        {helper && (helper.session ?? helped.session) && (
          <button className="head-btn text" disabled={moving !== null} onClick={() => moveToTerminal()}
            title="Carry this conversation on in a terminal of its own (Claude Code's or Codex's own screen); Sheepy's chat stops running it">
            {moving ?? "Open in terminal"}
          </button>
        )}
        {canTerminal && (
          <div className="view-switch" role="group" aria-label="Show">
            <button className={termView ? "" : "on"} aria-pressed={!termView} onClick={() => setTermView(false)} title="The conversation, read from its log">Chat</button>
            <button className={termView ? "on" : ""} aria-pressed={termView} onClick={() => setTermView(true)} title="The agent's own screen, live: type into it here">Terminal</button>
          </div>
        )}
        {!helper && !isSub && !ext && file && pid && thisSession && (
          <button className="head-btn text" disabled={moving !== null} onClick={() => moveToChat()}
            title="Carry this conversation on in Sheepy's chat, through the agent's own protocol; its terminal closes">
            {moving ?? "Chat here"}
          </button>
        )}
        {!isSub && !ext && file && !helper && (
          <button className="head-btn" title={`Restart this session (${agent === "codex" ? "Codex" : "Claude Code"} again, same conversation)`} disabled={restarting} onClick={askRestart}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
          </button>
        )}
        <ViewMenu view={view} setView={setView} />
      </header>
      <Confirm request={confirmRestart} onClose={() => setConfirmRestart(null)} />
      {restarting && <div className="banner info">Restarting the session…</div>}
      {ended && (
        <div className="banner info ended-bar" role="status">
          <span>This session isn't running any more: its machine or herdr-core restarted, or it was quit. Its conversation is kept.</span>
          <button className="primary" disabled={moving !== null} onClick={async () => {
            setMoving("Resuming…");
            try {
              const address = await core.resume(ended.machine, ended.cwd, ended.session, ended.title ?? undefined, ended.agent);
              if (ended.group) await core.setGroup(address, ended.group).catch(() => {});
              core.refreshNow().catch(() => {});
              onOpenSubagent({ kind: "session", address, title: ended.title ?? title, resumed: true });
            } catch (e) { setRenameError(plainError(e)); } finally { setMoving(null); }
          }}>{moving ?? "Resume"}</button>
        </div>
      )}
      {resumed && !isSub && !ext && (!file || loading) && (
        <div className="banner info" role="status">Resuming the conversation… a long one can take a moment to load.</div>
      )}
      {locked && (
        <div className="banner" role="alert">
          Codex has this conversation locked to another copy that's still running{otherCopy?.app ? ` (in ${otherCopy.app})` : ""}. What's sent from here waits until that copy ends.{" "}
          {otherCopy && <button className="link" disabled={Boolean(unlocking)} onClick={() => unlock(true)}>End the other copy</button>}{" "}
          <button className="link" disabled={Boolean(unlocking)} onClick={() => unlock(false)}>{unlocking ?? "Retry"}</button>
        </div>
      )}
      {finding && (
        <div className="find-bar">
          <input ref={findBox} autoFocus value={query} placeholder="Find in this conversation" spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); go(e.shiftKey ? 1 : -1); }
              else if (e.key === "Escape") { e.preventDefault(); setFinding(false); setQuery(""); }
            }} />
          <span className="find-count">{query.trim() ? (hits.length ? `${hit >= 0 ? hit + 1 : "–"} of ${hits.length}` : "No matches") : ""}</span>
          <button onClick={() => go(-1)} title="Previous (Enter)" disabled={!hits.length}>↑</button>
          <button onClick={() => go(1)} title="Next (Shift+Enter)" disabled={!hits.length}>↓</button>
          <button onClick={() => { setFinding(false); setQuery(""); }} title="Close (Esc)">Done</button>
          {truncated && <span className="find-note">Searches what's loaded</span>}
        </div>
      )}
      {showTerminal ? <TerminalView address={target.address} /> : (<div className="conversation" ref={conv}>
        {!isSub && !ext && <QuoteLayer root={conv} onAdd={notes.add} />}
        {(locateError || error || renameError) && <div className="banner">{error ?? locateError ?? renameError}</div>}
        {loading && file && <div className="hint center">Loading…</div>}
        {!file && !isSub && (
          <div className="new-chat">
            {waitingForLog || !pid ? (
              <>
                <div className="new-chat-title">New conversation</div>
                <div className="hint center">Send a message to start. It shows here as soon as {agent === "codex" ? "Codex" : "Claude Code"} writes it.</div>
              </>
            ) : <div className="hint center">Finding this session…</div>}
          </div>
        )}
        {!loading && <Virtuoso
          key={file ?? "none"}
          ref={list}
          className="virtuoso"
          data={entries}
          initialTopMostItemIndex={{ index: "LAST", align: "end" }}
          followOutput={(bottom) => (bottom ? "smooth" : false)}
          atBottomStateChange={setAtBottom}
          atBottomThreshold={80}
          increaseViewportBy={{ top: 800, bottom: 400 }}
          components={{
            Header: () => (truncated ? (
              <div className="hint center">
                <button className="link" disabled={earlier} onClick={() => loadEarlier()}>{earlier ? "Loading earlier messages…" : "Load earlier messages"}</button>
              </div>
            ) : <div style={{ height: 12 }} />),
            Footer: () => (
              <div className="queued-list">
                {queuedView(pending, entries, transcript?.queue ?? [], busy).map((m: any) => (
                  <div key={m.id} className="entry">
                    <div className="msg-row mine">
                      <div className={`bubble queued ${m.state}`}>
                        <Markdown text={m.text} typed />
                        <div className="queued-tag">
                          {m.state === "queued" ? <>◷ Queued · sends when {agentName} is ready</> : <>Sending…</>}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                <div className="dock-space" />
              </div>
            ),
          }}
          itemContent={(i, e) => (
            <div className={`entry ${hit >= 0 && hits[hit] === i ? "found" : ""}`} data-index={i}>
              <EntryView e={e} subagents={subagents} onOpenSubagent={openSub} words={!highlighting && hits.includes(i) ? words : undefined} />
            </div>
          )}
          computeItemKey={(_, e) => e.key}
        />}
        {!atBottom && (
          <button className="to-latest" onClick={() => list.current?.scrollToIndex({ index: entries.length - 1, behavior: "smooth", align: "end" })}>↓ Latest</button>
        )}
      </div>)}
      {docked && terminal && (
        <div className="dock" ref={dock}>
          {status === "working" && <div className="activity" role="status" aria-live="polite"><span className="spinner" aria-hidden="true" /> {activityOf(terminal) ?? "Working…"}</div>}
          {helper ? (helped.asks[0] && <AskCard key={String(helped.asks[0].id)} ask={helped.asks[0]} agentName={agentName}
            onAnswer={(a) => tell({ c: "answer", ...a })} />)
            : (status === "blocked" || menuOpen) && <QuestionCard address={target.address} transcript={transcript} version={version}
            machine={machine} session={agent === "claude" ? thisSession : null}
            watch={status !== "blocked"} onGone={() => setMenuOpen(false)} />}
          {helper && helped.error && <div className="banner" role="alert">{helped.error}</div>}
          {helper && picking && <PickCard what={picking} agent={agent} machine={machine} current={shownNow}
            onPick={applyModel} onClose={() => setPicking(null)} />}
          {helper && statusOpen && <StatusCard onClose={() => setStatusOpen(false)} rows={[
            ["Session", title], ["Session ID", helper.session ?? helped.session], ["Model", model.model ?? helper.model], ["Effort", model.effort ?? helper.effort],
            ["Permissions", transcript?.mode ?? null], ["Folder", cwdHere], ["Machine", machine ?? "This computer"],
            ["Context", contextText(transcript?.context)], ["Agent", agent === "codex" ? "Codex" : "Claude Code"],
          ]} />}
          <AnnotationTray {...notes} />
          <Composer agent={agent} agentName={agentName} address={target.address}
            sendVia={helper ? (text) => tell({ c: "send", text }) : undefined}
            stopVia={helper ? () => tell({ c: "interrupt" }) : undefined}
            commands={helper ? helped.commands ?? (agent === "codex" ? CODEX_IN_CHAT : null) : null}
            local={helper ? localCommand : undefined} working={status === "working"} blocked={status === "blocked"} annos={notes.annos} onSentAnnos={notes.clear}
            onSent={(text, busy) => {
              // A slash command opens the agent's own menu or runs its command:
              // the menu is shown here, and it isn't a message to queue.
              if (isSlash(text)) { if (!helper) setMenuOpen(true); return; }
              setPending((p) => [...p, { id: `${Date.now()}`, text, at: Date.now(), working: busy }]);
              setTimeout(() => list.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: "smooth" }), 50);
            }} />
        </div>
      )}
      {isSub && <div className="readonly">A sub-agent's conversation, read-only.</div>}
      {ext && (
        <div className="readonly elsewhere-bar">
          <span>{ext.duplicate
            ? `A second copy of a conversation that's also open in Sheepy, running in ${ext.app ?? "another app"}${machine ? ` on ${machine}` : ""}. Two copies can't both write to it; end this one to keep Sheepy's.`
            : `Running in ${ext.app ?? "another app"}${machine ? ` on ${machine}` : ""}. Read-only here.`}</span>
          {ext.duplicate ? (
            <button className="primary" disabled={continuing} onClick={() => setConfirmTake({
              title: "End this copy?",
              body: `It stops in ${ext.app ?? "the app it runs in"} (with what it started). The conversation stays, open in Sheepy.`,
              action: "End this copy",
              run: async () => {
                setContinuing(true);
                setTakeError(null);
                try { await core.endOutside(machine, ext.pid, ext.agent); core.refreshNow().catch(() => {}); }
                catch (e) { setTakeError(String(e)); } finally { setContinuing(false); }
              },
            })}>{continuing ? "Ending…" : "End this copy"}</button>
          ) : <button className="primary" disabled={continuing} onClick={() => setConfirmTake({
            title: `Continue “${title}” in Sheepy?`,
            body: `Sheepy ends it in ${ext.app ?? "the app it runs in"} (anything unsent there is lost), then resumes the same conversation here, in ${ext.cwd || "its folder"}.`,
            action: "Continue here",
            run: async () => {
              setContinuing(true);
              setTakeError(null);
              try {
                const address = await core.takeOver(machine, ext.pid, ext.agent, ext.session, ext.cwd, title);
                core.refreshNow().catch(() => {});
                onOpenSubagent({ kind: "session", address, title, resumed: true });
              } catch (e) { setTakeError(String(e)); } finally { setContinuing(false); }
            },
          })}>{continuing ? "Continuing…" : "Continue in Sheepy"}</button>}
          {takeError && <span className="banner">{takeError}</span>}
          <Confirm request={confirmTake} onClose={() => setConfirmTake(null)} />
        </div>
      )}
    </div>
  );
}
