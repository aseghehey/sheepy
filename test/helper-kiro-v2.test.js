// The helper in a chat with Kiro's v2 engine (`kiro-cli acp --agent-engine
// v2`), against a stand-in shaped as kiro-cli 2.36's answers.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatWith, pick, without } from "./chat.js";
import { until } from "./patience.js";
import { test, SESSION, KIRO, chat, PROMPT, says, ready, turns, asks } from "./kiro-chat.js";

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
