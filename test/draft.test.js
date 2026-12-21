import { test } from "node:test";
import assert from "node:assert/strict";
import { terminalDraft, keyEffect, typedText, leftOf, inTime, draftPreview, isPlaceholder } from "../src/lib/draft.js";

// A Claude Code screen 80 columns wide, its input box holding `rows`.
// Claude Code wraps a row at 76 columns: the box less its prompt and margin.
const RULE = "─".repeat(80);
const screen = (...rows) => ["⏺ Done.", "", "", RULE, ...rows, RULE, "  Opus | Context: 3%", "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");

test("a named session's box: its name in the top rule", () => {
  const named = ["⏺ Done.", "", "─".repeat(60) + " Brie Otter ─", "❯\u00a0fix it", "─".repeat(73), "  ⏵⏵ bypass permissions on · esc to interrupt"].join("\n");
  assert.equal(terminalDraft(named), "fix it");
  assert.equal(terminalDraft(named.replace("❯\u00a0fix it", "❯\u00a0")), "");
});

test("an empty input box is no draft; no input box is null", () => {
  assert.equal(terminalDraft(screen("❯ ")), "");
  assert.equal(terminalDraft(screen("❯\u00a0")), "");
  assert.equal(terminalDraft(["Do you trust this folder?", " ❯ 1. Yes", "   2. No", "", "enter to confirm"].join("\n")), null);
  assert.equal(terminalDraft(""), null);
  assert.equal(terminalDraft(null), null);
});

test("a draft's lines, as typed: blank lines kept, a wrapped line joined back", () => {
  assert.equal(terminalDraft(screen("❯ hello world", "  second line")), "hello world\nsecond line");
  assert.equal(terminalDraft(screen("❯ first", "", "  after a blank", "")), "first\n\nafter a blank");
  const long = "word ".repeat(15).trim(); // 74 columns: "wrapped" doesn't fit after it
  assert.equal(terminalDraft(screen(`❯ ${long}`, "  wrapped here")), `${long} wrapped here`);
  assert.equal(terminalDraft(screen("❯ short line", "  next")), "short line\nnext", "room for the word: a line of its own");
});

test("a wrapped line keeps the line breaks after it", () => {
  const long = "word ".repeat(15).trim();
  assert.equal(terminalDraft(screen(`❯ ${long}`, "  wrapped here", "  second paragraph", "  and a third")),
    `${long} wrapped here\nsecond paragraph\nand a third`);
  assert.equal(terminalDraft(screen(`❯ ${long}`, `  ${long}`, "  wrapped", "  next")), `${long} ${long} wrapped\nnext`);
});

test("where a row wraps: the next word one column too wide for the row, and not one less", () => {
  const row = "ab ".repeat(23) + "a"; // 70 columns
  assert.equal(terminalDraft(screen(`❯ ${row}`, "  abcde")), `${row}\nabcde`, "70 + a space + 5 = 76: it fit, so a break was typed");
  assert.equal(terminalDraft(screen(`❯ ${row}`, "  abcdef")), `${row} abcdef`, "70 + a space + 6 = 77: it didn't fit");
});

test("a word too long for the box, broken at its edge, is one word again", () => {
  const url = "https://example.com/" + "x".repeat(56); // 76 columns: the whole row
  assert.equal(terminalDraft(screen(`❯ ${url}`, "  yyyy/end", "  next line")), `${url}yyyy/end\nnext line`);
});

test("wide characters take two columns: in the draft, and in a session's name in the rule", () => {
  const han = "缓".repeat(38); // 76 columns
  assert.equal(terminalDraft(screen(`❯ ${han}`, "  存存")), `${han}存存`, "broken at the edge: no break typed");
  assert.equal(terminalDraft(screen("❯ 缓存", "  存")), "缓存\n存", "room left: a break typed");
  const spaced = `你好 ${"缓".repeat(35)}`; // 75 columns: no room for one more wide character
  assert.equal(terminalDraft(screen(`❯ ${spaced}`, "  存存")), `${spaced}存存`, "broken between wide characters");
  // "─"×60 + " 缓存猫 ─" is 69 columns: rows wrap at 65.
  const named = (...rows) => ["", "─".repeat(60) + " 缓存猫 ─", ...rows, "─".repeat(69), "  ⏵⏵ auto mode on"].join("\n");
  const row = "ab ".repeat(20); // 60 columns
  assert.equal(terminalDraft(named(`❯ ${row.trimEnd()}`, "  abc")), `${row.trimEnd()}\nabc`, "60 + a space + 3 fits in 65");
  // Emoji, and the symbols drawn as emoji: two columns each.
  for (const ch of ["🚀", "✅", "⚡", "❌", "⭐", "🛠", "🥳"]) {
    const full = ch.repeat(38); // 76 columns
    assert.equal(terminalDraft(screen(`❯ ${full}`, `  ${ch}`)), `${full}${ch}`, ch);
  }
  // A symbol drawn one column wide (✓, ☐) isn't counted as two.
  const narrow = `${"✓ ".repeat(35)}ok`; // 72 columns
  assert.equal(terminalDraft(screen(`❯ ${narrow}`, "  ab")), `${narrow}\nab`, "72 + a space + 2 fits in 76");
});

test("a line of rules typed in the draft stays in it: the box's edges are at the screen's left", () => {
  assert.equal(terminalDraft(screen("❯ above", `  ${"─".repeat(30)}`, "  below")), `above\n${"─".repeat(30)}\nbelow`);
});

test("a key in the terminal: adds text, only edits it, or moves", () => {
  for (const [key, what] of [
    ["h", "adds"], ["pasted text", "adds"], ["\x1b[200~a log\x1b[201~", "adds"],
    ["\t", "adds"], ["\x1b[A", "adds"], ["\x1b[B", "adds"], ["\x1bOA", "adds"], ["\x19", "adds"],
    ["\x7f", "edits"], ["\b", "edits"], ["\x15", "edits"], ["\x17", "edits"], ["\x0b", "edits"], ["\x04", "edits"],
    ["\x1b[3~", "edits"], ["\x1b\x7f", "edits"], ["\r", "edits"], ["\x1b\r", "edits"], ["\x03", "edits"], ["\x1b", "edits"],
    ["\x7f\x7f\x7f", "edits"], ["\x1b[3~\x0b", "edits"],
    ["\x1b[D", null], ["\x1b[C", null], ["\x1b[1;5C", null], ["\x1bOD", null], ["\x1b[H", null], ["\x1b[F", null],
    ["\x1b[1~", null], ["\x1b[4~", null], ["\x1b[5~", null], ["\x01", null], ["\x05", null], ["\x1bb", null], ["\x1bf", null],
    ["\x1b[<64;10;5M", null], ["\x1b[<0;3;4m", null], ["\x1b[I", null], ["\x1b[O", null], ["", null],
    ["\x1b[D\x7f", "edits"], ["\x1b[Dx", "adds"], ["\x16", "adds"], ["\x1bOB", "adds"],
    // Keys that put no text in (Shift+Tab, Ctrl+O, T, R, L, G, Z, Insert, F1, F5), and terminal replies xterm passes on.
    ["\x1b[Z", null], ["\x0f", null], ["\x14", null], ["\x12", null], ["\x0c", null], ["\x07", null], ["\x1a", null],
    ["\x1b[2~", null], ["\x1bOP", null], ["\x1b[15~", null], ["\x1b[0n", null], ["\x1b[12;5R", null], ["\x1b[?1;2c", null],
    ["\x1b]11;rgb:0000/0000/0000\x1b\\", null], ["\x1b]10;rgb:ffff/ffff/ffff\x07", null], ["\x1bP1$r0m\x1b\\", null],
  ]) assert.equal(keyEffect(key), what, JSON.stringify(key));
});

test("what deleting from a draft can leave: its characters in order, whatever the spacing", () => {
  assert.equal(leftOf("fix", "fix the cache"), true);
  assert.equal(leftOf("the cache", "fix the cache"), true);
  assert.equal(leftOf("fx th", "fix the cache"), true);
  assert.equal(leftOf("", "fix"), true);
  assert.equal(leftOf('Try "refactor <filepath>"', "fix"), false);
  assert.equal(leftOf("fix the cache!", "fix the cache"), false);
  assert.equal(leftOf("cache fix", "fix the cache"), false, "in order");
  assert.equal(leftOf("存", "缓存"), true);
});

test("the characters typing puts in: escape sequences and control keys left out", () => {
  assert.equal(typedText("hello"), "hello");
  assert.equal(typedText("\x1b[200~a log\x1b[201~"), "a log");
  assert.equal(typedText("a\x1b[Ab\x1bOAc\x1b[1;5Cd\x1bbe\r\t\x7f"), "abcde");
  assert.equal(typedText("\x1b[<64;10;5M"), "");
  assert.equal(typedText("a\x1b]11;rgb:0000/0000/0000\x1b\\b\x1b]8;;https://x\x07c\x1bP1$r0m\x1b\\d"), "abcd", "OSC and DCS strings left out");
});

test("Claude Code's placeholder in an empty box is no draft", () => {
  assert.equal(isPlaceholder('Try "refactor <filepath>"'), true);
  assert.equal(isPlaceholder('  Try "write a test for <filepath>"  '), true);
  assert.equal(isPlaceholder('Try "fix it" now'), false);
  assert.equal(isPlaceholder("fix the cache"), false);
  assert.equal(isPlaceholder('Try "a"\nand more'), false);
});

test("a draft shown in a note: its first line, as plain text, cleaned and cut short", () => {
  assert.equal(draftPreview("fix the cache"), "fix the cache");
  assert.equal(draftPreview("fix the cache\nand its tests"), "fix the cache…", "more lines: marked as cut");
  assert.equal(draftPreview("\n\n  fix it  \n"), "fix it", "blank lines and edge spaces aren't text");
  assert.equal(draftPreview("a\tb\x1b[31mc\x07d\u0085e\u202ef\u2066g\x7fh"), "a bcdefgh", "control characters and escape sequences gone");
  assert.equal(draftPreview("<b>x</b> **y**"), "<b>x</b> **y**", "markup kept as text");
  assert.equal(draftPreview("x".repeat(80)), "x".repeat(80));
  assert.equal(draftPreview("x".repeat(81)), `${"x".repeat(80)}…`);
  assert.equal(draftPreview("🚀".repeat(81)), `${"🚀".repeat(80)}…`, "cut between characters, not inside one");
  assert.equal(draftPreview(`${"a ".repeat(40)}b`), `${"a ".repeat(40).trimEnd()}…`);
  assert.equal(draftPreview(""), "");
  assert.equal(draftPreview(null), "");
});

test("a draft shown in a note: no invisible characters, no stacked marks, never cut inside a character", () => {
  const C1 = ["\x80", "\x85", "\x9b", "\x9f"];
  assert.equal(draftPreview(`a${C1.join("")}b`), "ab", "C1 controls");
  // Format characters: zero-width space, non-joiner, joiner, word joiner, byte-order mark, soft hyphen, the bidi
  // marks, embeddings, overrides and isolates, the interlinear annotation marks, and the invisible tag characters.
  const invisible = ["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u061c", "\u200e", "\u200f",
    "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\ufff9", "\ufffa", "\ufffb",
    "\u{e0001}", "\u{e0020}", "\u{e0069}", "\u{e007f}"];
  for (const ch of invisible) assert.equal(draftPreview(`a${ch}b`), "ab", JSON.stringify(ch));
  assert.equal(draftPreview("\u200b\u2060\nrm -rf ~/work"), "rm -rf ~/work", "an invisible line isn't the first with text");
  assert.equal(draftPreview(`a${"\u0301".repeat(200)}b`), `a${"\u0301".repeat(3)}b`, "at most 3 marks on a character");
  assert.equal(draftPreview("cafe\u0301 vie\u0302\u0323t"), "cafe\u0301 vie\u0302\u0323t", "a character's own marks kept");
  assert.equal(draftPreview(`${"x".repeat(79)}🇫🇷🇫🇷`), `${"x".repeat(79)}🇫🇷…`, "a flag is one character");
  assert.equal(draftPreview(`${"x".repeat(79)}👍🏽👍🏽`), `${"x".repeat(79)}👍🏽…`, "a skin tone stays with its hand");
  assert.equal(draftPreview(`${"x".repeat(79)}e\u0301e`), `${"x".repeat(79)}e\u0301…`, "a mark stays with its letter");
});

test("a step in time: its answer, or its own error", async () => {
  assert.equal(await inTime(Promise.resolve(3), 10), 3);
  await assert.rejects(inTime(Promise.reject("no box"), 10), (e) => e === "no box");
});

test("a step that takes too long: given up at its time limit, not before, and says so", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let gaveUp = null;
  const late = inTime(new Promise(() => {}), 5000).catch((e) => { gaveUp = e; });
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.equal(gaveUp, null);
  t.mock.timers.tick(1);
  await late;
  assert.equal(String(gaveUp), "took longer than 5 s");
});
