// A session switched to another Claude Code agent, as the window shows it
// (src/lib/handoff.js): its first message, the handoff, is a divider; /agent
// switches; a handoff is never one of the person's queued messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { commandNamed, commandsFor } from "../src/lib/slash.js";
import { handoffOf, handoffStart, isHandoff, switchedText, switchBody, agentLabel, agentCommand } from "../src/lib/handoff.js";
import { logReader } from "../src/lib/logs.js";
import { queuedView } from "../src/lib/queue.js";

const SID = "0412402d-2239-43de-b2a4-2e360538da88";
const marked = (was, to, end = 900) => `<sheepy-handoff from="${SID}" was="${was}" to="${to}" end="${end}">\nYou're taking over…\n\nYou:\nFix the build\n</sheepy-handoff>\nThat's the conversation so far.`;
const line = (d) => ({ line: JSON.stringify(d), at: 0 });
const you = (content, more = {}) => ({ type: "user", sessionId: "n-1", message: { role: "user", content }, ...more });
const said = (text) => ({ type: "assistant", sessionId: "n-1", message: { role: "assistant", content: [{ type: "text", text }] } });

test("a handoff is read from its marker: the old conversation, both agents and where the old log ends", () => {
  assert.deepEqual(handoffOf(marked("reviewer", "oncall")), { from: SID, was: "reviewer", to: "oncall", end: 900 });
  assert.deepEqual(handoffOf(marked("", "")), { from: SID, was: null, to: null, end: 900 }, "Claude Code on its own, both");
  assert.deepEqual(handoffOf(`  ${marked("shop:oncall", "")}`), { from: SID, was: "shop:oncall", to: null, end: 900 });
  // One from before `to` was in it.
  assert.deepEqual(handoffOf(`<sheepy-handoff from="${SID}" was="writer" end="5">\n…`), { from: SID, was: "writer", to: null, end: 5 });
  for (const not of ["Fix the build", `<sheepy-handoff from="../x" was="" to="" end="1">`, `<sheepy-handoff from="${SID}" was="" to="" end="-1">`,
    `quote: ${marked("a", "b")}`, null, undefined, 42]) {
    assert.equal(handoffOf(not), null, String(not).slice(0, 40));
  }
  // A name no agent can have isn't shown as one.
  assert.equal(handoffOf(marked("has space", "--rm")).was, null);
  assert.equal(handoffOf(marked("has space", "--rm")).to, null);
  assert.ok(isHandoff(marked("a", "b")) && !isHandoff("hi"));
});

test("a log that begins with a handoff says so; one that begins otherwise, or from a sub-agent, doesn't", () => {
  const meta = line({ type: "user", isMeta: true, message: { content: "<local-command-caveat>…" } });
  assert.deepEqual(handoffStart([line({ type: "summary" }), meta, line(you(marked("reviewer", "oncall")))]).was, "reviewer");
  assert.deepEqual(handoffStart([line(you([{ type: "text", text: marked("", "oncall") }]))]).to, "oncall", "as a text block too");
  assert.equal(handoffStart([line(you("Fix the build")), line(you(marked("a", "b")))]), null, "only its first message");
  assert.equal(handoffStart([line(said("Hello")), line(you(marked("a", "b")))]), null);
  assert.equal(handoffStart([line(you(marked("a", "b"), { isSidechain: true }))]), null);
  assert.equal(handoffStart([{ line: "{not json" }, line(you(marked("a", "b")))]).was, "a", "a broken line is passed over");
  assert.equal(handoffStart([]), null);
  assert.equal(handoffStart(null), null);
});

test("the divider and the confirm name both agents, or Claude Code on its own", () => {
  assert.equal(switchedText({ was: "reviewer", to: "oncall" }), "Switched to oncall · earlier messages were passed on from reviewer");
  assert.equal(switchedText({ was: null, to: "oncall" }), "Switched to oncall · earlier messages were passed on");
  assert.equal(switchedText({ was: "oncall", to: null }), "Switched to Claude Code on its own · earlier messages were passed on from oncall");
  assert.equal(switchBody("oncall"), "oncall starts a fresh conversation that's given this one so far; this one is kept (Archived).");
  assert.equal(switchBody(null), "Claude Code on its own starts a fresh conversation that's given this one so far; this one is kept (Archived).");
  assert.equal(agentLabel(null), "Claude Code on its own");
});

test("in the chat, a handoff is a divider, not a message of the person's; what follows is as usual", () => {
  const t = logReader("claude");
  for (const d of [you(marked("reviewer", "oncall")), said("I have it."), you("Now the receipts")]) t.feed(JSON.stringify(d), 0);
  assert.deepEqual(t.entries.map((e) => [e.kind, e.text]), [
    ["note", "Switched to oncall · earlier messages were passed on from reviewer"],
    ["assistant", "I have it."],
    ["user", "Now the receipts"],
  ]);
  assert.ok(t.entries[0].handoff);
  assert.deepEqual(t.handoff, { from: SID, was: "reviewer", to: "oncall", end: 900 });
  // Its old conversation's own messages read in front (at offsets below 0) don't change whose it is.
  const both = logReader("claude");
  both.feed(JSON.stringify(you(`<sheepy-handoff from="${"a".repeat(8)}-0000" was="" to="reviewer" end="3">\n…`)), -900);
  both.feed(JSON.stringify(said("Earlier")), -800);
  both.feed(JSON.stringify(you(marked("reviewer", "oncall"))), 0);
  assert.equal(both.handoff.to, "oncall");
  assert.equal(logReader("claude").handoff, null);
});

test("/agent: alone the list, with a name that agent, with none Claude Code on its own", () => {
  assert.deepEqual(agentCommand("/agent"), { open: true });
  assert.deepEqual(agentCommand("  /agent  "), { open: true });
  assert.deepEqual(agentCommand("/agent oncall"), { to: "oncall" });
  assert.deepEqual(agentCommand("/agent shop:oncall "), { to: "shop:oncall" });
  for (const none of ["/agent none", "/agent None", "/agent default", "/agent off"]) assert.deepEqual(agentCommand(none), { to: null }, none);
  assert.deepEqual(agentCommand("/agent two words"), { error: "“two words” isn't an agent's name." });
  assert.deepEqual(agentCommand("/agent ../x"), { error: "“../x” isn't an agent's name." });
  for (const not of ["/agents", "/agentx", "agent oncall", "/model opus", "", null]) assert.equal(agentCommand(not), null, String(not));
});

test("/agent is among a Claude Code chat's commands, once, Sheepy's; not its terminal's, nor Codex's", () => {
  const agent = (list) => list.filter((c) => c.name === "agent");
  assert.deepEqual(agent(commandsFor("claude", { chat: true, said: [{ name: "model" }, { name: "agent", help: "theirs" }] })).map((c) => [c.chat, c.help]),
    [["switch", "Switch to another of Claude Code's agents"]]);
  assert.equal(agent(commandsFor("claude", { chat: true, said: null })).length, 1, "before the helper has said its commands");
  assert.deepEqual(agent(commandsFor("claude")), [], "its terminal has /agents, not /agent");
  assert.deepEqual(agent(commandsFor("codex", { chat: true, said: null })), []);
  assert.equal(commandNamed("claude", "agent").chat, "switch");
});

test("a handoff Sheepy sent is never shown as a queued message", () => {
  const h = marked("reviewer", "oncall");
  assert.deepEqual(queuedView([], [], [h, "also the tests"]).map((v) => v.text), ["also the tests"], "Claude Code's queue");
  assert.deepEqual(queuedView([], [], [], true, [h, "and the docs"]).map((v) => v.text), ["and the docs"], "the helper's");
});
