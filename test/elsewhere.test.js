import { test } from "node:test";
import assert from "node:assert/strict";
import { elsewhere, elsewhereTarget, notYet } from "../src/lib/elsewhere.js";

const found = [
  { agent: "claude", pid: 101, ancestors: [100, 50, 1], cwd: "/w/shop", session: "s1", log: "/l/s1.jsonl", title: "Fix checkout", status: "idle", app: "iTerm" },
  { agent: "claude", pid: 201, ancestors: [200, 60, 1], cwd: "/w/api", session: "s2", log: "/l/s2.jsonl", title: null, status: "busy", app: "VS Code" },
  { agent: "codex", pid: 301, ancestors: [300, 1], cwd: "/w/cli", session: "c3", log: "/c/c3.jsonl", title: null, status: null, app: "tmux" },
  { agent: "claude", pid: 401, ancestors: [400], cwd: "/w/x", session: "s4", log: null, title: "No messages yet", status: "idle", app: null },
];
const sheepy = [{ address: "devdesk/t1", state: "live", foreground: { pid: 300 } }, { address: "t9", state: "live", foreground: { pid: 100 } }];

test("leaves out Sheepy's own sessions (by machine) and ones with nothing to show", () => {
  const onDev = elsewhere(found, "devdesk", sheepy);
  assert.deepEqual(onDev.map((s) => s.pid), [201, 101], "codex 301 is in devdesk/t1; 401 has no log");
  const here = elsewhere(found, null, sheepy);
  assert.deepEqual(here.map((s) => s.pid), [201, 301], "here, pid 100 is Sheepy's t9");
});

test("busy ones first, then by name; labels from the name or the folder", () => {
  const list = elsewhere(found, "vps", []);
  assert.deepEqual(list.map((s) => s.label), ["api", "cli", "Fix checkout"]);
  assert.equal(list[0].busy, true);
  assert.equal(list[0].address, "elsewhere:vps:201");
  assert.equal(elsewhere(found, null, [])[0].address, "elsewhere:local:201");
});

test("one with no title or folder is named by its agent, never its process id", () => {
  const bare = (agent, pid) => ({ agent, pid, ancestors: [1], cwd: "/", session: `x${pid}`, log: `/l/${pid}.jsonl`, title: "", status: "idle", app: null });
  assert.deepEqual(elsewhere([bare("claude", 4242), bare("codex", 4343), bare("kiro", 4444)], null, []).map((s) => s.label).sort(),
    ["Claude Code", "Codex", "Kiro"]);
  assert.equal(elsewhere([bare("other", 4545)], null, [])[0].label, "Session");
});

test("odd answers give nothing rather than breaking", () => {
  assert.deepEqual(elsewhere(null, null, null), []);
  assert.deepEqual(elsewhere([null, { log: "/l" }], null, []), []);
});

test("opening one: a read-only target with what continuing it needs", () => {
  const [s] = elsewhere([found[0]], "vps", []);
  assert.deepEqual(elsewhereTarget(s), {
    kind: "external", address: "elsewhere:vps:101", machine: "vps", pid: 101, file: "/l/s1.jsonl", agent: "claude",
    title: "Fix checkout", app: "iTerm", cwd: "/w/shop", session: "s1", duplicate: false, status: "idle",
  });
});

test("a session moves to the chat only while its agent is idle, as its record says", () => {
  assert.equal(notYet({ status: "idle" }), null);
  assert.equal(notYet({ status: null }), null, "Codex keeps no record: Sheepy checks its log");
  assert.equal(notYet(null), null);
  assert.match(notYet({ status: "gone" }), /isn't running there as it was any more/, "not in the latest look");
  assert.match(notYet({ status: "busy" }), /working there: move it to the chat once it's idle/);
  assert.match(notYet({ status: "waiting" }), /waiting for an answer there: answer it, then move it/);
});

test("a conversation running outside and in Sheepy at once is marked, and listed first", () => {
  const found = [
    { agent: "codex", pid: 10, ancestors: [1], cwd: "/w", session: "c1", log: "/c/1.jsonl", title: null, status: null, app: null },
    { agent: "codex", pid: 20, ancestors: [19, 1], cwd: "/w", session: "c1", log: "/c/1.jsonl", title: null, status: null, app: "herdr" },
    { agent: "claude", pid: 30, ancestors: [1], cwd: "/x", session: "s3", log: "/l/3.jsonl", title: "Other", status: "busy", app: "iTerm" },
  ];
  const list = elsewhere(found, "devdesk", [{ address: "devdesk/t2d", state: "live", foreground: { pid: 19 } }]);
  assert.deepEqual(list.map((s) => [s.pid, s.duplicate]), [[10, true], [30, false]]);
});
