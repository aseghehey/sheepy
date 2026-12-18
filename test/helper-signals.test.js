// The helper (src-tauri/src/sheepy_agent.py) against stand-ins for Claude
// Code and Codex that replay their protocols: what its state says for
// notifications. When a session is idle with nothing left to do, which
// questions block, work still running in the background, messages queued,
// and the person stopping it. A test that says "as recorded" replays, in
// order, the lines the helper reads from a recording of the real Claude
// Code 2.1.351 or Codex 0.178; the others are from their protocols' own
// documentation and schema, and say so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, chmodSync, existsSync, openSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;

// A script step that holds the stand-in until the test has seen the state
// its gate names (see run's \`gates\`), so a short-lived state is always
// seen, however slow the helper is. Gives up after GATE_SECONDS, and the
// test's assertion then says what was missing.
const GATE_SECONDS = 5;
const GATE = `
def gate(step):
    deadline = time.time() + ${GATE_SECONDS}
    while not os.path.exists(base + "." + step[len("until:"):]) and time.time() < deadline:
        time.sleep(0.005)
`;

// Claude Code: answers initialize, then for each message plays the next
// script: lines out, a wait (ms), a gate, "answer" (until Sheepy answers
// a question), "interrupt" (until Sheepy asks it to stop, answered as
// recorded) or "exit" (it quits at once).
const CLAUDE = `#!/usr/bin/env python3
import json, os, sys, time
base = sys.argv[0]${GATE}
open(base + ".env", "w").write(os.environ.get("CLAUDE_CODE_SDK_READS_SESSION_STATE", "unset"))
scripts = json.load(open(base + ".script"))
seen = open(base + ".requests", "a")
def out(o): print(json.dumps(o), flush=True)
lines = iter(sys.stdin)
def until(wanted):
    for l in lines:
        seen.write(l); seen.flush()
        got = json.loads(l)
        if wanted(got):
            return got
for line in lines:
    seen.write(line); seen.flush()
    m = json.loads(line)
    if m.get("type") == "control_request" and m["request"].get("subtype") == "initialize":
        out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {}}})
    elif m.get("type") == "user" and scripts:
        for step in scripts.pop(0):
            if isinstance(step, (int, float)):
                time.sleep(step / 1000)
            elif isinstance(step, str) and step.startswith("until:"):
                gate(step)
            elif step == "answer":
                until(lambda got: got.get("type") == "control_response")
            elif step == "interrupt":
                got = until(lambda got: got.get("type") == "control_request" and got["request"].get("subtype") == "interrupt")
                out({"type": "control_response", "response": {"subtype": "success", "request_id": got["request_id"], "response": {"still_queued": []}}})
            elif step == "exit":
                os._exit(1)
            else:
                out(step)
`;

// Codex's app-server: answers initialize and the thread, then plays a
// script for each turn/start (or /compact, a turn of its own): lines out, a wait (ms), a gate, "answer"
// (until Sheepy answers one of its requests), "interrupt" (until Sheepy asks
// it to stop the turn), "busy" (see below), "exit", "reply" (its answer to
// the turn/start, there rather than first), "refuse" (an error answer
// instead; its words are REFUSED) or "unanswered" (no answer at all).
// While a compaction runs (its script plays, until it says the turn ended),
// a turn/start is refused as it comes, with Codex 0.178's words
// (NOT_STEERABLE), as Codex refuses one then: codex-rs/core/src/session/
// turn_input.rs:1147-1158, answered as app-server/src/request_processors/
// turn_processor.rs:853-860. In a script with "busy", the first one's refusal
// goes out at that step instead, and the script waits there for one.
const REFUSED = "refused by the stand-in";
const NOT_STEERABLE = "failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }";
const CODEX = `#!/usr/bin/env python3
import json, os, queue, sys, threading, time
base = sys.argv[0]${GATE}
scripts = json.load(open(base + ".script"))
seen = open(base + ".requests", "a")
writing = threading.Lock()
def out(o):
    with writing:
        print(json.dumps(o), flush=True)
def not_steerable(rid):
    out({"jsonrpc": "2.0", "id": rid, "error": {"code": -32603, "message": "${NOT_STEERABLE}"}})
inbox = queue.Queue()
compacting = {"now": False, "hold": False, "held": None}
change = threading.Condition()
def reading():
    for l in sys.stdin:
        seen.write(l); seen.flush()
        got = json.loads(l)
        with change:
            if compacting["now"] and got.get("method") == "turn/start":
                if compacting["hold"] and compacting["held"] is None:
                    compacting["held"] = got
                    change.notify_all()
                else:
                    not_steerable(got["id"])
                continue
        inbox.put(got)
    inbox.put(None)
threading.Thread(target=reading, daemon=True).start()
def lines():
    while True:
        got = inbox.get()
        if got is None:
            return
        yield got
def until(wanted):
    for got in lines():
        if wanted(got):
            return got
def compaction_runs(now, hold=False):
    with change:
        compacting["now"], compacting["hold"] = now, hold
for m in lines():
    if "id" not in m or "method" not in m:
        continue
    if m["method"] == "thread/start":
        out({"jsonrpc": "2.0", "id": m["id"], "result": {"thread": {"id": "main", "path": "/tmp/rollout.jsonl"}, "model": "gpt"}})
    elif m["method"] in ("turn/start", "thread/compact/start"):
        compaction = m["method"] == "thread/compact/start"
        reply = {"jsonrpc": "2.0", "id": m["id"], "result": {} if compaction else {"turn": {"id": "T1"}}}
        script = scripts.pop(0) if scripts else []
        compaction_runs(compaction, "busy" in script)
        if not {"reply", "refuse", "unanswered"} & {s for s in script if isinstance(s, str)}:
            out(reply)
        for step in script:
            if isinstance(step, (int, float)):
                time.sleep(step / 1000)
            elif isinstance(step, str) and step.startswith("until:"):
                gate(step)
            elif step == "reply":
                out(reply)
            elif step == "refuse":
                out({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32600, "message": "${REFUSED}"}})
            elif step == "answer":
                until(lambda got: "id" in got and "method" not in got)
            elif step == "interrupt":
                got = until(lambda got: got.get("method") == "turn/interrupt")
                if got:
                    out({"jsonrpc": "2.0", "id": got["id"], "result": {}})
            elif step == "busy":
                with change:
                    change.wait_for(lambda: compacting["held"] is not None)
                    held, compacting["held"], compacting["hold"] = compacting["held"], None, False
                not_steerable(held["id"])
            elif step == "unanswered":
                pass
            elif step == "exit":
                os._exit(1)
            else:
                if step.get("method") == "turn/completed" and step["params"].get("threadId") == "main":
                    compaction_runs(False)
                out(step)
        compaction_runs(False)
    else:
        out({"jsonrpc": "2.0", "id": m["id"], "result": {}})
`;

// The helper under a harness that makes a meeting of its two threads (the
// reader of the agent, and the commands thread, Python's main thread)
// happen every run, whatever the timing. `spec`:
// - hold: { at, thread, nth, write, open, until }: the `thread` ("reader" or
//   "main") is held the `nth` time (default 1) it gets to `at`:
//     "asking": listing the questions waiting (inside asking(); hooks: a
//       Claude Code question's text is made as it's listed, and a Codex
//       request id is looked up by its hash);
//     "emit:<type>" or "emit:status:<state>": writing that event;
//     "set:<state>": inside Helper.set, as it reads the state it changes
//       (to <state>);
//     "line:<code>": just before it runs the helper's line that is <code>
//       (the whole line, without its indent);
//     "return:<function>": as the helper's function <function> returns.
//   While held, it puts `write` in the inbox (and waits until it's taken),
//   opens the stand-in's gate `open`, then waits up to a second for `until`
//   from the other thread: "asked", "status:<state>", "exit" (events), or
//   "asks:<n>" (the state lists n questions). Writes <program>.held: "met"
//   when `until` happened while held, else "waited".
// - sent: true: once the commands thread has written a message, an answer,
//   a turn, a Stop or /compact to the agent, it goes on only after the
//   agent's turn has ended or it asks something (idle, waiting), or a
//   second: an agent that's done before the helper goes on.
// - set: { NAME: value }: the helper's constants that differ in this run.
// Always: <program>.statuses, the state as each status event is written.
const HOLD = `
import json, os, sys, threading, time
helper, spec, home, program = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3], sys.argv[6]
sys.path.insert(0, os.path.dirname(helper))
import sheepy_agent as sa
for name, value in (spec.get("set") or {}).items():
    setattr(sa, name, value)

held = spec.get("hold") or {}
seen = []  # (by the main thread, event type, its state)
news = threading.Condition()
helpers = []

def main_thread():
    return threading.current_thread() is threading.main_thread()

class State(dict):
    def get(self, key, *default):
        if key == "state":
            at("set:%s" % (sys._getframe(1).f_locals.get("fields") or {}).get("state"))
        return dict.get(self, key, *default)

init = sa.Helper.__init__
def helper_init(self, *a, **kw):
    init(self, *a, **kw)
    self.state = State(self.state)
    helpers.append(self)
sa.Helper.__init__ = helper_init

emit = sa.Helper.emit
def emitting(self, event_type, **fields):
    at("emit:%s" % event_type)
    if event_type == "status":
        at("emit:status:%s" % fields.get("state"))
    emit(self, event_type, **fields)
    if event_type == "status":
        with open(program + ".statuses", "a") as f:
            f.write(json.dumps({"state": fields.get("state"), "stopped": self.state.get("stopped"), "asks": [a["id"] for a in self.state.get("asks") or []]}) + "\\n")
    with news:
        seen.append((main_thread(), event_type, fields.get("state")))
        news.notify_all()
sa.Helper.emit = emitting

count = {"n": 0, "frame": None, "done": False}
def at(point):
    if count["done"] or point != held.get("at") or main_thread() != (held.get("thread") == "main"):
        return
    if point == "asking":
        f = sys._getframe(2)
        while f is not None and f.f_code.co_name != "asking":
            f = f.f_back
        if f is None or f is count["frame"]:
            return
        count["frame"] = f
    count["n"] += 1
    if count["n"] != held.get("nth", 1):
        return
    count["done"] = True
    since = len(seen)
    if held.get("write"):
        path = os.path.join(home, "inbox", "0000-held.json")
        with open(path + ".tmp", "w") as fh:
            json.dump(held["write"], fh)
        os.replace(path + ".tmp", path)
        deadline = time.time() + 5
        while os.path.exists(path) and time.time() < deadline:
            time.sleep(0.005)
    if held.get("open"):
        open(program + "." + held["open"], "w").close()
    want = held.get("until", "")
    def met():
        if want.startswith("asks:"):
            return len(helpers[0].state["asks"]) >= int(want[5:])
        for by_main, t, st in seen[since:]:
            if by_main != main_thread() and want in (t, "%s:%s" % (t, st)):
                return True
        return False
    with news:
        ok = news.wait_for(met, timeout=1)
    with open(program + ".held", "w") as fh:
        fh.write("met" if ok else "waited")

if held.get("at", "").startswith(("line:", "return:")):
    kind, code = held["at"].split(":", 1)
    numbers = {n for n, text in enumerate(open(sa.__file__), 1) if text.strip() == code}
    def line(frame, event, arg):
        if event == kind == "line" and frame.f_lineno in numbers or event == kind == "return" and frame.f_code.co_name == code:
            at(held["at"])
        return line
    def tracing(frame, event, arg):
        return line if frame.f_code.co_filename == sa.__file__ else None
    threading.settrace(tracing)
    sys.settrace(tracing)

ask_text = sa.ask_text
def held_text(*a):
    at("asking")
    return ask_text(*a)
sa.ask_text = held_text

class Id(int):
    def __hash__(self):
        at("asking")
        return int.__hash__(self)

class Json:
    dumps, dump, load = staticmethod(json.dumps), staticmethod(json.dump), staticmethod(json.load)
    @staticmethod
    def loads(text, **kw):
        m = json.loads(text, **kw)
        if isinstance(m, dict) and type(m.get("id")) is int:
            m["id"] = Id(m["id"])
        return m
sa.json = Json

WORK = ("turn/start", "turn/interrupt", "thread/compact/start")
to_agent = sa.to_agent
def sent(h, p, lock, obj):
    since = len(seen)
    to_agent(h, p, lock, obj)
    work = (obj.get("type") in ("user", "control_response") or obj.get("method") in WORK or ("result" in obj and "method" not in obj)
            or (obj.get("type") == "control_request" and obj["request"].get("subtype") == "interrupt"))
    if spec.get("sent") and work and main_thread():
        with news:
            news.wait_for(lambda: any(t == "status" and st in ("idle", "waiting") for _, t, st in seen[since:]), timeout=1)
sa.to_agent = sent

sys.exit(sa.main(sys.argv[3:]))
`;

const sys = (subtype, more = {}) => ({ type: "system", subtype, ...more });
const state = (s) => sys("session_state_changed", { state: s });
const tasks = (...types) => sys("background_tasks_changed", { tasks: types.map((task_type, i) => ({ task_id: `t${i}`, task_type, description: "x", start_time: 1000 + i })) });
const said = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const result = (more = {}) => ({ type: "result", subtype: "success", is_error: false, ...more });
// A turn's end as an error, as a Stop ends it.
const ede = (more = {}) => result({ subtype: "error_during_execution", is_error: true, ...more });
const askOf = (id, tool_name, input, more = {}) => ({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name, input, tool_use_id: "u1", ...more } });
const note = (method, params) => ({ jsonrpc: "2.0", method, params });
// Claude Code's session in every run: its log is in the run's own home, so the
// helper finds it at once when Claude Code says `init`, as it does at each turn's start.
const SESSION = "0412402d-2239-43de-b2a4-2e360538da88";
const init = sys("init", { session_id: SESSION, model: "claude-test", permissionMode: "default" });

/**
 * Runs the helper on a stand-in playing `scripts` (one per message), sends
 * `commands` (each after `gap` ms, and once the state matches its `when`,
 * if it has one), and records every change of the state's notification
 * fields. `gates` names states to wait for: once one is seen, its gate
 * opens and a script's `until(name)` step goes on (a gate taking two
 * arguments is given the events so far too, which a short-lived state can't
 * slip past). `hold`: runs the helper
 * under HOLD, with that spec (and with a hold, waits for its outcome). `done`:
 * a state to wait for once the commands are sent. Returns { states, events, requests (what the
 * stand-in was sent), stderr (the helper's), statuses and held (HOLD's), dir,
 * program }.
 */
async function run(agent, scripts, commands, { gap = 300, settle = 600, gates = {}, hold = null, done = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `sheepy-signals-${agent}-`));
  const program = join(dir, agent);
  writeFileSync(program, agent === "claude" ? CLAUDE : CODEX);
  writeFileSync(program + ".script", JSON.stringify(scripts));
  chmodSync(program, 0o755);
  const home = join(dir, "agent");
  const userHome = join(dir, "home");
  mkdirSync(join(userHome, ".claude", "projects", "sheepy"), { recursive: true });
  writeFileSync(join(userHome, ".claude", "projects", "sheepy", `${SESSION}.jsonl`), "");
  let argv = [HELPER, home, agent, dir, program];
  if (hold) {
    writeFileSync(join(dir, "hold.py"), HOLD);
    argv = [join(dir, "hold.py"), HELPER, JSON.stringify(hold), ...argv.slice(1)];
  }
  const err = openSync(join(dir, "helper.err"), "w");
  const p = spawn("python3", argv, { stdio: ["ignore", "ignore", err], env: { ...process.env, HOME: userHome, PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", SHEEPY_SHELL_ENV: "0" } });
  closeSync(err);
  const states = [];
  let last = "";
  const look = () => {
    try {
      const s = JSON.parse(readFileSync(join(home, "state"), "utf8"));
      const pick = { state: s.state, turns: s.turns, asks: s.asks, background: (s.background ?? []).map((b) => b.kind), queued: s.queued, stopped: s.stopped, title: s.title, input_at: s.input_at, state_at: s.state_at };
      const key = JSON.stringify({ ...pick, input_at: Boolean(pick.input_at), state_at: undefined });
      if (key !== last) { last = key; states.push(pick); }
      for (const [name, seen] of Object.entries(gates)) {
        if (!opened.has(name) && seen(pick, seen.length > 1 ? logged() : [])) { opened.add(name); writeFileSync(`${program}.${name}`, ""); }
      }
    } catch { /* not written yet, or mid-write */ }
  };
  const logged = () => { try { return readFileSync(join(home, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const opened = new Set();
  const poll = setInterval(look, 10);
  await until(() => states.at(-1)?.state === "idle");
  let n = 0;
  for (const c of commands) {
    if (c.when) await until(() => states.some(c.when));
    // Whole, then renamed into place, as Sheepy writes one (src-tauri/src/agentd.rs:74-76).
    const name = String(++n).padStart(4, "0");
    writeFileSync(join(home, "inbox", `.${name}`), JSON.stringify(c));
    renameSync(join(home, "inbox", `.${name}`), join(home, "inbox", `${name}.json`));
    await new Promise((r) => setTimeout(r, gap));
  }
  if (hold?.hold) await until(() => existsSync(program + ".held"));
  if (done) await until(() => states.some(done));
  await new Promise((r) => setTimeout(r, settle));
  clearInterval(poll);
  look();
  p.kill();
  const lines = (path) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { states, events: lines(join(home, "events.jsonl")), requests: lines(program + ".requests"), stderr: readFileSync(join(dir, "helper.err"), "utf8"),
    statuses: existsSync(program + ".statuses") ? lines(program + ".statuses") : [], held: existsSync(program + ".held") ? readFileSync(program + ".held", "utf8") : null, dir, program };
}
// Waits until `done()`, or GATE_SECONDS; the test's assertions then say what was missing.
async function until(done) {
  const deadline = Date.now() + GATE_SECONDS * 1000;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}
const gate = (name) => `until:${name}`;
// Its states in order, from its own status events (every change, however quick).
const words = (events) => events.filter((e) => e.t === "status").map((e) => e.state).filter((s) => s !== "starting");
// Its questions, answers, states, errors and end, in order, a line each.
const trail = (events) => events.flatMap((e) => e.t === "status" ? [`status ${e.state}`]
  : e.t === "ask" || e.t === "asked" ? [`${e.t} ${e.id}${e.cancelled ? " cancelled" : ""}`]
  : e.t === "error" ? [`error ${e.text}`] : e.t === "exit" ? [`exit ${e.code}`] : []);
// A state as the tests compare it: all but its times.
const settled = ({ input_at, state_at, title, ...s }) => s;
const send = (text = "go") => ({ c: "send", text });
const bash = (id, command) => askOf(id, "Bash", { command });
const ask = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const approval = (id, command) => ask(id, "item/commandExecution/requestApproval", { threadId: "main", turnId: "T1", itemId: `i${id}`, command });
// One from its sub-agent's thread.
const subApproval = (id, command) => ask(id, "item/commandExecution/requestApproval", { threadId: "sub-1", turnId: "S1", itemId: `i${id}`, command });
const turn = (threadId, id, status = null) => note(status ? "turn/completed" : "turn/started", { threadId, turn: status ? { id, status } : { id } });

test("Claude Code is asked for its session state, as its Agent SDK asks", async () => {
  const { program } = await run("claude", [], [], { settle: 100 });
  assert.equal(readFileSync(program + ".env", "utf8"), "1");
});

// An agent that says nothing: the helper's state as it starts, before any change.
async function starting(agent) {
  const dir = mkdtempSync(join(tmpdir(), `sheepy-signals-${agent}-`));
  const program = join(dir, agent);
  writeFileSync(program, "#!/usr/bin/env python3\nimport sys\nfor _ in sys.stdin:\n    pass\n");
  chmodSync(program, 0o755);
  const home = join(dir, "agent");
  const p = spawn("python3", [HELPER, home, agent, dir, program], { stdio: "ignore", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", SHEEPY_SHELL_ENV: "0" } });
  let s = null;
  await until(() => {
    try { s = JSON.parse(readFileSync(join(home, "state"), "utf8")); } catch { /* not written yet */ }
    return s !== null;
  });
  p.kill();
  return s;
}

test("before any message, a helper says the person hasn't sent one, and before any change that its state hasn't changed: null, not 0", async () => {
  for (const agent of ["claude", "codex"]) {
    const s = await starting(agent);
    assert.deepEqual({ state: s?.state, state_at: s?.state_at, input_at: s?.input_at }, { state: "starting", state_at: null, input_at: null }, agent);
    const { dir } = await run(agent, [], [], { settle: 100 });
    const ready = JSON.parse(readFileSync(join(dir, "agent", "state"), "utf8"));
    assert.equal(ready.input_at, null, agent);
    assert.ok(ready.state_at > 0, `${agent}: its state changed when it was ready`);
  }
});

test("Claude Code: a turn ending while a sub-agent runs isn't idle; idle is when it says so", async () => {
  // As recorded: a result while its sub-agent runs, the sub-agent's own
  // messages, its end, the reply, and idle once, at the end.
  const sub = { ...said("hi"), parent_tool_use_id: "toolu_1" };
  const { states, events } = await run("claude", [[
    state("running"), tasks("local_agent"), said("started"), result(), gate("agent"),
    sub, tasks(), said("all done"), result(), state("idle"),
  ]], [send()], { gates: { agent: (s) => s.state === "working" && s.background.includes("agent") } });
  assert.deepEqual(words(events), ["idle", "working", "idle"], "no idle in between");
  const end = states.at(-1);
  assert.equal(end.turns, 1, "one finished turn, not two");
  assert.deepEqual(end.background, []);
  assert.ok(states.some((s) => s.state === "working" && s.background.includes("agent")), "the sub-agent was running");
});

test("Claude Code: idle while a background command still runs, then a turn of its own when it ends", async () => {
  // As recorded: idle at once with the command running; it wakes when it's done.
  const { states, events } = await run("claude", [[
    state("running"), tasks("local_bash"), said("started"), 80, result(), state("idle"), gate("pause"),
    tasks(), state("running"), said("all done"), 80, result(), state("idle"),
  ]], [send()], { gates: { pause: (s) => s.state === "idle" && s.turns === 1 } });
  assert.deepEqual(words(events), ["idle", "working", "idle", "working", "idle"]);
  const pause = states.find((s) => s.state === "idle" && s.turns === 1);
  assert.deepEqual(pause.background, ["command"], "idle, with a command still running");
  assert.deepEqual(states.at(-1).background, []);
  assert.equal(states.at(-1).turns, 2);
});

test("Claude Code without session state (an older one): a turn's end is idle, as before", async () => {
  const { states, events } = await run("claude", [[said("hi"), 100, result()]], [send()]);
  assert.deepEqual(words(events), ["idle", "working", "idle"]);
  assert.equal(states.at(-1).turns, 1);
});

const toolResult = (text) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: text }] } });
const idle = (turns, more = {}) => ({ state: "idle", turns, asks: [], background: [], queued: 0, stopped: false, ...more });

test("Claude Code's question, as recorded: waiting once it has asked, with the question in the state; answered, gone", async () => {
  // As recorded: requires_action comes just before the question it's for.
  const q = { questions: [{ question: "Tea or coffee?", header: "Drink", options: [{ label: "Tea" }, { label: "Coffee" }] }] };
  const answer = { ...q, answers: { "Tea or coffee?": "Tea" } };
  const { states, events, requests } = await run("claude", [[
    state("running"), said("Asking"), state("requires_action"),
    askOf("r1", "AskUserQuestion", q, { display_name: "AskUserQuestion", requires_user_interaction: true }), "answer",
    state("running"), toolResult("Tea"), said("Tea"), result({ result: "Tea", queued_turn_count: 0 }), state("idle"),
  ]], [send(), { c: "answer", id: "r1", behavior: "allow", updatedInput: answer, when: (s) => s.state === "waiting" }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "ask r1", "status waiting", "asked r1", "status working", "status idle"],
    "waiting once the question is here, not at requires_action");
  assert.deepEqual([...new Set(states.filter((s) => s.state === "waiting").map((s) => JSON.stringify(s.asks)))],
    [JSON.stringify([{ id: "r1", text: "Tea or coffee?" }])], "never waiting without the question");
  assert.deepEqual(settled(states.at(-1)), idle(1));
  assert.equal(events.find((e) => e.t === "ask").blocking, true);
  assert.deepEqual(requests.filter((r) => r.type === "control_response"),
    [{ type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: answer } } }]);
  const answered = states.filter((s) => s.input_at).map((s) => s.input_at);
  assert.ok(answered.at(-1) > answered[0], "answering is the person's word too");
});

test("Claude Code: requires_action for a request Sheepy refuses isn't waiting on the person (its protocol's request_user_dialog; not recorded)", async () => {
  const { states, events, requests } = await run("claude", [[
    state("running"), state("requires_action"), { type: "control_request", request_id: "d1", request: { subtype: "request_user_dialog" } },
    state("running"), said("ok"), result(), state("idle"),
  ]], [send()]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle"]);
  assert.ok(!states.some((s) => s.state === "waiting"));
  assert.deepEqual(requests.filter((r) => r.type === "control_response"),
    [{ type: "control_response", response: { subtype: "error", request_id: "d1", error: "not supported by Sheepy" } }]);
});

test("Claude Code: a question it withdraws goes (its protocol's control_cancel_request; not recorded)", async () => {
  // Claude Code 2.1.351 has no `non_blocking` on can_use_tool: every question blocks.
  const { states, events } = await run("claude", [[
    state("running"), bash("r1", "npm publish"), gate("waiting"),
    { type: "control_cancel_request", request_id: "r1" }, said("ok"), result(), state("idle"),
  ]], [send()], { gates: { waiting: (s) => s.state === "waiting" } });
  assert.deepEqual(settled(states.find((s) => s.state === "waiting")), { ...idle(0), state: "waiting", asks: [{ id: "r1", text: "Wants to run npm publish" }] });
  assert.deepEqual(trail(events), ["status idle", "status working", "ask r1", "status waiting", "asked r1 cancelled", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Claude Code: the person stopping it, as recorded: stopped until their next message, and not an error", async () => {
  // As recorded: the stop ends the turn with error_during_execution, is_error: true.
  const sleep = { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 30" } }] } };
  const { states, events, requests, statuses } = await run("claude", [
    [state("running"), sleep, "interrupt", toolResult("The user doesn't want to proceed with this tool use."),
      { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } },
      result({ subtype: "error_during_execution", is_error: true, queued_turn_count: 0, terminal_reason: "aborted_tools" }), state("idle")],
    [state("running"), said("done"), result(), state("idle")],
  ], [send(), { c: "interrupt", when: (s) => s.state === "working" }, { ...send("again"), when: (s) => s.state === "idle" && s.stopped }], { hold: { sent: true } });
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"], "no error for the person's own stop");
  assert.deepEqual(statuses, [{ state: "idle", stopped: false, asks: [] }, { state: "working", stopped: false, asks: [] },
    { state: "idle", stopped: true, asks: [] }, { state: "working", stopped: false, asks: [] }, { state: "idle", stopped: false, asks: [] }],
  "stopped before the Stop reaches it, however quick its turn's end");
  assert.deepEqual(settled(states.find((s) => s.stopped && s.state === "idle")), idle(1, { stopped: true }));
  assert.deepEqual(settled(states.at(-1)), idle(2), "a new message is new work");
  assert.deepEqual(requests.filter((r) => r.type === "control_request").map((r) => r.request.subtype), ["initialize", "mcp_status", "interrupt"]);
});

test("Claude Code: a turn that ends for an error when the person didn't stop it is one", async () => {
  const { events } = await run("claude", [[state("running"), result({ subtype: "error_during_execution", is_error: true }), state("idle")]], [send()]);
  assert.deepEqual(trail(events), ["status idle", "status working", "error error_during_execution", "status idle"]);
});

test("Claude Code: a Stop hides only its own turn's error_during_execution", async () => {
  const working = (s) => s.state === "working";
  const pause = (s) => s.state === "idle" && s.turns === 1;
  const [unended, idleStop, after, other] = await Promise.all([
    // A Stop that didn't end a turn: the person's next message is new work.
    run("claude", [[state("running"), said("on it"), "interrupt"], [ede({ result: "API Error: 500" }), state("idle")]],
      [send(), { c: "interrupt", when: working }, { ...send("again"), when: (s) => s.stopped }]),
    // A Stop while idle, with a background command; the turn it starts on its own fails.
    run("claude", [[state("running"), tasks("local_bash"), said("started"), result(), state("idle"), gate("stopped"),
      tasks(), state("running"), ede({ result: "API Error: 500" }), state("idle")]],
    [send(), { c: "interrupt", when: pause }], { gates: { stopped: (s) => s.stopped } }),
    // The stopped turn's end, then a turn it starts on its own that fails.
    run("claude", [[state("running"), tasks("local_bash"), said("started"), "interrupt", ede(), state("idle"), gate("pause"),
      tasks(), state("running"), ede({ result: "API Error: 500" }), state("idle")]],
    [send(), { c: "interrupt", when: working }], { gates: { pause } }),
    // Another error, as the Stop lands.
    run("claude", [[state("running"), said("on it"), "interrupt", result({ subtype: "error_max_turns", is_error: true }), state("idle")]],
      [send(), { c: "interrupt", when: working }]),
  ]);
  assert.deepEqual(trail(unended.events), ["status idle", "status working", "error API Error: 500", "status idle"], "cleared by the next message");
  assert.deepEqual(trail(idleStop.events), ["status idle", "status working", "status idle", "status working", "error API Error: 500", "status idle"], "a Stop while idle stops nothing");
  assert.deepEqual(trail(after.events), ["status idle", "status working", "status idle", "status working", "error API Error: 500", "status idle"], "one turn only");
  assert.deepEqual(trail(other.events), ["status idle", "status working", "error error_max_turns", "status idle"], "only error_during_execution");
});

// As recorded (bgagent): after a turn's result, a sub-agent still runs and
// Claude Code says no idle, so the state reads working; once the sub-agent is
// done, Claude Code starts a turn of its own with `init`, and no `running`.
test("Claude Code: a Stop between turns, while a sub-agent runs, isn't a Stop of the turn it then starts itself: that turn's error shows, and it's new work", async () => {
  // Here the sub-agent is said after the result, so the Stop comes after the turn's end.
  const { states, events, requests } = await run("claude", [[
    state("running"), init, said("started"), result(), tasks("local_agent"), "interrupt", gate("stopped"),
    tasks(), init, said("agent done"), ede({ result: "API Error: 500" }), state("idle"),
  ]], [send(), { c: "interrupt", when: (s) => s.background.includes("agent") }], { gates: { stopped: (s) => s.stopped } });
  assert.deepEqual(settled(states.find((s) => s.stopped)), { ...idle(0), state: "working", background: ["agent"], stopped: true });
  assert.deepEqual(trail(events), ["status idle", "status working", "error API Error: 500", "status idle"], "its own turn's error is shown");
  assert.deepEqual(settled(states.at(-1)), idle(1), "not stopped: the person didn't stop that turn");
  assert.deepEqual(requests.filter((r) => r.type === "control_request").map((r) => r.request.subtype), ["initialize", "mcp_status", "interrupt"]);
});

test("Claude Code: a Stop as its turn ends well is over with that turn: the next turn it starts itself shows its error, and isn't stopped", async () => {
  const { states, events } = await run("claude", [[
    state("running"), init, tasks("local_bash"), said("started"), "interrupt", result(), state("idle"), gate("pause"),
    tasks(), state("running"), init, ede({ result: "API Error: 500" }), state("idle"),
  ]], [send(), { c: "interrupt", when: (s) => s.state === "working" }], { gates: { pause: (s) => s.state === "idle" && s.turns === 1 } });
  assert.deepEqual(settled(states.find((s) => s.state === "idle" && s.turns === 1)), idle(1, { background: ["command"], stopped: true }));
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "error API Error: 500", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// Not recorded: what Claude Code does with a question open when the person
// stops it. It withdraws questions (control_cancel_request); here before its
// turn's end, and after it.
test("Claude Code: the person stopping it while a question is open: no error, and the question goes, before or after it's idle", async () => {
  const waiting = (s) => s.state === "waiting";
  const withdraw = { type: "control_cancel_request", request_id: "r1" };
  const [before, after] = await Promise.all([
    run("claude", [[state("running"), init, bash("r1", "make deploy"), "interrupt", withdraw, ede(), state("idle")]],
      [send(), { c: "interrupt", when: waiting }]),
    run("claude", [[state("running"), init, bash("r1", "make deploy"), "interrupt", ede(), state("idle"), gate("idle"), withdraw]],
      [send(), { c: "interrupt", when: waiting }], { gates: { idle: (s) => s.state === "idle" && s.turns === 1 } }),
  ]);
  assert.deepEqual(trail(before.events), ["status idle", "status working", "ask r1", "status waiting", "asked r1 cancelled", "status working", "status idle"]);
  assert.deepEqual(trail(after.events), ["status idle", "status working", "ask r1", "status waiting", "status idle", "asked r1 cancelled"]);
  for (const [how, { states, requests }] of [["before", before], ["after", after]]) {
    assert.deepEqual(settled(states.at(-1)), idle(1, { stopped: true }), `${how}: idle, not working, once the question goes`);
    assert.deepEqual(requests.filter((r) => r.type === "control_request").map((r) => r.request.subtype), ["initialize", "mcp_status", "interrupt"], how);
  }
});

// HOLD stops the reader as it lists a new question; the person's message,
// sent then, waits for that list, so it never says working over the question.
test("Claude Code: a message sent as a question is being listed waits for the list", async () => {
  const { states, events, requests, stderr, held } = await run("claude", [[
    state("running"), init, bash("r1", "make deploy"), "answer", state("running"), said("deployed"), result(), state("idle"),
  ]], [send(), { c: "answer", id: "r1", behavior: "allow", when: (s) => s.state === "waiting" }],
  { hold: { hold: { at: "asking", thread: "reader", write: send("also"), until: "status:waiting" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited", "the list, then the message");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask r1", "status waiting", "asked r1", "status working", "status idle"]);
  assert.deepEqual(requests.filter((r) => r.type === "user").map((r) => r.message.content), ["go", "also"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Claude Code: while a question is open it stays waiting, when it says it's running and when the person sends another message (not recorded)", async () => {
  const { states, events, requests } = await run("claude", [[
    state("running"), bash("r1", "make deploy"), state("running"), "answer", state("running"), said("deployed"), result(), state("idle"),
  ]], [send(), { ...send("also"), when: (s) => s.state === "waiting" }, { c: "answer", id: "r1", behavior: "allow", when: (s) => s.state === "waiting" }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "ask r1", "status waiting", "asked r1", "status working", "status idle"]);
  assert.deepEqual(requests.filter((r) => r.type === "user").map((r) => r.message.content), ["go", "also"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Claude Code: messages it has queued are counted (queued_turn_count; not recorded: a message sent mid-turn was taken into that turn, with 0)", async () => {
  const { states } = await run("claude", [[
    state("running"), said("working on it"), result({ queued_turn_count: 1 }), gate("queued"), said("next"), result({ queued_turn_count: 0 }), state("idle"),
  ]], [send()], { gates: { queued: (s) => s.queued === 1 } });
  assert.deepEqual(settled(states.find((s) => s.queued === 1)), { ...idle(0), state: "working", queued: 1 });
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: a retried error isn't an error; a final one is", async () => {
  const { events } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    note("error", { threadId: "main", turnId: "T1", willRetry: true, error: { message: "stream disconnected, retrying" } }),
    note("error", { threadId: "main", turnId: "T1", willRetry: false, error: { message: "usage limit reached" } }),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "failed", error: { message: "usage limit reached" } } }),
  ]], [send()]);
  const errors = events.filter((e) => e.t === "error").map((e) => e.text);
  assert.ok(!errors.some((t) => t.includes("retrying")), "retried: not one");
  assert.ok(errors.includes("usage limit reached"));
});

test("Codex: a withdrawn question goes, and a turn that ended stays idle", async () => {
  // The turn's end and then serverRequest/resolved, with request id 0, as recorded.
  const { states, events } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    approval(90, "make deploy"), gate("waiting"),
    note("serverRequest/resolved", { threadId: "main", requestId: 90 }), 80,
    ask(91, "item/tool/requestUserInput", { threadId: "main", turnId: "T1", itemId: "i2", isBlocking: false, questions: [{ id: "q", header: "h", question: "Any notes?" }] }), 80,
    ask(0, "item/fileChange/requestApproval", { threadId: "main", turnId: "T1", itemId: "i3" }), gate("second"),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } }),
    note("serverRequest/resolved", { threadId: "main", requestId: 0 }),
  ]], [send()], { gates: { waiting: (s) => s.state === "waiting", second: (s) => s.asks.some((a) => a.id === 0) } });
  assert.deepEqual(states.find((s) => s.state === "waiting").asks, [{ id: 90, text: "Wants to run make deploy" }]);
  assert.equal(events.find((e) => e.t === "ask" && e.id === 91).blocking, false);
  assert.ok(!states.some((s) => s.asks.some((a) => a.id === 91)), "one it goes on without isn't asked");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask 90", "status waiting", "asked 90 cancelled", "status working",
    "ask 91", "ask 0", "status waiting", "asked 0 cancelled", "status idle"], "the turn's end withdraws its question; the resolved after it is nothing new");
  assert.deepEqual(settled(states.at(-1)), idle(1), "resolved after the turn ended: still idle, not working");
});

test("Codex: the main turn's end withdraws its own questions; a sub-agent's still waits on the person", async () => {
  const { states, events } = await run("codex", [[
    turn("main", "T1"), turn("sub-1", "S1"), approval(0, "make main"), subApproval(5, "make sub"), gate("both"),
    turn("main", "T1", "completed"), "answer", turn("sub-1", "S1", "completed"), note("serverRequest/resolved", { threadId: "main", requestId: 0 }),
  ]], [send(), { c: "answer", id: 5, behavior: "allow", when: (s) => s.state === "waiting" && s.turns === 1 }], { gates: { both: (s) => s.asks.length === 2 } });
  assert.deepEqual(settled(states.find((s) => s.turns === 1)), { ...idle(1), state: "waiting", asks: [{ id: 5, text: "Wants to run make sub" }], background: ["agent"] },
    "never idle while it lists a question");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask 0", "status waiting", "ask 5", "asked 0 cancelled", "asked 5", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: a sub-agent's approval after the main turn ended, answered or withdrawn, leaves it idle", async () => {
  const script = (end) => [[turn("main", "T1"), turn("sub-1", "S1"), turn("main", "T1", "completed"), subApproval(5, "make sub"), ...end, turn("sub-1", "S1", "completed")]];
  const waiting = (s) => s.state === "waiting";
  const [answered, withdrawn] = await Promise.all([
    run("codex", script(["answer"]), [send(), { c: "answer", id: 5, behavior: "allow", when: waiting }]),
    run("codex", script([gate("waiting"), note("serverRequest/resolved", { threadId: "sub-1", requestId: 5 })]), [send()], { gates: { waiting } }),
  ]);
  assert.deepEqual(trail(answered.events), ["status idle", "status working", "status idle", "ask 5", "status waiting", "asked 5", "status idle"]);
  assert.deepEqual(trail(withdrawn.events), ["status idle", "status working", "status idle", "ask 5", "status waiting", "asked 5 cancelled", "status idle"]);
  for (const { states } of [answered, withdrawn]) assert.deepEqual(settled(states.at(-1)), idle(1), "not working: no turn of its own runs");
});

test("Codex: a turn of its own while a sub-agent's question is open still waits on the person", async () => {
  const { states, events } = await run("codex", [
    [turn("main", "T1"), turn("sub-1", "S1"), turn("main", "T1", "completed"), subApproval(5, "make sub")],
    [turn("main", "T2"), "answer", turn("sub-1", "S1", "completed"), turn("main", "T2", "completed")],
  ], [send(), { ...send("again"), when: (s) => s.state === "waiting" }, { c: "answer", id: 5, behavior: "allow" }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "ask 5", "status waiting", "asked 5", "status working", "status idle"],
    "never working while it lists a question");
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

test("Codex: a sub-agent's thread is background work, not this session's turns", async () => {
  const { states } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    note("turn/started", { threadId: "sub-1", turn: { id: "S1" } }),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } }), gate("pause"),
    note("turn/completed", { threadId: "sub-1", turn: { id: "S1", status: "completed" } }),
  ]], [send()], { gates: { pause: (s) => s.state === "idle" && s.turns === 1 } });
  const pause = states.find((s) => s.state === "idle" && s.turns === 1 && s.background.length);
  assert.deepEqual(pause?.background, ["agent"], "idle, its sub-agent still at work");
  const end = states.at(-1);
  assert.deepEqual(end.background, []);
  assert.equal(end.turns, 1, "the sub-agent's turn isn't one of this session's");
});

test("Codex: the person stopping a turn as it runs: stopped until their next message, however the turn ends", async () => {
  // Its name, said once the turn has started: the Stop goes only then, so the turn it stops is known.
  const running = (s) => s.title === "Busy";
  const stopping = (end) => run("codex", [
    [turn("main", "T1"), note("thread/name/updated", { threadId: "main", threadName: "Busy" }), "interrupt", turn("main", "T1", end)],
    [turn("main", "T2"), turn("main", "T2", "completed")],
  ], [send(), { c: "interrupt", when: running }, { ...send("again"), when: (s) => s.state === "idle" && s.stopped }], { hold: { sent: true } });
  const [interrupted, completed] = await Promise.all([stopping("interrupted"), stopping("completed")]);
  for (const [how, { states, events, requests, statuses }] of [["interrupted", interrupted], ["completed", completed]]) {
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: "T1" }], how);
    assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"], how);
    assert.deepEqual(statuses, [{ state: "idle", stopped: false, asks: [] }, { state: "working", stopped: false, asks: [] },
      { state: "idle", stopped: true, asks: [] }, { state: "working", stopped: false, asks: [] }, { state: "idle", stopped: false, asks: [] }],
    `${how}: stopped before the Stop reaches it`);
    assert.deepEqual(settled(states.at(-1)), idle(2), `${how}: a new message is new work`);
  }
});

test("Codex: /compact is working before it's asked for, so a quick one ends idle", async () => {
  const { states, events, requests } = await run("codex", [[turn("main", "C1"), turn("main", "C1", "completed")]],
    [send("/compact")], { hold: { sent: true } });
  assert.deepEqual(requests.filter((r) => r.method === "thread/compact/start").map((r) => r.params), [{ threadId: "main" }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

// The helper says it's working before it writes the message or answer that
// starts the agent: an agent quicker than the helper's next line then
// doesn't leave it "working" after the turn has ended.
test("Claude Code: a turn that's over before the helper goes on still ends idle, after a message and after an answer", async () => {
  const [message, answer] = await Promise.all([
    run("claude", [[state("running"), said("done"), result(), state("idle")]], [send()], { hold: { sent: true } }),
    run("claude", [[state("running"), bash("r1", "ls"), "answer", state("running"), said("listed"), result(), state("idle")]],
      [send(), { c: "answer", id: "r1", behavior: "allow", when: (s) => s.state === "waiting" }], { hold: { sent: true } }),
  ]);
  assert.deepEqual(trail(message.events), ["status idle", "status working", "status idle"]);
  assert.deepEqual(trail(answer.events), ["status idle", "status working", "ask r1", "status waiting", "asked r1", "status working", "status idle"]);
  for (const { states } of [message, answer]) assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: a turn that's over before the helper goes on still ends idle, after a message and after an answer", async () => {
  const [message, answer] = await Promise.all([
    run("codex", [[turn("main", "T1"), turn("main", "T1", "completed")]], [send()], { hold: { sent: true } }),
    run("codex", [[turn("main", "T1"), approval(5, "make"), "answer", turn("main", "T1", "completed")]],
      [send(), { c: "answer", id: 5, behavior: "allow", when: (s) => s.state === "waiting" }], { hold: { sent: true } }),
  ]);
  assert.deepEqual(trail(message.events), ["status idle", "status working", "status idle"]);
  assert.deepEqual(trail(answer.events), ["status idle", "status working", "ask 5", "status waiting", "asked 5", "status working", "status idle"]);
  for (const { states } of [message, answer]) assert.deepEqual(settled(states.at(-1)), idle(1));
});

// A question arriving while the person answers another: the helper's
// reader thread lists the questions (asking()) while its commands thread
// takes the answered one away. HOLD stops the reader in the middle of that
// list until the answer has been handled, so the two always meet there.
test("Claude Code: a question arriving as the person answers another; both reach it, and the helper keeps reading", async () => {
  const { states, events, requests, stderr, held } = await run("claude", [[
    state("running"), bash("r1", "echo one"), bash("r2", "echo two"), "answer", "answer",
    state("running"), said("done"), result(), state("idle"),
  ]], [send(), { c: "answer", id: "r2", behavior: "allow", when: (s) => s.asks.length === 1 && s.asks[0].id === "r2" }],
  { hold: { hold: { at: "asking", thread: "reader", nth: 2, write: { c: "answer", id: "r1", behavior: "allow" }, until: "asked" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited", "the list and the answer, one at a time");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask r1", "status waiting", "ask r2", "asked r1", "asked r2", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
  assert.deepEqual(requests.filter((r) => r.type === "control_response").map((r) => r.response), [
    { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { command: "echo one" } } },
    { subtype: "success", request_id: "r2", response: { behavior: "allow", updatedInput: { command: "echo two" } } },
  ]);
});

test("Codex: an approval arriving as the person answers another; both reach it, and the helper keeps reading", async () => {
  const { states, events, requests, stderr, held } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }), approval(90, "make one"), approval(91, "make two"), "answer", "answer",
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } }),
  ]], [send(), { c: "answer", id: 91, behavior: "allow", when: (s) => s.asks.length === 1 && s.asks[0].id === 91 }],
  { hold: { hold: { at: "asking", thread: "reader", nth: 2, write: { c: "answer", id: 90, behavior: "allow" }, until: "asked" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited", "the list and the answer, one at a time");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask 90", "status waiting", "ask 91", "asked 90", "asked 91", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
  assert.deepEqual(requests.filter((r) => "result" in r && !("method" in r)), [
    { jsonrpc: "2.0", id: 90, result: { decision: "accept" } },
    { jsonrpc: "2.0", id: 91, result: { decision: "accept" } },
  ]);
});

// The person answering one question as another arrives: HOLD stops the
// commands thread as it lists the questions left, and lets the agent ask
// its next one. The reader can't add it until that list is written.
test("Claude Code: a question arriving as the person's answer is written into the state waits for it", async () => {
  const { states, events, stderr, held } = await run("claude", [[
    state("running"), bash("r1", "echo one"), bash("r2", "echo two"), gate("go"), bash("r3", "echo three"), "answer", "answer", "answer",
    state("running"), said("done"), result(), state("idle"),
  ]], [send(), { c: "answer", id: "r1", behavior: "allow", when: (s) => s.asks.length === 2 },
    { c: "answer", id: "r2", behavior: "allow", when: (s) => s.asks.some((a) => a.id === "r3") }, { c: "answer", id: "r3", behavior: "allow" }],
  { hold: { hold: { at: "asking", thread: "main", open: "go", until: "ask" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited", "the answer's list, then the new question");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask r1", "status waiting", "ask r2", "asked r1", "ask r3", "asked r2", "asked r3", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: an approval arriving as the person's answer is written into the state waits for it", async () => {
  const { states, events, stderr, held } = await run("codex", [[
    turn("main", "T1"), approval(90, "make one"), approval(91, "make two"), gate("go"), approval(92, "make three"), "answer", "answer", "answer",
    turn("main", "T1", "completed"),
  ]], [send(), { c: "answer", id: 90, behavior: "allow", when: (s) => s.asks.length === 2 },
    { c: "answer", id: 91, behavior: "allow", when: (s) => s.asks.some((a) => a.id === 92) }, { c: "answer", id: 92, behavior: "allow" }],
  { hold: { hold: { at: "asking", thread: "main", open: "go", until: "ask" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited", "the answer's list, then the new approval");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask 90", "status waiting", "ask 91", "asked 90", "ask 92", "asked 91", "asked 92", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

// Its status events in the order its state changed, whichever thread
// changed it: HOLD stops one thread inside Helper.set, and the other's change
// waits for it.
test("Claude Code: a message sent as a turn's end is written: idle, then working, in that order", async () => {
  const { states, events, held } = await run("claude", [
    [state("running"), said("done"), result(), state("idle")],
    [state("running"), said("again"), result(), state("idle")],
  ], [send()], { hold: { hold: { at: "emit:status:idle", thread: "reader", nth: 2, write: send("again"), until: "status:working" } } });
  assert.equal(held, "waited", "the idle's status event, then the message's");
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

test("Claude Code: a turn ending as the person sends another message mid-turn still ends idle", async () => {
  const { states, events, held } = await run("claude", [[state("running"), said("on it"), gate("go"), result(), state("idle")]],
    [send(), { ...send("also"), when: (s) => s.state === "working" }],
    { hold: { hold: { at: "set:working", thread: "main", nth: 2, open: "go", until: "status:idle" } } });
  assert.equal(held, "waited", "the message's change, then the turn's end");
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

// Once the agent is gone, nothing waits on the person and nothing runs.
const gone = { state: "exited", turns: 0, asks: [], background: [], queued: 0, stopped: false };

// HOLD stops the reader as it says the agent has quit: the helper says
// "exited" only after it.
const lastWord = { hold: { at: "emit:exit", thread: "reader", until: "status:exited" } };

test("Claude Code: once it has quit or been stopped, its state has no questions, background work or queued messages left", async () => {
  const busy = (s) => s.state === "waiting" && s.asks.length === 1 && s.background.length === 2 && s.queued === 1;
  const script = (end) => [[state("running"), tasks("local_bash", "local_agent"), result({ queued_turn_count: 1 }), bash("r1", "make deploy"), ...end]];
  const [quit, stopped] = await Promise.all([
    run("claude", script([gate("busy"), "exit"]), [send()], { gates: { busy }, hold: lastWord }),
    run("claude", script([]), [send(), { c: "stop", when: busy }], { hold: lastWord }),
  ]);
  for (const [how, { states, events, held }] of [["quit", quit], ["stopped", stopped]]) {
    assert.ok(states.some(busy), `${how}: a question, background work and a queued message first`);
    assert.equal(held, "waited", `${how}: the agent's end, then exited`);
    assert.deepEqual(settled(states.at(-1)), gone, how);
    assert.deepEqual(trail(events).slice(-2), [`exit ${how === "quit" ? 1 : 0}`, "status exited"], how);
  }
});

test("Codex: once it has quit or been stopped, its state has no questions, sub-agents or queued messages left", async () => {
  const busy = (s) => s.state === "waiting" && s.asks.length === 1 && s.background.length === 1 && s.queued === 1;
  const script = (end) => [[turn("main", "T1"), turn("sub-1", "S1"), approval(7, "make deploy"), ...end]];
  const queue = { ...send("next"), when: (s) => s.asks.length === 1 };
  const [quit, stopped] = await Promise.all([
    run("codex", script([gate("busy"), "exit"]), [send(), queue], { gates: { busy }, hold: lastWord }),
    run("codex", script([]), [send(), queue, { c: "stop", when: busy }], { hold: lastWord }),
  ]);
  for (const [how, { states, events, held }] of [["quit", quit], ["stopped", stopped]]) {
    assert.ok(states.some(busy), `${how}: an approval, a sub-agent and a queued message first`);
    assert.equal(held, "waited", `${how}: the agent's end, then exited`);
    assert.deepEqual(settled(states.at(-1)), gone, how);
    assert.deepEqual(trail(events).slice(-2), [`exit ${how === "quit" ? 1 : 0}`, "status exited"], how);
  }
});

test("the helper failing itself leaves no questions or background work in its state", async () => {
  const { states, events } = await run("claude", [[state("running"), tasks("local_bash"), bash("r1", "make deploy")]],
    [send(), { c: "send", text: "look", images: [{}], when: (s) => s.state === "waiting" && s.background.length === 1 }]);
  assert.deepEqual(settled(states.at(-1)), gone);
  assert.deepEqual(trail(events).slice(-2), ["error the helper stopped: 'data'", "status exited"]);
});

test("Codex: a message queued before the person stopped the turn is new work when it starts", async () => {
  const { states, events, requests } = await run("codex", [
    [note("turn/started", { threadId: "main", turn: { id: "T1" } }), note("turn/started", { threadId: "sub-1", turn: { id: "S1" } }), "interrupt",
      note("turn/completed", { threadId: "main", turn: { id: "T1", status: "interrupted" } }), note("turn/completed", { threadId: "sub-1", turn: { id: "S1", status: "completed" } })],
    [note("turn/started", { threadId: "main", turn: { id: "T2" } }), note("turn/completed", { threadId: "main", turn: { id: "T2", status: "completed" } })],
  ], [send(), { ...send("next"), when: (s) => s.background.length === 1 }, { c: "interrupt", when: (s) => s.queued === 1 }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(2), "the queued message's turn isn't the stopped one");
  assert.deepEqual(requests.filter((r) => r.method === "turn/start").map((r) => r.params.input), [[{ type: "text", text: "go" }], [{ type: "text", text: "next" }]]);
});

// Codex's schema: an MCP server's question carries a turnId only "if
// app-server could correlate one" (McpServerElicitationRequestParams).
const elicitation = (id) => ask(id, "mcpServer/elicitation/request", { threadId: "main", turnId: null, serverName: "auth", mode: "url",
  message: "Sign in to auth", url: "https://auth.example/sign-in", elicitationId: "e1", _meta: null });
const answers = (requests) => requests.filter((r) => "result" in r && !("method" in r));

test("Codex: a turn's end withdraws only the questions that turn asked; an MCP server's question with no turn stays answerable", async () => {
  const { states, events, requests } = await run("codex", [[
    turn("main", "T1"), approval(6, "make deploy"), elicitation(7), gate("both"), turn("main", "T1", "completed"), "answer",
  ]], [send(), { c: "answer", id: 7, behavior: "allow", result: { action: "accept", content: null }, when: (s) => s.state === "waiting" && s.turns === 1 }],
  { gates: { both: (s) => s.asks.length === 2 } });
  assert.deepEqual(settled(states.find((s) => s.turns === 1)), { ...idle(1), state: "waiting", asks: [{ id: 7, text: "Sign in to auth" }] },
    "the turn's own approval went with it; the MCP server's question is still listed");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask 6", "status waiting", "ask 7", "asked 6 cancelled", "asked 7", "status idle"]);
  assert.deepEqual(answers(requests), [{ jsonrpc: "2.0", id: 7, result: { action: "accept", content: null } }], "the person's answer reached it");
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: a sub-agent's turn end withdraws its questions too: idle once the main turn is over, working while it runs", async () => {
  const waiting = (s) => s.state === "waiting";
  const [afterMain, duringMain] = await Promise.all([
    run("codex", [[turn("main", "T1"), turn("sub-1", "S1"), subApproval(5, "make sub"), gate("waiting"), turn("main", "T1", "completed"), gate("pause"),
      turn("sub-1", "S1", "completed")]], [send()], { gates: { waiting, pause: (s) => s.turns === 1 } }),
    run("codex", [[turn("main", "T1"), turn("sub-1", "S1"), subApproval(5, "make sub"), gate("waiting"), turn("sub-1", "S1", "completed"), gate("subDone"),
      turn("main", "T1", "completed")]], [send()], { gates: { waiting, subDone: (s) => s.background.length === 0 && s.asks.length === 0 } }),
  ]);
  assert.deepEqual(settled(afterMain.states.find((s) => s.turns === 1)), { ...idle(1), state: "waiting", asks: [{ id: 5, text: "Wants to run make sub" }], background: ["agent"] });
  assert.deepEqual(trail(afterMain.events), ["status idle", "status working", "ask 5", "status waiting", "asked 5 cancelled", "status idle"]);
  assert.deepEqual(trail(duringMain.events), ["status idle", "status working", "ask 5", "status waiting", "asked 5 cancelled", "status working", "status idle"]);
  for (const { states } of [afterMain, duringMain]) assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: a refused turn says why and still waits while a sub-agent's question is listed; a refused /compact isn't working for good", async () => {
  // Its name, said after the refusal, says the helper has read it.
  const refused = ["refuse", note("thread/name/updated", { threadId: "main", threadName: "Refused" })];
  const [message, compact] = await Promise.all([
    run("codex", [[turn("main", "T1"), turn("sub-1", "S1"), turn("main", "T1", "completed"), subApproval(5, "make sub")], refused],
      [send(), { ...send("again"), when: (s) => s.state === "waiting" }, { c: "answer", id: 5, behavior: "allow", when: (s) => s.title === "Refused" }]),
    run("codex", [refused], [send("/compact")]),
  ]);
  assert.deepEqual(settled(message.states.find((s) => s.title === "Refused")),
    { ...idle(1), state: "waiting", asks: [{ id: 5, text: "Wants to run make sub" }], background: ["agent"] }, "never idle while it lists a question");
  assert.deepEqual(trail(message.events), ["status idle", "status working", "status idle", "ask 5", "status waiting", `error ${REFUSED}`, "asked 5", "status idle"]);
  assert.deepEqual(settled(message.states.at(-1)), idle(1, { background: ["agent"] }));
  assert.deepEqual(trail(compact.events), ["status idle", "status working", `error ${REFUSED}`, "status idle"]);
  assert.deepEqual(settled(compact.states.at(-1)), idle(0));
});

test("Codex: a message sent before Codex has answered the last turn/start waits for that turn, and starts once it ends or is refused", async () => {
  const gates = { queued: (s) => s.queued === 1 };
  const second = { ...send("second"), when: (s) => s.state === "working" };
  const [ended, refused] = await Promise.all([
    run("codex", [[gate("queued"), "reply", turn("main", "T1"), turn("main", "T1", "completed")], [turn("main", "T2"), turn("main", "T2", "completed")]],
      [send("first"), second], { gates }),
    run("codex", [[gate("queued"), "refuse"], [turn("main", "T2"), turn("main", "T2", "completed")]], [send("first"), second], { gates }),
  ]);
  for (const [how, { states, requests }] of [["ended", ended], ["refused", refused]]) {
    assert.deepEqual(settled(states.find((s) => s.queued === 1) ?? {}), { ...idle(0), state: "working", queued: 1 }, `${how}: queued, not a second turn/start`);
    assert.deepEqual(requests.filter((r) => r.method === "turn/start").map((r) => r.params.input), [[{ type: "text", text: "first" }], [{ type: "text", text: "second" }]], how);
  }
  assert.deepEqual(trail(ended.events), ["status idle", "status working", "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(ended.states.at(-1)), idle(2));
  assert.deepEqual(trail(refused.events), ["status idle", "status working", `error ${REFUSED}`, "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(refused.states.at(-1)), idle(1), "the refused turn isn't one of its turns");
});

test("Codex: a message sent before Codex has answered a queued message's turn/start waits for that turn too", async () => {
  // Its names say where it is: "Busy" in the first turn, "Next" once it's asked for the second.
  const { states, requests, events } = await run("codex", [
    [turn("main", "T1"), note("thread/name/updated", { threadId: "main", threadName: "Busy" }), gate("second"), turn("main", "T1", "completed")],
    [note("thread/name/updated", { threadId: "main", threadName: "Next" }), gate("third"), "reply", turn("main", "T2"), turn("main", "T2", "completed")],
    [turn("main", "T3"), turn("main", "T3", "completed")],
  ], [send("first"), { ...send("second"), when: (s) => s.title === "Busy" }, { ...send("third"), when: (s) => s.title === "Next" }],
  { gates: { second: (s) => s.queued === 1, third: (s) => s.title === "Next" && s.queued === 1 } });
  assert.deepEqual(settled(states.find((s) => s.title === "Next" && s.queued === 1) ?? {}), { ...idle(1), state: "working", queued: 1 });
  assert.deepEqual(requests.filter((r) => r.method === "turn/start").map((r) => r.params.input[0].text), ["first", "second", "third"]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(3));
});

// HOLD stops the commands thread as the turn ends: just before it queues the
// person's message, or just before it writes how many are queued. The turn's
// end then waits for it, and starts the message.
test("Codex: a message sent just as a turn ends is never left queued", async () => {
  const racing = (line) => run("codex", [
    [turn("main", "T1"), note("thread/name/updated", { threadId: "main", threadName: "Busy" }), gate("end"), turn("main", "T1", "completed")],
    [turn("main", "T2"), turn("main", "T2", "completed")],
  ], [send("first"), { ...send("second"), when: (s) => s.title === "Busy" }],
  { hold: { hold: { at: `line:${line}`, thread: "main", open: "end", until: "status:idle" } } });
  const [queueing, counting] = await Promise.all([racing("queue.append((text, images))"), racing("h.set(queued=len(queue))")]);
  for (const [how, { states, events, requests, stderr, held }] of [["queueing", queueing], ["counting", counting]]) {
    assert.equal(stderr, "", how);
    assert.equal(held, "waited", `${how}: the message is queued and counted, then the turn ends`);
    assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"], how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/start").map((r) => r.params.input), [[{ type: "text", text: "first" }], [{ type: "text", text: "second" }]], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

test("Codex: answering a sub-agent's question while Codex has yet to answer the person's turn/start is working, not idle", async () => {
  // Its name, said before it answers the turn/start, says the helper has asked for the turn.
  const { states, events } = await run("codex", [
    [turn("main", "T1"), turn("sub-1", "S1"), turn("main", "T1", "completed"), subApproval(5, "make sub")],
    [note("thread/name/updated", { threadId: "main", threadName: "Starting" }), gate("answered"), "reply", turn("main", "T2"), turn("sub-1", "S1", "completed"), turn("main", "T2", "completed")],
  ], [send(), { ...send("again"), when: (s) => s.state === "waiting" }, { c: "answer", id: 5, behavior: "allow", when: (s) => s.title === "Starting" }],
  { gates: { answered: (s) => s.title === "Starting" && s.asks.length === 0 } });
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "ask 5", "status waiting", "asked 5", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

test("Codex: /compact while a sub-agent's question is listed still waits on the person", async () => {
  const { states, events, requests } = await run("codex", [
    [turn("main", "T1"), turn("sub-1", "S1"), turn("main", "T1", "completed"), subApproval(5, "make sub")],
    [turn("main", "C1"), turn("main", "C1", "completed"), "answer", turn("sub-1", "S1", "completed")],
  ], [send(), { ...send("/compact"), when: (s) => s.state === "waiting" }, { c: "answer", id: 5, behavior: "allow", when: (s) => s.turns === 2 }]);
  assert.deepEqual(requests.filter((r) => r.method === "thread/compact/start").map((r) => r.params), [{ threadId: "main" }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "ask 5", "status waiting", "asked 5", "status idle"], "never working while it lists a question");
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

test("Codex: a Stop before Codex has answered the turn/start stops that turn once Codex names it, or leaves nothing behind when it's refused", async () => {
  const stopped = { stopped: (s) => s.stopped };
  const stop = { c: "interrupt", when: (s) => s.state === "working" };
  const [answered, refused] = await Promise.all([
    run("codex", [[gate("stopped"), "reply", turn("main", "T1"), "interrupt", turn("main", "T1", "interrupted")]], [send(), stop], { gates: stopped }),
    // Its name, said in the next turn, says that turn runs; a Stop left over would stop it.
    run("codex", [[gate("stopped"), "refuse"], [turn("main", "T2"), note("thread/name/updated", { threadId: "main", threadName: "Next" }), turn("main", "T2", "completed")]],
      [send(), stop, { ...send("again"), when: (s) => s.state === "idle" && s.stopped }], { gates: stopped }),
  ]);
  assert.deepEqual(settled(answered.states.find((s) => s.stopped) ?? {}), { ...idle(0), state: "working", stopped: true }, "stopped as the person pressed Stop");
  assert.deepEqual(answered.requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: "T1" }]);
  assert.deepEqual(trail(answered.events), ["status idle", "status working", "status idle"]);
  assert.deepEqual(settled(answered.states.at(-1)), idle(1, { stopped: true }));
  assert.deepEqual(refused.requests.filter((r) => r.method === "turn/interrupt"), [], "the refused turn never started; the next isn't stopped");
  assert.deepEqual(trail(refused.events), ["status idle", "status working", `error ${REFUSED}`, "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(refused.states.at(-1)), idle(1));
});

// HOLD stops the commands thread inside the Stop, once it has seen no turn
// named and before it keeps the Stop, while Codex names the turn and then
// says an error (the sign the reader has gone on). The naming waits for the
// Stop, so the Stop still stops that turn.
test("Codex: a Stop as Codex names the turn still stops it", async () => {
  const { states, events, requests, stderr, held } = await run("codex", [
    [gate("naming"), "reply", note("error", { error: { message: "named" }, willRetry: false }), turn("main", "T1"), "interrupt", turn("main", "T1", "interrupted")],
  ], [send(), { c: "interrupt", when: (s) => s.state === "working" }],
  { hold: { hold: { at: "line:stop_asked[0] = running is None and bool(starts)", thread: "main", open: "naming", until: "error" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited", "Codex naming the turn waits for the Stop");
  assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: "T1" }]);
  assert.deepEqual(trail(events), ["status idle", "status working", "error named", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1, { stopped: true }));
});

// The person also presses Stop before the compaction's turn has a name: it
// stops that turn, and only that one.
test("Codex: a message sent as /compact starts waits for the compaction's turn, as it would for any turn, even one that never says it started", async () => {
  const compacting = (compaction) => run("codex", [[gate("queued"), ...compaction], [turn("main", "T2"), turn("main", "T2", "completed")]],
    [send("/compact"), { ...send("next"), when: (s) => s.state === "working" }, { c: "interrupt", when: (s) => s.queued === 1 }],
    { gates: { queued: (s) => s.queued === 1 && s.stopped } });
  const [started, unsaid] = await Promise.all([compacting([turn("main", "C1"), turn("main", "C1", "completed")]), compacting([turn("main", "C1", "completed")])]);
  for (const [how, { states, events, requests }] of [["started", started], ["unsaid", unsaid]]) {
    assert.deepEqual(settled(states.find((s) => s.queued === 1) ?? {}), { ...idle(0), state: "working", queued: 1 }, `${how}: queued, not a second turn`);
    assert.deepEqual(requests.filter((r) => r.method === "thread/compact/start" || r.method === "turn/start").map((r) => r.method), ["thread/compact/start", "turn/start"], how);
    assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
  assert.deepEqual(started.requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: "C1" }], "the compaction is stopped once it's named");
  assert.deepEqual(unsaid.requests.filter((r) => r.method === "turn/interrupt"), [], "a Stop for a turn that ended unnamed doesn't stop the next");
});

test("Codex: /compact sent while a turn runs waits for it, as a message would", async () => {
  const { states, events, requests } = await run("codex", [
    [turn("main", "T1"), note("thread/name/updated", { threadId: "main", threadName: "Busy" }), gate("queued"), turn("main", "T1", "completed")],
    [turn("main", "C1"), turn("main", "C1", "completed")],
  ], [send(), { ...send("/compact now"), when: (s) => s.title === "Busy" }], { gates: { queued: (s) => s.queued === 1 } });
  assert.deepEqual(settled(states.find((s) => s.queued === 1) ?? {}), { ...idle(0), state: "working", queued: 1 });
  assert.deepEqual(events.filter((e) => e.t === "queue").map((e) => e.texts), [["/compact"], []]);
  assert.deepEqual(requests.filter((r) => r.method === "thread/compact/start" || r.method === "turn/start").map((r) => r.method), ["turn/start", "thread/compact/start"]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// What reached Codex to start a turn, in order: /compact's request, or the message's text.
const starts = (requests) => requests.filter((r) => r.method === "thread/compact/start" || r.method === "turn/start")
  .map((r) => r.method === "turn/start" ? r.params.input[0].text : COMPACT_SENT);
const COMPACT_SENT = "(compact)";
// Its states while a turn of its own (a /compact's) may run, through the
// next message's turn: working throughout, idle only at the end.
const workedThrough = ["status idle", "status working", "status idle"];
// Its states when the compaction's turn runs, then the next message's: working
// until the compaction ends, then again for the message.
const compactedThenRan = ["status idle", "status working", "status idle", "status working", "status idle"];
// A gate for the queued message having gone to Codex: queued, then not.
const wentOnce = () => { let queued = false; return (s) => { queued ||= s.queued === 1; return queued && s.queued === 0; }; };
// A gate for the queued message having gone to Codex and come back: queued, sent, queued again.
const cameBack = (_, events) => events.filter((e) => e.t === "queue").length >= 3;
// A message queued behind /compact, and the turn Codex then gives it.
const behindCompact = [send("/compact"), { ...send("hello"), when: (s) => s.state === "working" }];
const hellosTurn = [turn("main", "T2"), turn("main", "T2", "completed")];

// No recording has a Codex compaction. If Codex answers /compact ({}) and
// then names no turn, the queue waits for one only COMPACT_TURN_SECS (made
// short here); the session works all along, since the turn may yet come. The
// stand-in answers only once a message is queued behind it.
// The message's turn says it started, or only that it ended.
test("Codex: a /compact Codex answers without ever naming a turn doesn't hold the queue for good", async () => {
  const unnamed = (hellos) => run("codex", [[gate("queued"), "reply"], hellos], behindCompact,
    { gates: { queued: (s) => s.queued === 1 }, hold: { set: { COMPACT_TURN_SECS: 0.05 } } });
  const [said, unsaid] = await Promise.all([unnamed(hellosTurn), unnamed([turn("main", "T2", "completed")])]);
  for (const [how, { states, events, requests }] of [["said", said], ["unsaid", unsaid]]) {
    assert.deepEqual(settled(states.find((s) => s.queued === 1) ?? {}), { ...idle(0), state: "working", queued: 1 }, how);
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], how);
    assert.deepEqual(trail(events), workedThrough, `${how}: never idle while the compaction may run`);
    assert.deepEqual(settled(states.at(-1)), idle(1), `${how}: the /compact's start goes with the message's`);
  }
});

// Codex answers the /compact at once, so the wait for its turn runs from the
// answer (long here); the request's own short wait is then over and does
// nothing. HOLD keeps Codex from naming the turn until that wait has ended.
test("Codex: a /compact Codex answers in time waits for its turn from the answer, not the request", async () => {
  const { states, requests, stderr, held } = await run("codex", [[gate("queued"), gate("fired"), turn("main", "C1"), turn("main", "C1", "completed")], hellosTurn], behindCompact,
    { gates: { queued: (s) => s.queued === 1 },
      hold: { set: { COMPACT_ANSWER_SECS: 1, COMPACT_TURN_SECS: 600 }, hold: { at: "return:waited", thread: "reader", open: "fired", until: "exit" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited");
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], "the message waits for the compaction's end");
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// Its thread hung, say: the queue waits COMPACT_ANSWER_SECS (made short here)
// from the request, then goes on.
test("Codex: a /compact Codex never answers doesn't hold the queue for good", async () => {
  const { states, events, requests } = await run("codex", [["unanswered"], hellosTurn], behindCompact,
    { hold: { set: { COMPACT_ANSWER_SECS: 0.05 } } });
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(trail(events), workedThrough);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

// Codex names the compaction's turn only after the wait (made short here), so
// the queued message goes while the compaction runs, and Codex refuses it
// (the stand-in's NOT_STEERABLE): before naming the turn, or after. It goes
// back at the head of the queue, unsaid, and goes again once the turn ends.
test("Codex: a message Codex refuses while a compaction it names late runs goes again once the compaction ends", async () => {
  const late = (compaction) => run("codex", [[gate("queued"), "reply", ...compaction], hellosTurn], behindCompact,
    { gates: { queued: (s) => s.queued === 1, sent: wentOnce(), back: cameBack }, hold: { set: { COMPACT_TURN_SECS: 0.05 } } });
  const [refusedFirst, namedFirst] = await Promise.all([
    late(["busy", gate("back"), turn("main", "C1"), turn("main", "C1", "completed")]),
    late([gate("sent"), turn("main", "C1"), "busy", turn("main", "C1", "completed")]),
  ]);
  for (const [how, { states, events, requests }] of [["refused first", refusedFirst], ["named first", namedFirst]]) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "hello"], how);
    assert.deepEqual(events.filter((e) => e.t === "queue").map((e) => e.texts), [["hello"], [], ["hello"], []], `${how}: back at the head`);
    assert.deepEqual(trail(events), compactedThenRan, `${how}: no error, and never idle while the compaction runs`);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), [], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// The same with two messages queued: the refused one goes back ahead of the
// one queued after it.
test("Codex: a message Codex refuses while a compaction runs goes back ahead of those queued after it", async () => {
  const { states, events, requests } = await run("codex", [
    [gate("two"), "reply", "busy", turn("main", "C1"), turn("main", "C1", "completed")], hellosTurn, [turn("main", "T3"), turn("main", "T3", "completed")],
  ], [...behindCompact, { ...send("again"), when: (s) => s.queued === 1 }],
  { gates: { two: (s) => s.queued === 2 }, hold: { set: { COMPACT_TURN_SECS: 0.05 } } });
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "hello", "again"]);
  assert.deepEqual(events.filter((e) => e.t === "queue").map((e) => e.texts), [["hello"], ["hello", "again"], ["again"], ["hello", "again"], ["again"], []]);
  assert.deepEqual(settled(states.at(-1)), idle(3));
});

// Codex's final error ends the wait (a compaction it won't run), but Codex
// then runs one after all, and refuses the message that went. With no start
// of its own unnamed, the queue waits for the turn Codex runs.
test("Codex: a message Codex refuses while it runs a turn the helper doesn't know of waits for that turn's end", async () => {
  const error = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "oops" } });
  const { states, events, requests } = await run("codex", [
    [gate("queued"), "reply", error, "busy", gate("back"), turn("main", "C1"), turn("main", "C1", "completed")], hellosTurn,
  ], behindCompact, { gates: { queued: (s) => s.queued === 1, back: cameBack }, hold: { set: { COMPACT_TURN_SECS: 600 } } });
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "hello"]);
  assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), ["error oops"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// Codex's answers and its events go out on separate paths, so its refusal can
// come after the compaction's end: the message then goes again at once.
test("Codex: a message Codex refused while a compaction ran goes again at once when the refusal comes after the compaction's end", async () => {
  const late = (compaction) => run("codex", [[gate("queued"), "reply", gate("sent"), ...compaction, "busy"], hellosTurn], behindCompact,
    { gates: { queued: (s) => s.queued === 1, sent: wentOnce() }, hold: { set: { COMPACT_TURN_SECS: 0.05 } } });
  const [named, unnamed] = await Promise.all([late([turn("main", "C1"), turn("main", "C1", "completed")]), late([turn("main", "C1", "completed")])]);
  for (const [how, { states, events, requests }] of [["named", named], ["unnamed", unnamed]]) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "hello"], how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), [], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// Two /compacts, each waited out (COMPACT_ANSWER_SECS, short here; the three
// sends are queued at once), then the message, which Codex refuses: the
// compaction it runs may be either one. Codex then runs one turn, and its end
// sends the message again. Codex may also answer the first /compact late,
// after the second has gone; that answer leaves the second's wait as it is.
test("Codex: a message Codex refuses after two /compacts were waited out goes again once the turn Codex runs ends", async () => {
  const back = (_, events) => events.filter((e) => e.t === "queue").length >= 5;
  const twice = (first) => run("codex", [first, ["unanswered", gate("back"), turn("main", "C2"), turn("main", "C2", "completed")], hellosTurn],
    [send("/compact"), send("/compact"), send("hello")],
    { gap: 0, done: (s) => s.turns === 2, gates: { back, second: (_, events) => events.filter((e) => e.t === "queue").length >= 3 }, hold: { set: { COMPACT_ANSWER_SECS: 0.5, COMPACT_TURN_SECS: 600 } } });
  const [unanswered, late] = await Promise.all([twice(["unanswered"]), twice(["unanswered", gate("second"), "reply"])]);
  for (const [how, { states, events, requests }] of [["never answered", unanswered], ["answered late", late]]) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, COMPACT_SENT, "hello", "hello"], how);
    assert.deepEqual(events.filter((e) => e.t === "queue").map((e) => e.texts), [["/compact"], ["/compact", "hello"], ["hello"], [], ["hello"], []], how);
    assert.deepEqual(trail(events), compactedThenRan, `${how}: no error, and never idle while a compaction may run`);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// Codex checks a compaction before it starts its turn, and when it won't run
// one, says only a final error. That ends the wait at once: the wait is long
// here, so only the error can.
test("Codex: an error Codex says for a compaction it won't run shows, and ends the wait at once", async () => {
  const wont = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "Cannot start /compact" } });
  const { states, events, requests } = await run("codex", [[gate("queued"), "reply", wont], hellosTurn], behindCompact,
    { gates: { queued: (s) => s.queued === 1 }, hold: { set: { COMPACT_TURN_SECS: 600 } } });
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(trail(events), ["status idle", "status working", "error Cannot start /compact", "status idle", "status working", "status idle"]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

// Two /compacts Codex doesn't answer, each waited out (COMPACT_ANSWER_SECS,
// short here; HOLD opens the gate as the second wait ends), so the turn Codex
// then names is the first's. An error in a turn Codex has named is that
// turn's, not a sign the second won't run: the session works on through the
// first's end until the second's turn ends.
test("Codex: an error in a compaction's named turn leaves the /compact sent after it to run", async () => {
  const failed = note("error", { threadId: "main", turnId: "C1", willRetry: false, error: { message: "oops" } });
  const { states, events, requests, stderr } = await run("codex", [
    ["unanswered", gate("second"), turn("main", "C1"), failed, turn("main", "C1", "completed")],
    ["unanswered", turn("main", "C2"), turn("main", "C2", "completed")],
  ], [send("/compact"), { ...send("/compact"), when: (s) => s.state === "working" }],
  { hold: { set: { COMPACT_ANSWER_SECS: 0.05 }, hold: { at: "return:waited", thread: "reader", nth: 2, open: "second", until: "status:idle" } } });
  assert.equal(stderr, "");
  assert.deepEqual(starts(requests), [COMPACT_SENT, COMPACT_SENT]);
  assert.deepEqual(trail(events), ["status idle", "status working", "error oops", "status idle"], "working until the second's turn ends");
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// The compaction can also end before Codex's answer to /compact comes, after
// the next message's turn/start has gone. That answer isn't the message's,
// so a Stop then is kept for the message's turn, and stops it.
test("Codex: a /compact answered after its turn has ended leaves a Stop to the next message's turn", async () => {
  const answered = note("thread/name/updated", { threadId: "main", threadName: "Answered" });
  const { states, requests } = await run("codex", [
    [gate("queued"), turn("main", "C1", "completed"), gate("sent"), "reply", answered],
    [gate("stopped"), "reply", turn("main", "T2"), "interrupt", turn("main", "T2", "interrupted")],
  ], [...behindCompact, { c: "interrupt", when: (s) => s.title === "Answered" }],
  { gates: { queued: (s) => s.queued === 1, sent: wentOnce(), stopped: (s) => s.stopped } });
  assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: "T1" }], "hello's turn, as Codex's answer names it");
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(settled(states.at(-1)), idle(2, { stopped: true }));
});

// A Stop kept for a start goes with it: once Codex refuses the start, or the
// /compact's turn ends without a name, there is nothing left to stop. A turn
// Codex runs later that wasn't asked for from here (as after its error for a
// compaction it then runs after all) isn't stopped.
test("Codex: a Stop kept for a start Codex refused, or for a compaction that ended unnamed, stops no later turn", async () => {
  const later = [turn("main", "X1"), turn("main", "X1", "completed")];
  const kept = [{ c: "interrupt", when: (s) => s.state === "working" }];
  const gates = { stopped: (s) => s.stopped };
  const [refused, ended] = await Promise.all([
    run("codex", [[gate("stopped"), "refuse", ...later]], [send("hello"), ...kept], { gates }),
    run("codex", [[gate("stopped"), turn("main", "C1", "completed"), ...later]], [send("/compact"), ...kept], { gates }),
  ]);
  for (const [how, { states, events, requests }, ends] of [["refused", refused, 1], ["ended unnamed", ended, 2]]) {
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), [], how);
    assert.deepEqual(trail(events).at(-1), "status idle", how);
    assert.deepEqual(settled(states.at(-1)), idle(ends, { stopped: true }), how);
  }
});

// HOLD stops the wait's timer as it returns, having found a Stop kept (pressed
// before Codex answered), and opens the stand-in's gate: Codex then names the
// compaction's turn. The kept Stop stops it, and the queued message goes
// once it has ended, not on the timer's word.
test("Codex: a Stop kept as a /compact's wait ends sends nothing new, and stops the compaction once it's named", async () => {
  const { states, requests, stderr, held } = await run("codex", [
    [gate("stopped"), "reply", gate("fired"), turn("main", "C1"), "interrupt", turn("main", "C1", "interrupted")], hellosTurn,
  ], [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }],
  { gates: { stopped: (s) => s.queued === 1 && s.stopped },
    hold: { set: { COMPACT_ANSWER_SECS: 600, COMPACT_TURN_SECS: 0.05 }, hold: { at: "return:waited", thread: "reader", open: "fired", until: "exit" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited");
  const work = requests.filter((r) => ["thread/compact/start", "turn/interrupt", "turn/start"].includes(r.method));
  assert.deepEqual(work.map((r) => r.method === "turn/interrupt" ? `interrupt ${r.params.turnId}` : starts([r])[0]), [COMPACT_SENT, "interrupt C1", "hello"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// The same Stop, with a compaction Codex never names: HOLD sends the person's
// next message while the timer waits. It's new work: the queue goes on,
// oldest first, and the kept Stop doesn't stop it.
test("Codex: after a Stop kept as a /compact's wait ended, the person's next message starts the queue, and isn't stopped", async () => {
  const { states, requests, stderr, held } = await run("codex", [[gate("stopped"), "reply"], hellosTurn, [turn("main", "T3"), turn("main", "T3", "completed")]],
    [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }],
    { gates: { stopped: (s) => s.queued === 1 && s.stopped },
      hold: { set: { COMPACT_TURN_SECS: 0.05 }, hold: { at: "line:if not kept:", thread: "reader", write: send("again"), until: "queue" } } });
  assert.equal(stderr, "");
  assert.equal(held, "met", "the message went into the queue while the timer waited");
  assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), []);
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "again"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// HOLD stops the commands thread as the session ends, just before it stops
// Codex, and opens the stand-in's gate: Codex answers the /compact then, and
// its short wait ends while the helper is ending. No turn goes to Codex.
test("Codex: no queued message goes to Codex while the session ends", async () => {
  const { requests, stderr, held } = await run("codex", [[gate("closing"), "reply"], hellosTurn],
    [...behindCompact, { c: "stop", when: (s) => s.queued === 1 }],
    { hold: { set: { COMPACT_TURN_SECS: 0.05 }, hold: { at: "line:stop(p)", thread: "main", open: "closing", until: "exit" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited");
  assert.deepEqual(starts(requests), [COMPACT_SENT]);
});

// Codex's answer to a turn/start and its events go out on separate paths, so
// a turn can end before its answer comes. Its name, said after the answer,
// says the helper has read it. That answer is for a turn that's over: it
// doesn't hold the next message.
test("Codex: a turn that ends before Codex answers its turn/start doesn't hold the next message", async () => {
  const answered = note("thread/name/updated", { threadId: "main", threadName: "Answered" });
  const over = (events) => run("codex", [[...events, "reply", answered], hellosTurn],
    [send("first"), { ...send("hello"), when: (s) => s.title === "Answered" && s.state === "idle" }]);
  const [named, unnamed] = await Promise.all([over([turn("main", "T1"), turn("main", "T1", "completed")]), over([turn("main", "T1", "completed")])]);
  for (const [how, { states, requests }] of [["named", named], ["unnamed", unnamed]]) {
    assert.deepEqual(starts(requests), ["first", "hello"], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// The same, after Codex has dropped a /compact without a word: the queue's
// wait ended, the message went, and Codex took it. That turn is the message's,
// not the /compact's, so its end before its answer still frees the queue.
test("Codex: a message's turn that ends before its answer, after Codex dropped a /compact, doesn't hold the next message", async () => {
  const answered = note("thread/name/updated", { threadId: "main", threadName: "Answered" });
  const dropped = (events) => run("codex", [[gate("queued"), "reply"], [...events, "reply", answered], [turn("main", "T3"), turn("main", "T3", "completed")]],
    [...behindCompact, { ...send("again"), when: (s) => s.title === "Answered" && s.state === "idle" }],
    { gates: { queued: (s) => s.queued === 1 }, hold: { set: { COMPACT_TURN_SECS: 0.05 } } });
  const [named, unnamed] = await Promise.all([dropped([turn("main", "T2"), turn("main", "T2", "completed")]), dropped([turn("main", "T2", "completed")])]);
  for (const [how, { states, requests }] of [["named", named], ["unnamed", unnamed]]) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "again"], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// HOLD stops the reader as the thread comes, before the helper has it, and
// sends /compact then: it waits for the thread, as a message does.
test("Codex: a /compact sent before the thread is ready waits for it, as a message does", async () => {
  const { states, events, requests, stderr, held } = await run("codex", [[turn("main", "C1"), turn("main", "C1", "completed")]], [],
    { hold: { hold: { at: 'line:thread[0] = t.get("id")', thread: "reader", write: send("/compact"), until: "queue" } } });
  assert.equal(stderr, "");
  assert.equal(held, "met", "queued while the thread came");
  assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), []);
  assert.deepEqual(starts(requests), [COMPACT_SENT]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

// HOLD stops the reader at a compaction's end, which named no turn, just
// after it has ended the wait. The person's next message starts then, and
// the wait's timer fires (HOLD waits its second out): the timer must find the
// wait over, so a message sent before Codex answers that turn/start is queued.
test("Codex: a compaction that ends without naming its turn ends the wait, so its timer can't let a second turn through", async () => {
  const { states, requests, stderr, held } = await run("codex", [
    [turn("main", "C1", "completed")],
    [note("thread/name/updated", { threadId: "main", threadName: "First" }), gate("queued"), "reply", turn("main", "T2"), turn("main", "T2", "completed")],
    [turn("main", "T3"), turn("main", "T3", "completed")],
  ], [send("/compact"), { ...send("second"), when: (s) => s.title === "First" }],
  { gates: { queued: (s) => s.queued === 1 },
    hold: { set: { COMPACT_TURN_SECS: 0.2 }, hold: { at: `line:if t.get("status") == "failed":`, thread: "reader", write: send("first"), until: "exit" } } });
  assert.equal(stderr, "");
  assert.equal(held, "waited");
  assert.deepEqual(settled(states.find((s) => s.queued === 1) ?? {}), { ...idle(1), state: "working", queued: 1 }, "second waits for first's turn");
  assert.deepEqual(starts(requests), [COMPACT_SENT, "first", "second"]);
  assert.deepEqual(settled(states.at(-1)), idle(3));
});

test("Codex: messages queued behind a turn reach Codex in the order sent", async () => {
  const { states, events, requests } = await run("codex", [
    [turn("main", "T1"), note("thread/name/updated", { threadId: "main", threadName: "Busy" }), gate("three"), turn("main", "T1", "completed")],
    ...["T2", "T3", "T4"].map((id) => [turn("main", id), turn("main", id, "completed")]),
  ], [send("go"), ...["a", "b", "c"].map((text) => ({ ...send(text), when: (s) => s.title === "Busy" }))],
  { gates: { three: (s) => s.queued === 3 } });
  assert.deepEqual(events.filter((e) => e.t === "queue").map((e) => e.texts), [["a"], ["a", "b"], ["a", "b", "c"], ["b", "c"], ["c"], []]);
  assert.deepEqual(starts(requests), ["go", "a", "b", "c"]);
  assert.deepEqual(trail(events), ["status idle", ...Array(4).fill(["status working", "status idle"]).flat()]);
  assert.deepEqual(settled(states.at(-1)), idle(4));
});

// HOLD stops the reader as a turn ends, after it has cleared the turn and
// before it starts the next queued message, and sends one more message
// then: it waits behind those already queued.
test("Codex: a message sent as a turn ends waits behind the messages already queued", async () => {
  const { states, requests, stderr, held } = await run("codex", [
    [turn("main", "T1"), note("thread/name/updated", { threadId: "main", threadName: "Busy" }), gate("two"), turn("main", "T1", "completed")],
    ...["T2", "T3", "T4"].map((id) => [turn("main", id), turn("main", id, "completed")]),
  ], [send("go"), ...["a", "b"].map((text) => ({ ...send(text), when: (s) => s.title === "Busy" }))],
  { gates: { two: (s) => s.queued === 2 }, hold: { hold: { at: `line:if t.get("status") == "failed":`, thread: "reader", write: send("c"), until: "queue" } } });
  assert.equal(stderr, "");
  assert.equal(held, "met", "queued, while the turn's end waited");
  assert.deepEqual(starts(requests), ["go", "a", "b", "c"]);
  assert.deepEqual(settled(states.at(-1)), idle(4));
});

test("Codex: a turn it ends as interrupted is a stopped one, though no Stop came from here", async () => {
  const { states, events, requests } = await run("codex", [[turn("main", "T1"), turn("main", "T1", "interrupted")]], [send()]);
  assert.deepEqual(trail(events), ["status idle", "status working", "status idle"], "not an error");
  assert.deepEqual(settled(states.at(-1)), idle(1, { stopped: true }));
  assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), []);
});

test("what a question is about, in a line, for any kind of question", async () => {
  const { execFileSync } = await import("node:child_process");
  const cases = [
    ["AskUserQuestion", { questions: [{ question: "Tea\n or   coffee?" }] }, null, "Tea or coffee?"],
    ["ExitPlanMode", { plan: "# Plan\n..." }, null, "A plan is ready for review"],
    ["Question", { message: "Pick a region" }, null, "Pick a region"],
    ["Bash", { command: ["git", "push"] }, null, "Wants to run git push"],
    ["Edit", { files: ["/srv/shop/a.js", "/srv/shop/b.js", "/srv/shop/c.js", "/srv/shop/d.js"] }, null, "Edit: a.js, b.js, c.js"],
    ["Write", { file_path: "/srv/shop/x.md", content: "lots" }, null, "Write: /srv/shop/x.md"],
    ["Permissions", { permissions: {} }, "needs network access", "needs network access"],
    ["mcp__x__y", {}, null, "Wants to use mcp__x__y"],
    [null, "not a dict", null, "Wants to use a tool"],
  ];
  const py = `import json, sys; sys.path.insert(0, ${JSON.stringify(HELPER.replace(/\/[^/]+$/, ""))})
from sheepy_agent import ask_text
for tool, inp, reason in json.loads(sys.argv[1]): print(ask_text(tool, inp, reason))`;
  const out = execFileSync("python3", ["-c", py, JSON.stringify(cases.map(([a, b, c]) => [a, b, c]))], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }).trimEnd().split("\n");
  assert.deepEqual(out, cases.map((c) => c[3]));
  const long = execFileSync("python3", ["-c", py, JSON.stringify([["Bash", { command: "x".repeat(500) }, null]])], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }).trim();
  assert.equal([...long].length, 200, "cut to a notification's length");
  assert.ok(long.endsWith("…"));
});
