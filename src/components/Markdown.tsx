import { createContext, memo, useContext, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { openUrl } from "@tauri-apps/plugin-opener";
import { linkPaths, linkTarget, resolvePath } from "../lib/artifacts.js";

/** A file to show in the viewer beside the conversation (null machine: this computer). */
export type FileToOpen = { machine: string | null; path: string; anchor?: string | null };
/** Opens a file in the viewer (App provides it). */
export const OpenFile = createContext<((f: FileToOpen) => void) | null>(null);
/**
 * Where the conversation's files are: its session's machine and folder
 * (Chat provides it). Where it's known, paths in an agent's messages are
 * links that open in the viewer, relative ones from the folder.
 */
export const FilePlace = createContext<{ machine: string | null; folder: string } | null>(null);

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

// A message's Markdown. No raw HTML (react-markdown leaves it out), so what an
// agent or a tool printed can't run anything here; web links open in the
// browser, and files (paths in an agent's message, links to them) in the
// viewer, where the conversation's place is known.
// `typed`: the person's own message (asTyped), its line breaks kept and its
// paths left as text.
export const Markdown = memo(function Markdown({ text, typed = false }: { text: string; typed?: boolean }) {
  const place = useContext(FilePlace);
  const open = useContext(OpenFile);
  const files = !typed && place && open ? { ...place, open } : null;
  const click = (href: string | undefined, path: string | undefined) => {
    // A path found in the text: as written, from the session's folder (a
    // relative one with no folder to start from goes as it is, and the
    // viewer says why it can't be read).
    if (path && files) return files.open({ machine: files.machine, path: resolvePath(path, files.folder) ?? path });
    const to = linkTarget(href, files?.folder ?? null);
    if (to.kind === "web") openUrl(to.url);
    else if (to.kind === "file" && files) files.open({ machine: files.machine, path: to.path, anchor: to.anchor });
  };
  return (
    <div className={typed ? "md typed" : "md"}>
      <ReactMarkdown
        remarkPlugins={typed ? [[remarkGfm, { singleTilde: false }], asTyped] : files ? [remarkGfm, remarkFileLinks] : [remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children, className, ...rest }) => {
            const path = (rest as Record<string, unknown>)["data-path"] as string | undefined;
            return (
              <a href={href} className={className} title={path ? `Open ${path} beside the conversation` : undefined}
                onClick={(e) => { e.preventDefault(); click(href, path); }}>{children}</a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
