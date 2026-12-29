// Whether a branch only moves code (docs/design/modularity-plan.md, check 4
// of "Every refactor pull request"): every line its diff adds is a line it
// removes, and every line it removes is added back, whitespace aside, apart
// from blank lines, `mod` and `use` lines (`import` in JS, TS and Python)
// and visibility (`pub`, `pub(crate)`, `export`). It names every other
// line, and fails.
//
//   npm run moved-only -- origin/main     (or: node scripts/moved-only.mjs <base>)
//
// It reads `git diff <base>...HEAD`: the branch's commits since it left
// <base>, not what isn't committed yet.
//
// An added line counts as moved when it is:
// - the same text, trimmed, with a visibility word added or taken off, as a
//   removed line not already counted for another (a line added twice must
//   be removed twice). Among removed copies of the same text, the one after
//   the previous added line's is taken first, so a block keeps its own lines;
// - or in a run of added lines whose text, without the whitespace outside
//   quotes, is that of a run of removed ones: code wrapped differently at
//   its new depth. Listed;
// - or, for Rust, in a run of added lines rustfmt writes the same as a run
//   of removed ones when both are formatted on one line (rustfmt takes off
//   a closure's braces, or a trailing comma, when the code fits on a line at
//   its new depth). Listed as reflowed. rustfmt must be on PATH.
// Allowed without a removed line, and listed as new text to read: a `use`
// or `import` line that is only that (all the lines of one written over
// several), a `mod name;` line, and the `//` lines at the top of a file the
// branch adds (the `//!` saying what a new module is, as AGENTS.md asks).
// A removed line not added back fails it too, unless it is a `use`, an
// `import` or a `mod name;` line, the `mod name {` of a module the branch
// declares from its own file (`mod name;`), with as many lone `}` as those,
// or a file taken off test/file-size.test.js's OVER_BUDGET. Listed.
//
// What it can't see: lines put in a different order within a run, and the
// whitespace at the start of a line inside a string that spans lines. The
// tests, the same on the base and on the branch, are the check for those.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** A visibility word at the start of a line: Rust's `pub`, `pub(crate)`, `pub(in …)`, JS and TS's `export`. */
const VISIBILITY = /^(?:pub(?:\s*\([^)]*\))?|export)\s+/;

/** A Rust module declared from its own file: `mod tests;`. */
const MOD = /^mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;$/;

/** A Rust module written inline, as its first line: `mod tests {`. */
const MOD_BLOCK = /^mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{$/;

/**
 * Lines that only bring names in, by language: a whole one (`one`), the
 * first line of one written over several (`opens`), a line in the middle
 * (`goesOn`) and its last line (`closes`). Each allows only the characters
 * of names, paths and module strings, so no code can ride along.
 */
const IMPORTS = [
  // Rust: `use a::b;`, `use a::{b, c as d};`, over several lines up to `};`.
  { one: /^use\s+[\w:{}*,\s]+;$/, opens: /^use\s+[\w:{}*,\s]*\{[\w:{}*,\s]*$/, goesOn: /^[\w:{}*,\s]*$/, closes: /^[\w:{}*,\s]*;$/ },
  // JS and TS: `import x from "m";`, `import { a, b as c } from "m";`, `import * as m from "m";`, `import "m";`.
  {
    one: /^import\s+(?:(?:type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[\w$\s,]*\}|\*\s+as\s+[\w$]+)?\s*from\s+)?(["'])[\w$@./-]*\1;?$/,
    opens: /^import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{[\w$\s,]*$/,
    goesOn: /^[\w$\s,]*$/,
    closes: /^[\w$\s,]*\}\s*from\s+(["'])[\w$@./-]*\1;?$/,
  },
  // Python: `import a.b as c`, `from .a import b, c`, `from a import (` up to `)`.
  {
    one: /^(?:import\s+[\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*|from\s+[\w.]+\s+import\s+(?:\*|[\w\s,]+|\([\w\s,]*\)))$/,
    opens: /^from\s+[\w.]+\s+import\s+\([\w\s,]*$/,
    goesOn: /^[\w\s,]*$/,
    closes: /^[\w\s,]*\)$/,
  },
];

/**
 * Bytes of diff git may print. Moving all of lib.rs, the biggest file
 * (17,185 lines, 665 KB at b33ca42), is about 1.3 MB of diff; this is a
 * round power of two far past it, not a measured limit.
 */
const DIFF_BYTES = 1 << 30;

/**
 * A file listed in test/file-size.test.js's OVER_BUDGET, which a move takes
 * off once the file fits (the plan says so): `"src-tauri/src/files.rs", // 2597`.
 */
const OVER_BUDGET_FILE = "test/file-size.test.js";
const OVER_BUDGET_ENTRY = /^"[\w./-]+",(?:\s*\/\/.*)?$/;

/** A comment line, as a new file's header is written. */
const COMMENT = /^\/\//;

/** A line's text as it's compared: trimmed, and without a visibility word. */
export function key(text) {
  return text.trim().replace(VISIBILITY, "");
}

/**
 * A line's text without the whitespace outside quotes, to compare code
 * wrapped differently: `"a b"` keeps its space. A quote is `"`, a backtick,
 * or a `'` with another after it on the line (so a Rust lifetime may keep
 * some spaces too, which can only make a match fail).
 */
export function squash(text) {
  const t = key(text);
  let out = "";
  let quote = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quote) {
      out += c;
      if (c === "\\" && i + 1 < t.length) out += t[++i];
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "`" || (c === "'" && t.indexOf("'", i + 1) > i)) {
      quote = c;
      out += c;
    } else if (!/\s/.test(c)) out += c;
  }
  return out;
}

/**
 * Whether a line only brings names in, given the language of the import
 * it is inside (`open`, or null): `{ is, open }`, `open` for the next line.
 */
export function importStep(text, open) {
  if (open !== null) {
    const grammar = IMPORTS[open];
    if (grammar.closes.test(text)) return { is: true, open: null };
    if (grammar.goesOn.test(text)) return { is: true, open };
    return { is: false, open: null };
  }
  for (const [i, grammar] of IMPORTS.entries()) {
    if (grammar.one.test(text)) return { is: true, open: null };
    if (grammar.opens.test(text)) return { is: true, open: i };
  }
  return { is: false, open: null };
}

/** A path from a `--- a/…` or `+++ b/…` line, or null for /dev/null. */
function pathOf(header) {
  let path = header.slice(4).replace(/\t.*$/, "");
  if (path === "/dev/null") return null;
  if (path.startsWith('"')) path = JSON.parse(path);
  return path.replace(/^[ab]\//, "");
}

/**
 * The lines a unified diff (git's, with `--no-renames`) adds and removes,
 * each with its file and line number there, in order; the files it creates;
 * and its binary files, which this can't look into.
 */
export function parseDiff(diff) {
  const added = [];
  const removed = [];
  const created = new Set();
  const binary = [];
  let from = null;
  let to = null;
  let old = 0;
  let now = 0;
  let inHunk = false;
  let isNew = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      isNew = false;
      from = to = null;
    } else if (!inHunk && line.startsWith("new file mode")) {
      isNew = true;
    } else if (!inHunk && line.startsWith("--- ")) {
      from = pathOf(line);
    } else if (!inHunk && line.startsWith("+++ ")) {
      to = pathOf(line);
      if (isNew && to) created.add(to);
    } else if (!inHunk && line.startsWith("Binary files ")) {
      binary.push(line);
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!m) throw new Error(`a hunk header this can't read: ${line}`);
      old = Number(m[1]);
      now = Number(m[2]);
      inHunk = true;
    } else if (inHunk && line.startsWith("+")) {
      added.push({ file: to, line: now++, text: line.slice(1) });
    } else if (inHunk && line.startsWith("-")) {
      removed.push({ file: from, line: old++, text: line.slice(1) });
    } else if (inHunk && line.startsWith(" ")) {
      old++;
      now++;
    }
  }
  return { added, removed, created, binary };
}

/** Which added lines are blank, `mod`, `use` (all its lines) or a new file's header comment: allowed without a removed line. */
function allowedKinds(added, created) {
  const kinds = new Array(added.length).fill(null);
  let open = null;
  let header = null;
  added.forEach((entry, i) => {
    const text = key(entry.text);
    const first = i === 0 || !follows(added[i - 1], entry);
    if (first) {
      header = created.has(entry.file) && entry.line === 1 ? entry.file : null;
      open = null;
    }
    if (header === entry.file && COMMENT.test(text)) {
      kinds[i] = "header";
      return;
    }
    header = null;
    if (text === "" && open === null) {
      kinds[i] = "blank";
      return;
    }
    const step = importStep(text, open);
    open = step.open;
    if (step.is) kinds[i] = "use";
    else if (MOD.test(text)) kinds[i] = "mod";
  });
  return kinds;
}

/** Whether entry `b` is the line right after entry `a` in the same file. */
function follows(a, b) {
  return a && b && a.file === b.file && b.line === a.line + 1;
}

/** The leftover lines (indices into `list`, not `taken`) as runs of consecutive lines of one file. */
function runsOf(list, taken) {
  const runs = [];
  list.forEach((entry, i) => {
    if (taken[i]) return;
    const last = runs.at(-1);
    if (last && follows(list[last.at(-1)], entry)) last.push(i);
    else runs.push([i]);
  });
  return runs;
}

/**
 * Pairs runs of leftover added lines with runs of leftover removed lines
 * whose text, through `same`, is equal, marking both taken. A run is tried
 * from each of its lines, so it can stand against parts of several.
 */
function pairRuns(added, removed, addedTaken, removedTaken, same, onPair) {
  for (const aRun of runsOf(added, addedTaken)) {
    for (let a = 0; a < aRun.length; a++) {
      if (addedTaken[aRun[a]]) continue;
      let found = null;
      for (const rRun of runsOf(removed, removedTaken)) {
        for (let r = 0; r < rRun.length && !found; r++) {
          found = same(aRun.slice(a), rRun.slice(r));
        }
        if (found) break;
      }
      if (!found) continue;
      const [aIdx, rIdx] = found;
      aIdx.forEach((i) => (addedTaken[i] = true));
      rIdx.forEach((i) => (removedTaken[i] = true));
      onPair?.(aIdx, rIdx);
      a += aIdx.length - 1;
    }
  }
}

/**
 * The points where the leading parts of two runs, through `norm`, read the
 * same, ending on a line of each: their index lists, shortest first.
 */
function* alignments(added, removed, aRun, rRun, norm) {
  let a = 0;
  let r = 0;
  let left = norm(added[aRun[0]].text);
  let right = norm(removed[rRun[0]].text);
  if (!left || !right) return;
  for (;;) {
    if (left === right) {
      yield [aRun.slice(0, a + 1), rRun.slice(0, r + 1)];
      // A next line that reads as nothing (a closing `};` without its
      // punctuation) may belong to this part: try with it too.
      if (r + 1 < rRun.length && norm(removed[rRun[r + 1]].text) === "") {
        r++;
        continue;
      }
      if (a + 1 < aRun.length && norm(added[aRun[a + 1]].text) === "") {
        a++;
        continue;
      }
    }
    if (left.length <= right.length) {
      if (!right.startsWith(left) || ++a >= aRun.length) return;
      left += norm(added[aRun[a]].text);
    } else {
      if (!left.startsWith(right) || ++r >= rRun.length) return;
      right += norm(removed[rRun[r]].text);
    }
  }
}

/** The shortest leading parts of two runs whose text, without whitespace outside quotes, is the same (code wrapped differently). */
function sameSquashed(added, removed) {
  return (aRun, rRun) => alignments(added, removed, aRun, rRun, squash).next().value ?? null;
}

/**
 * The shortest leading parts of two runs of Rust that rustfmt writes the
 * same (`flat`). Tried only where they read the same without whitespace,
 * braces, commas and semicolons: the punctuation rustfmt adds or takes away
 * when it wraps code again.
 */
function sameFormatted(added, removed, flat) {
  const loose = (text) => squash(text).replace(/[{},;]/g, "");
  return (aRun, rRun) => {
    if (!added[aRun[0]].file?.endsWith(".rs") || !removed[rRun[0]].file?.endsWith(".rs")) return null;
    for (const [aIdx, rIdx] of alignments(added, removed, aRun, rRun, loose)) {
      const left = flat(aIdx.map((i) => added[i].text).join("\n"));
      if (left !== null && left === flat(rIdx.map((i) => removed[i].text).join("\n"))) return [aIdx, rIdx];
    }
    return null;
  };
}

/** Thrown when rustfmt isn't on PATH, so the check can say so. */
export class RustfmtMissing extends Error {}

/**
 * Rust code as rustfmt writes it on one line (a line as wide as any code
 * here), so how it was wrapped, a trailing comma or a closure's braces
 * don't matter: as statements in a function, else as items. Null if
 * rustfmt can't read it as either; RustfmtMissing if there's no rustfmt.
 */
export function rustfmtFlat(code, edition, { env = process.env } = {}) {
  for (const [before, after] of [["fn __moved_only() {\n", "\n}\n"], ["", "\n"]]) {
    const run = spawnSync("rustfmt", ["--edition", edition, "--emit", "stdout", "--config", "max_width=1000,use_small_heuristics=Max"], {
      input: before + code + after,
      encoding: "utf8",
      env,
    });
    if (run.error?.code === "ENOENT") throw new RustfmtMissing("rustfmt isn't on PATH");
    if (run.error) throw run.error;
    if (run.status === 0) return run.stdout.split("\n").map((l) => l.trim()).join("\n");
  }
  return null;
}

/** The Rust edition rustfmt reads code as, from src-tauri/Cargo.toml. */
function edition() {
  const toml = readFileSync(fileURLToPath(new URL("../src-tauri/Cargo.toml", import.meta.url)), "utf8");
  const m = /^edition\s*=\s*"(\d+)"/m.exec(toml);
  if (!m) throw new Error("src-tauri/Cargo.toml says no edition");
  return m[1];
}

/**
 * The removed lines left over that a move takes away as it should: `use`,
 * `import` and `mod name;` lines, the `mod name {` of each module the
 * branch now declares from its own file, and as many lone `}`, and files
 * taken off OVER_BUDGET. The rest were dropped.
 */
function wrappersOf(leftover, added, kinds) {
  const declared = new Set(added.filter((_, i) => kinds[i] === "mod").map((a) => key(a.text).replace(/^mod\s+|\s*;$/g, "")));
  const blocks = leftover.filter((r) => declared.has(MOD_BLOCK.exec(key(r.text))?.[1]));
  let braces = blocks.length;
  const wrappers = new Set(blocks);
  let open = null;
  leftover.forEach((r, i) => {
    if (i === 0 || !follows(leftover[i - 1], r)) open = null;
    const text = key(r.text);
    const step = importStep(text, open);
    open = step.open;
    if (step.is || MOD.test(text) || (r.file === OVER_BUDGET_FILE && OVER_BUDGET_ENTRY.test(text))) wrappers.add(r);
    else if (text === "}" && braces > 0) {
      braces--;
      wrappers.add(r);
    }
  });
  return { wrappers: leftover.filter((r) => wrappers.has(r)), dropped: leftover.filter((r) => !wrappers.has(r)) };
}

/**
 * Checks a diff: what it adds that's moved, allowed or reflowed, and what
 * isn't moved or was dropped. `flat` formats Rust as rustfmtFlat does (a
 * stand-in in tests).
 */
export function movedOnly(diff, { flat } = {}) {
  const { added, removed, created, binary } = parseDiff(diff);
  const kinds = allowedKinds(added, created);
  const addedTaken = kinds.map((k) => k === "blank");
  const removedTaken = removed.map((r) => key(r.text) === "");

  // The same text. Among removed copies, the one after the previous added
  // line's comes first. A `use` or `mod` line takes a removed copy too, if
  // there is one: only the new ones are listed.
  const copies = new Map();
  removed.forEach((r, i) => {
    if (removedTaken[i]) return;
    const k = key(r.text);
    if (!copies.has(k)) copies.set(k, []);
    copies.get(k).push(i);
  });
  let previous = null;
  let moved = 0;
  added.forEach((entry, i) => {
    if (addedTaken[i]) return;
    const free = (copies.get(key(entry.text)) ?? []).filter((r) => !removedTaken[r]);
    const prev = follows(added[i - 1], entry) ? previous : null;
    const pick = free.find((r) => prev !== null && follows(removed[prev], removed[r])) ?? free[0];
    previous = pick ?? null;
    if (pick === undefined) return;
    addedTaken[i] = true;
    removedTaken[pick] = true;
    moved++;
  });
  const allowed = kinds.map((k, i) => k !== null && k !== "blank" && !addedTaken[i]);
  allowed.forEach((yes, i) => yes && (addedTaken[i] = true));

  const rewrapped = [];
  pairRuns(added, removed, addedTaken, removedTaken, sameSquashed(added, removed), (a, r) =>
    rewrapped.push({ added: a.map((i) => added[i]), removed: r.map((i) => removed[i]) }),
  );

  const reflowed = [];
  let rustfmtMissing = false;
  let rustfmt = flat;
  if (!rustfmt && added.some((a, i) => !addedTaken[i] && a.file?.endsWith(".rs"))) {
    const ed = edition();
    rustfmt = (code) => rustfmtFlat(code, ed);
  }
  if (rustfmt) {
    try {
      pairRuns(added, removed, addedTaken, removedTaken, sameFormatted(added, removed, rustfmt), (a, r) =>
        reflowed.push({ added: a.map((i) => added[i]), removed: r.map((i) => removed[i]) }),
      );
    } catch (e) {
      if (!(e instanceof RustfmtMissing)) throw e;
      rustfmtMissing = true;
    }
  }

  const notMoved = added.filter((_, i) => !addedTaken[i]);
  const { wrappers, dropped } = wrappersOf(removed.filter((_, i) => !removedTaken[i]), added, kinds);
  const lines = (runs) => runs.reduce((n, r) => n + r.added.length, 0);
  return {
    added: added.length,
    moved,
    rewrapped,
    reflowed,
    counts: { rewrapped: lines(rewrapped), reflowed: lines(reflowed), blank: kinds.filter((k) => k === "blank").length },
    newImports: added.filter((_, i) => allowed[i] && (kinds[i] === "use" || kinds[i] === "mod")),
    headers: added.filter((_, i) => allowed[i] && kinds[i] === "header"),
    notMoved,
    wrappers,
    dropped,
    binary,
    rustfmtMissing,
    ok: notMoved.length === 0 && dropped.length === 0 && binary.length === 0,
  };
}

/** `file:line` for a line, or `file:first-last` for a run of them. */
function where(lines) {
  const [first, last] = [lines[0], lines.at(-1)];
  return first === last ? `${first.file}:${first.line}` : `${first.file}:${first.line}-${last.line}`;
}

/** The check's result as a person reads it. */
export function report(result, range) {
  const { rewrapped, reflowed, blank } = result.counts;
  const out = [
    `moved-only: ${range}`,
    `  ${result.added} lines added: ${result.moved} moved as they were, ${rewrapped} wrapped differently, ${reflowed} reflowed by rustfmt, ${blank} blank,`,
    `  ${result.newImports.length} new use, import or mod lines, ${result.headers.length} new files' header comments`,
  ];
  const lines = (title, list) => {
    if (!list.length) return;
    out.push(`  ${title}:`);
    for (const l of list) out.push(`    ${l.file}:${l.line}: ${l.text}`);
  };
  const runs = (title, list) => {
    if (!list.length) return;
    out.push(`  ${title}:`);
    for (const r of list) out.push(`    ${where(r.added)}  was ${where(r.removed)}`);
  };
  lines("new use, import and mod lines (read them)", result.newImports);
  lines("new files' header comments (new text: read them)", result.headers);
  runs("wrapped differently (the same text but for whitespace outside quotes)", result.rewrapped);
  runs("reflowed (the same code as rustfmt writes it at its new depth)", result.reflowed);
  lines("taken away with the move (a moved module's `mod … {` and `}`, use, import and mod lines, files off OVER_BUDGET)", result.wrappers);
  for (const b of result.binary) out.push(`  NOT CHECKED, a binary file: ${b}`);
  if (result.rustfmtMissing) out.push("  rustfmt isn't on PATH, so Rust code it would have reflowed is listed as not moved: install it (rustup component add rustfmt)");
  lines(`REMOVED AND NOT ADDED BACK (${result.dropped.length})`, result.dropped);
  lines(`NOT MOVED (${result.notMoved.length}): added lines the branch doesn't remove anywhere`, result.notMoved);
  out.push(result.ok ? "OK: only moves." : "FAILED: this branch changes more than it moves.");
  return out.join("\n");
}

/** Runs the check on `git diff <base>...HEAD` in `cwd`; the exit code: 0 only moves, 1 not, 2 couldn't check. */
export function main(args, { cwd = process.cwd(), log = console.log, flat } = {}) {
  const base = args[0] ?? "origin/main";
  const range = `${base}...HEAD`;
  const diff = spawnSync(
    "git",
    ["diff", "--no-renames", "--no-color", "--no-ext-diff", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", range],
    { cwd, encoding: "utf8", maxBuffer: DIFF_BYTES },
  );
  if (diff.status !== 0) {
    log(`moved-only: git diff ${range} failed: ${(diff.stderr || diff.error?.message || "").trim()}`);
    return 2;
  }
  const result = movedOnly(diff.stdout, { flat });
  log(report(result, range));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
