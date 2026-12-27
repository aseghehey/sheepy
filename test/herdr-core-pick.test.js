// Which herdr-core release a Sheepy release carries, and which releases its
// update is checked from (scripts/herdr-core-pick.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pick, newer, annotation } from "../scripts/herdr-core-pick.mjs";

const pinned = { version: "0.1.23", generation: 1, previous: "0.1.22", oldest: "0.1.20" };

const latest = (version, generation = 1) => ({ version, generation });

test("herdr-core's latest release of Sheepy's generation, when it's newer: checked from what the last Sheepy carried, the pinned file's newest older one and the oldest", () => {
  const r = pick(pinned, { ...latest("0.1.24"), notes: "…" }, { version: "0.1.23" });
  assert.equal(r.version, "0.1.24");
  assert.deepEqual(r.from, ["0.1.23", "0.1.20"]);
  assert.equal(r.changed, true);
  // No previous release at all: the pinned release is the newest before.
  assert.deepEqual(pick(pinned, latest("0.1.25"), null).from, ["0.1.23", "0.1.20"]);
  // The last Sheepy carried one newer than the pinned: from it, and from the pinned.
  assert.deepEqual(pick(pinned, latest("0.1.25"), { version: "0.1.24" }).from, ["0.1.24", "0.1.23", "0.1.20"]);
});

test("the pinned release when the latest isn't newer: checked from the pinned file's previous and oldest", () => {
  const r = pick(pinned, latest("0.1.23"), { version: "0.1.23" });
  assert.equal(r.version, "0.1.23");
  assert.deepEqual(r.from, ["0.1.22", "0.1.20"]);
  assert.match(r.why, /checked from 0\.1\.22 and 0\.1\.20/);
  assert.equal(pick(pinned, latest("0.1.22"), null).version, "0.1.23", "never back");
  const tens = { version: "0.1.10", generation: 1, previous: "0.1.9", oldest: "0.1.9" };
  assert.equal(pick(tens, latest("0.1.9"), null).version, "0.1.10", "by number");
  // The oldest is the previous: once.
  assert.deepEqual(pick(tens, latest("0.1.10"), null).from, ["0.1.9"]);
});

test("the update people make is always checked: from what the previous release carried, however old", () => {
  // Older than the pinned file's previous, older than its oldest: still from it.
  assert.deepEqual(pick(pinned, latest("0.1.23"), { version: "0.1.21" }).from, ["0.1.22", "0.1.21", "0.1.20"]);
  assert.deepEqual(pick(pinned, latest("0.1.23"), { version: "0.1.19" }).from, ["0.1.22", "0.1.20", "0.1.19"]);
  // Between the pinned file's previous and the pinned.
  assert.deepEqual(pick({ ...pinned, previous: "0.1.21" }, latest("0.1.23"), { version: "0.1.22" }).from, ["0.1.22", "0.1.21", "0.1.20"]);
});

test("never older than what the previous release carried: people already run it, and herdr-core never goes back", () => {
  // The previous release carried 0.1.25; herdr-core's latest says 0.1.24 (pulled back), the pinned 0.1.23.
  const r = pick(pinned, latest("0.1.24"), { version: "0.1.25" });
  assert.equal(r.version, "0.1.25");
  assert.equal(r.changed, false);
  assert.deepEqual(r.from, ["0.1.23", "0.1.20"]);
  assert.match(r.why, /0\.1\.25, what the previous release carried: never back/);
  // The latest of another generation doesn't take it back either.
  assert.equal(pick(pinned, latest("0.2.0", 2), { version: "0.1.25" }).version, "0.1.25");
});

test("never a release of another protocol generation", () => {
  const r = pick(pinned, latest("0.2.0", 2), { version: "0.1.23" });
  assert.equal(r.version, "0.1.23");
  assert.equal(r.changed, false);
  assert.equal(r.generation, 2);
  assert.match(r.why, /generation 2, Sheepy 1/);
  assert.equal(pick(pinned, latest("0.1.24"), null).generation, null);
});

test("herdr-core's latest release must be known: missing, unreadable or odd is a failure, not the pinned one", () => {
  for (const l of [null, {}, { version: "latest", generation: 1 }, { version: "0.1", generation: 1 }, { version: "0.1.24" },
    { version: "0.1.24", generation: "1" }, { version: "0.1.24", generation: "1\n::error::x" }, { version: "0.1.24", generation: 1.5 }]) {
    assert.throws(() => pick(pinned, l, { version: "0.1.23" }), /latest release isn't known/, JSON.stringify(l));
  }
});

test("what the previous release carried must be known when there is one", () => {
  for (const previous of [{}, { version: "junk" }, { version: "0.1.23\n::error::x" }, undefined]) {
    assert.throws(() => pick(pinned, latest("0.1.23"), previous), /previous Sheepy release carried isn't known/, JSON.stringify(previous));
  }
});

test("changed: the previous release carried another release, or there's none", () => {
  assert.equal(pick(pinned, latest("0.1.23"), { version: "0.1.23" }).changed, false);
  assert.equal(pick(pinned, latest("0.1.23"), { version: "0.1.21" }).changed, true);
  assert.equal(pick(pinned, latest("0.1.23"), null).changed, true);
});

test("a warning's message can't end its command or start another", () => {
  assert.equal(annotation("a%b\r\n::error::x"), "a%25b%0D%0A::error::x");
});

test("a pinned file without a release, its generation, or older previous and oldest releases is refused", () => {
  for (const p of [null, {}, { version: "0.1.23" }, { version: "x", generation: 1 }, { version: "0.1.23", generation: "1" }]) {
    assert.throws(() => pick(p, latest("0.1.23"), null), /needs a release/, JSON.stringify(p));
  }
  for (const p of [
    { version: "0.1.23", generation: 1 },
    { version: "0.1.23", generation: 1, previous: "0.1.22" },
    { version: "0.1.23", generation: 1, previous: "0.1.23", oldest: "0.1.20" },
    { version: "0.1.23", generation: 1, previous: "0.1.22", oldest: "0.1.24" },
    { version: "0.1.23", generation: 1, previous: "junk", oldest: "0.1.20" },
  ]) assert.throws(() => pick(p, latest("0.1.23"), null), /needs `(previous|oldest)`/, JSON.stringify(p));
  assert.throws(() => pick({ ...pinned, previous: "0.1.20", oldest: "0.1.21" }, latest("0.1.23"), null), /`oldest` 0\.1\.21 is newer than `previous` 0\.1\.20/);
});

test("newer compares numbers", () => {
  assert.ok(newer("0.1.10", "0.1.9"));
  assert.ok(newer("1.0.0", "0.9.99"));
  assert.ok(!newer("0.1.23", "0.1.23"));
});

test("run as a script: outputs for the workflow; a missing or unreadable file named, a bad pinned file, a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "pick-"));
  try {
    const f = (name, v) => { const p = join(dir, name); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); return p; };
    const script = new URL("../scripts/herdr-core-pick.mjs", import.meta.url).pathname;
    const run = (...args) => execFileSync("node", [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(run(f("p.json", pinned), f("l.json", { version: "0.1.24", generation: 1 }), f("prev.json", { version: "0.1.23" })),
      "herdr_core=0.1.24\nherdr_core_from=0.1.23 0.1.20\nherdr_core_changed=true\n");
    // No previous file: no previous release.
    assert.equal(run(f("p.json", pinned), f("l.json", latest("0.1.23"))), "herdr_core=0.1.23\nherdr_core_from=0.1.22 0.1.20\nherdr_core_changed=true\n");
    const fails = (args, said) => {
      const r = spawnSync("node", [script, ...args], { encoding: "utf8" });
      assert.equal(r.status, 1, args.join(" "));
      assert.equal(r.stdout, "", "no output for the workflow");
      assert.match(r.stderr, said);
    };
    fails([f("p.json", pinned), join(dir, "none.json"), f("prev.json", { version: "0.1.23" })], /latest release isn't known/);
    fails([f("p.json", pinned), f("bad.json", "{"), f("prev.json", { version: "0.1.23" })], /latest release isn't known/);
    fails([f("p.json", pinned), f("l.json", latest("0.1.23")), join(dir, "none.json")], /previous Sheepy release carried isn't known/);
    fails([f("p.json", pinned), f("l.json", latest("0.1.23")), f("bad.json", "{")], /previous Sheepy release carried isn't known/);
    fails([f("p2.json", { version: "0.1.23", generation: 1 }), f("l.json", latest("0.1.23"))], /needs `previous`/);
    // Another generation: a warning annotation, its message escaped.
    const other = spawnSync("node", [script, f("p.json", pinned), f("l.json", latest("0.2.0", 2)), f("prev.json", { version: "0.1.23" })], { encoding: "utf8" });
    assert.equal(other.status, 0);
    assert.match(other.stderr, /^::warning title=herdr-core of another generation::herdr-core 0\.2\.0 speaks protocol generation 2/m);
    // The repo's own pinned file: its release, its generation, and the
    // releases its update is checked from, each one pinned for the scripts.
    const repo = new URL("../src-tauri/herdr-core.json", import.meta.url).pathname;
    const own = JSON.parse(readFileSync(repo, "utf8"));
    assert.deepEqual(Object.keys(own).sort(), ["generation", "oldest", "previous", "version"]);
    assert.match(run(repo, f("l.json", latest("0.1.23"))), /^herdr_core=\d+\.\d+\.\d+\nherdr_core_from=\d+\.\d+\.\d+( \d+\.\d+\.\d+)?\n/);
    const pins = readFileSync(new URL("../scripts/herdr-release.sh", import.meta.url), "utf8");
    for (const v of new Set([own.version, own.previous, own.oldest])) {
      for (const target of ["linux-x86_64", "linux-aarch64", "macos-aarch64", "macos-x86_64"]) assert.ok(pins.includes(`    ${v}/${target}) echo `), `${v} ${target}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
