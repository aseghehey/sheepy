// Files an agent points to, opened beside the conversation (the viewer):
// which paths in a message are files to open, where a link in a file goes,
// and what kind of file it is. Plain functions, tested in test/artifacts.test.js.

/** File types the viewer shows: Markdown rendered, the rest as highlighted code. */
const MARKDOWN = ["md", "markdown", "mdown", "mkd"];
// Each type's highlight.js language (rehype-highlight's common set); "" for plain text.
const LANGS = {
  txt: "", text: "", log: "", csv: "", tsv: "", rst: "", adoc: "", org: "",
  json: "json", jsonl: "json", jsonc: "json", geojson: "json",
  yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", properties: "ini",
  xml: "xml", html: "xml", htm: "xml", svg: "xml", plist: "xml", vue: "xml", svelte: "xml",
  css: "css", scss: "scss", less: "less",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  py: "python", rb: "ruby", rs: "rust", go: "go", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp", m: "objectivec",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", sql: "sql", lua: "lua", php: "php", pl: "perl", r: "r",
  diff: "diff", patch: "diff", graphql: "graphql", gql: "graphql", mk: "makefile",
  proto: "", tf: "", hcl: "", gradle: "", dart: "", scala: "", ex: "", exs: "", clj: "", hs: "", ml: "", tex: "",
};
/** Images a Markdown file can show, by type. */
const IMAGES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon" };

/** A path's type, lowercased, without the dot ("" for none). */
export function extOf(path) {
  if (String(path ?? "").endsWith("/")) return "";
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Whether the viewer shows a file of this path's type. */
export function isTextPath(path) {
  const ext = extOf(path);
  return MARKDOWN.includes(ext) || ext in LANGS;
}

/** Whether a path is a Markdown file (rendered, not shown as code). */
export const isMarkdown = (path) => MARKDOWN.includes(extOf(path));

/** The highlight.js language for a file shown as code ("" for plain text). */
export const langOf = (path) => LANGS[extOf(path)] ?? "";

/** An image's MIME type from its path, or null when it isn't one. */
export const imageType = (path) => IMAGES[extOf(path)] ?? null;

/** The last part of a path ("/srv/shop/PLAN.md" → "PLAN.md"). */
export function baseName(path) {
  const s = String(path ?? "").replace(/\/+$/, "");
  return s.slice(s.lastIndexOf("/") + 1);
}

/** The folder a path is in ("/srv/shop/PLAN.md" → "/srv/shop"; "~/a.md" → "~"). */
export function dirName(path) {
  const s = String(path ?? "");
  const cut = s.lastIndexOf("/");
  if (cut < 0) return "";
  return cut === 0 ? "/" : s.slice(0, cut);
}

/**
 * `path` as a full path: as it is when it starts at "/" or "~", else from
 * `base` (a folder). "." and ".." are worked out; ".." never climbs above
 * "/" (or past "~", where it's kept for the machine to resolve). Null when a
 * relative path has no folder to start from.
 */
export function resolvePath(path, base) {
  const p = String(path ?? "").trim();
  if (!p) return null;
  let full;
  if (p.startsWith("/") || p === "~" || p.startsWith("~/")) full = p;
  else {
    const b = String(base ?? "").trim().replace(/\/+$/, "");
    if (!b && base !== "/") return null;
    full = `${b}/${p}`;
  }
  const home = full === "~" || full.startsWith("~/");
  const parts = [];
  for (const part of full.slice(1).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (home) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  return home ? (parts.length ? `~/${parts.join("/")}` : "~") : `/${parts.join("/")}`;
}

// A path's characters in running text: letters, digits and the usual
// punctuation of file names. Not spaces, quotes, brackets, commas or
// semicolons, which end it.
const PATH_CHAR = "[\\p{L}\\p{N}\\p{M}._\\-~/+@%=:]";
// A full path ("/…" or "~/…") starting a word: at the text's start or after a
// space or an opening bracket or quote, never inside a word or URL
// ("https://x.dev/a.md", "and/or").
const IN_TEXT = new RegExp(`(^|[\\s(\\[{<"'“‘*])((?:~/|/)(?!/)${PATH_CHAR}+)`, "gu");
const TRAILING = /[.,;:!?…'"”’)\]}>*_]+$/u;
const LINE = /(?::\d+(?:-\d+)?){1,2}$/;

/**
 * What's left of a path once what follows it in a sentence is cut off: the
 * trailing punctuation, then a ":line" or ":line:col". { path, shown } (what
 * the link covers), or null when it isn't a file the viewer shows.
 */
function trimmed(raw) {
  const shown = raw.replace(TRAILING, "");
  const path = shown.replace(LINE, "").replace(TRAILING, "");
  if (!path || path === "/" || path === "~/" || path.endsWith("/")) return null;
  if (!isTextPath(path)) return null;
  return { path, shown };
}

/**
 * The full paths of text files in running text, in order: { start, end,
 * path }, `start`/`end` around what's linked (a ":line" suffix included),
 * `path` without it.
 */
export function findPaths(text) {
  const s = String(text ?? "");
  const found = [];
  for (const m of s.matchAll(IN_TEXT)) {
    const t = trimmed(m[2]);
    if (!t) continue;
    const start = m.index + m[1].length;
    found.push({ start, end: start + t.shown.length, path: t.path });
  }
  return found;
}

/**
 * The file an inline code span names, or null: the whole span has to be a
 * path (no spaces, no URL). Full paths of text files; relative ones too
 * (resolved against the session's folder) when they have a "/" or are a
 * Markdown file ("docs/plan.md", "NOTES.md").
 */
export function codePath(code) {
  const s = String(code ?? "").trim();
  if (!s || /\s/.test(s) || s.includes("://") || /^(https?|ftp|mailto|file|data|javascript):/i.test(s)) return null;
  const t = trimmed(s);
  if (!t) return null;
  if (t.path.startsWith("/") || t.path.startsWith("~/")) return t.path;
  if (t.path.startsWith("~") || t.path.startsWith("-") || t.path.startsWith("@")) return null;
  return t.path.includes("/") || isMarkdown(t.path) ? t.path : null;
}

/**
 * Where a link goes, from a file in `base` (its folder; null where there's
 * none): { kind: "web", url } for http(s) and mail, { kind: "anchor", id }
 * for "#…" on the same page, { kind: "file", path, anchor } for a text file
 * the viewer shows, { kind: "image", path } for an image, else { kind: "none" }.
 * @param {string | null | undefined} href
 * @param {string | null | undefined} [base]
 * @returns {{ kind: "web", url: string } | { kind: "anchor", id: string } | { kind: "file", path: string, anchor: string | null } | { kind: "image", path: string } | { kind: "none" }}
 */
export function linkTarget(href, base) {
  const h = String(href ?? "").trim();
  if (!h) return { kind: "none" };
  if (/^(https?:|mailto:)/i.test(h)) return { kind: "web", url: h };
  if (h.startsWith("#")) return h.length > 1 ? { kind: "anchor", id: decode(h.slice(1)) } : { kind: "none" };
  let rest = h;
  if (/^file:\/\//i.test(rest)) rest = rest.replace(/^file:\/\/(localhost)?/i, "");
  else if (/^[a-z][a-z0-9+.-]*:/i.test(rest)) return { kind: "none" };
  const hash = rest.indexOf("#");
  const anchor = hash >= 0 ? decode(rest.slice(hash + 1)) || null : null;
  rest = (hash >= 0 ? rest.slice(0, hash) : rest).replace(/\?.*$/, "");
  const path = resolvePath(decode(rest), base);
  if (!path) return { kind: "none" };
  if (isTextPath(path)) return { kind: "file", path, anchor };
  if (imageType(path)) return { kind: "image", path };
  return { kind: "none" };
}

function decode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Heading ids as GitHub makes them: lowercased, punctuation dropped, spaces
 * as "-", and a repeat numbered ("usage", "usage-1"). One slugger per page.
 */
export function slugger() {
  const seen = new Map();
  return (text) => {
    const base = String(text ?? "").toLowerCase().trim()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
    let slug = base;
    while (seen.has(slug)) {
      seen.set(base, seen.get(base) + 1);
      slug = `${base}-${seen.get(base)}`;
    }
    seen.set(slug, 0);
    return slug;
  };
}

/** A size as a person reads it ("812 bytes", "4.2 KB", "3.1 MB"). */
export function sizeText(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1000) return `${n} byte${n === 1 ? "" : "s"}`;
  if (n < 1000 * 1000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)} KB`;
  return `${(n / 1000 / 1000).toFixed(1)} MB`;
}

/** A file shown as code: one fenced block, its fence longer than any run of backticks in it. */
export function asCodeBlock(text, lang) {
  const s = String(text ?? "");
  const longest = Math.max(2, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang ?? ""}\n${s.replace(/\n$/, "")}\n${fence}\n`;
}

/** The one key of an open file: its machine and path. */
export const fileKey = (machine, path) => `${machine ?? ""}\u0000${path}`;

/** How often an open file is looked at for changes: often here, less on another machine. */
export const pollMs = (machine) => (machine ? 6000 : 2000);

// The Markdown tree's nodes whose text is never a path to link: code, links
// already, and what isn't drawn as text.
const SKIP = new Set(["link", "linkReference", "definition", "code", "html", "image", "imageReference", "footnoteDefinition"]);

const fileLink = (path, children) => ({
  type: "link", url: path, title: null, children,
  data: { hProperties: { className: ["file-link"], dataPath: path } },
});

/**
 * A remark plugin's transform: in a message's Markdown tree, the paths of
 * text files (in its text and inline code) become links the viewer opens,
 * their `data-path` the path as written. Code blocks and links are left
 * alone. Changes the tree in place.
 */
export function linkPaths(tree) {
  const walk = (node) => {
    if (!node?.children || SKIP.has(node.type)) return;
    const out = [];
    let changed = false;
    for (const child of node.children) {
      if (child.type === "text") {
        const found = findPaths(child.value);
        if (!found.length) { out.push(child); continue; }
        changed = true;
        let at = 0;
        for (const f of found) {
          if (f.start > at) out.push({ type: "text", value: child.value.slice(at, f.start) });
          out.push(fileLink(f.path, [{ type: "text", value: child.value.slice(f.start, f.end) }]));
          at = f.end;
        }
        if (at < child.value.length) out.push({ type: "text", value: child.value.slice(at) });
      } else if (child.type === "inlineCode") {
        const path = codePath(child.value);
        if (path) { changed = true; out.push(fileLink(path, [child])); } else out.push(child);
      } else {
        walk(child);
        out.push(child);
      }
    }
    if (changed) node.children = out;
  };
  walk(tree);
  return tree;
}

// GitHub's alerts: a quote starting "[!NOTE]" (TIP, IMPORTANT, WARNING,
// CAUTION) is drawn as a callout with its title.
const ALERTS = { note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution" };

/** A remark plugin's transform: GitHub's alerts as quotes with a class and a title. */
export function markAlerts(tree) {
  const walk = (node) => {
    for (const child of node?.children ?? []) {
      if (child.type === "blockquote") {
        const para = child.children?.[0];
        const first = para?.type === "paragraph" ? para.children?.[0] : null;
        const m = first?.type === "text" ? /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i.exec(first.value) : null;
        if (m) {
          const kind = m[1].toLowerCase();
          first.value = first.value.slice(m[0].length);
          if (!first.value) para.children.shift();
          if (!para.children.length) child.children.shift();
          child.data = { hProperties: { className: ["alert", `alert-${kind}`] } };
          child.children.unshift({ type: "paragraph", data: { hProperties: { className: ["alert-title"] } }, children: [{ type: "text", value: ALERTS[kind] }] });
        }
      }
      walk(child);
    }
  };
  walk(tree);
  return tree;
}

const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""));

/**
 * A rehype plugin's transform: each heading gets GitHub's id for it, with
 * GitHub's "user-content-" in front (so no id can stand for one of the
 * window's own names), as footnotes already have.
 */
export function idHeadings(tree) {
  const slug = slugger();
  const walk = (node) => {
    for (const child of node?.children ?? []) {
      if (child.type === "element" && HEADINGS.has(child.tagName)) {
        child.properties = { ...(child.properties ?? {}), id: `user-content-${slug(textOf(child))}` };
      } else walk(child);
    }
  };
  walk(tree);
  return tree;
}
