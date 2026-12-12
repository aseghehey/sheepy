import { test } from "node:test";
import assert from "node:assert/strict";
import { parseView, viewStyle, stepZoom, DEFAULT_VIEW } from "../src/lib/view.js";

test("a stored view comes back, unknown values as defaults", () => {
  assert.deepEqual(parseView('{"font":"serif","width":"wide","zoom":1.25,"theme":"light"}'), { font: "serif", width: "wide", zoom: 1.25, theme: "light", sidebar: true, sidebarWidth: 280, groupBy: "folder", viewerWidth: 520 });
  assert.equal(parseView('{"theme":"neon"}').theme, "system");
  assert.equal(parseView('{"groupBy":"none"}').groupBy, "none");
  assert.equal(parseView('{"groupBy":"tabs"}').groupBy, "folder");
  assert.deepEqual(parseView('{"font":"comic","width":"huge","zoom":3}'), DEFAULT_VIEW);
  for (const bad of [null, "", "{", "7", '"x"']) assert.deepEqual(parseView(bad), DEFAULT_VIEW);
});

test("a view's CSS variables", () => {
  const s = viewStyle({ font: "mono", width: "small", zoom: 1.5 });
  assert.match(s["--chat-font"], /monospace/);
  assert.equal(s["--col"], "640px");
  assert.equal(s["--zoom"], "1.5");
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
