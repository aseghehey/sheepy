// scripts/coverage.mjs: how lines count as tested, and how the suites add up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledCode, FLOORS, linesOf, addCoverage, windowFiles, pythonFiles, summary, logicCoverage, hiddenWindowCode, hiddenPythonCode, unreportedPython, unreportedWindow, pythonMeasuring, pythonReport,
  linkedSources, sourceMapFiles, buildModules, uncountedShipped, repositoryFiles, builtPages, inlinePageCode, shownPercent, print } from "../scripts/coverage.mjs";
import { isWindowFile } from "../scripts/window-files.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Istanbul's coverage of one file: statements at lines, and how often each ran.
const file = (statements) => ({
  statementMap: Object.fromEntries(statements.map(([line], i) => [i, { start: { line, column: 0 }, end: { line, column: 1 } }])),
  s: Object.fromEntries(statements.map(([, count], i) => [i, count])),
});

test("every part is held to at least 90% of its lines: the window, the helper's Python and the Rust side", () => {
  assert.deepEqual(FLOORS, { window: 90, helper: 90, rust: 90 });
});

test("a line is tested when any statement on it ran", () => {
  assert.deepEqual([...linesOf(file([[1, 0], [1, 3], [2, 0], [4, 1]]))], [[1, 3], [2, 0], [4, 1]]);
});

test("a line either suite ran is tested, and a line only one suite has still counts", () => {
  const files = new Map();
  addCoverage(files, { "/r/src/a.js": file([[1, 1], [2, 0], [3, 0]]) });
  addCoverage(files, { "/r/src/a.js": file([[2, 5], [3, 0], [9, 0]]), "/r/src/b.js": file([[1, 0]]) });
  assert.deepEqual(windowFiles(files), [{ file: "/r/src/a.js", tested: 2, total: 4 }, { file: "/r/src/b.js", tested: 0, total: 1 }]);
});

test("coverage.py's report gives each file's lines run and lines it could run", () => {
  const report = { files: { "/r/src-tauri/src/agents.py": { summary: { covered_lines: 30, num_statements: 40 } } } };
  assert.deepEqual(pythonFiles(report), [{ file: "/r/src-tauri/src/agents.py", tested: 30, total: 40 }]);
});

test("the summary puts the least tested first and totals by line, not by file", () => {
  const { rows, tested, total, percent } = summary([
    { file: "big", tested: 90, total: 100 },
    { file: "small", tested: 0, total: 10 },
    { file: "empty", tested: 0, total: 0 },
  ]);
  assert.deepEqual(rows.map((r) => [r.file, r.percent]), [["small", 0], ["big", 90], ["empty", 100]]);
  assert.equal(tested, 90);
  assert.equal(total, 110);
  assert.equal(percent.toFixed(2), "81.82");
});

test("a logic test's .ts file from src/ is counted by the lines Node ran, not a parse error", async (t) => {
  // Node runs .ts files by stripping their types; the report reads them as TypeScript.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-coverage-ts-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "src");
  mkdirSync(src);
  const core = join(src, "core.ts");
  writeFileSync(core, [
    "export interface Box { size: number }", //          1
    "export function size(name: string): number {", //   2
    "  const box = { size: name.length } as Box;", //    3
    "  return box.size;", //                              4
    "}", //                                               5
    "export function unused<T>(xs: T[]): T {", //         6
    "  return xs[0];", //                                 7
    "}", //                                               8
  ].join("\n"));
  writeFileSync(join(root, "run.mjs"), 'import { size } from "./src/core.ts"; size("ab");\n');
  const v8 = join(root, "v8");
  const ran = spawnSync(process.execPath, [join(root, "run.mjs")], { env: { ...process.env, NODE_V8_COVERAGE: v8 } });
  assert.equal(ran.status, 0, String(ran.stderr));
  const files = new Map();
  for (const map of await logicCoverage(v8, (file) => file.startsWith(`${src}/`))) addCoverage(files, map);
  assert.deepEqual(windowFiles(files), [{ file: core, tested: 2, total: 3 }]);
});

const HINT = "a coverage-ignore hint leaves code out of the measurement (a comment that only mentions one fails too: reword it, e.g. \"v8-ignore\")";
const VITEST_SKIPS = "vitest's coverage leaves out code under import.meta.vitest, _ts_decorate(...) and vite's generated __vite_ssr_ and __vite__cjsImport names: don't use them in the window's code";

test("a coverage-ignore hint in the window's code fails, naming its file and line", () => {
  const problems = hiddenWindowCode([
    { file: "src/a.js", text: "const a = 1;\n/* v8 ignore next */\nb();" },
    { file: "src/b.ts", text: "// c8 ignore start" },
    { file: "src/c.tsx", text: "x\ny\n/* istanbul ignore file */" },
    { file: "src/d.js", text: "/* node:coverage ignore next */" },
    { file: "src/ok.js", text: "// the v8 engine ignores nothing here; a v8-ignore hint isn't one" },
  ]);
  assert.deepEqual(problems, [`src/a.js:2: ${HINT}`, `src/b.ts:1: ${HINT}`, `src/c.tsx:3: ${HINT}`, `src/d.js:1: ${HINT}`]);
});

test("a hint split over lines fails at its first line, between comment markers too; a comment that only mentions one fails", () => {
  const problems = hiddenWindowCode([
    // The review's probe: ast-v8-to-istanbul reads the comment whole, so the file would vanish.
    { file: "src/split.js", text: "/*\n  v8\n  ignore file\n*/\nexport const x = 1;" },
    { file: "src/doc.js", text: "x;\n/**\n * c8\n * ignore next\n */\ny();" },
    { file: "src/lines.js", text: "// istanbul\n// ignore next\nz();" },
    { file: "src/mention.js", text: "// we never use v8 ignore here" },
  ]);
  assert.deepEqual(problems, [`src/split.js:2: ${HINT}`, `src/doc.js:3: ${HINT}`, `src/lines.js:1: ${HINT}`, `src/mention.js:1: ${HINT}`]);
});

test("the code vitest's coverage skips with no comment fails: import.meta.vitest, _ts_decorate, vite's generated names", () => {
  const problems = hiddenWindowCode([
    { file: "shared/meta.js", text: "if (import.meta.vitest) {} else {\n  run();\n}\nif (import . meta\n  .vitest) {}" },
    { file: "src/deco.ts", text: "a;\nb;\n_ts_decorate([x], C);" },
    { file: "src/ssr.js", text: "const __vite_ssr_import_0__ = 1;\nconst m = __vite__cjsImport0_react;" },
    { file: "src/ok.js", text: "import.meta.env.DEV; const vitest = 1; my_ts_decorate();" },
  ]);
  assert.deepEqual(problems, [
    `shared/meta.js:1: ${VITEST_SKIPS}`,
    `shared/meta.js:4: ${VITEST_SKIPS}`,
    `src/deco.ts:3: ${VITEST_SKIPS}`,
    `src/ssr.js:1: ${VITEST_SKIPS}`,
    `src/ssr.js:2: ${VITEST_SKIPS}`,
  ]);
});

test("the window's code is every JS or TS file outside the tests, the tools, the Rust side, the workflows, build output and top-level config", () => {
  const counted = ["src/App.tsx", "src/lib/a.js", "shared/format.js", "lib/x.mjs", "a.cts", "src/vite.config.ts", "src/lib/b.test.ts", "docs/demo.ts", "docs/a.config.js", "x.config.mts"];
  const notCounted = ["test/a.test.js", "ui-test/x.test.tsx", "scripts/coverage.mjs", "src-tauri/src/x.js", "dist/assets/a.js", "dist-ssr/a.js",
    "coverage/ui/a.js", "node_modules/x/a.js", "src/node_modules/x.js", ".git/hooks/a.js", "vite.config.ts", "vitest.config.ts", "src/styles.css", "README.md",
    // The review's cases: tools' config and the workflows' scripts aren't the window, so they can't lower its share.
    "eslint.config.js", "postcss.config.cjs", "tailwind.config.mjs", "playwright.config.ts", ".github/x.js", ".github/scripts/label.js",
    // The round-6 review's case: public/ is copied as it is (a script there fails instead), so a vendored library can't lower the share.
    "public/vendor/lib.min.js"];
  assert.deepEqual(counted.filter((path) => !isWindowFile(path)), []);
  assert.deepEqual(notCounted.filter((path) => isWindowFile(path)), []);
});

test("vitest's coverage counts the same files as isWindowFile", async () => {
  const { default: config } = await import("../vitest.config.ts");
  assert.deepEqual(config.test.coverage.include, ["**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}"]);
  assert.deepEqual(config.test.coverage.exclude, [
    "node_modules/**", ".git/**", "dist/**", "dist-ssr/**", "coverage/**", "src-tauri/target/**", "src-tauri/gen/**",
    "test/**", "ui-test/**", "scripts/**", "src-tauri/**", ".github/**", "public/**", "**/node_modules/**", "*.config.{js,ts,mjs,cjs}",
  ]);
});

test("a window file in neither suite's report fails, naming it", () => {
  const files = new Map([[join(ROOT, "src/App.tsx"), new Map()]]);
  assert.deepEqual(unreportedWindow(files, [join(ROOT, "src/App.tsx"), join(ROOT, "shared/x.js")]), [
    "shared/x.js: the window's code, but in neither suite's coverage report: vitest.config.ts and scripts/coverage.mjs disagree on which files count",
  ]);
});

test("a Python file coverage.py didn't report fails, naming it", () => {
  const report = { files: { "/r/src-tauri/src/agents.py": { summary: { covered_lines: 1, num_statements: 1 } } } };
  assert.deepEqual(unreportedPython(report, ["/r/src-tauri/src/agents.py", "/r/src-tauri/src/a+b.py"], "/r"), [
    "src-tauri/src/a+b.py: coverage.py didn't measure this file (it skips names with characters such as . + # in them), so it can't be counted; rename it",
  ]);
});

const hasCoveragePy = spawnSync("python3", ["-m", "coverage", "--version"], { stdio: "ignore" }).status === 0;

test("a Python file in a folder without __init__.py, which nothing runs, counts as 0 of its statements", { skip: !hasCoveragePy && "needs coverage.py" }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-coverage-py-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "src");
  mkdirSync(join(source, "tools"), { recursive: true });
  writeFileSync(join(source, "run.py"), "x = 1\n");
  writeFileSync(join(source, "tools", "fmt.py"), "a = 1\nb = 2\nc = 3\n");
  const out = join(root, "out");
  const measuring = pythonMeasuring(out, source);
  const ran = spawnSync("python3", [join(source, "run.py")], { env: { ...process.env, ...measuring.env } });
  assert.equal(ran.status, 0, String(ran.stderr));
  const files = pythonFiles(pythonReport(measuring, out)).sort((a, b) => a.file.localeCompare(b.file));
  assert.deepEqual(files, [
    { file: join(source, "run.py"), tested: 1, total: 1 },
    { file: join(source, "tools", "fmt.py"), tested: 0, total: 3 },
  ]);
});

test("coverage.py leaves out no line: a pragma split over two lines, or if TYPE_CHECKING: on a def line, still counts", { skip: !hasCoveragePy && "needs coverage.py" }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-coverage-py-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "src");
  mkdirSync(source);
  // The review's probes. Each def line runs when the file does; no body does.
  writeFileSync(join(source, "hidden.py"), [
    "def hidden(  # pragma", //                                      1
    "        nocover=None):", //                                      2
    "    a = 1", //                                                   3
    "    return a", //                                                4
    "", //                                                            5
    "", //                                                            6
    "def big():  # works even if TYPE_CHECKING: is set", //          7
    "    b = 2", //                                                   8
    "    return b", //                                                9
    "", //                                                           10
    "", //                                                           11
    "def plain():  # pragma: no cover", //                          12
    "    c = 3", //                                                  13
    "    return c", //                                               14
  ].join("\n") + "\n");
  const out = join(root, "out");
  const measuring = pythonMeasuring(out, source);
  const ran = spawnSync("python3", [join(source, "hidden.py")], { env: { ...process.env, ...measuring.env } });
  assert.equal(ran.status, 0, String(ran.stderr));
  const report = pythonReport(measuring, out);
  assert.deepEqual(pythonFiles(report), [{ file: join(source, "hidden.py"), tested: 3, total: 9 }]);
  assert.deepEqual(report.files[join(source, "hidden.py")].excluded_lines, []);
});

/** Runs git in `root`, failing the test if git does. */
function git(root, ...args) {
  const ran = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
}

/** A git repository at a new temporary path with `files` ({ path: text }) and symbolic `links` ({ path: target }), none of them committed. */
function repository(t, files, links = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-coverage-repo-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  for (const [file, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    symlinkSync(target, join(root, file));
  }
  git(root, "init", "-q");
  return root;
}

const LINKED = "a symbolic link to code: the coverage tools and this check don't follow links alike, so the code behind it could ship unmeasured; put the file itself here";
const LINKED_FOLDER = "a symbolic link to a folder with code in it: the coverage tools and this check don't follow links alike, so that code could ship unmeasured; put the folder itself here";
const LINKED_LOOP = "a symbolic link that doesn't resolve (it loops back to itself), so this check can't tell what it hides: remove it, or point it at the file";

test("a symbolic link to code or a folder in the window's folders or among the helper's Python fails, named; to a doc, or in dependencies and build output, it doesn't", (t) => {
  const root = repository(t, { "src/real.js": "", "scripts/x.mjs": "", "src-tauri/src/agents.py": "", "node_modules/pkg/bin.js": "", "AGENTS.md": "", "README.md": "", "src/logo.svg": "", "assets/logo.png": "", "assets/icons/a.svg": "" }, {
    "src/linked.js": "../scripts/x.mjs",
    "shared": "src",
    "src-tauri/src/helper.py": "agents.py",
    "node_modules/.bin/pkg": "../pkg/bin.js",
    "dist/latest": "..",
    "scripts/alias.mjs": "x.mjs",
    // Code by its target, or by its own name when its target isn't there.
    "src/data.json": "../scripts/x.mjs",
    "src/gone.ts": "missing.ts",
    // The round-5 review's case: a link to a doc (an agents' convention) or an image hides no code.
    "CLAUDE.md": "AGENTS.md",
    "docs/README.md": "../README.md",
    "src/icon.svg": "logo.svg",
    // The round-6 review's case: a folder of images hides no code, and a folder link with code is named as one.
    "src/img": "../assets",
  });
  assert.deepEqual(linkedSources(root), [
    `shared: ${LINKED_FOLDER}`,
    `src-tauri/src/helper.py: ${LINKED}`,
    `src/data.json: ${LINKED}`,
    `src/gone.ts: ${LINKED}`,
    `src/linked.js: ${LINKED}`,
  ]);
});

test("a symbolic link that loops is named, not a crash", (t) => {
  // The round-6 review's case: a link left pointing at itself after a move.
  const root = repository(t, {}, { "src/loop.ts": "loop.ts", "docs/a": "b", "docs/b": "a" });
  assert.deepEqual(linkedSources(root), [`docs/a: ${LINKED_LOOP}`, `docs/b: ${LINKED_LOOP}`, `src/loop.ts: ${LINKED_LOOP}`]);
});

const SOURCE_MAP = "a source map comment: the coverage tools remap the file through it, so it could fold the file's lines into a few; remove it";

test("a source map comment in the window's code or the helper's Python fails, named: the tools remap through it", () => {
  // The review's probe: a map that folds a 100-line file into one line.
  assert.deepEqual(hiddenWindowCode([
    { file: "src/smap.js", text: "run();\n//# sourceMappingURL=smap.js.map" },
    { file: "src/inline.ts", text: "/*# sourceMappingURL=data:application/json;base64,e30= */" },
    { file: "src/old.js", text: "x;\ny;\n//@ sourceMappingURL=old.js.map" },
  ]), [`src/smap.js:2: ${SOURCE_MAP}`, `src/inline.ts:1: ${SOURCE_MAP}`, `src/old.js:3: ${SOURCE_MAP}`]);
  assert.deepEqual(hiddenPythonCode([
    { file: "src-tauri/src/agents.py", text: "x = 1\n# sourceMappingURL=agents.py.map\n" },
    // Only source maps: the window's rules aren't Python's.
    { file: "src-tauri/src/ok.py", text: "# v8 ignore next: not a hint here\nimport_meta_vitest = 1\n" },
  ]), [`src-tauri/src/agents.py:2: ${SOURCE_MAP}`]);
});

test("a .map file outside dependencies and build output fails, named", (t) => {
  const why = "a source map file: the coverage tools remap code through a map, so it could fold a file's lines into a few; remove it";
  const root = repository(t, {
    ".gitignore": "node_modules/\ndist/\ncoverage/\nsrc-tauri/target/\n",
    "src/smap.js.map": "{}", "docs/x.map": "{}", "src-tauri/src/a.py.map": "{}",
    "dist/assets/index.js.map": "{}", "node_modules/pkg/i.js.map": "{}", "coverage/ui/a.map": "{}", "src-tauri/target/x.map": "{}", "src/node_modules/y.map": "{}",
    "src/map.js": "", "src/mapping.json": "{}",
  });
  assert.deepEqual(sourceMapFiles(root), [`docs/x.map: ${why}`, `src-tauri/src/a.py.map: ${why}`, `src/smap.js.map: ${why}`]);
});

const SHIPPED_UNCOUNTED = "the window's build ships this code, but it isn't counted as the window's (scripts/window-files.mjs leaves its folder out, or it is outside the repository): move it into the window's folders";
const SHIPPED_UNLISTED = "the window's build ships this code, but git doesn't list the file (it is ignored, or in a submodule), so no report counts it: commit it, or generate it where git sees it";
const PUBLIC_SCRIPT = "a script in public/, which the window's build ships as is and no part counts: add it as an npm dependency, or move it into src/ and test it";
const SHIPPED_UNSEEN = "the window's build ships this virtual module (code a plugin makes, not a file), which neither suite's coverage can count: put the code in a JS or TS file the window imports";
const INLINE_SCRIPT = "an inline <script> ships code that neither suite's coverage can count: move it into a JS or TS file and load it with <script src=...>";

test("a module the window's build ships that no report counts fails, named: from an excluded folder, outside the repository, a worker's or virtual", () => {
  const root = "/r";
  const ids = [
    "/r/index.html", "/r/src/main.tsx", "/r/src/styles.css", "/r/assets/logo.svg", "\0vite/preload-helper.js", "\0vite/modulepreload-polyfill.js",
    "/r/node_modules/react/index.js", "/r/node_modules/x/y.js?commonjs-entry",
    // The round-3 review's cases.
    "/r/scripts/shared.mjs", "/r/src-tauri/x.js", "/r/test/fixtures/data.js", "/elsewhere/lib.js", "/r/eslint.config.js", "\0virtual:plugin-code",
    // A worker runs its file as code: one from scripts/ fails, once, by its file.
    "/r/scripts/w.js?worker", "/r/scripts/w.js", "/r/scripts/sw.js?sharedworker", "/r/scripts/u.js?worker&url",
    // The round-5 review's cases: a window file git doesn't list isn't counted (a ?url one is judged as the asset it emits).
    "/r/src/routeTree.gen.ts", "/r/src/vendor/lib/index.js",
    // The round-6 review's case: a script vendored into public/.
    "/r/public/vendor/lib.min.js",
    // The round-7 review's cases: a script forced inline ships in the chunk, with no asset to read.
    "/r/scripts/inl.js?url&inline", "/r/scripts/i.js?inline",
  ];
  assert.deepEqual(uncountedShipped(ids, root, new Set(["src/main.tsx"])), [
    `../elsewhere/lib.js: ${SHIPPED_UNCOUNTED}`,
    `\\0virtual:plugin-code: ${SHIPPED_UNSEEN}`,
    `eslint.config.js: ${SHIPPED_UNCOUNTED}`,
    `public/vendor/lib.min.js: ${PUBLIC_SCRIPT}`,
    `scripts/i.js: ${SHIPPED_UNCOUNTED}`,
    `scripts/inl.js: ${SHIPPED_UNCOUNTED}`,
    `scripts/shared.mjs: ${SHIPPED_UNCOUNTED}`,
    `scripts/sw.js: ${SHIPPED_UNCOUNTED}`,
    `scripts/u.js: ${SHIPPED_UNCOUNTED}`,
    `scripts/w.js: ${SHIPPED_UNCOUNTED}`,
    `src-tauri/x.js: ${SHIPPED_UNCOUNTED}`,
    `src/routeTree.gen.ts: ${SHIPPED_UNLISTED}`,
    `src/vendor/lib/index.js: ${SHIPPED_UNLISTED}`,
    `test/fixtures/data.js: ${SHIPPED_UNCOUNTED}`,
  ]);
});

test("honest Vite code passes the shipped-module check: ?url of an asset, ?raw and ?inline imports, inline CSS, the bundler's helpers, a counted worker or worklet", () => {
  // The round-4 review's cases: none of these is code a test could count, or it is counted.
  const ids = [
    "/r/assets/logo.png?url", "/r/docs/usage.md?raw", "/r/src/p.css?inline", "/r/index.html?html-proxy&inline-css&index=0.css",
    "/r/scripts/notes.js?raw",
    "\0rolldown_dynamic_import_helper.js", "\0rolldown/runtime.js", "\0vite/dynamic-import-helper.js", "\0vite/wasm-helper.js",
    "/r/src/w.js?worker", "/r/src/w.js?worker&url", "/r/src/w.js?worker_file&type=module", "/r/src/worklet.js?url",
  ];
  assert.deepEqual(uncountedShipped(ids, "/r", new Set(["src/w.js", "src/worklet.js"])), []);
});

test("an inline <script> with content in the window's page fails, named, module or classic; a src script, an empty one and <style> don't", () => {
  const page = [
    "<!doctype html>", //                                                         1
    "<style>body { margin: 0 }</style>", //                                       2
    '<script>document.documentElement.dataset.theme = "dark";</script>', //       3: the review's theme-flash guard
    '<script type="module">', //                                                  4
    "  start();", //                                                              5
    "</script>", //                                                               6
    '<script type="module" src="/src/main.tsx"></script>', //                     7
    "<script> </script>", //                                                      8
  ].join("\n");
  assert.deepEqual(inlinePageCode([{ file: "index.html", text: page }]), [`index.html:3: ${INLINE_SCRIPT}`, `index.html:4: ${INLINE_SCRIPT}`]);
});

const EVENT_HANDLER = "an inline event handler (an on...= attribute) ships code that neither suite's coverage can count: attach it from a JS or TS file with addEventListener";

test("the page scan skips comments and data scripts, and fails code in an event handler or behind a data-src", () => {
  // The round-5 review's cases.
  const page = [
    "<!doctype html>", //                                                                1
    "<!-- <script>old()</script> -->", //                                               2: commented out
    '<script type="application/ld+json">{"@type": "WebApplication"}</script>', //         3: data
    '<script type="importmap">{"imports": {}}</script>', //                              4: data
    "<script type='application/json' id=boot>{}</script>", //                           5: data
    '<script data-src="x.js">run()</script>', //                                        6: code: data-src isn't src
    '<body onload="start()">', //                                                       7: a handler
    '<button title="a > b" onclick=\'go()\'>Go</button>', //                            8: a handler past a quoted >
    '<SCRIPT TYPE="text/javascript">x()</SCRIPT>', //                                   9: code, any case
    '<script type="module" src="/src/main.tsx" onerror="fallback()"></script>', //       10: a handler on a src script
    "<!--", //                                                                          11: a comment over lines
    "<script>old()</script>", //                                                        12
    "-->", //                                                                           13
    '<style>/* <script>not()</script> */</style>', //                                    14: style text
    '<p data-onload="x" class="online">', //                                            15: not handlers
  ].join("\n");
  assert.deepEqual(inlinePageCode([{ file: "public/splash.html", text: page }]), [
    `public/splash.html:6: ${INLINE_SCRIPT}`,
    `public/splash.html:7: ${EVENT_HANDLER}`,
    `public/splash.html:8: ${EVENT_HANDLER}`,
    `public/splash.html:9: ${INLINE_SCRIPT}`,
    `public/splash.html:10: ${EVENT_HANDLER}`,
  ]);
});

test("the window's real build reads imports from scripts/, a worker's too, and the page's inline scripts, and they fail; honest forms pass", async (t) => {
  // The round-3 review's probe: src/ imports a module from scripts/, which vite bundles and neither suite counts.
  // The round-4 review's: a worker's import from scripts/, a classic inline script, and honest ?url, ?raw, inline CSS, a dynamic import.
  const root = repository(t, {
    "index.html": [
      "<!doctype html><html><head><style>body{margin:0}</style>", //            1
      '<script>window.CLASSIC = 1;</script>', //                                 2
      '<script type="module">console.log("inline")</script>', //               3
      '</head><body><script type="module" src="/src/main.js"></script></body></html>', // 4
    ].join("\n"),
    "src/main.js": [
      'import { shared } from "../scripts/shared.mjs";',
      'import logo from "../assets/logo.png?url";',
      'import text from "./doc.md?raw";',
      'import css from "./p.css?inline";',
      'const lang = String(Date.now() % 2 ? "en" : "fr");',
      "import(`./locales/${lang}.js`).then(console.log);",
      'const worker = new Worker(new URL("./w.js", import.meta.url), { type: "module" });',
      "shared(logo, text, css, worker);",
    ].join("\n"),
    "src/locales/en.js": "export default 1;\n", "src/locales/fr.js": "export default 2;\n",
    "src/doc.md": "# doc\n", "src/p.css": "a { color: red }\n", "assets/logo.png": "PNG",
    "src/w.js": 'import { tool } from "../scripts/wtool.mjs";\nself.onmessage = () => tool();\n',
    "scripts/shared.mjs": "export function shared() {\n  console.log(1);\n}\n",
    "scripts/wtool.mjs": "export function tool() {\n  console.log(2);\n}\n",
  });
  const modules = await buildModules(root, false);
  assert.deepEqual(uncountedShipped(modules, root), [`scripts/shared.mjs: ${SHIPPED_UNCOUNTED}`, `scripts/wtool.mjs: ${SHIPPED_UNCOUNTED}`]);
  assert.deepEqual(inlinePageCode(builtPages(modules, root)), [`index.html:2: ${INLINE_SCRIPT}`, `index.html:3: ${INLINE_SCRIPT}`]);
});

test("the window's build ships code git doesn't list, and it fails, named: a gitignored generated file, a submodule's", async (t) => {
  // The round-5 review's probe: src/logs/ is ignored by .gitignore's unanchored logs/, and src/vendor/lib is a submodule.
  const root = repository(t, {
    ".gitignore": "logs/\n",
    "index.html": '<!doctype html><script type="module" src="/src/main.js"></script>',
    "src/main.js": 'import { gen } from "./logs/gen.ts";\nimport { vendor } from "./vendor/lib/index.js";\ngen(vendor);\n',
    "src/logs/gen.ts": "export const gen = (x: unknown) => console.log(x);\n",
    "src/vendor/lib/index.js": "export const vendor = 1;\n",
  });
  const lib = join(root, "src/vendor/lib");
  git(lib, "init", "-q");
  git(lib, "add", "index.js");
  git(lib, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "lib");
  git(root, "add", "src/vendor/lib");
  const modules = await buildModules(root, false);
  assert.deepEqual(uncountedShipped(modules, root), [`src/logs/gen.ts: ${SHIPPED_UNLISTED}`, `src/vendor/lib/index.js: ${SHIPPED_UNLISTED}`]);
});

test("the window's build ships its public folder's files and scripts it emits as assets; their code fails, named", async (t) => {
  // The round-5 review's probes: a splash page vite copies from public/, and a worklet loaded by ?url.
  // The round-6 review's: a worklet loaded by new URL(..., import.meta.url), small enough that vite would inline it, and a script vendored into public/.
  const root = repository(t, {
    "index.html": '<!doctype html><script type="module" src="/src/main.js"></script>',
    "src/main.js": [
      'import worklet from "../scripts/worklet.js?url";',
      'import counted from "./paint.js?url";',
      "CSS.paintWorklet?.addModule(worklet + counted);",
      'audioWorklet.addModule(new URL("../scripts/audio.js", import.meta.url));',
      'audioWorklet.addModule(new URL("./tone.js", import.meta.url));',
      'document.body.style.background = `url(${new URL("./logo.png", import.meta.url)})`;',
      'import forced from "../scripts/forced.js?url&inline";',
      "audioWorklet.addModule(forced);",
    ].join("\n"),
    "src/paint.js": "registerPaint('x', class {});\n",
    "src/tone.js": "registerProcessor('t', class {});\n",
    "src/logo.png": "PNG",
    "scripts/worklet.js": "registerProcessor('x', class {});\n",
    "scripts/audio.js": "registerProcessor('a', class {});\n",
    "scripts/forced.js": "registerProcessor('f', class {});\n",
    "public/splash.html": '<!doctype html>\n<script>window.SPLASH = 1;</script>\n',
    "public/favicon.svg": "<svg/>",
    "public/vendor/lib.min.js": "var lib=1;\n",
  });
  const modules = await buildModules(root, false);
  assert.deepEqual(uncountedShipped(modules, root), [
    `public/vendor/lib.min.js: ${PUBLIC_SCRIPT}`,
    `scripts/audio.js: ${SHIPPED_UNCOUNTED}`,
    `scripts/forced.js: ${SHIPPED_UNCOUNTED}`,
    `scripts/worklet.js: ${SHIPPED_UNCOUNTED}`,
  ]);
  assert.deepEqual(inlinePageCode(builtPages(modules, root)), [`public/splash.html:2: ${INLINE_SCRIPT}`]);
});

const BUNDLED = "Tauri bundles this into the app, and no part counts it: embed it with include_str! where a part counts it (the helper's Python in src-tauri/src, the window's JS or TS in its folders)";

test("code Tauri bundles as a resource or sidecar fails, named by its config line, in every tauri*.conf.json; images, data and folders without code pass", (t) => {
  // The round-6 review's case: a second Python helper or a webview script listed in bundle.resources ships unseen.
  const root = repository(t, {
    "src-tauri/tauri.conf.json": [
      "{", //                                                      1
      '  "bundle": {', //                                          2
      '    "resources": [', //                                     3
      '      "resources/helper2.py",', //                          4: code
      '      "icons/logo.png",', //                                5
      '      "data/",', //                                         6: a folder of data
      '      "assets/",', //                                       7: a folder with code in it
      '      "scripts/*"', //                                      8: a glob over code
      "    ]", //                                                  9
      "  }", //                                                    10
      "}", //                                                      11
    ].join("\n"),
    // The macOS config, which Tauri merges in on a Mac (the release's build), with resources' source → target form.
    "src-tauri/tauri.macos.conf.json": '{\n  "bundle": {\n    "resources": { "inject/init.js": "init.js", "notes.md": "notes.md" }\n  }\n}\n',
    "src-tauri/tauri.dev.conf.json": '{ "build": { "devUrl": "http://localhost:1420" } }',
    "src-tauri/resources/helper2.py": "print(1)\n", "src-tauri/icons/logo.png": "PNG", "src-tauri/data/a.json": "{}",
    "src-tauri/assets/a.png": "PNG", "src-tauri/assets/deep/run.mjs": "x()\n", "src-tauri/scripts/a.sh": "", "src-tauri/scripts/b.ts": "",
    "src-tauri/inject/init.js": "x()\n", "src-tauri/notes.md": "",
    // Config formats this check doesn't read; the round-7 review's case: a platform TOML Tauri merges in.
    "src-tauri/Tauri.toml": "[bundle]\n",
    "src-tauri/Tauri.macos.toml": '[bundle]\nresources = ["extra/helper3.py"]\n',
    "src-tauri/tauri.linux.conf.json5": "{}",
  });
  const unread = "a Tauri config this check can't read, so code it bundles could ship unseen: write it as src-tauri/tauri*.conf.json";
  assert.deepEqual(bundledCode(root), [
    `src-tauri/Tauri.macos.toml: ${unread}`,
    `src-tauri/Tauri.toml: ${unread}`,
    `src-tauri/tauri.linux.conf.json5: ${unread}`,
    `src-tauri/tauri.conf.json:4: bundle.resources "resources/helper2.py": ${BUNDLED}`,
    `src-tauri/tauri.conf.json:7: bundle.resources "assets/": ${BUNDLED}`,
    `src-tauri/tauri.conf.json:8: bundle.resources "scripts/*": ${BUNDLED}`,
    `src-tauri/tauri.macos.conf.json:3: bundle.resources "inject/init.js": ${BUNDLED}`,
  ]);
  assert.deepEqual(bundledCode(ROOT), [], "today's app bundles no code this way");
});

const SIDECAR_UNLISTED = "Tauri bundles a sidecar program (<path>-<target triple>) git doesn't list, such as one the build makes, so this check can't see whether it is code no part counts: commit the program, or ship the code where a part counts it";

test("a sidecar fails when the program Tauri bundles for it (<path>-<target triple>) is a script or isn't in git; a binary passes, and so does a build script beside it", (t) => {
  // The round-7 review's cases: Tauri bundles exactly binaries/x-<triple>[.exe] for "binaries/x" (tauri-utils resources.rs).
  const root = repository(t, {
    ".gitignore": "src-tauri/binaries/ignored-*\n",
    "src-tauri/tauri.conf.json": [
      "{", //                                                                    1
      '  "bundle": {', //                                                        2
      '    "externalBin": [', //                                                 3
      '      "binaries/pyside",', //                                             4: a committed Python script
      '      "binaries/built",', //                                              5: made by the build, not in git
      '      "binaries/ignored",', //                                            6: on disk, but ignored
      '      "binaries/tool"', //                                                7: a binary, with its build script beside it
      "    ]", //                                                                8
      "  }", //                                                                  9
      "}", //                                                                    10
    ].join("\n"),
    "src-tauri/binaries/pyside-aarch64-apple-darwin": "#!/usr/bin/env python3\nprint(1)\n",
    "src-tauri/binaries/ignored-aarch64-apple-darwin": "ELF",
    "src-tauri/binaries/tool-aarch64-apple-darwin": "\u007fELF\u0002",
    "src-tauri/binaries/tool-x86_64-pc-windows-msvc.exe": "MZ",
    "src-tauri/binaries/tool-build.py": "print('builds tool')\n",
  });
  assert.deepEqual(bundledCode(root), [
    `src-tauri/tauri.conf.json:4: bundle.externalBin "binaries/pyside": ${BUNDLED}`,
    `src-tauri/tauri.conf.json:5: bundle.externalBin "binaries/built": ${SIDECAR_UNLISTED}`,
    `src-tauri/tauri.conf.json:6: bundle.externalBin "binaries/ignored": ${SIDECAR_UNLISTED}`,
  ]);
});

test("today's window build ships only code the window's coverage counts", async () => {
  const modules = await buildModules(ROOT);
  assert.deepEqual(uncountedShipped(modules, ROOT), []);
  assert.deepEqual(inlinePageCode(builtPages(modules, ROOT)), []);
});

test("the repository's files are what git lists: tracked and new files, not ignored ones, nested repositories or deleted files", (t) => {
  // The round-4 review's case: an untracked nested worktree inside the checkout counted as window code at 0%.
  const root = repository(t, { ".gitignore": "dist/\n", "src/App.tsx": "", "src/gone.js": "", "dist/a.js": "", "src/new.js": "" });
  git(root, "add", ".gitignore", "src/App.tsx", "src/gone.js");
  unlinkSync(join(root, "src/gone.js"));
  const nested = join(root, ".claude/worktrees/x");
  mkdirSync(join(nested, "src"), { recursive: true });
  writeFileSync(join(nested, "src/App.tsx"), "");
  git(nested, "init", "-q");
  assert.deepEqual(repositoryFiles(root), [".gitignore", "src/App.tsx", "src/new.js"]);
});

test("a node_modules, linked or not, and cargo's home inside the checkout aren't the repository's files", (t) => {
  // The round-5 review's cases: .gitignore's node_modules/ matches folders only, so a linked one was listed;
  // a project-local CARGO_HOME put every dependency's .rs and .js file in the repository.
  const deps = mkdtempSync(join(tmpdir(), "sheepy-coverage-deps-"));
  t.after(() => rmSync(deps, { recursive: true, force: true }));
  const root = repository(t, {
    ".gitignore": "node_modules/\n",
    "src/App.tsx": "",
    "src/node_modules/x.js": "",
    ".cargo/registry/src/index.crates.io-1/tauri-2.9.0/scripts/bundle.global.js": "",
    ".cargo/registry/src/index.crates.io-1/tauri-2.9.0/src/lib.rs": "",
  }, { node_modules: deps });
  assert.deepEqual(repositoryFiles(root, { CARGO_HOME: join(root, ".cargo") }), [".gitignore", "src/App.tsx"]);
  assert.deepEqual(repositoryFiles(root, { HOME: root }), [".gitignore", "src/App.tsx"]);
  // With cargo's home elsewhere, a .cargo folder here is the repository's.
  assert.ok(repositoryFiles(root, { CARGO_HOME: deps }).includes(".cargo/registry/src/index.crates.io-1/tauri-2.9.0/src/lib.rs"));
});

test("the printed share is rounded down, so a part under its floor never prints as the floor", (t) => {
  assert.equal(shownPercent((100 * 4499) / 4999), "89.99");
  assert.equal(shownPercent(90), "90.00");
  assert.equal(shownPercent((100 * 3347) / 3643), "91.87");
  const logs = t.mock.method(console, "log", () => {});
  const passes = print("window", summary([{ file: join(ROOT, "src/a.js"), tested: 4499, total: 4999 }]));
  assert.equal(passes, false);
  assert.equal(logs.mock.calls.at(-1).arguments[0], "window lines tested: 89.99% (4499 of 4999); the floor is 90%.");
});
