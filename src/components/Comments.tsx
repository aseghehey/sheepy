import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { core } from "../lib/core";
import { plainError } from "../lib/errors.js";
import { pollMs } from "../lib/artifacts.js";
import {
  agentMessage, ago, authorName, commentsName, commentsPath, foldThreads, initials, parseComments, parseDrafts,
  publishRecords, stateRecord,
} from "../lib/comments.js";
import { anchorAll, describe, headingAt, locate, stackCards } from "../lib/anchor.js";
import { canHighlight } from "./findHighlights";
import { lastRect, offsetAt, rangeOf, rectOf, textIndex, type Place, type TextIndex } from "./textIndex";
import { Markdown } from "./Markdown";
import { CheckIcon, CommentIcon } from "./icons";

// Comments on the file shown in the viewer, discussed with the agent, as a
// shared document's are: select text, comment on it, publish, and the
// session the file was opened from is told (the agent answers in the
// thread). The threads are a JSONL file on the document's machine
// (lib/comments.js), read every few seconds as the document is; where each
// thread's text is comes from its quote, found again when the document
// changes (lib/anchor.js). Highlights are drawn over the text (CSS Custom
// Highlights), so the document's DOM isn't changed.

export type Comment = { id: string; author: "user" | "agent"; name: string | null; text: string; at: number };
export type Thread = {
  id: string; doc: string | null; quote: string; prefix: string; suffix: string; heading: string | null;
  author: "user" | "agent"; name: string | null; at: number; comments: Comment[]; resolved: boolean;
  resolvedBy: { author: string; name: string | null; at: number } | null; updated: number;
};
export type Draft = {
  id: string; kind: "thread" | "reply"; thread: string | null; quote: string; prefix: string; suffix: string;
  heading: string | null; text: string; at: number;
};
type Pick = { quote: string; prefix: string; suffix: string; heading: string | null; x: number; y: number };

/** Below this width the viewer has no room for a margin: threads are a list in it instead. */
export const MARGIN_MIN = 680;

// The document's text as one string (textIndex.ts), with where its headings
// are: what quotes are found in and highlights drawn from. Not the code
// blocks' Copy buttons, or an image's placeholder while it loads.
type Index = TextIndex & { headings: { at: number; text: string; el: HTMLElement }[] };
const SKIP = "button, .doc-image-missing";
function indexOf(root: HTMLElement): Index {
  const ix: Index = { ...textIndex(root, SKIP), headings: [] };
  ix.headings = [...root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")]
    .map((el) => ({ at: offsetAt(ix, el, 0), text: (el.textContent ?? "").trim(), el }))
    .filter((h) => h.text);
  return ix;
}

const draftsKey = (key: string) => `comments.drafts:${key}`;
function readDrafts(key: string): Draft[] {
  try { return parseDrafts(localStorage.getItem(draftsKey(key))) as Draft[]; } catch { return []; }
}

/**
 * A document's comments: its threads (read from its comments file and
 * looked at again every few seconds), the drafts kept for it, where each
 * is in the text, and what can be done with them. `key`: the viewer's tab;
 * `full`: the document's full path (null until it's been read).
 */
export function useComments({ key, machine, full, text, from, agentName, onTell, wide, body, page, frame }: {
  key: string | null; machine: string | null; full: string | null; text: string | null; from: string | null; agentName: string;
  onTell?: (address: string, text: string) => Promise<void>; wide: boolean;
  body: RefObject<HTMLElement | null>; page: RefObject<HTMLElement | null>; frame: RefObject<HTMLElement | null>;
}) {
  const on = Boolean(key && full && text != null);
  const userName = useUserName();

  // The comments file: its text as last read, and its size and time, so
  // an unchanged one isn't sent again.
  const [file, setFile] = useState<{ key: string | null; text: string; size: number; mtime: number }>({ key: null, text: "", size: -1, mtime: -1 });
  const fileRef = useRef(file);
  fileRef.current = file;
  const reading = useRef(false);
  // Bumped when lines are added here: a read that began before is old news.
  const gen = useRef(0);
  const read = useCallback(async (fresh = false) => {
    if (!key || !full || (reading.current && !fresh)) return;
    reading.current = true;
    const g = gen.current;
    const had = fileRef.current.key === key ? fileRef.current : null;
    const known = !fresh && had && had.size >= 0 ? { size: had.size, mtime: had.mtime } : null;
    try {
      const r = await core.readFile(machine, commentsPath(full), known);
      if (g !== gen.current) return;
      if (r.text != null) setFile({ key, text: r.text, size: r.size, mtime: r.mtime });
      else if (!had) setFile({ key, text: "", size: r.size, mtime: r.mtime });
    } catch (e) {
      if (g !== gen.current) return;
      // None yet: no comments. Anything else: what was read stays.
      if (/no file at/i.test(String(e))) setFile((f) => (f.key === key && f.size === 0 && !f.text ? f : { key, text: "", size: 0, mtime: 0 }));
      else console.warn("couldn't read the comments", e);
    } finally {
      reading.current = false;
    }
  }, [key, full, machine]);
  useEffect(() => {
    if (!on) return;
    read(true);
    const timer = setInterval(() => { if (!document.hidden) read(); }, pollMs(machine));
    return () => clearInterval(timer);
  }, [on, read]);
  const threads = useMemo(() => (file.key === key ? (foldThreads(parseComments(file.text), file.mtime) as Thread[]) : []), [file, key]);

  // Drafts: kept for the document until published or discarded.
  const [drafts, setDraftsNow] = useState<Draft[]>(() => (key ? readDrafts(key) : []));
  const draftsFor = useRef(key);
  useEffect(() => { draftsFor.current = key; setDraftsNow(key ? readDrafts(key) : []); }, [key]);
  const setDrafts = useCallback((change: (d: Draft[]) => Draft[]) => {
    setDraftsNow((d) => {
      const next = change(d);
      const k = draftsFor.current;
      if (k) {
        const kept = next.filter((x) => x.kind === "thread" || x.text.trim());
        if (kept.length) localStorage.setItem(draftsKey(k), JSON.stringify(kept));
        else localStorage.removeItem(draftsKey(k));
      }
      return next;
    });
  }, []);

  // Where each thread and draft is in the text, found again whenever the
  // document is drawn anew (it changed, or an image arrived).
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  // Typing in a draft doesn't move it: only new and gone drafts are placed again.
  const draftIds = drafts.filter((x) => x.kind === "thread").map((x) => x.id).join(" ");
  const index = useRef<Index | null>(null);
  const [places, setPlaces] = useState<{ threads: Record<string, Place>; drafts: Record<string, Place>; v: number }>({ threads: {}, drafts: {}, v: 0 });
  const placesRef = useRef(places);
  placesRef.current = places;
  const anchor = useCallback(() => {
    const el = page.current?.querySelector<HTMLElement>(".doc");
    if (!el) { index.current = null; return; }
    const ix = indexOf(el);
    index.current = ix;
    const was = placesRef.current;
    const t = anchorAll(ix.text, threads, was.threads) as Record<string, Place>;
    const d: Record<string, Place> = {};
    for (const x of draftsRef.current) if (x.kind === "thread") d[x.id] = locate(ix.text, x, was.drafts[x.id]?.start ?? null);
    if (JSON.stringify(t) !== JSON.stringify(was.threads) || JSON.stringify(d) !== JSON.stringify(was.drafts)) {
      setPlaces({ threads: t, drafts: d, v: was.v + 1 });
    } else setPlaces({ ...was, v: was.v + 1 });
  }, [threads, draftIds, page]);
  useLayoutEffect(() => { if (on) anchor(); }, [on, text, anchor]);
  useEffect(() => {
    const el = page.current?.querySelector(".doc");
    if (!on || !el) return;
    let frameId = 0;
    const watch = new MutationObserver(() => { if (!frameId) frameId = requestAnimationFrame(() => { frameId = 0; anchor(); }); });
    watch.observe(el, { childList: true, subtree: true, characterData: true });
    return () => { watch.disconnect(); if (frameId) cancelAnimationFrame(frameId); };
  }, [on, text, anchor]);

  const [focus, setFocus] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  // Shown or not: as the person last chose for this file, else the margin
  // when there's something to show in it (a narrow viewer's list only when asked).
  const [open, setOpen] = useState<boolean | null>(null);
  const isOpen = open ?? (wide && (threads.length > 0 || drafts.length > 0));
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setFocus(null); setNote(null); setOpen(null); }, [key]);

  // The highlights: every open thread's text, the focused one's stronger,
  // drafts' their own.
  useLayoutEffect(() => {
    if (!on || !canHighlight()) return;
    const api = (globalThis as any).CSS.highlights;
    const H = (globalThis as any).Highlight;
    const all: Range[] = [], focused: Range[] = [], draft: Range[] = [];
    for (const t of threads) {
      if (t.resolved) continue;
      const r = rangeOf(index.current, places.threads[t.id] ?? null);
      if (r) (t.id === focus ? focused : all).push(r);
    }
    for (const d of drafts) {
      if (d.kind !== "thread") continue;
      const r = rangeOf(index.current, places.drafts[d.id] ?? null);
      if (r) (d.id === focus ? focused : draft).push(r);
    }
    api.set("sheepy-comment", new H(...all));
    api.set("sheepy-comment-draft", new H(...draft));
    api.set("sheepy-comment-focus", new H(...focused));
    return () => { api.delete("sheepy-comment"); api.delete("sheepy-comment-draft"); api.delete("sheepy-comment-focus"); };
  }, [on, places, threads, drafts, focus]);

  // Selecting text in the document offers "Comment" at the selection's end.
  const [pick, setPick] = useState<Pick | null>(null);
  useEffect(() => {
    if (!on) { setPick(null); return; }
    const look = () => {
      const el = page.current?.querySelector<HTMLElement>(".doc");
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0 || sel.isCollapsed) return setPick(null);
      const r = sel.getRangeAt(0);
      if (!el.contains(r.startContainer) || !el.contains(r.endContainer)) return setPick(null);
      const ix = indexOf(el);
      const d = describe(ix.text, offsetAt(ix, r.startContainer, r.startOffset), offsetAt(ix, r.endContainer, r.endOffset));
      if (!d) return setPick(null);
      const end = lastRect(r);
      const box = frame.current?.getBoundingClientRect() ?? { left: 0, top: 0 };
      setPick({ quote: d.quote, prefix: d.prefix, suffix: d.suffix, heading: headingAt(ix.headings, d.start), x: end.right - box.left, y: end.bottom - box.top });
    };
    const up = () => setTimeout(look, 0);
    const keyup = (e: KeyboardEvent) => { if (e.shiftKey || e.key === "a") look(); };
    const changed = () => { if (window.getSelection()?.isCollapsed !== false) setPick(null); };
    const scrolled = () => setPick(null);
    document.addEventListener("mouseup", up);
    document.addEventListener("keyup", keyup);
    document.addEventListener("selectionchange", changed);
    const scroller = body.current;
    scroller?.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      document.removeEventListener("mouseup", up);
      document.removeEventListener("keyup", keyup);
      document.removeEventListener("selectionchange", changed);
      scroller?.removeEventListener("scroll", scrolled);
    };
  }, [on, key]);

  const startDraft = () => {
    if (!pick) return;
    const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    setDrafts((d) => [...d, { id, kind: "thread", thread: null, quote: pick.quote, prefix: pick.prefix, suffix: pick.suffix, heading: pick.heading, text: "", at: Date.now() }]);
    setPick(null);
    window.getSelection()?.removeAllRanges();
    setFocus(id);
    setOpen(true);
  };
  const editDraft = (id: string, text: string) => setDrafts((d) => d.map((x) => (x.id === id ? { ...x, text } : x)));
  const discard = (id: string) => { setDrafts((d) => d.filter((x) => x.id !== id)); setFocus((f) => (f === id ? null : f)); };
  const replyText = (thread: string) => drafts.find((d) => d.kind === "reply" && d.thread === thread)?.text ?? "";
  const setReply = (thread: string, text: string) => setDrafts((d) => {
    const had = d.find((x) => x.kind === "reply" && x.thread === thread);
    if (had) return text ? d.map((x) => (x === had ? { ...x, text } : x)) : d.filter((x) => x !== had);
    return text ? [...d, { id: `r:${thread}`, kind: "reply", thread, quote: "", prefix: "", suffix: "", heading: null, text, at: Date.now() }] : d;
  });

  // Lines appended: shown at once, then read back from the file.
  const append = async (records: Record<string, unknown>[]) => {
    const path = await core.commentsAppend(machine, commentsName(full!), records);
    gen.current += 1;
    const lines = records.map((r) => JSON.stringify(r)).join("\n");
    setFile((f) => (f.key === key ? { ...f, text: f.text && !f.text.endsWith("\n") ? `${f.text}\n${lines}\n` : `${f.text}${lines}\n`, size: -1, mtime: -1 } : f));
    setTimeout(() => read(true), 0);
    return path;
  };

  // Publishing drafts: their lines added to the comments file, then one
  // message to the session the file was opened from.
  const publish = async (ids: string[]) => {
    if (!full || busy) return;
    const list = drafts.filter((d) => ids.includes(d.id) && d.text.trim());
    if (!list.length) return;
    const { records, items } = publishRecords(list, threads, { doc: full, name: userName, at: Date.now() });
    if (!records.length) return;
    setBusy(true);
    setNote(null);
    try {
      const path = await append(records);
      setDrafts((d) => d.filter((x) => !list.some((y) => y.id === x.id)));
      const made = records.find((r) => r.t === "thread")?.id as string | undefined;
      if (made && list.some((d) => d.id === focus)) setFocus(made);
      if (!from || !onTell) {
        setNote({ text: "Saved. This file wasn't opened from a session Sheepy can message, so no agent was told.", failed: false });
        return;
      }
      try {
        await onTell(from, agentMessage({ doc: full, file: path, items }));
      } catch (e) {
        setNote({ text: `Saved, but ${agentName} wasn't told: ${plainError(String(e).replace(/^blocked: /, ""))}`, failed: true });
      }
    } catch (e) {
      setNote({ text: `Couldn't save the comment: ${plainError(e)}`, failed: true });
    } finally {
      setBusy(false);
    }
  };
  const resolve = async (id: string, resolved: boolean) => {
    if (!full) return;
    try { await append([stateRecord(id, resolved, userName, Date.now())]); }
    catch (e) { setNote({ text: `Couldn't ${resolved ? "resolve" : "reopen"} it: ${plainError(e)}`, failed: true }); }
  };

  // A thread's text, scrolled to (the list's way of showing where it is).
  const scrollTo = (id: string) => {
    const p = placesRef.current.threads[id] ?? placesRef.current.drafts[id] ?? null;
    const r = rangeOf(index.current, p);
    const el = r ? (r.startContainer.parentElement as HTMLElement | null) : null;
    const thread = threads.find((t) => t.id === id);
    const target = el ?? (thread?.heading ? index.current?.headings.find((h) => h.text === thread.heading)?.el ?? null : null);
    target?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  // Clicking highlighted text focuses its thread (the smallest, where they overlap).
  const clickDoc = (e: React.MouseEvent) => {
    if (!on || !window.getSelection()?.isCollapsed || !(e.target as HTMLElement).closest?.(".doc")) return;
    const ix = index.current;
    if (!ix) return;
    const d = document as any;
    const caret = d.caretPositionFromPoint?.(e.clientX, e.clientY);
    const point = caret ? { node: caret.offsetNode, offset: caret.offset } : (() => {
      const r = d.caretRangeFromPoint?.(e.clientX, e.clientY);
      return r ? { node: r.startContainer, offset: r.startOffset } : null;
    })();
    if (!point?.node || !(e.target as HTMLElement).closest(".doc")?.contains(point.node)) return;
    const at = offsetAt(ix, point.node, point.offset);
    const hits = [
      ...threads.filter((t) => !t.resolved || showResolved).map((t) => [t.id, places.threads[t.id]] as const),
      ...drafts.filter((x) => x.kind === "thread").map((x) => [x.id, places.drafts[x.id]] as const),
    ].filter(([, p]) => p && p.start <= at && at < p.end).sort((a, b) => (a[1]!.end - a[1]!.start) - (b[1]!.end - b[1]!.start));
    if (hits.length) { setFocus(hits[0][0]); setOpen(true); }
  };

  const open_ = threads.filter((t) => !t.resolved);
  const resolvedCount = threads.length - open_.length;
  const ready = drafts.filter((d) => d.text.trim());
  return {
    on, threads, drafts, places, focus, setFocus, showResolved, setShowResolved, isOpen, setOpen, note, setNote, busy,
    pick, startDraft, editDraft, discard, replyText, setReply, publish, resolve, scrollTo, clickDoc, index,
    count: open_.length + drafts.filter((d) => d.kind === "thread").length, resolvedCount, ready, userName, agentName,
  };
}
export type Comments = ReturnType<typeof useComments>;

/** The person's name, as their Mac has it; "User" until it's known (or when it isn't). */
function useUserName() {
  const [name, setName] = useState("User");
  useEffect(() => {
    let alive = true;
    core.userName().then((n) => { if (alive && typeof n === "string" && n.trim()) setName(n.trim()); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return name;
}

// The relative times, kept current.
function useNow(every = 30000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), every); return () => clearInterval(t); }, [every]);
  return now;
}

/** The floating "Comment" button at the end of a selection in the document. */
export function CommentButton({ c }: { c: Comments }) {
  if (!c.pick) return null;
  return (
    <button className="c-pick" style={{ left: Math.max(8, c.pick.x - 40), top: c.pick.y + 6 }} title="Comment on this"
      onMouseDown={(e) => e.preventDefault()} onClick={c.startDraft}>
      <CommentIcon size={13} /> Comment
    </button>
  );
}

/** The header's toggle: the comments shown or not, with how many there are. */
export function CommentToggle({ c }: { c: Comments }) {
  return (
    <button className={`head-btn c-toggle ${c.isOpen ? "on" : ""}`} aria-pressed={c.isOpen} aria-label="Comments"
      title={c.isOpen ? "Hide comments" : "Show comments"} onClick={() => c.setOpen(!c.isOpen)}>
      <CommentIcon />
      {c.count > 0 && <span className="c-count">{c.count}</span>}
    </button>
  );
}

// What's shown, in the document's order: drafts and threads (resolved ones
// only when asked), each where its text is; ones about the whole document
// first; stale ones after every one that has a place (by their heading,
// else last), so they never push a card away from its text.
function shownItems(c: Comments) {
  const items: { id: string; draft?: Draft; thread?: Thread; at: number }[] = [];
  const AFTER = 1e12;
  const headingAt = (h: string | null) => AFTER + (c.index.current?.headings.find((x) => x.text === h)?.at ?? AFTER);
  for (const t of c.threads) {
    if (t.resolved && !c.showResolved) continue;
    const p = c.places.threads[t.id];
    items.push({ id: t.id, thread: t, at: !t.quote.trim() ? -1 : p ? p.start : headingAt(t.heading) });
  }
  for (const d of c.drafts) {
    if (d.kind !== "thread") continue;
    const p = c.places.drafts[d.id];
    items.push({ id: d.id, draft: d, at: p ? p.start : headingAt(d.heading) });
  }
  return items.sort((a, b) => a.at - b.at);
}

/**
 * The comments beside the document: each card at the height of its text,
 * nudged so none overlap (the focused one exactly there). Drawn inside the
 * scrolling page, so they scroll with the document.
 */
export function CommentMargin({ c }: { c: Comments }) {
  const margin = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const items = shownItems(c);
  const arrange = useCallback(() => {
    const m = margin.current;
    if (!m) return;
    const base = m.getBoundingClientRect().top;
    const min = (head.current ? head.current.offsetTop + head.current.offsetHeight : 0) + 8;
    const cards = [...m.querySelectorAll<HTMLElement>(".c-card[data-id]")].map((el) => {
      const id = el.dataset.id!;
      const item = items.find((i) => i.id === id);
      const p = item?.draft ? c.places.drafts[id] : c.places.threads[id];
      const heading = item?.thread?.heading ?? item?.draft?.heading ?? null;
      const rect = rectOf(rangeOf(c.index.current, p ?? null))
        ?? c.index.current?.headings.find((h) => h.text === heading)?.el.getBoundingClientRect() ?? null;
      return { id, el, want: rect ? rect.top - base - 6 : min, height: el.offsetHeight };
    });
    const tops = stackCards(cards, c.focus, 10, min);
    let bottom = 0;
    for (const k of cards) {
      k.el.style.top = `${tops[k.id]}px`;
      bottom = Math.max(bottom, tops[k.id] + k.height);
    }
    m.style.minHeight = `${bottom + 24}px`;
  }, [items, c.places, c.focus]);
  useLayoutEffect(arrange);
  // Again when the page or a card changes size (a reply typed, the window resized).
  const again = useRef(arrange);
  again.current = arrange;
  const ids = items.map((i) => i.id).join(" ");
  useEffect(() => {
    const m = margin.current;
    if (!m) return;
    const watch = new ResizeObserver(() => again.current());
    watch.observe(m.parentElement ?? m);
    m.querySelectorAll(".c-card").forEach((el) => watch.observe(el));
    return () => watch.disconnect();
  }, [ids]);
  return (
    <div className="c-margin" ref={margin} role="region" aria-label="Comment threads">
      <div className="c-head" ref={head}>
        <CommentsHead c={c} />
      </div>
      {!items.length && <div className="c-empty">Select text in the document to comment on it.</div>}
      {items.map((i) => <Card key={i.id} c={c} item={i} />)}
    </div>
  );
}

/** The threads as a list, in the viewer under the document, when it's too narrow for a margin. */
export function CommentList({ c }: { c: Comments }) {
  const items = shownItems(c);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!c.focus) return;
    const el = [...(list.current?.querySelectorAll<HTMLElement>("[data-id]") ?? [])].find((x) => x.dataset.id === c.focus);
    el?.scrollIntoView({ block: "nearest" });
  }, [c.focus]);
  return (
    <div className="c-drawer" ref={list} role="region" aria-label="Comment threads">
      <div className="c-head"><CommentsHead c={c} /></div>
      {!items.length && <div className="c-empty">Select text in the document to comment on it.</div>}
      {items.map((i) => <Card key={i.id} c={c} item={i} list />)}
    </div>
  );
}

function CommentsHead({ c }: { c: Comments }) {
  const n = c.threads.filter((t) => !t.resolved).length;
  return (
    <>
      <span className="c-head-title">{n ? `${n} comment${n === 1 ? "" : "s"}` : "Comments"}</span>
      {c.resolvedCount > 0 && (
        <button className={`c-chip ${c.showResolved ? "on" : ""}`} aria-pressed={c.showResolved} onClick={() => c.setShowResolved(!c.showResolved)}>
          Resolved ({c.resolvedCount})
        </button>
      )}
      {c.ready.length > 1 && (
        <button className="c-primary c-publish-all" disabled={c.busy} onClick={() => c.publish(c.ready.map((d) => d.id))}>
          Publish all ({c.ready.length})
        </button>
      )}
      {c.note && (
        <div className={`c-note ${c.note.failed ? "failed" : ""}`} role={c.note.failed ? "alert" : "status"}>
          <span>{c.note.text}</span>
          <button className="c-x" aria-label="Dismiss" onClick={() => c.setNote(null)}>×</button>
        </div>
      )}
    </>
  );
}

function Avatar({ author, name }: { author: string; name: string }) {
  return <span className={`c-avatar ${author === "user" ? "user" : "agent"}`} aria-hidden="true">{initials(name)}</span>;
}

function Who({ author, name, at, now, badge }: { author: string; name: string; at: number; now: number; badge?: string }) {
  return (
    <div className="c-who">
      <Avatar author={author} name={name} />
      <span className="c-name">{name}</span>
      {author !== "user" && <span className="c-badge">agent</span>}
      {badge && <span className="c-badge draft">{badge}</span>}
      {at > 0 && <time className="c-time" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>{ago(at, now)}</time>}
    </div>
  );
}

// A box to write in: Enter publishes, Shift+Enter is a new line, Esc
// leaves it (and doesn't close the viewer).
function Writer({ value, onChange, onSubmit, onCancel, placeholder, autoFocus, label }: {
  value: string; onChange: (s: string) => void; onSubmit: () => void; onCancel: () => void; placeholder: string; autoFocus?: boolean; label: string;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 220)}px`;
  }, [value]);
  useEffect(() => { if (autoFocus) box.current?.focus({ preventScroll: true }); }, [autoFocus]);
  return (
    <textarea ref={box} className="c-input" rows={1} value={value} placeholder={placeholder} aria-label={label} spellCheck
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSubmit(); }
        else if (e.key === "Escape") { e.preventDefault(); e.currentTarget.blur(); onCancel(); }
      }} />
  );
}

// One thread, or one draft: in the margin, or in the list (`list`, with
// its quote, since the highlight may be out of sight).
function Card({ c, item, list = false }: { c: Comments; item: { id: string; draft?: Draft; thread?: Thread }; list?: boolean }) {
  const now = useNow();
  const focused = c.focus === item.id;
  const select = () => {
    c.setFocus(item.id);
    if (list) c.scrollTo(item.id);
  };
  if (item.draft) {
    const d = item.draft;
    const stale = c.places.drafts[d.id] === null;
    return (
      <div className={`c-card draft ${focused ? "on" : ""} ${stale ? "stale" : ""}`} data-id={d.id} role="group" aria-label="Draft comment" onClick={select}>
        <Who author="user" name={c.userName} at={0} now={now} badge="Draft" />
        {stale && <div className="c-stale">References deleted text</div>}
        {(list || stale) && <Quote text={d.quote} gone={stale} />}
        <Writer value={d.text} onChange={(t) => c.editDraft(d.id, t)} onSubmit={() => c.publish([d.id])} placeholder="Add a comment"
          label="Comment" autoFocus={focused} onCancel={() => { if (!d.text.trim()) c.discard(d.id); }} />
        <div className="c-actions">
          <button className="c-quiet" onClick={(e) => { e.stopPropagation(); c.discard(d.id); }}>Discard</button>
          <button className="c-primary" disabled={!d.text.trim() || c.busy} onClick={(e) => { e.stopPropagation(); c.publish([d.id]); }}>Publish</button>
        </div>
      </div>
    );
  }
  const t = item.thread!;
  const stale = Boolean(t.quote.trim()) && c.places.threads[t.id] === null;
  const reply = c.replyText(t.id);
  const replyDraft = c.drafts.find((d) => d.kind === "reply" && d.thread === t.id);
  return (
    <div className={`c-card ${focused ? "on" : ""} ${stale ? "stale" : ""} ${t.resolved ? "resolved" : ""}`} data-id={t.id}
      role="group" aria-label={`Comment thread ${t.id}`} onClick={select}>
      <button className="c-resolve" title={t.resolved ? "Reopen" : "Resolve"} aria-label={t.resolved ? "Reopen" : "Resolve"}
        onClick={(e) => { e.stopPropagation(); c.resolve(t.id, !t.resolved); }}>
        {t.resolved ? <span className="c-reopen">Reopen</span> : <CheckIcon />}
      </button>
      {stale && <div className="c-stale">References deleted text</div>}
      {(list || stale) && t.quote.trim() && <Quote text={t.quote} gone={stale} />}
      {!t.quote.trim() && <div className="c-whole">On the whole document</div>}
      {t.comments.map((m) => (
        <div key={m.id} className={`c-comment ${m.author}`}>
          <Who author={m.author} name={authorName(m, c.agentName)} at={m.at} now={now} />
          <div className="c-text">{m.author === "user" ? <Markdown text={m.text} typed /> : <Markdown text={m.text} />}</div>
        </div>
      ))}
      {t.resolved && t.resolvedBy && (
        <div className="c-resolved-by">Resolved by {authorName(t.resolvedBy, c.agentName)}{t.resolvedBy.at ? ` · ${ago(t.resolvedBy.at, now)}` : ""}</div>
      )}
      {!t.resolved && (focused || reply) ? (
        <div className="c-reply">
          <Writer value={reply} onChange={(s) => c.setReply(t.id, s)} onSubmit={() => replyDraft && c.publish([replyDraft.id])}
            placeholder="Reply" label={`Reply to ${t.id}`} onCancel={() => {}} />
          {reply.trim() && (
            <div className="c-actions">
              <button className="c-quiet" onClick={(e) => { e.stopPropagation(); c.setReply(t.id, ""); }}>Discard</button>
              <button className="c-primary" disabled={c.busy} onClick={(e) => { e.stopPropagation(); if (replyDraft) c.publish([replyDraft.id]); }}>Reply</button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Quote({ text, gone }: { text: string; gone: boolean }) {
  return <div className={`c-quote ${gone ? "gone" : ""}`}>{gone ? <del>{text}</del> : text}</div>;
}
