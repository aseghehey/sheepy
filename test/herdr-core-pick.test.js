// Which herdr-core release a Sheepy release carries, and which releases its
// update is checked from (scripts/herdr-core-pick.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pick, newer } from "../scripts/herdr-core-pick.mjs";

const pinned = { version: "0.1.23", generation: 1, previous: "0.1.22", oldest: "0.1.20" };

test("herdr-core's latest release of Sheepy's generation, when it's newer: checked from what the last Sheepy carried and the oldest", () => {
  const r = pick(pinned, { version: "0.1.24", generation: 1, notes: "…" }, { version: "0.1.23" });
  assert.equal(r.version, "0.1.24");
  assert.deepEqual(r.from, ["0.1.23", "0.1.20"]);
  assert.equal(r.changed, true);
  // No previous file known: the pinned release is the one before.
  assert.deepEqual(pick(pinned, { version: "0.1.25", generation: 1 }, null).from, ["0.1.23", "0.1.20"]);
  // The last Sheepy carried one newer than the pinned: that one.
  assert.deepEqual(pick(pinned, { version: "0.1.25", generation: 1 }, { version: "0.1.24" }).from, ["0.1.24", "0.1.20"]);
});

test("the pinned release when the latest isn't newer: checked from the pinned file's previous and oldest", () => {
  const r = pick(pinned, { version: "0.1.23", generation: 1 }, { version: "0.1.23" });
  assert.equal(r.version, "0.1.23");
  assert.deepEqual(r.from, ["0.1.22", "0.1.20"]);
  assert.match(r.why, /checked from 0\.1\.22 and 0\.1\.20/);
  assert.equal(pick(pinned, { version: "0.1.22", generation: 1 }, null).version, "0.1.23", "never back");
  const tens = { version: "0.1.10", generation: 1, previous: "0.1.9", oldest: "0.1.9" };
  assert.equal(pick(tens, { version: "0.1.9", generation: 1 }, null).version, "0.1.10", "by number");
  // The oldest is the previous: once.
  assert.deepEqual(pick(tens, null, null).from, ["0.1.9"]);
  // What the last Sheepy carried, when it's older than the pinned and newer than its previous.
  assert.deepEqual(pick({ ...pinned, previous: "0.1.21" }, null, { version: "0.1.22" }).from, ["0.1.22", "0.1.20"]);
  // An older one it carried doesn't stand in for the pinned file's previous.
  assert.deepEqual(pick(pinned, null, { version: "0.1.21" }).from, ["0.1.22", "0.1.20"]);
});

test("never a release of another protocol generation", () => {
  const r = pick(pinned, { version: "0.2.0", generation: 2 }, { version: "0.1.23" });
  assert.equal(r.version, "0.1.23");
  assert.equal(r.changed, false);
  assert.match(r.why, /generation 2, Sheepy 1/);
});

test("the pinned release when herdr-core's latest can't be had or read", () => {
  for (const latest of [null, {}, { version: "latest", generation: 1 }, { version: "0.1", generation: 1 }]) {
    assert.equal(pick(pinned, latest, { version: "0.1.23" }).version, "0.1.23", JSON.stringify(latest));
  }
});

test("changed: the previous release carried another release, or none known", () => {
  const latest = { version: "0.1.23", generation: 1 };
  assert.equal(pick(pinned, latest, { version: "0.1.23" }).changed, false);
  assert.equal(pick(pinned, latest, { version: "0.1.21" }).changed, true);
  for (const previous of [null, {}, { version: "junk" }]) assert.equal(pick(pinned, latest, previous).changed, true, JSON.stringify(previous));
});

test("a pinned file without a release, its generation, or older previous and oldest releases is refused", () => {
  for (const p of [null, {}, { version: "0.1.23" }, { version: "x", generation: 1 }, { version: "0.1.23", generation: "1" }]) {
    assert.throws(() => pick(p, null, null), /needs a release/, JSON.stringify(p));
  }
  for (const p of [
    { version: "0.1.23", generation: 1 },
    { version: "0.1.23", generation: 1, previous: "0.1.22" },
    { version: "0.1.23", generation: 1, previous: "0.1.23", oldest: "0.1.20" },
    { version: "0.1.23", generation: 1, previous: "0.1.22", oldest: "0.1.24" },
    { version: "0.1.23", generation: 1, previous: "junk", oldest: "0.1.20" },
  ]) assert.throws(() => pick(p, null, null), /needs `(previous|oldest)`/, JSON.stringify(p));
  assert.throws(() => pick({ ...pinned, previous: "0.1.20", oldest: "0.1.21" }, null, null), /`oldest` 0\.1\.21 is newer than `previous` 0\.1\.20/);
});

test("newer compares numbers", () => {
  assert.ok(newer("0.1.10", "0.1.9"));
  assert.ok(newer("1.0.0", "0.9.99"));
  assert.ok(!newer("0.1.23", "0.1.23"));
});

test("run as a script: outputs for the workflow, missing files as nothing known, a bad pinned file a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "pick-"));
  try {
    const f = (name, v) => { const p = join(dir, name); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); return p; };
    const script = new URL("../scripts/herdr-core-pick.mjs", import.meta.url).pathname;
    const run = (...args) => execFileSync("node", [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(run(f("p.json", pinned), f("l.json", { version: "0.1.24", generation: 1 }), f("prev.json", { version: "0.1.23" })),
      "herdr_core=0.1.24\nherdr_core_from=0.1.23 0.1.20\nherdr_core_changed=true\n");
    assert.equal(run(f("p.json", pinned), join(dir, "none.json"), f("bad.json", "{")), "herdr_core=0.1.23\nherdr_core_from=0.1.22 0.1.20\nherdr_core_changed=true\n");
    const bad = spawnSync("node", [script, f("p.json", { version: "0.1.23", generation: 1 }), join(dir, "none.json")], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "", "no output for the workflow");
    assert.match(bad.stderr, /needs `previous`/);
    // The repo's own pinned file: its release, its generation, and the
    // releases its update is checked from, each one pinned for the scripts.
    const repo = new URL("../src-tauri/herdr-core.json", import.meta.url).pathname;
    const own = JSON.parse(readFileSync(repo, "utf8"));
    assert.deepEqual(Object.keys(own).sort(), ["generation", "oldest", "previous", "version"]);
    assert.match(run(repo, join(dir, "none.json")), /^herdr_core=\d+\.\d+\.\d+\nherdr_core_from=\d+\.\d+\.\d+( \d+\.\d+\.\d+)?\n/);
    const pins = readFileSync(new URL("../scripts/herdr-release.sh", import.meta.url), "utf8");
    for (const v of new Set([own.version, own.previous, own.oldest])) {
      for (const target of ["linux-x86_64", "linux-aarch64", "macos-aarch64", "macos-x86_64"]) assert.ok(pins.includes(`    ${v}/${target}) echo `), `${v} ${target}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
