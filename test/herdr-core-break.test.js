// scripts/herdr-core-break.py: herdr-core made incompatible on purpose,
// for showing the gate stops it. Here in front of a stand-in herdr-core
// that answers as the real one does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../scripts/herdr-core-break.py", import.meta.url).pathname;

function stand_in() {
  const dir = mkdtempSync(join(tmpdir(), "sheepy-break-"));
  const hc = join(dir, "hc");
  writeFileSync(hc, `#!/bin/sh
case $1 in
  get) echo '{"address":"t1","created_ms":5,"state":"live"}' ;;
  send) echo '{"error":{"kind":"blocked","message":"t1 is blocked (auth)","hint":"or --force"}}' >&2; exit 9 ;;
  run) echo '{"address":"t2"}' ;;
  update) echo '{"version":"0.1.23"}' ;;
  cat) cat ;;
esac
`);
  chmodSync(hc, 0o755);
  return { dir, hc };
}

const broken = (kind, dir, hc, args, opts = {}) =>
  spawnSync("python3", ["-I", script, kind, dir, hc, ...args], { encoding: "utf8", ...opts });

test("field: created_ms is renamed in every answer", () => {
  const { dir, hc } = stand_in();
  try {
    const r = broken("field", dir, hc, ["get", "t1", "--json"]);
    assert.equal(r.status, 0);
    assert.deepEqual(JSON.parse(r.stdout), { address: "t1", created_at: 5, state: "live" });
    // The error passes as it is, its code too.
    const e = broken("field", dir, hc, ["send", "t1", "hi"]);
    assert.equal(e.status, 9);
    assert.match(e.stderr, /"kind":"blocked"/);
  } finally { rmSync(dir, { recursive: true }); }
});

test("flag: run --keep is refused, as a flag herdr-core doesn't have; the rest goes", () => {
  const { dir, hc } = stand_in();
  try {
    const r = broken("flag", dir, hc, ["run", "--bg", "--keep", "--", "claude"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unexpected argument '--keep'/);
    // --keep after `--` is the program's own.
    assert.equal(broken("flag", dir, hc, ["run", "--bg", "--", "x", "--keep"]).stdout.trim(), '{"address":"t2"}');
    assert.equal(broken("flag", dir, hc, ["get", "t1", "--json"]).status, 0);
  } finally { rmSync(dir, { recursive: true }); }
});

test("error: herdr-core's error is another shape, its exit code kept; input passes", () => {
  const { dir, hc } = stand_in();
  try {
    const e = broken("error", dir, hc, ["send", "t1", "hi"]);
    assert.equal(e.status, 9);
    assert.deepEqual(JSON.parse(e.stderr), { code: "blocked", text: "t1 is blocked (auth)" });
    assert.equal(broken("error", dir, hc, ["cat"], { input: "piped\n" }).stdout, "piped\n");
    assert.equal(JSON.parse(broken("error", dir, hc, ["get", "t1"]).stdout).created_ms, 5);
  } finally { rmSync(dir, { recursive: true }); }
});

test("slow: every command after update waits until the core is back", () => {
  const { dir, hc } = stand_in();
  const env = { ...process.env, SHEEPY_BREAK_SLOW: "4" };
  try {
    let t = Date.now();
    assert.equal(broken("slow", dir, hc, ["get", "t1"], { env }).status, 0);
    assert.ok(Date.now() - t < 3000, `not before an update: ${Date.now() - t} ms`);
    assert.equal(broken("slow", dir, hc, ["update", "--version", "0.1.23", "--json"], { env }).status, 0);
    assert.ok(existsSync(join(dir, "updated")));
    t = Date.now();
    assert.equal(broken("slow", dir, hc, ["get", "t1"], { env }).status, 0);
    assert.ok(Date.now() - t >= 3500, `waited ${Date.now() - t} ms`);
  } finally { rmSync(dir, { recursive: true }); }
});

test("an unknown break is refused", () => {
  const { dir, hc } = stand_in();
  try {
    const r = broken("rename", dir, hc, ["get", "t1"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no break 'rename'/);
  } finally { rmSync(dir, { recursive: true }); }
});
