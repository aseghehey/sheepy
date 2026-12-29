import { test } from "node:test";
import assert from "node:assert/strict";
import { forkBoundary, parentLog, asEarlier } from "../src/lib/forkjoin.js";
import { logReader } from "../src/lib/logs.js";

const L = (d) => ({ line: typeof d === "string" ? d : JSON.stringify(d) });
const B = "7f9ef299-73c1-4fbf-9953-a99535349db0";

test("a fork's log begins with its parent's compaction: that record's id", () => {
  const head = [L({ type: "custom-title", customTitle: "Gouda Heron" }), L({ type: "agent-name" }), L({ type: "mode" }), L("not json"), L("null")];
  assert.equal(forkBoundary([...head, L({ type: "system", subtype: "compact_boundary", uuid: B, logicalParentUuid: "f930" }), L({ type: "user", uuid: "u1" })]), B);
  assert.equal(forkBoundary([...head, L({ type: "user", uuid: "u1" }), L({ type: "system", subtype: "compact_boundary", uuid: B })]), null, "a compaction after the conversation began is the fork's own");
  assert.equal(forkBoundary([L({ type: "assistant" })]), null);
  assert.equal(forkBoundary([L({ type: "system", subtype: "compact_boundary" })]), null, "no id");
  assert.equal(forkBoundary([L({ type: "system", subtype: "compact_boundary", uuid: "--help" })]), null, "an id that reads as an option");
  assert.equal(forkBoundary([]), null);
  assert.equal(forkBoundary(null), null);
  const late = [...Array(60)].map(() => L({ type: "mode" })).concat([L({ type: "system", subtype: "compact_boundary", uuid: B })]);
  assert.equal(forkBoundary(late), null, "only among the first lines");
});

test("the parent's log is beside the fork's", () => {
  assert.equal(parentLog("/h/.claude/projects/-srv-shop/1512402d-2239.jsonl", "0412402d-2239-43de-b2a4-2e360538da88"), "/h/.claude/projects/-srv-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl");
  assert.equal(parentLog("/h/p/1512402d-2239.jsonl", "../../etc/passwd"), null);
  assert.equal(parentLog("/h/p/1512402d-2239.jsonl", "a/b"), null);
  assert.equal(parentLog("/h/p/1512402d-2239.jsonl", "1512402d-2239"), null, "not itself");
  assert.equal(parentLog("/h/p/x.txt", "0412402d-2239"), null);
  assert.equal(parentLog("nofolder.jsonl", "0412402d-2239"), null);
  assert.equal(parentLog(null, "0412402d-2239"), null);
  assert.equal(parentLog("/h/p/1512402d-2239.jsonl", null), null);
});

test("the parent's lines go before the fork's, below 0", () => {
  assert.deepEqual(asEarlier([{ line: "a", at: 0 }, { line: "b", at: 120 }], 500), [{ line: "a", at: -500 }, { line: "b", at: -380 }]);
  assert.deepEqual(asEarlier(null, 5), []);
});

test("the parent's earlier conversation is view only, and isn't the fork's spending", () => {
  const t = logReader("claude");
  const reply = (uuid, id, text, at) => t.feed(JSON.stringify({ type: "assistant", uuid, message: { id, model: "claude-x", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } } }), at);
  const say = (uuid, text, at) => t.feed(JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } }), at);
  say("p1", "Parent's question", -500);
  reply("p2", "m1", "Parent's answer", -400);
  say("p3", "Parent's next", -300);
  assert.equal(t.ownFrom(), 3, "all of it is the parent's");
  t.feed(JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "b1" }), 0);
  say("f1", "Fork's question", 10);
  reply("f2", "m2", "Fork's answer", 20);
  const at = (text) => t.entries.findIndex((e) => e.text === text);
  assert.equal(t.forkPoint(at("Parent's answer")), null);
  assert.equal(t.forkPoint(at("Parent's next")), null);
  assert.equal(t.forkPoint(at("Parent's question")), null);
  assert.deepEqual(t.forkPoint(at("Fork's answer")), { at: "f2", draft: null });
  assert.equal(t.latestPoint(), "f2");
  assert.equal(t.ends.p2, undefined);
  assert.equal(t.ownFrom(), 3, "the compaction note starts the fork's own");
  assert.deepEqual(Object.values(t.tokens).map((m) => m.output), [5], "only the fork's reply counted");
  assert.equal(logReader("claude").ownFrom(), 0);
});
