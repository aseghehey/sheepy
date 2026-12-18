// The release workflow's shape: only main is released, the app built on a
// Mac image, and built again on another when that build doesn't succeed (a
// Mac runner that never came), published the same way both times.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// YAML as JSON, with what the machine has (Python's yaml, else Ruby's).
function load(name) {
  const file = new URL(`../.github/workflows/${name}`, import.meta.url).pathname;
  const tries = [
    ["python3", ["-c", "import json,sys,yaml;print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", file]],
    ["ruby", ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(File.read(ARGV[0]), aliases: true))", file]],
  ];
  for (const [cmd, args] of tries) {
    try { return JSON.parse(execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch { /* the next */ }
  }
  throw new Error("no YAML reader here (python3 with yaml, or ruby)");
}

const release = load("release.yml");
const app = load("app.yml");

test("the app is built on macos-15, then again on macos-14 when that doesn't succeed", () => {
  const { app: first, "app-again": again } = release.jobs;
  assert.equal(first.uses, "./.github/workflows/app.yml");
  assert.equal(first.with.runner, "macos-15");
  assert.deepEqual(first.needs, ["version", "checks"]);
  assert.equal(again.uses, "./.github/workflows/app.yml");
  assert.equal(again.with.runner, "macos-14");
  assert.ok(again.needs.includes("app"), "after the first build");
  // Even when the first was cancelled or failed; never when the checks failed, or there's nothing to release.
  assert.match(again.if, /always\(\)/);
  assert.match(again.if, /needs\.app\.result != 'success'/);
  assert.match(again.if, /needs\.checks\.result == 'success'/);
  assert.match(again.if, /needs\.version\.outputs\.release == 'true'/);
  for (const job of [first, again]) {
    assert.deepEqual(Object.keys(job.with).sort(), ["previous", "runner", "tag", "version"]);
    assert.equal(job.with.tag, "${{ needs.version.outputs.tag }}");
  }
});

test("only the schedule and Run workflow start a release: a pushed tag doesn't", () => {
  // YAML 1.1 readers take the key "on" for true.
  const on = release.on ?? release.true;
  assert.deepEqual(Object.keys(on).sort(), ["schedule", "workflow_dispatch"]);
});

// The version step's script, run as GitHub would on `ref`, in a scratch
// repository of two commits. `latest` is the latest release's tag ("" for
// none), put on the first commit, or on HEAD when `latestAtHead`, or on
// neither when not `tagged`; `base` is
// tauri.conf.json's version. Returns its exit code, its log and its outputs.
function versionStep(ref, { latest = "", latestAtHead = false, base = "0.3.0", tagged = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-release-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // `gh release view --json tagName -q .tagName`: the latest release's tag, or a failure when there's none.
    // It records each question, so a test can tell a changed question from "no release yet".
    const asked = '"$*" = "release view --repo o/r --json tagName -q .tagName"';
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${join(dir, "gh-calls")}"\n[ ${asked} ] || exit 2\n${latest ? `echo ${latest}` : "exit 1"}\n`, { mode: 0o755 });
    mkdirSync(join(dir, "src-tauri"));
    writeFileSync(join(dir, "src-tauri", "tauri.conf.json"), JSON.stringify({ version: base }));
    // No system or user git config, so the machine's settings can't change the result.
    const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv });
    const commit = (m) => git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m);
    git("init", "-q");
    commit("first");
    if (latest && tagged && !latestAtHead) git("tag", latest);
    commit("second");
    if (latest && tagged && latestAtHead) git("tag", latest);
    const output = join(dir, "out");
    writeFileSync(output, "");
    const script = release.jobs.version.steps.find((s) => s.id === "v").run;
    const env = { ...gitEnv, PATH: `${bin}:${process.env.PATH}`, GITHUB_REF: ref, GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: output };
    const r = spawnSync("bash", ["-c", script], { cwd: dir, env, encoding: "utf8" });
    const calls = existsSync(join(dir, "gh-calls")) ? readFileSync(join(dir, "gh-calls"), "utf8") : "";
    return { status: r.status, log: r.stdout + r.stderr, outputs: readFileSync(output, "utf8"), calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const outputs = ({ tag, release, previous }) => `tag=${tag}\nversion=${tag.slice(1)}\nrelease=${release}\nprevious=${previous}\n`;

test("a run started anywhere but main stops before it decides a version", () => {
  for (const ref of ["refs/heads/feature", "refs/tags/v9.9.9", "refs/pull/1/merge", "refs/heads/main-old", "refs/heads/feature/main", "refs/tags/main"]) {
    const r = versionStep(ref, { latest: "v0.2.8" });
    assert.equal(r.status, 1, ref);
    assert.match(r.log, new RegExp(`Releases are built from main only, not ${ref}\\.`));
    assert.equal(r.outputs, "", `${ref}: no tag or version is handed on`);
    assert.equal(r.calls, "", `${ref}: it stops before asking GitHub anything`);
  }
});

test("on main: the next version, or nothing when main hasn't changed since the latest release", () => {
  const cases = [
    [{}, { tag: "v0.3.0", release: true, previous: "" }, "no release yet: the configured version"],
    [{ latest: "v0.2.8", latestAtHead: true }, { tag: "v0.2.8", release: false, previous: "v0.2.8" }, "main is the latest release: nothing to release"],
    [{ latest: "v0.2.8", base: "0.2.0" }, { tag: "v0.2.9", release: true, previous: "v0.2.8" }, "main moved on: the latest's patch plus one"],
    [{ latest: "v0.2.8", base: "0.3.0" }, { tag: "v0.3.0", release: true, previous: "v0.2.8" }, "a newer configured version wins"],
    [{ latest: "v0.2.8", base: "0.2.8" }, { tag: "v0.2.9", release: true, previous: "v0.2.8" }, "the same configured version: patch plus one"],
    [{ latest: "v0.2.8", base: "0.2.0", tagged: false }, { tag: "v0.2.9", release: true, previous: "v0.2.8" }, "the latest's tag isn't in the clone: main counts as changed"],
  ];
  for (const [given, want, why] of cases) {
    const r = versionStep("refs/heads/main", given);
    assert.equal(r.status, 0, `${why}: ${r.log}`);
    assert.equal(r.outputs, outputs(want), why);
    assert.equal(r.calls, "release view --repo o/r --json tagName -q .tagName\n", `${why}: asks for the latest release, once`);
  }
});

test("main waits in the line older copies of the workflow use; other branches in their own", () => {
  assert.equal(release.concurrency.group, "${{ github.ref == 'refs/heads/main' && 'release' || format('release-{0}', github.ref) }}");
  assert.equal(release.concurrency["cancel-in-progress"], false);
});

test("no job waits on macos-latest", () => {
  const runners = [...Object.values(release.jobs), ...Object.values(app.jobs)].map((j) => j["runs-on"]).filter(Boolean);
  assert.ok(!runners.includes("macos-latest"), runners.join(", "));
});

test("app.yml builds on the runner it's given, and publishes with the retrying script", () => {
  // YAML 1.1 readers take the key "on" for true.
  const on = app.on ?? app.true;
  assert.ok(on.workflow_call.inputs.runner.required);
  const build = app.jobs.build;
  assert.equal(build["runs-on"], "${{ inputs.runner }}");
  const steps = build.steps;
  const publish = steps.find((s) => s.name === "Publish");
  assert.match(publish.run, /scripts\/publish-release\.sh Sheepy-aarch64\.zip Sheepy-aarch64\.zip\.sha256/);
  assert.equal(publish.env.TAG, "${{ inputs.tag }}");
  assert.ok(!steps.some((s) => String(s.uses ?? "").includes("action-gh-release")), "one way to publish");
  // Nothing left from when it was release.yml's job.
  assert.ok(!JSON.stringify(app).includes("needs."), "a called workflow has no needs");
  assert.equal(app.permissions.contents, "write");
});
