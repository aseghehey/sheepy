import { test } from "node:test";
import assert from "node:assert/strict";
import { plainError } from "../src/lib/errors.js";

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
