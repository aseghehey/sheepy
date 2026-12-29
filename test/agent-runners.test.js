// What every agent's part of the helper (RUNNERS) and of discovery (FINDERS)
// has to have, whichever agent it is: each step without a body in the base
// classes (sheepy_agent.py `Runner`, `RpcRunner`; agents.py `Finder`) is
// abstract, so a class that leaves one out can't be made. And an agent that
// speaks ACP and adds nothing to it (a bare `AcpRunner`) is a whole chat:
// /mcp, a held start and a command that fails don't end its session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chatWith } from "./chat.js";
import { AGENTS, HELPER, HELPER_PARTS } from "./python.js";
import { until } from "./patience.js";

const py = (script, ...args) => {
  const ran = spawnSync("python3", ["-c", script, ...args], { encoding: "utf8" });
  assert.equal(ran.stderr, "");
  return JSON.parse(ran.stdout);
};

test("every agent's runner and finder can be made: none leaves out a step it must have", () => {
  const found = py(`import json, runpy, sys
helper, agents = runpy.run_path(sys.argv[1]), runpy.run_path(sys.argv[2])
class Bare(helper["AcpRunner"]):
    NAME = "Bare"
print(json.dumps({
    "runners": {name: sorted(c.__abstractmethods__) for name, c in helper["RUNNERS"].items()},
    "finders": {name: sorted(type(f).__abstractmethods__) for name, f in agents["FINDERS"].items()},
    "bare": sorted(Bare.__abstractmethods__),
    "runner": sorted(helper["Runner"].__abstractmethods__),
    "finder": sorted(agents["Finder"].__abstractmethods__),
}))`, HELPER, AGENTS);
  assert.deepEqual(Object.keys(found.runners).sort(), Object.keys(found.finders).sort(), "one of each for each agent");
  for (const [name, missing] of [...Object.entries(found.runners), ...Object.entries(found.finders)]) assert.deepEqual(missing, [], name);
  assert.deepEqual(found.bare, ["argv"], "an ACP agent says only how its program starts");
  assert.deepEqual(found.runner, ["after_ask", "argv", "ask_mcp", "connect", "heard", "reply", "signed_in"]);
  assert.deepEqual(found.finder, ["log_of", "running", "runs"]);
});

// The helper with one agent only, "bare": an AcpRunner that says how its
// program starts, and has one command that fails (`boom`).
const BARE = `
class BareRunner(AcpRunner):
    NAME = "Bare"
    def argv(self):
        return [self.plan.program]
    def do_boom(self, cmd):
        raise ValueError("it broke")
`;
const LAUNCH = `import json, sys
parts = json.loads(sys.argv.pop(1))
bare = sys.argv.pop(1)
sys.argv[0] = "-c"
names = {"__name__": "helper", "__builtins__": __builtins__, "SOURCE": "".join(open(part).read() for part in parts)}
for part in parts[:-1]:
    exec(compile(open(part).read(), part, "exec"), names)
exec(compile(bare, "bare", "exec"), names)
names["RUNNERS"] = {"bare": names["BareRunner"]}
sys.exit(names["main"](sys.argv[1:]))`;
const launch = (args) => ["-I", "-c", LAUNCH, JSON.stringify(HELPER_PARTS), BARE, ...args];

// An agent that speaks ACP and nothing more: a session, and a prompt answered.
const AGENT = `#!/usr/bin/env python3
import json, sys
if sys.argv[1:] == ["--version"]:
    sys.exit(0)
def out(o): print(json.dumps(dict({"jsonrpc": "2.0"}, **o)), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m or "method" not in m:
        continue
    if m["method"] == "session/new":
        out({"id": m["id"], "result": {"sessionId": "s1"}})
    elif m["method"] == "session/prompt":
        out({"method": "session/update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Done."}}}})
        out({"id": m["id"], "result": {"stopReason": "end_turn"}})
    else:
        out({"id": m["id"], "result": {}})
`;
const chat = chatWith({ bare: AGENT });

test("a bare ACP agent: /mcp says it doesn't tell, a command that fails is said, and the session goes on", async (t) => {
  const s = chat(t, "bare", {}, { launch });
  await s.event("the session", (e) => e.t === "ready");
  await s.command({ c: "mcp" });
  await s.event("its MCP servers", (e) => e.t === "mcp");
  await s.command({ c: "boom" });
  await s.event("the failed command", (e) => e.t === "error");
  await s.command({ c: "send", text: "go" });
  await until("its turn's end", () => s.state()?.turns === 1);
  assert.equal(s.state().reply, "Done.");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("mcp"), [{ t: "mcp", error: "Bare doesn't say which MCP servers it runs" }]);
  assert.deepEqual(s.events("error").map((e) => e.text), ["couldn't do boom: ValueError('it broke')"]);
});

test("a bare ACP agent's held start: it can't tell whether the person is signed in, and holds", async (t) => {
  const s = chat(t, "bare", {}, { launch, args: ["--hold", "1"] });
  await until("held", () => s.state()?.state === "held");
  assert.equal(s.state().signin, "unknown");
  assert.equal(await s.stop(), 0);
});

// The helper is one script joined from its files (agentd.rs HELPER): a name
// defined twice there is one Python quietly replaces with the other.
import { readFileSync as readSource } from "node:fs";

test("the joined helper defines each of its names once", () => {
  const seen = new Map();
  for (const part of HELPER_PARTS) {
    const text = readSource(part, "utf8");
    for (const [, name] of text.matchAll(/^(?:def|class) (\w+)/gm)) {
      assert.equal(seen.get(name), undefined, `${name}: in ${seen.get(name)} and ${part}`);
      seen.set(name, part);
    }
  }
  assert.ok(seen.size > 50, `found ${seen.size}`);
});
