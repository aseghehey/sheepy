import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findPaths, codePath, resolvePath, linkTarget, slugger, isTextPath, isMarkdown, langOf, imageType, baseName, dirName,
  sizeText, asCodeBlock, fileKey, pollMs, linkPaths, markAlerts, idHeadings, webUrl,
} from "../src/lib/artifacts.js";

const paths = (text) => findPaths(text).map((f) => f.path);
const linked = (text) => findPaths(text).map((f) => text.slice(f.start, f.end));

test("full paths in running text are found, what follows them in the sentence left out", () => {
  assert.deepEqual(paths("Decisions to review: 2 in /home/me/project/DECISIONS.md"), ["/home/me/project/DECISIONS.md"]);
  assert.deepEqual(paths("Wrote /srv/shop/PLAN.md."), ["/srv/shop/PLAN.md"]);
  assert.deepEqual(paths("See /srv/shop/PLAN.md, then ~/notes/todo.txt; done!"), ["/srv/shop/PLAN.md", "~/notes/todo.txt"]);
  assert.deepEqual(paths("(in /srv/shop/PLAN.md)"), ["/srv/shop/PLAN.md"]);
  assert.deepEqual(paths('"/srv/shop/a.json" and \'/srv/b.yaml\''), ["/srv/shop/a.json", "/srv/b.yaml"]);
  assert.deepEqual(paths("[/srv/a.md]"), ["/srv/a.md"]);
  assert.deepEqual(paths("Is it /srv/a.md?"), ["/srv/a.md"]);
  assert.deepEqual(paths("/srv/a.md…"), ["/srv/a.md"]);
  assert.deepEqual(paths("**/srv/a.md**"), ["/srv/a.md"], "in bold that wasn't parsed");
  assert.deepEqual(paths("line one\n/srv/a.md\nline three"), ["/srv/a.md"]);
});

test("a line and column after a path are linked with it, but aren't part of it", () => {
  assert.deepEqual(paths("at /srv/shop/app.ts:42"), ["/srv/shop/app.ts"]);
  assert.deepEqual(linked("at /srv/shop/app.ts:42"), ["/srv/shop/app.ts:42"]);
  assert.deepEqual(paths("at /srv/shop/app.ts:42:7."), ["/srv/shop/app.ts"]);
  assert.deepEqual(linked("at /srv/shop/app.ts:42:7."), ["/srv/shop/app.ts:42:7"]);
  assert.deepEqual(paths("lines /srv/shop/app.ts:10-20"), ["/srv/shop/app.ts"]);
  assert.deepEqual(paths("in /srv/a.md: the plan"), ["/srv/a.md"]);
});

test("URLs, folders, other types and words with slashes aren't paths", () => {
  assert.deepEqual(paths("https://example.com/docs/readme.md"), []);
  assert.deepEqual(paths("file://srv/a.md and //cdn.example.com/a.js"), []);
  assert.deepEqual(paths("and/or docs/plan.md"), [], "relative paths in text aren't linked");
  assert.deepEqual(paths("the folder /srv/shop/ and /srv/shop"), []);
  assert.deepEqual(paths("/usr/bin/env and /srv/logo.png and /srv/app.exe"), []);
  assert.deepEqual(paths("a~/b.md x/srv/a.md"), [], "inside a word");
  assert.deepEqual(paths("/"), []);
  assert.deepEqual(paths(""), []);
  assert.deepEqual(paths(null), []);
});

test("inline code names a file when it's all a path", () => {
  assert.equal(codePath("/srv/shop/PLAN.md"), "/srv/shop/PLAN.md");
  assert.equal(codePath("~/notes/todo.txt"), "~/notes/todo.txt");
  assert.equal(codePath("docs/plan.md"), "docs/plan.md");
  assert.equal(codePath("./src/app.ts:12"), "./src/app.ts");
  assert.equal(codePath("../NOTES.md"), "../NOTES.md");
  assert.equal(codePath("NOTES.md"), "NOTES.md", "a Markdown file on its own");
  assert.equal(codePath("DECISIONS.md:3"), "DECISIONS.md");
  assert.equal(codePath(" src/lib/view.js "), "src/lib/view.js");
  assert.equal(codePath("package.json"), null, "a bare name that isn't Markdown");
  assert.equal(codePath("cat docs/plan.md"), null, "a command");
  assert.equal(codePath("https://example.com/a.md"), null);
  assert.equal(codePath("mailto:a.md"), null);
  assert.equal(codePath("@scope/pkg.js"), null);
  assert.equal(codePath("~someone/a.md"), null);
  assert.equal(codePath("--out=dist/a.js"), null);
  assert.equal(codePath("src/components"), null, "a folder");
  assert.equal(codePath("src/logo.png"), null);
  assert.equal(codePath(""), null);
});

test("relative paths are resolved from a folder; '.' and '..' are worked out", () => {
  assert.equal(resolvePath("docs/plan.md", "/srv/shop"), "/srv/shop/docs/plan.md");
  assert.equal(resolvePath("docs/plan.md", "/srv/shop/"), "/srv/shop/docs/plan.md");
  assert.equal(resolvePath("./a/./b.md", "/srv"), "/srv/a/b.md");
  assert.equal(resolvePath("../x.md", "/srv/shop/docs"), "/srv/shop/x.md");
  assert.equal(resolvePath("../../../../x.md", "/srv/shop"), "/x.md", "never above /");
  assert.equal(resolvePath("a.md", "/"), "/a.md");
  assert.equal(resolvePath("a.md", "~/code"), "~/code/a.md");
  assert.equal(resolvePath("../../x.md", "~/a"), "~/../x.md", "past ~ is left for the machine");
  assert.equal(resolvePath("/srv//shop/./a.md", "/elsewhere"), "/srv/shop/a.md");
  assert.equal(resolvePath("~", null), "~");
  assert.equal(resolvePath("~/a.md", ""), "~/a.md");
  assert.equal(resolvePath("a.md", ""), null, "no folder to start from");
  assert.equal(resolvePath("a.md", null), null);
  assert.equal(resolvePath("", "/srv"), null);
});

test("where a link in a file goes", () => {
  assert.deepEqual(linkTarget("https://example.com/x", "/srv"), { kind: "web", url: "https://example.com/x" });
  assert.deepEqual(linkTarget("mailto:me@example.com", "/srv"), { kind: "web", url: "mailto:me@example.com" });
  assert.deepEqual(linkTarget("#set-up", "/srv"), { kind: "anchor", id: "set-up" });
  assert.deepEqual(linkTarget("#caf%C3%A9"), { kind: "anchor", id: "café" });
  assert.deepEqual(linkTarget("#"), { kind: "none" });
  assert.deepEqual(linkTarget("other.md", "/srv/shop"), { kind: "file", path: "/srv/shop/other.md", anchor: null });
  assert.deepEqual(linkTarget("../api/README.md#usage", "/srv/shop"), { kind: "file", path: "/srv/api/README.md", anchor: "usage" });
  assert.deepEqual(linkTarget("my%20notes.txt?raw=1", "/srv"), { kind: "file", path: "/srv/my notes.txt", anchor: null });
  assert.deepEqual(linkTarget("file:///srv/a.md"), { kind: "file", path: "/srv/a.md", anchor: null });
  assert.deepEqual(linkTarget("img/shot.png", "/srv"), { kind: "image", path: "/srv/img/shot.png" });
  assert.deepEqual(linkTarget("src/", "/srv"), { kind: "none" }, "a folder");
  assert.deepEqual(linkTarget("app.exe", "/srv"), { kind: "none" });
  assert.deepEqual(linkTarget("javascript:alert(1)", "/srv"), { kind: "none" });
  assert.deepEqual(linkTarget("ftp://x/a.md", "/srv"), { kind: "none" });
  assert.deepEqual(linkTarget("a.md", null), { kind: "none" }, "relative with no folder");
  assert.deepEqual(linkTarget("", "/srv"), { kind: "none" });
  assert.deepEqual(linkTarget(undefined, "/srv"), { kind: "none" });
});

test("heading ids as GitHub makes them, repeats numbered", () => {
  const slug = slugger();
  assert.equal(slug("Getting Started"), "getting-started");
  assert.equal(slug("What’s new? (v2.1)"), "whats-new-v21");
  assert.equal(slug("Usage"), "usage");
  assert.equal(slug("Usage"), "usage-1");
  assert.equal(slug("Usage"), "usage-2");
  assert.equal(slug("usage-1"), "usage-1-1");
  assert.equal(slug("snake_case and Ünïcode"), "snake_case-and-ünïcode");
  assert.equal(slug("  spaced  out "), "spaced--out");
  assert.equal(slugger()("Usage"), "usage", "each page its own");
});

test("file types: Markdown drawn, text as code in its language, images, the rest not shown", () => {
  assert.ok(isMarkdown("/a/PLAN.md") && isMarkdown("/a/x.MARKDOWN"));
  assert.ok(!isMarkdown("/a/x.txt"));
  for (const p of ["a.txt", "a.json", "a.yaml", "a.yml", "a.toml", "a.csv", "a.tsv", "a.log", "a.ts", "a.py", "a.rs", "a.sh", "A.MD"]) assert.ok(isTextPath(p), p);
  for (const p of ["a.png", "a.exe", "Makefile", "a", ".md", "/srv/.env", "a.md/"]) assert.ok(!isTextPath(p), p);
  assert.equal(langOf("a.ts"), "typescript");
  assert.equal(langOf("a.yml"), "yaml");
  assert.equal(langOf("a.toml"), "ini");
  assert.equal(langOf("a.log"), "");
  assert.equal(imageType("/a/shot.PNG"), "image/png");
  assert.equal(imageType("/a/logo.svg"), "image/svg+xml");
  assert.equal(imageType("/a/a.md"), null);
  assert.equal(baseName("/srv/shop/PLAN.md"), "PLAN.md");
  assert.equal(baseName("PLAN.md"), "PLAN.md");
  assert.equal(dirName("/srv/shop/PLAN.md"), "/srv/shop");
  assert.equal(dirName("/PLAN.md"), "/");
  assert.equal(dirName("~/PLAN.md"), "~");
  assert.equal(dirName("PLAN.md"), "");
});

test("sizes, keys and how often a file is looked at", () => {
  assert.equal(sizeText(1), "1 byte");
  assert.equal(sizeText(812), "812 bytes");
  assert.equal(sizeText(4200), "4.2 KB");
  assert.equal(sizeText(52000), "52 KB");
  assert.equal(sizeText(4_000_001), "4.0 MB");
  assert.notEqual(fileKey(null, "/a.md"), fileKey("devhost", "/a.md"));
  assert.equal(fileKey(null, "/a.md"), fileKey(null, "/a.md"));
  assert.ok(pollMs("devhost") > pollMs(null));
  assert.equal(pollMs(null), 2000);
});

test("a file shown as code is one block, whatever backticks it has", () => {
  assert.equal(asCodeBlock('{"a": 1}\n', "json"), '```json\n{"a": 1}\n```\n');
  const md = "text\n````\ninner\n````\n";
  const block = asCodeBlock(md, "");
  assert.ok(block.startsWith("`````\n") && block.endsWith("\n`````\n"), block);
  assert.equal(asCodeBlock("", ""), "```\n\n```\n");
});

// Markdown trees as remark makes them.
const text = (value) => ({ type: "text", value });
const para = (...children) => ({ type: "paragraph", children });
const root = (...children) => ({ type: "root", children });

test("paths in a message's tree become links; code blocks and links stay", () => {
  const tree = root(
    para(text("Review /srv/shop/PLAN.md:3, then "), { type: "inlineCode", value: "docs/next.md" }, text(".")),
    { type: "code", value: "/srv/shop/PLAN.md" },
    para({ type: "link", url: "https://x.dev", children: [text("/srv/x.md")] }),
    { type: "list", children: [{ type: "listItem", children: [para({ type: "strong", children: [text("~/a.txt")] })] }] },
    para({ type: "inlineCode", value: "npm test" }),
  );
  linkPaths(tree);
  const [p1, code, p3, list, p5] = tree.children;
  assert.deepEqual(p1.children.map((c) => c.type), ["text", "link", "text", "link", "text"]);
  assert.equal(p1.children[0].value, "Review ");
  assert.equal(p1.children[1].url, "/srv/shop/PLAN.md");
  assert.deepEqual(p1.children[1].children, [text("/srv/shop/PLAN.md:3")]);
  assert.deepEqual(p1.children[1].data.hProperties, { className: ["file-link"], dataPath: "/srv/shop/PLAN.md" });
  assert.equal(p1.children[2].value, ", then ");
  assert.equal(p1.children[3].data.hProperties.dataPath, "docs/next.md");
  assert.deepEqual(p1.children[3].children, [{ type: "inlineCode", value: "docs/next.md" }]);
  assert.equal(code.value, "/srv/shop/PLAN.md");
  assert.deepEqual(p3.children[0].children, [text("/srv/x.md")], "a link's text is left alone");
  assert.equal(list.children[0].children[0].children[0].children[0].type, "link");
  assert.deepEqual(p5.children, [{ type: "inlineCode", value: "npm test" }]);
});

test("GitHub's alerts become titled quotes; other quotes stay", () => {
  const tree = root(
    { type: "blockquote", children: [para(text("[!WARNING]\nBack up first."))] },
    { type: "blockquote", children: [para(text("[!tip]")), para(text("On its own line."))] },
    { type: "blockquote", children: [para(text("Just a [!NOTE] in passing."))] },
    { type: "blockquote", children: [para(text("[!UNKNOWN]\nNot one."))] },
  );
  markAlerts(tree);
  const [warn, tip, plain, unknown] = tree.children;
  assert.deepEqual(warn.data.hProperties.className, ["alert", "alert-warning"]);
  assert.deepEqual(warn.children[0].children, [text("Warning")]);
  assert.deepEqual(warn.children[1].children, [text("Back up first.")]);
  assert.deepEqual(tip.data.hProperties.className, ["alert", "alert-tip"]);
  assert.equal(tip.children.length, 2, "the marker's own paragraph goes");
  assert.deepEqual(tip.children[1].children, [text("On its own line.")]);
  assert.equal(plain.data, undefined);
  assert.equal(unknown.data, undefined);
});

test("headings get GitHub's ids, prefixed so none is one of the window's names", () => {
  const h = (tagName, ...children) => ({ type: "element", tagName, properties: {}, children });
  const tree = { type: "root", children: [h("h1", text("Plan")), h("h2", text("Set "), h("code", text("up"))), h("h2", text("Plan")), h("p", text("Plan"))] };
  idHeadings(tree);
  assert.deepEqual(tree.children.map((c) => c.properties.id), ["user-content-plan", "user-content-set-up", "user-content-plan-1", undefined]);
});

test("web addresses, with or without https, are for the browser; file names and paths aren't", () => {
  assert.equal(webUrl("https://example.com/docs/a.md"), "https://example.com/docs/a.md");
  assert.equal(webUrl("http://localhost:3000/x"), "http://localhost:3000/x");
  assert.equal(webUrl("example.com/docs/a.md"), "https://example.com/docs/a.md");
  assert.equal(webUrl("code.example.com/packages/Shop/blobs/main/--/src/cart.py"), "https://code.example.com/packages/Shop/blobs/main/--/src/cart.py");
  assert.equal(webUrl("docs.example.co.uk/guide#setup"), "https://docs.example.co.uk/guide#setup");
  assert.equal(webUrl("www.example.com"), "https://www.example.com");
  assert.equal(webUrl("example.com:8443/status"), "https://example.com:8443/status");
  assert.equal(webUrl("example.com/a.md)."), "https://example.com/a.md", "the sentence's punctuation left off");
  for (const notWeb of ["notes.md", "lib.rs", "example.com", "README.md/x", "config.json/a", "src/cart.py", "src/cart.py:229",
    "node_modules/foo.js", "a.b/c.md", "localhost:3000/x", "~/x.md", "/srv/shop/PLAN.md", "two words.com/x", "", null]) {
    assert.equal(webUrl(notWeb), null, String(notWeb));
  }
});

test("a web address in inline code or a link goes to the browser, not the viewer", () => {
  assert.equal(codePath("code.example.com/packages/Shop/src/cart.py"), null);
  assert.equal(codePath("https://example.com/a.md"), null);
  assert.equal(codePath("src/cart.py:229"), "src/cart.py", "a path is still a path");
  assert.deepEqual(linkTarget("code.example.com/packages/Shop/src/cart.py", "/srv/shop"), { kind: "web", url: "https://code.example.com/packages/Shop/src/cart.py" });
  assert.deepEqual(linkTarget("www.example.com", "/srv/shop"), { kind: "web", url: "https://www.example.com" });
  assert.deepEqual(linkTarget("docs/next.md", "/srv/shop"), { kind: "file", path: "/srv/shop/docs/next.md", anchor: null });
  const tree = root(para({ type: "inlineCode", value: "https://example.com/status" }, text(" and "), { type: "inlineCode", value: "example.com/docs/a.md" },
    text(" and "), { type: "inlineCode", value: "src/cart.py:229" }));
  linkPaths(tree);
  const [a, , b, , c] = tree.children[0].children;
  assert.equal(a.type, "link");
  assert.equal(a.url, "https://example.com/status");
  assert.equal(a.data, undefined, "not a file link");
  assert.deepEqual(a.children, [{ type: "inlineCode", value: "https://example.com/status" }]);
  assert.equal(b.url, "https://example.com/docs/a.md");
  assert.equal(c.data.hProperties.dataPath, "src/cart.py");
});
