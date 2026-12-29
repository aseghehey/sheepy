import { useShortcutHint } from "./Shortcuts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isNarrow } from "../lib/placeholder.js";
import { AgentIcon, CheckIcon, ChevronIcon, CopyIcon, ForkIcon, TerminalIcon } from "./icons";
import { useFindHighlights, canHighlight } from "./findHighlights";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { Outline } from "./Outline";
import { outlineOf, readingOf, jumpKind } from "../lib/outline.js";
import { core, machineOf, type Terminal, type SubAgent } from "../lib/core";
import { logReader, sessionOfLog, whyNot } from "../lib/logs.js";
import { DEFAULT_AGENT, agentId, agentNamed, can } from "../lib/agents.js";
import type { AgentId } from "../lib/agents.js";
import { hasModelMenu, validModel } from "../lib/models.js";
import { statusOf, activityOf, subagentRow, agentOf, lockedElsewhere, isLeftShell } from "../lib/sessions.js";
import { Markdown, copyToClipboard, FilePlace, filesMayHaveChanged } from "./Markdown";
import { Composer } from "./Composer";
import { QuestionCard } from "./QuestionCard";
import { commandNamed, commandsFor, isSlash, onlyInTerminal, parseSlash } from "../lib/slash.js";
import { handoffStart, agentCommand, switchBody, agentLabel as runsAsLabel } from "../lib/handoff.js";
import { McpCard } from "./McpCard";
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
import { randomName } from "../lib/names.js";
import { asEarlier, forkBoundary, parentLog } from "../lib/forkjoin.js";
import { savedImages } from "../lib/images.js";
import { AskCard } from "./AskCard";
import { StatusCard, contextText } from "./StatusCard";
import { AgentList } from "./AgentPicker";
import { TerminalView } from "./TerminalView";
import { useDraftMirror } from "./draftMirror";
import { notYet } from "../lib/elsewhere.js";
import { type ChatView } from "../lib/badges";
import { ChatBadges, BackgroundTasks, WaitingWhy } from "./Busy";
import { BadgePopover, badgeAnchor } from "./badges/BadgePopover";
import type { BadgeSpec } from "../lib/badges";

type Entry = any;

/** What a queued bubble says: a command (/compact) runs, a message is sent. */
function queuedTag(text: string, agentName: string) {
  return `◷ Queued · ${isSlash(text) ? "runs" : "sends"} when ${agentName} is ready`;
}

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
      // The first read is what it wrote before: its errors are the past.
      setState((s) => readEvents(e.first ? NO_EVENTS : s, events, { replay: Boolean(e.first) }));
    });
    core.agentEvents(machine, key).then((file) => { if (alive) core.follow(id, machine, file, true); }).catch(() => {});
    return () => { alive = false; off.then((u) => u()); core.unfollow(id); };
  }, [machine, key]);
  return state;
}

function useTranscript(id: string, machine: string | null, file: string | null, sidechain: boolean, kind: AgentId = DEFAULT_AGENT, parent: string | null = null) {
  const t = useRef<any>(null);
  // Every line read so far, oldest first: rebuilding the transcript with
  // earlier history in front needs them.
  const raw = useRef<{ line: string; at: number }[]>([]);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ loading: boolean; error: string | null; truncated: boolean; from: number; earlier: boolean }>({ loading: true, error: null, truncated: false, from: 0, earlier: false });
  const fromRef = useRef(0);
  // A Claude Code fork: where its log joins its parent's (lib/forkjoin.js),
  // once its own log is all loaded. Earlier history then goes on into the
  // parent's log, its lines at offsets below 0 (view only).
  // A session switched from another agent (lib/handoff.js) joins the log
  // of the conversation it took over the same way, where that one ended
  // when it was passed on; its earlier messages are read at once.
  const join = useRef<{ file: string; end: number; handoff?: boolean } | null>(null);
  const joinAsked = useRef<string | null>(null);
  const more = (from: number) => from > 0 || (join.current != null && from > -join.current.end);
  const earlierNow = useRef<(() => Promise<void>) | null>(null);
  const findJoin = async () => {
    const p = parentNow.current, file = fileNow.current;
    const handed = can(kind, "hasAgents") && !sidechain && file && !p && fromRef.current === 0 ? handoffStart(raw.current) : null;
    const took = handed && file ? parentLog(file, handed.from) : null;
    if (handed && took) {
      if (joinAsked.current === `${file}:${took}`) return;
      joinAsked.current = `${file}:${took}`;
      join.current = { file: took, end: handed.end, handoff: true };
      setState((s) => ({ ...s, truncated: more(fromRef.current) }));
      setTimeout(() => earlierNow.current?.(), 0);
      return;
    }
    const log = can(kind, "forkSharesLog") && !sidechain && file && p ? parentLog(file, p) : null;
    if (!log || fromRef.current !== 0 || joinAsked.current === `${file}:${log}`) return;
    joinAsked.current = `${file}:${log}`;
    const boundary = forkBoundary(raw.current);
    if (!boundary) return;
    const asked = file;
    const end = await core.logLineOf(machine, log, boundary).catch(() => null);
    if (asked !== fileNow.current || typeof end !== "number" || end <= 0) return;
    join.current = { file: log, end };
    setState((s) => ({ ...s, truncated: more(fromRef.current) }));
  };
  const fileNow = useRef(file);
  fileNow.current = file;
  const parentNow = useRef(parent);
  parentNow.current = parent;
  // Known as a fork after its log was read (Sheepy's record of its forks).
  useEffect(() => { if (parent && raw.current.length && fromRef.current === 0) findJoin(); }, [parent, file]);
  useEffect(() => {
    if (!file) return;
    t.current = logReader(kind, { sidechain });
    raw.current = [];
    join.current = null;
    joinAsked.current = null;
    setState({ loading: true, error: null, truncated: false, from: 0, earlier: false });
    let alive = true;
    const off = core.onLog((e) => {
      if (!alive || e.id !== id) return;
      if (e.error) return setState((s) => ({ ...s, loading: false, error: plainError(e.error) }));
      if (e.reset || e.first) { t.current = logReader(kind, { sidechain }); raw.current = []; }
      for (const l of e.lines ?? []) { t.current.feed(l.line, l.at); raw.current.push(l); }
      // New lines (not a log read anew): the agent may have written a file
      // a link drawn as missing names.
      if (!e.first && !e.reset && e.lines?.length) filesMayHaveChanged(e.lines.map((l: { line: string }) => l.line).join("\n"));
      if (e.first) {
        fromRef.current = e.from ?? 0;
        setState({ loading: false, error: null, truncated: Boolean(e.truncated) || more(fromRef.current), from: e.from ?? 0, earlier: false });
        if (fromRef.current === 0) findJoin();
      }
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
  // A fork's, past the top of its own log: its parent's, before the join.
  const loadEarlier = async (target?: number) => {
    if (!file || sidechain || !more(fromRef.current)) return;
    const j = fromRef.current > 0 ? null : join.current;
    // In the parent's log, offsets are its own: the fork's plus the join's.
    const shift = j ? j.end : 0;
    const log = j ? j.file : file;
    setState((s) => ({ ...s, earlier: true }));
    try {
      let to = fromRef.current + shift;
      const goal = Math.max(0, target != null ? target + shift : to - 2_000_000);
      let got: { line: string; at: number }[] = [];
      for (let pages = 0; to > goal && pages < 40; pages++) {
        const p = await core.page(machine, log, goal, to);
        if (!p?.lines?.length || p.from >= to) { to = Math.min(to, p?.from ?? to); break; }
        got = [...p.lines, ...got];
        to = p.from;
      }
      if (file !== fileNow.current) return;
      raw.current = [...(j ? asEarlier(got, shift) : got), ...raw.current];
      const tr: any = logReader(kind, { sidechain });
      for (const l of raw.current) tr.feed(l.line, l.at);
      t.current = tr;
      fromRef.current = to - shift;
      setState((s) => ({ ...s, from: fromRef.current, truncated: more(fromRef.current), earlier: false }));
      setVersion((v) => v + 1);
      if (fromRef.current === 0) findJoin();
    } catch (e) {
      setState((s) => ({ ...s, earlier: false, error: j ? `Couldn't read the earlier conversation it was ${j.handoff ? "switched" : "forked"} from: ${plainError(e)}` : plainError(e) }));
    }
  };
  earlierNow.current = loadEarlier;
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

/**
 * A message's actions, shown on hover as icons: copy it (its text as
 * written, Markdown included; a check once copied), and fork the
 * conversation from it when it can be.
 */
/** Why a session can't be forked yet (decision 6). */
const FORK_FIRST = "Send a message first: there's no conversation to fork yet.";

function MessageActions({ text, side, onFork }: { text: string; side: "mine" | "theirs"; onFork?: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`msg-actions ${side}`}>
      {onFork && (
        <button title={side === "mine" ? "Fork from before this message: a new session with the conversation up to here, this message in its message box" : "Fork from here: a new session with the conversation up to this reply"}
          aria-label="Fork" onClick={onFork}><ForkIcon size={13} /></button>
      )}
      <button className={copied ? "done" : ""} title={copied ? "Copied" : "Copy this message"} aria-label={copied ? "Copied" : "Copy"}
        onClick={async () => { await copyToClipboard(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
        {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
      </button>
    </div>
  );
}

/** Where a fork begins: the conversation it came from, to open (or resume). */
function ForkedFrom({ title, onOpen }: { title: string | null; onOpen?: () => void }) {
  return (
    <div className="forked-from" role="note">
      <span className="line" aria-hidden="true" />
      <span>Forked from{" "}
        {onOpen ? <button className="link" onClick={onOpen}>{title ?? "the original conversation"}</button> : <b>{title ?? "the original conversation"}</b>}
      </span>
      <span className="line" aria-hidden="true" />
    </div>
  );
}

// An image pasted for an agent in a terminal, read back from the session's
// machine to show in its message (once each: kept here); its path when it
// can't be read.
const savedPictures = new Map<string, string>();
function SavedImage({ machine, path }: { machine: string | null; path: string }) {
  const key = `${machine ?? ""}:${path}`;
  const [src, setSrc] = useState<string | null>(() => savedPictures.get(key) ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (savedPictures.has(key)) return;
    let alive = true;
    core.readFile(machine, path, null, true).then((f) => {
      const ext = path.split(".").pop();
      if (!f?.data) throw new Error("no image");
      const url = `data:image/${ext};base64,${f.data}`;
      savedPictures.set(key, url);
      if (alive) setSrc(url);
    }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [key]);
  if (failed) return <code className="msg-img-path">{path}</code>;
  return src ? <img className="msg-img" src={src} alt="Pasted image" title={path} /> : <div className="msg-img loading" aria-label="Loading image" />;
}

function EntryView({ e, machine, subagents, onOpenSubagent, words, onFork }: { e: Entry; machine: string | null; subagents: SubAgent[]; onOpenSubagent: (s: SubAgent) => void; words?: string[]; onFork?: () => void }) {
  const mark = (t: string) => (words?.length ? markWords(t, words) : t);
  switch (e.kind) {
    case "user": {
      const { text, paths } = e.command ? { text: e.text, paths: [] } : savedImages(e.text);
      return (
        <div className="msg-row mine">
          <div className={`bubble ${e.command ? "command" : ""}`}>
            {text && (e.command ? <code>{text}</code> : words?.length ? <PlainText text={text} words={words} /> : <Markdown text={text} typed />)}
            {(e.images ?? []).map((im: any, i: number) => <img key={i} className="msg-img" src={`data:image/${im.ext ?? "png"};base64,${im.data}`} />)}
            {paths.map((p: string) => <SavedImage key={p} machine={machine} path={p} />)}
          </div>
          {e.text && <MessageActions text={e.text} side="mine" onFork={onFork} />}
        </div>
      );
    }
    case "assistant":
      return <div className="msg-row theirs"><Markdown text={mark(e.text)} /><MessageActions text={e.text} side="theirs" onFork={onFork} /></div>;
    case "tools":
      return <ToolGroup items={e.items} subagents={subagents} onOpenSubagent={onOpenSubagent} />;
    case "note":
      if (e.handoff) return <div className="handoff-divider" role="separator" aria-label={e.text}><span>{e.text}</span></div>;
      return <div className={`note ${e.error ? "error" : ""}`} role={e.error ? "alert" : undefined}>{e.text}{e.summary && <details><summary>Summary</summary><Markdown text={e.summary} /></details>}</div>;
    case "output":
      return <pre className="output">{e.text}</pre>;
    case "card":
      return e.card === "context" ? <div className="note">Context: {e.used} / {e.max} ({e.pct}%)</div> : null;
    default:
      return null;
  }
}

// The conversation list's header and footer: the same components every
// render (made anew each time, the list would remount them and measure
// again), their content passed in.
type ListParts = { header: React.ReactNode; footer: React.ReactNode };
const LIST_PARTS = {
  Header: ({ context }: { context?: ListParts }) => <>{context?.header}</>,
  Footer: ({ context }: { context?: ListParts }) => <>{context?.footer}</>,
};

export function Chat({ target, terminal, onLog, onOpenSubagent, onBack, onForward, view, setView, shell = false, model, onModelChanged, outside: looked = [], ended = null, forkOf = null, onOpenParent, names = [] }: {
  target: Target; terminal: Terminal | null;
  // The names sessions have now: a fork's random name is one that isn't taken.
  names?: string[];
  // The session this one was forked from (lib/forks.js), and a way to open it.
  forkOf?: { parent: string; at: string | null; title: string | null } | null;
  onOpenParent?: () => Promise<void>;
  // The sessions running outside Sheepy on its machine, as the latest look
  // found them; null until that machine has been looked at.
  outside?: any[] | null;
  ended?: { session: string; machine: string | null; agent: AgentId; cwd: string | null; title: string | null; group: string | null; state?: string; why?: string | null } | null;
  model: Shown; onModelChanged: (c: { model?: string; effort?: string }) => void;
  onLog: (address: string, file: string) => void; onOpenSubagent: (t: Target) => void;
  view: View; setView: (c: Partial<View>) => void;
  // Back and forward between the conversations looked at (none: nowhere to go).
  onBack?: () => void; onForward?: () => void;
  // Whether the terminal panel shows (its button lights up).
  shell?: boolean;
}) {
  // A session running outside Sheepy ("elsewhere"): read-only, from its log.
  const ext = target.kind === "external" ? target : null;
  // What the machine's latest look says of it (busy or idle); not in that
  // look, it no longer runs as it did (it ended, or started again as
  // another process): what it said when it was opened is no longer so.
  // Until the machine is looked at, what it said then.
  const outside = looked ?? [];
  const extNow = ext ? outside.find((x) => x.pid === ext.pid && (x.session ?? "") === ext.session) ?? (looked ? { ...ext, status: "gone" } : ext) : null;
  const machine = ext ? ext.machine : machineOf(target.address);
  const isSub = target.kind === "subagent";
  const pid = terminal?.foreground?.pid ?? null;

  // A session Sheepy's helper runs (lib/helper.js): its agent through its own
  // protocol. Its log and what it asks come from the helper.
  const helper: { key: string; agent: AgentId; session: string | null; log: string | null; model: string | null; effort: string | null; agentName?: string | null; efforts?: string[] | null } | null =
    !isSub && !ext ? (terminal as any)?.helper ?? null : null;
  // The Claude Code agent it runs as (`claude --agent`), if any.
  const runsAs = can(helper?.agent, "hasAgents") ? helper!.agentName ?? null : null;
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
      .catch((e) => { if (alive) { setLocateError(plainError(e)); timer = setTimeout(look, 5000); } });
    setWaitingForLog(false);
    look();
    return () => { alive = false; clearTimeout(timer); };
  }, [target.address, pid, isSub, Boolean(helper), helperLog]);

  const followId = isSub ? `sub:${target.address}:${target.id}` : ext ? `ext:${target.address}` : `session:${target.address}`;
  // Which agent this is (a sub-agent's conversation is its session's agent's).
  const agent: AgentId = agentId(ext ? ext.agent : agentOf(terminal));
  const { short, label: agentLabel } = agentNamed(agent);
  // Who you're talking to: the agent of its own it runs as, else the agent's short name.
  const agentName = runsAs ?? short;
  // Named from its header: with the agent's /rename, or (in Sheepy's chat) through its protocol.
  // Not a session its agent can't rename, though it renames others (Kiro's
  // v2 engine's): its title says why.
  const cantRename = isSub || ext ? null : whyNot(agent, file, "rename");
  const renamable = !isSub && !ext && !cantRename && (can(agent, "renameByCommand") || (Boolean(helper) && can(agent, "renamesInChat")));
  const { transcript, version, loading, error, truncated, from: loadedFrom, earlier, loadEarlier } = useTranscript(followId, machine, file, isSub, agent, forkOf?.parent ?? null);
  const entries: Entry[] = useMemo(() => (transcript?.entries ?? []).slice(), [transcript, version]);

  // The session's sub-agents, to link each Task call to its own transcript.
  const [subagents, setSubagents] = useState<SubAgent[]>([]);
  useEffect(() => {
    if (isSub || !file || !can(agent, "subAgentLogs")) return;
    core.subagents(machine, file).then(setSubagents).catch(() => {});
  }, [file, isSub, machine, agent, Math.floor(version / 20)]);
  const openSub = useCallback((s: SubAgent) => {
    onOpenSubagent({ kind: "subagent", address: target.address, id: s.id, file: s.file, title: subagentRow(s).title, parentTitle: target.title });
  }, [target.address, target.title]);

  const list = useRef<VirtuosoHandle>(null);
  // Entering a conversation: at its latest message. Rows are measured as they
  // draw, so the end moves for a moment; go there again once it has settled.
  // Once the person scrolls or goes somewhere, the going again stops: it
  // would take them back to the end.
  const landedFor = useRef<string | null>(null);
  const settling = useRef<number[]>([]);
  const stopSettling = useCallback(() => { settling.current.forEach((t) => clearTimeout(t)); settling.current = []; }, []);
  useEffect(() => {
    if (loading || !entries.length || landedFor.current === file) return;
    landedFor.current = file;
    stopSettling();
    const end = () => list.current?.scrollToIndex({ index: "LAST", align: "end" });
    // Not cleared when more lines arrive meanwhile (that reruns this effect);
    // after the chat closes, list.current is null and they do nothing.
    settling.current = [50, 250, 700].map((ms) => window.setTimeout(end, ms));
  }, [loading, entries.length, file, stopSettling]);
  const [atBottom, setAtBottom] = useState(true);
  // The outline: the person's prompts, and the one the view is reading
  // (readingOf: the last at the end; else the first in the view's upper half;
  // else the one the message at its top answers).
  const outline = useMemo(() => outlineOf(entries), [entries]);
  const [reading, setReading] = useState(0);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const scrollerRef = useCallback((el: HTMLElement | Window | null) => setScroller(el instanceof HTMLElement ? el : null), []);
  useEffect(() => {
    if (!scroller) return;
    let frame = 0;
    const find = () => {
      frame = 0;
      const top = scroller.getBoundingClientRect().top;
      const rows = [...scroller.querySelectorAll<HTMLElement>(".entry[data-index]")].map((el) => {
        const r = el.getBoundingClientRect();
        return { index: Number(el.dataset.index), top: r.top - top, bottom: r.bottom - top };
      });
      const { scrollTop, scrollHeight, clientHeight } = scroller;
      const atEnd = scrollHeight > clientHeight + 1 && scrollTop + clientHeight >= scrollHeight - 4;
      setReading(readingOf(outline, rows, clientHeight, atEnd));
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(find); };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    // The person scrolling themselves (not the list settling): stop going to the end.
    const moved = ["wheel", "touchmove", "keydown", "pointerdown"];
    moved.forEach((ev) => scroller.addEventListener(ev, stopSettling, { passive: true }));
    onScroll();
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      moved.forEach((ev) => scroller.removeEventListener(ev, stopSettling));
      cancelAnimationFrame(frame);
    };
  }, [scroller, entries.length, outline, stopSettling]);
  // Going to a prompt from the outline: a smooth scroll when it's near; else
  // the conversation fades out, goes there, and fades back in. Either way
  // the prompt glows a moment where it lands.
  const [landed, setLanded] = useState<number | null>(null);
  const [fading, setFading] = useState(false);
  const jumpTo = useCallback((index: number) => {
    stopSettling();
    const el = scroller?.querySelector<HTMLElement>(`.entry[data-index="${index}"]`);
    const distance = el && scroller ? el.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null;
    const land = () => {
      setLanded(index);
      window.setTimeout(() => setLanded((l) => (l === index ? null : l)), 1600);
    };
    if (jumpKind(distance, scroller?.clientHeight ?? 0) === "glide") {
      list.current?.scrollToIndex({ index, align: "start", behavior: "smooth", offset: -12 });
      land();
      return;
    }
    setFading(true);
    window.setTimeout(() => {
      list.current?.scrollToIndex({ index, align: "start", behavior: "auto", offset: -12 });
      // Back in once it's drawn there.
      requestAnimationFrame(() => requestAnimationFrame(() => { setFading(false); land(); }));
    }, 140);
  }, [scroller, stopSettling]);
  const status = terminal ? statusOf(terminal) : "idle";
  // What it's doing and how full its context is come from its helper
  // (lib/doing.js); a terminal's session has its log's context only. The
  // badges' view of it is below (badgeView).
  const doing = helper ? helped.doing : null;
  const usage = doing?.context ?? transcript?.context ?? null;
  // The background tasks' popover: which badge opened it, and the element
  // it's anchored to (the badge, or the "+N" button it's folded into).
  const [tasksAt, setTasksAt] = useState<{ id: string; el: HTMLElement } | null>(null);
  const tasksWas = useRef<HTMLElement | null>(null);
  if (tasksAt) tasksWas.current = tasksAt.el;
  useEffect(() => { setTasksAt(null); }, [target.address]);
  const title = isSub ? target.title : (transcript?.title ?? target.title);

  // Find in the conversation (⌘F): every entry with all the words; Enter goes
  // to the previous (older) match, Shift+Enter to the next.
  const hint = { back: useShortcutHint("back"), forward: useShortcutHint("forward"), find: useShortcutHint("find"), shell: useShortcutHint("shell") };
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(-1);
  const findBox = useRef<HTMLInputElement>(null);
  const hits: number[] = useMemo(() => (finding ? findEntries(entries, query) : []), [finding, query, entries]);
  const words: string[] = useMemo(() => (finding ? queryWords(query) : []), [finding, query]);
  useEffect(() => { if (!jump) setHit(-1); }, [query]);
  useEffect(() => {
    // From the shortcuts (lib/keys.js) and the command palette.
    const find = () => { setFinding(true); setTimeout(() => findBox.current?.select(), 0); };
    const next = () => go(-1);
    const previous = () => go(1);
    window.addEventListener("sheepy:find", find);
    window.addEventListener("sheepy:find-next", next);
    window.addEventListener("sheepy:find-previous", previous);
    return () => {
      window.removeEventListener("sheepy:find", find);
      window.removeEventListener("sheepy:find-next", next);
      window.removeEventListener("sheepy:find-previous", previous);
    };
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
  const queued = queuedView(pending, entries, transcript?.queue ?? [], busy, helper ? helped.queue : []);
  useEffect(() => { setPending((p) => { const keep = stillPending(p, transcript?.entries ?? [], Date.now(), busy); return keep.length === p.length ? p : keep; }); }, [version, busy]);
  // Comments published in the viewer are messages to this session too: shown
  // as queued here, like the message box's (App's tellSession sends them).
  useEffect(() => {
    const sent = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d?.address !== target.address || typeof d.text !== "string") return;
      setPending((p) => [...p, { id: `${Date.now()}`, text: d.text, at: Date.now(), working: busy }]);
    };
    window.addEventListener("sheepy:sent", sent);
    return () => window.removeEventListener("sheepy:sent", sent);
  }, [target.address, busy]);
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
  // Forking: a new session with this conversation, so far or up to a
  // message (transcript.forkPoint); this one goes on as it was. From a
  // message of the person's, that message waits in the fork's message box.
  // Not before the session's first message (decision 6): until then there's
  // no conversation to fork. Claude Code writes no log before it; Codex's
  // log can be there already, with nothing in it once it's read.
  const [forking, setForking] = useState(false);
  const forkable = !isSub && !ext && Boolean(terminal);
  const begun = Boolean(file) && (loading || entries.length > 0);
  // A session its agent can't fork, though it forks others (Kiro's v2 engine's).
  const cantFork = forkable ? whyNot(agent, file, "fork") : null;
  const canFork = forkable && begun && !cantFork;
  // Why Fork is dimmed: its agent can't fork it, no first message yet, or its
  // log couldn't be read (then there may be one: it's not known).
  const forkNot = cantFork ?? (!file || entries.length > 0 || loading || !error ? FORK_FIRST : `Its conversation couldn't be read, so it can't be forked: ${error}`);
  const doFork = async (from: { at: string | null; draft: string | null } | null = null) => {
    if (!canFork || !file || forking) {
      if (!canFork) setRenameError(isSub ? "Fork the session itself, not one of its sub-agents." : forkable ? forkNot : "Only a running session in Sheepy can be forked.");
      return;
    }
    setForking(true);
    setRenameError(null);
    try {
      // A name of its own, a random one no session has: not its parent's.
      // The sidebar's Forked tag and its place under its parent say whose.
      const name = randomName(names);
      const at = from ? from.at : transcript?.latestPoint() ?? null;
      const address = await core.forkSession(target.address, file, name, at);
      if (from?.draft) localStorage.setItem(`draft:${address}`, from.draft);
      core.refreshNow().catch(() => {});
      onOpenSubagent({ kind: "session", address, title: name });
    } catch (e) { setRenameError(plainError(e)); } finally { setForking(false); }
  };
  const forkFrom = (i: number) => {
    const p = canFork && !forking ? transcript?.forkPoint(i) : null;
    return p ? () => doFork(p) : undefined;
  };
  // Where this fork begins in its conversation: after the entries through its
  // point; at the top when the point isn't in what's shown.
  // Where it was forked: after its point; else where its own log begins
  // (its parent's earlier conversation above, when that's loaded).
  const forkedAt = forkOf ? (forkOf.at != null && transcript?.ends?.[forkOf.at] != null ? transcript.ends[forkOf.at] : transcript?.ownFrom?.() ?? 0) : null;
  const [openingParent, setOpeningParent] = useState(false);
  const openParent = onOpenParent && !openingParent ? () => {
    setOpeningParent(true);
    onOpenParent().catch((e) => setRenameError(`Couldn't open the conversation this was forked from: ${plainError(e)}`)).finally(() => setOpeningParent(false));
  } : undefined;
  const forkedFrom = forkOf ? <ForkedFrom title={openingParent ? `${forkOf.title ?? "the original conversation"} (opening…)` : forkOf.title} onOpen={openParent} /> : null;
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
    if (!can(agent, "locksConversation") || isSub || ext || !terminal) { setLocked(false); return; }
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
      if (endOther && otherCopy) await core.endOutside(machine, otherCopy.pid, otherCopy.agent, otherCopy.session);
      await core.keys(target.address, ["r"]);
      setTimeout(() => core.screen(target.address, 0).then((scr) => setLocked(lockedElsewhere(scr))).catch(() => {}), 1500);
    } catch (e) { setRenameError(plainError(e)); } finally { setUnlocking(null); }
  };

  // ⌘K's commands for the open Claude Code session (its output style).
  useEffect(() => {
    const run = (e: Event) => {
      const text = (e as CustomEvent<string>).detail;
      if (isSub || ext || !can(agent, "outputStyles") || typeof text !== "string") return;
      (helper ? tell({ c: "send", text }) : core.send(target.address, text)).catch((err) => setRenameError(plainError(String(err).replace(/^blocked: /, ""))));
    };
    window.addEventListener("sheepy:session-command", run);
    return () => window.removeEventListener("sheepy:session-command", run);
  }, [target.address, isSub, ext, agent]);

  // Moving the session between its terminal and Sheepy's chat: from ⌘K
  // (rarely wanted, so not a button beside the Chat | Terminal switch).
  useEffect(() => {
    const toChat = () => {
      if (helper) setRenameError("This session is already in Sheepy's chat.");
      else if (isSub || ext || !file || !pid || !thisSession) setRenameError("Only a session running in its terminal here can move to Sheepy's chat.");
      else if (moving === null) moveToChat();
    };
    const toTerminal = () => {
      if (!helper) setRenameError(isSub || ext ? "Only a session in Sheepy's chat can move to a terminal." : "This session is already in its terminal: Terminal shows it.");
      else if (moving === null) moveToTerminal();
    };
    window.addEventListener("sheepy:move-to-chat", toChat);
    window.addEventListener("sheepy:move-to-terminal", toTerminal);
    return () => { window.removeEventListener("sheepy:move-to-chat", toChat); window.removeEventListener("sheepy:move-to-terminal", toTerminal); };
  });
  // ⌘K's restart and fork reach this render's handlers, not an earlier one's
  // (an event can come between a render and its effects).
  const latest = useRef({ askRestart, doFork });
  latest.current = { askRestart, doFork };
  useEffect(() => {
    const restart = () => latest.current.askRestart();
    const fork = () => latest.current.doFork();
    window.addEventListener("sheepy:restart-session", restart);
    window.addEventListener("sheepy:fork-session", fork);
    return () => { window.removeEventListener("sheepy:restart-session", restart); window.removeEventListener("sheepy:fork-session", fork); };
  }, []);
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
  // Stop the agent, as the message box's stop button does: from a badge saying it may be stuck.
  const stopAgent = () => { (helper ? tell({ c: "interrupt" }) : core.interrupt(target.address)).catch((e) => setRenameError(plainError(e))); };
  // What a badge's button does, by its `action` (lib/badges.ts BadgeSpec),
  // given the badge pressed: the background tasks' popover, Stop for an
  // agent that may be stuck, the model and effort picker and the list to
  // switch to another agent of its own, those three above the badge
  // (pressed again, they close).
  const badgeActions: Record<string, (spec: BadgeSpec, badge: HTMLElement) => void> = {
    tasks: (spec, el) => setTasksAt((was) => (was ? null : { id: spec.id, el })),
    stop: stopAgent,
    "pick-model": (_spec, badge) => {
      if (picking && pickFrom && pickFrom === badge) { setPicking(null); return; }
      openPicker("model", badge);
    },
    "switch-agent": (_spec, badge) => {
      if (switchOpen) { setSwitchOpen(false); return; }
      openSwitch(badge);
    },
  };
  // As the row refits (a badge folds into "+N" or comes back out), the
  // tasks' popover follows it to where it is now; it closes once the badge is gone.
  useLayoutEffect(() => {
    if (!tasksAt) return;
    const el = badgeAnchor(dock.current, tasksAt.id);
    if (el !== tasksAt.el) setTasksAt(el ? { id: tasksAt.id, el } : null);
  });
  // Send what waits at once (lib/doing.js waitingWhy): Claude Code takes it as
  // the step that runs is stopped; Codex's helper steers it into the turn.
  const sendNow = helper ? () => { tell(can(agent, "steersTurn") ? { c: "steer" } : { c: "interrupt" }).catch((e) => setRenameError(plainError(e))); } : undefined;
  const rename = async () => {
    const name = newName.replace(/\s+/g, " ").trim();
    setRenaming(false);
    if (!name || name === title) return;
    if (status === "blocked") return setRenameError("The agent is waiting for an answer; rename the session once it has one.");
    try {
      if (helper && can(agent, "renamesInChat")) await tell({ c: "rename", name });
      else if (helper) await tell({ c: "send", text: `/rename ${name}` });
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
  // A shell Sheepy left has no conversation of its own: only its screen.
  const leftShell = canTerminal && isLeftShell(terminal);
  const showTerminal = canTerminal && (termView || leftShell);
  // What's typed and not sent in a Claude Code session's terminal, noted
  // over the message box on going back to the chat (draftMirror.ts). An
  // ended session or a left shell has no agent in front, so nothing is read.
  const mirror = useDraftMirror({ address: target.address, terminal, entries, own: !isSub && !ext });
  // The message box floats over the conversation's bottom: its height (as
  // --dock-h on the chat) is the room left under the last message.
  const chatEl = useRef<HTMLDivElement>(null);
  // Narrow (beside the file panel, or a small window): the header's words
  // give way to icons and the message box's to shorter ones.
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = chatEl.current;
    if (!el) return;
    const look = () => setNarrow(isNarrow(el.getBoundingClientRect().width));
    look();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(look);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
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
  // The badge the picker opened from, which it floats above; null for one typed (/model, /effort).
  const [pickFrom, setPickFrom] = useState<HTMLElement | null>(null);
  // /mcp: its MCP servers, asked for each time the card opens.
  // The helper asks on its own when the session starts, so the last list
  // shows at once; it's asked again, and says so, while the answer comes.
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpAsking, setMcpAsking] = useState(false);
  useEffect(() => { setMcpAsking(false); }, [helped.mcp, helped.error]);
  // A helper started before Sheepy had /mcp doesn't know it: say so, and how
  // to get one that does (Sheepy moves an idle session onto it by itself).
  const mcpError = helped.mcp?.error
    ?? (/unknown command 'mcp/.test(helped.error ?? "") ? "This session's helper is older than this Sheepy, so it can't list MCP servers. Restart the session to move it to the new one." : null);
  const askMcp = () => { setMcpAsking(true); tell({ c: "mcp" }).catch((e) => { setMcpAsking(false); setRenameError(plainError(e)); }); };
  useEffect(() => { setStatusOpen(false); setPicking(null); setMcpOpen(false); }, [target.address]);
  // The model and effort, changed through the helper (both live).
  const applyModel = async (c: { model?: string; effort?: string }) => {
    if (c.model) await tell({ c: "model", model: c.model });
    else if (can(agent, "effortByCommand")) await tell({ c: "send", text: `/effort ${c.effort}` });
    else await tell({ c: "effort", effort: c.effort });
    onModelChanged(c);
  };
  // A helper older than 11 says nothing of its model's efforts, and answers
  // an effort for a model without one with this error: that's no error, but
  // the same as its session saying the model has none.
  const oldNoEffort = /doesn't let its effort be changed here/.test(helped.error ?? "");
  // Its model has no effort setting, as its session says: none is shown or offered.
  const noEffort = (Array.isArray(helper?.efforts) && helper!.efforts!.length === 0) || oldNoEffort;
  const shown = helper && !model.model ? { model: helper.model, effort: helper.effort } : { model: model.id ?? model.model, effort: model.effort };
  const shownNow = noEffort ? { ...shown, effort: null } : shown;
  // The model and effort picker: /model and /effort without a value, and
  // the model's badge (pick-model), above which it floats (`from`). Typed,
  // it floats above the model's badge too (or the "+N" it's folded into),
  // over the badges and the message box, never between them; inline only
  // when there's no badge row to rise from.
  const openPicker = (what: "model" | "effort", from: HTMLElement | null = null) => {
    setStatusOpen(false);
    setPickFrom(from ?? badgeAnchor(dock.current, "model"));
    setPicking(what);
  };
  // The slash commands this session offers (lib/slash.js): in Sheepy's chat,
  // Sheepy's own and those the helper says the agent takes there.
  const said = helper ? helped.commands : null;
  const slashCommands = useMemo(() => commandsFor(agent, { chat: Boolean(helper), said }), [agent, Boolean(helper), said]);
  // How each command Sheepy runs in its chat runs (its registry's `chat`):
  // true when done, what to say when it can't be, false to send it as typed.
  const runs: Record<string, (arg: string, name: string, pick?: "model" | "effort") => boolean | string> = {
    pick: (arg, _name, what = "model") => {
      if (!hasModelMenu(agent)) return false;
      // An effort for a model without one: the picker, which says why there's none.
      if (!arg || (what === "effort" && noEffort)) { openPicker(what); return true; }
      if (what === "model" && !validModel(arg)) return `“${arg}” isn't a model's id.`;
      applyModel(what === "model" ? { model: arg } : { effort: arg }).catch((e) => setRenameError(plainError(e)));
      return true;
    },
    status: () => { setSwitchOpen(false); setStatusOpen(true); return true; },
    // /agent: the list to switch from; /agent <name> or none, that one.
    switch: (arg, name) => {
      const to = canSwitch ? agentCommand(arg ? `/${name} ${arg}` : `/${name}`) : null;
      if (!to) return false;
      if ("error" in to) setRenameError(to.error ?? null);
      else if ("open" in to) openSwitch();
      else askSwitch(to.to ?? null);
      return true;
    },
    mcp: () => { setMcpOpen(true); askMcp(); return true; },
    settings: (arg) => {
      if (arg || !can(agent, "settingsFile")) return false;
      window.dispatchEvent(new Event("sheepy:agent-settings"));
      return true;
    },
    terminal: (_arg, name) => onlyInTerminal(agent, name),
  };
  const localCommand = (text: string) => {
    const typed = parseSlash(text);
    const cmd = typed && commandNamed(agent, typed.name, said);
    const run = cmd && runs[cmd.chat ?? "agent"];
    return run ? run(typed.arg, cmd.name, cmd.pick) : false;
  };
  const group = (terminal as any)?.labels?.["sheepy.group"] || null;
  const cwdHere = terminal?.foreground?.cwd ?? (terminal as any)?.cwd ?? "";
  // Switching to another of Claude Code's agents (src-tauri/src/lib.rs
  // `switch_to`): a fresh conversation as it, given this one so far; this
  // one is archived. Not a resume as the new agent, which would keep this
  // one's system prompt. From the header (its pill, or Choose an agent…)
  // and /agent. Only while it's idle; asked while it's busy, it switches
  // once it's finished, if the person says so.
  const canSwitch = Boolean(helper) && can(agent, "hasAgents");
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switching, setSwitching] = useState<{ to: string | null } | null>(null);
  const [switchLater, setSwitchLater] = useState<{ to: string | null } | null>(null);
  const [confirmSwitch, setConfirmSwitch] = useState<ConfirmRequest | null>(null);
  const switchAnchor = useRef<HTMLButtonElement>(null);
  // The badge the list opened from, which it floats above; null for the header's.
  const [switchFrom, setSwitchFrom] = useState<HTMLElement | null>(null);
  const busyToSwitch = status === "working" || status === "blocked" || (helper as any)?.queued > 0 || ((helper as any)?.background?.length ?? 0) > 0;
  useEffect(() => { setSwitchOpen(false); setSwitchLater(null); setConfirmSwitch(null); }, [target.address]);
  const doSwitch = async (to: string | null) => {
    if (!helper || switching) return;
    setSwitching({ to });
    setRenameError(null);
    try {
      const address = await core.switchAgent(target.address, helper.key, to);
      core.refreshNow().catch(() => {});
      onOpenSubagent({ kind: "session", address, title });
    } catch (e) { setRenameError(plainError(e)); } finally { setSwitching(null); }
  };
  // From the header (`from` null) or a badge, which the list then floats above.
  const openSwitch = (from: HTMLElement | null = null) => { if (canSwitch && !switching) { setStatusOpen(false); setSwitchFrom(from); setSwitchOpen(true); } };
  // The badges above the message box (lib/badges.ts): one row, from every
  // provider. The model's opens its picker, where Sheepy's chat has one; the
  // agent of its own it runs as, the list to switch.
  const badgeView: ChatView = useMemo(() => ({ agent, agentName, model: shownNow.model, effort: shownNow.effort, state: status, activity: activityOf(terminal), doing, usage,
    runsAs, efforts: noEffort ? [] : helper?.efforts ?? null, pickModel: Boolean(helper), switchAgent: canSwitch && !switching }),
  [agent, agentName, shownNow.model, shownNow.effort, status, activityOf(terminal), doing, usage?.used, usage?.max, usage?.window, usage?.threshold, usage?.percent,
    runsAs, helper?.efforts, noEffort, Boolean(helper), canSwitch, Boolean(switching)]);
  const askSwitch = (to: string | null) => {
    setSwitchOpen(false);
    if (!canSwitch || switching) return;
    if (to === runsAs) { setRenameError(to ? `It runs as ${to} already.` : "It runs as Claude Code on its own already."); return; }
    const name = runsAsLabel(to);
    if (busyToSwitch) {
      const why = status === "blocked" || (helper as any)?.asks?.length
        ? "It's waiting on your answer, so it can't switch now."
        : status === "working"
          ? "It's working, so it can't switch now: what it's doing would be cut off."
          : "It still has work under way, so it can't switch now.";
      setConfirmSwitch({ title: `Switch to ${name} once it's finished?`, body: `${why} ${switchBody(to)}`, action: "Switch when it's finished", safe: true, run: () => setSwitchLater({ to }) });
      return;
    }
    setConfirmSwitch({ title: `Switch to ${name}?`, body: switchBody(to), action: "Switch", safe: true, run: () => doSwitch(to) });
  };
  // Asked to switch once it's finished: now it has.
  useEffect(() => {
    if (!switchLater || busyToSwitch || switching) return;
    const to = switchLater.to;
    setSwitchLater(null);
    doSwitch(to);
  }, [switchLater, busyToSwitch, switching]);
  // Where the files its agent names are: paths in its messages open beside it.
  const placeFolder = (ext ? ext.cwd : cwdHere) || "";
  // Its address too, so comments on a file opened from here are sent here
  // (not for a session running elsewhere: Sheepy can't message it).
  const placeAddress = ext ? null : target.address;
  // And the folders its agent worked in (cd'd to, read files in), where a
  // relative path it writes may be from when it isn't in the session's.
  const placesNow = useRef<string[]>([]);
  placesNow.current = transcript?.places ?? [];
  const place = useMemo(() => ({ machine, folder: placeFolder, address: placeAddress, places: () => placesNow.current }), [machine, placeFolder, placeAddress]);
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
    <FilePlace.Provider value={place}>
    <div className={`chat ${docked ? "docked" : ""} ${narrow ? "narrow" : ""}`} ref={chatEl} style={viewStyle(view) as React.CSSProperties}>
      <header className="chat-head" data-tauri-drag-region>
        <div className="history-btns" role="group" aria-label="History">
          <button className="head-btn" title={`Back${hint.back}`} aria-label="Back" disabled={!onBack} onClick={onBack}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
          </button>
          <button className="head-btn" title={`Forward${hint.forward}`} aria-label="Forward" disabled={!onForward} onClick={onForward}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m9 18 6-6-6-6" /></svg>
          </button>
        </div>
        {isSub ? (
          <button className="back" onClick={() => onOpenSubagent({ kind: "session", address: target.address, title: target.parentTitle })}>‹ {target.parentTitle}</button>
        ) : <StatusDot status={status} />}
        {renaming ? (
          <input className="rename" autoFocus value={newName} onChange={(e) => setNewName(e.target.value)}
            onBlur={() => setRenaming(false)}
            onKeyDown={(e) => { if (e.key === "Enter") rename(); else if (e.key === "Escape") setRenaming(false); }} />
        ) : (
          <div className={`chat-title ${renamable ? "editable" : ""}`} title={renamable ? "Double-click to rename the session" : cantRename ?? undefined}
            onDoubleClick={() => { if (renamable) { setNewName(title); setRenaming(true); } }}>{title}</div>
        )}
        {runsAs && (
          <button ref={switchAnchor} type="button" className="agent-pill" title={`Runs as Claude Code's ${runsAs} agent: switch to another`} aria-label={`Runs as ${runsAs}: switch to another agent`}
            aria-haspopup="dialog" aria-expanded={switchOpen} disabled={Boolean(switching)}
            onClick={() => (switchOpen ? setSwitchOpen(false) : openSwitch())}>
            <AgentIcon size={12} /><span className="agent-pill-name">{runsAs}</span>
          </button>
        )}
        {/* Where it runs, briefly: the machine and the folder's name; the full path on hover. */}
        {(() => {
          const full = (ext ? ext.cwd : terminal?.foreground?.cwd ?? "") || "";
          const folder = full.split("/").filter(Boolean).pop() ?? "";
          const sub = isSub ? "sub-agent" : [ext ? ext.app ?? "Running elsewhere" : null, machine ?? "this computer", folder].filter(Boolean).join(" · ");
          return <div className="chat-sub" style={{ flex: 1 }} title={full ? full.replace(/^\/(local\/)?home\/[^/]+/, "~") : undefined}>{sub}</div>;
        })()}
        {canSwitch && !runsAs && (
          <button ref={switchAnchor} type="button" className={`head-btn agent-choose ${switchOpen ? "on" : ""}`} title="Choose an agent… (switch this session to one of Claude Code's agents)" aria-label="Choose an agent…"
            aria-haspopup="dialog" aria-expanded={switchOpen} disabled={Boolean(switching)}
            onClick={() => (switchOpen ? setSwitchOpen(false) : openSwitch())}>
            <AgentIcon size={14} />
          </button>
        )}
        {/* From the header's pill, under it; from a badge, a card above the badge. */}
        {switchOpen && canSwitch && !switchFrom && (
          <AgentList anchor={switchAnchor} machine={machine} folder={cwdHere || "~"} place={machine ?? "this computer"} value={runsAs}
            title="Switch to…" align="left" onPick={askSwitch}
            onClose={(back) => { setSwitchOpen(false); if (back) switchAnchor.current?.focus(); }} />
        )}
        {switchOpen && canSwitch && switchFrom && (
          <BadgePopover anchor={switchFrom} label="Switch to…" className="switch-pop" onClose={() => setSwitchOpen(false)}>
            <AgentList inside anchor={{ current: switchFrom }} machine={machine} folder={cwdHere || "~"} place={machine ?? "this computer"} value={runsAs}
              title="Switch to…" onPick={askSwitch}
              onClose={(back) => { setSwitchOpen(false); if (back) switchFrom.focus(); }} />
          </BadgePopover>
        )}
                <button className={`head-btn ${finding ? "on" : ""}`} title={`Find in this conversation${hint.find}`} onClick={() => { setFinding(!finding); setTimeout(() => findBox.current?.focus(), 0); }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        </button>
        {helper && (helper.session ?? helped.session) && (
          <button className="head-btn text" disabled={moving !== null} onClick={() => moveToTerminal()} aria-label={moving ?? "Open in terminal"}
            title={`Carry this conversation on in a terminal of its own (${agentLabel}'s own screen); Sheepy's chat stops running it`}>
            <TerminalIcon size={13} /><span className="label">{moving ?? "Open in terminal"}</span>
          </button>
        )}
        {canTerminal && !leftShell && (
          <div className="view-switch" role="group" aria-label="Show">
            <button className={termView ? "" : "on"} aria-pressed={!termView} onClick={() => { if (termView) mirror.onChatView(); setTermView(false); }} title="The conversation, read from its log">Chat</button>
            <button className={termView ? "on" : ""} aria-pressed={termView} onClick={() => { if (!termView) mirror.onTerminalView(); setTermView(true); }} title="The agent's own screen, live: type into it here">Terminal</button>
          </div>
        )}
        {moving && !helper && !ended && <span className="chat-sub" role="status">{moving}</span>}
        {forkable && (
          <button className="head-btn" aria-label="Fork this session" disabled={forking} aria-disabled={!canFork}
            title={canFork ? "Fork: a new session with this conversation so far; this one goes on as it is. To fork from earlier, use Fork on a message." : forkNot}
            onClick={() => doFork()}>
            <ForkIcon />
          </button>
        )}
        {forking && <span className="chat-sub" role="status">Forking…</span>}
        {!isSub && !ext && file && !helper && (
          <button className="head-btn" title={`Restart this session (${agentLabel} again, same conversation)`} disabled={restarting} onClick={askRestart}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
          </button>
        )}
        <button className={`head-btn ${shell ? "on" : ""}`} title={`Terminal: a shell where this session runs${hint.shell}`} aria-label="Terminal panel" aria-pressed={Boolean(shell)}
          onClick={() => window.dispatchEvent(new Event("sheepy:toggle-shell"))}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="m7 9 3 3-3 3M13 15h4" /></svg>
        </button>
        <ViewMenu view={view} setView={setView} />
      </header>
      <Confirm request={confirmRestart} onClose={() => setConfirmRestart(null)} />
      <Confirm request={confirmSwitch} onClose={() => setConfirmSwitch(null)} />
      {restarting && <div className="banner info">Restarting the session…</div>}
      {ended && (
        <div className="banner info ended-bar" role="status">
          <span>This session isn't running any more{ended.why && ended.state !== "open" ? ` (${ended.why})` : ""}. Its conversation is kept.</span>
          <button className="primary" disabled={moving !== null} onClick={async () => {
            setMoving("Resuming…");
            try {
              const address = await core.resume(ended.machine, ended.cwd ?? "", ended.session, ended.title ?? undefined, ended.agent);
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
          {agentLabel} has this conversation locked to another copy that's still running{otherCopy?.app ? ` (in ${otherCopy.app})` : ""}. What's sent from here waits until that copy ends.{" "}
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
      {showTerminal ? <TerminalView address={target.address} onStarted={mirror.onTerminalStarted} onTyped={mirror.onTyped} /> : (<div className={`conversation ${fading ? "fading" : ""}`} ref={conv}>
        {!isSub && !ext && <QuoteLayer root={conv} onAdd={notes.add} />}
        {(locateError || error || renameError) && <div className="banner">{error ?? locateError ?? renameError}</div>}
        {switching && <div className="banner switch-note" role="status">Switching to {runsAsLabel(switching.to)}…</div>}
        {switchLater && !switching && (
          <div className="banner switch-note" role="status">
            Switches to {runsAsLabel(switchLater.to)} once it's finished. <button type="button" className="link" onClick={() => setSwitchLater(null)}>Don't switch</button>
          </div>
        )}
        {loading && file && <div className="hint center">Loading…</div>}
        {!file && !isSub && (
          <div className="new-chat">
            {waitingForLog || !pid ? (
              <>
                <div className="new-chat-title">New conversation</div>
                <div className="hint center">Send a message to start. It shows here as soon as {agentLabel} writes it.</div>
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
          scrollerRef={scrollerRef}
          atBottomThreshold={80}
          // Drawn well ahead, above most: a fast scroll up (WebKit scrolls
          // ahead of what's drawn) doesn't come to blank space.
          increaseViewportBy={{ top: 3000, bottom: 800 }}
          minOverscanItemCount={{ top: 12, bottom: 4 }}
          defaultItemHeight={120}
          components={LIST_PARTS}
          context={{
            header: (<>
              {truncated ? (
                <div className="hint center">
                  <button className="link" disabled={earlier} onClick={() => loadEarlier()}>{earlier ? "Loading earlier messages…" : "Load earlier messages"}</button>
                </div>
              ) : <div style={{ height: 12 }} />}
              {/* From the conversation's start: the agent it runs as. */}
              {runsAs && !truncated && !transcript?.handoff && <div className="note runs-as-note">Running as Claude Code's <b>{runsAs}</b> agent</div>}
              {forkedAt === 0 && forkedFrom}
            </>),
            footer: (
              <div className="queued-list">
                {forkedAt != null && forkedAt > 0 && forkedAt >= entries.length && forkedFrom}
                {queued.map((m: any) => (
                  <div key={m.id} className="entry">
                    <div className="msg-row mine">
                      <div className={`bubble queued ${m.state}`}>
                        {(() => {
                          const { text, paths } = savedImages(m.text);
                          return <>{text && <Markdown text={text} typed />}{paths.map((p: string) => <SavedImage key={p} machine={machine} path={p} />)}</>;
                        })()}
                        <div className="queued-tag">
                          {m.state === "queued" ? queuedTag(m.text, agentName) : "Sending…"}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                {status === "working" && queued.some((m: any) => m.state === "queued") && (
                  <div className="entry"><WaitingWhy doing={doing} agent={agent} agentName={agentName} onSendNow={sendNow} onStop={stopAgent} notice={helper ? helped.notice?.text : null} /></div>
                )}
                <div className="dock-space" />
              </div>
            ),
          }}
          itemContent={(i, e) => (
            <div className={`entry ${hit >= 0 && hits[hit] === i ? "found" : ""} ${landed === i ? "landed" : ""}`} data-index={i}>
              {forkedAt != null && forkedAt > 0 && forkedAt === i && forkedFrom}
              <EntryView e={e} machine={machine} subagents={subagents} onOpenSubagent={openSub} words={!highlighting && hits.includes(i) ? words : undefined} onFork={forkFrom(i)} />
            </div>
          )}
          computeItemKey={(_, e) => e.key}
        />}
        {!loading && <Outline items={outline} current={Math.min(reading, outline.length - 1)} onJump={jumpTo} />}
        {!atBottom && (
          <button className="to-latest" onClick={() => list.current?.scrollToIndex({ index: entries.length - 1, behavior: "smooth", align: "end" })}>↓ Latest</button>
        )}
      </div>)}
      {docked && terminal && (
        <div className="dock" ref={dock}>
          <ChatBadges view={badgeView} onAction={(action, spec, el) => badgeActions[action]?.(spec, el)} />
          {tasksWas.current && (
            <BadgePopover open={tasksAt != null} anchor={tasksAt?.el ?? tasksWas.current} label="Background tasks" className="tasks-pop"
              onClose={() => setTasksAt(null)}>
              <BackgroundTasks tasks={doing?.tasks ?? []} agentName={agentName} />
            </BadgePopover>
          )}
          {helper ? (helped.asks[0] && <AskCard key={String(helped.asks[0].id)} ask={helped.asks[0]} agentName={agentName}
            onAnswer={(a) => tell({ c: "answer", ...a })} />)
            : (status === "blocked" || menuOpen) && <QuestionCard address={target.address} transcript={transcript} version={version}
            machine={machine} session={can(agent, "filesAsks") ? thisSession : null}
            watch={status !== "blocked"} onGone={() => setMenuOpen(false)} />}
          {helper && helped.error && !oldNoEffort && <div className="banner" role="alert">{helped.error}</div>}
          {helper && picking && <PickCard what={picking} agent={agent} machine={machine} current={shownNow} efforts={noEffort ? [] : helper?.efforts ?? null}
            anchor={pickFrom} onPick={applyModel} onClose={() => setPicking(null)} />}
          {helper && statusOpen && <StatusCard onClose={() => setStatusOpen(false)} rows={[
            ["Session", title], ["Session ID", helper.session ?? helped.session], ["Model", model.model ?? helper.model], ["Effort", noEffort ? null : model.effort ?? helper.effort],
            ["Runs as", runsAs],
            ["Permissions", transcript?.mode ?? null], ["Folder", cwdHere], ["Machine", machine ?? "This computer"],
            ["Context", contextText(usage && { used: usage.used, window: (usage as any).max ?? (usage as any).window, percent: (usage as any).percent })], ["Agent", agentLabel],
          ]} />}
          {helper && mcpOpen && <McpCard agent={agent} servers={helped.mcp?.servers ?? null} error={mcpError} refreshing={mcpAsking}
            onRefresh={askMcp}
            onReconnect={(name) => tell({ c: "mcp_reconnect", name }).catch((e) => setRenameError(plainError(e)))}
            onClose={() => setMcpOpen(false)} />}
          <AnnotationTray {...notes} />
          <Composer agent={agent} agentName={agentName} address={target.address} narrow={narrow} note={mirror.note} onDismissNote={mirror.dismiss}
            sendVia={helper ? (text, images) => tell(images.length ? { c: "send", text, images } : { c: "send", text }) : undefined}
            stopVia={helper ? () => tell({ c: "interrupt" }) : undefined}
            commands={slashCommands}
            local={helper ? localCommand : undefined} working={status === "working"} blocked={status === "blocked"} annos={notes.annos} onSentAnnos={notes.clear}
            onSent={(text, busy) => {
              // Sent through the terminal's input, with whatever was unsent there.
              mirror.onSent();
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
                try { await core.endOutside(machine, ext.pid, ext.agent, ext.session); core.refreshNow().catch(() => {}); }
                catch (e) { setTakeError(plainError(e)); } finally { setContinuing(false); }
              },
            })}>{continuing ? "Ending…" : "End this copy"}</button>
          ) : <button className="primary" disabled={continuing || Boolean(notYet(extNow))} title={notYet(extNow) ?? undefined} onClick={() => setConfirmTake({
            title: `Move “${title}” to the chat?`,
            body: `Sheepy readies its chat here first, while it runs in ${ext.app ?? "the app it runs in"}. Then it ends it there (anything unsent there is lost) and resumes the same conversation in the chat, in ${ext.cwd || "its folder"}. If anything fails before it ends, it goes on running there.`,
            action: "Move to chat",
            run: async () => {
              setContinuing(true);
              setTakeError(null);
              try {
                const address = await core.takeOver(machine, ext.pid, ext.agent, ext.session, ext.cwd, title);
                core.refreshNow().catch(() => {});
                onOpenSubagent({ kind: "session", address, title, resumed: true });
              } catch (e) { setTakeError(plainError(e)); } finally { setContinuing(false); }
            },
          })}>{continuing ? "Moving…" : "Move to chat"}</button>}
          {!ext.duplicate && !continuing && notYet(extNow) && <span className="hint">{notYet(extNow)}</span>}
          {takeError && <span className="banner">{takeError}</span>}
          <Confirm request={confirmTake} onClose={() => setConfirmTake(null)} />
        </div>
      )}
    </div>
    </FilePlace.Provider>
  );
}
