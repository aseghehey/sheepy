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

test("a session just started in a terminal of Sheepy's is Sheepy's from its first moment, before herdr-core shows what's in front", async () => {
  const { elsewhere } = await import("../src/lib/elsewhere.js");
  const resumed = { agent: "claude", pid: 701, ancestors: [9, 1], cwd: "/w/shop", session: "s7", log: "/l/s7.jsonl", title: "Fix checkout", status: "idle", app: "herdr" };
  // Open in terminal, a resume: herdr-core started the agent (its pid), and
  // hasn't looked at what's in front yet.
  const starting = [{ address: "vps/t4", state: "live", pid: 701, foreground: null }];
  assert.deepEqual(elsewhere([resumed], "vps", starting), []);
  // Under a program the terminal started (a shell running it, the chat's helper).
  const under = [{ address: "vps/t4", state: "live", pid: 9 }];
  assert.deepEqual(elsewhere([resumed], "vps", under), []);
  // Another machine's terminal with that pid, or one that's finished, isn't it.
  assert.equal(elsewhere([resumed], "vps", [{ address: "t4", state: "live", pid: 701 }]).length, 1);
  assert.equal(elsewhere([resumed], "vps", [{ address: "vps/t4", state: "finished", pid: 701 }]).length, 1);
});

test("a process seen in a terminal of Sheepy's stays Sheepy's for that answer once its terminal ends; the next answer says where it runs", async () => {
  const { elsewhere, oursIn } = await import("../src/lib/elsewhere.js");
  const answer = [found[0], found[1]];
  const terminal = [{ address: "t9", state: "live", foreground: { pid: 100 } }];
  const ours = oursIn(answer, null, terminal);
  assert.deepEqual([...ours], [101]);
  assert.deepEqual(elsewhere(answer, null, terminal, ours).map((s) => s.pid), [201]);
  // Move to chat ended t9: herdr-core no longer lists it, the answer still has 101.
  assert.deepEqual(elsewhere(answer, null, [], ours).map((s) => s.pid), [201], "not outside: it ended with its terminal");
  assert.deepEqual([...oursIn(answer, null, [], ours)], [101], "kept for that answer");
  // A new answer that still lists it, under no terminal of Sheepy's: outside.
  const next = [{ ...found[0] }, found[1]];
  assert.deepEqual(elsewhere(next, null, [], oursIn(next, null, [])).map((s) => s.pid).sort(), [101, 201]);
});
