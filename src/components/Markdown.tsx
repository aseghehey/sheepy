import { memo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { openUrl } from "@tauri-apps/plugin-opener";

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
function CodeBlock({ children }: { children?: ReactNode }) {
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

// A message's Markdown. No raw HTML (react-markdown leaves it out), so what an
// agent or a tool printed can't run anything here; links open in the browser.
// `typed`: the person's own message (asTyped), its line breaks kept.
export const Markdown = memo(function Markdown({ text, typed = false }: { text: string; typed?: boolean }) {
  return (
    <div className={typed ? "md typed" : "md"}>
      <ReactMarkdown
        remarkPlugins={typed ? [[remarkGfm, { singleTilde: false }], asTyped] : [remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children }) => (
            <a href={href} onClick={(e) => { e.preventDefault(); if (href && /^https?:/.test(href)) openUrl(href); }}>{children}</a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
