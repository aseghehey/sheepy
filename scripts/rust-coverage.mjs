// How much of the Rust side's production code the tests run, by line, and
// the floor CI holds it to. CI's rust job runs the tests once under
// `cargo llvm-cov --lcov`, then this on the lcov file it writes.
//
// Every .rs file under src-tauri/src counts, except test-only ones: a file
// whose parent declares it under `#[cfg(test)]` (such as `#[cfg(test)] mod
// fake;`, or `mod support;` inside an inline `#[cfg(test)] mod tests { }`).
// A crate root's modules are beside it: lib.rs, main.rs, each bin/*.rs, and
// a [lib] or [[bin]] path in a Cargo.toml.
// A file missing from the lcov file (CI's build didn't compile it, or it has
// no functions) counts as 0 of the lines in its functions' bodies, roughly
// what llvm-cov would count, and is named.
//
// Only production lines count: those outside inline `#[cfg(test)]` modules.
// llvm-cov's own total (and --fail-under-lines) counts the tests' lines too,
// and nearly all of those run, which raises the share.
//
// It also fails, naming file:line, inside the files CI compiles, on a cfg
// whose code CI's build doesn't compile, on coverage(off), and on a `path`
// attribute, which would break finding test-only files by name; and in
// production code, on embedding Python from outside src-tauri/src, which
// coverage.py doesn't measure, JS or TS that isn't the window's counted
// code, or HTML with inline script code. And it fails on Rust this script
// can't count: an lcov record outside src-tauri/src (other than
// dependencies' and the toolchain's, found from $CARGO_HOME and the rustc
// on PATH), another crate (a path dependency or workspace in a Cargo.toml,
// or a .rs file outside src-tauri/src other than src-tauri/build.rs), and a
// symbolic link to code under src-tauri/src. The repository's files are the
// ones git lists.
//
// Usage: node scripts/rust-coverage.mjs <lcov file>
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { cargoHome, inlinePageCode, isSymlink, print, repositoryFiles, summary, symlinkProblems } from "./coverage.mjs";
import { isWindowFile } from "./window-files.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** The crate's sources, under the repository and inside lcov's file paths. */
const RUST_SRC = "src-tauri/src/";
/** The build script, the one .rs file outside RUST_SRC; it runs at build time and doesn't ship. */
const BUILD_SCRIPT = "src-tauri/build.rs";
/** Files whose modules live in their own folder, not in one named after them; so do a crate root's. */
const ROOT_MODULE_FILES = new Set(["lib.rs", "main.rs", "mod.rs"]);
/** The binaries cargo finds by itself, as paths under src-tauri/src: crate roots. */
const AUTO_BIN = /^bin\/[^/]+\.rs$/;

/** A cfg(...) predicate's opening, also inside cfg_attr; not cfg!(...), whose branches all compile. */
const CFG = /(?<![\w.:])cfg\s*\(/g;
const COVERAGE_OFF = /coverage\s*\(\s*off\s*\)/g;
/** An attribute that sets a module's file: `#[path = ...]`, also inside cfg_attr. */
const PATH_ATTRIBUTE = /#!?\[[^\]]*\bpath\s*=/g;
/** A module's head, after any attributes (group 1): its name (2), then `;` (its own file) or `{` (inline). */
const MODULE = /((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\s*([;{])/g;
const CFG_TEST = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const NOT_COMPILED = "CI's coverage build (Linux, debug) doesn't compile this code, so its lines are never measured; code like this needs a coverage job that compiles it";
const HIDDEN = "coverage(off) leaves this code out of the measurement";
const PATH_REFUSED = "a path attribute isn't allowed: this script finds a test-only module's file by the module's name, so a moved file could be dropped from the count";
/** An include_str!(...) or include_bytes!(...) opening. */
const INCLUDE = /\binclude_(?:str|bytes)\s*!\s*\(/g;
/** A plain string literal, the whole of an include's argument: its path (group 1). */
const PLAIN_PATH = /^\s*"([^"\\]*)"\s*$/;
const PYTHON_OUTSIDE = "embeds Python from outside src-tauri/src, or from a path this script can't read, and coverage.py measures src-tauri/src only: keep the helper's Python in src-tauri/src and include it by a plain relative path";
const SCRIPT_OUTSIDE = "embeds JS or TS that isn't the window's counted code (outside the window's folders, a file git doesn't list, or from a path this script can't read), so no part counts it: keep it in the window's folders, such as src/, commit it, and include it by a plain relative path";
const HTML_CODE = "embeds HTML with code no part counts (an inline <script> or an on...= event handler), or from a path this script can't read: move the code into a JS or TS file in the window's folders, and include the HTML by a plain relative path";
/**
 * The files an include may embed only where a part counts them: by
 * extension (in the include's argument), and `isCounted(path, crate)`, for
 * its path from the repository (rustProblems's `crate`), else the why.
 */
const EMBEDDED = [
  { extension: /\.py\b/, isCounted: (path) => path.startsWith(RUST_SRC), why: PYTHON_OUTSIDE },
  { extension: /\.(?:[cm]?[jt]s|[jt]sx)\b/, isCounted: (path, { windowFiles }) => windowFiles.has(path), why: SCRIPT_OUTSIDE },
  { extension: /\.html?\b/, isCounted: (path, { root }) => isPlainPage(join(root, path)), why: HTML_CODE },
];
const UNEXPECTED_RECORD = "llvm-cov measured this file, but it isn't one of the crate's files under src-tauri/src (an include! from elsewhere, build.rs output, or a file behind a symbolic link), so it can't be counted: keep the code in src-tauri/src";
const OTHER_CRATE = "brings in code from another crate or from outside src-tauri/src, which would ship unmeasured: this gate measures the sheepy crate in src-tauri/src only; keep the code there";
const RUST_OUTSIDE = "Rust outside src-tauri/src isn't measured: this gate counts the sheepy crate in src-tauri/src only; keep the code there";
/** A Cargo.toml table's header: its name (group 1), such as "dependencies", "lib" or "workspace.dependencies". */
const TABLE = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?/;
/**
 * A path or workspace key, the whole key (alone, in an inline table, or
 * last in a dotted key; not install-path), and its string value if it has
 * one: a path dependency, a crate's root, a workspace's member.
 */
const CRATE_KEY = /(?:^|[\s{,.])(path|workspace)\s*=\s*(?:"([^"]*)")?/;
/** The tables whose path is the crate's own root file, allowed inside src-tauri/src. */
const CRATE_ROOT_TABLES = ["lib", "bin"];

/** A raw string's start (`r"`, `r#"`, `br##"`...), with its #s; not the end of a name. */
const RAW_STRING = /(?<![A-Za-z0-9_])[bc]?r(#*)"/y;
/** A character literal ('{', '\'', '\u{7d}'); a lifetime ('a) doesn't match. */
const CHAR_LITERAL = /'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.)|[^\\'\n])'/uy;

/** The index just past the block comment at `open`: they nest in Rust. */
function blockCommentEnd(source, open) {
  let depth = 0;
  for (let k = open; k < source.length; k++) {
    if (source.startsWith("/*", k)) {
      depth++;
      k++;
    } else if (source.startsWith("*/", k)) {
      k++;
      if (--depth === 0) return k + 1;
    }
  }
  return source.length;
}

/** The index just past the plain string whose `"` is at `open`. */
function stringEnd(source, open) {
  for (let k = open + 1; k < source.length; k++) {
    if (source[k] === "\\") k++;
    else if (source[k] === '"') return k + 1;
  }
  return source.length;
}

/** The index just past the comment, string or character literal at `at`, or null for code. */
function literalEnd(source, at) {
  if (source.startsWith("//", at)) {
    const newline = source.indexOf("\n", at);
    return newline < 0 ? source.length : newline;
  }
  if (source.startsWith("/*", at)) return blockCommentEnd(source, at);
  RAW_STRING.lastIndex = at;
  const raw = RAW_STRING.exec(source);
  if (raw) {
    const close = source.indexOf(`"${raw[1]}`, RAW_STRING.lastIndex);
    return close < 0 ? source.length : close + 1 + raw[1].length;
  }
  if (source[at] === '"') return stringEnd(source, at);
  CHAR_LITERAL.lastIndex = at;
  if (source[at] === "'" && CHAR_LITERAL.test(source)) return CHAR_LITERAL.lastIndex;
  return null;
}

/**
 * The source with comments, strings and character literals blanked out
 * (newlines kept), so the braces left are the code's own and every index
 * and line stays where it was. With `commentsOnly`, strings stay.
 */
export function maskCode(source, { commentsOnly = false } = {}) {
  const out = source.split("");
  for (let i = 0; i < source.length; ) {
    const end = literalEnd(source, i);
    if (end === null) {
      i++;
      continue;
    }
    const isComment = source.startsWith("//", i) || source.startsWith("/*", i);
    if (isComment || !commentsOnly) for (let k = i; k < end; k++) if (out[k] !== "\n") out[k] = " ";
    i = end;
  }
  return out.join("");
}

const CLOSING = { "{": "}", "(": ")" };

/** The index just past the `{ ... }` or `( ... )` whose opening bracket is at `open`, in masked code. */
function bracketEnd(masked, open) {
  const [opening, closing] = [masked[open], CLOSING[masked[open]]];
  let depth = 0;
  for (let k = open; k < masked.length; k++) {
    if (masked[k] === opening) depth++;
    else if (masked[k] === closing && --depth === 0) return k + 1;
  }
  return masked.length;
}

/** The 1-based line of `index` in `text`. */
const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/**
 * A Rust file's test code: `lines`, the 1-based lines of its inline
 * `#[cfg(test)]` modules (attributes to closing brace), and `files`, the
 * modules in a file of their own it declares under `#[cfg(test)]`, as paths
 * from its module folder ("fake" for `#[cfg(test)] mod fake;`,
 * "tests/support" for `mod support;` inside `#[cfg(test)] mod tests { }`).
 * `#[cfg(test)]` on anything else (a function, a statement, a block) leaves
 * it counted.
 */
export function testModules(source) {
  const masked = maskCode(source);
  const lines = new Set();
  const files = [];
  // The inline modules the current declaration is inside, outermost first.
  const enclosing = [];
  for (const match of masked.matchAll(MODULE)) {
    const [whole, attributes, name, opener] = match;
    while (enclosing.length && enclosing.at(-1).end <= match.index) enclosing.pop();
    const isTest = CFG_TEST.test(attributes) || enclosing.some((module) => module.isTest);
    if (opener === "{") {
      const end = bracketEnd(masked, match.index + whole.length - 1);
      enclosing.push({ name, end, isTest });
      if (isTest) for (let line = lineAt(masked, match.index); line <= lineAt(masked, end - 1); line++) lines.add(line);
    } else if (isTest) {
      files.push([...enclosing.map((module) => module.name), name].join("/"));
      for (let line = lineAt(masked, match.index); line <= lineAt(masked, match.index + whole.length - 1); line++) lines.add(line);
    }
  }
  return { lines, files };
}

/**
 * The key parseLcov gives a record's file (llvm-cov writes absolute paths):
 * its path under src-tauri/src, else its whole path, which starts with /.
 */
function recordFile(path) {
  const at = `/${path}`.lastIndexOf(`/${RUST_SRC}`);
  return at < 0 ? path : path.slice(at + RUST_SRC.length);
}

/**
 * lcov's line counts: Map(file → Map(line → hits)), each of the crate's
 * files by its path under src-tauri/src, any other file by its whole path.
 */
export function parseLcov(text) {
  const files = new Map();
  let hits = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const file = recordFile(line.slice(3));
      hits = files.get(file) ?? new Map();
      files.set(file, hits);
    } else if (line.startsWith("DA:") && hits) {
      const [number, count] = line.slice(3).split(",");
      hits.set(Number(number), (hits.get(Number(number)) ?? 0) + Number(count));
    } else if (line === "end_of_record") {
      hits = null;
    }
  }
  return files;
}

/** The folder, under src-tauri/src, that the modules a file declares live in; `roots` are the crate roots a Cargo.toml names. */
function moduleFolder(file, roots) {
  const isBeside = ROOT_MODULE_FILES.has(posix.basename(file)) || AUTO_BIN.test(file) || roots.has(file);
  return isBeside ? posix.dirname(file) : file.slice(0, -".rs".length);
}

/**
 * The crate's production files, each as { file, source, hits, testLines }:
 * every file in `sources` ({ path under src-tauri/src: its text }, all the
 * crate's .rs files) that isn't test-only. `hits` is its lcov line counts,
 * or null when the lcov file doesn't have it. `roots` (paths under
 * src-tauri/src) are the crate roots a Cargo.toml names ([lib], [[bin]]).
 */
function productionFiles(lcov, sources, roots = new Set()) {
  const hits = parseLcov(lcov);
  const modules = new Map(Object.entries(sources).map(([file, source]) => [file, testModules(source)]));
  const testOnly = [...modules].flatMap(([file, { files }]) => files.map((path) => posix.join(moduleFolder(file, roots), path)));
  const isTestOnly = (file) => testOnly.some((module) => file === `${module}.rs` || file.startsWith(`${module}/`));
  return Object.entries(sources)
    .filter(([file]) => !isTestOnly(file))
    .map(([file, source]) => ({ file, source, hits: hits.get(file) ?? null, testLines: modules.get(file).lines }));
}

/** A function's head: `fn` and its name (not an `fn(...)` pointer type). */
const FUNCTION = /\bfn\s+[A-Za-z_]\w*/g;

/**
 * The 1-based lines of a file's function bodies, from the opening brace's
 * line to the closing one's: the lines llvm-cov gives line counts, roughly.
 * A struct, enum, const or trait method without a body has none.
 */
function functionBodyLines(masked) {
  const lines = new Set();
  for (const match of masked.matchAll(FUNCTION)) {
    // The body's `{`, or the `;` of a declaration without one, outside the
    // signature's brackets (a `-> [u8; 4]` return type has a `;`).
    let depth = 0;
    let at = match.index + match[0].length;
    for (; at < masked.length; at++) {
      if ("([".includes(masked[at])) depth++;
      else if (")]".includes(masked[at])) depth--;
      else if (depth === 0 && "{;".includes(masked[at])) break;
    }
    if (masked[at] !== "{") continue;
    for (let line = lineAt(masked, at); line <= lineAt(masked, bracketEnd(masked, at) - 1); line++) lines.add(line);
  }
  return lines;
}

/** How many of a file's production lines in function bodies hold code (neither blank nor only comments), for one the lcov file doesn't have. */
function unmeasuredLines(source, testLines) {
  const bodies = functionBodyLines(maskCode(source));
  return maskCode(source, { commentsOnly: true })
    .split("\n")
    .filter((line, i) => line.trim() !== "" && bodies.has(i + 1) && !testLines.has(i + 1)).length;
}

/**
 * Each of the crate's production files as { file, tested, total } lines:
 * the lcov's, less its test modules'; for a file the lcov doesn't have, 0
 * of the lines of code in its function bodies.
 */
export function rustFiles(lcov, sources, roots = new Set()) {
  return productionFiles(lcov, sources, roots).map(({ file, source, hits, testLines }) => {
    if (!hits) return { file, tested: 0, total: unmeasuredLines(source, testLines) };
    const counted = [...hits].filter(([line]) => !testLines.has(line));
    return { file, tested: counted.filter(([, count]) => count > 0).length, total: counted.length };
  });
}

/** "src-tauri/src/<file>: ..." for each production file the lcov file doesn't have. */
export function unmeasuredFiles(lcov, sources, roots = new Set()) {
  return productionFiles(lcov, sources, roots)
    .filter(({ hits }) => !hits)
    .map(({ file, source, testLines }) => `${RUST_SRC}${file}: not in llvm-cov's report (CI's build didn't compile it, or it has no functions), so the ${unmeasuredLines(source, testLines)} lines of code in its functions count as untested`);
}

/**
 * A cfg atom's value in CI's measured build, a Linux debug build that
 * cargo llvm-cov compiles both with and without cfg(test): true, false,
 * or null when it isn't known there (such as feature = "x" or coverage).
 */
function atomValue(name, value, isTestBuild) {
  if (name === "test" && value === null) return isTestBuild;
  if (name === "unix" && value === null) return true;
  if (name === "windows" && value === null) return false;
  if (name === "debug_assertions" && value === null) return true;
  if (name === "target_os" && value !== null) return value === "linux";
  if (name === "target_family" && value !== null) return value === "unix";
  return null;
}

/** A cfg predicate's value (true, false or null for not known) in one of CI's two builds. */
export function cfgValue(predicate, isTestBuild) {
  const tokens = [...predicate.matchAll(/[A-Za-z_]\w*|"(?:[^"\\]|\\.)*"|\S/g)].map((match) => match[0]);
  let at = 0;
  const parse = () => {
    const name = tokens[at++];
    if (tokens[at] === "=") {
      at++;
      const literal = tokens[at++] ?? "";
      return atomValue(name, literal.startsWith('"') ? JSON.parse(literal) : literal, isTestBuild);
    }
    if (tokens[at] !== "(") return atomValue(name, null, isTestBuild);
    at++;
    const values = [];
    while (at < tokens.length && tokens[at] !== ")") {
      values.push(parse());
      if (tokens[at] === ",") at++;
    }
    at++;
    if (name === "not" && values.length === 1) return values[0] === null ? null : !values[0];
    if (name === "any") return values.includes(true) ? true : values.includes(null) ? null : false;
    if (name === "all") return values.includes(false) ? false : values.includes(null) ? null : true;
    return null;
  };
  try {
    const value = parse();
    return at === tokens.length ? value : null;
  } catch {
    return null;
  }
}

/** Whether CI's coverage build compiles the code under this cfg predicate: true in its test build or the other. */
const isMeasured = (predicate) => cfgValue(predicate, true) === true || cfgValue(predicate, false) === true;

/** The cfg(...) predicates in production lines CI's build doesn't compile: [{ index, predicate }]. */
function unmeasuredCfgs(source, masked, isProduction) {
  return [...masked.matchAll(CFG)]
    .map((match) => {
      const open = match.index + match[0].length - 1;
      // From the source, not the masked code, which blanks a predicate's strings.
      return { index: match.index, predicate: source.slice(open + 1, bracketEnd(masked, open) - 1) };
    })
    .filter(({ index, predicate }) => isProduction(index) && !isMeasured(predicate));
}

/** Whether the page at `path` (absolute) is there and ships no inline script code. */
const isPlainPage = (path) => existsSync(path) && inlinePageCode([{ file: path, text: readFileSync(path, "utf8") }]).length === 0;

/**
 * Why an include's `argument`, in `file` (its path under src-tauri/src),
 * embeds code no part counts, or null: Python outside src-tauri/src, JS or
 * TS that isn't one of the window's counted files, HTML with inline script
 * code, or any of them from outside the repository or named in a form that
 * isn't a plain path (concat!, env!...), so where it points can't be told.
 */
function embeddedWhy(file, argument, crate) {
  const kind = EMBEDDED.find(({ extension }) => extension.test(argument));
  if (!kind) return null;
  const relativePath = argument.match(PLAIN_PATH)?.[1];
  const path = relativePath === undefined ? undefined : posix.join(RUST_SRC, posix.dirname(file), relativePath);
  return path !== undefined && !path.startsWith("../") && kind.isCounted(path, crate) ? null : kind.why;
}

/** The include_str!/include_bytes! calls in `file` (its path under src-tauri/src) that embed code no part counts: [{ index, why }]. */
function uncountedIncludes(file, source, masked, crate) {
  return [...masked.matchAll(INCLUDE)]
    .map((match) => {
      const open = match.index + match[0].length - 1;
      // From the source, not the masked code, which blanks the path's string.
      return { index: match.index, why: embeddedWhy(file, source.slice(open + 1, bracketEnd(masked, open) - 1), crate) };
    })
    .filter(({ why }) => why);
}

/** One file's problems, as [{ line, why }]; the cfg and coverage(off) ones only when CI compiles the file. */
function problemsIn({ file, source, hits, testLines }, crate) {
  const masked = maskCode(source);
  const isProduction = (index) => !testLines.has(lineAt(masked, index));
  const indexes = (pattern) => [...masked.matchAll(pattern)].map((match) => match.index);
  const compiled = hits
    ? [
        ...unmeasuredCfgs(source, masked, isProduction).map(({ index, predicate }) => ({ index, why: `#[cfg(${predicate.replace(/\s+/g, " ")})]: ${NOT_COMPILED}` })),
        ...indexes(COVERAGE_OFF).filter(isProduction).map((index) => ({ index, why: HIDDEN })),
      ]
    : [];
  // In test code too: there a moved file could still take a production file's name.
  const paths = indexes(PATH_ATTRIBUTE).map((index) => ({ index, why: PATH_REFUSED }));
  const embedded = uncountedIncludes(file, source, masked, crate).filter(({ index }) => isProduction(index));
  return [...compiled, ...paths, ...embedded].map(({ index, why }) => ({ line: lineAt(masked, index), why }));
}

/** Runs the rustc on PATH (the one that built the lcov file) with `args`, and returns what it printed. */
function runRustc(...args) {
  const ran = spawnSync("rustc", args, { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`rustc ${args.join(" ")} failed: this script needs the toolchain that built the lcov file, to tell its library's records from the crate's`);
  return ran.stdout;
}

/**
 * The folders that hold dependencies' and the toolchain's sources, each
 * ending in /: cargo's home ($CARGO_HOME, by default ~/.cargo, with its
 * registry and git checkouts), rustc's sysroot, and /rustc/<commit>/, the
 * path rustc gives its standard library's sources in coverage data.
 * `rustc(...args)` runs rustc.
 */
export function dependencyFolders(env = process.env, rustc = runRustc) {
  const commit = rustc("-vV").match(/^commit-hash: (\S+)$/m)?.[1];
  const folders = [cargoHome(env), rustc("--print", "sysroot").trim(), ...(commit ? [`/rustc/${commit}`] : [])];
  return folders.map((folder) => `${folder}/`);
}

/** "file: why" for each lcov record that isn't one of the crate's `sources`, nor in the `dependencies` folders. */
function unexpectedRecords(lcov, sources, dependencies) {
  return [...parseLcov(lcov).keys()]
    .filter((file) => !(file in sources) && !dependencies.some((folder) => file.startsWith(folder)))
    .map((file) => `${file.startsWith("/") ? file : RUST_SRC + file}: ${UNEXPECTED_RECORD}`);
}

/**
 * Code the measurement can't see or would misplace: lcov records it can't
 * count, then production code, as "src-tauri/src/<file>:<line>: <why>", in
 * file and line order. `crate` is what the checks need from the
 * repository: the `dependencies` folders (whose records aren't ours), the
 * window's counted files (`windowFiles`, a Set of paths from the
 * repository), the crate `roots` a Cargo.toml names, and the repository's
 * `root`.
 */
export function rustProblems(lcov, sources, { dependencies = [], windowFiles = new Set(), roots = new Set(), root = ROOT } = {}) {
  const crate = { windowFiles, root };
  return [
    ...unexpectedRecords(lcov, sources, dependencies),
    ...productionFiles(lcov, sources, roots).flatMap((production) =>
      problemsIn(production, crate)
        .sort((a, b) => a.line - b.line)
        .map(({ line, why }) => `${RUST_SRC}${production.file}:${line}: ${why}`),
    ),
  ];
}

/**
 * The lines of the Cargo.toml at `file` (from the repository, its `text`)
 * that bring in code from elsewhere or name a crate root, comments left
 * out: [{ line, problem }] for a [workspace] table, a `workspace =` key, or
 * a `path =` key, and [{ line, root }] for a [lib] or [[bin]] path inside
 * src-tauri/src (the crate's own root file, by its path under it).
 */
function cargoLinks(file, text) {
  let table = "";
  return text.split("\n").flatMap((raw, i) => {
    const line = raw.replace(/#.*/, "");
    const header = line.match(TABLE);
    if (header) {
      table = header[1];
      return table.split(".")[0] === "workspace" ? [{ line: i + 1, problem: `a [${table}] table ${OTHER_CRATE}` }] : [];
    }
    const key = line.match(CRATE_KEY);
    if (!key) return [];
    const [, name, value] = key;
    const target = value === undefined ? "" : posix.join(posix.dirname(file), value);
    const isOwnRoot = name === "path" && CRATE_ROOT_TABLES.includes(table) && target.startsWith(RUST_SRC);
    return [isOwnRoot ? { line: i + 1, root: target.slice(RUST_SRC.length) } : { line: i + 1, problem: `\`${name} =\` in [${table}] ${OTHER_CRATE}` }];
  });
}

/** Every Cargo.toml line among the repository's `files` (at `root`) that cargoLinks reads, as [{ file, line, problem or root }]. */
function cargoEntries(root, files) {
  return files.filter((file) => posix.basename(file) === "Cargo.toml").flatMap((file) => cargoLinks(file, readFileSync(join(root, file), "utf8")).map((entry) => ({ file, ...entry })));
}

/**
 * Rust in the repository at `root` (its `files`) that this script doesn't
 * measure: "path: why" for each .rs file outside src-tauri/src (the build
 * script aside), and "path:line: why" for each Cargo.toml line that brings
 * in code from elsewhere.
 */
export function otherRust(root = ROOT, files = repositoryFiles(root)) {
  const outside = files
    .filter((file) => file.endsWith(".rs") && !file.startsWith(RUST_SRC) && file !== BUILD_SCRIPT)
    .map((file) => `${file}: ${RUST_OUTSIDE}`);
  const links = cargoEntries(root, files)
    .filter(({ problem }) => problem)
    .map(({ file, line, problem }) => `${file}:${line}: ${problem}`);
  return [...outside, ...links];
}

/** The crate's .rs files among the repository at `root`'s `files` (links aside): { path under src-tauri/src: its text }, in path order. */
function crateSources(root, files) {
  const crate = files.filter((file) => file.startsWith(RUST_SRC) && file.endsWith(".rs") && !isSymlink(join(root, file)));
  return Object.fromEntries(crate.map((file) => [file.slice(RUST_SRC.length), readFileSync(join(root, file), "utf8")]));
}

/**
 * Prints the crate's lines against the floor, the files the lcov file
 * doesn't have, then its problems: 0 when the floor and the problems pass,
 * else 1. `root` is the repository; `dependencies`, the folders whose lcov
 * records aren't ours (dependencyFolders).
 */
export function main(lcovPath, root = ROOT, dependencies = dependencyFolders()) {
  if (!lcovPath) throw new Error("usage: node scripts/rust-coverage.mjs <lcov file>");
  const lcov = readFileSync(lcovPath, "utf8");
  const src = join(root, RUST_SRC);
  const files = repositoryFiles(root);
  const sources = crateSources(root, files);
  const roots = new Set(cargoEntries(root, files).flatMap(({ root: crateRoot }) => (crateRoot ? [crateRoot] : [])));
  // An lcov of nothing here would pass every file at 0, with no sign the path was wrong.
  if (![...parseLcov(lcov).keys()].some((file) => file in sources)) throw new Error(`${lcovPath} has none of the files under ${RUST_SRC}`);
  const counts = rustFiles(lcov, sources, roots);
  const passes = print("rust", summary(counts.map((f) => ({ ...f, file: join(src, f.file) }))));
  for (const note of unmeasuredFiles(lcov, sources, roots)) console.error(note);
  const linked = symlinkProblems(root, files.filter((file) => file.startsWith(RUST_SRC)));
  const windowFiles = new Set(files.filter(isWindowFile));
  const problems = [...rustProblems(lcov, sources, { dependencies, windowFiles, roots, root }), ...otherRust(root, files), ...linked];
  for (const problem of problems) console.error(problem);
  return passes && problems.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv[2]);
