// The helper's Kiro chat (agents/acp/run.py, agents/kiro/run.py) driven in
// order, a step at a time, in its own code: what it does when two things
// meet (a Stop and a turn's end, a question and a Stop, the session ending).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IN_HERDR, without } from "./chat.js";
import { HELPER } from "./python.js";
import { test } from "./kiro-chat.js";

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
