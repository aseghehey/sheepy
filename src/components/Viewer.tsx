import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { openUrl } from "@tauri-apps/plugin-opener";
import { core } from "../lib/core";
import { plainError } from "../lib/errors.js";
import { clampViewer, VIEWER_MIN, VIEWER_MAX, DEFAULT_VIEW } from "../lib/view.js";
import {
  asCodeBlock, baseName, dirName, fileKey, idHeadings, imageType, isMarkdown, langOf, linkTarget, markAlerts, pollMs,
} from "../lib/artifacts.js";
import { CodeBlock, copyToClipboard, type FileToOpen } from "./Markdown";
import { CloseIcon, CopyIcon, FileIcon, ReloadIcon } from "./icons";

/** An open file: where it is, and an anchor to go to once it's drawn. `asked` counts the times it was opened. */
export type ViewerTab = { key: string; machine: string | null; path: string; anchor: string | null; asked: number };

// At most this many files open at once; opening one more closes the oldest.
const MOST_TABS = 12;
// Past this size a file shown as code isn't highlighted (it would take a while).
const HIGHLIGHT_MAX = 300_000;

/** The viewer's files and which one is shown; `open` shows a file (opened again: brought to the front). */
export function useViewer() {
  const [state, setState] = useState<{ tabs: ViewerTab[]; active: string | null }>({ tabs: [], active: null });
  const open = useCallback((f: FileToOpen) => {
    const key = fileKey(f.machine, f.path);
    setState(({ tabs }) => {
      const had = tabs.find((t) => t.key === key);
      const next = had
        ? tabs.map((t) => (t.key === key ? { ...t, anchor: f.anchor ?? null, asked: t.asked + 1 } : t))
        : [...tabs, { key, machine: f.machine, path: f.path, anchor: f.anchor ?? null, asked: 1 }].slice(-MOST_TABS);
      return { tabs: next, active: key };
    });
  }, []);
  const select = useCallback((key: string) => setState((s) => ({ ...s, active: key })), []);
  const close = useCallback((key: string) => setState(({ tabs, active }) => {
    const at = tabs.findIndex((t) => t.key === key);
    const next = tabs.filter((t) => t.key !== key);
    return { tabs: next, active: active === key ? next[Math.min(at, next.length - 1)]?.key ?? null : active };
  }), []);
  const closeAll = useCallback(() => setState({ tabs: [], active: null }), []);
  return { ...state, open, select, close, closeAll };
}

/** What's known of a file: its text once read, or why it can't be. */
type Shown = { text: string | null; full: string | null; size: number; mtime: number; error: string | null; loading: boolean };
const NOTHING: Shown = { text: null, full: null, size: 0, mtime: 0, error: null, loading: true };

/** The path and machine of a file, as its tooltip says them. */
const whereOf = (t: ViewerTab, full?: string | null) => `${full ?? t.path}${t.machine ? ` on ${t.machine}` : " on this computer"}`;

/**
 * The viewer: files an agent pointed to, beside the conversation. Markdown
 * drawn as GitHub draws it, other text files as one highlighted block. The
 * file shown is looked at every few seconds (less often on another
 * machine) and redrawn when it changes; links to other files open here,
 * web links in the browser.
 */
export function Viewer({ tabs, active, onSelect, onClose, onCloseAll, onOpen, width, onResize }: {
  tabs: ViewerTab[]; active: string | null;
  onSelect: (key: string) => void; onClose: (key: string) => void; onCloseAll: () => void; onOpen: (f: FileToOpen) => void;
  width: number; onResize: (px: number) => void;
}) {
  const tab = tabs.find((t) => t.key === active) ?? tabs[tabs.length - 1] ?? null;
  const [files, setFiles] = useState<Record<string, Shown>>({});
  const filesRef = useRef(files);
  filesRef.current = files;
  const busy = useRef(new Set<string>());
  const body = useRef<HTMLDivElement>(null);
  const [resizing, setResizing] = useState(false);

  // Reads a file: all of it when `full`, else only if it changed since it was read.
  const load = useCallback(async (t: ViewerTab, full: boolean) => {
    if (busy.current.has(t.key) && !full) return;
    busy.current.add(t.key);
    const had = filesRef.current[t.key];
    const known = !full && had?.text != null && !had.error ? { size: had.size, mtime: had.mtime } : null;
    if (!had || full) setFiles((f) => ({ ...f, [t.key]: { ...(f[t.key] ?? NOTHING), loading: true } }));
    try {
      const r = await core.readFile(t.machine, t.path, known);
      setFiles((f) => {
        const was = f[t.key] ?? NOTHING;
        if (r.text == null && was.text != null) return { ...f, [t.key]: { ...was, error: null, loading: false } };
        return { ...f, [t.key]: { text: r.text ?? "", full: r.path, size: r.size, mtime: r.mtime, error: null, loading: false } };
      });
    } catch (e) {
      setFiles((f) => ({ ...f, [t.key]: { ...(f[t.key] ?? NOTHING), error: plainError(e), loading: false } }));
    } finally {
      busy.current.delete(t.key);
    }
  }, []);

  // The file shown: read when it's opened (again), then looked at for
  // changes while it's shown and the window is.
  useEffect(() => {
    if (!tab) return;
    load(tab, filesRef.current[tab.key]?.error != null);
    const timer = setInterval(() => { if (!document.hidden) load(tab, false); }, pollMs(tab.machine));
    return () => clearInterval(timer);
  }, [tab?.key, tab?.asked]);
  // Closed files are forgotten.
  useEffect(() => {
    setFiles((f) => {
      const keep = Object.fromEntries(Object.entries(f).filter(([k]) => tabs.some((t) => t.key === k)));
      return Object.keys(keep).length === Object.keys(f).length ? f : keep;
    });
  }, [tabs]);

  // Each file keeps its place: where it was scrolled to comes back with it.
  const scrolled = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    if (body.current && tab) body.current.scrollTop = scrolled.current.get(tab.key) ?? 0;
  }, [tab?.key]);
  // Opened (or opened again) from a link: the viewer takes the keyboard (Esc closes it).
  useEffect(() => { body.current?.focus({ preventScroll: true }); }, [tab?.key, tab?.asked]);

  // An anchor ("#usage", or another file's "plan.md#usage"): the heading or
  // footnote with that id, as GitHub names them.
  const goTo = useCallback((id: string) => {
    const want = id.toLowerCase();
    const els = [...(body.current?.querySelectorAll<HTMLElement>("[id]") ?? [])];
    const el = els.find((e) => e.id.toLowerCase() === `user-content-${want}`) ?? els.find((e) => e.id.toLowerCase() === want);
    el?.scrollIntoView({ block: "start" });
    return Boolean(el);
  }, []);
  const shown = tab ? files[tab.key] ?? NOTHING : NOTHING;
  const wentTo = useRef<string | null>(null);
  useEffect(() => {
    if (!tab?.anchor || shown.text == null) return;
    const at = `${tab.key}#${tab.anchor}#${tab.asked}`;
    if (wentTo.current === at) return;
    wentTo.current = at;
    goTo(tab.anchor);
  }, [tab?.key, tab?.anchor, tab?.asked, shown.text]);

  const [copied, setCopied] = useState(false);
  if (!tab) return null;
  const name = baseName(tab.path);
  const folder = dirName(shown.full ?? tab.path);

  return (
    <aside className={`viewer ${resizing ? "resizing" : ""}`} style={{ width }} aria-label="File viewer"
      onKeyDown={(e) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); onCloseAll(); } }}>
      <ResizeHandle width={width} onResize={onResize} onDragging={setResizing} />
      <div className="viewer-head" data-tauri-drag-region>
        {tabs.length > 1 ? (
          <div className="viewer-tabs" role="tablist" aria-label="Open files">
            {tabs.map((t) => (
              <div key={t.key} className={`viewer-tab ${t.key === tab.key ? "on" : ""}`} title={whereOf(t, files[t.key]?.full)}>
                <button role="tab" aria-selected={t.key === tab.key} className="viewer-tab-name" onClick={() => onSelect(t.key)}>
                  <span className="viewer-tab-label">{baseName(t.path)}</span>{t.machine && <span className="viewer-machine">{t.machine}</span>}
                </button>
                <button className="viewer-tab-x" aria-label={`Close ${baseName(t.path)}`} title="Close" onClick={() => onClose(t.key)}><CloseIcon size={10} /></button>
              </div>
            ))}
          </div>
        ) : (
          <div className="viewer-title" title={whereOf(tab, shown.full)}>
            <FileIcon />
            <span className="viewer-name">{name}</span>
            {tab.machine && <span className="viewer-machine">{tab.machine}</span>}
          </div>
        )}
        <div className="viewer-actions">
          <button className={`head-btn ${copied ? "on" : ""}`} title={copied ? "Copied" : "Copy path"} aria-label="Copy path"
            onClick={async () => { await copyToClipboard(shown.full ?? tab.path); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
            <CopyIcon />
          </button>
          <button className="head-btn" title="Reload" aria-label="Reload" onClick={() => load(tab, true)}><ReloadIcon /></button>
          <button className="head-btn" title="Close (Esc)" aria-label="Close the viewer" onClick={onCloseAll}><CloseIcon /></button>
        </div>
      </div>
      <div className="viewer-body" ref={body} tabIndex={0} role="document" aria-label={name}
        onScroll={(e) => scrolled.current.set(tab.key, e.currentTarget.scrollTop)}>
        {shown.error ? (
          <div className="viewer-error" role="alert">
            <div className="viewer-error-title">Couldn't open {name}</div>
            <div>{shown.error}</div>
            <button className="link" onClick={() => load(tab, true)}>Try again</button>
          </div>
        ) : shown.text == null ? (
          <div className="hint center">Loading…</div>
        ) : isMarkdown(tab.path) ? (
          <Doc text={shown.text} machine={tab.machine} folder={folder} path={shown.full ?? tab.path} onOpen={onOpen} goTo={goTo} />
        ) : shown.text.length > HIGHLIGHT_MAX ? (
          <div className="doc"><pre className="doc-plain">{shown.text}</pre></div>
        ) : (
          <Doc text={asCodeBlock(shown.text, langOf(tab.path))} machine={tab.machine} folder={folder} path={shown.full ?? tab.path} onOpen={onOpen} goTo={goTo} code />
        )}
      </div>
    </aside>
  );
}

function remarkAlerts() {
  return (tree: any) => { markAlerts(tree); };
}
function rehypeIds() {
  return (tree: any) => { idHeadings(tree); };
}

// A file's Markdown, drawn as GitHub draws a README: no raw HTML (left out,
// as in messages), headings with ids to link to, GitHub's alerts, tables,
// task lists, footnotes and highlighted code. Relative links and images are
// from the file's own folder.
const Doc = memo(function Doc({ text, machine, folder, path, onOpen, goTo, code = false }: {
  text: string; machine: string | null; folder: string; path: string; code?: boolean;
  onOpen: (f: FileToOpen) => void; goTo: (id: string) => boolean;
}) {
  const follow = (href: string | undefined) => {
    const to = linkTarget(href, folder);
    if (to.kind === "web") openUrl(to.url);
    else if (to.kind === "anchor") goTo(to.id);
    else if (to.kind === "file") {
      if (to.path === path && to.anchor) goTo(to.anchor);
      else onOpen({ machine, path: to.path, anchor: to.anchor });
    }
  };
  return (
    <div className={`doc ${code ? "doc-code" : ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkAlerts]}
        rehypePlugins={[rehypeIds, [rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children, id, className }) => (
            <a href={href} id={id} className={className} onClick={(e) => { e.preventDefault(); follow(href); }}>{children}</a>
          ),
          img: ({ src, alt }) => <DocImage src={typeof src === "string" ? src : ""} alt={alt ?? ""} machine={machine} folder={folder} />,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

// An image in a Markdown file: one on the same machine is read and shown
// (the window loads nothing from the web, so a web image is a link to it).
function DocImage({ src, alt, machine, folder }: { src: string; alt: string; machine: string | null; folder: string }) {
  const to = linkTarget(src, folder);
  const [data, setData] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const path = to.kind === "image" ? to.path : null;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    setData(null);
    setFailed(false);
    core.readFile(machine, path, null, true)
      .then((r) => { if (alive && r.data) setData(`data:${imageType(path)};base64,${r.data}`); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [path, machine]);
  if (to.kind === "web") {
    return <a className="doc-image-link" href={to.url} title={to.url} onClick={(e) => { e.preventDefault(); openUrl(to.url); }}>{alt || "Image"}</a>;
  }
  if (data) return <img src={data} alt={alt} />;
  const label: ReactNode = alt || baseName(src) || "Image";
  return <span className="doc-image-missing" title={failed ? `Couldn't read ${path}` : path ?? src}>{failed || !path ? label : `${label}…`}</span>;
}

// The viewer's left edge: drag it to make the viewer wider or narrower (kept
// with the view), double-click it for the usual width. With the keyboard:
// ←/→ by 10 pixels, Shift for 40.
function ResizeHandle({ width, onResize, onDragging }: { width: number; onResize: (px: number) => void; onDragging: (on: boolean) => void }) {
  const start = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = width;
    onDragging(true);
    const move = (m: MouseEvent) => onResize(clampViewer(w0 - (m.clientX - x0)));
    const up = () => {
      onDragging(false);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  return (
    <div className="viewer-resize" role="separator" aria-orientation="vertical" aria-label="Resize the viewer"
      aria-valuemin={VIEWER_MIN} aria-valuemax={VIEWER_MAX} aria-valuenow={width} tabIndex={0}
      title="Drag to resize · double-click for the usual width"
      onMouseDown={start}
      onDoubleClick={() => onResize(DEFAULT_VIEW.viewerWidth)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        if (e.key === "ArrowLeft") { e.preventDefault(); onResize(clampViewer(width + step)); }
        else if (e.key === "ArrowRight") { e.preventDefault(); onResize(clampViewer(width - step)); }
      }} />
  );
}
