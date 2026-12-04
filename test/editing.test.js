import { test } from "node:test";
import assert from "node:assert/strict";
import { continueList, indentList, toggleMark, pasteLink, applyEdit } from "../src/lib/editing.js";

// The text after an edit, with the selection shown as [ ] (or | for a caret).
const after = (text, e) => {
  if (!e) return null;
  const t = applyEdit(text, e);
  return e.start === e.end ? `${t.slice(0, e.start)}|${t.slice(e.start)}` : `${t.slice(0, e.start)}[${t.slice(e.start, e.end)}]${t.slice(e.end)}`;
};

test("Shift+Enter continues a list: bullets, numbers, tasks, indented ones", () => {
  assert.equal(after("- milk", continueList("- milk", 6)), "- milk\n- |");
  assert.equal(after("* eggs", continueList("* eggs", 6)), "* eggs\n* |");
  assert.equal(after("1. one\n2. two", continueList("1. one\n2. two", 13)), "1. one\n2. two\n3. |");
  assert.equal(after("9) nine", continueList("9) nine", 7)), "9) nine\n10) |");
  assert.equal(after("- [x] done", continueList("- [x] done", 10)), "- [x] done\n- [ ] |");
  assert.equal(after("  - nested", continueList("  - nested", 10)), "  - nested\n  - |");
  assert.equal(after("- milk and eggs", continueList("- milk and eggs", 6)), "- milk\n- | and eggs");
});

test("Shift+Enter on an empty item ends the list; off a list it's just a new line", () => {
  assert.equal(after("- milk\n- ", continueList("- milk\n- ", 9)), "- milk\n|");
  assert.equal(after("- milk\n- [ ] ", continueList("- milk\n- [ ] ", 13)), "- milk\n|");
  assert.equal(continueList("just text", 9), null);
  assert.equal(continueList("-dash", 5), null);
  assert.equal(continueList("- milk", 1), null, "inside the marker");
});

test("Tab and Shift+Tab indent and outdent list items, only list items", () => {
  assert.equal(after("- a\n- b", indentList("- a\n- b", 7, 7, 1)), "- a\n  - b|");
  assert.equal(after("- a\n- b", indentList("- a\n- b", 0, 7, 1)), "  [- a\n  - b]");
  assert.equal(after("  - a", indentList("  - a", 5, 5, -1)), "- a|");
  assert.equal(after(" - a", indentList(" - a", 4, 4, -1)), "- a|");
  assert.equal(indentList("- a\nplain", 0, 9, 1), null);
  assert.equal(indentList("plain", 2, 2, 1), null);
  assert.equal(after("- a", indentList("- a", 3, 3, -1)), "- a|", "nothing to take out");
});

test("⌘B, ⌘I and ⌘E wrap the selection, unwrap it, or open a pair at the caret", () => {
  assert.equal(after("make it bold", toggleMark("make it bold", 8, 12, "**")), "make it **[bold]**");
  assert.equal(after("make it **bold**", toggleMark("make it **bold**", 10, 14, "**")), "make it [bold]");
  assert.equal(after("make it **bold**", toggleMark("make it **bold**", 8, 16, "**")), "make it [bold]");
  assert.equal(after("run ls", toggleMark("run ls", 4, 6, "`")), "run `[ls]`");
  assert.equal(after("say ", toggleMark("say ", 4, 4, "_")), "say _|_");
});

test("a web address pasted over selected text makes a link; otherwise it pastes as usual", () => {
  assert.equal(after("see the docs", pasteLink("see the docs", 8, 12, " https://example.com/x ")), "see the [docs](https://example.com/x)|");
  assert.equal(pasteLink("see the docs", 12, 12, "https://example.com"), null);
  assert.equal(pasteLink("see the docs", 8, 12, "not a url"), null);
  assert.equal(pasteLink("two\nlines", 0, 9, "https://example.com"), null);
});
