// `npm run app:stable` (scripts/install-stable.sh): it builds with Cargo's
// fast `local` profile unless asked for `release`, from one checkout kept in
// the same place, so Cargo can reuse what it built last time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../scripts/install-stable.sh", import.meta.url).pathname;
const cargoToml = new URL("../src-tauri/Cargo.toml", import.meta.url).pathname;

// A repo with only what the script reads, and `npx`/`npm` stand-ins that
// log their arguments and folder and make the bundle Tauri would.
function setUp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-stable-test-")));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "src-tauri"), { recursive: true });
  mkdirSync(bin);
  copyFileSync(script, join(repo, "scripts", "install-stable.sh"));
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\nsrc-tauri/target/\n");
  // A home of its own: not the person's git config (signing, hooks, a default branch).
  const home = join(root, "home");
  mkdirSync(home);
  const isolated = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore", env: isolated });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "x");
  const log = join(root, "calls.log");
  writeFileSync(join(bin, "npx"), `#!/bin/sh
echo "npx $* | $(pwd)" >> "${log}"
profile=$(echo "$*" | sed -n 's/.*--profile \\([a-z]*\\).*/\\1/p')
mkdir -p "$CARGO_TARGET_DIR/$profile/bundle/macos/Sheepy.app/Contents"
echo "$profile" > "$CARGO_TARGET_DIR/$profile/bundle/macos/Sheepy.app/Contents/built-with"
`);
  writeFileSync(join(bin, "npm"), `#!/bin/sh
echo "npm $*" >> "${log}"
mkdir -p node_modules
`);
  chmodSync(join(bin, "npx"), 0o755);
  chmodSync(join(bin, "npm"), 0o755);
  const app = join(root, "Sheepy.app");
  const run = (env = {}) => spawnSync("sh", [join(repo, "scripts", "install-stable.sh")], {
    encoding: "utf8",
    env: { ...isolated, PATH: `${bin}:${process.env.PATH}`, SHEEPY_APP: app, ...env },
  });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { root, repo, app, run, calls, git, isolated, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("it builds with the local profile by default and installs that build", () => {
  const t = setUp();
  try {
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    const build = t.calls().find((c) => c.startsWith("npx tauri build"));
    assert.match(build, /--bundles app -- --profile local /);
    assert.equal(readFileSync(join(t.app, "Contents", "built-with"), "utf8").trim(), "local");
  } finally { t.done(); }
});

test("it builds in the same checkout each time, so Cargo can reuse its last build", () => {
  const t = setUp();
  try {
    assert.equal(t.run().status, 0);
    assert.equal(t.run().status, 0);
    const folders = t.calls().filter((c) => c.startsWith("npx tauri build")).map((c) => c.split(" | ")[1]);
    assert.equal(folders.length, 2);
    assert.equal(folders[0], folders[1]);
    assert.equal(folders[0], join(t.repo, "src-tauri", "target", "stable", "checkout"));
    // The second run reuses the first's packages instead of installing them again.
    assert.equal(t.calls().filter((c) => c.startsWith("npm ci")).length, 1);
  } finally { t.done(); }
});

test("SHEEPY_PROFILE=release builds the way published releases are", () => {
  const t = setUp();
  try {
    const r = t.run({ SHEEPY_PROFILE: "release" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(t.calls().find((c) => c.startsWith("npx tauri build")), /--profile release /);
    assert.equal(readFileSync(join(t.app, "Contents", "built-with"), "utf8").trim(), "release");
  } finally { t.done(); }
});

test("an unknown profile stops before building or installing anything", () => {
  const t = setUp();
  try {
    const r = t.run({ SHEEPY_PROFILE: "fast" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /SHEEPY_PROFILE is local or release, not fast/);
    assert.deepEqual(t.calls(), []);
    assert.equal(existsSync(t.app), false);
  } finally { t.done(); }
});

test("the local profile is the release build without its one-core steps", () => {
  const toml = readFileSync(cargoToml, "utf8");
  const local = toml.split("[profile.local]")[1]?.split(/\n\[/)[0];
  assert.ok(local, "Cargo.toml has a [profile.local]");
  assert.match(local, /inherits = "release"/);
  assert.match(local, /lto = false/);
  assert.match(local, /codegen-units = 16/);
  assert.match(local, /incremental = true/);
});

test("a checkout folder without a .git of its own is replaced, and the repo's own work is left alone", () => {
  const t = setUp();
  try {
    // A half-finished delete: the folder is there, its .git isn't.
    mkdirSync(join(t.repo, "src-tauri", "target", "stable", "checkout"), { recursive: true });
    writeFileSync(join(t.repo, "work.txt"), "not committed\n");
    const branch = () => execFileSync("git", ["-C", t.repo, "symbolic-ref", "-q", "--short", "HEAD"], { encoding: "utf8", env: t.isolated }).trim();
    const was = branch();
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(t.repo, "work.txt"), "utf8"), "not committed\n", "uncommitted work kept");
    assert.equal(branch(), was, "the repo stays on its branch");
    const build = t.calls().find((c) => c.startsWith("npx tauri build"));
    assert.equal(build.split(" | ")[1], join(t.repo, "src-tauri", "target", "stable", "checkout"));
  } finally { t.done(); }
});
