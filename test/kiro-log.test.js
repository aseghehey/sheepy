// Kiro's session log as a conversation (src/lib/agents/kiro/log.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { idOfLog, toolOf } from "../src/lib/agents/kiro/log.js";
import { logReader } from "../src/lib/logs.js";

let n = 0;
const line = (type, rest = {}, id = `m${++n}`) => ({ id, timestamp: "2026-12-26T10:00:00Z", payload: { type, ...rest } });
const user = (content, rest, id) => line("user", { content, documents: [], images: [], ...rest }, id);
const say = (content, turnId = "T1", id) => line("assistant", { operationType: "Say", content, turnId }, id);
const call = (toolCallId, toolName, args, rest = {}) => line("tool_call", { toolCallId, toolName, args, status: "completed", ...rest });
const result = (toolCallId, content, rest = { success: true }) => line("tool_result", { toolCallId, content, ...rest });
const start = (turnId) => line("turn_start", { turnId });
const end = (turnId, id, stopReason = "end_turn") => line("turn_end", { turnId, stopReason }, id);
function read(...lines) {
  const t = logReader("kiro");
  lines.forEach((l, i) => t.feed(JSON.stringify(l), i * 100));
  return t;
}
const texts = (t) => t.entries.map((e) => [e.kind, e.text ?? e.items.map((i) => `${i.name} ${i.summary}`).join(", ")]);

test("a session is known by its log's folder", () => {
  const id = "sess_00000000-0000-4000-8000-000000000019";
  assert.equal(idOfLog(`/home/me/.kiro/sessions/0123456789abcdef/${id}/messages.jsonl`), id);
  assert.equal(idOfLog(`/home/me/.kiro/sessions/0123456789abcdef/${id}/session.json`), null);
  assert.equal(idOfLog("/srv/shop/messages.jsonl"), null);
});

test("what it says is shown; its thinking, instructions, hooks and credits aren't", () => {
  const t = read(
    line("session_start", { content: "You are Kiro" }), line("agent_note", { content: "note" }), user("Fix the cart"), start("T1"),
    line("steering_inclusion", { documents: ["AGENTS.md"] }), line("ContextualHookInvoked", { name: "lint" }),
    line("assistant", { operationType: "Reasoning", content: "Let me think" }), say("Looking."), say("Fixed."),
    line("usage_summary", { promptTurnSummaries: [] }), line("session_event", { category: "session_pause" }), end("T1"),
    line("some_new_kind", { content: "?" }), { id: "x" },
  );
  assert.deepEqual(texts(t), [["user", "Fix the cart"], ["assistant", "Looking.\n\nFixed."]]);
});

test("its tools go by the names the other agents' have, with what they act on", () => {
  const t = read(user("go"),
    call("a", "execute_bash", { command: "npm test\n", description: "Run the tests" }), call("b", "read_file", { path: "/srv/shop/cart.js", offset: null }),
    call("c", "str_replace", { path: "/srv/shop/lib/tax.js", oldStr: "1", newStr: "2" }), call("d", "grep_search", { query: "total", includePattern: "*.js" }),
    call("e", "list_directory", { path: "/srv/shop/docs" }), call("f", "tool_call", { tool_id: "mcp::github::create_issue", arguments: { title: "Tax" } }),
    call("g", "brand_new", { x: "y" }), call("h", "read_file", null));
  assert.deepEqual(t.entries[1].items.map((i) => [i.name, i.summary]), [["Bash", "Run the tests"], ["Read", "/srv/shop/cart.js"], ["Edit", "/srv/shop/lib/tax.js"],
    ["Grep", "total"], ["LS", "/srv/shop/docs"], ["mcp__github__create_issue", "Tax"], ["brand_new", "y"], ["Read", ""]]);
  assert.equal(t.entries[1].items[0].command, "npm test\n");
  assert.deepEqual(t.places, ["/srv/shop", "/srv/shop/lib", "/srv/shop/docs"], "a file's folder, not the file");
  assert.deepEqual(toolOf("tool_call", { tool_id: "lookup" }), { name: "lookup", input: {} });
  assert.deepEqual(toolOf(undefined, undefined), { name: "tool", input: {} });
});

test("each of Kiro's tools has its card's name", () => {
  const names = { execute_bash: "Bash", read_file: "Read", read_files: "Read", fs_write: "Write", write_file: "Write", fs_append: "Edit", str_replace: "Edit", delete_file: "Delete",
    grep_search: "Grep", file_search: "Glob", list_directory: "LS", web_fetch: "WebFetch", web_search: "WebSearch", load_resource: "Load", invoke_sub_agent: "Agent" };
  for (const [tool, name] of Object.entries(names)) assert.equal(toolOf(tool, {}).name, name, tool);
});

test("a call logged again as it goes on is one call, with its latest result", () => {
  const t = read(user("go"), call("a", "execute_bash", { command: "rm -r build" }, { status: "pending" }),
    line("pending_interaction", { interactionType: "tool_approval", toolCallId: "a", question: "Run it?" }), line("interaction_resolved", { toolCallId: "a", outcome: "selected" }),
    call("a", "execute_bash", { command: "rm -r build" }, { status: "approved" }), result("a", "working…"), result("a", "gone"),
    call("b", "execute_bash", { command: "false" }, { status: "failed" }), result("b", "exit 1", { success: false }));
  assert.deepEqual(t.entries.map((e) => e.kind), ["user", "tools"]);
  assert.deepEqual(t.entries[1].items.map((i) => [i.command, i.result, i.error]), [["rm -r build", "gone", false], ["false", "exit 1", true]]);
});

test("a message sent while it worked shows once, as the person wrote it", () => {
  const steer = "[LIVE STEERING - New message from user]\n\n<user_message id=\"steer-1a\">\nUse the new API\n</user_message>";
  const t = read(user("Fix the cart"), start("T1"), user("Use the new API"),
    user(steer, { _meta: { kiro: { syntheticUserMessageReason: "steering-injection", steeringConsumedIds: ["steer-1a"] } } }),
    user("[JOB NOTIFICATION] ended", { _meta: { kiro: { notification: { job: 1 } } } }), user("", { _meta: { kiro: { steeringClearedIds: ["steer-1a"] } } }),
    say("Done.\n\n[STEERING steer-1a-2b: switched to the new API]"));
  assert.deepEqual(texts(t), [["user", "Fix the cart"], ["user", "Use the new API"], ["assistant", "Done.\n\nswitched to the new API"]]);
});

test("the pictures in a message are shown with it", () => {
  const t = read(user("Like this", { images: [{ data: "aGk=", mimeType: "image/jpeg" }, {}] }), user(undefined, { images: undefined }));
  assert.deepEqual(t.entries.map((e) => [e.text, e.images]), [["Like this", [{ data: "aGk=", ext: "jpg" }]]]);
});

test("how full its context is, as the share Kiro gives", () => {
  assert.equal(read(user("hi")).context, undefined);
  const t = read(line("session_metadata", { key: "contextUsage", value: { usagePercentage: 41.7 } }),
    line("session_metadata", { key: "contextUsage", value: {} }), line("session_metadata", { key: "creditSplit", value: { main: 1, usagePercentage: 9 } }));
  assert.deepEqual(t.context, { percent: 41.7 });
});

test("it's forked through a whole turn, by the id of the turn's last message", () => {
  const t = read(user("one"), start("T1"), say("1"), end("T1", "end1"), user("two"), start("T2"), say("2", "T2"));
  assert.deepEqual(t.forkPoint(1), { at: "end1", draft: null });
  assert.deepEqual(t.forkPoint(2), { at: "end1", draft: "two" });
  assert.equal(t.forkPoint(3), null, "its turn isn't over");
  assert.equal(t.latestPoint(), "end1");
  t.feed(JSON.stringify(end("T2", "end2", "cancelled")));
  assert.deepEqual(t.forkPoint(3), { at: "end2", draft: null });
  assert.deepEqual([t.last().kind, t.last().text], ["note", "Interrupted"]);
  assert.deepEqual(t.ends, { end1: 2, end2: 5 });
});

test("a sub-agent is a call with what it was asked and what it answered", () => {
  const t = read(user("go"), line("sub_agent_start", { subSessionId: "s1", subAgentName: "reviewer", prompt: "Review it", explanation: "Review the change" }),
    line("sub_agent_complete", { subSessionId: "s1", status: "completed", response: "Looks right" }),
    call("c1", "invoke_sub_agent", { name: "reviewer", prompt: "Review it" }), result("c1", "Looks right, one nit"),
    line("sub_agent_start", { subSessionId: "s2", subAgentName: "tester", prompt: "Test it" }), line("sub_agent_complete", { subSessionId: "s2", status: "failed", response: "no" }),
    call("c2", "invoke_sub_agent", { name: "writer", prompt: "Write it" }));
  assert.deepEqual(t.entries[1].items.map((i) => [i.name, i.summary, i.result, i.error]),
    [["Agent", "Review the change", "Looks right, one nit", false], ["Agent", "tester", "no", true], ["Agent", "Write it", null, false]]);
});

test("a long conversation summarized: said once, with its summary, what came before kept", () => {
  const t = read(user("one", {}, "u1"), say("1"), line("tombstone", { kind: "summarization", effectiveFromMessageId: "u1" }),
    line("assistant", { operationType: "Summary", content: " It was about one. " }), say("2"));
  assert.deepEqual(texts(t), [["user", "one"], ["assistant", "1"], ["note", "Conversation compacted"], ["assistant", "2"]]);
  assert.equal(t.entries[2].summary, "It was about one.");
});

test("going back to an earlier message takes it and what came after out of the conversation", () => {
  const t = read(user("one"), start("T1"), say("1"), end("T1", "end1"), user("two", {}, "u2"), start("T2"), say("2", "T2"), end("T2", "end2"),
    line("tombstone", { kind: "checkpoint_revert", effectiveFromMessageId: "nowhere" }));
  assert.equal(t.entries.length, 4, "a message that isn't here changes nothing");
  t.feed(JSON.stringify(line("tombstone", { kind: "checkpoint_revert", effectiveFromMessageId: "u2" })), 900);
  t.feed(JSON.stringify(user("two, but better")), 1000);
  assert.deepEqual(texts(t), [["user", "one"], ["assistant", "1"], ["user", "two, but better"]]);
  assert.equal(t.latestPoint(), "end1");
  assert.deepEqual(t.entries.map((e) => [e.key, e.from]), [["e0", 0], ["e1", 200], ["e2", 1000]], "each entry keeps its key and place");
});

test("going back to a message from before what was read of a long log: none of what was read is left", () => {
  const t = logReader("kiro");
  const feed = (from, ...lines) => lines.forEach((l, i) => t.feed(JSON.stringify(l), from + i));
  feed(5000, user("Then"), start("T7"), say("Done", "T7"), end("T7"), line("tombstone", { kind: "rewind", effectiveFromMessageId: "long-ago" }), user("Again"));
  assert.deepEqual(texts(t), [["user", "Again"]]);
  // Read from its start, a message that isn't there is no reason to drop any.
  const whole = read(user("Hi"), line("tombstone", { kind: "rewind", effectiveFromMessageId: "unknown" }));
  assert.deepEqual(texts(whole), [["user", "Hi"]]);
});

test("two turns with no message of the person's between them are two replies, each forked from its own end", () => {
  const t = read(user("Start the build"), start("T1"), say("Started.", "T1"), end("T1", "e1"),
    user("The build is done", { _meta: { kiro: { notification: {} } } }), start("T2"), say("It passed.", "T2"), end("T2", "e2"));
  assert.deepEqual(texts(t).slice(1), [["assistant", "Started."], ["assistant", "It passed."]]);
  assert.deepEqual([1, 2].map((i) => t.forkPoint(i)?.at), ["e1", "e2"]);
});
