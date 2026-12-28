// Kiro's session log as a conversation (src/lib/agents/kiro/log.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { idOfLog, toolOf, toolOfV2 } from "../src/lib/agents/kiro/log.js";
import { logReader, whyNot } from "../src/lib/logs.js";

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
  const id = "sess_0412402d-2239-43de-b2a4-2e360538da88";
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

// Kiro's v2 engine's log: ~/.kiro/sessions/cli/<id>.jsonl, a line for each
// message, made up here as the engine writes them.
const V2 = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
const V2_LOG = `/home/me/.kiro/sessions/cli/${V2}.jsonl`;
const v2 = (kind, data) => ({ version: "v1", kind, data: { message_id: `m${++n}`, ...data } });
const asked = (...content) => v2("Prompt", { content: content.map((c) => (typeof c === "string" ? { kind: "text", data: c } : c)), meta: { timestamp: 1798000000 } });
const said = (...content) => v2("AssistantMessage", { content: content.map((c) => (typeof c === "string" ? { kind: "text", data: c } : c)) });
const uses = (toolUseId, name, input) => ({ kind: "toolUse", data: { toolUseId, name, input } });
const gave = (toolUseId, content, status = "success") => ({ kind: "toolResult", data: { toolUseId, content, status } });
const ran = (results, kinds = {}) => v2("ToolResults", { content: results, results: Object.fromEntries(Object.entries(kinds).map(([id, kind]) => [id, { tool: { kind }, result: { Success: {} } }])) });

test("a v2 session is known by its log's name", () => {
  assert.equal(idOfLog(V2_LOG), V2);
  assert.equal(idOfLog(`/home/me/.kiro/sessions/cli/${V2}.json`), null, "its other file");
  assert.equal(idOfLog(`/home/me/.kiro/sessions/cli/${V2}.history`), null);
  assert.equal(idOfLog("/home/me/.kiro/sessions/cli/notes.jsonl"), null, "not a session's");
  assert.equal(idOfLog(`/srv/shop/${V2}.jsonl`), null, "not Kiro's");
});

test("a v2 log: what's said, without what the engine puts around the person's message or its thinking", () => {
  const t = read(
    asked("<context_entry>AGENTS.md: be brief</context_entry>\n<user_message>Fix the cart</user_message>"),
    said({ kind: "thinking", data: { text: "Let me look", signature: "s" } }, "Looking."),
    said("Fixed."), asked("Thanks"), said("Any time."), { version: "v1", kind: "SomethingNew", data: {} }, { version: "v1" },
  );
  assert.deepEqual(texts(t), [["user", "Fix the cart"], ["assistant", "Looking.\n\nFixed."], ["user", "Thanks"], ["assistant", "Any time."]]);
});

test("a v2 log's tools go by the names the other agents' have, with what they did", () => {
  const t = read(asked("go"),
    said(uses("a", "shell", { command: "npm test", __tool_use_purpose: "Run the tests", working_dir: "/srv/shop" }),
      uses("b", "read", { operations: [{ mode: "Line", path: "/srv/shop/cart.js" }] }),
      uses("c", "read", { operations: [{ mode: "Directory", path: "/srv/shop/docs" }] }),
      uses("d", "write", { command: "strReplace", path: "/srv/shop/lib/tax.js", oldStr: "1", newStr: "2" }),
      uses("e", "write", { command: "create", path: "/srv/shop/README.md", content: "# Shop" }),
      uses("f", "glob", { pattern: "**/*.js", path: "/srv/shop" }),
      uses("g", "create_issue", { title: "Tax" }), uses("h", "brand_new", { x: "y" })),
    ran([gave("a", [{ kind: "json", data: { exit_status: "1", stdout: "1 failing", stderr: "oops" } }], "error"),
      gave("b", [{ kind: "text", data: "const cart = [];" }]), gave("g", [{ kind: "json", data: { content: [{ type: "text", text: "#12" }] } }])],
    { a: { BuiltIn: { ExecuteCmd: {} } }, g: { Mcp: { toolName: "create_issue", serverName: "github", params: {} } } }),
    said("Done."));
  const items = t.entries[1].items;
  assert.deepEqual(items.map((i) => [i.name, i.summary]), [["Bash", "Run the tests"], ["Read", "/srv/shop/cart.js"], ["LS", "/srv/shop/docs"],
    ["Edit", "/srv/shop/lib/tax.js"], ["Write", "/srv/shop/README.md"], ["Glob", "/srv/shop"], ["mcp__github__create_issue", "Tax"], ["brand_new", "y"]]);
  assert.equal(items[0].command, "npm test");
  assert.deepEqual([items[0].result, items[0].error], ["1 failing\noops", true], "a failed command, with its output");
  assert.deepEqual([items[1].result, items[1].error], ["const cart = [];", false]);
  assert.equal(items[6].result, "#12", "an MCP tool's answer");
  assert.equal(items[7].result, null, "no result yet");
  assert.deepEqual(texts(t).at(-1), ["assistant", "Done."]);
});

test("each of the v2 engine's tools has its card's name", () => {
  const names = { shell: "Bash", execute_bash: "Bash", read: "Read", fs_read: "Read", write: "Write", fs_write: "Write", glob: "Glob", grep: "Grep",
    web_fetch: "WebFetch", web_search: "WebSearch", use_subagent: "Agent", subagent: "Agent", delegate: "Agent", todo_list: "todo_list", use_aws: "use_aws" };
  for (const [tool, name] of Object.entries(names)) assert.equal(toolOfV2(tool, {}).name, name, tool);
  assert.deepEqual(toolOfV2("write", { command: "insert", path: "/srv/shop/a.js", content: "x" }), { name: "Edit", input: { file_path: "/srv/shop/a.js", old_string: undefined, new_string: "x" } });
  assert.deepEqual(toolOfV2("read", null), { name: "Read", input: {} });
  assert.deepEqual(toolOfV2(undefined, undefined), { name: "tool", input: {} });
});

test("a v2 turn stopped while a tool ran: the call shows, and its result sent with the next message", () => {
  const t = read(asked("go"), said(uses("a", "shell", { command: "sleep 100" })), asked(gave("a", [{ kind: "text", data: "Cancelled" }], "error"), "Never mind"));
  assert.deepEqual(texts(t), [["user", "go"], ["tools", "Bash sleep 100"], ["user", "Never mind"]]);
  assert.deepEqual([t.entries[1].items[0].result, t.entries[1].items[0].error], ["Cancelled", true]);
});

test("a v2 conversation summarized: said once, with its summary", () => {
  const t = read(asked("go"), said("Went."), v2("Compaction", { summary: " We went. ", strategy: "default", messages_snapshot: [] }), asked("And now?"));
  assert.deepEqual(texts(t), [["user", "go"], ["assistant", "Went."], ["note", "Conversation compacted"], ["user", "And now?"]]);
  assert.equal(t.entries[2].summary, "We went.");
});

test("what a v2 session can't do is said, and only of a v2 session's log", () => {
  assert.match(whyNot("kiro", V2_LOG, "fork"), /v2 engine can't fork/);
  assert.match(whyNot("kiro", V2_LOG, "rename"), /v2 engine can't rename/);
  assert.equal(whyNot("kiro", V2_LOG, "resume"), null);
  assert.equal(whyNot("kiro", `/home/me/.kiro/sessions/0123456789abcdef/sess_${V2}/messages.jsonl`, "fork"), null, "a v3 session's");
  assert.equal(whyNot("kiro", null, "fork"), null);
  assert.equal(whyNot("claude", V2_LOG, "fork"), null, "another agent's");
  assert.equal(whyNot("nobody", V2_LOG, "fork"), null);
});
