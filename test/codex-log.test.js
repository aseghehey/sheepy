// Codex's session log as a conversation (src/lib/agents/codex/log.js): what's
// its own. What every agent's log does is in agent-contract.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { codexError, idOfLog } from "../src/lib/agents/codex/log.js";
import { logReader } from "../src/lib/logs.js";

const event = (type, more = {}) => ({ type: "event_msg", payload: { type, ...more } });
const item = (type, more = {}) => ({ type: "response_item", payload: { type, ...more } });
const message = (role, ...content) => item("message", { role, content });
const user = (...words) => message("user", ...words.map((text) => ({ type: "input_text", text })));
const says = (text) => message("assistant", { type: "output_text", text });
const turn = (payload) => ({ type: "turn_context", payload });
function read(...lines) {
  const t = logReader("codex");
  lines.forEach((l, i) => t.feed(JSON.stringify(l), i * 100));
  return t;
}
const texts = (t) => t.entries.map((e) => [e.kind, e.text]);

test("a session is known by its log's name", () => {
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  assert.equal(idOfLog(`/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-${id}.jsonl`), id);
  for (const file of [`/home/me/.codex/${id}.jsonl`, "/home/me/rollout-1.jsonl"]) assert.equal(idOfLog(file), null, file);
});

test("the person's words are shown, not what Codex or the desktop app adds to them", () => {
  const t = read(user("# AGENTS.md instructions for /srv/shop"), user("<environment_context>\nx\n</environment_context>"), message("developer", { type: "input_text", text: "Be brief" }),
    user("Fix the cart", " ", "<image name=\"a\">", "</image>", "please"), user("# Files mentioned by the user:\n\n## a.js\n\n## My request:\n Tidy it "), user("# Files mentioned by the user:\n\n## a.js"),
    user("## My request: as I wrote it"), message("user", { type: "input_image", image_url: "https://example.test/a.png" }), message("user"), item("message", { role: "user" }), says("Done."));
  assert.deepEqual(texts(t), [["user", "Fix the cart\nplease"], ["user", "Tidy it"], ["user", "## My request: as I wrote it"], ["assistant", "Done."]]);
});

test("its model, effort and permissions are its latest turn's", () => {
  const t = read(turn({ model: "gpt-a", effort: "low", sandbox_policy: { type: "read-only" } }));
  assert.deepEqual([t.model, t.effort, t.mode], ["gpt-a", "low", "read"]);
  t.feed(JSON.stringify(turn({ collaboration_mode: { settings: { reasoning_effort: "high" } } })), 100);
  assert.deepEqual([t.model, t.effort, t.mode], ["gpt-a", "high", "read"], "what it doesn't say is as it was");
  t.feed(JSON.stringify(turn({ model: "gpt-b" })), 200);
  assert.deepEqual([t.model, t.effort], ["gpt-b", "high"]);
  for (const [payload, mode] of [[{ sandbox_policy: { type: "danger-full-access" } }, "full"], [{ sandbox_policy: { type: "workspace-write" } }, "ask"], [{ sandbox_policy: { type: "workspace-write" }, approvals_reviewer: "auto_review" }, "auto"]])
    assert.equal(read(turn(payload)).mode, mode, mode);
});

test("its running totals: what was spent, how full its context is, its limits", () => {
  const total = { input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 3 };
  const count = event("token_count", { info: { total_token_usage: total, last_token_usage: { total_tokens: 80 }, model_context_window: 1000 }, rate_limits: { primary: { used_percent: 5 } } });
  const t = read(count);
  assert.deepEqual(t.tokens, { codex: { input: 100, output: 23 } });
  assert.deepEqual([t.context, t.limits], [{ used: 80, window: 1000 }, { primary: { used_percent: 5 } }]);
  t.feed(JSON.stringify(event("token_count")), 100);
  assert.deepEqual([t.context, t.limits], [{ used: 80, window: 1000 }, { primary: { used_percent: 5 } }], "one that says nothing changes nothing");
  assert.deepEqual(read(turn({ model: "gpt-a" }), event("token_count", { info: { total_token_usage: {} } })).tokens, { "gpt-a": { input: 0, output: 0 } });
});

test("a turn stopped, failed or compacted says so; news that isn't an error isn't one", () => {
  const t = read(user("go"), event("task_started", { turn_id: "T1" }), event("turn_aborted", { turn_id: "T1" }), { type: "compacted", payload: {} }, event("error", { message: "unexpected status 500 Server Error: Down, request id: r1" }), event("warning", { message: "Slow" }), event("agent_message", { message: "Hi" }));
  assert.deepEqual(texts(t), [["user", "go"], ["note", "Interrupted"], ["note", "Conversation compacted"], ["note", "Down"]]);
  assert.equal(codexError(undefined), "The turn failed");
});

test("each turn that ended can be forked through, by the id its end or its start gives", () => {
  const t = read(event("task_started", { turn_id: "T1" }), user("one"), says("1"), event("task_complete"), event("task_started", { turn_attribution: { turn_id: "T2" } }), user("two"), says("2"), event("turn_aborted", { turn_id: "T2" }), event("task_started", { turn_id: "T3" }), user("three"), says("3"));
  assert.deepEqual(Object.keys(t.ends), ["T1", "T2"]);
  assert.equal(t.latestPoint(), "T2", "the last one still runs");
  assert.deepEqual(t.forkPoint(1), { at: "T1", draft: null });
});

test("its tool calls, by their name or their kind, with their results", () => {
  const t = read(user("go"), item("function_call", { call_id: "a", name: "exec_command", arguments: "{\"cmd\":\"ls\"}" }), item("function_call_output", { call_id: "a", output: "src" }),
    item("custom_tool_call", { call_id: "b", name: "apply_patch", input: "*** Begin Patch" }), item("custom_tool_call_output", { call_id: "b", output: "no", status: "failed" }),
    item("web_search_call", { id: "c", action: { query: "tax" } }), item("reasoning", { summary: [] }));
  assert.deepEqual(t.entries[1].items.map((i) => [i.name, i.result, i.error]), [["exec_command", "src", false], ["apply_patch", "no", true], ["web_search", null, false]]);
  assert.equal(t.entries[1].items[2].summary, "tax");
});
