// install.sh against a fake release, into a scratch folder (macOS only:
// it's a Mac app's installer).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mac = process.platform === "darwin" && process.arch === "arm64";

function fakeRelease(sum) {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-install-"));
  mkdirSync(join(dir, "build/Sheepy.app/Contents"), { recursive: true });
  writeFileSync(join(dir, "build/Sheepy.app/Contents/Info.plist"), "<plist/>");
  execFileSync("ditto", ["-c", "-k", "--keepParent", join(dir, "build/Sheepy.app"), join(dir, "Sheepy-aarch64.zip")]);
  const real = execFileSync("shasum", ["-a", "256", join(dir, "Sheepy-aarch64.zip")]).toString().split(" ")[0];
  writeFileSync(join(dir, "Sheepy-aarch64.zip.sha256"), `${sum ?? real}  Sheepy-aarch64.zip\n`);
  mkdirSync(join(dir, "apps"));
  return dir;
}
const run = (dir) => spawnSync("sh", ["install.sh"], {
  env: { ...process.env, SHEEPY_RELEASE: `file://${dir}`, SHEEPY_APPS: join(dir, "apps"), SHEEPY_NO_OPEN: "1" }, encoding: "utf8",
});

test("installs the release's Sheepy.app, checked against its checksum", { skip: !mac }, () => {
  const dir = fakeRelease();
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(dir, "apps/Sheepy.app/Contents/Info.plist")));
  assert.match(r.stdout, /Sheepy is in/);
  // Again over an installed one: replaced whole, nothing left over.
  assert.equal(run(dir).status, 0);
  assert.ok(!existsSync(join(dir, "apps/Sheepy.app.new")));
  rmSync(dir, { recursive: true, force: true });
});

test("refuses a damaged download and leaves the installed app alone", { skip: !mac }, () => {
  const dir = fakeRelease("0000");
  mkdirSync(join(dir, "apps/Sheepy.app"));
  writeFileSync(join(dir, "apps/Sheepy.app/old"), "the one installed");
  const r = run(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /checksum mismatch/);
  assert.equal(readFileSync(join(dir, "apps/Sheepy.app/old"), "utf8"), "the one installed");
  rmSync(dir, { recursive: true, force: true });
});

test("says so when there's nothing to download", { skip: !mac }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-install-"));
  const r = run(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't download/);
  rmSync(dir, { recursive: true, force: true });
});

// The swap itself, on any system: install.sh's own definitions (everything
// before the install starts), with its file commands made slow or cut
// short by shell functions of the same name.
const script = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
const defs = script.slice(0, script.indexOf("# Everything above only defines"));
assert.ok(defs.includes("swap_in()"), "install.sh defines swap_in before the install starts");

function swapFolders() {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-swap-"));
  for (const v of ["1", "2"]) {
    mkdirSync(join(dir, `v${v}/Sheepy.app/Contents`), { recursive: true });
    writeFileSync(join(dir, `v${v}/Sheepy.app/Contents/version`), v);
  }
  mkdirSync(join(dir, "apps/Sheepy.app/Contents"), { recursive: true });
  writeFileSync(join(dir, "apps/Sheepy.app/Contents/version"), "old");
  return dir;
}
// Only what the swap needs of the environment: never the real HOME.
const swapEnv = (dir) => ({ PATH: process.env.PATH, HOME: dir });
const swapping = (dir, version, before) => spawn("sh", ["-c", `${defs}\n${before}\nswap_in "$1" "$2"`, "sh",
  join(dir, `v${version}/Sheepy.app`), join(dir, "apps")], { env: swapEnv(dir), stdio: ["ignore", "ignore", "pipe"] });
const ended = (child) => new Promise((done) => {
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", (code, signal) => done({ code, signal, err }));
});
// What's in apps/ afterwards: one whole Sheepy.app, of one of these versions, and nothing else.
function installed(dir) {
  const apps = join(dir, "apps");
  const left = readdirSync(apps);
  const app = join(apps, "Sheepy.app");
  return {
    left,
    version: existsSync(join(app, "Contents/version")) ? readFileSync(join(app, "Contents/version"), "utf8") : null,
    inside: existsSync(app) ? readdirSync(app) : null,
  };
}

test("two installs at once leave one whole Sheepy.app", async () => {
  // Each file command 0.1 s late, the second install started 0 to 0.25 s after the first.
  const slow = `for c in cp mv rm mkdir ln; do eval "$c() { sleep 0.1; command $c \\"\\$@\\"; }"; done`;
  for (const lag of [0, 50, 100, 150, 200, 250]) {
    const dir = swapFolders();
    const a = ended(swapping(dir, "1", slow));
    await new Promise((r) => setTimeout(r, lag));
    const b = ended(swapping(dir, "2", slow));
    const [ra, rb] = await Promise.all([a, b]);
    const after = installed(dir);
    assert.deepEqual({ a: ra.code, b: rb.code }, { a: 0, b: 0 }, `${lag} ms apart: ${ra.err}${rb.err}`);
    assert.deepEqual(after.left, ["Sheepy.app"], `${lag} ms apart`);
    assert.deepEqual(after.inside, ["Contents"], `${lag} ms apart`);
    assert.ok(["1", "2"].includes(after.version), `${lag} ms apart: ${after.version}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an install cut short at any step leaves a whole Sheepy.app", async () => {
  // Ended (TERM) right after its k-th file command, for every k.
  for (let k = 1; k <= 12; k++) {
    const dir = swapFolders();
    const cut = `n=0; for c in cp mv rm mkdir ln; do eval "$c() { command $c \\"\\$@\\"; n=\\$((n + 1)); [ \\$n != ${k} ] || kill -TERM \\$\\$; }"; done`;
    await ended(swapping(dir, "1", cut));
    const after = installed(dir);
    assert.deepEqual(after.inside, ["Contents"], `cut after step ${k}: ${JSON.stringify(after)}`);
    assert.ok(["old", "1"].includes(after.version), `cut after step ${k}: ${after.version}`);
    assert.deepEqual(after.left, ["Sheepy.app"], `cut after step ${k}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an install killed mid-swap is put right by the next one", async () => {
  // Killed (KILL, no cleanup) right after its k-th file command; the next
  // install still ends with one whole Sheepy.app and nothing left over.
  for (let k = 1; k <= 12; k++) {
    const dir = swapFolders();
    const cut = `n=0; for c in cp mv rm mkdir ln; do eval "$c() { command $c \\"\\$@\\"; n=\\$((n + 1)); [ \\$n != ${k} ] || kill -KILL \\$\\$; }"; done`;
    await ended(swapping(dir, "1", cut));
    const next = await ended(swapping(dir, "2", ""));
    assert.equal(next.code, 0, `killed after step ${k}: ${next.err}`);
    const after = installed(dir);
    assert.deepEqual(after, { left: ["Sheepy.app"], version: "2", inside: ["Contents"] }, `killed after step ${k}`);
    rmSync(dir, { recursive: true, force: true });
  }
});
