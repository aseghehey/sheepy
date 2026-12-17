import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { openUrl } from "@tauri-apps/plugin-opener";
import { linkPaths, linkTarget, resolvePath } from "../lib/artifacts.js";
import { searchOrder } from "../lib/workplaces.js";
import { locator } from "../lib/located.js";
import { core } from "../lib/core";

/**
 * A file to show in the viewer beside the conversation (null machine: this
 * computer). `from`: the terminal address of the session it was opened
 * from, which comments on it are sent to. `written`: a relative path as the
 * agent wrote it, read from its session's folder.
 */
export type FileToOpen = {
  machine: string | null; path: string; anchor?: string | null; from?: string | null;
  // A relative path as the agent wrote it, and where to look for it when it
  // isn't in the session's folder (lib/workplaces.js searchOrder).
  written?: string | null; places?: string[] | null;
};
/** Opens a file in the viewer (App provides it). */
export const OpenFile = createContext<((f: FileToOpen) => void) | null>(null);
/**
 * Where the conversation's files are: its session's machine and folder
 * (Chat provides it), and its terminal's address when Sheepy can message
 * it. Where it's known, paths in an agent's messages are links that open
 * in the viewer, relative ones from the folder.
 */
export const FilePlace = createContext<{ machine: string | null; folder: string; address?: string | null; places?: () => string[] } | null>(null);

/** Text to the clipboard: the browser's way, else the old one. */
export async function copyToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const box = document.createElement("textarea");
    box.value = text;
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.appendChild(box);
    box.select();
    document.execCommand("copy");
    box.remove();
  }
}

// A code block with a Copy button (shown on hover), copying the code as it
// is, without the Markdown fence.
export function CodeBlock({ children }: { children?: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyToClipboard((pre.current?.innerText ?? "").replace(/\n$/, ""));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="code-block">
      <pre ref={pre}>{children}</pre>
      <button className={`code-copy ${copied ? "done" : ""}`} onClick={copy} title="Copy code">{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}

// What the person typed, shown as they typed it: lists, code, links, quotes
// and tables are drawn, but nothing that would change their characters. No
// emphasis (a command's `*` and `_` stay), no headings from `#`, no
// backslash escapes or entities, no indented code, no images or rules.
const AS_TYPED = ["attention", "headingAtx", "setextUnderline", "codeIndented", "htmlFlow", "htmlText", "thematicBreak",
  "characterEscape", "characterReference", "hardBreakEscape", "definition", "labelStartImage", "strikethrough"];
function asTyped(this: any) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ disable: { null: AS_TYPED } });
}

// Paths of text files in an agent's message as links (lib/artifacts.js).
function remarkFileLinks() {
  return (tree: any) => { linkPaths(tree); };
}

// Where the files messages link to are, looked up together (lib/located.js).
const files = locator((machine: string | null, base: string, places: string[], paths: string[]) => core.locateFiles(machine, base, places, paths));
/** Forgets where files were found (tests start afresh). */
export const forgetFiles = () => files.forget();

// A link in a message: web links open in the browser, files (paths in an
// agent's message, links to them) in the viewer, where the conversation's
// place is known. In the person's own message (`typed`), only web links.
// A file link is looked up first: one that isn't on the session's machine
// is drawn as text, and one found elsewhere (in a folder the agent worked
// in) opens from there.
function linkFor(typed: boolean) {
  return function Link({ href, children, className, ...rest }: any) {
    const place = useContext(FilePlace);
    const open = useContext(OpenFile);
    const here = !typed && place && open ? { ...place, open } : null;
    const path = (rest as Record<string, unknown>)["data-path"] as string | undefined;
    // What's looked up: a path in the text as written (relative ones from
    // the session's folder, else the folders the agent worked in), or the
    // file a Markdown link goes to.
    const to = path ? null : linkTarget(href, here?.folder ?? null);
    const asked = here ? (path ?? (to?.kind === "file" ? to.path : null)) : null;
    const written = path && !/^[/~]/.test(path) ? path : null;
    const lookIn = () => (here ? searchOrder(here.places?.() ?? [], here.folder) : []);
    const [where, setWhere] = useState<Where | null>(() => (asked && here ? files.known(here.machine, here.folder, lookIn(), asked) : null));
    const machine = here?.machine ?? null;
    const folder = here?.folder ?? "";
    // Clicked before it was looked up: it says it's looking.
    const [looking, setLooking] = useState(false);
    useEffect(() => {
      if (!asked || !here) return;
      let alive = true;
      files.locate(machine, folder, lookIn(), asked).then((w: Where) => { if (alive) setWhere(w); });
      return () => { alive = false; };
    }, [asked, machine, folder]);
    if (asked && where?.missing) {
      return <span className="file-missing" title={`Sheepy didn't find ${asked} ${machine ? `on ${machine}` : "on this computer"}`}>{children}</span>;
    }
    const click = async () => {
      const from = here?.address ?? null;
      if (asked && here) {
        let w: Where = where as Where;
        if (!w) {
          setLooking(true);
          w = await files.locate(machine, folder, lookIn(), asked);
          setLooking(false);
        }
        if (w.missing) return setWhere(w);
        if (w.at) return here.open({ machine, path: w.at, anchor: to?.kind === "file" ? to.anchor : null, from });
      }
      // Not looked up (the machine didn't answer), or found in several
      // places: as written, from the session's folder; the viewer looks
      // in the agent's folders and says what it found.
      if (path && here) {
        const places = written ? lookIn() : null;
        return here.open({ machine, path: resolvePath(path, folder) ?? path, from, written, places });
      }
      if (to?.kind === "web") openUrl(to.url);
      else if (to?.kind === "file" && here) here.open({ machine, path: to.path, anchor: to.anchor, from });
    };
    return (
      <a href={href} className={looking ? `${className ?? ""} looking`.trim() : className} aria-busy={looking || undefined}
        title={looking ? "Looking for it…" : path ? `Open ${path} beside the conversation` : undefined}
        onClick={(e) => { e.preventDefault(); click(); }}>{children}</a>
    );
  };
}
type Where = { at?: string; choices?: string[]; missing?: boolean; unknown?: boolean };
const Pre = ({ children }: { children?: ReactNode }) => <CodeBlock>{children}</CodeBlock>;
const PARTS = { pre: Pre, a: linkFor(false) };
const PARTS_TYPED = { pre: Pre, a: linkFor(true) };

// Each message's Markdown, made once and kept (the most recent 600): the
// conversation draws only the messages near the view, so scrolling brings
// the same ones back again and again. Parsing and highlighting each anew
// is what made scrolling stutter. What's kept is the same whatever the
// conversation: links find their place when they're clicked.
const built = new Map<string, ReactNode>();
const BUILT_MAX = 600;
let builds = 0;
/** How many messages' Markdown has been made (not taken as kept), for tests. */
export const markdownBuilds = () => builds;
function build(text: string, typed: boolean, files: boolean): ReactNode {
  const key = `${typed ? "t" : files ? "f" : "p"}\u0000${text}`;
  const kept = built.get(key);
  if (kept !== undefined) {
    built.delete(key);
    built.set(key, kept);
    return kept;
  }
  builds += 1;
  const tree = ReactMarkdown({
    children: text,
    remarkPlugins: typed ? [[remarkGfm, { singleTilde: false }], asTyped] : files ? [remarkGfm, remarkFileLinks] : [remarkGfm],
    rehypePlugins: [[rehypeHighlight, { detect: false, ignoreMissing: true }]],
    components: typed ? PARTS_TYPED : PARTS,
  } as any);
  built.set(key, tree);
  if (built.size > BUILT_MAX) built.delete(built.keys().next().value as string);
  return tree;
}

// A message's Markdown. No raw HTML (react-markdown leaves it out), so what an
// agent or a tool printed can't run anything here.
// `typed`: the person's own message (asTyped), its line breaks kept and its
// paths left as text.
export const Markdown = memo(function Markdown({ text, typed = false }: { text: string; typed?: boolean }) {
  const place = useContext(FilePlace);
  const open = useContext(OpenFile);
  const files = !typed && Boolean(place && open);
  return <div className={typed ? "md typed" : "md"}>{build(text, typed, files)}</div>;
});
