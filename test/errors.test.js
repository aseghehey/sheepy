import { test } from "node:test";
import assert from "node:assert/strict";
import { plainError, unsure } from "../src/lib/errors.js";

test("herdr-core's JSON errors read as words: its message and its hint", () => {
  assert.equal(plainError('{"error":{"hint":"it may have happened there; check, then retry","kind":"unavailable","message":"lost the line to devdesk during the call"}}'),
    "Lost the line to devdesk during the call (it may have happened there; check, then retry).");
  assert.equal(plainError('reading: {"error":{"message":"devdesk needs a login typed by a person.","hint":"in a terminal: hc machine login devdesk"}}'),
    "reading: Devdesk needs a login typed by a person (in a terminal: hc machine login devdesk).");
  assert.equal(plainError('{"message":"no such terminal"}'), "No such terminal.");
});

test("anything else as it is", () => {
  assert.equal(plainError("couldn't reach the session"), "couldn't reach the session");
  assert.equal(plainError("{not json"), "{not json");
  assert.equal(plainError('{"lines":[]}'), '{"lines":[]}');
  assert.equal(plainError(null), "");
});

test("no ids in an error as the window shows it: addresses, process ids, conversation ids", () => {
  assert.equal(plainError("It's open in Sheepy already (in vps/t5)."), "It's open in Sheepy already.");
  assert.equal(plainError("`vps/t1` doesn't run process `4242` any more"), "Its terminal doesn't run its process any more");
  assert.equal(plainError("herdr-core's record of `t3` couldn't be read"), "herdr-core's record of its terminal couldn't be read");
  assert.equal(plainError("dev-box.lan/t12 is still running"), "Its terminal is still running");
  assert.equal(plainError("Process 123 on vps ended (pid 123)"), "Its process on vps ended (its process)");
  assert.equal(plainError("conversation 66666666-7777-4888-9999-000000000000 not found"), "the conversation not found");
  assert.equal(plainError('{"error":{"message":"no terminal t9"}}'), "No terminal its terminal.");
  // Not ids: left as they are.
  assert.equal(plainError("t2.micro is too small"), "t2.micro is too small");
  assert.equal(plainError("see /tmp/t1/x"), "see /tmp/t1/x");
  assert.equal(plainError("hc machine login devdesk"), "hc machine login devdesk");
});

test("a write that may not have gone through says so, without its marker, and isn't a failure", () => {
  const e = "unsure: It may not have gone through: herdr-core restarted as it was sent (it was being updated). Look before sending it again.";
  assert.equal(plainError(e), "It may not have gone through: herdr-core restarted as it was sent (it was being updated). Look before sending it again.");
  assert.equal(unsure(e), true);
  assert.equal(unsure(new Error(e).message), true);
  assert.equal(unsure("couldn't send: unsure: no"), false, "only as it begins");
  assert.equal(unsure("blocked: t1 is blocked (auth)"), false);
  assert.equal(plainError("an unsure: thing"), "an unsure: thing");
});
