// What the window shows of the session reconciler (src/lib/reconciler.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcilerLines, STALE_MS } from "../src/lib/reconciler.js";

const now = new Date(2026, 11, 22, 12, 0).getTime();

test("nothing when the reconciler doesn't act", () => {
  assert.deepEqual(reconcilerLines(null, now), []);
  assert.deepEqual(reconcilerLines({ acting: false, actions: [{ kind: "resume", state: "running" }] }, now), []);
});

test("an action running, and one waiting after a failure, with when it's tried again", () => {
  const lines = reconcilerLines({ acting: true, beat: { app: "sheepy 0.2.1", pid: 7, beat: now - 1000 }, actions: [
    { kind: "resume", state: "running", machine: "devdesk", session: "shop", attempts: 0 },
    { kind: "move_helper", state: "waiting", machine: "", session: "docs", attempts: 2, error: "it didn't start.", retry_at: new Date(2026, 11, 22, 12, 5).getTime() },
    { kind: "stop", state: "waiting", machine: "vps", session: "api", attempts: 0, error: "16 execs are running already" },
  ] }, now);
  assert.deepEqual(lines.map((l) => [l.text, l.failed]), [
    ["Reopening “shop” on devdesk…", false],
    ["Couldn't move “docs” on this computer: it didn't start. Tried again at 12:05.", true],
    ["Couldn't stop a copy of “api” on vps: 16 execs are running already", false],
  ]);
  assert.equal(new Set(lines.map((l) => l.id)).size, 3);
});

test("a herdr-core update, and a reconciler that stopped answering", () => {
  const lines = reconcilerLines({ acting: true, beat: { app: "sheepy 0.2.1", pid: 7, beat: now - STALE_MS - 1 }, actions: [
    { kind: "core_update", state: "running", machine: "" },
  ] }, now);
  assert.equal(lines.length, 2);
  assert.match(lines[0].text, /process 7\) hasn.t answered since 11:58\.$/);
  assert.equal(lines[0].failed, true);
  assert.equal(lines[1].text, "Updating herdr-core… sessions are left alone until it's done.");
  const waiting = reconcilerLines({ acting: true, actions: [{ kind: "core_update", state: "waiting", machine: "", error: "devdesk: disk full", retry_at: now }] }, now);
  assert.match(waiting[0].text, /^herdr-core isn't up to date everywhere yet: devdesk: disk full \(tried again at 12:00\)$/);
  assert.equal(waiting[0].failed, true);
});
