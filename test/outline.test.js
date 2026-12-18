import { test } from "node:test";
import assert from "node:assert/strict";
import { promptLine, outlineOf, currentOf, readingOf, jumpKind } from "../src/lib/outline.js";

test("a prompt's line: the first that says something, spaces single, cut short", () => {
  assert.equal(promptLine("Find the slow query"), "Find the slow query");
  assert.equal(promptLine("\n  \n  Fix   the\tbuild  \nand more"), "Fix the build");
  const long = "word ".repeat(40);
  const cut = promptLine(long);
  assert.ok(cut.length <= 90 && cut.endsWith("…"), cut);
  assert.equal(promptLine("> You learned from the chat\n> more"), "You learned from the chat", "a quote's marks left out");
  assert.equal(promptLine(">\n>> \nFix it"), "Fix it");
  assert.equal(promptLine("a > b"), "a > b");
  assert.equal(promptLine(""), "");
  assert.equal(promptLine(null), "");
});

test("the outline is the person's prompts, with where each is", () => {
  const entries = [
    { kind: "user", text: "Find the slow query" },
    { kind: "assistant", text: "It's the join." },
    { kind: "tools", items: [] },
    { kind: "user", text: "/model opus", command: true },
    { kind: "user", text: "", images: [{ data: "x" }] },
    { kind: "user", text: "   " },
    { kind: "note", text: "Interrupted" },
    { kind: "user", text: "Fix it\nplease" },
  ];
  assert.deepEqual(outlineOf(entries), [
    { index: 0, text: "Find the slow query", command: false },
    { index: 3, text: "/model opus", command: true },
    { index: 4, text: "Image", command: false },
    { index: 7, text: "Fix it", command: false },
  ]);
  assert.deepEqual(outlineOf(undefined), []);
});

test("the prompt the view is in", () => {
  const items = [{ index: 0 }, { index: 5 }, { index: 9 }];
  assert.equal(currentOf(items, 0), 0);
  assert.equal(currentOf(items, 4), 0);
  assert.equal(currentOf(items, 5), 1);
  assert.equal(currentOf(items, 100), 2);
  assert.equal(currentOf([{ index: 3 }], 1), 0, "above the first prompt: the first");
  assert.equal(currentOf([], 4), -1);
});

test("the prompt the view is reading", () => {
  // Prompts at entries 0, 3, 6, 9; the view 800 px tall.
  const items = [{ index: 0 }, { index: 3 }, { index: 6 }, { index: 9 }];
  const rows = (tops) => tops.map(([index, top, bottom]) => ({ index, top, bottom }));
  // An earlier prompt's answer fills the top; two prompts below it, the first in the upper half.
  const view = rows([[5, -600, 120], [6, 120, 160], [7, 160, 500], [8, 500, 560], [9, 560, 600]]);
  assert.equal(readingOf(items, view, 800, false), 2, "the first prompt starting in the upper half");
  assert.equal(readingOf(items, view, 800, true), 3, "at the end: the last prompt, though an earlier one's answer is at the top");
  // A prompt just gone to (12 px down), the next one in the upper half too: the one gone to.
  assert.equal(readingOf(items, rows([[3, 12, 60], [4, 60, 200], [5, 200, 260], [6, 260, 300]]), 800, false), 1);
  assert.equal(readingOf(items, rows([[3, -6, 40], [4, 40, 900]]), 800, false), 1, "a few px above the top still counts");
  // The next prompt only in the lower half: still the one whose answer is being read.
  assert.equal(readingOf(items, rows([[3, -900, 20], [4, 20, 500], [5, 500, 700], [6, 700, 760]]), 800, false), 1);
  assert.equal(readingOf(items, rows([[4, -300, 900]]), 800, false), 1, "no prompt in view: the one the top message answers");
  assert.equal(readingOf(items, rows([[2, -200, 2], [4, 2, 900]]), 800, false), 1, "a message just gone above the top isn't the top one");
  assert.equal(readingOf(items, rows([[5, -300, 401], [6, 401, 450]]), 800, false), 1, "just below the middle: the top message's");
  assert.equal(readingOf(items, rows([[6, 400, 450]]), 800, false), 2, "at the middle: in the upper half");
  // Nothing drawn or measured yet.
  assert.equal(readingOf(items, [], 800, false), 0);
  assert.equal(readingOf(items, undefined, 0, false), 0);
  assert.equal(readingOf(items, rows([[0, 0, 0], [3, 0, 0]]), 0, false), 0, "unmeasured (all at 0): the first");
  assert.equal(readingOf([], rows([[1, 0, 10]]), 800, true), -1, "no prompts");
  assert.equal(readingOf([{ index: 3 }], rows([[1, 0, 900]]), 800, false), 0, "above the only prompt: it");
});

test("a prompt near the view is glided to; one far off or not drawn yet, faded to", () => {
  assert.equal(jumpKind(300, 800), "glide");
  assert.equal(jumpKind(-1900, 800), "glide");
  assert.equal(jumpKind(2001, 800), "fade");
  assert.equal(jumpKind(-5000, 800), "fade");
  assert.equal(jumpKind(null, 800), "fade", "not drawn yet");
  assert.equal(jumpKind(0, 0), "glide", "already there");
  assert.equal(jumpKind(40, 0), "fade", "no view to measure");
  assert.equal(jumpKind(NaN, 800), "fade");
});
