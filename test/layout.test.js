import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
// Every rule's selectors and body.
const all = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ full: m[1].trim().replace(/\/\*[\s\S]*?\*\//g, "").trim(), sel: m[1].split(",").map((x) => x.trim().split(/\s+/).pop()), body: m[2] }));
const bodyOf = (name) => all.filter((r) => r.sel.includes(name)).map((r) => r.body).join(";");

test("the conversation is zoomed as a whole, never row by row: the list measures what it draws", () => {
  assert.doesNotMatch(bodyOf(".entry"), /zoom/, "no zoom on a row");
  assert.match(bodyOf(".conversation"), /zoom:\s*var\(--zoom\)/);
});

test("nothing in the conversation paints over the message box", () => {
  assert.match(bodyOf(".conversation"), /overflow:\s*hidden/);
  assert.match(bodyOf(".composer-wrap"), /z-index:\s*\d/);
});

test("a table column is never narrower than its longest word: cells break between words, not inside them", () => {
  // `anywhere` lets a column shrink to one letter ("P r i o r i t y" stacked); `break-word` keeps words whole.
  const cell = bodyOf("td");
  assert.match(cell, /overflow-wrap:\s*break-word/);
  assert.doesNotMatch(cell, /overflow-wrap:\s*anywhere/);
  assert.match(bodyOf("th"), /overflow-wrap:\s*break-word/);
  assert.match(bodyOf("table"), /overflow-x:\s*auto/, "a table too wide for the chat scrolls sideways");
});

test("a chat table's frame is as wide as its columns, not the whole message", () => {
  // Drawn as a block (so a wide table scrolls), a table would otherwise stretch its
  // border across the chat while the cells keep to the left.
  const chat = all.filter((r) => /(^|,)\s*\.md table\s*(,|$)/.test(r.full)).map((r) => r.body).join(";");
  assert.match(chat, /display:\s*block/);
  assert.match(chat, /border:\s*1px/);
  assert.match(chat, /width:\s*max-content/);
  assert.match(chat, /max-width:\s*100%/, "never wider than the message: it scrolls instead");
});

test("the window's buttons, the sidebar's buttons and the chat's header share one centre line", () => {
  const px = (body, prop) => Number((body.match(new RegExp(`(?:^|;|\\s)${prop}:\\s*([\\d.]+)px`, "g")) ?? []).pop()?.match(/([\d.]+)px/)[1]);
  const line = px(bodyOf(".sidebar-head"), "height") / 2;
  assert.equal(line, 28);
  // The panel's top inset plus half the chat header.
  const main = bodyOf(".main").match(/margin:\s*(\d+)px/g).pop();
  assert.equal(Number(main.match(/(\d+)px/)[1]) + px(bodyOf(".chat-head"), "height") / 2, line);
  // The window's buttons (16px high) are centred about 2px above the y they're given.
  for (const file of ["../src-tauri/tauri.conf.json", "../src-tauri/tauri.dev.conf.json"]) {
    const win = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")).app.windows[0];
    assert.equal(win.titleBarStyle, "Overlay");
    assert.ok(Math.abs(win.trafficLightPosition.y - 2.25 - line) <= 0.5, `${file}: the window's buttons on the line`);
  }
});

test("the message box floats: the dock is placed over the conversation and the list keeps room for it", () => {
  assert.match(bodyOf(".dock"), /position:\s*absolute/);
  assert.match(bodyOf(".dock"), /bottom:\s*0/);
  assert.match(bodyOf(".dock-space"), /var\(--dock-h/);
  assert.match(bodyOf(".chat"), /position:\s*relative/);
});

test("a host's or group's + and × take no room: the counts line up on the right", () => {
  assert.match(bodyOf(".actions"), /position:\s*absolute/);
});

test("a notice at the top right is a solid card: what's under it never shows through its text", () => {
  // The header's title and buttons sit under the notices; a see-through tint made them unreadable.
  const notice = all.filter((r) => /(^|,)\s*\.notices > \.banner\s*(,|$)/.test(r.full)).map((r) => r.body).join(";");
  assert.match(notice, /background:\s*var\(--card\)/);
  assert.match(notice, /color:\s*var\(--fg\)/);
  assert.match(notice, /box-shadow:\s*var\(--shadow\)/);
  // Nothing later for a notice paints it see-through again.
  for (const r of all.filter((r) => /\.notices\b/.test(r.full))) {
    assert.doesNotMatch(r.body, /background:\s*(rgba|transparent|color-mix\([^)]*transparent)/, r.full);
  }
  // A notice that's only news has its own stripe; one about a failure keeps red.
  const info = all.filter((r) => /(^|,)\s*\.notices > \.banner\.info\s*(,|$)/.test(r.full)).map((r) => r.body).join(";");
  assert.match(notice, /border-left:\s*3px solid var\(--blocked\)/);
  assert.match(info, /border-left-color:\s*var\(--mine\)/);
});
