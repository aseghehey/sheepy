// The checks run on every pull request and before every release: the
// workflows are read as text (no YAML parser needed for these lines).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ci = read(".github/workflows/ci.yml");
const release = read(".github/workflows/release.yml");
const scripts = JSON.parse(read("package.json")).scripts;

/** A job's lines: from "  name:" to the next job (two-space indent) or the end. */
function job(yaml, name) {
  const lines = yaml.split("\n");
  const at = lines.findIndex((l) => l === `  ${name}:`);
  assert.ok(at >= 0, `no job ${name}`);
  const end = lines.findIndex((l, i) => i > at && /^ {2}\S/.test(l));
  return lines.slice(at, end < 0 ? undefined : end).join("\n");
}

test("CI runs on every pull request, every push to main, and when a release calls it", () => {
  const on = ci.slice(ci.indexOf("\non:"), ci.indexOf("\npermissions:"));
  assert.match(on, /^ {2}pull_request:/m);
  assert.match(on, /^ {2}push:\n {4}branches: \[main\]/m);
  assert.match(on, /^ {2}workflow_call:/m);
  // A release's run isn't cancelled by the push's (or the other way).
  assert.match(ci, /group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/);
});

test("CI runs every suite and holds what they cover to a floor: types, logic, window, the build; Rust format, lint, tests", () => {
  const window = job(ci, "window");
  for (const step of ["npm ci", "npm run typecheck", "npm run coverage", "npm run build"]) assert.ok(window.includes(`run: ${step}`), step);
  // The screen tests, then scripts/coverage.mjs, which runs the logic tests (test/*.test.js) and checks the floors.
  assert.equal(scripts.coverage, "vitest run --coverage && node scripts/coverage.mjs");
  assert.ok(window.indexOf("python3-coverage") >= 0 && window.indexOf("python3-coverage") < window.indexOf("run: npm run coverage"), "the helper's Python is measured too");
  // Pinned: coverage.py's settings (exclude_lines, include_namespace_packages) behave as tested on this version.
  assert.match(window, /install -y --no-install-recommends python3-coverage=7\.13\.5\+dfsg1-0ubuntu1\n/);
  const rust = job(ci, "rust");
  for (const step of ["cargo fmt --check", "cargo clippy --all-targets --locked -- -D warnings"]) assert.ok(rust.includes(`run: ${step}`), step);
  assert.match(rust, /components: .*llvm-tools-preview/);
  // Pinned, so a new rustc can't move the Rust share with no code change: an exact version, in this job only.
  // The action too, at a full commit (a branch such as master or stable moves), with its version in a comment.
  assert.match(rust, /uses: dtolnay\/rust-toolchain@[0-9a-f]{40} # .*\d+\.\d+\.\d+\n {8}with:\n {10}toolchain: \d+\.\d+\.\d+\n/);
  assert.ok(!existsSync(new URL("../rust-toolchain.toml", import.meta.url)) && !existsSync(new URL("../src-tauri/rust-toolchain.toml", import.meta.url)), "no repo-wide pin: contributors and the release build keep their toolchain");
  // Pinned, so a new release can't drop the flag's name below or change llvm-cov's default filter.
  // The installing action too, at a full commit (a tag such as v2 moves), with its version in a comment.
  assert.match(rust, /uses: taiki-e\/install-action@[0-9a-f]{40} # v\d+\.\d+\.\d+\n {8}with:\n {10}tool: cargo-llvm-cov@0\.9\.4\n/);
  // The tests run once, measured, and the floor is checked on the lcov they write (production lines only).
  // --no-default-ignore-filename-regex: llvm-cov would otherwise drop files in tests/, examples/ or
  // benches/ folders and files named tests.rs or *_tests.rs; rust-coverage.mjs keeps src-tauri/src/ only.
  const [, lcov] = rust.match(/- working-directory: src-tauri\n {8}run: cargo llvm-cov --locked --no-default-ignore-filename-regex --lcov --output-path (\S+)\n/) ?? [];
  assert.ok(lcov, "the Rust tests, measured");
  assert.ok(rust.includes(`run: node scripts/rust-coverage.mjs src-tauri/${lcov}`), "the Rust floor, on that lcov");
  assert.ok(rust.indexOf("rust-coverage.mjs") > rust.indexOf("cargo llvm-cov"));
  assert.doesNotMatch(rust, /run: cargo test/, "no second, unmeasured run of the tests");
  assert.doesNotMatch(rust, /--fail-under/, "llvm-cov's own floor counts the tests' lines");
  // Sheepy's questions to a machine, against the real latest herdr-core with a machine, after the measured run:
  // only the ignored `real_machine` tests, which the stand-in can't stand in for.
  assert.ok(rust.includes("run: sh scripts/real-machine.sh\n"), "the real herdr-core check");
  assert.ok(rust.indexOf("scripts/real-machine.sh") > rust.indexOf("rust-coverage.mjs"));
  const realMachine = readFileSync(new URL("../scripts/real-machine.sh", import.meta.url), "utf8");
  assert.match(realMachine, /cargo test --locked real_machine_open_and_not_open -- --ignored/);
  assert.match(realMachine, /cargo test --locked real_machine_not_answering -- --ignored/);
  assert.match(realMachine, /env -i HOME=/, "a home of its own, none of the caller's HC_ variables");
  // `npm run check` (before every commit) runs the same.
  assert.equal(scripts.test, `${scripts["test:logic"]} && ${scripts["test:ui"]}`);
  for (const part of ["npm run typecheck", "npm test", "cargo fmt --check", "cargo clippy --all-targets --locked -- -D warnings", "cargo test --locked"]) assert.ok(scripts.check.includes(part), part);
});

test("a release builds nothing unless the checks passed on its commit", () => {
  const checks = job(release, "checks");
  assert.match(checks, /uses: \.\/\.github\/workflows\/ci\.yml/);
  assert.match(checks, /needs: version/);
  const app = job(release, "app");
  assert.match(app, /needs: \[version, checks\]/);
});
