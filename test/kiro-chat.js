// What test/helper-kiro*.test.js share: a stand-in for Kiro's `kiro-cli acp`
// (KIRO), shaped as kiro-cli 3.14's own answers, the chat the helper holds
// with it (chat), and the messages and checks the tests build from them.
// Not a test itself (node --test runs test/*.test.js).
import { test as nodeTest } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chatWith } from "./chat.js";
import { PATIENT, until } from "./patience.js";

/** A test, given the time a slow machine needs (test/patience.js). */
export const test = (name, fn) => nodeTest(name, { timeout: 5 * PATIENT }, fn);

export const SESSION = "sess_00000000-0000-4000-8000-000000000019";
export const FORK = "sess_00000000-0000-4000-8000-000000000027";

// `kiro-cli acp`: JSON-RPC, one message a line. It keeps every line it's
// sent, and answers each request from `answers` (method -> { result } or
// { error }), else as Kiro would: a session with its options, an option
// changed. A prompt is answered when its turn ends, which `reactions` say
// (`{ end: reason }`, or `{ end: null, error }`): the first of them a line
// matches ({ on: { dotted path: value }, say: [...] }) says its messages.
// With `holdOpening` it opens a session once <program>.go is there (or quits,
// for <program>.quit); only model `effortOf` has an effort; `first`, what it says before a new one. `whoami` answers with `account`.
export const KIRO = `#!/usr/bin/env python3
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
export const chat = chatWith({ kiro: KIRO });

export const PROMPT = { on: { method: "session/prompt" } };
export const PROMPT_SAYS_NOTHING = { ...PROMPT, say: [] };
export const update = (u) => ({ method: "session/update", params: { sessionId: SESSION, update: u } });
export const says = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
export const calls = (toolCallId, more) => update({ sessionUpdate: "tool_call", toolCallId, ...more });
export const CHOICES = [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "a", name: "Always allow ls", kind: "allow_always" }, { optionId: "n", name: "No", kind: "reject_once" }];
export const permission = (id, toolCallId, options = CHOICES) => ({ id, method: "session/request_permission", params: { sessionId: SESSION, toolCall: { toolCallId }, options } });
export const ready = (s) => s.event("the session", (e) => e.t === "ready");
export const turns = (s, n) => until(`turn ${n}'s end`, () => s.state()?.turns === n);
export const answersTo = (s) => s.requests().filter((r) => !r.method).map((r) => [r.id, r.result]);
export const asks = (s, method) => s.requests().filter((r) => r.method === method).map((r) => r.params);
/** Kiro's log of `session` in the chat's home, as it writes it with the first message. */
export const writeLog = (s, session = SESSION) => {
  const log = join(s.home, ".kiro/sessions/9f86d081884c7d65", session, "messages.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "{}\n");
  return log;
};
