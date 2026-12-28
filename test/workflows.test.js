// The checks run on every pull request and before every release: the
// workflows are read as text (no YAML parser needed for these lines).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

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
  assert.doesNotMatch(rust, /real-machine/, "the real herdr-core check has a job of its own");
  // `npm run check` (before every commit) runs the same.
  assert.equal(scripts.test, `${scripts["test:logic"]} && ${scripts["test:ui"]}`);
  for (const part of ["npm run typecheck", "npm test", "cargo fmt --check", "cargo clippy --all-targets --locked -- -D warnings", "cargo test --locked"]) assert.ok(scripts.check.includes(part), part);
});

test("the real herdr-core check runs a pinned release in a job of its own: no token rights, no cache, on every run, a release's too", () => {
  const real = job(ci, "real-machine");
  // Every run: pull requests, pushes to main, and a release's run of the checks (workflow_call), against the herdr-core it carries.
  assert.doesNotMatch(real, /^ {4}if:/m);
  assert.match(real, /^ {4}permissions: \{\}$/m);
  assert.match(real, /persist-credentials: false/);
  // Nothing it leaves behind is saved for the jobs and runs after it.
  assert.doesNotMatch(real, /cache/);
  assert.ok(real.includes("run: sh scripts/herdr-core-gate.sh $HERDR_CORE $HERDR_CORE_FROM"), "the check, through the gate");
  // The gate: real-machine.sh against the release, real-update.sh from each release before it; a failure names both.
  const gate = read("scripts/herdr-core-gate.sh");
  assert.match(gate, /^check real-machine\.sh "\$to"$/m);
  assert.match(gate, /^ {2}check real-update\.sh "\$from"$/m);
  // And from the first of them, the Sheepy that began each update killed part way (decision 28).
  assert.match(gate, /^check real-crash\.sh "\$1"$/m);
  assert.ok(gate.indexOf("check real-crash.sh") > gate.indexOf("done\n"), "after the loop: $1 is the first from");
  assert.ok(gate.includes('echo "::error title=herdr-core $to is not compatible::$script $* failed against herdr-core $to: $failed"'), "said, with the release and the tests");
  assert.match(gate, /^set -eu$/m);
  // Only the ignored `real_machine` tests, which the stand-in can't stand in for, each core in a home of its own.
  const script = read("scripts/real-machine.sh");
  assert.match(script, /cargo test --locked real_machine_open_and_not_open -- --ignored/);
  assert.match(script, /cargo test --locked real_machine_not_answering -- --ignored/);
  assert.match(script, /cargo test --locked real_machine_observed -- --ignored/, "the session record's observer, too");
  assert.match(script, /env -i HOME=/, "a home of its own, none of the caller's HC_ variables");
  // src-tauri/herdr-core.json's release by default, the release's tarball checked against the sha256 kept in
  // scripts/herdr-release.sh, which every script that runs a real one sources;
  // no installer, and a manifest only for a release a Sheepy release carries that has no pin (the gate fetches it).
  assert.ok(script.includes(`version=\${1:-$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$root/src-tauri/herdr-core.json")}`), "herdr-core.json's");
  const pins = read("scripts/herdr-release.sh");
  const pinned = {
    "linux-x86_64": "c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d",
    "linux-aarch64": "7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d",
    "macos-aarch64": "42627cb9328d181b80aaa82f64e4f404fd7df12f9f8c723269d7208d5ea76d09",
    "macos-x86_64": "e0fb56a1ed6209bfff082ad78344e2b5847fbe3122db55df355d5bbb4c2a8e33",
  };
  for (const [target, hash] of Object.entries(pinned)) assert.ok(pins.includes(`    0.1.23/${target}) echo ${hash} ;;\n`), target);
  assert.match(pins, /^ {4}\*\) manifest_sha256 "\$1" ;;$/m, "any other version: only its manifest's, given (HERDR_CORE_MANIFESTS)");
  assert.ok(pins.includes('[ -n "${HERDR_CORE_MANIFESTS:-}" ] && [ -f "$HERDR_CORE_MANIFESTS/$1.json" ] || return 1'), "else no pin");
  assert.ok(pins.includes('echo "no pinned sha256 for herdr-core $1 on $target'), "and fails, said");
  assert.ok(pins.includes('curl -fsSL --retry 3 "https://releases.herdr.dev/core/$1/$tarball"'), "the tarball itself");
  assert.ok(pins.includes('[ "$got" = "$want" ] || {'), "checked before it's unpacked");
  assert.ok(pins.indexOf('[ "$got" = "$want" ]') < pins.indexOf("tar -xzf"));
  for (const name of ["real-machine", "real-update", "real-crash", "soak"]) {
    const it = read(`scripts/${name}.sh`);
    assert.ok(it.includes('. "$root/scripts/herdr-release.sh"'), `${name} sources the pins`);
    // The version's pin is checked before anything is made.
    assert.ok(it.indexOf("pinned_or_exit") > 0 && it.indexOf("pinned_or_exit") < it.indexOf("mktemp"), `${name} checks first`);
    assert.ok(it.includes('release_into "$'), `${name} fetches through it`);
    assert.doesNotMatch(it, /latest\.json|install\.sh|curl /, name);
  }
});

test("a release builds nothing unless the checks passed on its commit", () => {
  const checks = job(release, "checks");
  assert.match(checks, /uses: \.\/\.github\/workflows\/ci\.yml/);
  assert.match(checks, /needs: version/);
  const app = job(release, "app");
  assert.match(app, /needs: \[version, checks\]/);
});

// The Rust files under src-tauri/src, every one.
function rustFiles(dir = "src-tauri/src") {
  return readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? rustFiles(`${dir}/${e.name}`) : e.name.endsWith(".rs") ? [`${dir}/${e.name}`] : []));
}

test("every real herdr-core test runs in CI, and every one a script names exists", () => {
  // The ignored tests that need a real herdr-core: `real_…`.
  const ignored = rustFiles().flatMap((f) => [...read(f).matchAll(/#\[ignore\]\s*\n(?:\s*#\[[^\n]*\]\s*\n)*\s*(?:pub(?:\(crate\))? )?(?:async )?fn (real_\w+)/g)].map((m) => m[1]));
  assert.ok(ignored.length >= 10, `found ${ignored.length}`);
  const ci = read(".github/workflows/ci.yml");
  const real = job(ci, "real-machine");
  const gate = read("scripts/herdr-core-gate.sh");
  assert.ok(real.includes("run: sh scripts/herdr-core-gate.sh"), "CI runs the gate");
  const named = [];
  for (const name of ["real-machine", "real-update", "real-crash"]) {
    assert.ok(gate.includes(`check ${name}.sh "$`), `the gate runs scripts/${name}.sh`);
    const filters = [...read(`scripts/${name}.sh`).matchAll(/cargo test --locked (\S+) -- --ignored/g)].map((m) => m[1]);
    assert.ok(filters.length, `${name} runs some`);
    // cargo runs every test whose name holds the filter, and passes with none: a filter that names none is a test lost.
    for (const f of filters) assert.ok(ignored.some((t) => t.includes(f)), `${name}: \`${f}\` names no ignored real test`);
    named.push(...filters);
  }
  // A Sheepy a real test runs as a process of its own (real_crash.rs's A): by its exact name, from that test.
  const spawned = rustFiles().flatMap((f) => [...read(f).matchAll(/"sessions::\w+::(real_\w+)",\s*\n\s*"--ignored"/g)].map((m) => m[1]));
  assert.ok(spawned.includes("real_crash_sheepy_a"), "real_crash's A");
  for (const t of spawned) assert.ok(ignored.includes(t), `${t}: no ignored real test`);
  for (const t of ignored) assert.ok(named.concat(spawned).some((f) => t.includes(f)), `${t} runs in no script CI runs`);
});
