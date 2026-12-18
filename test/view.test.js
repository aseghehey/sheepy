import { test } from "node:test";
import assert from "node:assert/strict";
import { parseView, viewStyle, stepZoom, colWidth, DEFAULT_VIEW, FONTS, SIZES, WIDTHS, COL_PAD } from "../src/lib/view.js";

test("a stored view comes back, unknown values as defaults", () => {
  assert.deepEqual(parseView('{"font":"serif","width":"wide","zoom":1.25,"theme":"light"}'), { font: "serif", width: "wide", zoom: 1.25, size: 14, theme: "light", sidebar: true, sidebarWidth: 280, groupBy: "folder", naming: "random", viewerWidth: 520, shellHeight: 280 });
  assert.equal(parseView('{"naming":"auto"}').naming, "auto");
  assert.equal(parseView('{"naming":"cheesy"}').naming, "random");
  assert.equal(parseView('{"theme":"neon"}').theme, "system");
  assert.equal(parseView('{"groupBy":"none"}').groupBy, "none");
  assert.equal(parseView('{"groupBy":"tabs"}').groupBy, "folder");
  assert.deepEqual(parseView('{"font":"comic","width":"huge","zoom":3}'), DEFAULT_VIEW);
  for (const bad of [null, "", "{", "7", '"x"']) assert.deepEqual(parseView(bad), DEFAULT_VIEW);
});

test("a view's CSS variables", () => {
  const s = viewStyle({ font: "mono", width: "small", zoom: 1.5, size: 16 });
  assert.match(s["--chat-font"], /monospace/);
  assert.equal(s["--col"], "min(748px, 70%)", "70 monospace letters at 16 px, or 70% of the room");
  assert.equal(s["--zoom"], "1.5");
  assert.equal(s["--chat-size"], "16px");
  assert.equal(viewStyle({ font: "mono", width: "small", zoom: 1 })["--chat-size"], "14px", "views saved before there was a size");
});

test("the text size: kept when it's one of the sizes, 14 otherwise", () => {
  assert.equal(DEFAULT_VIEW.size, 14);
  assert.equal(parseView(JSON.stringify({ size: 18 })).size, 18);
  assert.equal(parseView(JSON.stringify({ size: 17 })).size, 14);
  assert.equal(parseView(JSON.stringify({ size: "big" })).size, 14);
  assert.equal(parseView(JSON.stringify({ font: "serif" })).size, 14, "views saved before there was a size");
});

test("zoom steps stop at the ends", () => {
  assert.equal(stepZoom(1, 1), 1.1);
  assert.equal(stepZoom(1, -1), 0.9);
  assert.equal(stepZoom(1.75, 1), 1.75);
  assert.equal(stepZoom(0.8, -1), 0.8);
  assert.equal(stepZoom(1.3, 1), 1.1, "an unknown zoom steps from 100%");
});

import { isSidebarKey } from "../src/lib/view.js";
test("the sidebar's shown unless it was hidden, and an odd stored value doesn't hide it", () => {
  assert.equal(DEFAULT_VIEW.sidebar, true);
  assert.equal(parseView(null).sidebar, true);
  assert.equal(parseView(JSON.stringify({ sidebar: false })).sidebar, false);
  assert.equal(parseView(JSON.stringify({ sidebar: true, zoom: 1.1 })).sidebar, true);
  assert.equal(parseView(JSON.stringify({ sidebar: "no" })).sidebar, true);
  assert.equal(parseView(JSON.stringify({ font: "system" })).sidebar, true, "views saved before there was a setting");
});

test("⌃⌘S hides and shows the sidebar; nothing else does", () => {
  assert.ok(isSidebarKey({ key: "s", metaKey: true, ctrlKey: true }));
  assert.ok(isSidebarKey({ key: "S", metaKey: true, ctrlKey: true }));
  assert.ok(!isSidebarKey({ key: "s", metaKey: true }), "⌘S");
  assert.ok(!isSidebarKey({ key: "s", ctrlKey: true }), "⌃S");
  assert.ok(!isSidebarKey({ key: "s", metaKey: true, ctrlKey: true, shiftKey: true }));
  assert.ok(!isSidebarKey({ key: "s", metaKey: true, ctrlKey: true, altKey: true }));
  assert.ok(!isSidebarKey({ key: "d", metaKey: true, ctrlKey: true }));
  assert.ok(!isSidebarKey(null));
});

import { clampSidebar, SIDEBAR_MIN, SIDEBAR_MAX } from "../src/lib/view.js";
test("the sidebar's width: kept, within its limits, the usual one for anything odd", () => {
  assert.equal(DEFAULT_VIEW.sidebarWidth, 280);
  assert.equal(parseView(null).sidebarWidth, 280);
  assert.equal(parseView(JSON.stringify({ sidebarWidth: 340 })).sidebarWidth, 340);
  assert.equal(parseView(JSON.stringify({ sidebarWidth: 50 })).sidebarWidth, SIDEBAR_MIN);
  assert.equal(parseView(JSON.stringify({ sidebarWidth: 5000 })).sidebarWidth, SIDEBAR_MAX);
  assert.equal(parseView(JSON.stringify({ sidebarWidth: "wide" })).sidebarWidth, 280);
  assert.equal(parseView(JSON.stringify({ font: "system" })).sidebarWidth, 280, "views saved before there was a width");
  assert.equal(clampSidebar(301.6), 302);
  assert.equal(clampSidebar(NaN), 280);
});

import { clampViewer, VIEWER_MIN, VIEWER_MAX } from "../src/lib/view.js";
test("the file viewer's width: kept, within its limits, the usual one for anything odd", () => {
  assert.equal(DEFAULT_VIEW.viewerWidth, 520);
  assert.equal(parseView(null).viewerWidth, 520);
  assert.equal(parseView(JSON.stringify({ viewerWidth: 640 })).viewerWidth, 640);
  assert.equal(parseView(JSON.stringify({ viewerWidth: 10 })).viewerWidth, VIEWER_MIN);
  assert.equal(parseView(JSON.stringify({ viewerWidth: 99999 })).viewerWidth, VIEWER_MAX);
  assert.equal(parseView(JSON.stringify({ viewerWidth: "half" })).viewerWidth, 520);
  assert.equal(parseView(JSON.stringify({ sidebarWidth: 300 })).viewerWidth, 520, "views saved before there was a viewer");
  assert.equal(clampViewer(400.4), 400);
  assert.equal(clampViewer(undefined), 520);
});

import { cardPlace } from "../src/lib/view.js";
test("a row's card sits just above it, or below when there's no room above", () => {
  assert.deepEqual(cardPlace({ left: 10, top: 300, bottom: 326 }, 90), { left: 22, top: 204 });
  assert.deepEqual(cardPlace({ left: 10, top: 60, bottom: 86 }, 90), { left: 22, top: 92 }, "near the top: below");
  assert.deepEqual(cardPlace(null, 90), { left: 12, top: 6 });
});

import { clampShell, isShellKey, SHELL_MIN, SHELL_MAX } from "../src/lib/view.js";
test("the terminal panel's height: kept, within its limits, the usual one for anything odd", () => {
  assert.equal(parseView(null).shellHeight, 280);
  assert.equal(parseView(JSON.stringify({ shellHeight: 400 })).shellHeight, 400);
  assert.equal(parseView(JSON.stringify({ shellHeight: 5 })).shellHeight, SHELL_MIN);
  assert.equal(parseView(JSON.stringify({ shellHeight: 99999 })).shellHeight, SHELL_MAX);
  assert.equal(parseView(JSON.stringify({ shellHeight: "tall" })).shellHeight, 280);
  assert.equal(parseView(JSON.stringify({ font: "system" })).shellHeight, 280, "views saved before there was a panel");
  assert.equal(clampShell(300.6), 301);
});

test("⌃` shows and hides the terminal panel; nothing else does", () => {
  assert.ok(isShellKey({ key: "`", ctrlKey: true }));
  assert.ok(isShellKey({ key: "Dead", code: "Backquote", ctrlKey: true }), "a keyboard where ` is a dead key");
  assert.ok(!isShellKey({ key: "`" }));
  assert.ok(!isShellKey({ key: "`", metaKey: true }), "⌘` goes between windows");
  assert.ok(!isShellKey({ key: "`", ctrlKey: true, altKey: true }));
  assert.ok(!isShellKey({ key: "a", ctrlKey: true }));
  assert.ok(!isShellKey(null));
});

// The column as CSS: `min(<px>px, <share>%)`. Its two parts, as numbers.
const parts = (css) => {
  const m = /^min\((\d+)px, (\d+)%\)$/.exec(css);
  assert.ok(m, `not a min(px, %): ${css}`);
  return { px: Number(m[1]), share: Number(m[2]) };
};

test("the column's width is in letters: it grows with the text size and the font", () => {
  const at = (width, font, size) => parts(viewStyle({ font, width, zoom: 1, size })["--col"]).px;
  for (const w of WIDTHS) {
    for (const f of FONTS) {
      const widths = SIZES.map((size) => at(w.id, f.id, size));
      assert.deepEqual(widths, [...widths].sort((a, b) => a - b), `${w.id} ${f.id} grows with the text`);
      assert.ok(widths[0] < widths.at(-1));
    }
    assert.ok(at(w.id, "mono", 14) > at(w.id, "system", 14), "monospace letters are wider");
  }
  // At the usual 14 px system text: about 70, 90 and 120 letters a line.
  assert.deepEqual(WIDTHS.map((w) => at(w.id, "system", 14)), [500, 627, 817]);
});

test("each width is also a share of the room, so the three stay apart in any window", () => {
  const room = (w, px) => { const c = parts(viewStyle({ font: "system", width: w, zoom: 1, size: 14 })["--col"]); return Math.min(c.px, (c.share / 100) * px); };
  for (const px of [360, 500, 640, 800, 1000]) {
    const [small, medium, wide] = ["small", "medium", "wide"].map((w) => room(w, px));
    assert.ok(small < medium && medium < wide, `apart at ${px} px: ${small} ${medium} ${wide}`);
    assert.ok(wide <= px, "never wider than the room");
  }
  assert.equal(room("wide", 600), 600, "Wide fills a small window");
  assert.equal(room("wide", 2400), 817, "but stops where lines get too long, however wide the window");
});

test("Wide stays readable: no more than about 120 letters a line, in any font or size", () => {
  for (const f of FONTS) for (const size of SIZES) {
    const { px, share } = parts(colWidth(WIDTHS.at(-1), f, size));
    const letters = (px - COL_PAD) / (f.em * size);
    assert.ok(letters >= 119 && letters <= 121, `${f.id} ${size}: ${letters}`);
    assert.equal(share, 100);
  }
});

test("a view with an unknown width or font gets the usual column", () => {
  assert.equal(viewStyle({ font: "comic", width: "huge", zoom: 1, size: 14 })["--col"], "min(627px, 85%)");
  assert.equal(viewStyle({ font: "system", width: "medium", zoom: 1, size: 99 })["--col"], "min(627px, 85%)", "an unknown size is 14 px");
});
