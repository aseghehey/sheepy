// scripts/moved-only.mjs: whether a refactor's diff only moves lines, from
// fixture diffs (test/fixtures/moved-only/, made with git from a small
// module whose tests move to a file of their own) and from a git repository
// of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, movedOnly, parseDiff, report, rustfmtFlat, RustfmtMissing } from "../scripts/moved-only.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/moved-only/${name}.diff`, import.meta.url), "utf8");

/** A diff of one file, `removed` lines taken out at line 1 and `added` put in at line 1. */
function diffOf(file, removed, added, { created = false } = {}) {
  const head = created
    ? [`diff --git a/${file} b/${file}`, "new file mode 100644", "--- /dev/null", `+++ b/${file}`]
    : [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`];
  const hunk = `@@ -${removed.length ? 1 : 0},${removed.length} +${added.length ? 1 : 0},${added.length} @@`;
  return [...head, hunk, ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n") + "\n";
}

/** A stand-in for rustfmt that formats nothing, so only the text itself can match. */
const noRustfmt = () => null;

test("a pure move passes: the tests' module moved to its own file, de-indented, a line rustfmt rewrapped", () => {
  const result = movedOnly(fixture("pure-move"));
  assert.equal(result.ok, true, report(result, "pure-move"));
  assert.deepEqual(result.notMoved, []);
  assert.deepEqual(
    result.reflowed.map((r) => [r.added.map((a) => a.line), r.removed.map((x) => x.line)]),
    [[[10, 11, 12, 13], [17]]],
    "the closure rustfmt wrote on four lines at its new depth is the one line it was",
  );
  assert.deepEqual(result.headers.map((h) => h.text), ["//! Counting's tests (tally.rs)."]);
  assert.deepEqual(result.wrappers.map((r) => r.text), ["mod tests {", "}"], "the module's own lines go with it");
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.newImports.map((a) => a.text), ["mod tests;"]);
  assert.match(report(result, "origin/main...HEAD"), /\nOK: only moves\.$/);
});

test("a move with one changed line fails, naming that line and the one it replaced", () => {
  const result = movedOnly(fixture("one-changed-line"));
  assert.equal(result.ok, false);
  assert.deepEqual(result.notMoved, [{ file: "src/tally/tests.rs", line: 20, text: '    assert_eq!(tally(&[], "devhost"), 1);' }]);
  const said = report(result, "origin/main...HEAD");
  assert.match(said, /NOT MOVED \(1\)[^\n]*\n {4}src\/tally\/tests\.rs:20: {5}assert_eq!\(tally\(&\[\], "devhost"\), 1\);\n/);
  assert.deepEqual(result.dropped.map((r) => r.line), [24], "the line it replaced fails too");
  assert.match(said, /REMOVED AND NOT ADDED BACK \(1\):\n {4}src\/tally\.rs:24: {9}assert_eq!\(tally\(&\[\], "devhost"\), 0\);/);
  assert.match(said, /\nFAILED: this branch changes more than it moves\.$/);
});

test("a line added twice but removed once fails on the second", () => {
  const diff = diffOf("a.rs", ["    ping();"], []) + diffOf("b.rs", [], ["ping();", "ping();"], { created: true });
  const result = movedOnly(diff, { flat: noRustfmt });
  assert.deepEqual(result.notMoved, [{ file: "b.rs", line: 2, text: "ping();" }]);
});

test("whitespace aside: re-indented lines, and code wrapped on fewer lines, are moved", () => {
  const diff =
    diffOf("a.rs", ["        let total =", "            count(&names);", "\tdone();"], []) +
    diffOf("b.rs", [], ["    let total = count(&names);", "  done();  "], { created: true });
  const result = movedOnly(diff, { flat: noRustfmt });
  assert.equal(result.ok, true, report(result, "test"));
  assert.equal(result.moved, 1);
  assert.deepEqual(result.rewrapped.map((r) => [r.added.map((a) => a.line), r.removed.map((x) => x.line)]), [[[1], [1, 2]]]);
  assert.match(report(result, "test"), /wrapped differently \(the same text but for whitespace outside quotes\):\n {4}b\.rs:1 {2}was a\.rs:1-2\n/);
});

test("whitespace inside quotes counts: a string that lost a space isn't moved", () => {
  for (const [was, now] of [
    ['        run("rm -rf /tmp/a b");', '    run("rm -rf /tmp/ab");'],
    ["        let c = ' ';", "    let c = '';"],
    ["        const s = `a ${b} c`;", "    const s = `a ${b}c`;"],
    ['        say("a \\" b");', '    say("a \\"b");'],
  ]) {
    const result = movedOnly(diffOf("a.rs", [was], []) + diffOf("b.rs", [], [now], { created: true }), { flat: noRustfmt });
    assert.deepEqual(result.notMoved.map((a) => a.text), [now], was);
  }
  const split = movedOnly(diffOf("a.rs", ['        run("a b",', "            c);"], []) + diffOf("b.rs", [], ['    run("a b", c);'], { created: true }), { flat: noRustfmt });
  assert.equal(split.ok, true, report(split, "test"));
});

test("a line dropped in the move fails, named, though everything added was removed", () => {
  const moved = ["fn open(allowed: bool) {", "    if !allowed {", "        return;", "    }", "    go();", "}"];
  const diff = diffOf("a.rs", moved, []) + diffOf("b.rs", [], [moved[0], moved[4], moved[5]], { created: true });
  const result = movedOnly(diff, { flat: noRustfmt });
  assert.deepEqual(result.notMoved, []);
  assert.deepEqual(result.dropped.map((r) => r.text), ["    if !allowed {", "        return;", "    }"]);
  assert.equal(result.ok, false);
  assert.match(report(result, "test"), /REMOVED AND NOT ADDED BACK \(3\):\n {4}a\.rs:2: {5}if !allowed \{\n/);
});

test("a module's `mod name {` and its `}` go only when it's declared from its own file, and only as many braces", () => {
  const body = ["mod tests {", "    use super::*;", "    fn t() {}", "}"];
  const moved = diffOf("a.rs", body, ["mod tests;"]) + diffOf("a/tests.rs", [], ["use super::*;", "fn t() {}"], { created: true });
  const result = movedOnly(moved, { flat: noRustfmt });
  assert.equal(result.ok, true, report(result, "test"));
  assert.deepEqual(result.wrappers.map((r) => r.text), ["mod tests {", "}"]);
  const inlined = diffOf("a.rs", body, []) + diffOf("b.rs", [], ["use super::*;", "fn t() {}"], { created: true });
  assert.deepEqual(movedOnly(inlined, { flat: noRustfmt }).dropped.map((r) => r.text), ["mod tests {", "}"], "no `mod tests;` added: the module is gone");
  const extra = diffOf("a.rs", [...body, "}"], ["mod tests;"]) + diffOf("a/tests.rs", [], ["use super::*;", "fn t() {}"], { created: true });
  assert.deepEqual(movedOnly(extra, { flat: noRustfmt }).dropped.map((r) => r.line), [5], "one brace for one module");
});

test("blank, mod and use lines (all of a use over several lines), imports and visibility need no removed line", () => {
  const rust = diffOf("a.rs", ["fn helper() {}", "struct Seen;"], [
    "",
    "mod tests;",
    "pub(crate) mod fake;",
    "use std::collections::{",
    "    BTreeMap,",
    "    HashMap,",
    "};",
    "pub use crate::hc::local_command;",
    "pub(super) fn helper() {}",
    "pub(in crate::sessions) struct Seen;",
  ]);
  const js =
    diffOf("a.js", ["function look() {}"], []) +
    diffOf("b.js", [], ["import {", "  look,", "  see,", '} from "./c.js";', 'import x from "./x.js";', "export function look() {}"], { created: true });
  const python = diffOf("c.py", [], ["import json", "from os import path"]);
  const result = movedOnly(rust + js + python, { flat: noRustfmt });
  assert.equal(result.ok, true, report(result, "test"));
  assert.equal(result.counts.blank, 1);
  assert.deepEqual(
    result.newImports.map((a) => a.text),
    ["mod tests;", "pub(crate) mod fake;", "use std::collections::{", "    BTreeMap,", "    HashMap,", "};", "pub use crate::hc::local_command;", "import {", "  look,", "  see,", '} from "./c.js";', 'import x from "./x.js";', "import json", "from os import path"],
  );
  assert.match(report(result, "test"), /new use, import and mod lines \(read them\):\n {4}a\.rs:2: mod tests;\n/);
  assert.equal(result.moved, 3, "the visibility changes are moves of the same lines");
});

test("a use or an import is only that: code after it on its line, or after it ends, is checked", () => {
  const diff = diffOf("a.rs", [], ["use std::fmt;", "fn added() {}", "use std::io::{Read,", "Write};", "let x = 1;"]);
  const result = movedOnly(diff, { flat: noRustfmt });
  assert.deepEqual(result.notMoved.map((a) => a.text), ["fn added() {}", "let x = 1;"]);
  const riders = [
    'import x from "./x.js"; x.wipe();',
    'use std::fs; fn gone() { fs::remove_dir_all("/srv").ok(); }',
    "use std::fs; struct S;",
    'import { a } from "./a.js"; a();',
    "import os; os.remove('/srv')",
    "from os import path; path.x()",
    "import(\"./x.js\").then(run);",
  ];
  for (const line of riders) {
    assert.deepEqual(movedOnly(diffOf("b.js", [], [line]), { flat: noRustfmt }).notMoved.map((a) => a.text), [line], line);
  }
  const over = movedOnly(diffOf("c.rs", [], ["use a::{", "    b,", "}; fn x() {}", "use c::{", "    d,", "};", "struct S;"]), { flat: noRustfmt });
  assert.deepEqual(over.notMoved.map((a) => a.text), ["}; fn x() {}", "struct S;"], "a use over several lines ends at its `;`");
  const js = movedOnly(diffOf("d.js", [], ["import {", "  a,", "  b(),", "} from \"./a.js\";"]), { flat: noRustfmt });
  assert.deepEqual(js.notMoved.map((a) => a.text), ["  b(),", '} from "./a.js";']);
});

test("comments at the top of a new file are allowed and listed; a comment anywhere else is new text", () => {
  const diff =
    diffOf("new.rs", [], ["//! What this module is.", "//! On two lines.", "", "// Not the header.", "fn x() {}"], { created: true }) +
    diffOf("old.rs", ["fn x() {}"], ["// A comment added to a file that was there."]);
  const result = movedOnly(diff, { flat: noRustfmt });
  assert.deepEqual(result.headers.map((h) => h.text), ["//! What this module is.", "//! On two lines."]);
  assert.deepEqual(result.notMoved.map((a) => a.text), ["// Not the header.", "// A comment added to a file that was there."]);
});

test("a file taken off file-size.test.js's OVER_BUDGET is a removal a move may make; adding one isn't", () => {
  const off = movedOnly(diffOf("test/file-size.test.js", ['  "src-tauri/src/files.rs", // 2597'], []), { flat: noRustfmt });
  assert.equal(off.ok, true, report(off, "test"));
  assert.deepEqual(off.wrappers.map((r) => r.line), [1]);
  const elsewhere = movedOnly(diffOf("test/other.test.js", ['  "src-tauri/src/files.rs", // 2597'], []), { flat: noRustfmt });
  assert.equal(elsewhere.dropped.length, 1, "only in that file");
  const on = movedOnly(diffOf("test/file-size.test.js", [], ['  "src-tauri/src/big.rs", // 900']), { flat: noRustfmt });
  assert.equal(on.notMoved.length, 1);
});

test("rustfmt has to write both the same: a closure whose body changed as it was rewrapped fails", () => {
  const diff =
    diffOf("a.rs", ["        let next = |n: u32| {", "            n + 1", "        };"], []) +
    diffOf("b.rs", [], ["    let next = |n: u32| n + 2;"], { created: true });
  const result = movedOnly(diff);
  assert.deepEqual(result.notMoved.map((a) => a.text), ["    let next = |n: u32| n + 2;"]);
  const same = movedOnly(diff.replace("n + 2", "n + 1"));
  assert.equal(same.ok, true, report(same, "test"));
  assert.equal(same.reflowed.length, 1, "the braces rustfmt took off are the only difference");
});

test("a block keeps its own copy of a common line, so another block rustfmt rewrapped still has its own", () => {
  const diff =
    diffOf("a.rs", ["        let next = |n: u32| {", "            n + 1", "        };", "        let go = || {", "            run();", "        };"], []) +
    diffOf("b.rs", [], ["    let go = || {", "        run();", "    };", "    let next = |n: u32| n + 1;"], { created: true });
  const result = movedOnly(diff);
  assert.equal(result.ok, true, report(result, "test"));
  assert.deepEqual(result.reflowed.map((r) => r.removed.map((x) => x.line)), [[1, 2, 3]]);
});

test("without rustfmt on PATH, it says so", () => {
  assert.throws(() => rustfmtFlat("let a = 1;", "2024", { env: { PATH: "/nowhere" } }), RustfmtMissing);
  const diff = diffOf("a.rs", ["        let next = |n: u32| {", "            n + 1", "        };"], []) + diffOf("b.rs", [], ["    let next = |n: u32| n + 1;"], { created: true });
  const result = movedOnly(diff, { flat: () => { throw new RustfmtMissing("rustfmt isn't on PATH"); } });
  assert.equal(result.rustfmtMissing, true);
  assert.match(report(result, "test"), /rustfmt isn't on PATH, so Rust code it would have reflowed is listed as not moved: install it/);
});

test("rustfmt isn't asked about other languages", () => {
  let asked = 0;
  const diff = diffOf("a.js", ["const f = (n) => {", "  return n;", "};"], ["const f = (n) => n;"]);
  const result = movedOnly(diff, { flat: () => (asked++, "same") });
  assert.equal(asked, 0);
  assert.deepEqual(result.notMoved.map((a) => a.text), ["const f = (n) => n;"]);
});

test("a binary file can't be checked, so it fails, named", () => {
  const diff = "diff --git a/icon.png b/icon.png\nindex 1..2 100644\nBinary files a/icon.png and b/icon.png differ\n";
  const result = movedOnly(diff, { flat: noRustfmt });
  assert.equal(result.ok, false);
  assert.match(report(result, "test"), /NOT CHECKED, a binary file: Binary files a\/icon\.png and b\/icon\.png differ/);
});

test("the diff is read with each line's file and number, quoted paths, a removed file and lines that look like headers", () => {
  const diff = [
    'diff --git "a/sp ace.rs" "b/sp ace.rs"',
    'deleted file mode 100644',
    '--- "a/sp ace.rs"',
    "+++ /dev/null",
    "@@ -3,2 +0,0 @@",
    "---- not a header",
    "-kept",
    "diff --git a/b.rs b/b.rs",
    "--- a/b.rs",
    "+++ b/b.rs",
    "@@ -10 +12,2 @@ fn context() {",
    "-one",
    "++++ not a header either",
    "+two",
    "\\ No newline at end of file",
  ].join("\n");
  const { added, removed, created } = parseDiff(diff);
  assert.deepEqual(removed, [
    { file: "sp ace.rs", line: 3, text: "--- not a header" },
    { file: "sp ace.rs", line: 4, text: "kept" },
    { file: "b.rs", line: 10, text: "one" },
  ]);
  assert.deepEqual(added, [
    { file: "b.rs", line: 12, text: "+++ not a header either" },
    { file: "b.rs", line: 13, text: "two" },
  ]);
  assert.deepEqual([...created], []);
});

/** Runs git in `dir`, failing the test if it fails. */
function git(dir, ...args) {
  const run = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
}

test("it checks the branch's commits since the base: 0 for a move, 1 for a change, 2 when git can't say", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moved-only-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.rs"), "fn a() {}\n\nfn b() {}\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  git(dir, "checkout", "-qb", "move");
  writeFileSync(join(dir, "src/a.rs"), "fn a() {}\n\nmod b;\n");
  writeFileSync(join(dir, "src/b.rs"), "fn b() {}\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "move b");
  // Not committed, so not looked at.
  writeFileSync(join(dir, "src/b.rs"), "fn changed() {}\n");

  const said = [];
  assert.equal(main(["main"], { cwd: dir, log: (s) => said.push(s), flat: noRustfmt }), 0, said.join("\n"));
  assert.match(said.join("\n"), /^moved-only: main\.\.\.HEAD\n/);

  git(dir, "commit", "-qam", "change b");
  said.length = 0;
  assert.equal(main(["main"], { cwd: dir, log: (s) => said.push(s), flat: noRustfmt }), 1);
  assert.match(said.join("\n"), /src\/b\.rs:1: fn changed\(\) \{\}/);

  said.length = 0;
  assert.equal(main(["no-such-base"], { cwd: dir, log: (s) => said.push(s) }), 2);
  assert.match(said.join("\n"), /git diff no-such-base\.\.\.HEAD failed: /);
});

test("npm run moved-only runs it", () => {
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
  assert.equal(scripts["moved-only"], "node scripts/moved-only.mjs");
});
