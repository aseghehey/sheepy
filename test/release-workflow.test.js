// The release workflow's shape: only main is released, the app built on a
// Mac image, built again on another when that build doesn't succeed (a Mac
// runner that never came), then cross-compiled on an Intel Mac when neither
// does, published the same way each time, and only ever as an arm64 app; the
// herdr-core release it carries picked, checked, stamped, published and
// named in its notes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const ci = load("ci.yml");
const latest = load("herdr-core-latest.yml");

test("the app is built on macos-15, then again on macos-26 when that doesn't succeed", () => {
  const { app: first, "app-again": again } = release.jobs;
  assert.equal(first.uses, "./.github/workflows/app.yml");
  assert.equal(first.with.runner, "macos-15");
  assert.deepEqual(first.needs, ["version", "checks"]);
  assert.equal(again.uses, "./.github/workflows/app.yml");
  assert.equal(again.with.runner, "macos-26");
  assert.ok(again.needs.includes("app"), "after the first build");
  // Even when the first was cancelled or failed; never when the checks failed, or there's nothing to release.
  assert.match(again.if, /always\(\)/);
  assert.match(again.if, /needs\.app\.result != 'success'/);
  assert.match(again.if, /needs\.checks\.result == 'success'/);
  assert.match(again.if, /needs\.version\.outputs\.release == 'true'/);
  for (const job of [first, again]) {
    assert.deepEqual(Object.keys(job.with).sort(), ["herdr_core", "previous", "runner", "tag", "version"]);
    assert.equal(job.with.tag, "${{ needs.version.outputs.tag }}");
    assert.equal(job.with.herdr_core, "${{ needs.version.outputs.herdr_core }}", "the herdr-core the checks ran against");
  }
});

test("when neither Apple-chip build succeeds, it's cross-compiled for Apple silicon on an Intel Mac", () => {
  const intel = release.jobs["app-intel"];
  assert.equal(intel.uses, "./.github/workflows/app.yml");
  assert.equal(intel.with.runner, "macos-15-intel");
  assert.equal(intel.with.target, "aarch64-apple-darwin");
  assert.deepEqual(intel.needs, ["version", "checks", "app", "app-again"]);
  // Only after both others didn't succeed; never when the checks failed, or there's nothing to release.
  assert.equal(
    intel.if,
    "always() && needs.version.outputs.release == 'true' && needs.checks.result == 'success' && needs.app.result != 'success' && needs.app-again.result != 'success'",
  );
  // The same release, and the same herdr-core the checks ran against (app.yml requires it).
  assert.deepEqual(Object.keys(intel.with).sort(), ["herdr_core", "previous", "runner", "tag", "target", "version"]);
  for (const key of ["tag", "version", "previous", "herdr_core"]) assert.equal(intel.with[key], release.jobs.app.with[key], key);
});

test("only Run workflow starts a release: no schedule, and a pushed tag doesn't", () => {
  // Releases are by hand: the owner says when, after using a build of main.
  // YAML 1.1 readers take the key "on" for true.
  const on = release.on ?? release.true;
  assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
});

// The version step's script, run as GitHub would on `ref`, in a scratch
// repository of two commits. `latest` is the latest release's tag ("" for
// none), put on the first commit, or on HEAD when `latestAtHead`, or on
// neither when not `tagged`; `base` is
// tauri.conf.json's version. Returns its exit code, its log and its outputs.
// `herdrLatest`: herdr-core's latest.json (null: it can't be had);
// `carried`: the herdr-core.json the latest release published (null: none;
// by default, the pinned release).
const PINNED = { version: "0.1.23", generation: 1, previous: "0.1.22", oldest: "0.1.22" };
function versionStep(ref, { latest = "", latestAtHead = false, base = "0.3.0", tagged = true, herdrLatest = { version: "0.1.23", generation: 1 }, carried = { version: "0.1.23" }, tagFile = null, fails = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-release-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // gh, for what the workflow asks: the latest release's tag (nothing when
    // there's none), that release's assets, and its herdr-core.json. `fails`
    // names the questions that fail ("list", "view", "download"). It
    // records each question, so a test can tell a changed question from
    // "no release yet".
    const list = `release list --repo o/r --exclude-drafts --limit 1 --json tagName -q .[0].tagName // ""`;
    const view = `release view ${latest} --repo o/r --json assets -q .assets[].name`;
    const download = `release download ${latest} --repo o/r -p herdr-core.json -O herdr-previous.json`;
    const fail = (q) => (fails.includes(q) ? "exit 1" : ":");
    writeFileSync(join(dir, "carried.json"), JSON.stringify(carried));
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${join(dir, "gh-calls")}"\ncase "$*" in\n`
      + `  '${list}') ${fail("list")}; ${latest ? `echo ${latest}` : "true"} ;;\n`
      + `  '${view}') ${fail("view")}; echo Sheepy-aarch64.zip; ${carried ? "echo herdr-core.json" : "true"} ;;\n`
      + `  '${download}') ${fail("download")}; ${carried ? `cp "${join(dir, "carried.json")}" herdr-previous.json` : "exit 1"} ;;\n`
      + `  *) exit 2 ;;\nesac\n`, { mode: 0o755 });
    // curl, for herdr-core's latest.json only: nothing goes out from a test.
    writeFileSync(join(dir, "latest.json"), JSON.stringify(herdrLatest));
    writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$*" >> "${join(dir, "curl-calls")}"\n`
      + `[ "$*" = "-fsSL --retry 3 https://releases.herdr.dev/core/latest.json -o herdr-latest.json" ] || exit 2\n`
      + `${herdrLatest ? `cp "${join(dir, "latest.json")}" herdr-latest.json` : "exit 22"}\n`, { mode: 0o755 });
    mkdirSync(join(dir, "src-tauri"));
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "src-tauri", "tauri.conf.json"), JSON.stringify({ version: base }));
    for (const s of ["herdr-core-pick.mjs", "herdr-core-inputs.sh"]) {
      writeFileSync(join(dir, "scripts", s), readFileSync(new URL(`../scripts/${s}`, import.meta.url)));
    }
    // No system or user git config, so the machine's settings can't change the result.
    const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv });
    const commit = (m) => git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m);
    git("init", "-q");
    // What the release's tag was built with, when it's said (a release from
    // before herdr-core.json was published).
    if (tagFile) {
      writeFileSync(join(dir, "src-tauri", "herdr-core.json"), JSON.stringify(tagFile));
      git("add", "src-tauri/herdr-core.json");
    }
    commit("first");
    if (latest && tagged && !latestAtHead) git("tag", latest);
    writeFileSync(join(dir, "src-tauri", "herdr-core.json"), JSON.stringify(PINNED));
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

const outputs = ({ tag, release, previous, herdr = "0.1.23", from = "0.1.22" }) =>
  `tag=${tag}\nversion=${tag.slice(1)}\nrelease=${release}\nprevious=${previous}\nherdr_core=${herdr}\nherdr_core_from=${from}\n`;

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
    const carried = given.latest ? `release view ${given.latest} --repo o/r --json assets -q .assets[].name\nrelease download ${given.latest} --repo o/r -p herdr-core.json -O herdr-previous.json\n` : "";
    assert.equal(r.calls, `release list --repo o/r --exclude-drafts --limit 1 --json tagName -q .[0].tagName // ""\n${carried}`, `${why}: asks for the latest release, once, then what it carried`);
  }
});

test("on main: a newer herdr-core of Sheepy's generation is carried, and is reason enough to release", () => {
  const at = { latest: "v0.2.8", latestAtHead: true, base: "0.2.0" };
  const cases = [
    [at, { tag: "v0.2.8", release: false, previous: "v0.2.8" }, "nothing new: nothing to release"],
    [{ ...at, herdrLatest: { version: "0.1.24", generation: 1 } },
      { tag: "v0.2.9", release: true, previous: "v0.2.8", herdr: "0.1.24", from: "0.1.23 0.1.22" }, "herdr-core's newer release alone: released, checked from what the last carried"],
    [{ ...at, herdrLatest: { version: "0.2.0", generation: 2 } }, { tag: "v0.2.8", release: false, previous: "v0.2.8" }, "another generation: not carried"],
    [{ ...at, carried: null, tagFile: { version: "0.1.23", generation: 1 } }, { tag: "v0.2.8", release: false, previous: "v0.2.8" },
      "a release from before herdr-core.json was published: what its tag was built with"],
    [{ ...at, carried: null, tagFile: { version: "0.1.22", generation: 1 } }, { tag: "v0.2.9", release: true, previous: "v0.2.8" },
      "it was built with an older one: released, checked from it"],
    [{ latest: "v0.2.8", base: "0.2.0", herdrLatest: { version: "0.1.25", generation: 1 }, carried: { version: "0.1.24" } },
      { tag: "v0.2.9", release: true, previous: "v0.2.8", herdr: "0.1.25", from: "0.1.24 0.1.23 0.1.22" }, "main moved on too"],
    [{ ...at, carried: { version: "0.1.25" } }, { tag: "v0.2.8", release: false, previous: "v0.2.8", herdr: "0.1.25", from: "0.1.23 0.1.22" },
      "the last release carried a newer one than the pinned and the latest: never back"],
  ];
  for (const [given, want, why] of cases) {
    const r = versionStep("refs/heads/main", given);
    assert.equal(r.status, 0, `${why}: ${r.log}`);
    assert.equal(r.outputs, outputs(want), why);
  }
});

test("on main: what's carried can't be known, so nothing is released: no guess, said why", () => {
  const at = { latest: "v0.2.8", base: "0.2.0" };
  const cases = [
    [{ ...at, herdrLatest: null }, /herdr-core's latest release unknown::releases\.herdr\.dev\/core\/latest\.json can't be had/],
    [{ ...at, herdrLatest: { version: "0.1.24" } }, /latest release isn't known/],
    [{ ...at, herdrLatest: { version: "0.1.24", generation: "1\n::warning::x" } }, /latest release isn't known/],
    [{ ...at, fails: ["list"] }, /GitHub's releases can't be read/],
    [{ ...at, fails: ["view"] }, /What v0\.2\.8 carried is unknown::its release can't be read/],
    [{ ...at, fails: ["download"] }, /What v0\.2\.8 carried is unknown::its herdr-core\.json can't be downloaded/],
    [{ ...at, carried: null }, /it published no herdr-core\.json, and its tag has no src-tauri\/herdr-core\.json/],
    [{ ...at, carried: { version: "junk" } }, /previous Sheepy release carried isn't known/],
    [{ latest: "next", base: "0.2.0" }, /No previous release::not a release tag/],
  ];
  for (const [given, said] of cases) {
    const r = versionStep("refs/heads/main", given);
    assert.notEqual(r.status, 0, `${said}: ${r.log}`);
    assert.match(r.log, said);
    assert.equal(r.outputs, "", `${said}: no tag, no herdr-core handed on`);
  }
});

test("the checks run against exactly the herdr-core the release carries, which the build stamps, publishes and names", () => {
  const { checks } = release.jobs;
  assert.deepEqual(checks.with, {
    herdr_core: "${{ needs.version.outputs.herdr_core }}",
    herdr_core_from: "${{ needs.version.outputs.herdr_core_from }}",
  });
  assert.equal(release.jobs.version.outputs.herdr_core, "${{ steps.v.outputs.herdr_core }}");
  assert.equal(release.jobs.version.outputs.herdr_core_from, "${{ steps.v.outputs.herdr_core_from }}");
  const callInputs = (ci.on ?? ci.true).workflow_call.inputs;
  assert.deepEqual(Object.keys(callInputs).sort(), ["herdr_core", "herdr_core_from"]);
  // The real herdr-core job runs on a release's run too, with them, through the gate.
  const real = ci.jobs["real-machine"];
  assert.equal(real.if, undefined, "not skipped on a release's run");
  const gate = real.steps.find((s) => String(s.run ?? "").includes("herdr-core-gate.sh"));
  assert.equal(gate.run, "sh scripts/herdr-core-gate.sh $HERDR_CORE $HERDR_CORE_FROM");
  assert.deepEqual(gate.env, { HERDR_CORE: "${{ inputs.herdr_core }}", HERDR_CORE_FROM: "${{ inputs.herdr_core_from }}" });
  // Nothing is built unless they pass (the app needs them; the second try too).
  assert.deepEqual(release.jobs.app.needs, ["version", "checks"]);
  assert.match(release.jobs["app-again"].if, /needs\.checks\.result == 'success'/);
  // The build: stamped, published, in the notes.
  const appIn = (app.on ?? app.true).workflow_call.inputs;
  assert.equal(appIn.herdr_core.required, true);
  const steps = app.jobs.build.steps;
  const stamp = steps.find((s) => s.name === "Stamp the herdr-core release");
  assert.equal(stamp.env.HERDR_CORE, "${{ inputs.herdr_core }}");
  assert.match(stamp.run, /jq --arg v "\$HERDR_CORE" '\.version = \$v' src-tauri\/herdr-core\.json/);
  assert.match(stamp.run, /cp src-tauri\/herdr-core\.json herdr-core\.json/);
  assert.ok(steps.indexOf(stamp) < steps.findIndex((s) => String(s.run ?? "").includes("tauri build")), "before the build, which reads it");
  assert.match(steps.find((s) => s.name === "Publish").run, / herdr-core\.json$/);
  assert.equal(steps.find((s) => s.name === "Release notes").env.HERDR_CORE, "${{ inputs.herdr_core }}");
});

test("every day, the checks against herdr-core's latest release, as the next release would carry it", () => {
  const on = latest.on ?? latest.true;
  assert.deepEqual(Object.keys(on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(latest.jobs.checks.uses, "./.github/workflows/ci.yml");
  assert.deepEqual(latest.jobs.checks.with, {
    herdr_core: "${{ needs.pick.outputs.herdr_core }}",
    herdr_core_from: "${{ needs.pick.outputs.herdr_core_from }}",
  });
  const step = latest.jobs.pick.steps.find((s) => s.id === "pick");
  // As the release picks: from what the latest Sheepy release carried, the
  // same script, the same hard failures.
  const pick = release.jobs.version.steps.find((s) => s.id === "v").run;
  for (const line of [/latest=\$\(gh release list --repo "\$GITHUB_REPOSITORY" --exclude-drafts --limit 1 [^\n]*\n[^\n]*exit 1; \}/, /sh scripts\/herdr-core-inputs\.sh "\$latest" > herdr-pick\.txt/]) {
    assert.match(step.run, line);
    assert.match(pick, line);
  }
  assert.ok(!/echo "::warning::/.test(step.run), "no message of herdr-core's put in a workflow command by hand");
  assert.equal(step.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(latest.jobs.pick.steps[0].with["fetch-depth"], 0, "the tags, for a release from before herdr-core.json was published");
  assert.equal(latest.permissions.contents, "read");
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

test("app.yml builds for the target it's given, or for the runner's own when none", () => {
  const on = app.on ?? app.true;
  assert.deepEqual(on.workflow_call.inputs.target, {
    description: on.workflow_call.inputs.target.description,
    type: "string",
    required: false,
    default: "",
  });
  const steps = app.jobs.build.steps;
  const add = steps.find((s) => s.name === "Add the target");
  assert.equal(add.if, "inputs.target != ''");
  assert.equal(add.env.TARGET, "${{ inputs.target }}");
  assert.equal(add.run, 'rustup target add "$TARGET"');
  assert.ok(steps.indexOf(add) > steps.findIndex((s) => String(s.uses ?? "").startsWith("dtolnay/rust-toolchain@")), "after the toolchain");
  const build = steps.find((s) => s.name === "Build");
  assert.equal(build.env.TARGET, "${{ inputs.target }}");
  assert.match(build.run, /^ *npx tauri build --bundles app --target "\$TARGET"$/m);
  assert.match(build.run, /^ *npx tauri build --bundles app$/m);
  assert.ok(steps.indexOf(add) < steps.indexOf(build));
});

// app.yml's Package step, run as GitHub would in a scratch workspace holding
// a built Sheepy.app in `bundleDir`, its binaries named in `archs` with what
// `lipo -archs` reports for each. `ditto` and `shasum` stand in and record
// what they're asked. Returns the exit code, the log, the calls and the
// workspace's path (gone by then).
function packageStep({ target = "", bundleDir, archs }) {
  // The real path: on macOS the temp folder is a link to /private/var, and
  // the script's `cd` reports where it really is.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sheepy-package-")));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const calls = join(dir, "calls");
    // A stand-in binary holds the archs lipo reports for it.
    writeFileSync(join(bin, "lipo"), '#!/bin/sh\n[ "$1" = -archs ] || exit 2\ncat "$2"\n', { mode: 0o755 });
    writeFileSync(join(bin, "ditto"), `#!/bin/sh\necho "ditto in $(pwd): $*" >> "${calls}"\n: > "$5"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "shasum"), `#!/bin/sh\necho "shasum in $(pwd): $*" >> "${calls}"\n`, { mode: 0o755 });
    const workspace = join(dir, "ws");
    const macos = join(workspace, bundleDir, "Sheepy.app", "Contents", "MacOS");
    mkdirSync(macos, { recursive: true });
    for (const [name, arch] of Object.entries(archs)) writeFileSync(join(macos, name), arch);
    const script = app.jobs.build.steps.find((s) => s.name === "Package").run;
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, GITHUB_WORKSPACE: workspace, TARGET: target };
    // GitHub runs a step's script with `bash -e`.
    const r = spawnSync("bash", ["-e", "-c", script], { cwd: workspace, env, encoding: "utf8" });
    return { status: r.status, log: r.stdout + r.stderr, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "", workspace };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const runnersOwn = "src-tauri/target/release/bundle/macos";
const crossBuilt = "src-tauri/target/aarch64-apple-darwin/release/bundle/macos";

test("app.yml packages the app from its target's folder when its binaries are arm64", () => {
  for (const [target, bundleDir] of [["", runnersOwn], ["aarch64-apple-darwin", crossBuilt]]) {
    const why = target || "the runner's own";
    const r = packageStep({ target, bundleDir, archs: { sheepy: "arm64" } });
    assert.equal(r.status, 0, `${why}: ${r.log}`);
    assert.match(r.log, /^Sheepy\.app\/Contents\/MacOS\/sheepy: arm64$/m, why);
    assert.equal(
      r.calls,
      `ditto in ${join(r.workspace, bundleDir)}: -c -k --keepParent Sheepy.app ${r.workspace}/Sheepy-aarch64.zip\n` +
        `shasum in ${r.workspace}: -a 256 Sheepy-aarch64.zip\n`,
      why,
    );
  }
});

test("app.yml packages nothing when a binary isn't arm64 only, or the app isn't in its target's folder", () => {
  const cases = [
    [{ target: "aarch64-apple-darwin", bundleDir: crossBuilt, archs: { sheepy: "x86_64" } }, /sheepy is built for x86_64, not arm64/, "an Intel app"],
    [{ bundleDir: runnersOwn, archs: { sheepy: "x86_64" } }, /sheepy is built for x86_64, not arm64/, "an Intel runner's own build"],
    [{ bundleDir: runnersOwn, archs: { sheepy: "x86_64 arm64" } }, /sheepy is built for x86_64 arm64, not arm64/, "a universal app"],
    [{ bundleDir: runnersOwn, archs: { sheepy: "arm64", helper: "x86_64" } }, /helper is built for x86_64, not arm64/, "a second binary for Intel"],
    [{ target: "aarch64-apple-darwin", bundleDir: runnersOwn, archs: { sheepy: "arm64" } }, /aarch64-apple-darwin\/release\/bundle\/macos/, "a cross-built app looked for in the runner's own folder"],
  ];
  for (const [given, log, why] of cases) {
    const r = packageStep(given);
    assert.notEqual(r.status, 0, why);
    assert.match(r.log, log, `${why}: ${r.log}`);
    assert.equal(r.calls, "", `${why}: nothing zipped`);
  }
});
