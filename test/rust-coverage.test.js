// scripts/rust-coverage.mjs: which Rust lines are production code, and how
// llvm-cov's lcov adds up over them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { maskCode, testModules, parseLcov, rustFiles, rustProblems, otherRust, dependencyFolders, main } from "../scripts/rust-coverage.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const NOT_COMPILED = "CI's coverage build (Linux, debug) doesn't compile this code, so its lines are never measured; code like this needs a coverage job that compiles it";

/** Source from lines, so tests can name lines by number (1-based). */
const rust = (...lines) => lines.join("\n");
const testLines = (source) => [...testModules(source).lines].sort((a, b) => a - b);

test("comments, strings and character literals are blanked, and every index and line kept", () => {
  const source = rust(
    `let a = "{ \\" }"; // {`,
    `let b = r#"}"#; let c = br"{"; /* { /* } */ } */`,
    `let d = '{'; let e = '\\''; fn f<'a>(x: &'a str) {}`,
  );
  const masked = maskCode(source);
  assert.equal(masked.length, source.length);
  assert.deepEqual(masked.split("\n").map((l) => l.length), source.split("\n").map((l) => l.length));
  // Only the function's own braces are left; the lifetimes are code.
  assert.equal(masked.replace(/[^{}]/g, ""), "{}");
  assert.match(masked, /fn f<'a>\(x: &'a str\)/);
});

test("an inline #[cfg(test)] module is test code from its attribute to its closing brace", () => {
  const source = rust(
    "fn shipped() {}", //    1
    "#[cfg(test)]", //       2
    "mod tests {", //        3
    "    #[test]", //        4
    "    fn it() {}", //     5
    "}", //                  6
    "fn after() {}", //      7
  );
  assert.deepEqual(testLines(source), [2, 3, 4, 5, 6]);
});

test("a nested test module ends at its own brace, not the file's next closing one", () => {
  const source = rust(
    "mod outer {", //            1
    "    fn shipped() {}", //    2
    "    #[cfg(test)]", //       3
    "    mod tests {", //        4
    "        fn it() {}", //     5
    "    }", //                  6
    "    fn also_shipped() {}", // 7
    "}", //                      8
    "#[cfg(test)]", //           9
    "mod more {", //            10
    "    #[cfg(test)]", //      11
    "    mod inner {}", //      12
    "}", //                     13
  );
  assert.deepEqual(testLines(source), [3, 4, 5, 6, 9, 10, 11, 12, 13]);
});

test("#[cfg(test)] on a function, a statement or a block leaves it counted", () => {
  const source = rust(
    "#[cfg(test)]", //                 1
    "fn download() -> String {", //    2
    "    String::new()", //            3
    "}", //                            4
    "fn bin() -> u8 {", //             5
    "    #[cfg(test)]", //             6
    "    return 1;", //                7
    "    #[cfg(test)]", //             8
    "    {", //                        9
    "        let _module = 0;", //    10
    "    }", //                       11
    "    2", //                       12
    "}", //                           13
  );
  assert.deepEqual(testLines(source), []);
});

test("braces in a test module's strings, characters and comments don't end it early", () => {
  const source = rust(
    `const OPEN: &str = "{";`, //        1
    "#[cfg(test)]", //                   2
    "mod tests {", //                    3
    `    const A: &str = "}";`, //       4
    `    const B: &str = r#"}"#;`, //    5
    "    const C: char = '}';", //       6
    "    // }", //                       7
    "    /* } */", //                    8
    "}", //                              9
    "fn shipped() {}", //               10
  );
  assert.deepEqual(testLines(source), [2, 3, 4, 5, 6, 7, 8, 9]);
});

test("other attributes, a visibility and doc comments may stand between #[cfg(test)] and mod", () => {
  const source = rust(
    "#[cfg(test)]", //                  1
    "#[allow(dead_code)]", //           2
    "/// The answers the tests give.", // 3
    "pub(crate) mod answers {", //      4
    "}", //                             5
    "#[cfg(test)]", //                  6
    "pub mod fake;", //                 7
  );
  const { lines, files } = testModules(source);
  assert.deepEqual([...lines], [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(files, ["fake"]);
});

test("lcov's lines are read for the crate's files by their path under src-tauri/src, and for any other file by its whole path", () => {
  const lcov = rust(
    "SF:/home/runner/work/sheepy/sheepy/src-tauri/src/lib.rs",
    "DA:1,3",
    "DA:2,0",
    "end_of_record",
    "SF:/root/.cargo/registry/src/dep/src/lib.rs",
    "DA:1,1",
    "end_of_record",
    "SF:/work/src-tauri/src/hc/fake.rs",
    "DA:4,0",
    "end_of_record",
    "SF:/home/runner/work/sheepy/sheepy/src-tauri/src/lib.rs",
    "DA:2,5",
    "end_of_record",
  );
  const files = parseLcov(lcov);
  assert.deepEqual([...files.keys()], ["lib.rs", "/root/.cargo/registry/src/dep/src/lib.rs", "hc/fake.rs"]);
  assert.deepEqual([...files.get("lib.rs")], [[1, 3], [2, 5]]);
});

test("each file counts its production lines only, and test-only files are left out", () => {
  const sources = {
    "lib.rs": rust(
      "fn shipped() {", //  1
      "}", //               2
      "#[cfg(test)]", //    3
      "mod helpers;", //    4
      "#[cfg(test)]", //    5
      "mod tests {", //     6
      "    fn it() {}", //  7
      "}", //               8
    ),
    "hc.rs": rust("#[cfg(test)]", "pub mod fake;", "fn call() {}"),
    "hc/fake.rs": "fn stand_in() {}",
    "helpers.rs": "fn helper() {}",
    "helpers/deep.rs": "fn deeper() {}",
  };
  const record = (file, ...counts) => [`SF:/r/src-tauri/src/${file}`, ...counts.map(([line, n]) => `DA:${line},${n}`), "end_of_record"];
  const lcov = rust(
    ...record("lib.rs", [1, 1], [2, 0], [7, 9]),
    ...record("hc.rs", [3, 0]),
    ...record("hc/fake.rs", [1, 0]),
    ...record("helpers.rs", [1, 1]),
    ...record("helpers/deep.rs", [1, 1]),
  );
  assert.deepEqual(rustFiles(lcov, sources), [
    { file: "lib.rs", tested: 1, total: 2 },
    { file: "hc.rs", tested: 0, total: 1 },
  ]);
});

/** An lcov naming each file under src-tauri/src, every line of it run once. */
const lcovOf = (sources) =>
  Object.entries(sources)
    .flatMap(([file, source]) => [`SF:/r/src-tauri/src/${file}`, ...source.split("\n").map((_, i) => `DA:${i + 1},1`), "end_of_record"])
    .join("\n");

test("production code under a cfg that CI's Linux debug build doesn't compile fails, naming its file and line", () => {
  const source = rust(
    '#[cfg(target_os = "macos")]', //            1
    "mod dock_badge;", //                        2
    "#[cfg(not(debug_assertions))]", //          3
    "fn release_only() {}", //                   4
    "fn shipped() {", //                         5
    "    #[cfg(windows)]", //                    6
    "    let _x = 1;", //                        7
    '    if cfg!(target_os = "macos") {}', //    8: an expression; both branches compile
    "}", //                                      9
    "#[cfg(any(", //                            10
    '    target_os = "macos",', //              11
    "    windows", //                           12
    "))]", //                                   13
    "fn spread() {}", //                        14
    "#[cfg_attr(not(debug_assertions), cfg(not(unix)))]", // 15
    "fn inner_cfg() {}", //                     16
  );
  assert.deepEqual(rustProblems(lcovOf({ "lib.rs": source }), { "lib.rs": source }), [
    `src-tauri/src/lib.rs:1: #[cfg(target_os = "macos")]: ${NOT_COMPILED}`,
    `src-tauri/src/lib.rs:3: #[cfg(not(debug_assertions))]: ${NOT_COMPILED}`,
    `src-tauri/src/lib.rs:6: #[cfg(windows)]: ${NOT_COMPILED}`,
    `src-tauri/src/lib.rs:10: #[cfg(any( target_os = "macos", windows ))]: ${NOT_COMPILED}`,
    `src-tauri/src/lib.rs:15: #[cfg(not(unix))]: ${NOT_COMPILED}`,
  ]);
});

test("a cfg passes when CI's build compiles its code, in its test build or the other; one it may not compile fails", () => {
  const compiled = ["unix", 'target_os = "linux"', "test", "not(test)", "debug_assertions", "any(test, debug_assertions)", "all(test, unix)",
    'not(target_os = "macos")', "not(windows)", 'target_family = "unix"', 'any(windows, target_os = "linux")'];
  const notCompiled = ['not(target_os = "linux")', 'target_os = "macos"', 'feature = "dock"', "coverage", "not(coverage)", "not(unix)",
    "not(debug_assertions)", 'all(test, target_os = "macos")', 'any(windows, target_os = "macos")', "all(test, not(test))", "$meta", "not(test, unix)"];
  const source = rust(...[...compiled, ...notCompiled].map((predicate) => `#[cfg(${predicate})] fn f() {}`));
  assert.deepEqual(
    rustProblems(lcovOf({ "lib.rs": source }), { "lib.rs": source }),
    notCompiled.map((predicate, i) => `src-tauri/src/lib.rs:${compiled.length + i + 1}: #[cfg(${predicate})]: ${NOT_COMPILED}`),
  );
});

test("the cfgs CI's coverage build compiles pass: test, not(test), debug_assertions, and any cfg in test code or comments", () => {
  const source = rust(
    "#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]",
    "#[cfg(test)]",
    "fn test_double() {}",
    "#[cfg( not( test ) )]",
    "fn real() {}",
    "#[cfg(debug_assertions)]",
    "fn dev_only() {}",
    "// #[cfg(target_os = \"macos\")] in a comment",
    'const S: &str = "#[cfg(windows)]";',
    "#[cfg(test)]",
    "mod tests {",
    "    #[cfg(not(debug_assertions))]",
    "    fn release_test() {}",
    "}",
  );
  assert.deepEqual(rustProblems(lcovOf({ "lib.rs": source }), { "lib.rs": source }), []);
});

test("coverage(off) in production code fails, as an attribute or under cfg_attr; in a test module it doesn't", () => {
  const source = rust(
    "#[coverage(off)]", //                                     1
    "fn hidden() {}", //                                       2
    "#[cfg_attr(coverage_nightly, coverage( off ))]", //      3
    "fn also_hidden() {}", //                                  4
    "#[cfg(test)]", //                                         5
    "mod tests {", //                                          6
    "    #[coverage(off)]", //                                 7
    "    fn helper() {}", //                                   8
    "}", //                                                    9
  );
  const why = "coverage(off) leaves this code out of the measurement";
  assert.deepEqual(rustProblems(lcovOf({ "lib.rs": source }), { "lib.rs": source }), [
    `src-tauri/src/lib.rs:1: ${why}`,
    `src-tauri/src/lib.rs:3: ${why}`,
  ]);
});

test("a path attribute fails anywhere in the crate, also under cfg_attr, so a production file can't take a test-only module's name", () => {
  // The review's case: shared.rs is compiled into the app through prod_shared,
  // but `#[cfg(test)] mod shared;` makes it test-only to this script.
  const sources = {
    "lib.rs": rust(
      "#[cfg(test)]", //                                              1
      "mod shared;", //                                               2
      '#[path = "shared.rs"]', //                                     3
      "mod prod_shared;", //                                          4
      "#[cfg(test)]", //                                              5
      '#[path = "fake_impl.rs"]', //                                  6
      "mod fake;", //                                                 7
      '#[cfg_attr(target_os = "macos", path = "plat_mac.rs")]', //    8
      "mod plat;", //                                                 9
    ),
    "shared.rs": "fn shipped() {}",
    "plat.rs": "fn stub() {}",
  };
  const why = "a path attribute isn't allowed: this script finds a test-only module's file by the module's name, so a moved file could be dropped from the count";
  assert.deepEqual(rustProblems(lcovOf(sources), sources), [
    `src-tauri/src/lib.rs:3: ${why}`,
    `src-tauri/src/lib.rs:6: ${why}`,
    `src-tauri/src/lib.rs:8: ${why}`,
  ]);
});

test("a file is test-only when its parent declares it under #[cfg(test)], inside inline modules too; a production file of the same name still counts", () => {
  const lib = rust(
    "#[cfg(test)]", //          1
    "mod tests {", //           2
    "    mod support;", //      3: tests/support.rs, test-only
    "}", //                     4
    "mod outer {", //           5
    "    #[cfg(test)]", //      6
    "    mod helpers;", //      7: outer/helpers.rs, test-only
    "    pub mod real;", //     8: outer/real.rs
    "}", //                     9
    "mod helpers;", //         10: helpers.rs, production
  );
  const sources = { "lib.rs": lib, "tests/support.rs": "fn s() {}", "outer/helpers.rs": "fn h() {}", "outer/real.rs": "fn r() {}", "helpers.rs": "fn p() {}" };
  assert.deepEqual(testModules(lib).files, ["tests/support", "outer/helpers"]);
  assert.deepEqual(rustFiles(lcovOf(sources), sources), [
    { file: "lib.rs", tested: 4, total: 4 },
    { file: "outer/real.rs", tested: 1, total: 1 },
    { file: "helpers.rs", tested: 1, total: 1 },
  ]);
  assert.deepEqual(rustProblems(lcovOf(sources), sources), []);
});

/** Runs git in `root`, failing the test if git does. */
function git(root, ...args) {
  const ran = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
}

/**
 * Runs the check on a git repository whose crate is `sources` ({ path under
 * src-tauri/src: text }), with an lcov of `measured` (paths) and the lcov
 * `records` after them, the repository's other `files` ({ path: text }),
 * symbolic `links` ({ path: target }), and the `dependencies` folders; its
 * console output kept. `records` and `dependencies` may be functions of the
 * repository's root, which gives them. `before(root)` runs after git init.
 */
function check(t, sources, measured, { records = [], files = {}, links = {}, dependencies = [], before = () => {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sheepy-rust-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const crateFiles = Object.fromEntries(Object.entries(sources).map(([file, source]) => [`src-tauri/src/${file}`, source]));
  for (const [file, text] of Object.entries({ ...crateFiles, ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  for (const [file, target] of Object.entries(links)) symlinkSync(target, join(root, file));
  git(root, "init", "-q");
  before(root);
  const at = (value) => (typeof value === "function" ? value(root) : value);
  const lcov = join(root, "rust.lcov");
  writeFileSync(lcov, [lcovOf(Object.fromEntries(measured.map((file) => [file, sources[file]]))), ...at(records)].join("\n"));
  const errors = t.mock.method(console, "error", () => {});
  const logs = t.mock.method(console, "log", () => {});
  const exitCode = main(lcov, root, at(dependencies));
  const out = { exitCode, errors: errors.mock.calls.map((c) => c.arguments[0]), logs: logs.mock.calls.map((c) => c.arguments[0]) };
  errors.mock.restore();
  logs.mock.restore();
  return out;
}
const unmeasured = (file, lines) => `src-tauri/src/${file}: not in llvm-cov's report (CI's build didn't compile it, or it has no functions), so the ${lines} lines of code in its functions count as untested`;

test("the check exits 1 and names the problem when production code isn't measured, even above the floor", (t) => {
  const lib = rust("fn shipped() {}", '#[cfg(target_os = "macos")]', "mod mac;");
  const failing = check(t, { "lib.rs": lib }, ["lib.rs"]);
  assert.equal(failing.exitCode, 1);
  assert.deepEqual(failing.errors, [`src-tauri/src/lib.rs:2: #[cfg(target_os = "macos")]: ${NOT_COMPILED}`]);
  assert.equal(failing.logs.at(-1), "rust lines tested: 100.00% (3 of 3); the floor is 90%.");

  const passing = check(t, { "lib.rs": rust("fn shipped() {}", "fn more() {}", "fn last() {}") }, ["lib.rs"]);
  assert.equal(passing.exitCode, 0);
  assert.deepEqual(passing.errors, []);
});

test("a file with an inner #![cfg] CI doesn't compile isn't in the lcov, so it counts as 0 of its functions' lines of code, named", (t) => {
  const lib = rust(...Array.from({ length: 40 }, (_, i) => `fn shipped_${i}() {}`), "pub mod dock;");
  const dock = rust(
    '#![cfg(target_os = "macos")]', // code, outside a function
    "", //                              blank
    "/// The Dock's badge.", //          comment
    "pub fn badge() -> u32 {", //        code
    "    // seven", //                   comment
    "    7", //                          code
    "}", //                              code
  );
  const out = check(t, { "lib.rs": lib, "dock.rs": dock }, ["lib.rs"]);
  assert.deepEqual(out.errors, [unmeasured("dock.rs", 3)]);
  assert.ok(out.logs.some((line) => /^\s+0\.0%\s+0\/3\s+\S*dock\.rs$/.test(line)), out.logs.join("\n"));
  assert.equal(out.logs.at(-1), "rust lines tested: 93.18% (41 of 44); the floor is 90%.");
  assert.equal(out.exitCode, 0);
});

test("Mac-only module files a facade with no functions declares, or a cfg_attr path picks, count as 0, named", (t) => {
  const sources = {
    "lib.rs": rust("pub mod platform;", '#[cfg_attr(target_os = "macos", path = "plat_mac.rs")]', "mod plat;", "fn shipped() {}"),
    "platform.rs": rust('#[cfg(target_os = "macos")]', "pub mod mac;", 'pub const NAME: &str = "x";'),
    "platform/mac.rs": rust("pub fn mac() -> u32 {", "    1", "}"),
    "plat.rs": "fn stub() {}",
    "plat_mac.rs": rust("fn real() {", "    let _a = 1;", "}"),
  };
  const out = check(t, sources, ["lib.rs", "plat.rs"]);
  assert.deepEqual(out.errors, [
    unmeasured("plat_mac.rs", 3),
    unmeasured("platform.rs", 0),
    unmeasured("platform/mac.rs", 3),
    "src-tauri/src/lib.rs:2: a path attribute isn't allowed: this script finds a test-only module's file by the module's name, so a moved file could be dropped from the count",
  ]);
  assert.equal(out.logs.at(-1), "rust lines tested: 45.45% (5 of 11); the floor is 90%.");
  assert.equal(out.exitCode, 1);
});

test("a file of data types (no functions), which llvm-cov doesn't list, counts 0 of 0 lines; a missing file counts its function bodies' lines only", () => {
  // The review's case: serde structs, an enum and a const have no line counts anywhere, so no test could raise them.
  const types = rust(
    "use serde::Serialize;", //            1
    "/// A message.", //                    2
    "#[derive(Serialize)]", //              3
    "pub struct Message {", //              4
    "    pub text: String,", //             5
    "}", //                                 6
    "pub const LIMIT: usize = 3;", //       7
    "pub enum Kind { A, B }", //            8
  );
  const mac = rust(
    '#![cfg(target_os = "macos")]', //      1
    "pub struct Badge(u32);", //            2
    "impl Badge {", //                      3
    "    pub fn new(", //                   4
    "        n: u32,", //                   5
    "    ) -> [u8; 2] {", //                6: the body opens here, past the return type's `;`
    "        // two", //                    7: a comment
    "        [n as u8, 0]", //              8
    "    }", //                             9
    "}", //                                10
    "pub trait Show { fn show(&self); }", // 11: no body
    "fn helper() -> u8 { 1 }", //          12
    "#[cfg(test)]", //                     13
    "mod tests {", //                      14
    "    fn t() {}", //                    15: test code
    "}", //                                16
  );
  const sources = { "lib.rs": "fn shipped() {}", "types.rs": types, "mac.rs": mac };
  assert.deepEqual(rustFiles(lcovOf({ "lib.rs": sources["lib.rs"] }), sources), [
    { file: "lib.rs", tested: 1, total: 1 },
    { file: "types.rs", tested: 0, total: 0 },
    { file: "mac.rs", tested: 0, total: 4 },
  ]);
});

const UNEXPECTED_RECORD = "llvm-cov measured this file, but it isn't one of the crate's files under src-tauri/src (an include! from elsewhere, build.rs output, or a file behind a symbolic link), so it can't be counted: keep the code in src-tauri/src";

/** A stand-in for rustc: what `rustc -vV` and `rustc --print sysroot` print for 1.100.1. */
const RUSTC = (...args) => (args[0] === "-vV"
  ? "rustc 1.100.1 (20ddd0171 2026-11-25)\nbinary: rustc\ncommit-hash: 20ddd01716a87c0fcf06ae4752d85a4abc15bcdf\nhost: x86_64-unknown-linux-gnu\n"
  : "/home/me/.rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu\n");

test("dependencies' and the toolchain's folders are cargo's home ($CARGO_HOME, default ~/.cargo) and the rustc that built the lcov's", () => {
  const toolchain = ["/home/me/.rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu/", "/rustc/20ddd01716a87c0fcf06ae4752d85a4abc15bcdf/"];
  // The round-4 review's case: the official rust Docker image and devcontainers set CARGO_HOME=/usr/local/cargo.
  assert.deepEqual(dependencyFolders({ CARGO_HOME: "/usr/local/cargo", HOME: "/home/me" }, RUSTC), ["/usr/local/cargo/", ...toolchain]);
  assert.deepEqual(dependencyFolders({ HOME: "/home/runner" }, RUSTC), ["/home/runner/.cargo/", ...toolchain]);
});

test("cargo's home inside the checkout is neither Rust outside src-tauri/src nor an unexpected record", (t) => {
  // The round-5 review's case: a devcontainer or Nix shell sets CARGO_HOME=$PWD/.cargo.
  const registry = ".cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tauri-2.9.0";
  const files = { [`${registry}/src/lib.rs`]: "pub fn tauri() {}", [`${registry}/scripts/bundle.global.js`]: "x();" };
  const home = process.env.CARGO_HOME;
  t.after(() => (home === undefined ? delete process.env.CARGO_HOME : (process.env.CARGO_HOME = home)));
  const lib = rust("fn shipped() {}", "fn more() {}", "fn last() {}");
  const out = check(t, { "lib.rs": lib }, ["lib.rs"], {
    files,
    before: (root) => (process.env.CARGO_HOME = join(root, ".cargo")),
    records: (root) => [[`SF:${join(root, registry, "src/lib.rs")}`, "DA:1,0", "end_of_record"].join("\n")],
    dependencies: (root) => dependencyFolders({ CARGO_HOME: join(root, ".cargo") }, RUSTC),
  });
  assert.deepEqual(out.errors, []);
  assert.equal(out.exitCode, 0);
});

test("every lcov record outside the crate's files fails, named, not a crash; dependencies' and the toolchain's are left out", (t) => {
  const record = (path) => [`SF:${path}`, "DA:1,0", "end_of_record"].join("\n");
  const records = [
    // The review's probes: include! of an absolute path, of build.rs output, of a relative path, and a linked folder's file.
    "/work/src-tauri/extra/included.rs",
    "/target/llvm-cov-target/debug/build/sheepy/13f1a1e6e3100249/out/gen.rs",
    "/work/src-tauri/src/../extra/relative.rs",
    "/work/src-tauri/src/plat/linux.rs",
    // Not ours, under this CARGO_HOME and toolchain: left out.
    "/usr/local/cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1/src/macros/select.rs",
    "/usr/local/cargo/git/checkouts/dep-0a1b/src/lib.rs",
    "/rustc/20ddd01716a87c0fcf06ae4752d85a4abc15bcdf/library/std/src/thread/local.rs",
    "/home/me/.rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/fmt/mod.rs",
    // Under another CARGO_HOME: not this build's dependency, so named.
    "/root/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1/src/macros/select.rs",
  ].map(record);
  const lib = rust("fn shipped() {}", "fn more() {}", "fn last() {}");
  const dependencies = dependencyFolders({ CARGO_HOME: "/usr/local/cargo" }, RUSTC);
  const out = check(t, { "lib.rs": lib }, ["lib.rs"], { records, dependencies });
  assert.deepEqual(out.errors, [
    `/work/src-tauri/extra/included.rs: ${UNEXPECTED_RECORD}`,
    `/target/llvm-cov-target/debug/build/sheepy/13f1a1e6e3100249/out/gen.rs: ${UNEXPECTED_RECORD}`,
    `src-tauri/src/../extra/relative.rs: ${UNEXPECTED_RECORD}`,
    `src-tauri/src/plat/linux.rs: ${UNEXPECTED_RECORD}`,
    `/root/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1/src/macros/select.rs: ${UNEXPECTED_RECORD}`,
  ]);
  assert.equal(out.logs.at(-1), "rust lines tested: 100.00% (3 of 3); the floor is 90%.");
  assert.equal(out.exitCode, 1);
});

const OTHER_CRATE = "brings in code from another crate or from outside src-tauri/src, which would ship unmeasured: this gate measures the sheepy crate in src-tauri/src only; keep the code there";
const RUST_OUTSIDE = "Rust outside src-tauri/src isn't measured: this gate counts the sheepy crate in src-tauri/src only; keep the code there";

test("another crate fails, named with its key: a path dependency or workspace in any Cargo.toml, or a .rs file outside src-tauri/src (build.rs aside)", (t) => {
  // The round-3 review's case: a common Tauri refactor moves logic into src-tauri/core, a crate llvm-cov's report doesn't list.
  const files = {
    ".gitignore": "node_modules/\nsrc-tauri/target/\n",
    "src-tauri/Cargo.toml": rust(
      "[package]", //                           1
      'name = "sheepy"', //                     2
      "# a comment: path = \"x\"", //            3
      "[dependencies]", //                      4
      'sheepy-core = { path = "core" }', //     5
      'serde = { version = "1" } # path = no', // 6
      "[lib]", //                               7
      'path = "src/lib.rs"', //                 8: the crate's own root, in src-tauri/src
      "[[bin]]", //                             9
      'path = "src/main.rs"', //               10: the same
      "[[bin]]", //                            11
      'path = "tools/gen.rs"', //              12: a root outside src-tauri/src
      "[lints]", //                            13
      "workspace = true", //                   14
      // The round-5 review's case: a key that only ends in "path" (cargo-dist's) brings in nothing.
      "[package.metadata.dist]", //            15
      'install-path = "CARGO_HOME"', //        16
      "[dependencies.extra]", //               17
      'version = "1"', //                      18
      "[target.'cfg(unix)'.dependencies]", //  19
      'nix.path = "../nix"', //                20: a dotted key
      "nix = {version=\"1\",path=\"../nix\"}", // 21: no spaces
    ),
    "src-tauri/core/Cargo.toml": rust("[package]", 'name = "sheepy-core"', "[lib]", 'path = "../src/x.rs"', "[dependencies]", "log.workspace = true"),
    "src-tauri/core/src/lib.rs": "pub fn core() {}",
    "Cargo.toml": rust("[workspace]", 'members = ["src-tauri"]'),
    "tools/gen.rs": "fn main() {}",
    "src-tauri/build.rs": "fn main() {}",
    // Dependencies and build output: not looked in.
    "src-tauri/target/debug/build/sheepy-1/out/gen.rs": "fn g() {}",
    "node_modules/pkg/native/lib.rs": "fn n() {}",
    "node_modules/pkg/Cargo.toml": rust("[workspace]"),
  };
  const lib = rust("fn shipped() {}", "fn more() {}", "fn last() {}");
  const out = check(t, { "lib.rs": lib }, ["lib.rs"], { files });
  assert.deepEqual(out.errors, [
    `src-tauri/core/src/lib.rs: ${RUST_OUTSIDE}`,
    `tools/gen.rs: ${RUST_OUTSIDE}`,
    `Cargo.toml:1: a [workspace] table ${OTHER_CRATE}`,
    `src-tauri/Cargo.toml:5: \`path =\` in [dependencies] ${OTHER_CRATE}`,
    `src-tauri/Cargo.toml:12: \`path =\` in [bin] ${OTHER_CRATE}`,
    `src-tauri/Cargo.toml:14: \`workspace =\` in [lints] ${OTHER_CRATE}`,
    `src-tauri/Cargo.toml:20: \`path =\` in [target.'cfg(unix)'.dependencies] ${OTHER_CRATE}`,
    `src-tauri/Cargo.toml:21: \`path =\` in [target.'cfg(unix)'.dependencies] ${OTHER_CRATE}`,
    `src-tauri/core/Cargo.toml:6: \`workspace =\` in [dependencies] ${OTHER_CRATE}`,
  ]);
  assert.equal(out.exitCode, 1);
});

test("Rust is what git lists: an untracked new file and a file forced in under an ignored folder count; a nested repository and ignored files don't", (t) => {
  // The round-4 review's cases: an untracked nested worktree broke local runs; a file forced into the ignored src-tauri/gen passed unseen.
  const files = {
    ".gitignore": "src-tauri/gen/\n",
    "tools/new.rs": "fn main() {}",
    "src-tauri/gen/core/lib.rs": "pub fn forced() {}",
    "src-tauri/gen/schemas/ignored.rs": "",
    ".claude/worktrees/x/src-tauri/src/lib.rs": "fn nested() {}",
    ".claude/worktrees/x/src-tauri/src/stray.rs": "",
  };
  const before = (root) => {
    git(root, "add", "-f", "src-tauri/gen/core/lib.rs");
    git(join(root, ".claude/worktrees/x"), "init", "-q");
  };
  const lib = rust("fn shipped() {}", "fn more() {}", "fn last() {}");
  const out = check(t, { "lib.rs": lib }, ["lib.rs"], { files, before });
  assert.deepEqual(out.errors, [`src-tauri/gen/core/lib.rs: ${RUST_OUTSIDE}`, `tools/new.rs: ${RUST_OUTSIDE}`]);
});

test("today's repository has no other crate and no Rust outside src-tauri/src", () => {
  assert.deepEqual(otherRust(ROOT), []);
});

test("a symbolic link to code or a folder of it under src-tauri/src fails, named: rustc follows it, so its code could ship unmeasured; one to a doc doesn't", (t) => {
  const why = "a symbolic link to code: the coverage tools and this check don't follow links alike, so the code behind it could ship unmeasured; put the file itself here";
  const folder = "a symbolic link to a folder with code in it: the coverage tools and this check don't follow links alike, so that code could ship unmeasured; put the folder itself here";
  const sources = { "lib.rs": rust("fn shipped() {}", "fn more() {}", "fn last() {}"), "real.rs": "fn r() {}", "mac/mod.rs": "fn m() {}" };
  const out = check(t, sources, ["lib.rs", "real.rs", "mac/mod.rs"], {
    files: { "README.md": "" },
    links: { "src-tauri/src/alias.rs": "real.rs", "src-tauri/src/plat": "mac", "src-tauri/src/README.md": "../../README.md" },
  });
  assert.deepEqual(out.errors, [`src-tauri/src/alias.rs: ${why}`, `src-tauri/src/plat: ${folder}`]);
  assert.equal(out.exitCode, 1);
});

test("a symbolic link that loops under src-tauri/src is named, not a crash", (t) => {
  const loop = "a symbolic link that doesn't resolve (it loops back to itself), so this check can't tell what it hides: remove it, or point it at the file";
  const out = check(t, { "lib.rs": rust("fn shipped() {}", "fn more() {}", "fn last() {}") }, ["lib.rs"], { links: { "src-tauri/src/loop.rs": "loop.rs" } });
  assert.deepEqual(out.errors, [`src-tauri/src/loop.rs: ${loop}`]);
  assert.equal(out.exitCode, 1);
});

test("embedding JS or TS that isn't the window's counted code fails, named: no part would count it", () => {
  // The round-4 review's case: a webview start-up script, the documented Tauri pattern, embedded from src-tauri/src.
  const why = "embeds JS or TS that isn't the window's counted code (outside the window's folders, a file git doesn't list, or from a path this script can't read), so no part counts it: keep it in the window's folders, such as src/, commit it, and include it by a plain relative path";
  const lib = rust(
    'pub const INIT_JS: &str = include_str!("init.js");', //                                       1: src-tauri/src
    'pub const INJECT: &str = include_str!("../../src/inject/init.js");', //                       2: a window file
    'pub const TOOL: &str = include_str!("../../scripts/tool.mjs");', //                           3: not window code
    'pub const T: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/x.ts"));', //       4: not a plain path
    'pub const UI: &str = include_str!("../../src/ui.tsx");', //                                   5: a window file
    'pub const OUT: &str = include_str!("../../../elsewhere/x.jsx");', //                          6: outside the repository
    'pub const DATA: &str = include_str!("../capabilities/default.json");', //                     7: not a script
    'pub const CJS: &str = include_str!("../../src/legacy.cjs");', //                              8: a window file
    // The round-5 review's cases.
    'pub const GEN: &str = include_str!("../../src/logs/init.js");', //                            9: a window path git doesn't list
    'pub const MTS: &str = include_str!("init.mts");', //                                         10: TypeScript too
    'pub const CTS: &str = include_str!("../../src/boot.cts");', //                               11: a window file
  );
  const sources = { "lib.rs": lib };
  const windowFiles = new Set(["src/inject/init.js", "src/ui.tsx", "src/legacy.cjs", "src/boot.cts"]);
  assert.deepEqual(rustProblems(lcovOf(sources), sources, { windowFiles }), [1, 3, 4, 6, 9, 10].map((line) => `src-tauri/src/lib.rs:${line}: ${why}`));
});

test("embedding HTML with inline script code fails, named; a page without any passes", (t) => {
  // The round-5 review's case: a splash page the Rust side embeds and opens.
  const why = "embeds HTML with code no part counts (an inline <script> or an on...= event handler), or from a path this script can't read: move the code into a JS or TS file in the window's folders, and include the HTML by a plain relative path";
  const root = mkdtempSync(join(tmpdir(), "sheepy-rust-html-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src-tauri/src"), { recursive: true });
  writeFileSync(join(root, "src-tauri/src/splash.html"), "<!doctype html>\n<script>window.SPLASH = 1;</script>\n");
  writeFileSync(join(root, "src-tauri/src/handler.html"), '<body onload="go()"></body>');
  writeFileSync(join(root, "src-tauri/src/plain.html"), '<!doctype html><script src="/x.js"></script><p>Loading</p>');
  const lib = rust(
    'pub const SPLASH: &str = include_str!("splash.html");', //                                      1
    'pub const HANDLER: &[u8] = include_bytes!("handler.html");', //                                  2
    'pub const PLAIN: &str = include_str!("plain.html");', //                                         3
    'pub const MISSING: &str = include_str!("missing.html");', //                                     4
    'pub const BUILT: &str = include_str!(concat!(env!("OUT_DIR"), "/page.html"));', //               5
  );
  const sources = { "lib.rs": lib };
  assert.deepEqual(rustProblems(lcovOf(sources), sources, { root }), [1, 2, 4, 5].map((line) => `src-tauri/src/lib.rs:${line}: ${why}`));
});

test("every crate root's out-of-line test module is test-only: a bin/*.rs, and a [lib] or [[bin]] path", (t) => {
  // The round-5 review's case: src/bin/helper.rs declares #[cfg(test)] mod tests; beside it, in bin/tests.rs.
  const tests = rust("fn t() {", "    assert!(true);", "}");
  const sources = {
    "lib.rs": rust("fn shipped() {}", "fn more() {}", "fn last() {}"),
    "bin/helper.rs": rust("#[cfg(test)]", "mod tests;", "fn main() {}"),
    "bin/tests.rs": tests,
    "tools/gen.rs": rust("#[cfg(test)]", "mod tests;", "fn main() {}"),
    "tools/tests.rs": tests,
  };
  assert.deepEqual(rustFiles(lcovOf(sources), sources).map(({ file }) => file), ["lib.rs", "bin/helper.rs", "tools/gen.rs", "tools/tests.rs"]);
  const out = check(t, sources, Object.keys(sources), {
    files: { "src-tauri/Cargo.toml": rust("[package]", 'name = "sheepy"', "[[bin]]", 'name = "gen"', 'path = "src/tools/gen.rs"') },
  });
  const counted = out.logs.filter((line) => /^\s*[\d.]+%\s/.test(line)).map((line) => line.trim().split(/\s+/).at(-1).split("src-tauri/src/")[1]).sort();
  assert.deepEqual(counted, ["bin/helper.rs", "lib.rs", "tools/gen.rs"]);
  assert.deepEqual(out.errors, []);
});

test("embedding Python from outside src-tauri/src fails, named: coverage.py measures src-tauri/src only", () => {
  const why = "embeds Python from outside src-tauri/src, or from a path this script can't read, and coverage.py measures src-tauri/src only: keep the helper's Python in src-tauri/src and include it by a plain relative path";
  const lib = rust(
    'pub const A: &str = include_str!("agents.py");', //                                       1: in src-tauri/src
    'pub const B: &str = include_str!("../python/discover.py");', //                           2: outside
    'pub const C: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/py/x.py"));', // 3: not a plain path
    'pub const D: &str = include_str!("../src/agents.py");', //                                4: back inside
    'pub const E: &str = include_str!("stats.sh");', //                                        5: not Python
    "#[cfg(test)]", //                                                                         6
    "mod tests {", //                                                                          7
    '    const F: &str = include_str!("../../test/fixture.py");', //                           8: test code
    "}", //                                                                                    9
  );
  const sources = { "lib.rs": lib, "hc.rs": 'const G: &str = include_str!("hc/../../tools/x.py");' };
  assert.deepEqual(rustProblems(lcovOf(sources), sources), [`src-tauri/src/lib.rs:2: ${why}`, `src-tauri/src/lib.rs:3: ${why}`, `src-tauri/src/hc.rs:1: ${why}`]);
});
