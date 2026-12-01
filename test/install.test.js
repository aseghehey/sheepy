// install.sh against a fake release, into a scratch folder (macOS only:
// it's a Mac app's installer).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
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
