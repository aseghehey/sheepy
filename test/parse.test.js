import { test } from "node:test";
import assert from "node:assert/strict";
import { logReader } from "../src/lib/logs.js";

const line = (o) => JSON.stringify(o);
const user = (text, extra = {}) => line({ type: "user", message: { role: "user", content: text }, ...extra });
const assistant = (content, extra = {}) => line({ type: "assistant", message: { id: extra.id ?? "m1", model: "claude-x", content, usage: { input_tokens: 10, output_tokens: 5 } } });

function feed(lines) {
  const t = logReader("claude");
  let at = 0;
  for (const l of lines) { t.feed(l, at); at += Buffer.byteLength(l) + 1; }
  return t;
}

test("prompts and replies, with the byte offsets of their lines", () => {
  const lines = [user("hello"), assistant([{ type: "text", text: "Hi!" }]), assistant([{ type: "text", text: "More." }], { id: "m2" })];
  const t = feed(lines);
  assert.deepEqual(t.entries.map((e) => [e.kind, e.text]), [["user", "hello"], ["assistant", "Hi!\n\nMore."]]);
  assert.equal(t.entries[0].from, 0);
  const second = Buffer.byteLength(lines[0]) + 1;
  assert.equal(t.entries[1].from, second);
  assert.ok(t.entries[1].to > t.entries[1].from, "the reply's end moves with its second line");
});

test("entryAt finds the entry a log offset falls in", () => {
  const lines = [user("one"), assistant([{ type: "text", text: "two" }]), user("three")];
  const t = feed(lines);
  const third = Buffer.byteLength(lines[0]) + Buffer.byteLength(lines[1]) + 2;
  assert.equal(t.entryAt(0), 0);
  assert.equal(t.entryAt(third), 2);
  assert.equal(t.entryAt(third + 5), 2);
  assert.equal(t.entryAt(-1), -1);
});

test("a name the person gave wins over the generated title, whatever the order", () => {
  assert.equal(feed([line({ type: "ai-title", aiTitle: "Generated" }), line({ type: "custom-title", customTitle: "Mine" })]).title, "Mine");
  assert.equal(feed([line({ type: "custom-title", customTitle: "Mine" }), line({ type: "ai-title", aiTitle: "Generated" })]).title, "Mine");
  assert.equal(feed([line({ type: "ai-title", aiTitle: "Generated" })]).title, "Generated");
});

test("an AskUserQuestion keeps its questions, and its answer when it comes", () => {
  const questions = [{ header: "Pick", question: "Which?", options: [{ label: "A", description: "first" }, { label: "B", description: "second" }] }];
  const t = feed([assistant([{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions } }])]);
  const item = t.entries[0].items[0];
  assert.deepEqual(item.questions, questions);
  assert.equal(item.result, null);
  t.feed(line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "A" }] } }), 999);
  assert.equal(item.result, "A");
});

test("injected context, reminders and side chains are left out", () => {
  const t = feed([
    user("<system-reminder>noise</system-reminder>"),
    user("real <system-reminder>x</system-reminder>question"),
    user("hidden", { isMeta: true }),
    line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "sub" }] } }),
    user("<task-notification><id>1</id></task-notification>"),
  ]);
  assert.deepEqual(t.entries.map((e) => e.text), ["real question"]);
});

test("broken lines are skipped, not fatal", () => {
  const t = feed(["{not json", "", user("after")]);
  assert.deepEqual(t.entries.map((e) => e.text), ["after"]);
});

test("slash commands show as the person typed them", () => {
  const t = feed([user("<command-name>/model</command-name><command-args>opus</command-args>")]);
  assert.equal(t.entries[0].text, "/model opus");
  assert.equal(t.entries[0].command, true);
});

test("unicode in messages survives", () => {
  const t = feed([user("héllo 😀 世界")]);
  assert.equal(t.entries[0].text, "héllo 😀 世界");
});

test("a sub-agent's own log: its side-chain lines are its conversation", () => {
  const lines = [
    JSON.stringify({ type: "user", isSidechain: true, agentId: "a1", message: { role: "user", content: "Inventory the reviews" } }),
    JSON.stringify({ type: "assistant", isSidechain: true, message: { id: "m1", model: "claude-x", content: [{ type: "text", text: "Found 3." }] } }),
  ];
  const main = logReader("claude");
  const sub = logReader("claude", { sidechain: true });
  lines.forEach((l, i) => { main.feed(l, i); sub.feed(l, i); });
  assert.equal(main.entries.length, 0, "a session's log leaves side chains out");
  assert.deepEqual(sub.entries.map((e) => [e.kind, e.text]), [["user", "Inventory the reviews"], ["assistant", "Found 3."]]);
});

test("a long paste shows as what was pasted, without its wrapper tag", () => {
  const t = logReader("claude");
  t.feed(JSON.stringify({ type: "user", message: { role: "user", content: '\n\n<pasted_content id="0ca9">\nThe doc has been updated.\n</pasted_content id="0ca9">\n\nPlease review' } }), 0);
  const u = t.entries.find((e) => e.kind === "user");
  assert.equal(u.text, "The doc has been updated.\n\n\nPlease review");
  assert.doesNotMatch(u.text, /pasted_content/);
});

import { codexError } from "../src/lib/agents/codex/log.js";
test("a Codex turn that failed shows its error, without the URL and request id", () => {
  const t = logReader("codex");
  const msg = "unexpected status 404 Not Found: The model 'openai.gpt-6.2-sol' does not exist, url: https://example.test/v1/responses, request id: req_abc";
  t.feed(JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: null, error: { message: msg } } }), 0);
  const e = t.entries.at(-1);
  assert.equal(e.kind, "note");
  assert.equal(e.error, true);
  assert.equal(e.text, "The model 'openai.gpt-6.2-sol' does not exist");
  t.feed(JSON.stringify({ type: "event_msg", payload: { type: "stream_error", message: "stream disconnected before completion" } }), 1);
  assert.equal(t.entries.at(-1).text, "stream disconnected before completion");
  // A turn that finished fine adds nothing.
  const n = t.entries.length;
  t.feed(JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } }), 2);
  assert.equal(t.entries.length, n);
  assert.equal(codexError(""), "The turn failed");
});

import { commandOf } from "../src/lib/parse.js";
test("a tool call keeps its whole command, Claude Code's and Codex's, for permission prompts", () => {
  const multi = "cd /srv && \\\n  for f in a b; do echo ${f%%:*}; done";
  const claude = feed([assistant([{ type: "tool_use", id: "tu1", name: "Bash", input: { command: multi, description: "Loop" } }])]);
  const item = claude.entries[0].items[0];
  assert.equal(item.command, multi);
  assert.equal(item.summary, "Loop");

  const codex = logReader("codex");
  const cmd = 'for spec in a:1; do f=${spec%%:*}; echo "$f"; done';
  codex.feed(line({ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd, justification: "Write files" }) } }), 0);
  assert.equal(codex.entries[0].items[0].command, cmd);

  assert.equal(commandOf({ command: ["git", "status"] }), "git status");
  assert.equal(commandOf({ file_path: "/a" }), null);
  assert.equal(commandOf("not json"), null);
  assert.equal(commandOf(null), null);
});

test("the queue doesn't drift: a message taken is out of it, though a dequeue took a stale notification instead", () => {
  const op = (operation, content) => line({ type: "queue-operation", operation, ...(content == null ? {} : { content }) });
  const t = feed([
    op("enqueue", "<task-notification><task-id>old</task-id></task-notification>"), // never recorded as taken
    op("enqueue", "could the bullet points become a narrative paragraph"),
    op("dequeue"), // took the person's message, but says nothing: the stale one goes
    user("could the bullet points become a narrative paragraph"),
    op("enqueue", "Even the scope part"),
    op("remove", "something queued before this log was read"),
  ]);
  assert.deepEqual(t.queue, ["Even the scope part"]);
});

test("an image Claude Code took from a pasted path: the picture, without its [Image #2]", () => {
  const t = feed([
    user([{ type: "text", text: "what's this? [Image #2]" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } }]),
    user([{ type: "text", text: "[Image: source: /Users/me/.sheepy/images/pasted-17.png]" }], { isMeta: true }),
    user([{ type: "text", text: "[Image #3]" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } }]),
    user("the text [Image #4] stays without a picture"),
  ]);
  assert.deepEqual(t.entries.map((e) => [e.text, e.images.length]), [["what's this?", 1], ["", 1], ["the text [Image #4] stays without a picture", 0]]);
});

test("a picture pasted in Codex: shown without its [Image #1] too", () => {
  const t = logReader("codex");
  const sent = (...content) => t.feed(JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content } }));
  const picture = { type: "input_image", image_url: "data:image/png;base64,aGk=" };
  sent({ type: "input_text", text: "[Image #1] what is this?" }, picture);
  sent({ type: "input_text", text: "[Image #1]" }, picture);
  assert.deepEqual(t.entries.map((e) => [e.text, e.images.length]), [["what is this?", 1], ["", 1]]);
});
