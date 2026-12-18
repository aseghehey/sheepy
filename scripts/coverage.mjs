// How much of the code the tests run, by line, and the floor CI holds each
// part to. `npm run coverage` runs the screen tests with vitest's coverage
// (coverage/ui), then this: the logic tests with Node's own V8 coverage, and
// with coverage.py for the helper's Python they start, then the report.
//   - The window (every JS or TS file scripts/window-files.mjs counts): a
//     line counts as tested when either suite ran it.
//   - The helper (every .py file under src-tauri/src), run by the logic
//     tests. Measured when `python3 -m coverage` is there, which CI requires.
//     coverage.py's own exclusions are off, so every line counts.
// It also fails, naming file:line, on what makes the window's tools leave
// code out (their ignore hints, the names vitest skips, source maps), on a
// window file missing from the report, on a Python file coverage.py didn't
// report, on code the window's build ships that isn't counted as the
// window's (also an inline <script> or event handler in a page it ships),
// on a symbolic link to code in the window's folders or src-tauri/src, and
// on code Tauri bundles into the app as a resource or sidecar.
// The repository's files are the ones git lists (tracked, and new ones it
// doesn't ignore), dependencies and cargo's home aside; the window's counted
// code is its files among them.
// The Rust side is measured in CI's rust job: cargo llvm-cov, then
// scripts/rust-coverage.mjs, held to FLOORS.rust here.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import astV8ToIstanbul from "ast-v8-to-istanbul";
import { parseAstAsync } from "vitest/node";
import { build } from "vite";
import { isIn, isNotWindowFolder, isScript, isWindowFile } from "./window-files.mjs";

/** The least share of lines the tests must run, in percent, for each part. */
export const FLOORS = { window: 90, helper: 90, rust: 90 };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** The helper's Python, from the repository. */
const PY_FOLDER = "src-tauri/src";
const PY_SRC = join(ROOT, PY_FOLDER);
const OUT = join(ROOT, "coverage");

/**
 * A source map comment. Both suites' coverage remaps a file through the map
 * it points to (inline, or a .map file), so a map can fold a whole file into
 * one line. The helper's Python is held to the same rule.
 */
const SOURCE_MAP = { pattern: /\bsourceMappingURL\b/g, why: "a source map comment: the coverage tools remap the file through it, so it could fold the file's lines into a few; remove it" };
/**
 * What makes the window's coverage tools leave code out, matched over a
 * whole file. The ignore hints ast-v8-to-istanbul honors (its
 * src/ignore-hints.ts; it reads each comment whole, so the words may be on
 * different lines, between comment markers). The code vitest's v8 provider
 * skips with no comment (ignoreNode in its dist/provider.js):
 * `if (import.meta.vitest)`, `_ts_decorate(...)` and vite's generated names.
 * And source maps.
 */
const WINDOW_HIDING = [
  { pattern: /(?:istanbul|[cv]8|node:coverage)[\s*/]+ignore\b/g, why: "a coverage-ignore hint leaves code out of the measurement (a comment that only mentions one fails too: reword it, e.g. \"v8-ignore\")" },
  { pattern: /\bimport\s*\.\s*meta\s*\.\s*vitest\b|\b_ts_decorate\b|\b__vite_ssr_|\b__vite__cjsImport/g, why: "vitest's coverage leaves out code under import.meta.vitest, _ts_decorate(...) and vite's generated __vite_ssr_ and __vite__cjsImport names: don't use them in the window's code" },
  SOURCE_MAP,
];
const PYTHON_HIDING = [SOURCE_MAP];
/**
 * A coverage.py exclusion pattern that never matches. As exclude_lines it
 * replaces coverage.py's defaults (`# pragma: no cover`, `if TYPE_CHECKING:`
 * and `...` stubs, matched across lines), so no line is left out.
 */
const EXCLUDE_NOTHING = "(?!)";
const UNREPORTED = "coverage.py didn't measure this file (it skips names with characters such as . + # in them), so it can't be counted; rename it";
const NOT_IN_WINDOW_REPORT = "the window's code, but in neither suite's coverage report: vitest.config.ts and scripts/coverage.mjs disagree on which files count";
const LINKED = "a symbolic link to code: the coverage tools and this check don't follow links alike, so the code behind it could ship unmeasured; put the file itself here";
const LINKED_FOLDER = "a symbolic link to a folder with code in it: the coverage tools and this check don't follow links alike, so that code could ship unmeasured; put the folder itself here";
const LINKED_LOOP = "a symbolic link that doesn't resolve (it loops back to itself), so this check can't tell what it hides: remove it, or point it at the file";
const MAP_FILE = "a source map file: the coverage tools remap code through a map, so it could fold a file's lines into a few; remove it";
const SHIPPED_UNCOUNTED = "the window's build ships this code, but it isn't counted as the window's (scripts/window-files.mjs leaves its folder out, or it is outside the repository): move it into the window's folders";
const SHIPPED_UNLISTED = "the window's build ships this code, but git doesn't list the file (it is ignored, or in a submodule), so no report counts it: commit it, or generate it where git sees it";
const PUBLIC_SCRIPT = "a script in public/, which the window's build ships as is and no part counts: add it as an npm dependency, or move it into src/ and test it";
const BUNDLED = "Tauri bundles this into the app, and no part counts it: embed it with include_str! where a part counts it (the helper's Python in src-tauri/src, the window's JS or TS in its folders)";
const SIDECAR_UNLISTED = "Tauri bundles a sidecar program (<path>-<target triple>) git doesn't list, such as one the build makes, so this check can't see whether it is code no part counts: commit the program, or ship the code where a part counts it";
const UNREAD_CONFIG = "a Tauri config this check can't read, so code it bundles could ship unseen: write it as src-tauri/tauri*.conf.json";
const SHIPPED_UNSEEN = "the window's build ships this virtual module (code a plugin makes, not a file), which neither suite's coverage can count: put the code in a JS or TS file the window imports";
/**
 * The helper modules the bundler adds itself (vite's in its dist/node, and
 * rolldown's runtime and dynamic-import helper); their code isn't the
 * window's. Any other "\0" module is a plugin's, and fails.
 */
const BUNDLER_MODULES = [
  "\0vite/preload-helper.js",
  "\0vite/modulepreload-polyfill.js",
  "\0vite/dynamic-import-helper.js",
  "\0vite/wasm-helper.js",
  "\0rolldown/runtime.js",
  "\0rolldown_dynamic_import_helper.js",
];
/**
 * The ?query keys with which an imported script ships as code the build
 * reads from the module, not from an emitted asset: run in a worker (vite's
 * worker plugin), or inlined (?inline, ?url&inline, a data: URL). ?raw
 * gives it as a string; a ?url or new URL(..., import.meta.url) file ships
 * as an asset, read from what the build emits.
 */
const CODE_QUERIES = ["worker", "sharedworker", "worker_file", "inline"];
/** The folder whose files vite copies into the app as they are (vite's publicDir). */
const PUBLIC_FOLDER = "public";
/** Where Tauri's config lists files it bundles into the app: resources, and sidecar programs. */
const BUNDLE_KEYS = ["resources", "externalBin"];
/** The Tauri configs this check reads, in src-tauri: tauri.conf.json, and the platform ones Tauri merges in (tauri.macos.conf.json...). */
const TAURI_CONFIG = /^src-tauri\/tauri(?:\.[\w-]+)?\.conf\.json$/;
/** Tauri configs in formats this check doesn't read: TOML (Tauri.toml, Tauri.macos.toml...) and JSON5. */
const OTHER_TAURI_CONFIG = /^src-tauri\/[Tt]auri[^/]*\.(?:toml|json5)$/;
/** What Tauri appends to a sidecar's path to find the program it bundles: "-<target triple>", and ".exe" on Windows (tauri-utils resources.rs). */
const SIDECAR_SUFFIX = /^-[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+){2,3}(?:\.exe)?$/;
/** The files a link to which could hide code from a part's tools: the window's scripts, the helper's Python, Rust. */
const CODE_EXTENSIONS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".rs"];

const INLINE_SCRIPT = "an inline <script> ships code that neither suite's coverage can count: move it into a JS or TS file and load it with <script src=...>";
const EVENT_HANDLER = "an inline event handler (an on...= attribute) ships code that neither suite's coverage can count: attach it from a JS or TS file with addEventListener";
/** Quoted attribute values may hold ">". */
const ATTRIBUTES = String.raw`((?:[^>"']|"[^"]*"|'[^']*')*)`;
/**
 * A page's markup, left to right: a comment (whose tags don't count), a
 * <script> or <style> element with its content (2, 3), or any other tag (4).
 * Group 1 is the element's name.
 */
const MARKUP = new RegExp(String.raw`<!--[\s\S]*?(?:-->|$)|<(script|style)\b${ATTRIBUTES}>([\s\S]*?)(?:<\/\1\s*>|$)|<[a-zA-Z][^\s/>]*${ATTRIBUTES}>`, "gi");
/** One attribute in a tag: its name (1) and value (2, 3 or 4, by its quotes). */
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
/** The <script> types browsers run as code (the HTML standard's JavaScript MIME types, and module); others, such as application/json or importmap, are data. */
const SCRIPT_TYPE = /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/javascript1\.[0-5]|text\/(?:jscript|livescript))$/i;

/**
 * The lines of one file's Istanbul coverage that hold a statement, each
 * with how often its most-run statement ran: Map(line → count).
 */
export function linesOf({ statementMap, s }) {
  const lines = new Map();
  for (const [id, { start }] of Object.entries(statementMap)) {
    lines.set(start.line, Math.max(lines.get(start.line) ?? 0, s[id] ?? 0));
  }
  return lines;
}

/** Adds one Istanbul coverage map ({ file: coverage }) into `into` (Map(file → lines)). */
export function addCoverage(into, coverage) {
  for (const [file, data] of Object.entries(coverage)) {
    const lines = into.get(file) ?? new Map();
    for (const [line, count] of linesOf(data)) lines.set(line, Math.max(lines.get(line) ?? 0, count));
    into.set(file, lines);
  }
  return into;
}

/** Each file's { file, tested, total } lines, as coverage.py's JSON report counts them. */
export function pythonFiles(report) {
  return Object.entries(report.files).map(([file, { summary }]) => ({ file, tested: summary.covered_lines, total: summary.num_statements }));
}

/** The window's files as { file, tested, total } lines, from addCoverage's map. */
export function windowFiles(files) {
  return [...files].map(([file, lines]) => ({ file, tested: [...lines.values()].filter((count) => count > 0).length, total: lines.size }));
}

/** Rows (worst first, with each one's percent) and the total of { file, tested, total } counts. */
export function summary(counts) {
  const percent = (tested, total) => (total ? (100 * tested) / total : 100);
  const rows = counts.map((c) => ({ ...c, percent: percent(c.tested, c.total) }));
  rows.sort((a, b) => a.percent - b.percent || b.total - a.total);
  const tested = rows.reduce((n, r) => n + r.tested, 0);
  const total = rows.reduce((n, r) => n + r.total, 0);
  return { rows, tested, total, percent: percent(tested, total) };
}

/** Whether the file at absolute `path` is the window's code: in the repository, and counted by window-files.mjs. */
function isWindowPath(path) {
  const inRepository = relative(ROOT, path);
  return !inRepository.startsWith("..") && isWindowFile(inRepository);
}

/** The logic tests' V8 coverage (in `dir`) of the files `isCounted(path)` accepts, as Istanbul coverage maps. */
export async function logicCoverage(dir, isCounted = isWindowPath) {
  const maps = [];
  for (const name of readdirSync(dir)) {
    const { result } = JSON.parse(readFileSync(join(dir, name), "utf8"));
    for (const script of result) {
      if (!script.url.startsWith("file://")) continue;
      const file = fileURLToPath(script.url);
      if (!isCounted(file)) continue;
      const code = readFileSync(file, "utf8");
      // Node runs a .ts file by blanking its types, which keeps every offset,
      // so V8's ranges fit the TypeScript source parsed as TypeScript.
      const lang = /\.[cm]?ts$/.test(file) ? "ts" : "js";
      maps.push(await astV8ToIstanbul({ code, ast: parseAstAsync(code, { lang }), coverage: script }));
    }
  }
  return maps;
}

/** What a python3 the logic tests start needs to measure the files under `source` into `dir`, or null without coverage.py. */
export function pythonMeasuring(dir, source = PY_SRC) {
  if (spawnSync("python3", ["-m", "coverage", "--version"], { stdio: "ignore" }).status !== 0) return null;
  const site = join(dir, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "sitecustomize.py"), "import coverage\ncoverage.process_startup()\n");
  const rc = join(dir, "coveragerc");
  // include_namespace_packages: also report files in folders without an
  // __init__.py, which coverage.py skips otherwise; at 0 when nothing ran them.
  writeFileSync(rc, `[run]\nparallel = True\ndata_file = ${join(dir, ".coverage")}\nsource = ${source}\nsigterm = True\n[report]\ninclude_namespace_packages = True\nexclude_lines = ${EXCLUDE_NOTHING}\n`);
  return { rc, env: { PYTHONPATH: [site, process.env.PYTHONPATH].filter(Boolean).join(":"), COVERAGE_PROCESS_START: rc, PYTHONDONTWRITEBYTECODE: "1" } };
}

/** coverage.py's JSON report of what the logic tests' python3 ran. */
export function pythonReport({ rc }, dir) {
  const run = (...args) => {
    const done = spawnSync("python3", ["-m", "coverage", ...args, `--rcfile=${rc}`], { cwd: dir, stdio: "inherit" });
    if (done.status !== 0) throw new Error(`python3 -m coverage ${args[0]} failed`);
  };
  run("combine", "--quiet");
  run("json", "--quiet", "-o", join(dir, "coverage.json"));
  return JSON.parse(readFileSync(join(dir, "coverage.json"), "utf8"));
}

/** Whether there is a file, folder or link at `path`. */
const isOnDisk = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** Whether `path` is a symbolic link. */
export const isSymlink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** The folder cargo keeps its registry, git checkouts and tools in: $CARGO_HOME, by default ~/.cargo. */
export const cargoHome = (env = process.env) => resolve(env.CARGO_HOME || join(env.HOME ?? homedir(), ".cargo"));

/** `path` with its links followed, when it is there. */
const realPath = (path) => (existsSync(path) ? realpathSync(path) : path);

/** Where the `folder` (absolute) is inside the repository at `root`, relative to it, or null when it's elsewhere. */
function folderInside(root, folder) {
  const path = relative(realPath(root), realPath(folder));
  return path && !path.startsWith("..") && !isAbsolute(path) ? path : null;
}

/**
 * The repository's files, as paths relative to `root` (the repository's
 * top), in path order: those git tracks and new ones it doesn't ignore, as a
 * pull request's checkout has them. Ignored files (dependencies, build
 * output) and nested repositories or worktrees are left out, so local
 * leftovers don't change the result; so is anything in a node_modules (a
 * link to one too) or in cargo's home (`env`'s, when it is in the checkout).
 * A link is listed as itself.
 */
export function repositoryFiles(root = ROOT, env = process.env) {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed in ${root}: ${listed.stderr.trim()}`);
  const cargo = folderInside(root, cargoHome(env));
  // A nested repository is listed as "its/folder/"; a deleted file is still listed as tracked.
  const files = listed.stdout
    .split("\0")
    .filter((file) => file && !file.endsWith("/") && !file.split("/").includes("node_modules") && !(cargo && isIn(file, cargo)) && isOnDisk(join(root, file)));
  return [...new Set(files)].sort();
}

/** Whether `path` names a file a part's tools read as code. */
const isCodeFile = (path) => CODE_EXTENSIONS.some((extension) => path.endsWith(extension));

/** Whether the folder at `path` holds code: a code file, or a link (which could lead to one), at any depth. */
function holdsCode(path) {
  try {
    return readdirSync(path, { recursive: true, withFileTypes: true }).some((entry) => entry.isSymbolicLink() || (entry.isFile() && isCodeFile(entry.name)));
  } catch {
    return true;
  }
}

/** Why the link at `path` could hide code, or null: it is, or points to, code or a folder with code, or it loops. One to a doc or an image hides nothing. */
function linkWhy(path) {
  let target;
  try {
    target = statSync(path, { throwIfNoEntry: false });
  } catch {
    return LINKED_LOOP;
  }
  if (target?.isDirectory()) return holdsCode(path) ? LINKED_FOLDER : null;
  return isCodeFile(path) || isCodeFile(target ? realpathSync(path) : readlinkSync(path)) ? LINKED : null;
}

/** "path: why" for each of `files` (relative to `root`) that is a symbolic link that could hide code. */
export function symlinkProblems(root, files) {
  return files
    .filter((file) => isSymlink(join(root, file)))
    .map((file) => ({ file, why: linkWhy(join(root, file)) }))
    .filter(({ why }) => why)
    .map(({ file, why }) => `${file}: ${why}`);
}

/** Whether `file` (relative to the repository) is in the window's folders. */
const isInWindowFolders = (file) => !isNotWindowFolder(file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");

/** "path: why" for each symbolic link to code in the window's folders or among the helper's Python, of the repository at `root`'s `files`. */
export function linkedSources(root = ROOT, files = repositoryFiles(root)) {
  return symlinkProblems(root, files.filter((file) => isInWindowFolders(file) || file.startsWith(`${PY_FOLDER}/`)));
}

/** "path: why" for each source map file among the repository's `files`. */
export function sourceMapFiles(root = ROOT, files = repositoryFiles(root)) {
  return files
    .filter((file) => file.endsWith(".map"))
    .map((file) => `${file}: ${MAP_FILE}`);
}

/** The files under `folder` (absolute), absolute, or none when it isn't there. */
function filesUnder(folder) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

/**
 * What the window's production build ships (vite build, nothing written):
 * every module it reads, its workers' builds too, as ids (absolute paths,
 * with any ?query, or virtual "\0..." ones); the files of the assets it
 * emits (?url and new URL(..., import.meta.url) ones, none inlined), as
 * paths; and every file it copies from its public folder, as paths.
 */
export async function buildModules(root = ROOT, configFile = join(root, "vite.config.ts")) {
  const ids = new Set();
  let publicFolder = "";
  const collect = () => ({
    name: "sheepy-coverage-modules",
    buildEnd() {
      for (const id of this.getModuleIds()) ids.add(id);
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) if (output.type === "asset") for (const file of output.originalFileNames) ids.add(join(root, file));
    },
  });
  const publicFiles = {
    name: "sheepy-coverage-public",
    configResolved({ publicDir, build: { copyPublicDir } }) {
      if (copyPublicDir) publicFolder = publicDir;
    },
  };
  await build({ root, configFile, logLevel: "silent", build: { write: false, assetsInlineLimit: 0 }, plugins: [collect(), publicFiles], worker: { plugins: () => [collect()] } });
  for (const file of filesUnder(publicFolder)) ids.add(file);
  return [...ids];
}

/** Whether a ?query import ships its script as code: a worker (?worker, ?worker&url, ?sharedworker...) or inlined (?inline, ?url&inline), not a string. */
const isCodeQuery = (query) => [...new URLSearchParams(query).keys()].some((key) => CODE_QUERIES.includes(key));

/**
 * Why no coverage report counts a module the window's build ships as the
 * window's code, or null when one does or it isn't code the window owns: a
 * dependency, the bundler's helpers, the page, styles, images, or a
 * ?raw/?inline import. A ?url import's file is judged as an emitted asset.
 * `windowFiles` is the window's counted files (relative to `root`, the
 * repository).
 */
function uncountedWhy(id, windowFiles, root) {
  if (id.startsWith("\0")) return BUNDLER_MODULES.includes(id) ? null : SHIPPED_UNSEEN;
  const [file, query] = id.split("?");
  const path = relative(root, file);
  if (path.split("/").includes("node_modules") || !isScript(path)) return null;
  if ((query !== undefined && !isCodeQuery(query)) || windowFiles.has(path)) return null;
  if (isIn(path, PUBLIC_FOLDER)) return PUBLIC_SCRIPT;
  return !path.startsWith("..") && isWindowFile(path) ? SHIPPED_UNLISTED : SHIPPED_UNCOUNTED;
}

/**
 * "module: why" for each module the window's build ships (`ids`, from
 * buildModules) that isn't one of `windowFiles`, the files the window's
 * total counts (a Set, relative to `root`; by default the repository's).
 */
export function uncountedShipped(ids, root = ROOT, windowFiles = new Set(repositoryFiles(root).filter(isWindowFile))) {
  const problems = ids
    .map((id) => ({ shown: id.startsWith("\0") ? `\\0${id.slice(1)}` : relative(root, id.split("?")[0]), why: uncountedWhy(id, windowFiles, root) }))
    .filter(({ why }) => why)
    .map(({ shown, why }) => `${shown}: ${why}`);
  return [...new Set(problems)].sort();
}

/** The pages the window's build ships (`ids`, from buildModules: those it reads and those it copies), as [{ file (relative to `root`), text }]. */
export function builtPages(ids, root = ROOT) {
  return ids.filter((id) => /\.html?$/.test(id) && !id.startsWith("\0")).map((id) => ({ file: relative(root, id), text: readFileSync(id, "utf8") }));
}

/** "file:line: why" for each match of `rules` ([{ pattern, why }]) in [{ file, text }], in file order. */
function hiddenCode(rules, sources) {
  return sources.flatMap(({ file, text }) =>
    rules.flatMap(({ pattern, why }) => [...text.matchAll(pattern)].map((match) => ({ line: text.slice(0, match.index).split("\n").length, why })))
      .sort((a, b) => a.line - b.line)
      .map(({ line, why }) => `${file}:${line}: ${why}`),
  );
}

/** "file:line: why" for each thing in the window's [{ file, text }] that makes its tools leave code out, in file order. */
export const hiddenWindowCode = (sources) => hiddenCode(WINDOW_HIDING, sources);

/** "file:line: why" for each thing in the helper's Python [{ file, text }] that could change how its lines count. */
export const hiddenPythonCode = (sources) => hiddenCode(PYTHON_HIDING, sources);

/** A tag's attributes: Map(name, lowercased → value). */
const attributesOf = (text) => new Map([...text.matchAll(ATTRIBUTE)].map(([, name, ...values]) => [name.toLowerCase(), values.find((value) => value !== undefined) ?? ""]));

/** Why a tag ships code no coverage counts: an event handler, or a <script> browsers run with code in it (not a src, not data). */
function tagWhys(element, attributes, content) {
  const handlers = [...attributes.keys()].some((name) => /^on\w+$/.test(name)) ? [EVENT_HANDLER] : [];
  const isScriptCode = element?.toLowerCase() === "script" && !attributes.has("src") && SCRIPT_TYPE.test((attributes.get("type") ?? "").trim()) && content.trim() !== "";
  return [...handlers, ...(isScriptCode ? [INLINE_SCRIPT] : [])];
}

/**
 * "file:line: why" for each inline script or event handler in pages
 * [{ file, text }] (from builtPages), named at its tag's line. Comments are
 * skipped, and so are <script>s of data (application/json, importmap...).
 */
export function inlinePageCode(pages) {
  return pages.flatMap(({ file, text }) =>
    [...text.matchAll(MARKUP)]
      .filter(([whole]) => !whole.startsWith("<!--"))
      .flatMap(({ 1: element, 2: elementAttributes, 3: content, 4: tagAttributes, index }) =>
        tagWhys(element, attributesOf(elementAttributes ?? tagAttributes ?? ""), content ?? "").map((why) => `${file}:${text.slice(0, index).split("\n").length}: ${why}`),
      ),
  );
}

/** The 1-based line of `needle`'s first place in `text`, or 1 when it isn't there as written. */
const lineOf = (text, needle) => text.slice(0, Math.max(text.indexOf(needle), 0)).split("\n").length;

/** The paths (relative to src-tauri) a Tauri config's bundle lists under `key`: an array of paths, or an object whose keys are the paths (resources' source → target form). */
function bundleEntries(config, key) {
  const entries = config.bundle?.[key] ?? [];
  return Array.isArray(entries) ? entries : Object.keys(entries);
}

/**
 * Whether a resource entry at `path` (absolute) ships code: a code file, a
 * folder with code in it, or a glob whose fixed folder has code in it
 * (globs aren't expanded: it fails closed).
 */
function resourceShipsCode(path) {
  const glob = path.search(/[*?[{]/);
  if (glob >= 0) {
    const fixed = path.slice(0, glob);
    return isCodeFile(path) || holdsCode(fixed.endsWith("/") ? fixed : dirname(fixed));
  }
  if (isCodeFile(path)) return true;
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? holdsCode(path) : false;
}

/** Whether the file at `path` is a script by its first line (#!), whatever its name. */
const isShebangScript = (path) => readFileSync(path).subarray(0, 2).toString() === "#!";

/**
 * Why a sidecar entry (`entry`, relative to src-tauri) ships code no part
 * counts, or null: the programs Tauri bundles for it are exactly
 * <entry>-<target triple>[.exe]; one that is code (by extension or a #!
 * line) fails, and so does none among the repository's `files` (at `root`),
 * as for a program the build makes.
 */
function sidecarWhy(root, files, entry) {
  const path = posix.join("src-tauri", entry);
  if (isCodeFile(path)) return BUNDLED;
  const programs = files.filter((file) => file.startsWith(`${path}-`) && SIDECAR_SUFFIX.test(file.slice(path.length)));
  if (programs.length === 0) return SIDECAR_UNLISTED;
  return programs.some((file) => isShebangScript(join(root, file))) ? BUNDLED : null;
}

/** Why a bundle entry under `key` ships code no part counts, or null. */
function bundleWhy(root, files, key, entry) {
  if (key === "externalBin") return sidecarWhy(root, files, entry);
  return resourceShipsCode(join(root, "src-tauri", entry)) ? BUNDLED : null;
}

/**
 * "config:line: why" for each file Tauri bundles into the app that is code
 * (bundle.resources and bundle.externalBin in every src-tauri/tauri*.conf.json
 * among the repository's `files`, at `root`), and "config: why" for a Tauri
 * config in a format this check doesn't read.
 */
export function bundledCode(root = ROOT, files = repositoryFiles(root)) {
  const unread = files.filter((file) => OTHER_TAURI_CONFIG.test(file)).map((file) => `${file}: ${UNREAD_CONFIG}`);
  const bundled = files
    .filter((file) => TAURI_CONFIG.test(file))
    .flatMap((file) => {
      const text = readFileSync(join(root, file), "utf8");
      const config = JSON.parse(text);
      return BUNDLE_KEYS.flatMap((key) =>
        bundleEntries(config, key)
          .map((entry) => ({ entry, why: bundleWhy(root, files, key, entry) }))
          .filter(({ why }) => why)
          .map(({ entry, why }) => `${file}:${lineOf(text, JSON.stringify(entry))}: bundle.${key} ${JSON.stringify(entry)}: ${why}`),
      );
    });
  return [...unread, ...bundled];
}

/** "file: why" for each of the window's `sources` (absolute) in neither suite's report (`files`, from addCoverage). */
export function unreportedWindow(files, sources) {
  return sources.filter((file) => !files.has(file)).map((file) => `${relative(ROOT, file)}: ${NOT_IN_WINDOW_REPORT}`);
}

/** "file: why" for each of the helper's Python `sources` (absolute) missing from coverage.py's report; paths relative to `root`. */
export function unreportedPython(report, sources, root = ROOT) {
  return sources.filter((file) => !(file in report.files)).map((file) => `${relative(root, file)}: ${UNREPORTED}`);
}

/** A share as printed against a floor: rounded down to 2 places, so a share under the floor never prints as the floor. */
export const shownPercent = (percent) => (Math.floor(percent * 100) / 100).toFixed(2);

/** Prints a part's rows and total against its floor; true when it's at or above it. */
export function print(part, { rows, tested, total, percent }) {
  console.log(`\n${part}:`);
  for (const r of rows) console.log(`${r.percent.toFixed(1).padStart(6)}%  ${String(r.tested).padStart(5)}/${String(r.total).padEnd(5)} ${relative(ROOT, r.file)}`);
  console.log(`${part} lines tested: ${shownPercent(percent)}% (${tested} of ${total}); the floor is ${FLOORS[part]}%.`);
  return percent >= FLOORS[part];
}

async function main() {
  const logic = join(OUT, "logic");
  const python = join(OUT, "python");
  rmSync(logic, { recursive: true, force: true });
  rmSync(python, { recursive: true, force: true });
  const measuring = pythonMeasuring(python);
  if (!measuring && process.env.CI) throw new Error("coverage.py is missing: CI measures the helper's Python with it");
  const tests = readdirSync(join(ROOT, "test")).filter((f) => f.endsWith(".test.js")).map((f) => join("test", f));
  const ran = spawnSync(process.execPath, ["--test", ...tests], { cwd: ROOT, stdio: "inherit", env: { ...process.env, NODE_V8_COVERAGE: logic, ...measuring?.env } });
  if (ran.status !== 0) throw new Error("the logic tests failed");

  const files = addCoverage(new Map(), JSON.parse(readFileSync(join(OUT, "ui/coverage-final.json"), "utf8")));
  for (const map of await logicCoverage(logic)) addCoverage(files, map);
  const listed = repositoryFiles();
  // Links aside, as for the helper's Python: the link check names one that could hide code.
  const windowListed = listed.filter((file) => isWindowFile(file) && !isSymlink(join(ROOT, file)));
  const window = windowListed.map((file) => join(ROOT, file));
  // Only the repository's window files: vitest's report also has any file its glob finds on
  // disk, such as a nested worktree's. One missing from the report fails below (unreportedWindow).
  const windowCoverage = new Map(window.filter((file) => files.has(file)).map((file) => [file, files.get(file)]));
  let ok = print("window", summary(windowFiles(windowCoverage)));
  // Real paths, as coverage.py reports them.
  const pythonSources = listed
    .filter((file) => file.startsWith(`${PY_FOLDER}/`) && file.endsWith(".py") && !isSymlink(join(ROOT, file)))
    .map((file) => join(realpathSync(ROOT), file));
  const textOf = (root) => (file) => ({ file: relative(root, file), text: readFileSync(file, "utf8") });
  const modules = await buildModules();
  const problems = [
    ...hiddenWindowCode(window.map(textOf(ROOT))),
    ...unreportedWindow(files, window),
    ...uncountedShipped(modules, ROOT, new Set(windowListed)),
    ...inlinePageCode(builtPages(modules)),
    ...hiddenPythonCode(pythonSources.map(textOf(realpathSync(ROOT)))),
    ...sourceMapFiles(ROOT, listed),
    ...linkedSources(ROOT, listed),
    ...bundledCode(ROOT, listed),
  ];
  if (measuring) {
    const report = pythonReport(measuring, python);
    problems.push(...unreportedPython(report, pythonSources));
    ok = print("helper", summary(pythonFiles(report))) && ok;
  } else console.log("\nhelper: not measured here (no coverage.py: pip install coverage)");
  for (const problem of problems) console.error(problem);
  if (!ok || problems.length > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
