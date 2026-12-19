import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { openUrl } from "@tauri-apps/plugin-opener";
import { linkPaths, linkTarget, resolvePath } from "../lib/artifacts.js";
import { searchOrder } from "../lib/workplaces.js";
import { fileOf, locator, markUnchecked, questionOf } from "../lib/located.js";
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

// Paths of text files in an agent's message as links (lib/artifacts.js),
// the files of the first MOST_CHECKED_PER_MESSAGE checked (lib/located.js).
function remarkFileLinks() {
  return (tree: any) => { linkPaths(tree); markUnchecked(tree); };
}

// Whether the files messages link to are there (lib/located.js).
const files = locator((machine: string | null, places: string[], paths: string[]) => core.locateFiles(machine, places, paths));
/** Forgets what's known of the files links name (tests start afresh). */
export const forgetFiles = () => files.forget();
/**
 * New lines in a conversation (`text`): links drawn as missing whose file
 * they name check again (the agent may have written it), less often each
 * time it's still missing (lib/located.js).
 */
export const filesMayHaveChanged = (text: string) => files.changed(text);

type Where = { at?: string; choices?: string[]; missing?: boolean; unknown?: boolean };
type Question = { machine: string | null; full: string; written: string | null; places: string[] };

// A link in a message: web links open in the browser, files (paths in an
// agent's message, links to them) in the viewer, where the conversation's
// place is known. In the person's own message (`typed`), only web links.
// A file link checks whether the file is there (lib/located.js). One the
// machine checked and didn't find is drawn as missing; a click looks again,
// and opens it as written if it's still not there (the viewer says so). One
// found elsewhere (in a folder the agent worked in) opens from there, once
// a click has checked it isn't now where the path says. Anything else
// opens as written, and the viewer looks for it.
function linkFor(typed: boolean) {
  return function Link({ href, children, className, ...rest }: any) {
    const place = useContext(FilePlace);
    const open = useContext(OpenFile);
    const here = !typed && place && open ? { ...place, open } : null;
    const path = (rest as Record<string, unknown>)["data-path"] as string | undefined;
    const checked = !(rest as Record<string, unknown>)["data-unchecked"];
    const machine = here?.machine ?? null;
    const folder = here?.folder ?? "";
    const to = path ? null : linkTarget(href, here?.folder ?? null);
    // Asked with the folders the agent worked in as they are now.
    const question = (): Question | null => (here
      ? questionOf({ machine, folder, places: here.places?.() ?? [], path, target: to?.kind === "file" ? to.path : null, checked })
      : null);
    const now = question();
    const file = now ? fileOf(now) : null;
    // The last answer, for the file it was about: another folder or
    // machine is another file, with nothing known of it yet.
    const [seen, setSeen] = useState<{ file: string; where: Where | null } | null>(() => (now && file ? { file, where: files.known(now) } : null));
    const where: Where | null = seen && seen.file === file ? seen.where : now ? files.known(now) : null;
    const show = (q: Question, w: Where) => setSeen((s) => (s?.file === fileOf(q) && s.where === w ? s : { file: fileOf(q), where: w }));
    // Clicked before the answer: it says it's looking.
    const [looking, setLooking] = useState(false);
    useEffect(() => {
      if (!file) return;
      let alive = true;
      const look = () => {
        const q = question();
        if (q) files.locate(q).then((w: Where) => { if (alive) show(q, w); });
      };
      look();
      const stop = files.watch(question, look);
      return () => { alive = false; stop(); };
    }, [file]);
    // A relative path as written, and where the viewer looks for it when
    // it isn't where it's opened from.
    const lookFor = () => {
      const written = path && !/^[/~]/.test(path) ? path : null;
      return { written, places: written ? searchOrder(here?.places?.() ?? [], folder) : null };
    };
    // As it always opened: as written, from the session's folder (the viewer
    // looks in the agent's folders and says what it found), or where a
    // Markdown link goes.
    const openAsWritten = () => {
      const from = here?.address ?? null;
      if (path && here) return here.open({ machine, path: resolvePath(path, folder) ?? path, from, ...lookFor() });
      if (to?.kind === "web") openUrl(to.url);
      else if (to?.kind === "file" && here) here.open({ machine, path: to.path, anchor: to.anchor, from });
    };
    // Where it was found, with what the viewer needs to look for it again
    // if it's gone from there since.
    const openFound = (at: string) => here?.open({ machine, path: at, anchor: to?.kind === "file" ? to.anchor : null, from: here.address ?? null, ...lookFor() });
    const click = async () => {
      const q = question();
      if (!q || !here || where?.unknown || where?.choices) return openAsWritten();
      // Found where the path says: that's the file.
      if (where?.at && (!q.written || where.at === q.full)) return openFound(where.at);
      // Not answered yet, missing, or found by a search: where the path says
      // is looked at again (the agent may have just written it there), and a
      // missing one is searched for again.
      const answer = files.locate(q, { fresh: Boolean(where?.missing), freshHere: true });
      answer.then((a: Where) => show(q, a));
      setLooking(true);
      const w = await files.soon(answer);
      setLooking(false);
      if (w?.at) return openFound(w.at);
      openAsWritten();
    };
    const missing = Boolean(where?.missing);
    const on = machine ? `on ${machine}` : "on this computer";
    const title = looking ? "Looking for it…"
      : missing ? `Sheepy didn't find ${now?.written ?? now?.full} ${on}. Click to look again.`
        : path ? `Open ${path} beside the conversation` : undefined;
    const classes = [className, missing ? "file-missing" : null, looking ? "looking" : null].filter(Boolean).join(" ") || undefined;
    return (
      <a href={href} className={classes} aria-busy={looking || undefined} title={title}
        onClick={(e) => { e.preventDefault(); click(); }}>{children}</a>
    );
  };
}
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
