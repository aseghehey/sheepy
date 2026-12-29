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
import { mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, chmodSync, existsSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./scratch.js";
import { HELPER, HELPER_PARTS } from "./python.js";


// A script step that holds the stand-in until the test has seen the state
// its gate names (see run's \`gates\`), so a short-lived state is always
// seen, however slow the helper is. Gives up after GATE_SECONDS, noting it
// (<program>.gaveup), and run() then fails, naming the gate: its state never
// came. A guard against a test that
// would hang, not a measure: on a busy computer (the suites run in parallel)
// the helper can take many times longer than on an idle one.
const GATE_SECONDS = 30;
const GATE = `
def gate(step):
    deadline = time.time() + ${GATE_SECONDS}
    while not os.path.exists(base + "." + step[len("until:"):]) and time.time() < deadline:
        time.sleep(0.005)
    if not os.path.exists(base + "." + step[len("until:"):]):
        with open(base + ".gaveup", "a") as f:
            f.write(step[len("until:"):] + chr(10))
`;

// What a stand-in asks once it has played its last script: something the
// helper refuses at once (of Codex, a call of a tool of the client's own,
// which Sheepy never offers: NOT_OFFERED in agents/codex/run.py; any other
// request is a card for the person). The helper reads its agent's lines in order, so its refusal
// says it has read and acted on every line before it; the stand-in then
// writes <program>.drained, which run waits for. The refusal isn't kept
// with what the stand-in was sent.
const DRAINED = "drained";

// Claude Code: answers initialize, then for each message plays the next
// script: lines out, a gate, "answer" (until Sheepy answers a question),
// "interrupt" (until Sheepy asks it to stop, answered as recorded) or "exit"
// (it quits at once). After the last script, its DRAINED request.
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
    m = json.loads(line)
    if m.get("type") == "control_response" and m["response"].get("request_id") == "${DRAINED}":
        open(base + ".${DRAINED}", "w").close()
        continue
    seen.write(line); seen.flush()
    if m.get("type") == "control_request" and m["request"].get("subtype") == "initialize":
        out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {}}})
    elif m.get("type") == "user" and scripts:
        for step in scripts.pop(0):
            if isinstance(step, str) and step.startswith("until:"):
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
        if not scripts:
            out({"type": "control_request", "request_id": "${DRAINED}", "request": {"subtype": "${DRAINED}"}})
`;

// Codex's app-server: answers initialize and the thread, then plays a script
// for each turn/start (or /compact, a turn of its own): lines out, a gate,
// "answer" (until Sheepy answers one of its requests),
// "interrupt" (until Sheepy has asked it to stop the turn, or GATE_SECONDS), "nosteer",
// "steer", "found", "inject", "idcheck", "direct", "dropped" and "taken" (see
// below), "exit", "reply" (its answer to the request, there
// rather than first), "subreply" (the same, naming a turn of the request's
// own id that never starts, as Codex 0.120 to 0.147 answer a message steered
// into a turn that runs: turn_processor.rs:460-507 at 0.140),
// "refuse" (an error answer instead; its words are REFUSED) or "unanswered"
// (no answer at all). After the last script, its DRAINED request.
//
// As Codex 0.178 does, it handles a thread's requests (turn/start,
// thread/compact/start, turn/steer, turn/interrupt) one at a time, in the
// order sent, each once the one before is answered (codex-rs/
// app-server-protocol/src/protocol/common.rs:1198-1221, app-server/src/
// request_serialization.rs:58-80): one it never answers holds every later
// one. Its answer to a turn/start names the turn its script starts.
//
// A compaction whose script starts or ends a main-thread turn runs from its
// request until it says that turn ended: a turn/start then is refused as it
// comes, with Codex's words, as Codex 0.148 and later do (NOT_STEERABLE:
// core/src/session/turn_input.rs:1147-1158, answered as app-server/src/
// request_processors/turn_processor.rs:853-860). A compaction whose script
// has no such turn is one Codex rejects (with an error line in its script).
//
// A turn/steer is answered as Codex answers one whose id doesn't match
// (turn_processor.rs:1362-1385): "expected active turn id … but found
// `<the turn>`" while a turn runs, else "no active turn to steer". During a
// compaction it is answered once Codex has set the compaction up or rejected
// it: as its script says the turn started (or ended, for one that never says
// it started), or at the script's end.
//
// With "nosteer" in any of its scripts, this Codex doesn't know turn/steer:
// it answers every one with an error. With "steer" steps, each turn/steer
// waits for the next "steer" step to be answered, so a test can place the
// answer before or after a turn's events; one with no step left for it (the
// helper asks again once a turn that settled a /compact is stopped) is
// answered as without steps. A "found" step answers the
// turn/steer waiting for the compaction there, naming its turn before the
// script says it started: Codex sets the turn up before it looks at the
// steer, and says it started from the turn's own task, on another path
// (core/src/tasks/compact.rs:42).
//
// With "nosteer" and "inject" in its scripts, it plays Codex 0.96 to 0.119,
// which has no turn/steer (0.96 to 0.98: "unknown variant", message_processor.rs;
// 0.99 to 0.119: "input must not be empty", core/src/codex.rs:2661-2668 at
// 0.100). A turn/start during a compaction is answered with its request's
// id and taken into the compaction, which drops it (core/src/tasks/
// mod.rs:185-205 at 0.96, :396-425 at 0.119). A compaction script that never
// says its turn started plays 0.96 to 0.107: their app-servers drop core's
// TurnStarted (app-server/src/bespoke_event_handling.rs:122 at 0.96, :149
// at 0.105), and their turn/start says the turn it answered for started
// (codex_message_processor.rs turn_start at 0.96), so the stand-in says so
// for one it takes into the compaction. One that says it plays 0.108 to 0.119.
//
// With "nosteer" and "idcheck" in its scripts, it plays Codex 0.130 to
// 0.132: no turn/steer it answers usefully ("input must not be empty"), and a
// turn/interrupt for a turn that isn't the one running is refused:
// "expected active turn id … but found …", or "no active turn to interrupt"
// (app-server/src/request_processors/turn_processor.rs:1032-1042 at 0.130).
// After a "core" step it takes one while no turn is named, as Codex does
// once its core runs a turn the app-server hasn't noted yet (:1258-1273 at
// 0.140). "aborted:<turn>" says the compaction's turn started and ended as
// interrupted, its end noted first ("aborted:<turn>:<other>": with another
// turn noted as running), and "forget" notes the turn that runs as ended,
// unsaid.
// Older ones stop the turn that runs whatever the id; the stand-in answers
// every turn/interrupt for them, as for 0.148 and later.
//
// With "direct" in any of its scripts, it plays Codex 0.133 to 0.147. A
// turn/steer doesn't wait for the compaction to be set up: Codex runs it
// straight away, outside the thread's queue (app-server/src/
// request_processors/turn_processor.rs:819 at 0.140), so the stand-in
// answers it at once, before the compaction's turn has started. A turn/start
// during a compaction is answered with its request's id (turn_processor.rs:
// 460-507 at 0.140), and core drops it (core/src/session/handlers.rs:266-271
// at 0.140), here without a word: Codex's only word for it is the thread's
// status, systemError, which it sends when it likes, or not at all when the
// thread reads so already (app-server/src/thread_status.rs:145-180,
// :405-416). The message is lost: its turn never plays. A "dropped" step
// sets that status (bespoke_event_handling.rs:918-921, :942-944 at 0.140),
// as a failed turn does before its error. A "taken" step waits until it has
// answered a turn/start so (here or with "inject"), as a gate waits. It
// places a message the helper sends during the compaction before the
// compaction's end, as on a real Codex, whose compaction ends only after a
// call to the model (core/src/tasks/compact.rs:32-63 at 0.140). The tests
// of 0.133 to 0.147 add "idcheck": they check a Stop's turn id as 0.130 do
// (turn_interrupt_inner, turn_processor.rs:1246-1280 at 0.140).
//
// In any mode, "own:<X>" is a turn X that Codex starts on its own (0.140
// and 0.147 do on mail for an idle thread, core/src/tasks/mod.rs:452-470 at
// 0.140), not the compaction's: it runs, and says it started.
// "own:<X>:<C>" is the same, but by the time a request after the /compact
// reaches the thread, the compaction C has replaced X: Codex says X started,
// then handles the /compact queued behind it, so a Stop for X finds C
// (refused, with "idcheck", naming C). "steer:<X>" answers the turn/steer
// waiting for a "steer" step naming X, as Codex does when it answers while X
// runs and the client reads the answer after X's end. With "lateStop" in
// its scripts, a Stop it refuses during a compaction is answered once the
// compaction's script has said its turn ended, and a "stashed" step waits
// until it has refused one so. "stops:<n>" waits until it
// has read n Stops (turn/interrupt), answered or not; "stopRefused" waits
// until it has refused one for its turn id. A Stop Codex takes
// while the compaction's turn runs stops it: a message after it isn't
// refused or dropped for the compaction.
// "replaced:<X>:<C>" is the compaction C replacing it (spawn_task's
// abort_all_tasks(Replaced), :313 at 0.140): C is the turn that runs, so a
// turn/steer then finds it, and X ends as interrupted; C says it started
// later. With "lateRefuse" in its scripts, a turn/start it refuses as not
// steerable is answered only once the compaction's script has said its
// turn ended (the answer and the events go on separate paths). A "refused"
// step waits until it has refused one, as a gate waits.
const REFUSED = "refused by the stand-in";
const NOT_STEERABLE = "failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }";
const CODEX = `#!/usr/bin/env python3
import json, os, queue, sys, threading, time
base = sys.argv[0]${GATE}
scripts = json.load(open(base + ".script"))
nosteer = any("nosteer" in s for s in scripts)
steps_steer = any("steer" in s for s in scripts)
inject = any("inject" in s for s in scripts)
direct = any("direct" in s for s in scripts)
idcheck = any("idcheck" in s for s in scripts)
late = any("lateRefuse" in s for s in scripts)
late_stops = any("lateStop" in s for s in scripts)
seen = open(base + ".requests", "a")
writing = threading.Lock()
def out(o):
    with writing:
        print(json.dumps(o), flush=True)
SERIAL = {"turn/start", "thread/compact/start", "turn/steer", "turn/interrupt"}
def main_turn(step, method):
    if isinstance(step, dict) and step.get("method") == method and (step.get("params") or {}).get("threadId") == "main":
        return step["params"]["turn"]["id"]
    return None
def turn_of(script):
    for method in ("turn/started", "turn/completed"):
        ids = [main_turn(s, method) for s in script if main_turn(s, method)]
        if ids:
            return ids[0]
    return None
# The thread, as the requests handled while scripts play see it: the answers
# out, the compaction whose script plays, the main turn running, a turn/steer
# waiting for the compaction, those waiting for "steer" steps, Stops seen,
# the turn/starts refused but not yet answered ("lateRefuse"), how many it
# has refused as not steerable, and the "steer" steps still to play.
now = threading.Condition()
thread = {"answered": set(), "compaction": None, "turn": None, "core": False, "probe": None, "steers": [], "interrupts": 0, "refused": [], "refusals": 0, "stops": [], "stops_read": 0, "stops_refused": 0, "taken": 0,
          "steer_left": sum(1 for s in scripts for step in s if isinstance(step, str) and (step == "steer" or step.startswith("steer:")))}
answers = queue.Queue()
requests = queue.Queue()
turns = queue.Queue()
def answer(o):
    out(o)
    with now:
        thread["answered"].add(o["id"])
        now.notify_all()
def refuse(rid, code, message):
    answer({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})
def steer_answer(m):
    """Under now."""
    if nosteer:
        refuse(m["id"], -32601, "unknown method turn/steer")
    elif thread["turn"]:
        refuse(m["id"], -32600, "expected active turn id \`%s\` but found \`%s\`" % (m["params"]["expectedTurnId"], thread["turn"]))
    else:
        refuse(m["id"], -32600, "no active turn to steer")
def probed():
    """The compaction is set up or dropped: a turn/steer waiting for it is answered. Under now."""
    c = thread["compaction"]
    if c is not None and not c["known"]:
        c["known"] = True
        if thread["probe"] is not None:
            steer_answer(thread["probe"])
            thread["probe"] = None
def reading():
    for l in sys.stdin:
        m = json.loads(l)
        if m.get("id") == "${DRAINED}" and "method" not in m:
            open(base + ".${DRAINED}", "w").close()
            continue
        seen.write(l); seen.flush()
        if "method" not in m:
            answers.put(m)
        elif m["method"] in SERIAL:
            if m["method"] == "turn/interrupt":
                with now:
                    thread["stops_read"] += 1
                    now.notify_all()
            requests.put(m)
        elif m["method"] == "thread/start":
            out({"jsonrpc": "2.0", "id": m["id"], "result": {"thread": {"id": "main", "path": "/tmp/rollout.jsonl"}, "model": "gpt"}})
        elif "id" in m:
            out({"jsonrpc": "2.0", "id": m["id"], "result": {}})
    turns.put(None)
def dispatching():
    while True:
        m = requests.get()
        rid, method = m["id"], m["method"]
        with now:
            c = thread["compaction"]
            if method == "turn/interrupt" and idcheck and m["params"]["turnId"] != thread["turn"] and not (thread["core"] and thread["turn"] is None):
                wanted = m["params"]["turnId"]
                words = "expected active turn id %s but found %s" % (wanted, thread["turn"]) if thread["turn"] else "no active turn to interrupt"
                if late_stops and c is not None:
                    thread["stops"].append((rid, words))
                else:
                    refuse(rid, -32600, words)
                    thread["stops_refused"] += 1
                    now.notify_all()
                continue
            if method == "turn/interrupt":
                answer({"jsonrpc": "2.0", "id": rid, "result": {}})
                thread["interrupts"] += 1
                if c is not None and thread["turn"] is not None and thread["turn"] == c["turn"]:
                    c["stopped"] = True
                now.notify_all()
                continue
            if method == "turn/steer":
                if thread["steer_left"] > len(thread["steers"]):
                    thread["steers"].append(m)
                    now.notify_all()
                elif nosteer or direct:
                    steer_answer(m)
                elif c is not None and not c["known"]:
                    thread["probe"] = m
                    now.notify_all()
                else:
                    steer_answer(m)
            elif method == "turn/start" and c is not None and c["real"] and not c["over"] and not c["stopped"] and (direct or inject):
                answer({"jsonrpc": "2.0", "id": rid, "result": {"turn": {"id": "sub-%d" % rid}}})
                thread["taken"] += 1
                now.notify_all()
                if inject and not c["named"]:
                    out({"jsonrpc": "2.0", "method": "turn/started", "params": {"threadId": "main", "turn": {"id": "sub-%d" % rid}}})
            elif method == "turn/start" and c is not None and c["real"] and not c["over"] and not c["stopped"]:
                thread["refusals"] += 1
                if late:
                    thread["refused"].append(rid)
                else:
                    refuse(rid, -32603, "${NOT_STEERABLE}")
                now.notify_all()
            else:
                turns.put(m)
            now.wait_for(lambda: rid in thread["answered"])
threading.Thread(target=reading, daemon=True).start()
threading.Thread(target=dispatching, daemon=True).start()
def play(m, script):
    compaction = m["method"] == "thread/compact/start"
    tid = turn_of(script)
    reply = {"jsonrpc": "2.0", "id": m["id"], "result": {} if compaction else {"turn": {"id": tid or "T1"}}}
    words = {s for s in script if isinstance(s, str)}
    with now:
        if compaction:
            thread["compaction"] = {"real": tid is not None, "over": False, "known": False, "turn": tid, "stopped": False,
                                    "named": any(main_turn(s, "turn/started") for s in script)}
    if not {"reply", "refuse", "unanswered", "subreply"} & words:
        answer(reply)
    for step in script:
        if isinstance(step, str) and step.startswith("until:"):
            gate(step)
        elif step == "reply":
            answer(reply)
        elif step == "subreply":
            answer({"jsonrpc": "2.0", "id": m["id"], "result": {"turn": {"id": "sub-%d" % m["id"]}}})
        elif step == "core":
            with now:
                thread["core"] = True
        elif step == "forget":
            with now:
                thread["turn"] = None
        elif isinstance(step, str) and step.startswith("aborted:"):
            ended, _, other = step[len("aborted:"):].partition(":")
            with now:
                thread["turn"] = other or None
                thread["core"] = False
                thread["compaction"]["over"] = True
            out({"jsonrpc": "2.0", "method": "turn/started", "params": {"threadId": "main", "turn": {"id": ended}}})
            out({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": "main", "turn": {"id": ended, "status": "interrupted"}}})
        elif isinstance(step, str) and step.startswith("own:"):
            started, _, runs = step[len("own:"):].partition(":")
            with now:
                thread["turn"] = runs or started
            out({"jsonrpc": "2.0", "method": "turn/started", "params": {"threadId": "main", "turn": {"id": started}}})
        elif isinstance(step, str) and step.startswith("replaced:"):
            gone, _, runs = step[len("replaced:"):].partition(":")
            with now:
                thread["turn"] = runs
            out({"jsonrpc": "2.0", "method": "turn/completed", "params": {"threadId": "main", "turn": {"id": gone, "status": "interrupted"}}})
        elif step == "stashed":
            with now:
                now.wait_for(lambda: thread["stops"], timeout=${GATE_SECONDS})
        elif isinstance(step, str) and step.startswith("stops:"):
            with now:
                now.wait_for(lambda: thread["stops_read"] >= int(step[len("stops:"):]), timeout=${GATE_SECONDS})
        elif step == "stopRefused":
            with now:
                now.wait_for(lambda: thread["stops_refused"] > 0, timeout=${GATE_SECONDS})
        elif step == "taken":
            with now:
                now.wait_for(lambda: thread["taken"] > 0, timeout=${GATE_SECONDS})
        elif step == "refused":
            with now:
                now.wait_for(lambda: thread["refusals"] > 0, timeout=${GATE_SECONDS})
        elif step == "dropped":
            out({"jsonrpc": "2.0", "method": "thread/status/changed", "params": {"threadId": "main", "status": {"type": "systemError"}}})
        elif step == "refuse":
            refuse(m["id"], -32600, "${REFUSED}")
        elif step == "found":
            with now:
                now.wait_for(lambda: thread["probe"] is not None)
                thread["turn"] = tid
                probed()
        elif step == "answer":
            answers.get()
        elif step == "interrupt":
            with now:
                if now.wait_for(lambda: thread["interrupts"] > 0, timeout=${GATE_SECONDS}):
                    thread["interrupts"] -= 1
        elif step == "steer":
            with now:
                now.wait_for(lambda: thread["steers"])
                thread["steer_left"] -= 1
                steer_answer(thread["steers"].pop(0))
        elif isinstance(step, str) and step.startswith("steer:"):
            with now:
                now.wait_for(lambda: thread["steers"])
                thread["steer_left"] -= 1
                m = thread["steers"].pop(0)
                refuse(m["id"], -32600, "expected active turn id \`%s\` but found \`%s\`" % (m["params"]["expectedTurnId"], step[len("steer:"):]))
        elif step in ("unanswered", "nosteer", "inject", "idcheck", "direct", "lateRefuse", "lateStop"):
            pass
        elif step == "exit":
            os._exit(1)
        else:
            # Codex changes the thread before it tells the client, so a
            # request sent on the news finds the thread as the news says.
            with now:
                if main_turn(step, "turn/started"):
                    thread["turn"] = main_turn(step, "turn/started")
                if main_turn(step, "turn/completed"):
                    thread["turn"] = None
                    if compaction:
                        thread["compaction"]["over"] = True
            out(step)
            with now:
                if compaction and main_turn(step, "turn/completed"):
                    for held in thread["refused"]:
                        refuse(held, -32603, "${NOT_STEERABLE}")
                    thread["refused"] = []
                    for held, words in thread["stops"]:
                        refuse(held, -32600, words)
                    thread["stops"] = []
                if compaction and (main_turn(step, "turn/started") or main_turn(step, "turn/completed")):
                    probed()
    with now:
        if compaction:
            probed()
            thread["compaction"] = None
while True:
    m = turns.get()
    if m is None:
        break
    last = len(scripts) == 1
    play(m, scripts.pop(0) if scripts else [])
    if last:
        out({"jsonrpc": "2.0", "id": "${DRAINED}", "method": "item/tool/call", "params": {"tool": "${DRAINED}"}})
`;

// The helper under a harness that makes a meeting of its two threads (the
// reader of the agent, and the commands thread, Python's main thread)
// happen every run, whatever the timing. `spec`:
// - hold: { at, thread, nth, write, open, until }: the `thread` ("reader" or
//   "main") is held the `nth` time (default 1) it gets to `at`:
//     "asking": listing the questions waiting (inside asking(), as it asks
//       whether any waits, before the list is written);
//     "emit:<type>" or "emit:status:<state>": writing that event;
//     "set:<state>": inside Helper.set, as it reads the state it changes
//       (to <state>);
//     "line:<code>": just before it runs the helper's line that is <code>
//       (the whole line, without its indent);
//     "return:<function>": as the helper's function <function> returns.
//   While held, it puts `write` in the inbox (and waits until it's taken),
//   opens the stand-in's gate `open`, then waits up to a second for `until`
//   from the other thread: "asked", "status:<state>", "exit" (events), or
//   "asks:<n>" (the state lists n questions), "turns:<n>" (n turns have
//   ended, from any thread). Writes <program>.held: "met"
//   when `until` happened while held, else "waited".
// - sent: true: once the commands thread has written a message, an answer,
//   a turn, a Stop or /compact (with its probe) to the agent, it goes on only after the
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
        deadline = time.time() + ${GATE_SECONDS}
        while os.path.exists(path) and time.time() < deadline:
            time.sleep(0.005)
    if held.get("open"):
        open(program + "." + held["open"], "w").close()
    want = held.get("until", "")
    def met():
        if want.startswith("asks:"):
            return len(helpers[0].state["asks"]) >= int(want[5:])
        if want.startswith("turns:"):
            return helpers[0].state.get("turns", 0) >= int(want[6:])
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
    # Where the code is, in each of the helper's files (test/python.js).
    places = {(part, n) for part in ${JSON.stringify(HELPER_PARTS)} for n, text in enumerate(open(part), 1) if text.strip() == code}
    files = set(${JSON.stringify(HELPER_PARTS)})
    def line(frame, event, arg):
        if event == kind == "line" and (frame.f_code.co_filename, frame.f_lineno) in places or event == kind == "return" and frame.f_code.co_name == code:
            at(held["at"])
        return line
    def tracing(frame, event, arg):
        return line if frame.f_code.co_filename in files else None
    threading.settrace(tracing)
    sys.settrace(tracing)

waiting = sa.Runner.waiting
def held_waiting(self):
    at("asking")
    return waiting(self)
sa.Runner.waiting = held_waiting

# A /compact's start ends with its probe (turn/steer), written right after it.
WORK = ("turn/start", "turn/interrupt", "turn/steer")
to_agent = sa.to_agent
def sent(h, p, lock, obj):
    since = len(seen)
    to_agent(h, p, lock, obj)
    work = (obj.get("type") in ("user", "control_response") or obj.get("method") in WORK or ("result" in obj and "method" not in obj)
            or (obj.get("type") == "control_request" and obj["request"].get("subtype") == "interrupt"))
    if spec.get("sent") and work and main_thread():
        with news:
            # Not a gate: a turn that waits on the next command (a Stop) never
            # ends while this holds it, and a test passes in either order.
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

// The control requests a test looks at: not the helper's asks for how full the
// context is (get_context_usage, when it's ready and as each turn ends), which
// helper-chat.test.js tests.
const ourAsk = (r) => r.type === "control_request" && r.request.subtype !== "get_context_usage";

/**
 * Runs the helper on a stand-in playing `scripts` (one per message), sends
 * `commands` (each after `gap` ms, and once the state matches its `when`,
 * if it has one; a `when` taking two arguments is given the events so far
 * too, which a short-lived state can't slip past), and records every change of the state's notification
 * fields until the helper has acted on every line of the last script (the
 * stand-in's DRAINED), or its agent has quit, and then for `settle` ms.
 * `gates` names states to wait for: once one is seen, its gate
 * opens and a script's `until(name)` step goes on (a gate taking two
 * arguments is given the events so far too, which a short-lived state can't
 * slip past). `hold`: runs the helper
 * under HOLD, with that spec (and with a hold, waits for its outcome). `done`:
 * a state to wait for once the commands are sent. Returns { states, events, requests (what the
 * stand-in was sent), stderr (the helper's), statuses and held (HOLD's), dir,
 * program, askedAt (when each question was asked, by its id, as the state
 * first says), asksAt (every time the state gave each question) }.
 */
async function run(agent, scripts, commands, { gap = 300, settle = 600, gates = {}, hold = null, done = null } = {}) {
  const dir = scratch(`sheepy-signals-${agent}-`);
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
  const askedAt = {};
  const asksAt = {};
  let last = "";
  const look = () => {
    try {
      const s = JSON.parse(readFileSync(join(home, "state"), "utf8"));
      // Each question's time is kept aside (askedAt), so the questions compare as asked.
      for (const q of s.asks ?? []) {
        if (!(q.id in askedAt)) askedAt[q.id] = q.at;
        if (!(asksAt[q.id] ??= []).includes(q.at)) asksAt[q.id].push(q.at);
      }
      const pick = { state: s.state, turns: s.turns, asks: (s.asks ?? []).map(({ at, ...q }) => q), background: (s.background ?? []).map((b) => b.kind), queued: s.queued, stopped: s.stopped, title: s.title, input_at: s.input_at, state_at: s.state_at, reply: s.reply, failed: s.failed?.text ?? null };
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
  // However it ends: a helper left running would keep the test runner waiting.
  try {
    await until(() => states.at(-1)?.state === "idle");
    let n = 0;
    const inbox = join(home, "inbox");
    // A broken inbox (`fail` below) holds nothing to take.
    const taken = () => { try { return readdirSync(inbox).filter((f) => f.endsWith(".json")).length === 0; } catch { return true; } };
    for (const c of commands) {
      if (c.when) await until(() => c.when.length > 1 ? c.when(states.at(-1) ?? {}, logged()) : states.some(c.when));
      // The helper failing itself, out of its loop: its inbox can't be read
      // any more (a file where the folder was). A command that fails doesn't.
      if (c.fail) {
        // Stopped meanwhile: a look between the two finds no inbox at all, another failure.
        p.kill("SIGSTOP");
        rmSync(inbox, { recursive: true, force: true });
        writeFileSync(inbox, "");
        p.kill("SIGCONT");
        continue;
      }
      // Whole before it's named .json, as Sheepy writes it (agentd.rs SEND): the helper never reads half a command.
      const file = join(inbox, `${String(++n).padStart(4, "0")}.json`);
      writeFileSync(`${file}.part`, JSON.stringify(c));
      renameSync(`${file}.part`, file);
      // Taken by the helper before the next, then a while for what it does.
      await until(taken);
      await new Promise((r) => setTimeout(r, gap));
    }
    if (scripts.length) await until(() => existsSync(`${program}.${DRAINED}`) || states.at(-1)?.state === "exited");
    if (hold?.hold) await until(() => existsSync(program + ".held"));
    if (done) await until(() => states.some(done));
    // Done when every command is taken and nothing has changed for `settle`
    // (its state, its events, what the stand-in was sent): measured from the
    // last change, not the last command, so a slow helper is waited for.
    await until(taken);
    const marks = () => ["state", "events.jsonl"].map((f) => join(home, f)).concat(program + ".requests")
      .map((f) => { try { const st = statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return ""; } }).join("|");
    let seen = marks(), since = Date.now();
    await until(() => {
      const now = marks();
      if (now !== seen) { seen = now; since = Date.now(); }
      return Date.now() - since >= settle;
    });
  } finally {
    clearInterval(poll);
    look();
    p.kill();
  }
  const lines = (path) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const gaveUp = existsSync(program + ".gaveup") ? readFileSync(program + ".gaveup", "utf8").trim().split("\n") : [];
  assert.deepEqual(gaveUp, [], "gates whose state never came");
  return { states, askedAt, asksAt, events: lines(join(home, "events.jsonl")), requests: lines(program + ".requests"), stderr: readFileSync(join(dir, "helper.err"), "utf8"),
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
// The state without its times, name, and what notifications read (their own tests look at those).
const settled = ({ input_at, state_at, title, reply, failed, ...s }) => s;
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
  const dir = scratch(`sheepy-signals-${agent}-`);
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
    state("running"), tasks("local_bash"), said("started"), result(), state("idle"), gate("pause"),
    tasks(), state("running"), said("all done"), result(), state("idle"),
  ]], [send()], { gates: { pause: (s) => s.state === "idle" && s.turns === 1 } });
  assert.deepEqual(words(events), ["idle", "working", "idle", "working", "idle"]);
  const pause = states.find((s) => s.state === "idle" && s.turns === 1);
  assert.deepEqual(pause.background, ["command"], "idle, with a command still running");
  assert.deepEqual(states.at(-1).background, []);
  assert.equal(states.at(-1).turns, 2);
});

test("Claude Code without session state (an older one): a turn's end is idle, as before", async () => {
  const { states, events } = await run("claude", [[said("hi"), result()]], [send()]);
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
    [JSON.stringify([{ id: "r1", text: "Tea or coffee?", kind: "question" }])], "never waiting without the question");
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
  assert.deepEqual(settled(states.find((s) => s.state === "waiting")), { ...idle(0), state: "waiting", asks: [{ id: "r1", text: "Wants to run npm publish", kind: "permission" }] });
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
  assert.deepEqual(states.filter((s) => s.failed), [], "a turn the person stopped isn't a failed one");
  assert.deepEqual(settled(states.at(-1)), idle(2), "a new message is new work");
  assert.deepEqual(requests.filter(ourAsk).map((r) => r.request.subtype), ["initialize", "mcp_status", "interrupt"]);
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
  assert.deepEqual(requests.filter(ourAsk).map((r) => r.request.subtype), ["initialize", "mcp_status", "interrupt"]);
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
    assert.deepEqual(requests.filter(ourAsk).map((r) => r.request.subtype), ["initialize", "mcp_status", "interrupt"], how);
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

test("each question in the state says when it was asked: after the message, by the time it's waited on", async () => {
  const [claude, codex] = await Promise.all([
    run("claude", [[state("running"), bash("r1", "npm publish"), gate("waiting"), { type: "control_cancel_request", request_id: "r1" }, result(), state("idle")]],
      [send()], { gates: { waiting: (st) => st.state === "waiting" } }),
    run("codex", [[note("turn/started", { threadId: "main", turn: { id: "T1" } }), approval(90, "make deploy"), gate("waiting"),
      note("serverRequest/resolved", { threadId: "main", requestId: 90 }), note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } })]],
      [send()], { gates: { waiting: (st) => st.state === "waiting" } }),
  ]);
  for (const [agent, { states, askedAt }, id] of [["Claude Code", claude, "r1"], ["Codex", codex, 90]]) {
    const waiting = states.find((st) => st.state === "waiting");
    assert.ok(Number.isFinite(askedAt[id]), `${agent}: ${JSON.stringify(askedAt)}`);
    assert.ok(waiting.input_at <= askedAt[id] && askedAt[id] <= waiting.state_at, `${agent}: ${waiting.input_at} <= ${askedAt[id]} <= ${waiting.state_at}`);
  }
});

test("a question's time stays when it was asked: a second question doesn't re-date the first", async () => {
  // The second is asked only once the clock has moved past when the first was written.
  const gates = { first: (st) => st.asks.length === 1 && Date.now() > st.state_at, both: (st) => st.asks.length === 2 };
  const [claude, codex] = await Promise.all([
    run("claude", [[state("running"), bash("r1", "npm publish"), gate("first"), bash("r2", "git push"), gate("both"),
      { type: "control_cancel_request", request_id: "r1" }, { type: "control_cancel_request", request_id: "r2" }, result(), state("idle")]], [send()], { gates }),
    run("codex", [[note("turn/started", { threadId: "main", turn: { id: "T1" } }), approval(90, "make deploy"), gate("first"), approval(91, "make release"), gate("both"),
      note("serverRequest/resolved", { threadId: "main", requestId: 90 }), note("serverRequest/resolved", { threadId: "main", requestId: 91 }),
      note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } })]], [send()], { gates }),
  ]);
  for (const [agent, { states, asksAt }, [one, two]] of [["Claude Code", claude, ["r1", "r2"]], ["Codex", codex, [90, 91]]]) {
    assert.ok(states.some((st) => st.asks.length === 2), `${agent}: both asked`);
    assert.equal(asksAt[one]?.length, 1, `${agent}: the first question's time, every time the state gave it: ${JSON.stringify(asksAt)}`);
    assert.ok(asksAt[two][0] > asksAt[one][0], `${agent}: the second asked after: ${JSON.stringify(asksAt)}`);
  }
});

test("Codex: a withdrawn question goes, and a turn that ended stays idle", async () => {
  // The turn's end and then serverRequest/resolved, with request id 0, as recorded.
  const { states, events } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    approval(90, "make deploy"), gate("waiting"),
    note("serverRequest/resolved", { threadId: "main", requestId: 90 }),
    ask(91, "item/tool/requestUserInput", { threadId: "main", turnId: "T1", itemId: "i2", isBlocking: false, questions: [{ id: "q", header: "h", question: "Any notes?" }] }),
    ask(0, "item/fileChange/requestApproval", { threadId: "main", turnId: "T1", itemId: "i3" }), gate("second"),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "completed" } }),
    note("serverRequest/resolved", { threadId: "main", requestId: 0 }),
  ]], [send()], { gates: { waiting: (s) => s.state === "waiting", second: (s) => s.asks.some((a) => a.id === 0) } });
  assert.deepEqual(states.find((s) => s.state === "waiting").asks, [{ id: 90, text: "Wants to run make deploy", kind: "permission" }]);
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
  assert.deepEqual(settled(states.find((s) => s.turns === 1)), { ...idle(1), state: "waiting", asks: [{ id: 5, text: "Wants to run make sub", kind: "permission" }], background: ["agent"] },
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
    assert.deepEqual(states.filter((s) => s.failed), [], `${how}: a turn the person stopped isn't a failed one`);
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
  const { states, events, dir } = await run("claude", [[state("running"), tasks("local_bash"), bash("r1", "make deploy")]],
    [send(), { fail: true, when: (s) => s.state === "waiting" && s.background.length === 1 }], { done: (s) => s.state === "exited" });
  assert.deepEqual(settled(states.at(-1)), gone);
  assert.deepEqual(trail(events).slice(-2), [`error the helper stopped: [Errno 20] Not a directory: '${join(dir, "agent", "inbox")}'`, "status exited"]);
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
  assert.deepEqual(settled(states.find((s) => s.turns === 1)), { ...idle(1), state: "waiting", asks: [{ id: 7, text: "Sign in to auth", kind: "question" }] },
    "the turn's own approval went with it; the MCP server's question is still listed");
  assert.deepEqual(trail(events), ["status idle", "status working", "ask 6", "status waiting", "ask 7", "asked 6 cancelled", "asked 7", "status idle"]);
  assert.deepEqual(answers(requests), [{ jsonrpc: "2.0", id: 7, result: { action: "accept", content: null } }], "the person's answer reached it");
  assert.deepEqual(settled(states.at(-1)), idle(1));
});

test("Codex: a sub-agent's turn end withdraws its questions too: idle once the main turn is over, working while it runs", async () => {
  const waiting = (s) => s.state === "waiting";
  const [afterMain, duringMain] = await Promise.all([
    run("codex", [[turn("main", "T1"), turn("sub-1", "S1"), subApproval(5, "make sub"), gate("waiting"), turn("main", "T1", "completed"), gate("pause"),
      turn("sub-1", "S1", "completed")]], [send()], { gates: { waiting, pause: (s) => s.turns === 1 }, done: (s) => s.turns === 1 && s.background.length === 0 }),
    run("codex", [[turn("main", "T1"), turn("sub-1", "S1"), subApproval(5, "make sub"), gate("waiting"), turn("sub-1", "S1", "completed"), gate("subDone"),
      turn("main", "T1", "completed")]], [send()], { gates: { waiting, subDone: (s) => s.background.length === 0 && s.asks.length === 0 }, done: (s) => s.turns === 1 }),
  ]);
  assert.deepEqual(settled(afterMain.states.find((s) => s.turns === 1)), { ...idle(1), state: "waiting", asks: [{ id: 5, text: "Wants to run make sub", kind: "permission" }], background: ["agent"] });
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
    { ...idle(1), state: "waiting", asks: [{ id: 5, text: "Wants to run make sub", kind: "permission" }], background: ["agent"] }, "never idle while it lists a question");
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
  const [queueing, counting] = await Promise.all([racing("self.queue.append((text, images))"), racing("self.h.set(queued=len(self.queue))")]);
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
  { hold: { hold: { at: "line:for st in self.starts:", thread: "main", open: "naming", until: "error" } } });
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
// Its states when the compaction's turn runs, then the next message's: working
// until the compaction ends, then again for the message.
const compactedThenRan = ["status idle", "status working", "status idle", "status working", "status idle"];
// Its status events say it worked, though that was too short to see in the state.
const worked = (times) => (s, events) => events.filter((e) => e.t === "status" && e.state === "working").length >= times;
// A message queued behind /compact, and the turn Codex then gives it.
const behindCompact = [send("/compact"), { ...send("hello"), when: worked(1) }];
const hellosTurn = [turn("main", "T2"), turn("main", "T2", "completed")];
// HOLD: the stand-in's gate "probed" opens once the helper has read a
// probe's answer, and done all it does for it.
const probeRead = { hold: { at: "return:probed", thread: "reader", open: "probed" } };

// No recording has a Codex compaction. Right after /compact the helper asks
// Codex, with a turn/steer for a turn that can't exist, whether a compaction
// runs; Codex answers it once the compaction is set up or rejected, naming its
// turn while it runs (the stand-in, after the script says the turn started).
test("Codex: right after /compact the helper asks Codex whether a compaction runs, and a message queued behind it waits for the turn Codex names to end", async () => {
  const { states, events, requests } = await run("codex", [[gate("queued"), turn("main", "C1"), turn("main", "C1", "completed")], hellosTurn], behindCompact,
    { gates: { queued: (s) => s.queued === 1 } });
  assert.deepEqual(requests.filter((r) => r.method === "turn/steer").map((r) => r.params), [{ threadId: "main", expectedTurnId: "sheepy-no-such-turn", input: [] }]);
  assert.deepEqual(requests.map((r) => r.method).filter((m) => ["thread/compact/start", "turn/steer", "turn/start"].includes(m)), ["thread/compact/start", "turn/steer", "turn/start"], "the probe right after /compact");
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(trail(events), compactedThenRan);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// Codex 0.173 and later answer a /compact they can't run, then reject it
// with an error while no turn runs (see the rejection test below), and the
// probe's answer says no turn runs. No Codex read drops one without a word
// (compact(), core/src/session/handlers.rs at 0.140, 0.147, 0.148, 0.160,
// 0.172, 0.173 and 0.178). The queue goes on once the error comes, a Stop
// pressed for the /compact goes with it, so the message isn't stopped, and
// with nothing queued the session is idle.
test("Codex: once Codex rejects a /compact, the queue goes on, a Stop pressed for it goes too, and alone it's idle", async () => {
  const words = "Cannot start /compact. x";
  const rejected = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: words } });
  const stop = { c: "interrupt", when: (s) => s.queued === 1 };
  const [queued, stopped, alone] = await Promise.all([
    run("codex", [[gate("queued"), rejected], hellosTurn], behindCompact, { gates: { queued: (s) => s.queued === 1 } }),
    run("codex", [[gate("stopped"), rejected], hellosTurn], [...behindCompact, stop], { gates: { stopped: (s) => s.queued === 1 && s.stopped } }),
    run("codex", [[gate("asked"), rejected]], [send("/compact")], { gates: { asked: (s) => s.state === "working" } }),
  ]);
  for (const [how, { states, events, requests }] of [["queued", queued], ["stopped", stopped]]) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), [], `${how}: nothing to stop`);
    assert.deepEqual(trail(events), ["status idle", "status working", `error ${words}`, "status idle", "status working", "status idle"], how);
    assert.deepEqual(settled(states.at(-1)), idle(1), how);
  }
  assert.deepEqual(trail(alone.events), ["status idle", "status working", `error ${words}`, "status idle"]);
  assert.deepEqual(settled(alone.states.at(-1)), idle(0));
});

// The person presses Stop before Codex has said whether it compacts, then
// sends another message. The Stop is the /compact's: the new message neither
// clears it nor waits for it, and it stops the compaction once Codex names it.
test("Codex: a Stop pressed for a /compact stops its turn once Codex names it, though the person sends again in between", async () => {
  const { states, requests } = await run("codex", [
    [gate("again"), turn("main", "C1"), "interrupt", turn("main", "C1", "interrupted")], hellosTurn, [turn("main", "T3"), turn("main", "T3", "completed")],
  ], [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }, { ...send("again"), when: (s) => s.stopped }],
  { gates: { again: (s) => s.queued === 2 }, done: (s) => s.turns === 3 });
  assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: "C1" }]);
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "again"]);
  assert.deepEqual(settled(states.at(-1)), idle(3));
});

// Codex 0.178 can answer the probe, naming the compaction's turn, before it
// says that turn started ("found"): the answer and turn/started come on
// separate paths. The turn it names holds the queue from then, and a Stop
// pressed before the answer stops it. HOLD holds the stand-in until the
// helper has read the answer, so a message the helper sends then reaches
// Codex while the compaction still runs.
test("Codex: a compaction's turn the probe names before Codex says it started holds the queue, and takes a Stop pressed before then", async () => {
  const [plain, stopped] = await Promise.all([
    run("codex", [[gate("queued"), "found", gate("probed"), turn("main", "C1"), turn("main", "C1", "completed")], hellosTurn], behindCompact,
      { gates: { queued: (s) => s.queued === 1 }, hold: probeRead, done: (s) => s.turns === 2 }),
    run("codex", [[gate("stopped"), "found", gate("probed"), turn("main", "C1"), "interrupt", turn("main", "C1", "interrupted")], hellosTurn],
      [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }],
      { gates: { stopped: (s) => s.queued === 1 && s.stopped }, hold: probeRead, done: (s) => s.turns === 2 }),
  ]);
  for (const [how, { states, events, requests }] of [["plain", plain], ["stopped", stopped]]) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), [], how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params),
      how === "stopped" ? [{ threadId: "main", turnId: "C1" }] : [], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// A Stop pressed once Codex has said a turn started, before Codex has
// settled the start that asked for it, stops that turn once: a compaction's
// turn before the probe's answer names it (the review's probe P1), or a
// message's turn before Codex answers its turn/start ("reply" after it).
// HOLD holds the reader as it reads that the turn started, and presses Stop there.
test("Codex: a Stop pressed between a turn's start and Codex settling it asks Codex to stop that turn once", async () => {
  const stopAtStart = { hold: { hold: { at: "line:self.busy()", thread: "reader", write: { c: "interrupt" }, until: "never" } }, done: (s) => s.turns === 1 };
  const runs = await Promise.all([
    ["a compaction's", run("codex", [[turn("main", "C1"), "interrupt", turn("main", "C1", "interrupted")]], [send("/compact")], stopAtStart), "C1"],
    ["a message's, answered after", run("codex", [[turn("main", "T1"), "reply", "interrupt", turn("main", "T1", "interrupted")]], [send("hello")], stopAtStart), "T1"],
  ].map(async ([how, r, stopped]) => [how, await r, stopped]));
  for (const [how, { states, requests }, stopped] of runs) {
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), [{ threadId: "main", turnId: stopped }], how);
    assert.deepEqual(settled(states.at(-1)), idle(1, { stopped: true }), how);
  }
});

// Codex handles nothing else on the thread until it answers /compact, a Stop
// included (the stand-in, as Codex 0.178). If it hasn't in
// COMPACT_ANSWER_SECS (made short here), the person is told why; what they
// send waits, and all of it goes once Codex answers. A restart ends it, but
// the helper's queue goes with it, so the notice says to copy what waits.
// One Codex has settled by then says nothing: HOLD stops the timer before it
// looks, until the compaction it lets go has ended.
const STUCK = "Codex hasn't started or refused /compact yet.";
const STUCK_NOTICE = `${STUCK} Until it does, what you send in this session waits, a Stop too. `
  + "If it stays stuck, restarting the session (at the top of the chat) ends it, but messages still waiting then aren't sent: copy them first.";
test("Codex: a /compact Codex doesn't answer holds its thread: the person is told why, nothing is lost, and all goes on once it answers", async () => {
  const told = (_, events) => events.some((e) => e.t === "error" && e.text.startsWith(STUCK));
  const short = { set: { COMPACT_ANSWER_SECS: 0.05 } };
  const [stuck, late, answered] = await Promise.all([
    run("codex", [["unanswered"]], [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }], { hold: short }),
    run("codex", [[gate("told"), "reply", turn("main", "C1"), turn("main", "C1", "completed")], hellosTurn], behindCompact, { gates: { told }, hold: short }),
    run("codex", [[gate("go"), turn("main", "C1"), turn("main", "C1", "completed")]], [send("/compact")],
      // The timer's thread, as it calls unanswered (the commands thread asked for the /compact, so it set the timer).
      { hold: { ...short, hold: { at: "line:later(COMPACT_ANSWER_SECS, lambda: self.unanswered(rid))", thread: "reader", open: "go", until: "turns:1" } } }),
  ]);
  assert.equal(answered.held, "met", "the timer looked once the compaction had ended");
  assert.deepEqual(trail(answered.events).filter((t) => t.startsWith("error")), [], "no notice once Codex has answered");
  assert.deepEqual(settled(answered.states.at(-1)), idle(1));
  for (const [how, { events }] of [["stuck", stuck], ["late", late]]) {
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), [`error ${STUCK_NOTICE}`], how);
  }
  assert.deepEqual(stuck.requests.map((r) => r.method).filter((m) => m.startsWith("turn/") || m === "thread/compact/start"), ["thread/compact/start", "turn/steer"], "nothing more for a thread Codex holds");
  assert.deepEqual(settled(stuck.states.at(-1)), { ...idle(0), state: "working", queued: 1, stopped: true }, "working on, the message kept");
  assert.deepEqual(starts(late.requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(settled(late.states.at(-1)), idle(2));
});

// An error from Codex while no turn runs, before it has said whether it
// compacts, is the /compact's rejection to the helper (Codex 0.173 on), so
// the message behind it goes. If the compaction runs after all, Codex 0.148
// and later refuse that message as not steerable: it goes back, unsaid, and
// goes again once the compaction is over ("back": the queue shows it again).
// Codex said the compaction's turn started before refusing it ("runs"), or
// didn't (an early probe's "none", "steer"): then the helper asks Codex
// which turn runs, and the compaction's turn/started answers it first. A
// Stop pressed for the message before Codex refuses it goes to the
// compaction's turn. A message sent behind the refused one ("again") goes
// after it. Codex's refusal can come after the compaction's end
// ("lateRefuse"): the helper asks which turn runs, and Codex says none, so
// it goes again at once. With a rejection, the message goes once.
test("Codex: an error while no turn runs before Codex has said whether it compacts shows, and a message Codex then refuses for the compaction waits for it, unsaid", async () => {
  const oops = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "oops" } });
  const wont = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "Cannot start /compact" } });
  const C1 = turn("main", "C1");
  const C1done = turn("main", "C1", "completed");
  const back = (s, events) => events.filter((e) => e.t === "queue").length >= 3;
  const gates = { queued: (s) => s.queued === 1, back };
  // Its start is asked for: the queue shows it gone.
  const sent = (s, events) => events.filter((e) => e.t === "queue").length >= 2;
  const lastQueue = (texts) => (s, events) => JSON.stringify(events.filter((e) => e.t === "queue").at(-1)?.texts) === JSON.stringify(texts);
  const T3 = [turn("main", "T3"), turn("main", "T3", "completed")];
  const [runs, stopped, unnamed, rejected, behind, late] = await Promise.all([
    run("codex", [[gate("queued"), oops, C1, gate("back"), C1done], hellosTurn], behindCompact, { gates, done: (s) => s.turns === 2 }),
    run("codex", [[gate("queued"), oops, gate("stopped"), C1, "interrupt", turn("main", "C1", "interrupted")], hellosTurn],
      [...behindCompact, { c: "interrupt", when: sent }], { gates: { ...gates, stopped: (s) => s.stopped }, done: (s) => s.turns === 2 }),
    run("codex", [[gate("queued"), "steer", oops, gate("back"), C1, "steer", C1done], hellosTurn], behindCompact, { gates, done: (s) => s.turns === 2 }),
    run("codex", [[gate("queued"), wont], hellosTurn], behindCompact, { gates: { queued: (s) => s.queued === 1 } }),
    run("codex", [[gate("queued"), oops, gate("again"), C1, gate("both"), C1done], hellosTurn, T3],
      [...behindCompact, { ...send("again"), when: sent }], { gates: { ...gates, again: lastQueue(["again"]), both: lastQueue(["hello", "again"]) }, done: (s) => s.turns === 3 }),
    run("codex", [["lateRefuse", gate("queued"), oops, C1, "refused", C1done], hellosTurn], behindCompact, { gates, done: (s) => s.turns === 2 }),
  ]);
  assert.deepEqual(starts(behind.requests), [COMPACT_SENT, "hello", "hello", "again"], "behind: the refused message first");
  assert.deepEqual(behind.events.filter((e) => e.t === "queue").map((e) => e.texts), [["hello"], [], ["again"], ["hello", "again"], ["again"], []], "behind: the queue shows it back, ahead");
  assert.deepEqual(settled(behind.states.at(-1)), idle(3), "behind");
  assert.deepEqual(starts(late.requests), [COMPACT_SENT, "hello", "hello"], "late: refused after the compaction's end, then sent again");
  assert.deepEqual(late.requests.filter((r) => r.method === "turn/steer").length, 2, "late: asked which turn runs");
  assert.deepEqual(trail(late.events).filter((t) => t.startsWith("error")), ["error oops"], "late");
  assert.deepEqual(settled(late.states.at(-1)), idle(2), "late");
  const again = ["status idle", "status working", "error oops", "status idle", "status working", "status idle", "status working", "status idle"];
  for (const [how, { states, events, requests }, interrupts] of [["runs", runs, []], ["stopped", stopped, ["C1"]], ["unnamed", unnamed, []]]) {
    assert.deepEqual(trail(events), again, how);
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello", "hello"], how);
    assert.deepEqual(events.filter((e) => e.t === "queue").map((e) => e.texts), [["hello"], [], ["hello"], []], `${how}: the queue shows it back`);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), interrupts, how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
  assert.deepEqual(unnamed.requests.filter((r) => r.method === "turn/steer").length, 2, "unnamed: asked which turn runs");
  assert.deepEqual(trail(rejected.events), ["status idle", "status working", "error Cannot start /compact", "status idle", "status working", "status idle"]);
  assert.deepEqual(starts(rejected.requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(settled(rejected.states.at(-1)), idle(1));
});

// A turn Codex starts on its own just as the person sends /compact ("own":
// on mail for an idle thread), which the compaction then replaces
// ("replaced"), can be the turn that settles the /compact: it says it
// started first. It ends as interrupted, so the helper asks Codex again
// which turn runs, and by then that is the compaction's. The message behind
// /compact waits for the compaction's end and goes once: on Codex 0.133 to
// 0.147 ("direct", where a message sent during the compaction is lost), on
// 0.148 and later (where the first probe's answer is still to come), on
// 0.130 to 0.132 (no turn/steer, and a message lost as on 0.133) and on 0.96
// to 0.119 (a message taken into the compaction). The replaced turn may say
// only that it ended. The gate "read" holds the compaction until the helper
// has read that end. A Stop pressed during the hold, or once that turn has
// started (the title "Own" says the helper has read its start), goes to
// that turn, which Codex has replaced by then ("own:X1:C1"): Codex 0.130 on
// refuse it, naming the compaction's turn, and the Stop goes there, once,
// the refusal unshown.
test("Codex: a turn Codex starts on its own just before /compact, which the compaction replaces, doesn't end the hold: nothing is lost, and a Stop goes to the compaction", async () => {
  const C1 = turn("main", "C1");
  const C1done = turn("main", "C1", "completed");
  const C1stopped = ["interrupt", turn("main", "C1", "interrupted")];
  // The helper has read that the turn ended: the title Codex says next.
  const read = note("thread/name/updated", { threadId: "main", threadName: "Replaced" });
  const own = note("thread/name/updated", { threadId: "main", threadName: "Own" });
  const gates = { queued: (s) => s.queued === 1, stopped: (s) => s.stopped && s.queued === 1, read: (s) => s.title === "Replaced",
    ownStopped: (s) => s.stopped && s.title === "Own" };
  const stop = { c: "interrupt", when: (s) => s.queued === 1 };
  const stopOwn = { c: "interrupt", when: (s) => s.title === "Own" };
  const replaced = (script, more = []) => run("codex", [[...script], hellosTurn], [...behindCompact, ...more], { gates, done: (s) => s.turns === 3 });
  const swap = ["replaced:X1:C1", read, gate("read")];
  const direct = ["direct", "idcheck"];
  const v130 = ["nosteer", "direct", "idcheck"];
  const runs = await Promise.all([
    ["0.133-0.147: it starts, then is replaced", replaced([...direct, gate("queued"), "own:X1", ...swap, C1, C1done]), []],
    ["0.133-0.147: it is replaced before it says it started", replaced([...direct, gate("queued"), ...swap, C1, C1done]), []],
    ["0.133-0.147: a Stop during the hold", replaced([...direct, gate("stopped"), "own:X1:C1", ...swap, ...C1stopped], [stop]), ["X1", "C1"]],
    ["0.133-0.147: a Stop once it has started", replaced([...direct, gate("queued"), "own:X1:C1", own, gate("ownStopped"), ...swap, ...C1stopped], [stopOwn]), ["X1", "C1"]],
    ["0.148 on: it starts, then is replaced", replaced(["idcheck", gate("queued"), "own:X1", ...swap, C1, C1done]), []],
    ["0.148 on: it is replaced before it says it started", replaced(["idcheck", gate("queued"), ...swap, C1, C1done]), []],
    ["0.148 on: a Stop during the hold", replaced(["idcheck", gate("stopped"), "own:X1:C1", ...swap, C1, ...C1stopped], [stop]), ["X1", "C1"]],
    ["0.148 on: a Stop once it has started", replaced(["idcheck", gate("queued"), "own:X1:C1", own, gate("ownStopped"), ...swap, C1, ...C1stopped], [stopOwn]), ["X1", "C1"]],
    ["0.130-0.132: it starts, then is replaced", replaced([...v130, gate("queued"), "own:X1", "steer", ...swap, C1, C1done]), []],
    // The message goes once Codex's "unknown" settles the /compact asked again
    // (Codex takes the Stop first), before the compaction's stopped end is
    // read: the session reads stopped after it, as after any Stop.
    ["0.130-0.132: a Stop once it has started", replaced([...v130, gate("queued"), "own:X1:C1", own, "steer", gate("ownStopped"), ...swap, C1, ...C1stopped], [stopOwn]),
      ["X1", "C1"], { stopped: true }],
    ["0.96-0.119: it starts, then is replaced", replaced(["nosteer", "inject", gate("queued"), "own:X1", "steer", ...swap, C1, C1done]), []],
    // Pressed twice: Codex refuses both, and the Stop goes on once.
    ["0.148 on: a Stop pressed twice once it has started", replaced(["idcheck", gate("queued"), "own:X1:C1", own, "stops:2", ...swap, C1, ...C1stopped], [stopOwn, stopOwn]),
      ["X1", "X1", "C1"]],
    // The refusal read after the compaction's end: nothing left to stop.
    ["0.148 on: the Stop's refusal read once the compaction is over", replaced(["idcheck", "lateStop", gate("queued"), "own:X1:C1", own, gate("ownStopped"), ...swap, C1, "stashed", C1done], [stopOwn]),
      ["X1"]],
  ].map(async ([how, r, interrupts, end = {}]) => [how, await r, interrupts, end]));
  for (const [how, { states, events, requests }, interrupts, end] of runs) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], `${how}: the message once, after the compaction`);
    // Sorted: a second Stop's ask and the first's onward one go in either order.
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId).sort(), [...interrupts].sort(), how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), [], how);
    assert.deepEqual(settled(states.at(-1)), idle(3, end), how);
  }
});

// A Stop the person presses for the compaction, during the hold or once its
// turn runs, while work waits that Codex starts a turn of its own for (a
// sub-agent's mail: abort_all_tasks(Interrupted), then
// maybe_start_turn_for_pending_work, core/src/tasks/mod.rs:510-512 at 0.140,
// :504-506 at 0.147, :762-764 at 0.178). It stops the compaction only: the
// turn Codex starts next (X2) runs to its end, on 0.133 to 0.147 as 0.140
// and 0.147 play it, and on 0.148 and later as 0.178 does.
test("Codex: a Stop for the compaction stops only it: the turn Codex starts next for a sub-agent's mail runs", async () => {
  const compacting = note("thread/name/updated", { threadId: "main", threadName: "Compacting" });
  const after = ["interrupt", turn("main", "C1", "interrupted"), "own:X2", turn("main", "X2", "completed")];
  const stopped = { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 2 };
  const hold = (mode) => run("codex", [[...mode, gate("stopped"), turn("main", "C1"), ...after]],
    [send("/compact"), { c: "interrupt", when: worked(1) }], stopped);
  const running = (mode) => run("codex", [[...mode, turn("main", "C1"), compacting, gate("stopped"), ...after]],
    [send("/compact"), { c: "interrupt", when: (s) => s.title === "Compacting" }], stopped);
  const runs = await Promise.all([
    ["0.133-0.147: Stop during the hold", hold(["direct", "idcheck"])],
    ["0.133-0.147: Stop once it runs", running(["direct", "idcheck"])],
    ["0.148 on: Stop during the hold", hold(["idcheck"])],
    ["0.148 on: Stop once it runs", running(["idcheck"])],
  ].map(async ([how, r]) => [how, await r]));
  for (const [how, { states, events, requests }] of runs) {
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), ["C1"], `${how}: only the compaction stops`);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), [], how);
    assert.deepEqual(settled(states.at(-1)), idle(2, { stopped: true }), how);
  }
});

// A compaction whose turn ends as interrupted with no Stop from here (a
// known limit: nothing ordinary does that) may have been a turn the
// compaction replaced, so the helper asks again; Codex's "none" then
// doesn't settle the /compact, and the message behind it waits, the session
// working, on 0.133 to 0.147 and on 0.148 and later.
test("Codex: a compaction that ends interrupted with no Stop from here keeps the message behind it waiting", async () => {
  const C1 = turn("main", "C1");
  const C1int = turn("main", "C1", "interrupted");
  const held = (mode) => run("codex", [[...mode, gate("queued"), C1, C1int]], behindCompact,
    { gates: { queued: (s) => s.queued === 1 }, done: (s) => s.turns === 1 });
  const runs = await Promise.all([
    ["0.133-0.147", held(["direct", "idcheck"])],
    ["0.148 on", held([])],
  ].map(async ([how, r]) => [how, await r]));
  for (const [how, { states, requests }] of runs) {
    assert.deepEqual(starts(requests), [COMPACT_SENT], `${how}: the message waits`);
    assert.equal(requests.filter((r) => r.method === "turn/steer").length, 2, `${how}: asked again`);
    assert.deepEqual(settled(states.at(-1)), { ...idle(1, { stopped: true, queued: 1 }), state: "working" }, how);
  }
});

// A Stop pressed during the hold, then an error that isn't a rejection,
// which ends the hold (see above). On Codex 0.148 and later the probe is
// still unanswered then: its answer, after the compaction is set up, names
// the compaction's turn, and the Stop stops it, with a message behind it or
// alone, and also when the Stop is pressed after the error, or once the
// compaction's turn runs (then it has gone there already, once). Read after
// the compaction's end, the answer stops nothing. On 0.133 to 0.147 the
// probe has said "none" already, so the Stop goes with the error, and the
// message behind it goes at once (a known limit: Codex drops it). Codex
// takes it before the compaction's end ("taken").
test("Codex: a Stop pressed for a /compact that an error releases stops the compaction once Codex names it", async () => {
  const oops = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "oops" } });
  const C1 = turn("main", "C1");
  const C1stopped = ["interrupt", turn("main", "C1", "interrupted")];
  const erred = (s, events) => events.some((e) => e.t === "error");
  const compacting = note("thread/name/updated", { threadId: "main", threadName: "Compacting" });
  const runs = await Promise.all([
    ["a message behind it", run("codex", [[gate("stopped"), oops, C1, ...C1stopped], hellosTurn], [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }],
      { gates: { stopped: (s) => s.stopped && s.queued === 1 }, done: (s) => s.turns === 2 }), [COMPACT_SENT, "hello", "hello"], ["C1"], idle(2)],
    ["alone", run("codex", [[gate("stopped"), oops, C1, ...C1stopped]], [send("/compact"), { c: "interrupt", when: worked(1) }],
      { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }), [COMPACT_SENT], ["C1"], idle(1, { stopped: true })],
    ["pressed after the error", run("codex", [[oops, gate("stopped"), C1, ...C1stopped]], [send("/compact"), { c: "interrupt", when: erred }],
      { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }), [COMPACT_SENT], ["C1"], idle(1, { stopped: true })],
    ["0.133-0.147: the Stop goes with the error", run("codex", [["direct", "idcheck", gate("stopped"), oops, C1, "taken", turn("main", "C1", "completed")]],
      [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }],
      { gates: { stopped: (s) => s.stopped && s.queued === 1 }, done: (s) => s.turns === 1 }),
      [COMPACT_SENT, "hello"], [], idle(1)],
    ["the compaction's end read before the probe's answer", run("codex", [[gate("stopped"), oops, C1, turn("main", "C1", "completed"), "steer:C1"]],
      [send("/compact"), { c: "interrupt", when: worked(1) }], { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }),
      [COMPACT_SENT], [], idle(1, { stopped: true })],
    ["pressed once it runs, before the probe's answer", run("codex", [[oops, C1, compacting, gate("stopped"), "steer", ...C1stopped]],
      [send("/compact"), { c: "interrupt", when: (s) => s.title === "Compacting" }], { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }),
      [COMPACT_SENT], ["C1"], idle(1, { stopped: true })],
  ].map(async ([how, r, sent, interrupts, end]) => [how, await r, sent, interrupts, end]));
  for (const [how, { states, events, requests }, sent, interrupts, end] of runs) {
    assert.deepEqual(starts(requests), sent, how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), interrupts, how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), ["error oops"], how);
    assert.deepEqual(settled(states.at(-1)), end, how);
  }
  // On 0.133 to 0.147 the probe has answered before the error: a Stop
  // pressed after it, with nothing running, keeps nothing, and the session
  // doesn't read stopped.
  const after = await run("codex", [["direct", "idcheck", gate("probed"), oops], hellosTurn],
    [send("/compact"), { c: "interrupt", when: erred }, send("hello")], { hold: probeRead, done: (s) => s.turns === 1 });
  assert.ok(!after.states.some((s) => s.stopped), "after the probe's answer: not stopped");
  assert.deepEqual(starts(after.requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(settled(after.states.at(-1)), idle(1));
});

// Codex 0.96 to 0.119 ("nosteer" and "inject") has no turn/steer, and takes
// a turn/start during a compaction into it, where the message is lost. So a
// /compact whose probe gets an answer the helper doesn't know holds the
// queue until Codex names a turn or ends one. The "steer" steps place that
// answer before the compaction's turn starts, while it runs, or after it has
// ended (0.108 to 0.119, which say it started), and before it ends for one
// that never says it started (0.96 to 0.107). The message queued behind it
// goes once the compaction is over. A Stop pressed while Codex hasn't named
// the compaction asks Codex to stop the turn that runs, whatever its id
// (STEER_PROBE): those versions stop the thread's turn, whichever id is
// asked (turn_interrupt: "let TurnInterruptParams { thread_id, .. }", then
// Op::Interrupt, codex_message_processor.rs at 0.96, 0.110 and 0.120). It
// still stops the turn once Codex names it, for a Codex that checks the id.
// Without a Stop, HOLD holds the stand-in until the helper has read the
// answer, so a message the helper sends then reaches Codex while the
// compaction still runs. A Stop pressed once the answer has been read comes
// after a title Codex sends next, which the helper reads after the answer.
test("Codex: on a Codex without turn/steer that takes a message into a compaction, a message queued behind /compact waits for the compaction's end", async () => {
  const C1 = turn("main", "C1");
  const answered = ["steer", gate("probed")];
  const oldest = (compaction, { stop = null } = {}) => run("codex", [["nosteer", "inject", gate("queued"), ...compaction], hellosTurn],
    [...behindCompact, ...(stop ? [{ c: "interrupt", when: stop }] : [])],
    { gates: { queued: (s) => s.queued === 1, stopped: (s) => s.queued === 1 && s.stopped }, hold: stop ? null : probeRead, done: (s) => s.turns === 2 });
  const stopped = ["interrupt", turn("main", "C1", "interrupted")];
  const beforeAnswer = (s) => s.queued === 1;
  const titled = note("thread/name/updated", { threadId: "main", threadName: "Compacting" });
  const afterAnswer = (s) => s.title === "Compacting";
  const anyTurn = { threadId: "main", turnId: "sheepy-no-such-turn" };
  const c1 = { threadId: "main", turnId: "C1" };
  const runs = await Promise.all([
    ["named, answered before it starts", oldest([...answered, C1, turn("main", "C1", "completed")]), []],
    ["named, answered as it runs", oldest([C1, ...answered, turn("main", "C1", "completed")]), []],
    ["named, answered once it's over", oldest([C1, turn("main", "C1", "completed"), ...answered]), []],
    ["unnamed, answered before it ends", oldest([...answered, turn("main", "C1", "completed")]), []],
    ["named, stopped before it's answered and starts", oldest([gate("stopped"), "steer", C1, ...stopped], { stop: beforeAnswer }), [anyTurn, c1]],
    ["named, stopped before it's answered, as it runs", oldest([gate("stopped"), C1, "steer", ...stopped], { stop: beforeAnswer }), [c1]],
    ["unnamed, stopped before it's answered", oldest([gate("stopped"), "steer", ...stopped], { stop: beforeAnswer }), [anyTurn]],
    ["unnamed, stopped once it's answered", oldest(["steer", titled, gate("stopped"), ...stopped], { stop: afterAnswer }), [anyTurn]],
  ].map(async ([how, r, interrupts]) => [how, await r, interrupts]));
  for (const [how, { states, events, requests }, interrupts] of runs) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), [], how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params), interrupts, `${how}: only a Stop stops the compaction`);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// Codex 0.130 to 0.132 ("nosteer" and "idcheck") read a Stop's turn id. A
// Stop pressed before the compaction is named asks Codex to stop the turn
// that runs whatever its id, which Codex refuses: that error isn't shown,
// and the Stop stops the compaction once Codex says it started.
test("Codex: on a Codex without turn/steer that reads a Stop's turn id, a Stop before the compaction is named stops it once named, and Codex's refusal of the first ask isn't shown", async () => {
  const { states, events, requests } = await run("codex", [
    ["nosteer", "idcheck", gate("queued"), gate("stopped"), "steer", turn("main", "C1"), "interrupt", turn("main", "C1", "interrupted")], hellosTurn,
  ], [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }],
  { gates: { queued: (s) => s.queued === 1, stopped: (s) => s.queued === 1 && s.stopped }, done: (s) => s.turns === 2 });
  assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), ["sheepy-no-such-turn", "C1"]);
  assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), []);
  assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"]);
  assert.deepEqual(settled(states.at(-1)), idle(2));
});

// The same Codex takes the Stop for the unnamed turn when its core already
// runs the compaction ("core"), and stops it, whether the person pressed Stop
// before or after Codex's answer to the probe; the Stop sent once Codex names
// the turn then finds it ended, and Codex's refusal isn't shown. Any other
// refusal of that Stop is, and so is a refusal of a Stop for a turn Codex
// had named, also one naming another turn that runs, which the Stop doesn't
// go on to (only a turn that settled a /compact's does: see the replaced-turn
// test).
test("Codex: on a Codex that reads a Stop's turn id, a Stop it refuses because the first one already stopped the turn shows nothing; other refusals show", async () => {
  const titled = note("thread/name/updated", { threadId: "main", threadName: "Compacting" });
  const unnamed = (end) => run("codex", [["nosteer", "idcheck", "core", "steer", titled, gate("stopped"), "interrupt", end]],
    [send("/compact"), { c: "interrupt", when: (s) => s.title === "Compacting" }], { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 });
  const busy = note("thread/name/updated", { threadId: "main", threadName: "Busy" });
  const runs = await Promise.all([
    ["the first Stop stopped it", unnamed("aborted:C1"), ["sheepy-no-such-turn", "C1"], []],
    ["the first Stop, pressed before the answer, stopped it", run("codex", [["nosteer", "idcheck", "core", gate("stopped"), "steer", "interrupt", "aborted:C1"]],
      [send("/compact"), { c: "interrupt", when: (s) => s.state === "working" }], { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }),
    ["sheepy-no-such-turn", "C1"], []],
    ["another turn runs by then", unnamed("aborted:C1:X1"), ["sheepy-no-such-turn", "C1"], ["error expected active turn id C1 but found X1"]],
    ["a Stop for a named turn that has ended", run("codex", [["idcheck", turn("main", "T1"), "forget", busy, gate("stopped"), turn("main", "T1", "interrupted")]],
      [send("go"), { c: "interrupt", when: (s) => s.title === "Busy" }], { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }),
    ["T1"], ["error no active turn to interrupt"]],
    // A message's turn Codex has ended, unsaid, and a turn of its own runs:
    // the Stop for it isn't sent on, since it settled no /compact. The state
    // says stopped before the Stop is sent, so the turn ends only once Codex
    // has refused the Stop: ended sooner, there'd be no turn to name.
    ["a Stop for a message's turn that has ended while another runs", run("codex", [["idcheck", "own:T1:X2", busy, "stopRefused", turn("main", "T1", "completed")]],
      [send("go"), { c: "interrupt", when: (s) => s.title === "Busy" }], { done: (s) => s.turns === 1 }),
    ["T1"], ["error expected active turn id T1 but found X2"]],
  ].map(async ([how, r, interrupts, errors]) => [how, await r, interrupts, errors]));
  for (const [how, { states, events, requests }, interrupts, errors] of runs) {
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), interrupts, how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), errors, how);
    assert.deepEqual(settled(states.at(-1)), idle(1, { stopped: true }), how);
  }
});

// Codex 0.133 to 0.147 ("direct") answer the probe at once, before the
// compaction is set up, so it says no turn runs; then the compaction's turn
// starts. A message sent then would be dropped, and Codex may say so only
// after the compaction has ended, or, when the thread reads systemError
// already after a failed turn, not at all (see NOT_STEERABLE). So the
// message behind /compact waits, and the session stays working, until Codex
// says the compaction's turn started, and goes once that turn is over,
// once. The helper has read the probe's answer when the gate "probed" opens
// (probeRead). A system error after the compaction's end changes nothing.
test("Codex: on a Codex that answers the probe before the compaction is set up, a message behind /compact waits for the compaction's turn, working, and goes once it's over, once", async () => {
  const C1 = turn("main", "C1");
  const C1done = turn("main", "C1", "completed");
  const T3 = [turn("main", "T3"), turn("main", "T3", "completed")];
  const running = note("thread/name/updated", { threadId: "main", threadName: "Running" });
  const compaction = (...after) => ["direct", "idcheck", gate("probed"), C1, running, gate("running"), C1done, ...after];
  const opts = (turns) => ({ gates: { running: (s) => s.title === "Running" }, hold: probeRead, done: (s) => s.turns === turns });
  const failed = [turn("main", "T1"), "dropped", note("error", { threadId: "main", turnId: "T1", error: { message: "context window exceeded" }, willRetry: false }), turn("main", "T1", "failed")];
  const runs = await Promise.all([
    ["it goes once the compaction is over", run("codex", [compaction(), hellosTurn], behindCompact, opts(2)), [COMPACT_SENT, "hello"], [], compactedThenRan],
    ["said dropped once it's over", run("codex", [compaction("dropped"), hellosTurn], behindCompact, opts(2)), [COMPACT_SENT, "hello"], [], compactedThenRan],
    ["a message sent as it runs waits behind it", run("codex", [compaction(), hellosTurn, T3], [...behindCompact, { ...send("again"), when: (s) => s.title === "Running" }], opts(3)),
      [COMPACT_SENT, "hello", "again"], [], [...compactedThenRan, "status working", "status idle"]],
    ["the thread reads systemError after a failed turn", run("codex", [failed, compaction(), hellosTurn],
      [send("first"), { ...send("/compact"), when: (s) => s.turns === 1 }, { ...send("hello"), when: worked(2) }], opts(3)),
      ["first", COMPACT_SENT, "hello"], ["error context window exceeded", "error the turn failed"], ["status idle", "status working", "status idle", ...compactedThenRan.slice(1)]],
  ].map(async ([how, r, sent, errors, statuses]) => [how, await r, sent, errors, statuses]));
  for (const [how, { states, events, requests }, sent, errors, statuses] of runs) {
    assert.deepEqual(starts(requests), sent, how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), errors, how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("status")), statuses, `${how}: working until the compaction is over`);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), [], how);
    assert.deepEqual(settled(states.at(-1)), idle(sent.length), how);
  }
});

// The same Codex can fail the compaction: with an error it doesn't retry, at
// once as a remote compaction does (core/src/compact_remote.rs:158-165 at
// 0.140), or after notices that it retries, as a local one may (compact.rs:
// 254-280), its system error first. The message behind it was never sent
// during it, so it goes once, after it; the compaction's error shows.
test("Codex: on a Codex that answers the probe before the compaction is set up, a message behind a compaction that fails goes once, after it", async () => {
  const failed = ["dropped", note("error", { threadId: "main", turnId: "C1", error: { message: "compaction failed" }, willRetry: false }), turn("main", "C1", "failed")];
  const retried = note("error", { threadId: "main", turnId: "C1", error: { message: "reconnecting" }, willRetry: true });
  const direct = (more) => run("codex", [["direct", "idcheck", gate("probed"), turn("main", "C1"), ...more, ...failed], hellosTurn], behindCompact,
    { hold: probeRead, done: (s) => s.turns === 2 });
  const runs = await Promise.all([
    ["it fails", direct([])],
    ["it retries, then fails", direct([retried])],
  ].map(async ([how, r]) => [how, await r]));
  for (const [how, { states, events, requests }] of runs) {
    assert.deepEqual(starts(requests), [COMPACT_SENT, "hello"], how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), ["error compaction failed", "error the turn failed"], how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), [], how);
    assert.deepEqual(settled(states.at(-1)), idle(2), how);
  }
});

// The same Codex can take a message into a turn it started on its own, and
// answer it with an id that never starts ("subreply": Codex 0.147 wakes a
// thread that sleeps on any mail, core/src/tasks/mod.rs:418-470, session/
// handlers.rs:298). The message isn't sent again. A Stop pressed before the
// turn it went into starts goes to that turn, and only there: not, pressed
// once that turn is over, to the next message's turn, which starts here
// before Codex answers for it. Nor does a later /compact, with a message
// behind it, send the first one again.
test("Codex: on a Codex that answers a message it takes with an id that doesn't start, the message isn't sent again", async () => {
  const taken = note("thread/name/updated", { threadId: "main", threadName: "Taken" });
  const X1 = [turn("main", "X1"), turn("main", "X1", "completed")];
  const runs = await Promise.all([
    ["a Stop once the turn it went into is over", run("codex", [["subreply", ...X1], [turn("main", "T3"), "reply", turn("main", "T3", "completed")]],
      [send("hello"), { c: "interrupt", when: (s) => s.turns === 1 }, send("again")], { done: (s) => s.turns === 2 }), ["hello", "again"], 2, []],
    ["a later message behind the next /compact", run("codex", [["subreply", ...X1],
      ["direct", "idcheck", turn("main", "C2"), turn("main", "C2", "completed")], [turn("main", "T3"), turn("main", "T3", "completed")]],
      [send("hello"), { ...send("/compact"), when: (s) => s.turns === 1 }, { ...send("again"), when: worked(2) }],
      { done: (s) => s.turns === 3 }), ["hello", COMPACT_SENT, "again"], 3, []],
    ["it goes into a turn Codex started", run("codex", [["subreply", turn("main", "X1"), turn("main", "X1", "completed")]], [send("hello")],
      { done: (s) => s.turns === 1 }), ["hello"], 1, []],
    ["it goes into a turn Codex starts after a Stop", run("codex", [["subreply", taken, gate("stopped"), turn("main", "X1"), "interrupt", turn("main", "X1", "interrupted")]],
      [send("hello"), { c: "interrupt", when: (s) => s.title === "Taken" }], { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 }), ["hello"], 1, [], ["X1"]],
  ].map(async ([how, r, sent, turns, errors, interrupts = []]) => [how, await r, sent, turns, errors, interrupts]));
  for (const [how, { states, events, requests }, sent, turns, errors, interrupts] of runs) {
    assert.deepEqual(starts(requests), sent, how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), errors, how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), interrupts, how);
    assert.deepEqual(settled(states.at(-1)), idle(turns, interrupts.length ? { stopped: true } : {}), how);
  }
});

// The Stop shows as stopped at once, before the turn it waits for has ended.
const stoppedAtOnce = (states) => (states.find((s) => s.stopped)?.turns ?? 0) === 0;

// A Stop pressed while the same Codex sets the compaction up, before the
// probe's answer or after it ("steer" places it), is kept until the
// compaction's turn starts, and stops it, also when a sub-agent's error
// comes first (that isn't a rejected /compact). In the last runs a message
// waits behind /compact: it goes once the compaction is over. Pressed twice
// before the compaction's turn starts, the Stop asks Codex to stop it once
// ("again" queued says the helper has read both; a message sent clears the
// stopped mark, so the run doesn't wait for it).
test("Codex: on a Codex that answers the probe before the compaction is set up, a Stop while it's set up stops it once it starts", async () => {
  const C1 = turn("main", "C1");
  const stopped = ["interrupt", turn("main", "C1", "interrupted")];
  const compacting = note("thread/name/updated", { threadId: "main", threadName: "Compacting" });
  const subError = note("error", { threadId: "sub-1", turnId: "S1", willRetry: false, error: { message: "a sub-agent failed" } });
  const compact = (script, when, more = {}) => run("codex", [["direct", "idcheck", ...script]], [send("/compact"), { c: "interrupt", when }],
    { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1, ...more });
  const stop = { c: "interrupt", when: (s) => s.queued === 1 };
  const behind = (more, next, read) => run("codex", [["direct", "idcheck", gate("stopped"), "steer", C1, ...stopped], ...next],
    [...behindCompact, stop, ...more], { gates: { stopped: read }, done: (s) => s.turns === 1 + next.length });
  const runs = await Promise.all([
    ["stopped before the probe's answer", compact([gate("stopped"), "steer", C1, ...stopped], (s) => s.state === "working"), [COMPACT_SENT], 1],
    ["stopped after it", compact(["steer", compacting, gate("stopped"), C1, ...stopped], (s) => s.title === "Compacting"), [COMPACT_SENT], 1],
    ["stopped after it, a sub-agent's error", compact(["steer", compacting, gate("stopped"), subError, C1, ...stopped], (s) => s.title === "Compacting"),
      [COMPACT_SENT], 1, ["error a sub-agent failed"]],
    ["a message behind it", behind([], [hellosTurn], (s) => s.stopped && s.queued === 1), [COMPACT_SENT, "hello"], 2],
    ["pressed twice, messages behind it", behind([stop, send("again")], [hellosTurn, [turn("main", "T3"), turn("main", "T3", "completed")]], (s) => s.queued === 2),
      [COMPACT_SENT, "hello", "again"], 3],
  ].map(async ([how, r, sent, turns, errors = []]) => [how, await r, sent, turns, errors]));
  for (const [how, { states, events, requests }, sent, turns, errors] of runs) {
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params.turnId), ["C1"], how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), errors, how);
    assert.ok(stoppedAtOnce(states), `${how}: stopped at once`);
    assert.deepEqual(starts(requests), sent, how);
    assert.deepEqual(settled(states.at(-1)), idle(turns, turns === 1 ? { stopped: true } : {}), how);
  }
});

// Codex 0.173 and later reject a /compact they can't run with an error event
// while no turn runs (core/src/session/turn_context.rs:1255-1269 at 0.173;
// session/handlers.rs:377-411 and turn_context.rs:1351-1366 at 0.178): the
// thread's status, systemError ("dropped"), then the error notification,
// before or after the probe's answer. The message behind it goes once the
// error comes, once, and the error shows. A Stop pressed for that /compact
// goes with it, whichever comes first, and never stops a later turn: one
// Codex starts on its own, a later /compact's, or the message's, here
// before Codex answers for it.
test("Codex: a /compact Codex rejects doesn't send the message behind it twice, and a Stop for it never stops a later turn", async () => {
  const words = "Cannot start /compact. x";
  const rejected = ["dropped", note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: words } })];
  const X1 = [turn("main", "X1"), turn("main", "X1", "completed")];
  const stopCompact = [send("/compact"), { c: "interrupt", when: (s) => s.state === "working" }];
  const stopBehind = [...behindCompact, { c: "interrupt", when: (s) => s.queued === 1 }];
  const stoppedCompact = { gates: { stopped: (s) => s.stopped }, done: (s) => s.turns === 1 };
  const stoppedBehind = (turns) => ({ gates: { stopped: (s) => s.stopped && s.queued === 1 }, done: (s) => s.turns === turns });
  const runs = await Promise.all([
    ["rejected before the probe's answer", run("codex", [rejected, hellosTurn], behindCompact, { done: (s) => s.turns === 1 }),
      [COMPACT_SENT, "hello"], [`error ${words}`], idle(1)],
    ["rejected after the probe's answer", run("codex", [["steer", ...rejected], hellosTurn], behindCompact, { done: (s) => s.turns === 1 }),
      [COMPACT_SENT, "hello"], [`error ${words}`], idle(1)],
    ["Stop, rejected before the probe's answer, a turn Codex starts", run("codex", [[gate("stopped"), ...rejected, "steer", ...X1]], stopCompact, stoppedCompact),
      [COMPACT_SENT], [`error ${words}`], idle(1, { stopped: true })],
    ["Stop, rejected after the probe's answer, a turn Codex starts", run("codex", [[gate("stopped"), "steer", ...rejected, ...X1]], stopCompact, stoppedCompact),
      [COMPACT_SENT], [`error ${words}`], idle(1, { stopped: true })],
    ["Stop, rejected, a later /compact", run("codex", [[gate("stopped"), "steer", ...rejected], [turn("main", "C2"), "steer", turn("main", "C2", "completed")]],
      [...stopCompact, { ...send("/compact"), when: (s) => s.state === "idle" && s.stopped }], stoppedCompact), [COMPACT_SENT, COMPACT_SENT], [`error ${words}`], idle(1, { stopped: true })],
    ["Stop, rejected, the message behind it, then a turn Codex starts", run("codex", [[gate("stopped"), "steer", ...rejected], [...hellosTurn, ...X1]], stopBehind, stoppedBehind(2)),
      [COMPACT_SENT, "hello"], [`error ${words}`], idle(2)],
    ["Stop, rejected, the message's turn starts before its answer", run("codex", [[gate("stopped"), "steer", ...rejected], [turn("main", "T2"), "reply", turn("main", "T2", "completed")]], stopBehind, stoppedBehind(1)),
      [COMPACT_SENT, "hello"], [`error ${words}`], idle(1)],
  ].map(async ([how, r, sent, errors, end]) => [how, await r, sent, errors, end]));
  for (const [how, { states, events, requests }, sent, errors, end] of runs) {
    assert.deepEqual(starts(requests), sent, how);
    assert.deepEqual(requests.filter((r) => r.method === "turn/interrupt"), [], `${how}: nothing to stop`);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), errors, how);
    assert.deepEqual(settled(states.at(-1)), end, how);
  }
});

// Codex's answer to a turn/start and its events go out on separate paths,
// so a message's turn can start, and fail, before the answer comes, or the
// answer can come while it fails, between its error and its end. Its system
// error is that turn's own. The message isn't sent again, and the turn's
// error shows.
test("Codex: a message's turn that fails before Codex answers for it isn't sent again", async () => {
  const boom = note("error", { threadId: "main", turnId: "T1", error: { message: "boom" }, willRetry: false });
  const runs = await Promise.all([
    ["answered once it has failed", run("codex", [[turn("main", "T1"), "dropped", boom, turn("main", "T1", "failed"), "reply"]], [send("hello")], { done: (s) => s.turns === 1 })],
    ["answered as it fails", run("codex", [[turn("main", "T1"), "dropped", boom, "reply", turn("main", "T1", "failed")]], [send("hello")], { done: (s) => s.turns === 1 })],
  ].map(async ([how, r]) => [how, await r]));
  for (const [how, { states, events, requests }] of runs) {
    assert.deepEqual(starts(requests), ["hello"], how);
    assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), ["error boom", "error the turn failed"], how);
    assert.deepEqual(settled(states.at(-1)), idle(1), how);
  }
});

// HOLD stops the commands thread as the session ends, just before it stops
// Codex, and opens the stand-in's gate: Codex answers the /compact then, and
// rejects it while the helper is ending, which would send the message behind
// it. No turn goes to Codex.
test("Codex: no queued message goes to Codex while the session ends", async () => {
  const wont = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "Cannot start /compact" } });
  const { requests, stderr, held } = await run("codex", [[gate("closing"), "reply", wont], hellosTurn],
    [...behindCompact, { c: "stop", when: (s) => s.queued === 1 }],
    { hold: { hold: { at: "line:stop(p)", thread: "main", open: "closing", until: "exit" } } });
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

// The same, after Codex has rejected a /compact: the message went once
// Codex said so, and its end before its answer still frees the queue.
test("Codex: a message's turn that ends before its answer, after Codex rejected a /compact, doesn't hold the next message", async () => {
  const answered = note("thread/name/updated", { threadId: "main", threadName: "Answered" });
  const wont = note("error", { threadId: "main", turnId: null, willRetry: false, error: { message: "Cannot start /compact" } });
  const dropped = (events) => run("codex", [[gate("queued"), wont], [...events, "reply", answered], [turn("main", "T3"), turn("main", "T3", "completed")]],
    [...behindCompact, { ...send("again"), when: (s) => s.title === "Answered" && s.state === "idle" }],
    { gates: { queued: (s) => s.queued === 1 } });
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
    { hold: { hold: { at: 'line:self.thread = t.get("id")', thread: "reader", write: send("/compact"), until: "queue" } } });
  assert.equal(stderr, "");
  assert.equal(held, "met", "queued while the thread came");
  assert.deepEqual(trail(events).filter((t) => t.startsWith("error")), []);
  assert.deepEqual(starts(requests), [COMPACT_SENT]);
  assert.deepEqual(settled(states.at(-1)), idle(1));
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

/** A gate open once the helper has said it's working on `k` messages (each its own input_at). */
function workingOn(k) {
  const seen = new Set();
  return (st) => {
    if (st.state === "working" && st.input_at) seen.add(st.input_at);
    return seen.size >= k;
  };
}

test("Claude Code: the first line of its last answer (not a sub-agent's), and a failed turn, until the next message", async () => {
  const sub = { type: "assistant", parent_tool_use_id: "u9", message: { content: [{ type: "text", text: "sub-agent words" }] } };
  // Each turn ends once the helper has said it's working on that message; each message after the state it follows.
  const { states } = await run("claude", [
    [state("running"), said("Looking."), sub, said("## Done\n\nAll 12 tests pass.\nMore below."), sub, gate("w1"), result(), state("idle")],
    [state("running"), gate("w2"), result({ subtype: "error_during_execution", is_error: true, result: "API error: overloaded" }), state("idle")],
    [state("running"), said("Fine now."), gate("w3"), result(), state("idle")],
  ], [send(), { ...send("again"), when: (st) => st.state === "idle" && st.turns === 1 }, { ...send("third"), when: (st) => st.failed === "API error: overloaded" }],
  { gates: { w1: workingOn(1), w2: workingOn(2), w3: workingOn(3) } });
  const firstIdle = states.find((s) => s.state === "idle" && s.turns === 1);
  assert.equal(firstIdle.reply, "Done", "its first line, without the heading's marks");
  assert.ok(states.some((s) => s.failed === "API error: overloaded"));
  const end = states.at(-1);
  assert.equal(end.failed, null, "a new message clears it");
  assert.equal(end.reply, "Fine now.");
});

test("Codex: the first line of its last answer, and a failed turn", async () => {
  const { states } = await run("codex", [[
    note("turn/started", { threadId: "main", turn: { id: "T1" } }),
    note("item/completed", { threadId: "sub-1", item: { type: "agentMessage", id: "x", text: "a sub-agent's" } }),
    note("item/completed", { threadId: "main", item: { type: "agentMessage", id: "a", text: "\nShipped the fix.\nDetails…" } }),
    // A sub-agent's words after the main answer: still not the answer.
    note("item/completed", { threadId: "sub-1", item: { type: "agentMessage", id: "y", text: "a sub-agent's last" } }), gate("w1"),
    note("turn/completed", { threadId: "main", turn: { id: "T1", status: "failed", error: { message: "context window exceeded" } } }),
  ]], [send()], { gates: { w1: workingOn(1) } });
  const end = states.at(-1);
  assert.equal(end.reply, "Shipped the fix.");
  assert.equal(end.failed, "context window exceeded");
});

// A message sent while a turn runs waits for it. If that turn then fails and
// the queued one ends well, the session's latest turn didn't fail: `failed`
// is cleared, so its Done is sent (src/lib/notify.js).
test("Claude Code: a message queued behind a turn that fails: the failure, then none once the queued turn ends well", async () => {
  const sent = new Set();
  const { states } = await run("claude", [
    [state("running"), init, said("on A"), gate("queued"), result({ is_error: true, result: "API Error: 529 overloaded", queued_turn_count: 1 })],
    [gate("failed"), init, said("B is finished."), result(), state("idle")],
  ], [send("A"), send("B")], { gates: {
    queued: (st) => { if (st.input_at) sent.add(st.input_at); return sent.size >= 2; },
    failed: (st) => st.failed === "API Error: 529 overloaded",
  } });
  assert.ok(states.some((st) => st.failed === "API Error: 529 overloaded"), "A's failure is said");
  const end = states.at(-1);
  assert.deepEqual([end.state, end.failed, end.reply], ["idle", null, "B is finished."]);
});

test("Codex: a message queued behind a turn that fails: the failure, then none once the queued turn ends well", async () => {
  const { states } = await run("codex", [
    [turn("main", "T1"), gate("queued"), note("turn/completed", { threadId: "main", turn: { id: "T1", status: "failed", error: { message: "usage limit reached" } } })],
    [gate("failed"), turn("main", "T2"), note("item/completed", { threadId: "main", item: { type: "agentMessage", id: "b", text: "B is finished." } }), turn("main", "T2", "completed")],
  ], [send("A"), send("B")], { gates: { queued: (st) => st.queued === 1, failed: (st) => st.failed === "usage limit reached" } });
  assert.ok(states.some((st) => st.failed === "usage limit reached"), "A's failure is said");
  const end = states.at(-1);
  assert.deepEqual([end.state, end.failed, end.reply], ["idle", null, "B is finished."]);
});

test("a turn that says nothing of its own has no answer: not the turn before's", async () => {
  const [claude, codex] = await Promise.all([
    run("claude", [
      [state("running"), init, said("Migrated 40 files."), result(), state("idle")],
      [state("running"), init, result(), state("idle")],
    ], [send(), { ...send("again"), when: (st) => st.turns === 1 }]),
    run("codex", [
      [turn("main", "T1"), note("item/completed", { threadId: "main", item: { type: "agentMessage", id: "a", text: "Deployed v2." } }), turn("main", "T1", "completed")],
      [turn("main", "T2"), turn("main", "T2", "completed")],
    ], [send(), { ...send("again"), when: (st) => st.turns === 1 }]),
  ]);
  for (const [agent, { states }] of [["Claude Code", claude], ["Codex", codex]]) {
    const idles = states.filter((st) => st.state === "idle" && st.turns > 0).map((st) => [st.turns, st.reply]);
    assert.deepEqual(idles.at(0)?.[1], agent === "Codex" ? "Deployed v2." : "Migrated 40 files.", agent);
    assert.deepEqual(idles.at(-1), [2, null], `${agent}: its second turn said nothing`);
  }
});
