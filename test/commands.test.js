import { test } from "node:test";
import assert from "node:assert/strict";
import { commandList, filterCommands } from "../src/lib/commands.js";
import { keysOf } from "../src/lib/keys.js";

const hosts = [
  { name: "This computer", groups: [{ name: "Random", sessions: [{ address: "t1", title: "Fix login", status: "idle" }] }] },
  { name: "vps", groups: [{ name: "Library work", sessions: [{ address: "vps/t2", title: "Release notes", status: "working" }] }] },
];
const view = { font: "system", width: "medium", zoom: 1, theme: "system" };

test("actions and every session to go to", () => {
  const list = commandList(hosts, view, keysOf({}));
  assert.ok(list.find((c) => c.id === "search" && c.keys === "⇧⌘F"));
  assert.ok(list.find((c) => c.id === "find" && c.keys === "⌘F"));
  assert.deepEqual(list.find((c) => c.id === "find").run, { kind: "event", name: "sheepy:find" });
  assert.ok(list.find((c) => c.id === "shortcuts" && c.keys === "⌘/"));
  assert.equal(list.find((c) => c.id === "zoom-in").run.change.zoom, 1.1);
  assert.equal(list.find((c) => c.id === "theme-system").on, true);
  const go = list.filter((c) => c.group === "Go to");
  assert.deepEqual(go.map((c) => [c.title, c.detail]), [["Fix login", "This computer · Random"], ["Release notes", "vps · Library work"]]);
  assert.deepEqual(go[1].run.target, { kind: "session", address: "vps/t2", title: "Release notes" });
});

test("filtering: all words, titles starting with the query first", () => {
  const list = commandList(hosts, view);
  assert.equal(filterCommands(list, "").length, list.length);
  assert.deepEqual(filterCommands(list, "release").map((c) => c.title), ["Release notes"]);
  assert.deepEqual(filterCommands(list, "vps").map((c) => c.title), ["Release notes"], "the detail counts");
  const zoom = filterCommands(list, "zoom");
  assert.deepEqual(zoom.slice(0, 2).map((c) => c.id), ["zoom-in", "zoom-out"]);
  assert.equal(filterCommands(list, "appearance dark")[0].id, "theme-dark");
  // The theme gallery comes first for what someone looking for it would type.
  for (const q of ["gallery", "theme", "themes", "theme gallery", "browse", "appearance"]) assert.equal(filterCommands(list, q)[0]?.id, "themes", q);
  assert.deepEqual(filterCommands(list, "nothing like this"), []);
});

test("the palette hides the sidebar when it's shown, and shows it when it's hidden", () => {
  const shown = commandList([], { sidebar: true, zoom: 1 }, keysOf({})).find((c) => c.id === "sidebar");
  assert.equal(shown.title, "Hide sidebar");
  assert.deepEqual(shown.run, { kind: "view", change: { sidebar: false } });
  assert.equal(shown.keys, "⌃⌘S");
  const hidden = commandList([], { sidebar: false, zoom: 1 }).find((c) => c.id === "sidebar");
  assert.equal(hidden.title, "Show sidebar");
  assert.deepEqual(hidden.run, { kind: "view", change: { sidebar: true } });
});

test("⌘K marks this session unread, or every session read", () => {
  const list = commandList([], { zoom: 1 });
  assert.deepEqual(list.find((c) => c.id === "mark-unread").run, { kind: "event", name: "sheepy:mark-unread" });
  assert.deepEqual(list.find((c) => c.id === "mark-all-read").run, { kind: "event", name: "sheepy:mark-all-read" });
  assert.equal(filterCommands(list, "unread")[0].id, "mark-unread");
});

test("⌘K sets the open session's output style", () => {
  const list = commandList([], { zoom: 1 });
  const s = list.find((c) => c.id === "style-Explanatory");
  assert.equal(s.title, "Output style: Explanatory");
  assert.deepEqual(s.run, { kind: "session-command", text: "/output-style Explanatory" });
});

test("moving a session between its terminal and Sheepy's chat is in ⌘K, found by either word", () => {
  const all = commandList([], {});
  const chat = all.find((c) => c.id === "move-to-chat");
  const term = all.find((c) => c.id === "move-to-terminal");
  assert.deepEqual(chat.run, { kind: "event", name: "sheepy:move-to-chat" });
  assert.deepEqual(term.run, { kind: "event", name: "sheepy:move-to-terminal" });
  assert.ok(filterCommands(all, "move chat").some((c) => c.id === "move-to-chat"));
  assert.ok(filterCommands(all, "terminal").some((c) => c.id === "move-to-terminal"));
});

test("⌘K has how long things take, as an event the window opens", () => {
  const t = commandList([], {}).find((c) => c.id === "timings");
  assert.equal(t.title, "How long things take…");
  assert.deepEqual(t.run, { kind: "event", name: "sheepy:timings" });
});

test("the palette shows each command's shortcut as the person set it, and none for one without", () => {
  const list = commandList([], { zoom: 1 }, keysOf({ palette: ["cmd+p"], search: [], "theme-dark": ["ctrl+cmd+d"] }));
  assert.equal(list.find((c) => c.id === "search").keys, undefined, "its shortcut removed");
  assert.equal(list.find((c) => c.id === "theme-dark").keys, "⌃⌘D", "a shortcut given to a theme");
  assert.equal(list.find((c) => c.id === "new").keys, "⌘N");
  assert.equal(commandList([], { zoom: 1 }).find((c) => c.id === "new").keys, undefined, "no shortcuts given: none shown");
});
