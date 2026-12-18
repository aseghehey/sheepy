import { test } from "node:test";
import assert from "node:assert/strict";
import { terminalDraft, clearKeys, draftKey } from "../src/lib/draft.js";

// A Claude Code screen 80 columns wide, its input box holding `rows`.
const RULE = "─".repeat(80);
const screen = (...rows) => ["⏺ Done.", "", "", RULE, ...rows, RULE, "  Opus | Context: 3%", "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");

test("a named session's box: its name in the top rule", () => {
  const named = ["⏺ Done.", "", "─".repeat(60) + " Brie Otter ─", "❯\u00a0fix it", "─".repeat(73), "  ⏵⏵ bypass permissions on · esc to interrupt"].join("\n");
  assert.equal(terminalDraft(named), "fix it");
  assert.equal(terminalDraft(named.replace("❯\u00a0fix it", "❯\u00a0")), "");
});

test("an empty input box is no draft; no input box is null", () => {
  assert.equal(terminalDraft(screen("❯ ")), "");
  assert.equal(terminalDraft(screen("❯ ")), "");
  assert.equal(terminalDraft(["Do you trust this folder?", " ❯ 1. Yes", "   2. No", "", "enter to confirm"].join("\n")), null);
  assert.equal(terminalDraft(""), null);
  assert.equal(terminalDraft(null), null);
});

test("a draft's lines, as typed: blank lines kept, a wrapped line joined back", () => {
  assert.equal(terminalDraft(screen("❯ hello world", "  second line")), "hello world\nsecond line");
  assert.equal(terminalDraft(screen("❯ first", "", "  after a blank", "")), "first\n\nafter a blank");
  const long = "word ".repeat(15).trim(); // 74 columns: "wrapped" doesn't fit after it
  assert.equal(terminalDraft(screen(`❯ ${long}`, "  wrapped here")), `${long} wrapped here`);
  assert.equal(terminalDraft(screen("❯ short line", "  next")), "short line\nnext", "room for the word: a line of its own");
});

test("the keys that empty it: enough Ctrl+U for every line and the breaks between", () => {
  assert.ok(clearKeys("one").length >= 3);
  assert.ok(clearKeys("a\nb\nc").length >= 7);
  assert.ok(clearKeys("x ".repeat(150)).length > 7, "a long line wraps over several");
  assert.ok(clearKeys("a").every((k) => k === "ctrl+u"));
});

test("a key in the terminal: sent, edited, or nothing to the draft", () => {
  assert.equal(draftKey("h"), "edited");
  assert.equal(draftKey("pasted text"), "edited");
  assert.equal(draftKey("\x7f"), "edited", "Backspace");
  assert.equal(draftKey("\r"), "sent");
  assert.equal(draftKey("\x03"), "sent", "Ctrl+C empties it");
  assert.equal(draftKey("\x1b[A"), null, "an arrow key");
  assert.equal(draftKey("\x1b[<64;10;5M"), null, "the mouse wheel");
});
