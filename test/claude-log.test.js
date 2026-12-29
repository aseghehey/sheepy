// Claude Code's session log as a conversation (src/lib/agents/claude/log.js):
// what's its own. What every agent's log does is in agent-contract.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { idOfLog } from "../src/lib/agents/claude/log.js";
import { logReader } from "../src/lib/logs.js";

const user = (content, more = {}) => ({ type: "user", message: { role: "user", content }, ...more });
const says = (text, { id = "m1", model = "claude-x", usage, ...more } = {}) => ({ type: "assistant", message: { id, model, content: [{ type: "text", text }], usage }, ...more });
const queue = (operation, content) => ({ type: "queue-operation", operation, content });
function read(...lines) {
  const t = logReader("claude");
  lines.forEach((l, i) => t.feed(JSON.stringify(l), i * 100));
  return t;
}
const texts = (t) => t.entries.map((e) => [e.kind, e.text]);
const PICTURE = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "aGk=" } };

test("a session is known by its log's name", () => {
  const id = "0412402d-2239-43de-b2a4-2e360538da88";
  assert.equal(idOfLog(`/home/me/.claude/projects/-srv-shop/${id}.jsonl`), id);
  assert.equal(idOfLog(`${id}.jsonl`), id);
  for (const file of [`/home/me/${id}.json`, "/srv/notes.jsonl"]) assert.equal(idOfLog(file), null, file);
});

test("what a slash command or a shell command prints is shown after it, without colours", () => {
  const t = read(user("<command-name>/cost</command-name>"), user("<local-command-stdout>\u001b[1m$0.12\u001b[0m\n</local-command-stdout>"), user("<local-command-stdout></local-command-stdout>"),
    user("<local-command-caveat>Not for you</local-command-caveat>"), user("<bash-input>ls</bash-input>"), user("<bash-stdout>1\n2\n3\n4\n5\n6\n7</bash-stdout><bash-stderr></bash-stderr>"),
    { type: "system", subtype: "local_command", content: "<command-name>/model</command-name><command-args> opus </command-args>" });
  assert.deepEqual(texts(t), [["user", "/cost"], ["output", "$0.12"], ["user", "! ls"], ["note", "2\n3\n4\n5\n6\n7"], ["user", "/model opus"]]);
});

test("what's in its log for Claude or its own terminal alone isn't shown", () => {
  assert.deepEqual(texts(read(user("for Claude", { isMeta: true }), user("on its screen", { isVisibleInTranscriptOnly: true }), user([{ type: "image" }]), user("mine"))), [["user", "mine"]]);
});

test("stopped by the person: said, not shown as their message", () => {
  assert.deepEqual(texts(read(user("go"), user([{ type: "text", text: "[Request interrupted by user]" }]))), [["user", "go"], ["note", "Interrupted"]]);
});

test("what's queued: sent while it works, taken in order, by name or all at once", () => {
  assert.deepEqual(read(queue("enqueue", "one"), queue("enqueue", "two"), queue("enqueue", "three"), queue("dequeue")).queue, ["two", "three"]);
  assert.deepEqual(read(queue("enqueue", "one"), queue("enqueue", "two"), queue("remove", "two"), queue("noted", "x")).queue, ["one"]);
  assert.deepEqual(read(queue("enqueue", "one"), queue("popAll")).queue, []);
});

test("a message taken into the turn that was running is the person's: only theirs, with its pictures", () => {
  const sent = (prompt, more) => ({ type: "attachment", attachment: { type: "queued_command", prompt, ...more } });
  const t = read(user("go"), sent("and the docs"), sent([{ type: "text", text: "like" }, { type: "text", text: "this" }, PICTURE, { type: "image" }]),
    sent("a job ended", { origin: { kind: "task" } }), sent("ls", { commandMode: "bash" }), sent("theirs", { origin: { kind: "human" }, commandMode: "prompt" }), { type: "attachment", attachment: { type: "file", prompt: "no" } });
  assert.deepEqual(t.entries.map((e) => [e.text, e.images]), [["go", []], ["and the docs", []], ["like\nthis", [{ data: "aGk=", ext: "jpg" }]], ["theirs", []]]);
});

test("its title, model and permission mode are the latest said; an empty name isn't one", () => {
  const t = read({ type: "ai-title", aiTitle: "Cart fix" }, { type: "custom-title", customTitle: "" }, user("go", { permissionMode: "plan" }), says("1", { model: "claude-a" }), user("on", { permissionMode: "default" }), says("2", { id: "m2", model: "claude-b" }), says("API error", { id: "m3", model: "<synthetic>" }), user("x"));
  assert.deepEqual([t.title, t.model, t.mode], ["Cart fix", "claude-b", "default"]);
});

test("how full its context is, by the latest reply; what was spent, each reply once", () => {
  const usage = (input_tokens, read, made, output_tokens) => ({ input_tokens, cache_read_input_tokens: read, cache_creation_input_tokens: made, output_tokens });
  const t = read(says("a", { usage: usage(1, 20, 300, 4000) }), says("b", { usage: usage(1, 20, 300, 4000) }), says("c", { id: "m2", usage: { input_tokens: 5 } }), says("d", { id: "m3", model: "claude-y", usage: { output_tokens: 7, cache_read_input_tokens: 2 } }), says("no", { id: "m4", model: "<synthetic>", usage: usage(9, 9, 9, 9) }));
  assert.deepEqual(t.context, { used: 9, window: null });
  assert.deepEqual(t.tokens, { "claude-x": { input: 326, output: 4000 }, "claude-y": { input: 2, output: 7 } });
});

test("compacted: said once with its summary, and its context is the summary with what every request carries, never more than before", () => {
  const compact = (compactMetadata) => ({ type: "system", subtype: "compact_boundary", compactMetadata });
  const first = says("hi", { usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 60, output_tokens: 900 } });
  const summary = user("It was about the cart.\n\nIf you need specific details from before compaction, read it.<system-reminder>x</system-reminder>", { isCompactSummary: true });
  const command = user("<command-name>/compact</command-name>");
  const t = read(first, command, compact({ preTokens: 1000, postTokens: 50 }), summary, command, user("<local-command-stdout>Compacted (ctrl+o)</local-command-stdout>"));
  assert.deepEqual(texts(t).slice(1), [["user", "/compact"], ["note", "Conversation compacted"]]);
  assert.equal(t.last().summary, "It was about the cart.");
  assert.deepEqual(t.context, { used: 150, window: null });
  assert.equal(read(first, compact({ preTokens: 120, postTokens: 50 })).context.used, 120);
  assert.equal(read(first, compact({})).context.used, 1000, "as it was, when it doesn't say");
  t.feed(JSON.stringify(user("<command-name>/model</command-name>")), 900);
  assert.equal(t.last().text, "/model", "another command after it is shown");
  assert.deepEqual(texts(read(user("<local-command-stdout>Compacted files: 3</local-command-stdout>"))), [["output", "Compacted files: 3"]], "nothing was compacted");
});

const CONTEXT = `## Context Usage

**Model:** claude-x
**Tokens:** 41.5k / 1m (4%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 3.1k | 0.3% |
| Messages | 38k | odd |

### More
| not | this | 1% |`;

test("/context's numbers are a card, in place of the drawing of them, and say the window's size from then on", () => {
  const card = { kind: "card", card: "context", model: "claude-x", used: "41.5k", max: "1m", pct: 4, cats: [{ name: "System prompt", tokens: "3.1k", pct: 0.3 }, { name: "Messages", tokens: "38k", pct: 0 }] };
  const shown = (t) => t.entries.map(({ key, from, to, at, ...e }) => e);
  const drawn = read(user("<command-name>/context</command-name>"), user("<local-command-stdout>▉▉▉ 41.5k</local-command-stdout>"), user(CONTEXT, { isMeta: true }));
  assert.equal(drawn.entries.length, 2);
  assert.deepEqual(shown(drawn)[1], card, "nothing of the drawing is left");
  assert.deepEqual(drawn.context, { used: 41500, window: 1e6 });
  assert.deepEqual(shown(read(user("hi"), user(CONTEXT, { isMeta: true })))[1], card);
  drawn.feed(JSON.stringify(says("ok", { usage: { input_tokens: 5 } })), 900);
  assert.deepEqual(drawn.context, { used: 5, window: 1e6 });
  drawn.feed(JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { postTokens: 3 } }), 1000);
  assert.deepEqual(drawn.context, { used: 8, window: 1e6 }, "compacting doesn't change its size");
  assert.deepEqual(texts(read(user("## Context Usage of my app"))), [["user", "## Context Usage of my app"]], "the person's own words aren't it");
  const none = read(user("## Context Usage\nnot known", { isMeta: true }));
  assert.deepEqual([shown(none), none.context ?? null], [[{ kind: "card", card: "context", model: null, used: undefined, max: undefined, pct: null, cats: [] }], null]);
});

test("a fork goes through a reply that's text alone, not one that calls a tool", () => {
  const calls = { type: "assistant", uuid: "u2", message: { id: "m2", model: "claude-x", content: [{ type: "text", text: "Looking" }, { type: "tool_use", id: "c1", name: "Read", input: {} }] } };
  const t = read(user("go"), says("Hi", { uuid: "u1" }), calls);
  assert.equal(t.latestPoint(), "u1");
  assert.deepEqual(Object.keys(t.ends), ["u1"]);
  assert.equal(read(user("go"), calls).latestPoint(), null);
  assert.equal(read(user("go"), { type: "assistant", uuid: "u3", message: { id: "m3" } }).latestPoint(), null, "a reply with nothing in it");
});
