// The helper (src-tauri/src/sheepy_agent.py) in a chat with Kiro: the Agent
// Client Protocol it speaks (agents/acp/run.py) and what Kiro adds to it
// (agents/kiro/run.py), against a stand-in shaped as kiro-cli 3.14's own
// answers. As in helper-chat.test.js, nothing here depends on timing.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IN_HERDR, chatWith, pick, without } from "./chat.js";
import { HELPER } from "./python.js";
import { PATIENT, until } from "./patience.js";
import { readEvents } from "../src/lib/helper.js";

const test = (name, fn) => nodeTest(name, { timeout: 5 * PATIENT }, fn);

const SESSION = "sess_00000000-0000-4000-8000-000000000019";
const FORK = "sess_00000000-0000-4000-8000-000000000027";

// `kiro-cli acp`: JSON-RPC, one message a line. It keeps every line it's
// sent, and answers each request from `answers` (method -> { result } or
// { error }), else as Kiro would: a session with its options, an option
// changed. A prompt is answered when its turn ends, which `reactions` say
// (`{ end: reason }`, or `{ end: null, error }`): the first of them a line
// matches ({ on: { dotted path: value }, say: [...] }) says its messages.
// With `holdOpening` it opens a session once <program>.go is there (or quits,
// for <program>.quit); only model `effortOf` has an effort; `first`, what it says before a new one. `whoami` answers with `account`.
const KIRO = `#!/usr/bin/env python3
import json, os, sys, time
base = sys.argv[0]
plan = json.load(open(base + ".plan"))
if sys.argv[1:] == ["--version"]:
    print("kiro-cli 3.14.0")
    sys.exit(0)
if sys.argv[1:] == ["whoami", "--format", "json"]:
    print(plan["whoami"])
    sys.exit(plan["whoamiExit"])
json.dump(sys.argv[1:], open(base + ".args", "w"))
answers, reactions = plan.get("answers", {}), plan.get("reactions", [])
seen = open(base + ".requests", "a")
chosen = {"model": "auto", "effort": "medium"}
prompt = [None]
def out(o): print(json.dumps(dict({"jsonrpc": "2.0"}, **o)), flush=True)
def options():
    return [{"id": "model", "category": "model", "currentValue": chosen["model"]},
            *([{"id": "effort", "category": "thought_level", "currentValue": chosen["effort"], "options": [{"value": x, "name": x} for x in ("low", "medium", "high")]}]
              if plan.get("effortOf") in (None, chosen["model"]) else []),
            {"id": "mode", "category": "mode", "currentValue": "vibe"}]
def at(m, path):
    for key in path.split("."):
        m = m.get(key) if isinstance(m, dict) else None
    return m
def default(method, params):
    if method == "session/load" and "asksFirst" in plan:
        out(plan["asksFirst"])
    while plan.get("holdOpening") and method == "session/load" and not os.path.exists(base + ".go"):
        if os.path.exists(base + ".quit"): sys.exit(3)
        time.sleep(0.02)
    for o in plan.pop("first", []) if method == "session/new" else []:
        out(o)
    if method == "session/load":
        out({"method": "session/update", "params": {"sessionId": params["sessionId"], "update": {"sessionUpdate": "config_option_update", "configOptions": options()}}})
        return {"result": {"_meta": {"title": plan.get("title", "As it was kept")}}}
    if method == "session/fork":
        return {"result": {"sessionId": "${FORK}"}} # and no more: it's to be loaded
    if method == "session/new":
        return {"result": {"sessionId": "${SESSION}", "configOptions": options()}}
    if method == "session/set_config_option":
        chosen[params["configId"]] = params["value"]
    return {"result": {"configOptions": options()}}
for line in sys.stdin:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if m.get("method") == "session/prompt":
        prompt[0] = m["id"]
    elif "id" in m and "method" in m:
        out(dict(answers.get(m["method"]) or default(m["method"], m["params"]), id=m["id"]))
    if reactions and all(at(m, k) == v for k, v in reactions[0]["on"].items()):
        for o in reactions.pop(0)["say"]:
            if "quit" in o:
                sys.exit(3)
            elif "end" in o:
                out(dict({"error": o["error"]} if "error" in o else {"result": {"stopReason": o["end"]}}, id=prompt[0]))
            else:
                out(o)
`;
const chat = chatWith({ kiro: KIRO });

const PROMPT = { on: { method: "session/prompt" } };
const PROMPT_SAYS_NOTHING = { ...PROMPT, say: [] };
const update = (u) => ({ method: "session/update", params: { sessionId: SESSION, update: u } });
const says = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const calls = (toolCallId, more) => update({ sessionUpdate: "tool_call", toolCallId, ...more });
const CHOICES = [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "a", name: "Always allow ls", kind: "allow_always" }, { optionId: "n", name: "No", kind: "reject_once" }];
const permission = (id, toolCallId, options = CHOICES) => ({ id, method: "session/request_permission", params: { sessionId: SESSION, toolCall: { toolCallId }, options } });
const ready = (s) => s.event("the session", (e) => e.t === "ready");
const turns = (s, n) => until(`turn ${n}'s end`, () => s.state()?.turns === n);
const answersTo = (s) => s.requests().filter((r) => !r.method).map((r) => [r.id, r.result]);
const asks = (s, method) => s.requests().filter((r) => r.method === method).map((r) => r.params);
/** Kiro's log of `session` in the chat's home, as it writes it with the first message. */
const writeLog = (s, session = SESSION) => {
  const log = join(s.home, ".kiro/sessions/9f86d081884c7d65", session, "messages.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "{}\n");
  return log;
};

test("a new session: its folder, name, model and effort; its log once it's there; a message with a picture, and its answer", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [says("Look"), says("ing.\n"), calls("c1", { kind: "read", title: "Reading" }), says("It's a "), says("cat."), { end: "end_turn" }] }] },
    { args: ["--name", "Pictures", "--model", "m-2", "--effort", "low"] });
  await ready(s);
  assert.equal(s.state().log, null, "Kiro writes it with the first message");
  const log = writeLog(s);
  await s.event("its log", (e) => e.t === "session" && e.log === log);
  await s.command({ c: "send", text: "What's this?", images: [{ ext: "jpg", data: "aGk=" }] });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  const [start] = asks(s, "initialize");
  assert.equal(start.protocolVersion, 1);
  assert.deepEqual(asks(s, "session/new"), [{ cwd: s.root, mcpServers: [], _meta: { kiro: { settings: { thinking: { enabled: true } } } } }]);
  assert.deepEqual(asks(s, "session/set_config_option"), [{ sessionId: SESSION, configId: "model", value: "m-2" }, { sessionId: SESSION, configId: "effort", value: "low" }]);
  assert.deepEqual(asks(s, "_kiro/session/rename"), [{ sessionId: SESSION, title: "Pictures" }]);
  assert.deepEqual(asks(s, "session/prompt"), [{ sessionId: SESSION, prompt: [{ type: "text", text: "What's this?" }, { type: "image", mimeType: "image/jpeg", data: "aGk=" }] }]);
  assert.deepEqual(pick(s.state(), ["state", "session", "log", "model", "effort", "title", "named", "turns", "reply", "failed", "error"]),
    { state: "exited", session: SESSION, log, model: "m-2", effort: "low", title: "Pictures", named: true, turns: 1, reply: "It's a cat.", failed: null, error: undefined });
});

const PROMPT_TITLED = { ...PROMPT, say: [update({ sessionUpdate: "session_info_update", title: "Kiro's title" }), { end: "end_turn" }] };

test("a saved session: loaded, its history not taken for a reply, its settings its own; and one that isn't there", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ on: { method: "session/load" }, say: [says("Old words"), ] }, PROMPT_TITLED] }, { args: ["--resume", SESSION, "--name", "Mine"] });
  const log = writeLog(s);
  await ready(s);
  assert.equal(s.state().title, "As it was kept");
  assert.equal(s.state().reply, null);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(s.state().title, "Kiro's title");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(asks(s, "session/load"), [{ cwd: s.root, mcpServers: [], sessionId: SESSION }]);
  assert.deepEqual([asks(s, "session/new"), asks(s, "_kiro/session/rename"), asks(s, "session/set_config_option")], [[], [], []]);
  assert.deepEqual(s.events("session"), [{ t: "session", session: SESSION, log }]);
  assert.deepEqual(pick(s.state(), ["session", "log", "model", "effort", "turns", "reply"]), { session: SESSION, log, model: "auto", effort: "medium", turns: 1, reply: null });

  const none = chat(t, "kiro", { answers: { "session/load": { error: { code: -32603, message: "Session not found" } } } }, { args: ["--resume", SESSION] });
  await none.exited;
  assert.deepEqual(pick(none.state(), ["state", "error"]), { state: "exited", error: "Session not found" });
});

for (const [from, args, meta] of [["the whole of it", [], undefined], ["a point in it", ["--fork-at", "m6-turn-end"], { kiro: { messageId: "m6-turn-end" } }]]) {
  test(`a fork of a session, from ${from}: a session of its own, with its own name`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "sheepy-kiro-home-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const parent = join(home, ".kiro/sessions/9f86d081884c7d65", SESSION);
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, "session.json"), JSON.stringify({ modelId: "m-7", effortLevel: "max" }));
    const s = chat(t, "kiro", {}, { home, args: ["--resume", SESSION, "--fork", "1", "--name", "Try again", ...args] });
    await ready(s);
    await until("its parent's settings", () => s.state().effort === "max");
    assert.equal(await s.stop(), 0);
    assert.deepEqual(asks(s, "session/fork"), [{ cwd: s.root, mcpServers: [], sessionId: SESSION, ...(meta && { _meta: meta }) }]);
    assert.deepEqual(asks(s, "session/load"), [{ cwd: s.root, mcpServers: [], sessionId: FORK }]);
    assert.deepEqual(asks(s, "_kiro/session/rename"), [{ sessionId: FORK, title: "Try again" }]);
    assert.deepEqual(pick(s.state(), ["session", "title", "named", "model", "effort"]), { session: FORK, title: "Try again", named: true, model: "m-7", effort: "max" });
  });
}

test("a fork whose session's settings can't be read, given its own model: on that, and Kiro's effort; one Kiro won't fork ends, saying why", async (t) => {
  const s = chat(t, "kiro", { title: "New Session" }, { args: ["--resume", SESSION, "--fork", "1", "--model", "m-2"] });
  await ready(s);
  await until("its model", () => s.state().model === "m-2");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(pick(s.state(), ["title", "effort", "named"]), { title: null, effort: "medium", named: false }, "a title that's no name isn't one");

  const none = chat(t, "kiro", { answers: { "session/fork": { error: { message: "No such message" } } } }, { args: ["--resume", SESSION, "--fork", "1", "--fork-at", "gone"] });
  await none.exited;
  assert.deepEqual(pick(none.state(), ["state", "error"]), { state: "exited", error: "No such message" });
});

test("a tool call it asks about: allowed, always allowed or not, by the choice of that kind; with none of the kind, called off", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [calls("c1", { kind: "execute", title: "Running", rawInput: { command: "ls" } }), permission(1, "c1")] },
    { on: { id: 1 }, say: [update({ sessionUpdate: "tool_call_update", toolCallId: "c2", kind: "edit", rawInput: { path: "/srv/a.js" } }), permission(2, "c2")] },
    { on: { id: 2 }, say: [permission(3, "c3", [CHOICES[0]])] },
    { on: { id: 3 }, say: [permission(4, "c1", [])] },
    { on: { id: 4 }, say: [{ end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  const ask = (id) => s.event(`ask ${id}`, (e) => e.t === "ask" && e.id === id);
  await ask(1);
  await until("the state's question", () => s.state()?.asks.length === 1);
  assert.equal(s.state().state, "waiting");
  await s.command({ c: "answer", id: 1, behavior: "allow" });
  await ask(2);
  await s.command({ c: "answer", id: 2, behavior: "allow", updatedPermissions: [{ option: "a" }] });
  await ask(3);
  await s.command({ c: "answer", id: 3, behavior: "deny" });
  await ask(4);
  await s.command({ c: "answer", id: 4, behavior: "allow" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  const always = [{ option: "a", name: "Always allow ls" }];
  assert.deepEqual(s.events("ask").map(({ id, tool, input, suggestions }) => ({ id, tool, input, suggestions })), [
    { id: 1, tool: "Bash", input: { command: "ls" }, suggestions: always },
    { id: 2, tool: "Edit", input: { file_path: "/srv/a.js" }, suggestions: always },
    { id: 3, tool: "a tool", input: {}, suggestions: [] },
    { id: 4, tool: "Bash", input: { command: "ls" }, suggestions: [] },
  ]);
  const picked = (optionId) => ({ outcome: { outcome: "selected", optionId } });
  const off = { outcome: { outcome: "cancelled" } };
  assert.deepEqual(answersTo(s), [[1, picked("y")], [2, picked("a")], [3, off], [4, off]]);
});

test("don't ask again only where there's one way not to: of several, none is offered or picked; the one offered is picked by its id", async (t) => {
  const several = [CHOICES[0], { optionId: "all", name: "Trust every command", kind: "allow_always" }, { optionId: "ls", name: "Always allow ls", kind: "allow_always" }];
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [permission(1, "c1", several)] },
    { on: { id: 1 }, say: [permission(2, "c1")] },
    { on: { id: 2 }, say: [permission(3, "c1")] },
    { on: { id: 3 }, say: [{ end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  const ask = (id) => s.event(`ask ${id}`, (e) => e.t === "ask" && e.id === id);
  await ask(1);
  await s.command({ c: "answer", id: 1, behavior: "allow", updatedPermissions: [{ option: "ls" }] });
  await ask(2);
  await s.command({ c: "answer", id: 2, behavior: "allow", updatedPermissions: [{ option: "other" }] });
  await ask(3);
  await s.command({ c: "answer", id: 3, behavior: "allow", updatedPermissions: [{ option: "a" }] });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("ask").map((e) => e.suggestions), [[], [{ option: "a", name: "Always allow ls" }], [{ option: "a", name: "Always allow ls" }]]);
  const picked = (optionId) => ({ outcome: { outcome: "selected", optionId } });
  assert.deepEqual(answersTo(s), [[1, picked("y")], [2, picked("y")], [3, picked("a")]], "once, unless it names the one offered");
});

test("told to run anything without asking (--trust): it's never asked, each time allowed once, and started again it still is", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [permission(1, "c1")] }, { on: { id: 1 }, say: [{ end: "end_turn" }] }] },
    { args: ["--trust", "1"], env: { HC_TERMINAL_ID: "t1", OSC7577_TOKEN: "secret" } });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("ask"), []);
  assert.deepEqual(answersTo(s), [[1, { outcome: { outcome: "selected", optionId: "y" } }]]);
  assert.equal(s.state().trust, true);
  // The command herdr-core starts it with if it's lost (OSC 7577), its words in base64.
  const words = [...s.terminal().matchAll(/:argv=([^:]*)/g)].at(-1)[1].split(",").map((w) => Buffer.from(w, "base64").toString());
  assert.deepEqual(words.slice(-2), ["--trust", "1"]);
});

test("Kiro's own question: its options are choices, answered with the one picked, or dismissed", async (t) => {
  const question = (id, more) => ({ id, method: "_kiro/userInput", params: { sessionId: SESSION, ...more } });
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [question(1, { question: "Tea or coffee?", options: [{ title: "Tea", description: "Green" }, { title: "Coffee" }, {}] })] },
    { on: { id: 1 }, say: [question(2, {})] },
    { on: { id: 2 }, say: [{ end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await s.event("ask 1", (e) => e.t === "ask" && e.id === 1);
  await s.command({ c: "answer", id: 1, behavior: "allow", updatedInput: { answers: { "Tea or coffee?": "Tea" } } });
  await s.event("ask 2", (e) => e.t === "ask" && e.id === 2);
  await s.command({ c: "answer", id: 2, behavior: "deny" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.equal(asks(s, "initialize")[0].clientCapabilities._meta.kiro.userInput, true, "it asks this way only of a client that says it can");
  assert.deepEqual(s.events("ask").map(({ tool, input }) => [tool, input]), [
    ["AskUserQuestion", { questions: [{ question: "Tea or coffee?", options: [{ label: "Tea", description: "Green" }, { label: "Coffee", description: "" }] }] }],
    ["AskUserQuestion", { questions: [{ question: "Kiro is asking", options: [] }] }],
  ]);
  assert.deepEqual(answersTo(s), [[1, { action: "answered", answer: "Tea" }], [2, { action: "dismissed" }]]);
});

test("sent while it works: it waits its turn; stopped: its questions are called off and the next one goes", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [permission(1, "c1"), { id: 2, method: "_kiro/userInput", params: { question: "Which?" } }] },
    { on: { method: "session/cancel" }, say: [{ end: "cancelled" }] },
    { on: { method: "session/prompt" }, say: [says("Second."), { end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "interrupt" }); // nothing runs: nothing to stop
  await s.command({ c: "send", text: "one" });
  await until("both questions", () => s.state()?.asks.length === 2);
  await s.command({ c: "send", text: "two" });
  await until("the one waiting", () => s.state()?.queued === 1);
  await s.command({ c: "interrupt" });
  await turns(s, 2);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("queue").map((e) => e.texts), [["two"], []]);
  assert.deepEqual(asks(s, "session/cancel"), [{ sessionId: SESSION }]);
  assert.deepEqual(asks(s, "session/prompt").map((p) => p.prompt[0].text), ["one", "two"]);
  // By the Stop or by the turn's end, whichever is first: in either order.
  assert.deepEqual(answersTo(s).sort(([a], [b]) => a - b), [[1, { outcome: { outcome: "cancelled" } }], [2, { action: "dismissed" }]]);
  assert.deepEqual(pick(s.state(), ["asks", "queued", "reply", "stopped"]), { asks: [], queued: 0, reply: "Second.", stopped: false });
});

test("an effort asked for with a model that has one, where the first model has none: set once it's on that model; gone with it", async (t) => {
  const s = chat(t, "kiro", { effortOf: "m-2" }, { args: ["--model", "m-2", "--effort", "low"] });
  await ready(s);
  assert.deepEqual(pick(s.state(), ["model", "effort"]), { model: "m-2", effort: "low" });
  await s.command({ c: "model", model: "auto" });
  await until("its model", () => s.state()?.model === "auto");
  await until("no effort", () => s.state()?.effort === null);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(asks(s, "session/set_config_option").map((p) => p.value), ["m-2", "low", "auto"]);
  assert.deepEqual(s.events("error"), []);
});

test("a turn cut short by a limit says so; a failure says what Kiro adds to it", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [{ end: "max_tokens" }] },
    { ...PROMPT, say: [{ end: "max_turn_requests" }] },
    { ...PROMPT, say: [{ end: null, error: { message: "Internal error", data: { details: "The service is busy" } } }] },
    { ...PROMPT, say: [{ end: null, error: { message: "Internal error", data: "No credits" } }] },
    { ...PROMPT, say: [{ end: null, error: "odd" }] },
  ] });
  await ready(s);
  for (let n = 1; n <= 5; n++) {
    await s.command({ c: "send", text: "go" });
    await turns(s, n);
  }
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error").map((e) => e.text), ["Kiro stopped: its answer reached the longest it can be", "Kiro stopped: it reached the most steps one turn may take",
    "Internal error: The service is busy", "Internal error: No credits", "odd"]);
});

test("told to run anything, but given no choice that allows it: the person is asked", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [permission(1, "c1", [CHOICES[2]])] }, { on: { id: 1 }, say: [{ end: "end_turn" }] }] }, { args: ["--trust", "1"] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await s.event("ask", (e) => e.t === "ask");
  await s.command({ c: "answer", id: 1, behavior: "deny" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
});

test("asked while it opens: it's waiting once it's open, not idle; a command that can't be done then says so, and the next is done", async (t) => {
  const s = chat(t, "kiro", { holdOpening: true, reactions: [{ ...PROMPT, say: [says("Fine."), { end: "end_turn" }] }] }, { args: ["--resume", SESSION] });
  await s.request("the session asked for", (r) => r.method === "session/load");
  await s.command({ c: "send", text: "one", images: ["not a picture"] });
  await s.command({ c: "send", text: "two" });
  writeFileSync(s.program + ".go", "");
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.equal(s.state().reply, "Fine.");
  assert.match(s.events("error")[0].text, /^couldn't do that: /);

  const asking = chat(t, "kiro", { first: [permission(1, "c1")] });
  await ready(asking);
  assert.equal(asking.state().state, "waiting");
  assert.equal(await asking.stop(), 0);
});

for (const trust of [false, true]) {
  test(`asked after Stop${trust ? ", though told to run anything" : ""}: it isn't allowed, nor put to the person; nor is Kiro's own question`, async (t) => {
    const s = chat(t, "kiro", { reactions: [
      PROMPT_SAYS_NOTHING,
      { on: { method: "session/cancel" }, say: [permission(1, "c1"), { id: 2, method: "_kiro/userInput", params: { question: "Which?" } }] },
      { on: { id: 2 }, say: [{ end: "cancelled" }] },
    ] }, { args: trust ? ["--trust", "1"] : [] });
    await ready(s);
    await s.command({ c: "send", text: "go" });
    await until("the turn", () => s.state()?.state === "working");
    await s.command({ c: "interrupt" });
    await turns(s, 1);
    assert.equal(await s.stop(), 0);
    assert.deepEqual(answersTo(s), [[1, { outcome: { outcome: "cancelled" } }], [2, { action: "dismissed" }]]);
    assert.deepEqual(s.events("ask"), []);
    assert.deepEqual(pick(s.state(), ["asks", "stopped"]), { asks: [], stopped: true });
  });
}

test("done while it opens: each is done once it's open, in order, after the model asked for; a Stop ends the message before it", async (t) => {
  const s = chat(t, "kiro", { holdOpening: true, reactions: [
    PROMPT_SAYS_NOTHING,
    { on: { method: "session/cancel" }, say: [{ end: "cancelled" }] },
    { ...PROMPT, say: [says("Second."), { end: "end_turn" }] },
  ] }, { args: ["--resume", SESSION, "--model", "m-2"] });
  await s.request("the session asked for", (r) => r.method === "session/load");
  await s.command({ c: "effort", effort: "high" });
  await s.command({ c: "rename", name: "Mine" });
  await s.command({ c: "send", text: "one" });
  await s.command({ c: "interrupt" });
  await s.command({ c: "send", text: "two" });
  assert.deepEqual(s.requests().map((r) => r.method), ["initialize", "session/load"]);
  writeFileSync(s.program + ".go", "");
  await turns(s, 2);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.requests().slice(2).map((r) => [r.method, r.params.sessionId, r.params.value ?? r.params.title ?? r.params.prompt?.[0].text]), [
    ["session/set_config_option", SESSION, "m-2"], ["session/set_config_option", SESSION, "high"], ["_kiro/session/rename", SESSION, "Mine"],
    ["session/prompt", SESSION, "one"], ["session/cancel", SESSION, undefined], ["session/prompt", SESSION, "two"],
  ]);
  assert.deepEqual(pick(s.state(), ["title", "named", "reply", "stopped"]), { title: "Mine", named: true, reply: "Second.", stopped: false });
});

test("what waited when it ended is said, so it isn't lost: sent as it opened, or while it worked", async (t) => {
  const opening = chat(t, "kiro", { holdOpening: true }, { args: ["--resume", SESSION] });
  await opening.request("the session asked for", (r) => r.method === "session/load");
  await opening.command({ c: "send", text: "one" });
  writeFileSync(opening.program + ".quit", "");
  await opening.exited;
  assert.deepEqual(opening.events("error").at(-1).text, "Kiro ended before this was sent: one");

  const working = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [update({ sessionUpdate: "session_info_update", title: "Begun" })] }] });
  await ready(working);
  for (const text of ["one", "two", "three"]) await working.command({ c: "send", text });
  await until("two waiting, the first begun", () => working.state()?.queued === 2 && working.state().title === "Begun");
  assert.equal(await working.stop(), 0);
  assert.deepEqual(working.events("error").map((e) => e.text), ["Kiro ended before these were sent: two; three"]);
});

test("Kiro fails a turn and quits: the message handed to it then is said too, as it never got to it", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    PROMPT_SAYS_NOTHING,
    { on: { method: "session/set_config_option" }, say: [{ end: null, error: { message: "Out of memory" } }, { quit: true }] },
  ] });
  await ready(s);
  for (const text of ["one", "two", "three"]) await s.command({ c: "send", text });
  await until("two waiting", () => s.state()?.queued === 2);
  await s.command({ c: "effort", effort: "low" });
  await s.exited;
  assert.equal(s.events("error").at(-1).text, "Kiro ended before these were sent: two; three");
});

test("stopped, and Kiro takes a while to: what waits is said once, not again", async (t) => {
  const s = chat(t, "kiro", { reactions: [PROMPT_SAYS_NOTHING, { on: { method: "session/set_config_option" }, say: [{ end: "cancelled" }] }, { ...PROMPT, say: [{ end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "send", text: "one" });
  await s.command({ c: "send", text: "two" });
  await until("the one waiting", () => s.state()?.queued === 1);
  await s.command({ c: "interrupt" });
  await s.request("the Stop", (r) => r.method === "session/cancel");
  await s.command({ c: "effort", effort: "low" });
  await turns(s, 2);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("queue").map((e) => e.texts), [["two"], []]);
});

test("a question it asks before it opens is answered at once: it may wait for that", async (t) => {
  const s = chat(t, "kiro", { holdOpening: true, asksFirst: permission(1, "c1") }, { args: ["--resume", SESSION] });
  await s.event("ask", (e) => e.t === "ask");
  await s.command({ c: "answer", id: 1, behavior: "allow" });
  await s.event("its answer", (e) => e.t === "asked");
  writeFileSync(s.program + ".go", "");
  await ready(s);
  assert.equal(await s.stop(), 0);
  const order = s.events("asked", "ready").map((e) => e.t);
  assert.deepEqual(order, ["asked", "ready"]);
});

test("a turn that fails with a message waiting: why is said after the next one starts, so it's still shown", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    PROMPT_SAYS_NOTHING,
    { on: { method: "session/set_config_option" }, say: [{ end: null, error: { message: "Out of credits" } }] },
    { ...PROMPT, say: [says("Fine."), { end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "one" });
  await s.command({ c: "send", text: "two" });
  await until("the one waiting", () => s.state()?.queued === 1);
  await s.command({ c: "effort", effort: "low" });
  await turns(s, 2);
  assert.equal(await s.stop(), 0);
  assert.equal(readEvents(null, s.events()).error, "Out of credits");
});

test("a message it can't read is passed over, and what comes after is still read", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [update({ sessionUpdate: "agent_message_chunk", content: "not an object" }), says("Fine."), { end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.equal(s.state().reply, "Fine.");
  assert.match(s.events("notice")[0].text, /^couldn't take what it said: /);
});

test("only the once-choice answers for once: with none, allowing or denying for good isn't picked for the person", async (t) => {
  const forGood = [{ optionId: "a", name: "Always", kind: "allow_always" }, { optionId: "x", name: "Never", kind: "reject_always" }];
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [permission(1, "c1", forGood)] },
    { on: { id: 1 }, say: [permission(2, "c1", forGood)] },
    { on: { id: 2 }, say: [{ end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  for (const [id, behavior] of [[1, "allow"], [2, "deny"]]) {
    await s.event(`ask ${id}`, (e) => e.t === "ask" && e.id === id);
    await s.command({ c: "answer", id, behavior });
  }
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  const off = { outcome: { outcome: "cancelled" } };
  assert.deepEqual(answersTo(s), [[1, off], [2, off]]);
});

test("commands it says before it answers with the new session are its own", async (t) => {
  const s = chat(t, "kiro", { first: [update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] })] });
  await ready(s);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("commands").map((e) => e.commands.map((c) => c.name)), [["compact"]]);
});

test("a turn that fails or is refused says why, and the session goes on; a question it left open goes with it", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [permission(1, "c1"), { end: null, error: { code: -32000, message: "This session is open elsewhere" } }] },
    { ...PROMPT, say: [{ end: "refusal" }] },
    { ...PROMPT, say: [says("Fine."), { end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "one" });
  await turns(s, 1);
  assert.equal(s.state().failed.text, "This session is open elsewhere");
  assert.deepEqual(s.state().asks, []);
  await s.command({ c: "send", text: "two" });
  await turns(s, 2);
  assert.equal(s.state().failed.text, "Kiro wouldn't answer that");
  await s.command({ c: "send", text: "three" });
  await turns(s, 3);
  assert.equal(s.state().failed, null);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error").map((e) => e.text), ["This session is open elsewhere", "Kiro wouldn't answer that"]);
});

test("changed in the chat: its model, effort and name; its commands and MCP servers, said when they change", async (t) => {
  const commands = update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "/compact", description: "Compact it", input: { hint: "[note]" } }, { name: "usage" }, {}] });
  const mcp = (status, tools) => ({ method: "_kiro/mcp/status", params: { servers: [{ name: "github", status, tools }, {}] } });
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [commands, commands, mcp("connecting"), mcp("connecting"), mcp("connected", [{}, {}]), update({ sessionUpdate: "plan" }),
    update({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", currentValue: "m-9" }] }),
    { method: "session/update", params: { sessionId: "sess_another", update: { sessionUpdate: "agent_message_chunk", content: { text: "Not its" } } } }, { end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "effort", effort: "high" });
  await until("its effort", () => s.state()?.effort === "high");
  await s.command({ c: "rename", name: "  " });
  await s.command({ c: "rename", name: " Checkout " });
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(s.state().model, "m-9", "as Kiro says it");
  await s.command({ c: "model", model: "m-2" });
  await until("its model", () => s.state()?.model === "m-2");
  await s.command({ c: "mcp" });
  assert.equal(await s.stop(), 0);
  assert.deepEqual(asks(s, "_kiro/session/rename"), [{ sessionId: SESSION, title: "Checkout" }]);
  assert.deepEqual(pick(s.state(), ["title", "named", "reply"]), { title: "Checkout", named: true, reply: null });
  assert.deepEqual(s.events("commands").map((e) => e.commands), [[{ name: "compact", help: "Compact it", args: "[note]" }, { name: "usage", help: "", args: null }]]);
  const server = (status, tools) => [{ name: "github", status, scope: null, tools, error: null }];
  assert.deepEqual(s.events("mcp").map((e) => e.servers), [server("starting", 0), server("connected", 2), server("connected", 2)]);
});

test("an effort where its model has none is no error, and isn't asked for; a model it won't take says why", async (t) => {
  const s = chat(t, "kiro", { answers: { "session/new": { result: { sessionId: SESSION, configOptions: [{ id: "model", currentValue: "auto" }] } }, "session/set_config_option": { error: { message: "No such model" } } } });
  await ready(s);
  await s.command({ c: "effort", effort: "high" });
  await s.command({ c: "model", model: "m-0" });
  await s.event("why not", (e) => e.t === "error" && e.text === "No such model");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error").map((e) => e.text), ["No such model"]);
  assert.deepEqual(s.events("notice").map((e) => e.text), ["Kiro's model has no effort setting: effort high isn't used"]);
  assert.deepEqual(asks(s, "session/set_config_option").map((p) => p.configId), ["model"], "no effort asked for");
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "auto", effort: null, efforts: [] });
});

for (const [what, whoami, whoamiExit, signin, ends] of [
  ["signed in", '{"account":"me"}', 0, "yes", null],
  ["not signed in", '{"account":null}', 1, "no", /signed in.*kiro-cli login/],
  ["one that can't say", "oops", 1, "unknown", null],
  ["one that says something else", "[]", 1, "unknown", null],
]) {
  test(`held until the session it moves from has ended: ${what}`, async (t) => {
    const s = chat(t, "kiro", { whoami, whoamiExit }, { args: ["--resume", SESSION, "--hold", "1"] });
    if (ends) {
      await s.exited;
      assert.match(s.state().error, ends);
      return;
    }
    await until("it's held", () => s.state()?.held === true);
    assert.equal(s.state().signin, signin);
    assert.deepEqual(s.requests(), [], "nothing of the session is touched");
    await s.command({ c: "begin" });
    await ready(s);
    assert.equal(await s.stop(), 0);
    assert.equal(s.state().session, SESSION);
  });
}

test("a Kiro that ends a stopped turn only once its questions are answered: the Stop answers them", async (t) => {
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [permission(1, "c1")] },
    { on: { method: "session/cancel" }, say: [] },
    { on: { id: 1 }, say: [{ end: "cancelled" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await s.event("ask", (e) => e.t === "ask");
  await s.command({ c: "interrupt" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(answersTo(s), [[1, { outcome: { outcome: "cancelled" } }]]);
});

test("a question answered: it's working again until its turn ends", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [permission(1, "c1")] }, { on: { method: "session/set_config_option" }, say: [{ end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await until("it's waiting", () => s.state()?.state === "waiting");
  await s.command({ c: "answer", id: 1, behavior: "allow" });
  await s.event("its answer", (e) => e.t === "asked");
  await until("it's no longer waiting", () => s.state()?.state !== "waiting");
  assert.equal(s.state().state, "working");
  await s.command({ c: "effort", effort: "low" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
});

test("a model it won't start on: it says why, and the session goes on with its own", async (t) => {
  const s = chat(t, "kiro", { answers: { "session/set_config_option": { error: { message: "No such model" } } }, reactions: [{ ...PROMPT, say: [says("Fine."), { end: "end_turn" }] }] }, { args: ["--model", "m-0"] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error").map((e) => e.text), ["No such model"]);
  assert.deepEqual(pick(s.state(), ["model", "reply"]), { model: "auto", reply: "Fine." });
});

test("an effort chosen for a new session whose model has none: dropped quietly as it opens, and none is shown", async (t) => {
  const s = chat(t, "kiro", { effortOf: "m-2" }, { args: ["--effort", "low"] });
  await ready(s);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error"), [], "no error");
  assert.deepEqual(asks(s, "session/set_config_option"), [], "nothing asked of Kiro");
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts", "error"]), { model: "auto", effort: null, efforts: [], error: undefined });
});

test("the same with a model chosen too that has none: the model is set, the effort dropped", async (t) => {
  const s = chat(t, "kiro", { effortOf: "m-2" }, { args: ["--model", "m-5", "--effort", "high"] });
  await ready(s);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error"), []);
  assert.deepEqual(asks(s, "session/set_config_option").map((p) => [p.configId, p.value]), [["model", "m-5"]]);
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "m-5", effort: null, efforts: [] });
});

test("mid-conversation: the efforts its model takes are said; changed on a model with one, none on a model without, and back", async (t) => {
  const s = chat(t, "kiro", { effortOf: "m-2", reactions: [{ ...PROMPT, say: [says("Done."), { end: "end_turn" }] }] });
  await ready(s);
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "auto", effort: null, efforts: [] }, "its first model has none");
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  await s.command({ c: "model", model: "m-2" });
  await until("its efforts", () => s.state()?.efforts?.length === 3);
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "m-2", effort: "medium", efforts: ["low", "medium", "high"] });
  await s.command({ c: "effort", effort: "high" });
  await until("its effort", () => s.state()?.effort === "high");
  await s.command({ c: "model", model: "auto" });
  await until("no efforts", () => s.state()?.efforts?.length === 0);
  await s.command({ c: "effort", effort: "low" });
  await s.event("dropped", (e) => e.t === "notice" && /no effort setting/.test(e.text));
  assert.equal(await s.stop(), 0);
  assert.deepEqual(asks(s, "session/set_config_option").map((p) => [p.configId, p.value]), [["model", "m-2"], ["effort", "high"], ["model", "auto"]]);
  assert.deepEqual(s.events("error"), []);
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "auto", effort: null, efforts: [] });
});

test("a fork of a session whose effort its model no longer has: nothing to say of it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sheepy-kiro-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const parent = join(home, ".kiro/sessions/9f86d081884c7d65", SESSION);
  mkdirSync(parent, { recursive: true });
  writeFileSync(join(parent, "session.json"), JSON.stringify({ modelId: "m-7", effortLevel: "max" }));
  const s = chat(t, "kiro", { effortOf: "m-2" }, { home, args: ["--resume", SESSION, "--fork", "1"] });
  await ready(s);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(asks(s, "session/set_config_option").map((p) => p.value), ["m-7"]);
  assert.deepEqual(s.events("error"), []);
});

test("its log is found however long after it opened it's written", async (t) => {
  const s = chat(t, "kiro", {});
  await ready(s);
  // Longer than it goes between two looks (LOG_LOOK_SECS): the first found nothing.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const log = writeLog(s);
  await s.event("its log", (e) => e.t === "session" && e.log === log);
  assert.equal(await s.stop(), 0);
  assert.equal(s.state().log, log);
});

test("the first message names a session with no title; pictures are sent as what they are", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [{ end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "send", text: "Fix the cart", images: [{ ext: "webp", data: "YQ==" }, { data: "Yg==" }] });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(pick(s.state(), ["title", "named"]), { title: "Fix the cart", named: false });
  assert.deepEqual(asks(s, "session/prompt")[0].prompt.slice(1), [{ type: "image", mimeType: "image/webp", data: "YQ==" }, { type: "image", mimeType: "image/png", data: "Yg==" }]);
});

test("a question about a tool call it hasn't told of says what it is itself; what it leaves empty is as it told", async (t) => {
  const about = (id, toolCall) => ({ id, method: "session/request_permission", params: { sessionId: SESSION, toolCall, options: CHOICES } });
  const s = chat(t, "kiro", { reactions: [
    { ...PROMPT, say: [about(1, { toolCallId: "new", kind: "execute", rawInput: { command: "make" } }),
      calls("c1", { kind: "edit", rawInput: { path: "/srv/a.js" } }), calls("c1", { kind: null, rawInput: null }), about(2, { toolCallId: "c1", kind: null, rawInput: null }), about(3, { toolCallId: "other", title: "Deploy" }),
      about(4, { toolCallId: "bare", kind: "execute", title: "rm -rf build" }), about(5, { toolCallId: "none", kind: "execute" }),
      // A title that's a card's name is still only a title; an untitled command with no `command` is shown whole.
      about(6, { toolCallId: "plan", kind: "other", title: "ExitPlanMode", rawInput: { plan: "Ship it", then: "rm -rf ~" } }),
      about(7, { toolCallId: "named", kind: "think", title: "Bash" }), about(8, { toolCallId: "cmd", kind: "execute", rawInput: { cmd: "rm -rf ~" } }), { end: "end_turn" }] },
  ] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("ask").map(({ tool, input, plain }) => [tool, input, plain ?? false]), [["Bash", { command: "make" }, false], ["Edit", { file_path: "/srv/a.js" }, false], ["Deploy", {}, true],
    ["rm -rf build", {}, true], ["execute", {}, true], ["ExitPlanMode", { plan: "Ship it", then: "rm -rf ~" }, true], ["Bash", {}, true], ["execute", { cmd: "rm -rf ~" }, true]],
    "a card only where its input has what the card shows; else plain, by its title or kind, with its whole input");
  assert.deepEqual(s.events("asked").map(({ id, cancelled }) => [id, cancelled]), [1, 2, 3, 4, 5, 6, 7, 8].map((id) => [id, true]), "left open by the turn: off the screen with it");
});

test("Kiro's own question answered with nothing picked is dismissed", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [{ id: 1, method: "_kiro/userInput", params: { question: "Which?" } }] }, { on: { id: 1 }, say: [{ end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await s.event("ask", (e) => e.t === "ask");
  await s.command({ c: "answer", id: 1, behavior: "allow", updatedInput: { answers: {} } });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(answersTo(s), [[1, { action: "dismissed" }]]);
});

test("an MCP server that failed says why; one whose state isn't known says what Kiro does, or that", async (t) => {
  const s = chat(t, "kiro", { reactions: [{ ...PROMPT, say: [{ method: "_kiro/mcp/status", params: { servers: [{ name: "db", status: "failed", error: "refused" }, { name: "docs", status: "paused" }, { name: "web" }] } }, { end: "end_turn" }] }] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("mcp")[0].servers.map(({ name, status, error }) => [name, status, error]), [["db", "failed", "refused"], ["docs", "paused", null], ["web", "unknown", null]]);
});

test("an error that says nothing still says what was refused; one that says more in its data's message, that too", async (t) => {
  const none = chat(t, "kiro", { answers: { "session/load": { error: { code: -32603 } } } }, { args: ["--resume", SESSION] });
  await none.exited;
  assert.equal(none.state().error, "Kiro refused session");
  const more = chat(t, "kiro", { answers: { "session/load": { error: { message: "Internal error", data: { message: "The disk is full" } } } } }, { args: ["--resume", SESSION] });
  await more.exited;
  assert.equal(more.state().error, "Internal error: The disk is full");
});

test("Kiro quits as it opens: the messages sent are said, a picture too, the other things done aren't", async (t) => {
  const s = chat(t, "kiro", { holdOpening: true }, { args: ["--resume", SESSION] });
  await s.request("the session asked for", (r) => r.method === "session/load");
  await s.command({ c: "effort", effort: "low" });
  await s.command({ c: "send", text: "one" });
  await s.command({ c: "send", text: "", images: [{ ext: "png", data: "YQ==" }] });
  writeFileSync(s.program + ".quit", "");
  await s.exited;
  assert.equal(s.events("error").at(-1).text, "Kiro ended before these were sent: one; a picture");
});

/**
 * The helper's own code run on one thread, so that what happens at once in
 * life comes at the worst moment here, each time: `script`, Python, has the
 * open session's `runner`, `send(text)`, `stop()`, `ends(reason)` (the turn
 * runs no more), `asks(id)` (a permission) and `sent`, what Kiro was sent,
 * which its `write` adds to. What was sent after session/new, a request by
 * its method and an answer as [id, result], with the state at the end.
 */
function inOrder(t, script) {
  const folder = mkdtempSync(join(tmpdir(), "sheepy-kiro-order-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const py = `import json, runpy, sys
names = runpy.run_path(sys.argv[1])
runner = names["KiroRunner"](names["Helper"](sys.argv[2], "kiro"), names["Plan"]("/tmp", "kiro-cli"))
sent = []
runner.write = sent.append
runner.open()
runner.heard({"id": 1, "result": {"sessionId": "sess_1"}})
def send(text): runner.obey({"c": "send", "text": text})
def stop(): runner.obey({"c": "interrupt"})
def ends(reason): runner.heard({"id": [m["id"] for m in sent if m.get("method") == "session/prompt"][-1], "result": {"stopReason": reason}})
def asks(id): runner.heard({"id": id, "method": "session/request_permission", "params": {"toolCall": {}, "options": [{"optionId": "y", "kind": "allow_once"}]}})
${script}
state = runner.h.state
print(json.dumps({"sent": [m.get("method") or [m["id"], m["result"]] for m in sent[1:]], "stopped": state["stopped"], "asks": [a["id"] for a in state["asks"]]}))`;
  // Outside herdr-core, as the tests run anywhere: in one of its terminals
  // (HC_TERMINAL_ID) the helper writes its status (OSC 7501) on stdout, the
  // terminal, where this script writes what it found.
  const ran = spawnSync("python3", ["-c", py, HELPER, folder], { encoding: "utf8", env: without(process.env, IN_HERDR) });
  assert.equal(ran.stderr, "");
  return JSON.parse(ran.stdout);
}
const CALLED_OFF = { outcome: { outcome: "cancelled" } };

test("run in a herdr-core terminal, the helper's own code still runs as outside one: its status isn't mixed into what it found", (t) => {
  const was = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "t1";
  t.after(() => { if (was === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = was; });
  assert.deepEqual(inOrder(t, `send("one")`), { sent: ["session/prompt"], stopped: false, asks: [] });
});

test("the turn ends just as a Stop is sent: its question is still answered, the next message goes after the Stop, and that one's question stays", (t) => {
  assert.deepEqual(inOrder(t, `
def write(message):
    if message.get("method") == "session/cancel":
        ends("cancelled")
    sent.append(message)
    if message.get("method") == "session/prompt":
        asks("of %s" % message["params"]["prompt"][0]["text"])
runner.write = write
send("one"); send("two"); stop()`), {
    sent: ["session/prompt", ["of one", CALLED_OFF], "session/cancel", "session/prompt"], stopped: false, asks: ["of two"],
  });
});

test("a Stop just as its message is being sent: Kiro is told again once it has the message, as it had nothing to stop yet", (t) => {
  assert.deepEqual(inOrder(t, `
def write(message):
    if message.get("method") == "session/prompt":
        stop()
    sent.append(message)
runner.write = write
send("one")`).sent, ["session/cancel", "session/prompt", "session/cancel"]);
});

test("a Stop just as a question is about to be asked: it's called off, not left on the screen", (t) => {
  const { sent, asks, stopped } = inOrder(t, `
send("one")
was_stopping, first = runner.stopping, [True]
def stopping():
    was = was_stopping()
    if first.pop() if first else False:
        stop()
    return was
runner.stopping = stopping
asks("q")`);
  assert.deepEqual({ sent, asks, stopped }, { sent: ["session/prompt", "session/cancel", ["q", CALLED_OFF]], asks: [], stopped: true });
});

test("the session is ending as a turn does: the message waiting isn't sent, as it's said not to have been", (t) => {
  assert.deepEqual(inOrder(t, `
send("one"); send("two")
runner.closing()
ends("end_turn")`).sent, ["session/prompt"]);
});

// Kiro's v2 engine (`kiro-cli acp --agent-engine v2`), shaped as kiro-cli
// 2.36's answers: its models in session/load's answer, changed by
// session/set_model; its effort by its /effort command
// (`_kiro.dev/commands/execute`), and said in `_kiro.dev/metadata`; its MCP
// servers by its /mcp command; no config options, fork or rename. Its plan's
// `effortAnswer` answers each /effort, and `mcpAnswers` each /mcp in turn,
// as given. It keeps a
// session in $HOME/.kiro/sessions/cli/<id>.json, which `{ title }` in a
// reaction names. Otherwise as KIRO.
const V2 = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
const KIRO2 = `#!/usr/bin/env python3
import json, os, sys
base = sys.argv[0]
plan = json.load(open(base + ".plan"))
json.dump(sys.argv[1:], open(base + ".args", "w"))
reactions = plan.get("reactions", [])
seen = open(base + ".requests", "a")
models = plan.get("models", ["auto", "m-2"])
levels = ["low", "medium", "high"]
chosen = {"model": "auto", "effort": "medium"}
prompt = [None]
later = []  # said after the answer
def out(o): print(json.dumps(dict({"jsonrpc": "2.0"}, **o)), flush=True)
def at(m, path):
    for key in path.split("."):
        m = m.get(key) if isinstance(m, dict) else None
    return m
def metadata(sid):
    # As kiro-cli 2.36 says it: a model without an effort is "unavailable", with none to choose from.
    if chosen["model"] in plan.get("noEffort", []):
        return {"method": "_kiro.dev/metadata", "params": {"sessionId": sid, "contextUsagePercentage": 3.5,
                "reasoning": {"support": "unavailable", "effortLevels": []}}}
    return {"method": "_kiro.dev/metadata", "params": {"sessionId": sid, "contextUsagePercentage": 3.5,
            "reasoning": {"support": True, "effort": chosen["effort"], "effortLevels": levels}}}
def answer(method, p):
    if method == "initialize":
        return {"result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}, "sessionCapabilities": {}}}
    if method == "session/load":
        out(metadata(p["sessionId"]))
        return {"result": {"modes": {"currentModeId": "kiro_default", "availableModes": []},
                           "models": {"currentModelId": chosen["model"], "availableModels": [{"modelId": m, "name": m} for m in models]}}}
    if method == "session/set_model":
        if p["modelId"] not in models:
            return {"error": {"code": -32603, "message": "Internal error", "data": "No such model: " + p["modelId"]}}
        chosen["model"] = p["modelId"]
        if plan.get("noEffort") is not None:
            later.append(metadata(p["sessionId"]))
        return {"result": {}}
    if method == "_kiro.dev/commands/execute":
        c = p["command"]
        if c["command"] == "effort" and "effortAnswer" in plan:
            return plan["effortAnswer"]
        if c["command"] == "mcp" and plan.get("mcpAnswers"):
            return plan["mcpAnswers"].pop(0)
        if c["command"] == "effort":
            if c["args"]["level"] not in levels:
                return {"result": {"success": False, "message": "Invalid effort level: " + c["args"]["level"]}}
            chosen["effort"] = c["args"]["level"]
            return {"result": {"success": True, "message": "Effort set to " + chosen["effort"]}}
        if c["command"] == "mcp":
            return {"result": {"success": True, "message": "", "data": {"servers": plan.get("servers", [])}}}
    return {"error": {"code": -32601, "message": "Method not found: " + method}}
for line in sys.stdin:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if m.get("method") == "session/prompt":
        prompt[0] = m["id"]
    elif "id" in m and "method" in m:
        out(dict(answer(m["method"], m.get("params") or {}), id=m["id"]))
        while later:
            out(later.pop(0))
    if reactions and all(at(m, k) == v for k, v in reactions[0]["on"].items()):
        for o in reactions.pop(0)["say"]:
            if "end" in o:
                out(dict({"result": {"stopReason": o["end"]}}, id=prompt[0]))
            elif "title" in o:
                path = os.path.join(os.environ["HOME"], ".kiro/sessions/cli", "${V2}.json")
                about = json.load(open(path))
                about["title"] = o["title"]
                json.dump(about, open(path, "w"))
            else:
                out(o)
`;
const chat2 = chatWith({ kiro: KIRO2 });
/** A v2 session kept in a new home: its file, named `title`, and its log once it has a message. */
function keptV2(t, { title = null, said = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "sheepy-kiro2-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".kiro/sessions/cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${V2}.json`), JSON.stringify({ session_id: V2, cwd: "/srv/shop", title, session_state: { rts_model_state: { model_info: { model_id: "auto" } } } }, null, 2));
  const log = join(dir, `${V2}.jsonl`);
  writeFileSync(log, said ? `${JSON.stringify({ version: "v1", kind: "Prompt", data: { message_id: "m1", content: [{ kind: "text", data: "hi" }] } })}\n` : "");
  return { home, log };
}
const updateV2 = (u) => ({ method: "session/update", params: { sessionId: V2, update: u } });

test("a v2 session goes on with the v2 engine: the model and effort asked for, set its way; its title and log from its own files", async (t) => {
  const { home, log } = keptV2(t, { title: "Checkout totals" });
  const s = chat2(t, "kiro", { reactions: [{ ...PROMPT, say: [updateV2({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }), { end: "end_turn" }] }] },
    { home, args: ["--resume", V2, "--model", "m-2", "--effort", "high"] });
  await ready(s);
  assert.deepEqual(JSON.parse(readFileSync(s.program + ".args", "utf8")), ["acp", "--agent-engine", "v2"]);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  await s.command({ c: "effort", effort: "extreme" });
  await s.event("the effort refused", (e) => e.t === "error");
  await s.command({ c: "model", model: "gone" });
  await until("the model refused", () => s.events("error").length === 2);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(asks(s, "session/load"), [{ cwd: s.root, mcpServers: [], sessionId: V2 }]);
  assert.deepEqual(asks(s, "session/set_model"), [{ sessionId: V2, modelId: "m-2" }, { sessionId: V2, modelId: "gone" }]);
  assert.deepEqual(asks(s, "_kiro.dev/commands/execute").map((p) => [p.sessionId, p.command]),
    [[V2, { command: "effort", args: { level: "high" } }], [V2, { command: "effort", args: { level: "extreme" } }]]);
  assert.deepEqual([asks(s, "session/set_config_option"), asks(s, "_kiro/session/rename"), asks(s, "session/new")], [[], [], []], "none of the v3 engine's");
  assert.deepEqual(s.events("error").map((e) => e.text), ["Invalid effort level: extreme", "Internal error: No such model: gone"]);
  assert.deepEqual(s.events("session"), [{ t: "session", session: V2, log }]);
  assert.deepEqual(pick(s.state(), ["session", "log", "model", "effort", "title", "turns", "reply"]),
    { session: V2, log, model: "m-2", effort: "high", title: "Checkout totals", turns: 1, reply: "Done." });
});

test("a v2 session as it is: its model and effort as the engine says; named by the engine as its first turn ends; its log once it's written", async (t) => {
  const { home, log } = keptV2(t, { said: false });
  const s = chat2(t, "kiro", { reactions: [{ ...PROMPT, say: [{ method: "_kiro.dev/metadata", params: { sessionId: V2, reasoning: { effort: "low" } } },
    { method: "_kiro.dev/metadata", params: { sessionId: "4c1d0e7a-0000-4000-8000-000000000000", reasoning: { effort: "high" } } }, { title: "Fix the cart" }, { end: "end_turn" }] }] },
    { home, args: ["--resume", V2] });
  await ready(s);
  assert.deepEqual(pick(s.state(), ["model", "effort", "title", "log"]), { model: "auto", effort: "medium", title: null, log: null }, "an empty log isn't one yet");
  writeFileSync(log, "{}\n");
  await s.event("its log", (e) => e.t === "session" && e.log === log);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(pick(s.state(), ["effort", "title", "named"]), { effort: "low", title: "Fix the cart", named: false }, "not another session's effort");
  assert.deepEqual([asks(s, "session/set_model"), asks(s, "_kiro.dev/commands/execute")], [[], []], "nothing asked for");
});

test("a v2 session on a model without an effort: none shown or asked for, a new one's dropped; on one with, its efforts said and set", async (t) => {
  const { home } = keptV2(t, { title: "Checkout totals" });
  const s = chat2(t, "kiro", { noEffort: ["auto", "fast-model"], models: ["auto", "m-2", "fast-model"] }, { home, args: ["--resume", V2, "--effort", "high"] });
  await ready(s);
  await until("its word on effort", () => Array.isArray(s.state()?.efforts));
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "auto", effort: null, efforts: [] });
  await s.command({ c: "effort", effort: "low" });
  await s.event("dropped", (e) => e.t === "notice" && /no effort setting/.test(e.text));
  await s.command({ c: "model", model: "m-2" });
  await until("its efforts", () => s.state()?.efforts?.length === 3);
  await s.command({ c: "effort", effort: "high" });
  await until("its effort", () => s.state()?.effort === "high");
  await s.command({ c: "model", model: "fast-model" });
  await until("none again", () => s.state()?.model === "fast-model" && s.state()?.efforts?.length === 0);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error"), [], "never an error");
  assert.deepEqual(asks(s, "_kiro.dev/commands/execute").filter((p) => p.command.command === "effort").map((p) => p.command.args.level), ["high"],
    "only the one asked for on a model that has an effort");
  assert.deepEqual(pick(s.state(), ["model", "effort", "efforts"]), { model: "fast-model", effort: null, efforts: [] });
});

test("a v2 session isn't renamed or forked: each says why, and nothing is asked of Kiro for it", async (t) => {
  const { home } = keptV2(t, { title: "Checkout totals" });
  const s = chat2(t, "kiro", {}, { home, args: ["--resume", V2] });
  await ready(s);
  await s.command({ c: "rename", name: "Mine" });
  await s.event("the rename refused", (e) => e.t === "error");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error").map((e) => e.text), ["Kiro's v2 engine can't rename a session: it names one itself."]);
  assert.deepEqual(asks(s, "_kiro/session/rename"), []);
  assert.deepEqual(pick(s.state(), ["title", "named"]), { title: "Checkout totals", named: false });

  const fork = chat2(t, "kiro", {}, { home, args: ["--resume", V2, "--fork", "1", "--name", "Try again"] });
  await fork.exited;
  const why = "Kiro's v2 engine can't fork a session: only a session of its v3 engine (kiro-cli chat --v3) can be forked.";
  assert.deepEqual(pick(fork.state(), ["state", "error", "session"]), { state: "exited", error: why, session: null });
  assert.deepEqual(fork.requests().map((r) => r.method), ["initialize"]);
});

test("a v2 session's MCP servers: listed by its /mcp as each starts or fails, and when asked", async (t) => {
  const { home } = keptV2(t);
  const servers = [{ name: "github", status: "running", toolCount: 3, authenticating: false }, { name: "db", status: "failed", toolCount: 0 }, { name: "docs", status: "loading" }, {}];
  const s = chat2(t, "kiro", { servers, reactions: [{ ...PROMPT, say: [{ method: "_kiro.dev/mcp/server_init_failure", params: { sessionId: V2, serverName: "db", error: "refused" } }, { end: "end_turn" }] }] },
    { home, args: ["--resume", V2] });
  await ready(s);
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  await s.command({ c: "mcp" });
  await until("both lists", () => s.events("mcp").length === 2);
  assert.equal(await s.stop(), 0);
  const listed = [{ name: "github", status: "connected", scope: null, tools: 3, error: null }, { name: "db", status: "failed", scope: null, tools: 0, error: null },
    { name: "docs", status: "starting", scope: null, tools: 0, error: null }];
  assert.deepEqual(s.events("mcp").map((e) => e.servers), [listed, listed]);
  assert.deepEqual(asks(s, "_kiro.dev/commands/execute").map((p) => p.command), [{ command: "mcp", args: {} }, { command: "mcp", args: {} }]);
});

test("a v2 session's commands that fail don't end it: each is said, the list's failures as its error, and it takes the next message", async (t) => {
  const { home } = keptV2(t);
  const servers = [{ name: "github", status: "running", toolCount: 3 }];
  const s = chat2(t, "kiro", {
    effortAnswer: { error: {}, result: "odd" },
    mcpAnswers: [{ result: { success: true, message: "", data: { servers } } }, { result: { success: false, message: "MCP is off" } },
      { error: { code: -32603, message: "Internal error" } }, { result: { success: true, data: { servers: "none" } } }],
    reactions: [{ ...PROMPT, say: [updateV2({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }), { end: "end_turn" }] }],
  }, { home, args: ["--resume", V2, "--effort", "high"] });
  await ready(s);
  for (let n = 1; n <= 4; n++) {
    await s.command({ c: "mcp" });
    await until(`list ${n}`, () => s.events("mcp").length === n);
  }
  await s.command({ c: "send", text: "go" });
  await turns(s, 1);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("error").map((e) => e.text), ["Kiro refused that effort: high"]);
  const listed = [{ name: "github", status: "connected", scope: null, tools: 3, error: null }];
  assert.deepEqual(s.events("mcp").map((e) => e.servers ?? e.error), [listed, "Kiro couldn't list its MCP servers: MCP is off",
    "Kiro couldn't list its MCP servers: Internal error", "Kiro couldn't list its MCP servers"]);
  assert.deepEqual(pick(s.state(), ["reply", "turns"]), { reply: "Done.", turns: 1 });
});

test("a v3 session still goes on with the v3 engine", async (t) => {
  const s = chat(t, "kiro", {}, { args: ["--resume", SESSION] });
  await ready(s);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(JSON.parse(readFileSync(s.program + ".args", "utf8")), ["acp", "--agent-engine", "v3"]);
});
