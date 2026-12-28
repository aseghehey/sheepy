import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIONS, chordOf, normalChord, formatChord, shortcutHint, parseKeys, keysOf, actionOf, runsAt,
  inTextField, setChord, refusal, removeChord, resetAction, changed, filterActions, pressed, chordsOf, recordPress,
} from "../src/lib/keys.js";
import { commandList } from "../src/lib/commands.js";

const press = (key, mods = {}, code) => ({ key, code, ...mods });
const run = (e, changes = {}) => pressed(e, keysOf(changes))?.id ?? null;

test("a key press becomes a shortcut, its modifiers in the Mac's order", () => {
  assert.equal(chordOf(press("k", { metaKey: true })), "cmd+k");
  assert.equal(chordOf(press("F", { metaKey: true, shiftKey: true })), "shift+cmd+f");
  assert.equal(chordOf(press("s", { metaKey: true, ctrlKey: true })), "ctrl+cmd+s");
  assert.equal(chordOf(press("S", { metaKey: true, ctrlKey: true })), "ctrl+cmd+s", "caps lock");
  assert.equal(chordOf(press("Tab", { ctrlKey: true, shiftKey: true })), "ctrl+shift+tab");
  assert.equal(chordOf(press("ArrowDown", { altKey: true })), "alt+down");
  assert.equal(chordOf(press("Escape", { shiftKey: true })), "shift+escape");
  assert.equal(chordOf(press("F5")), "f5");
  assert.equal(chordOf(press(",", { metaKey: true })), "cmd+,");
});

test("a key that types something else with ⇧ or ⌥ is read by where it is", () => {
  assert.equal(chordOf(press("{", { metaKey: true, shiftKey: true }, "BracketLeft")), "shift+cmd+[");
  assert.equal(chordOf(press("+", { metaKey: true, shiftKey: true }, "Equal")), "shift+cmd+=");
  assert.equal(chordOf(press("!", { metaKey: true, shiftKey: true }, "Digit1")), "shift+cmd+1");
  assert.equal(chordOf(press("å", { metaKey: true, altKey: true }, "KeyA")), "alt+cmd+a");
  assert.equal(chordOf(press("Dead", { ctrlKey: true }, "Backquote")), "ctrl+`", "a keyboard where ` is a dead key");
  assert.deepEqual(chordsOf(press("ö", { metaKey: true }, "BracketLeft")), ["cmd+ö", "cmd+["], "a keyboard with other keys there: its own sign, then where it is");
  // A layout's own letters count as what they type: ⌘Z on a German keyboard is ⌘Z.
  assert.equal(chordOf(press("z", { metaKey: true }, "KeyY")), "cmd+z");
});

test("a modifier on its own, or nothing, isn't a shortcut", () => {
  for (const k of ["Shift", "Meta", "Control", "Alt", "CapsLock"]) assert.equal(chordOf(press(k, { metaKey: true })), null);
  assert.equal(chordOf(null), null);
  assert.equal(chordOf(press("Unidentified")), null);
});

test("every default shortcut is written the one way key presses are, and none is taken twice", () => {
  const seen = new Map();
  for (const a of ACTIONS) {
    for (const k of a.keys) {
      assert.equal(normalChord(k), k, `${a.id}: ${k}`);
      assert.equal(refusal(k), null, `${a.id} takes ${k}`);
      assert.ok(!seen.has(k), `${k}: ${seen.get(k)} and ${a.id}`);
      seen.set(k, a.id);
    }
  }
  assert.equal(new Set(ACTIONS.map((a) => a.id)).size, ACTIONS.length, "ids are unique");
});

test("every action with a palette command runs that command; the others are carried out by the window", () => {
  const ids = new Set(commandList([], {}).map((c) => c.id));
  const windowOnly = ["palette", "find-next", "find-previous", "previous-session", "next-session", "previous-unread", "next-unread", "focus-message",
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `session-${n}`)];
  for (const a of ACTIONS) assert.ok(ids.has(a.id) || windowOnly.includes(a.id), `${a.id} runs nothing`);
});

test("the defaults: what other Mac apps use", () => {
  assert.equal(run(press("k", { metaKey: true })), "palette");
  assert.equal(run(press("n", { metaKey: true })), "new");
  assert.equal(run(press("/", { metaKey: true })), "shortcuts");
  assert.equal(run(press(",", { metaKey: true })), "agent-settings");
  assert.equal(run(press("Tab", { ctrlKey: true })), "next-session");
  assert.equal(run(press("Tab", { ctrlKey: true, shiftKey: true })), "previous-session");
  assert.equal(run(press("}", { metaKey: true, shiftKey: true }, "BracketRight")), "next-session");
  assert.equal(run(press("[", { metaKey: true })), "back");
  assert.equal(run(press("1", { metaKey: true })), "session-1");
  assert.equal(run(press("9", { metaKey: true })), "session-9");
  assert.equal(run(press("u", { metaKey: true, shiftKey: true })), "mark-unread");
  assert.equal(run(press("A", { metaKey: true, shiftKey: true })), "mark-all-read");
  assert.equal(run(press("Escape", { shiftKey: true })), null, "⇧Esc is Esc in the message box, so it isn't a default");
  assert.equal(run(press("`", { ctrlKey: true }, "Backquote")), "shell");
  assert.equal(run(press("+", { metaKey: true, shiftKey: true }, "Equal")), "zoom-in", "⌘+ with ⇧");
  assert.equal(run(press("=", { metaKey: true })), "zoom-in", "⌘+ without");
  assert.equal(run(press("s", { metaKey: true })), null, "⌘S does nothing");
  assert.equal(run(press("b", { metaKey: true })), null, "⌘B stays bold in the message box");
  assert.equal(run(press("w", { metaKey: true })), null, "⌘W stays the Mac's");
  assert.equal(run(press("k")), null);
});

test("where a shortcut runs goes by its keys: ⌘ and ⌃ ones while typing or in a dialog, ⌘ ones and ⌃` in a terminal", () => {
  const places = ["window", "field", "terminal"];
  const where = (chord) => places.filter((p) => runsAt(chord, p));
  assert.deepEqual(where("cmd+k"), places);
  assert.deepEqual(where("ctrl+cmd+s"), places);
  assert.deepEqual(where("ctrl+tab"), ["window", "field"], "⌃ keys are the shell's");
  assert.deepEqual(where("ctrl+`"), places, "the terminal panel's own");
  assert.deepEqual(where("shift+escape"), ["window"], "Esc with ⇧ held is Esc in a box or a dialog");
  assert.deepEqual(where("alt+down"), ["window"], "⌥↓ moves the cursor in a box");
  assert.deepEqual(where("m"), ["window"]);
  assert.deepEqual(where(null), []);
});

test("text fields are where the person types; buttons and checkboxes aren't", () => {
  assert.ok(inTextField({ tagName: "TEXTAREA" }));
  assert.ok(inTextField({ tagName: "INPUT", type: "text" }));
  assert.ok(inTextField({ tagName: "INPUT", type: "search" }));
  assert.ok(inTextField({ tagName: "INPUT" }), "no type: text");
  assert.ok(inTextField({ tagName: "DIV", isContentEditable: true }));
  assert.ok(!inTextField({ tagName: "INPUT", type: "checkbox" }));
  assert.ok(!inTextField({ tagName: "BUTTON" }));
  assert.ok(!inTextField(null));
  assert.ok(!inTextField(window_()));
});
function window_() { return { addEventListener() {} }; }

test("written shortcuts made tidy, or refused", () => {
  assert.equal(normalChord("Cmd+Shift+F"), "shift+cmd+f");
  assert.equal(normalChord("alt+cmd+a"), "alt+cmd+a");
  assert.equal(normalChord("command+k"), null, "only the names Sheepy writes");
  assert.equal(normalChord("cmd++"), "cmd+=");
  assert.equal(normalChord("f12"), "f12");
  assert.equal(normalChord("cmd+cmd+k"), null, "twice");
  assert.equal(normalChord("hyper+k"), null);
  assert.equal(normalChord("cmd+"), null);
  assert.equal(normalChord("cmd+enterprise"), null);
  assert.equal(normalChord(""), null);
  assert.equal(normalChord(null), null);
});

test("how shortcuts are shown", () => {
  assert.equal(formatChord("shift+cmd+f"), "⇧⌘F");
  assert.equal(formatChord("ctrl+cmd+s"), "⌃⌘S");
  assert.equal(formatChord("ctrl+shift+tab"), "⌃⇧⇥");
  assert.equal(formatChord("alt+shift+down"), "⌥⇧↓");
  assert.equal(formatChord("shift+escape"), "⇧Esc");
  assert.equal(formatChord("cmd+,"), "⌘,");
  assert.equal(formatChord("f5"), "F5");
  assert.equal(formatChord(""), "");
  assert.equal(formatChord(null), "");
});

test("an action's shortcut for a button's title", () => {
  const keys = keysOf({ archived: [] });
  assert.equal(shortcutHint(keys, "search"), " (⇧⌘F)");
  assert.equal(shortcutHint(keys, "archived"), "");
  assert.equal(shortcutHint(keys, "no-such-action"), "");
});

test("stored changes come back; anything odd is dropped", () => {
  const known = new Set([...ACTIONS.map((a) => a.id), ...commandList([], {}).map((c) => c.id)]);
  assert.deepEqual(parseKeys('{"palette":["cmd+p"],"sidebar":[]}', known), { palette: ["cmd+p"], sidebar: [] });
  assert.deepEqual(parseKeys('{"palette":["Cmd+P","cmd+p","nonsense+p"]}', known), { palette: ["cmd+p"] }, "tidied, once each");
  assert.deepEqual(parseKeys('{"theme-dark":["ctrl+cmd+t"]}', known), { "theme-dark": ["ctrl+cmd+t"] }, "a palette command");
  assert.deepEqual(parseKeys('{"go:t1":["cmd+j"]}', known), {}, "a session isn't an action");
  assert.deepEqual(parseKeys('{"palette":"cmd+p"}', known), {});
  for (const bad of [null, "", "{", "7", "[]", '"x"']) assert.deepEqual(parseKeys(bad, known), {});
});

test("a person's changes go over the defaults, and the rest stay", () => {
  const keys = keysOf({ palette: ["cmd+p"], sidebar: [] });
  assert.deepEqual(keys.palette, ["cmd+p"]);
  assert.deepEqual(keys.sidebar, []);
  assert.deepEqual(keys.search, ["shift+cmd+f"]);
  assert.equal(actionOf("cmd+k", keys), null, "⌘K no longer opens the commands");
  assert.equal(actionOf("cmd+p", keys), "palette");
  assert.equal(actionOf(null, keys), null);
});

test("setting a shortcut takes it from the action that had it", () => {
  const r = setChord({}, "fork-session", "cmd+n");
  assert.deepEqual(r.took, ["new"]);
  assert.deepEqual(r.changes, { "fork-session": ["cmd+n"], new: [] });
  assert.equal(actionOf("cmd+n", keysOf(r.changes)), "fork-session");
});

test("setting replaces an action's shortcuts, or adds one", () => {
  assert.deepEqual(setChord({}, "palette", "cmd+p").changes, { palette: ["cmd+p"] });
  assert.deepEqual(setChord({}, "palette", "cmd+p", { replace: false }).changes, { palette: ["cmd+k", "cmd+p"] });
  // Back to exactly the default: no change kept, so a later default reaches the person.
  assert.deepEqual(setChord({ palette: ["cmd+p"] }, "palette", "cmd+k").changes, {});
  assert.deepEqual(setChord({}, "palette", "cmd+k", { replace: false }).changes, {}, "adding one it has");
});

test("shortcuts the Mac or typing needs are refused, with why", () => {
  assert.match(setChord({}, "palette", "cmd+q").error, /quits Sheepy/);
  assert.match(setChord({}, "palette", "cmd+c").error, /copies/);
  assert.match(setChord({}, "palette", "shift+cmd+z").error, /redoes/);
  assert.match(setChord({}, "palette", "enter").error, /on its own/);
  assert.match(setChord({}, "palette", "escape").error, /on its own/);
  assert.match(setChord({}, "palette", "nonsense").error, /isn't a shortcut/);
  assert.ok(setChord({}, "fork-session", "j").changes, "a plain letter works outside text fields");
  assert.ok(setChord({}, "fork-session", "alt+enter").changes, "with a modifier, Enter is fine");
});

test("removing one shortcut, and resetting an action", () => {
  assert.deepEqual(removeChord({}, "sidebar", "shift+cmd+s").changes, { sidebar: ["ctrl+cmd+s"] });
  assert.deepEqual(removeChord({ sidebar: ["ctrl+cmd+s"] }, "sidebar", "shift+cmd+s").changes, { sidebar: ["ctrl+cmd+s"] }, "one it doesn't have");
  assert.ok(changed({ sidebar: [] }, "sidebar"));
  assert.ok(!changed({}, "sidebar"));
  // ⌘N went to Fork; resetting New takes it back.
  const took = setChord({}, "fork-session", "cmd+n").changes;
  const back = resetAction(took, "new").changes;
  assert.deepEqual(back, {}, "Fork has no shortcut by default: nothing left to keep");
  assert.equal(actionOf("cmd+n", keysOf(back)), "new");
  assert.deepEqual(resetAction({}, "new").changes, {}, "nothing to reset");
});

test("a palette command can take a shortcut and lose it", () => {
  const more = [...ACTIONS, { id: "theme-dark", title: "Appearance: Dark", group: "View", keys: [] }];
  const r = setChord({}, "theme-dark", "ctrl+cmd+t", { actions: more });
  assert.deepEqual(r.changes, { "theme-dark": ["ctrl+cmd+t"] });
  assert.equal(actionOf("ctrl+cmd+t", keysOf(r.changes)), "theme-dark");
  assert.deepEqual(resetAction(r.changes, "theme-dark", more).changes, {});
});

test("finding an action by its name or its shortcut", () => {
  const keys = keysOf({});
  assert.ok(filterActions(ACTIONS, keys, "hide the sidebar").some((a) => a.id === "sidebar"));
  assert.ok(filterActions(ACTIONS, keys, "SIDEBAR").every((a) => /sidebar/i.test(a.title)));
  assert.ok(filterActions(ACTIONS, keys, "⌘K").some((a) => a.id === "palette"));
  assert.ok(filterActions(ACTIONS, keys, "cmd+k").some((a) => a.id === "palette"));
  assert.ok(filterActions(ACTIONS, keys, "go to").length >= 4, "by its group");
  assert.deepEqual(filterActions(ACTIONS, keys, "nothing like this"), []);
  assert.equal(filterActions(ACTIONS, keys, "").length, ACTIONS.length);
});

test("a + key that types + without ⇧ is the = key: the number pad, and German, Nordic, Spanish and Italian keyboards", () => {
  assert.equal(chordOf(press("+", { metaKey: true }, "NumpadAdd")), "cmd+=");
  assert.equal(chordOf(press("+", { metaKey: true }, "BracketRight")), "cmd+=", "German");
  assert.equal(chordOf(press("+", { metaKey: true }, "Minus")), "cmd+=", "Swedish");
  assert.equal(run(press("+", { metaKey: true }, "NumpadAdd")), "zoom-in");
  // Shown as Mac menus show zoom in.
  assert.equal(formatChord("cmd+="), "⌘+");
  assert.equal(formatChord(chordOf(press("+", { metaKey: true }, "NumpadAdd"))), "⌘+");
});

test("⌥Space is a shortcut, though it types a no-break space", () => {
  assert.equal(chordOf(press("\u00a0", { altKey: true }, "Space")), "alt+space");
});

test("a shortcut a person chose wins over a later Sheepy's default for another action, whichever is listed first", () => {
  const later = (first) => {
    const added = { id: "new-thing", title: "New thing", group: "Sessions", keys: ["cmd+j"] };
    return first ? [added, ...ACTIONS] : [...ACTIONS, added];
  };
  const mine = { "fork-session": ["cmd+j"] };
  for (const first of [true, false]) {
    const keys = keysOf(mine, later(first));
    assert.equal(actionOf("cmd+j", keys), "fork-session", `new action listed ${first ? "first" : "last"}`);
    assert.deepEqual(keys["new-thing"], [], "the default gives way");
  }
  // A palette command's shortcut, the same.
  assert.equal(actionOf("ctrl+cmd+t", keysOf({ "theme-dark": ["ctrl+cmd+t"] }, [{ id: "toggle-dark", title: "Dark", group: "View", keys: ["ctrl+cmd+t"] }])), "theme-dark");
});

test("stored shortcuts for actions that no longer exist, or ones Sheepy refuses, are dropped", () => {
  const known = new Set(["palette", "theme-dark"]);
  assert.deepEqual(parseKeys('{"palette":["cmd+p"],"theme-dark":["ctrl+cmd+t"]}', known), { palette: ["cmd+p"], "theme-dark": ["ctrl+cmd+t"] });
  assert.deepEqual(parseKeys('{"theme-gone":["cmd+e"]}', known), {}, "a theme a later Sheepy dropped");
  assert.deepEqual(parseKeys('{"constructor":["cmd+j"],"__proto__":["cmd+j"]}', known), {}, "names every object has");
  assert.deepEqual(parseKeys('{"palette":["cmd+c","escape","cmd+p"]}', known), { palette: ["cmd+p"] }, "what setting one refuses");
});

test("removing a default and adding it back keeps no change", () => {
  const removed = removeChord({}, "sidebar", "ctrl+cmd+s").changes;
  assert.deepEqual(removed, { sidebar: ["shift+cmd+s"] });
  assert.deepEqual(setChord(removed, "sidebar", "ctrl+cmd+s", { replace: false }).changes, {});
});

test("shortcuts macOS takes first, or that typing and moving around need, are refused", () => {
  for (const [chord, why] of [
    ["shift+cmd+3", /screenshot/], ["shift+cmd+4", /screenshot/], ["shift+cmd+5", /screenshot/],
    ["ctrl+cmd+q", /locks/], ["shift+cmd+q", /logs out/], ["ctrl+left", /space/], ["ctrl+right", /space/], ["alt+cmd+d", /Dock/],
    ["cmd+left", /line/], ["cmd+right", /line/], ["cmd+up", /start/], ["cmd+down", /end/], ["cmd+backspace", /line/],
    ["ctrl+a", /line/], ["ctrl+e", /line/], ["ctrl+k", /line/],
    ["cmd+b", /bold/], ["cmd+i", /italic/], ["cmd+e", /code/],
  ]) assert.match(setChord({}, "palette", chord).error ?? "", why, chord);
  for (const chord of ["up", "down", "left", "right", "shift+tab", "shift+up", "home", "pageup"]) {
    assert.match(setChord({}, "palette", chord).error ?? "", /on its own/, chord);
  }
  assert.ok(setChord({}, "fork-session", "alt+up").changes, "with ⌥, an arrow is fine");
  assert.ok(setChord({}, "fork-session", "shift+escape").changes, "⇧Esc can be set");
});

test("more of the defaults, and keys that run nothing", () => {
  assert.equal(run(press("}", { metaKey: true, shiftKey: true }, "BracketRight")), "next-session");
  assert.equal(run(press("{", { metaKey: true, shiftKey: true }, "BracketLeft")), "previous-session");
  assert.equal(run(press("]", { metaKey: true }, "BracketRight")), "forward");
  assert.equal(run(press("s", { metaKey: true, ctrlKey: true })), "sidebar");
  assert.equal(run(press("S", { metaKey: true, shiftKey: true })), "sidebar");
  assert.equal(run(press(".", { metaKey: true })), "stop");
  assert.equal(run(press("g", { metaKey: true })), "find-next");
  assert.equal(run(press("G", { metaKey: true, shiftKey: true })), "find-previous");
  assert.equal(run(press("-", { metaKey: true })), "zoom-out");
  assert.equal(run(press("0", { metaKey: true })), "zoom-reset");
  for (const e of [
    press("[", {}, "BracketLeft"), press("s", { ctrlKey: true }), press("s", { ctrlKey: true, shiftKey: true, metaKey: true }),
    press("s", { ctrlKey: true, altKey: true, metaKey: true }), press("d", { ctrlKey: true, metaKey: true }),
    press("`", {}, "Backquote"), press("`", { metaKey: true }, "Backquote"), press("Dead", { ctrlKey: true, altKey: true }, "Backquote"), press("a", { ctrlKey: true }),
  ]) assert.equal(run(e), null, JSON.stringify(e));
});

test("each action shown in the shortcuts list and in ⌘K has the one title and group", () => {
  const commands = new Map(commandList([], {}).map((c) => [c.id, c]));
  for (const a of ACTIONS) {
    const c = commands.get(a.id);
    if (!c) continue;
    assert.equal(a.group, c.group, `${a.id}'s group`);
    // The sidebar's command says what it will do now: show or hide.
    if (a.id !== "sidebar") assert.equal(a.title, c.title, `${a.id}'s title`);
  }
});

// Key presses on each keyboard, as WebKit reports them: what the key types
// (`key`, what macOS gives with ⌘; with ⌃, what it gives without it) and
// where it is (`code`, the US key there).
const LAYOUTS = {
  US: {
    forward: press("]", { metaKey: true }, "BracketRight"), zoomIn: press("=", { metaKey: true }, "Equal"),
    shell: press("`", { ctrlKey: true }, "Backquote"),
  },
  UK: {
    forward: press("]", { metaKey: true }, "BracketRight"), zoomIn: press("=", { metaKey: true }, "Equal"),
    shell: press("`", { ctrlKey: true }, "IntlBackslash"),
  },
  German: {
    forward: press("]", { metaKey: true, altKey: true }, "Digit6"), zoomIn: press("+", { metaKey: true }, "BracketRight"),
    shell: press("Dead", { ctrlKey: true }, "Backquote"),
  },
  "Swiss German": {
    forward: press("]", { metaKey: true, altKey: true }, "Digit9"), zoomIn: press("+", { metaKey: true, shiftKey: true }, "Digit1"),
    shell: press("§", { ctrlKey: true }, "Backquote"),
  },
  Spanish: {
    forward: press("]", { metaKey: true, altKey: true }, "BracketRight"), zoomIn: press("+", { metaKey: true }, "BracketRight"),
    shell: press("º", { ctrlKey: true }, "Backquote"),
  },
  Italian: {
    forward: press("]", { metaKey: true, altKey: true }, "BracketRight"), zoomIn: press("+", { metaKey: true }, "BracketRight"),
    shell: press("\\", { ctrlKey: true }, "Backquote"),
  },
  French: {
    forward: press("]", { metaKey: true, altKey: true, shiftKey: true }, "Minus"), zoomIn: press("+", { metaKey: true, shiftKey: true }, "Slash"),
    shell: press("@", { ctrlKey: true }, "Backquote"),
  },
  Nordic: {
    forward: press("]", { metaKey: true, altKey: true }, "Digit9"), zoomIn: press("+", { metaKey: true }, "Minus"),
    shell: press("§", { ctrlKey: true }, "Backquote"),
  },
  JIS: {
    forward: press("]", { metaKey: true }, "Backslash"), zoomIn: press("=", { metaKey: true, shiftKey: true }, "Minus"),
    shell: press("`", { ctrlKey: true, shiftKey: true }, "BracketLeft"),
  },
};

test("⌘], zoom in and ⌃` work on every keyboard, as before", () => {
  for (const [layout, keys] of Object.entries(LAYOUTS)) {
    assert.equal(run(keys.forward), "forward", `${layout} ⌘]`);
    assert.equal(run(keys.zoomIn), "zoom-in", `${layout} zoom in`);
    assert.equal(run(keys.shell), "shell", `${layout} ⌃\``);
  }
  assert.equal(run(press("=", { metaKey: true }, "Slash")), "zoom-in", "French ⌘=, unshifted there");
  assert.equal(run(press("+", { metaKey: true, shiftKey: true }, "Semicolon")), "zoom-in", "JIS ⌘+ (⇧;)");
});

test("the new defaults can be pressed on every keyboard", () => {
  const cases = [
    ["⌘/", "shortcuts", { US: press("/", { metaKey: true }, "Slash"), German: press("/", { metaKey: true, shiftKey: true }, "Digit7"),
      French: press("/", { metaKey: true, shiftKey: true }, "Period"), Spanish: press("/", { metaKey: true, shiftKey: true }, "Digit7"),
      Italian: press("/", { metaKey: true, shiftKey: true }, "Digit7"), Nordic: press("/", { metaKey: true, shiftKey: true }, "Digit7"),
      JIS: press("/", { metaKey: true }, "Slash") }],
    ["⌘.", "stop", { US: press(".", { metaKey: true }, "Period"), French: press(".", { metaKey: true, shiftKey: true }, "Comma"),
      German: press(".", { metaKey: true }, "Period"), JIS: press(".", { metaKey: true }, "Period") }],
    ["⌘,", "agent-settings", { US: press(",", { metaKey: true }, "Comma"), French: press(",", { metaKey: true }, "KeyM") }],
    ["⇧⌘[", "previous-session", { US: press("{", { metaKey: true, shiftKey: true }, "BracketLeft"),
      German: press("Ü", { metaKey: true, shiftKey: true }, "BracketLeft"), French: press("Dead", { metaKey: true, shiftKey: true }, "BracketLeft"),
      Spanish: press("Dead", { metaKey: true, shiftKey: true }, "BracketLeft"), Italian: press("é", { metaKey: true, shiftKey: true }, "BracketLeft"),
      Nordic: press("Å", { metaKey: true, shiftKey: true }, "BracketLeft"), JIS: press("{", { metaKey: true, shiftKey: true }, "BracketRight"),
      "German {": press("{", { metaKey: true, altKey: true }, "Digit8"), "French {": press("{", { metaKey: true, altKey: true }, "Digit5") }],
    ["⇧⌘]", "next-session", { US: press("}", { metaKey: true, shiftKey: true }, "BracketRight"),
      German: press("}", { metaKey: true, altKey: true }, "Digit9"), French: press("}", { metaKey: true, altKey: true }, "Minus"),
      Nordic: press("Dead", { metaKey: true, shiftKey: true }, "BracketRight"), JIS: press("}", { metaKey: true, shiftKey: true }, "Backslash") }],
    ["⌘1", "session-1", { US: press("1", { metaKey: true }, "Digit1"), French: press("&", { metaKey: true }, "Digit1") }],
    ["⌘8", "session-8", { French: press("!", { metaKey: true }, "Digit8") }],
    ["⌘0", "zoom-reset", { French: press("à", { metaKey: true }, "Digit0") }],
    ["⌘-", "zoom-out", { US: press("-", { metaKey: true }, "Minus"), German: press("-", { metaKey: true }, "Slash"),
      French: press("-", { metaKey: true }, "Equal"), JIS: press("-", { metaKey: true }, "Minus") }],
    ["⌘[", "back", { US: press("[", { metaKey: true }, "BracketLeft"), German: press("[", { metaKey: true, altKey: true }, "Digit5"),
      French: press("Dead", { metaKey: true }, "BracketLeft"), JIS: press("[", { metaKey: true }, "BracketRight") }],
  ];
  for (const [shown, action, layouts] of cases) {
    for (const [layout, e] of Object.entries(layouts)) assert.equal(run(e), action, `${layout} ${shown}`);
  }
});

test("on a JIS keyboard, [ is where a US ] is: ⌘[ and ⇧⌘[ never run the opposite action", () => {
  assert.equal(run(press("[", { metaKey: true }, "BracketRight")), "back");
  assert.equal(run(press("{", { metaKey: true, shiftKey: true }, "BracketRight")), "previous-session");
  assert.equal(run(press("]", { metaKey: true }, "Backslash")), "forward");
  const moved = { "previous-session": ["ctrl+shift+tab"], back: ["alt+cmd+left"] };
  assert.equal(run(press("{", { metaKey: true, shiftKey: true }, "BracketRight"), moved), null, "⇧⌘[ moved away: not Next session");
  assert.equal(run(press("[", { metaKey: true }, "BracketRight"), moved), null, "⌘[ moved away: not Forward");
  assert.equal(run(press("-", { metaKey: true }, "Equal"), { "zoom-out": ["alt+cmd+o"] }), null, "French ⌘- moved away: not zoom in");
});

test("a recorded shortcut is written as the Mac writes it", () => {
  assert.equal(chordOf(press("{", { metaKey: true, shiftKey: true }, "BracketLeft")), "shift+cmd+[");
  assert.equal(chordOf(press("!", { metaKey: true, shiftKey: true }, "Digit1")), "shift+cmd+1");
  assert.equal(chordOf(press("/", { metaKey: true, shiftKey: true }, "Digit7")), "cmd+/", "German ⌘/ (⇧7)");
  assert.equal(chordOf(press("$", { metaKey: true }, "BracketRight")), "cmd+$", "French ⌘$");
  assert.equal(chordOf(press("z", { metaKey: true }, "KeyY")), "cmd+z", "a letter is what it types, not where it is");
});

test("Show commands and Keyboard shortcuts always keep a shortcut", () => {
  assert.match(removeChord({}, "palette", "cmd+k").error ?? "", /“Show commands” needs a shortcut/);
  assert.match(removeChord({}, "shortcuts", "cmd+/").error ?? "", /“Keyboard shortcuts…” needs a shortcut/);
  assert.match(setChord({}, "fork-session", "cmd+k").error ?? "", /“Show commands” needs a shortcut/, "taking its only one");
  const two = setChord({}, "palette", "cmd+p", { replace: false }).changes;
  assert.deepEqual(removeChord(two, "palette", "cmd+k").changes, { palette: ["cmd+p"] }, "one of two can go");
  assert.deepEqual(setChord({}, "palette", "cmd+p").changes, { palette: ["cmd+p"] }, "Change swaps it for another");
});

test("stored shortcuts that leave Show commands or Keyboard shortcuts with none fall back to their defaults", () => {
  const known = new Set(ACTIONS.map((a) => a.id));
  const loaded = (stored) => keysOf(parseKeys(JSON.stringify(stored), known));
  assert.deepEqual(loaded({ palette: [], shortcuts: [] }).palette, ["cmd+k"]);
  assert.deepEqual(loaded({ palette: [], shortcuts: [] }).shortcuts, ["cmd+/"]);
  const taken = loaded({ "fork-session": ["cmd+k"], palette: [] });
  assert.deepEqual([taken.palette, taken["fork-session"]], [["cmd+k"], []]);
  assert.deepEqual(loaded({ palette: ["f11"], shortcuts: ["cmd+/"] }).palette, ["f11", "cmd+k"], "its own are kept, beside a default that runs while typing");
  const crossed = loaded({ shortcuts: [], palette: ["cmd+/"] });
  assert.deepEqual([crossed.palette, crossed.shortcuts], [["cmd+k"], ["cmd+/"]], "getting one's back can't leave the other with none");
});

test("resetting an action can't take the last shortcut of Show commands or Keyboard shortcuts", () => {
  const swapped = { palette: ["cmd+p"], shortcuts: ["cmd+k"] };
  assert.match(resetAction(swapped, "palette").error ?? "", /“Keyboard shortcuts…” needs a shortcut/);
  assert.deepEqual(resetAction(swapped, "shortcuts").changes, { palette: ["cmd+p"] });
});

test("a stored shortcut Sheepy now refuses leaves the action its defaults", () => {
  const known = new Set(ACTIONS.map((a) => a.id));
  assert.deepEqual(parseKeys('{"sidebar":["cmd+b"]}', known), {});
  assert.deepEqual(parseKeys('{"sidebar":[]}', known), { sidebar: [] }, "none at all, as the person chose");
});

test("more keys that edit text are refused", () => {
  for (const [chord, why] of [
    ["shift+cmd+left", /selects/], ["shift+cmd+right", /selects/], ["shift+cmd+up", /selects/], ["shift+cmd+down", /selects/],
    ["ctrl+shift+a", /selects/], ["ctrl+shift+e", /selects/], ["ctrl+v", /page/], ["ctrl+l", /line/],
  ]) assert.match(setChord({}, "palette", chord, { replace: false }).error ?? "", why, chord);
});

test("taking a key a dialog uses for itself comes with a warning", () => {
  const s = setChord({}, "sidebar", "cmd+s");
  assert.match(s.warning ?? "", /saves the file in Agent settings/);
  assert.deepEqual(s.changes, { sidebar: ["cmd+s"] });
  assert.match(setChord({}, "sidebar", "cmd+enter").warning ?? "", /New session/);
  assert.match(setChord({}, "sidebar", "cmd+j").warning ?? "", /chooses the Claude agent in New session/);
  assert.equal(setChord({}, "sidebar", "cmd+y").warning, undefined);
});

test("the = key shows as + only for ⌘+", () => {
  assert.equal(formatChord("cmd+="), "⌘+");
  assert.equal(formatChord("shift+cmd+="), "⇧⌘=");
  assert.equal(formatChord("alt+="), "⌥=");
  assert.equal(formatChord("ctrl+="), "⌃=");
});

test("a menu picked from by typing (the Model and Effort menus) counts as a text field", () => {
  assert.ok(inTextField({ tagName: "SELECT" }));
});


// Setting a shortcut from a key press, as the panel does: every way the press is read leaves other actions.
const record = (id, e, changes = {}) => recordPress(changes, id, e) ?? {};
const french = {
  colon: press(":", { metaKey: true }, "Period"), semicolon: press(";", { metaKey: true }, "Comma"),
  dollar: press("$", { metaKey: true }, "BracketRight"), star: press("*", { metaKey: true, shiftKey: true }, "BracketRight"),
  ampersand: press("&", { metaKey: true }, "Digit1"), paren: press(")", { metaKey: true }, "Minus"),
  forward: LAYOUTS.French.forward,
};

test("a key that types another sign than a US keyboard's there runs only what it types", () => {
  assert.equal(run(french.colon), null, "French ⌘: isn't ⌘. (stop)");
  assert.equal(run(french.semicolon), null, "French ⌘; isn't ⌘, (agent settings)");
  assert.equal(run(french.dollar), null, "French ⌘$ isn't ⌘]");
  assert.equal(run(french.paren), null, "French ⌘) isn't ⌘- (zoom out)");
  assert.equal(run(french.star), null, "French ⇧⌘* isn't ⇧⌘]");
  assert.equal(run(french.ampersand), "session-1", "a digit key is its digit too");
  assert.equal(run(french.forward), "forward", "French ⌘] is ⌥⇧⌘), which types ]");
  assert.equal(run(press("@", { metaKey: true, shiftKey: true }, "BracketLeft")), null, "JIS ⇧⌘@ isn't ⇧⌘[");
});

test("the agent is never stopped by where a key is, only by a typed ⌘.", () => {
  assert.equal(run(press("ç", { metaKey: true }, "Period")), null, "a key that types no ASCII sign, where a US . is");
  assert.equal(run(press(".", { metaKey: true }, "Period")), "stop");
  assert.equal(run(press("ü", { metaKey: true }, "BracketLeft")), "back", "other actions still go by where the key is");
});

test("setting a shortcut takes it from every action the same press ran", () => {
  const amp = record("fork-session", french.ampersand);
  assert.deepEqual(amp.took, ["session-1"], "French ⌘& was ⌘1");
  assert.deepEqual(keysOf(amp.changes)["session-1"], []);
  assert.equal(run(french.ampersand, amp.changes), "fork-session");
  const dollar = record("fork-session", french.dollar);
  assert.deepEqual([dollar.changes, dollar.took], [{ "fork-session": ["cmd+$"] }, []], "French ⌘$ ran nothing");
  assert.equal(run(french.forward, dollar.changes), "forward", "Forward keeps ⌘]");
  const star = record("fork-session", french.star);
  assert.deepEqual([star.changes, star.took], [{ "fork-session": ["cmd+*"] }, []]);
  assert.equal(run(press("}", { metaKey: true, altKey: true }, "Minus"), star.changes), "next-session", "Next session keeps ⇧⌘]");
  const slash = record("fork-session", press("/", { metaKey: true, shiftKey: true }, "Digit7"), { "zoom-in": ["shift+cmd+7"] });
  assert.match(slash.error ?? "", /“Keyboard shortcuts…” needs a shortcut/, "its only ⌘/ isn't taken");
  const both = record("fork-session", press("/", { metaKey: true, shiftKey: true }, "Digit7"), { "zoom-in": ["shift+cmd+7"], shortcuts: ["cmd+/", "cmd+j"] });
  assert.deepEqual(both.took?.sort(), ["shortcuts", "zoom-in"], "German ⇧⌘7: with ⇧ and without");
});

test("a press with ⇧ is shown as the sign the keyboard typed", () => {
  assert.equal(formatChord(chordOf(press("(", { metaKey: true, shiftKey: true }, "Digit8"))), "⌘(", "German ⇧⌘8");
  assert.equal(formatChord(chordOf(press("\"", { metaKey: true, shiftKey: true }, "Digit2"))), "⌘\"", "German ⇧⌘2");
  assert.equal(formatChord(chordOf(press("*", { metaKey: true, shiftKey: true }, "BracketRight"))), "⌘*", "German ⇧ on the + key");
  assert.equal(formatChord(chordOf(press("!", { metaKey: true, shiftKey: true }, "Digit1"))), "⇧⌘1", "⇧ on the key a US keyboard has it on");
  assert.equal(formatChord(chordOf(press("{", { metaKey: true, altKey: true }, "Digit8"))), "⇧⌘[", "German { is ⇧[");
});

test("Show commands and Keyboard shortcuts keep a shortcut with ⌘ or ⌃, which runs while typing", () => {
  assert.match(setChord({}, "palette", "k").error ?? "", /“Show commands” needs a shortcut with ⌘ or ⌃/);
  assert.match(setChord({}, "shortcuts", "f6").error ?? "", /“Keyboard shortcuts…” needs a shortcut with ⌘ or ⌃/);
  const plain = setChord({}, "palette", "k", { replace: false }).changes;
  assert.deepEqual(plain, { palette: ["cmd+k", "k"] }, "beside one, a plain key is fine");
  assert.match(removeChord(plain ?? {}, "palette", "cmd+k").error ?? "", /needs a shortcut with ⌘ or ⌃/);
  assert.deepEqual(setChord({}, "palette", "ctrl+f6").changes, { palette: ["ctrl+f6"] });
  const known = new Set(ACTIONS.map((a) => a.id));
  const loaded = keysOf(parseKeys('{"palette":["k"],"shortcuts":["/"]}', known));
  assert.deepEqual([loaded.palette, loaded.shortcuts], [["k", "cmd+k"], ["/", "cmd+/"]]);
});

test("the emoji picker and Look Up are the Mac's", () => {
  assert.match(refusal("ctrl+cmd+space") ?? "", /Emoji/);
  assert.match(refusal("ctrl+cmd+d") ?? "", /looks up/);
});

test("⌥ letters and the number pad's digits go by where the key is", () => {
  assert.equal(chordOf(press("a", { metaKey: true, altKey: true }, "KeyQ")), "alt+cmd+q", "⌥ changes what a letter types");
  assert.equal(chordOf(press("1", { metaKey: true, altKey: true }, "Numpad1")), "alt+cmd+1");
});

test("a key that types a sign of its own (ù, ü) is that sign, so it can't take another key's", () => {
  const ugrave = press("ù", { metaKey: true }, "Quote");
  const four = press("'", { metaKey: true }, "Digit4");
  assert.equal(chordOf(ugrave), "cmd+ù");
  assert.equal(formatChord(chordOf(ugrave)), "⌘Ù");
  const r = record("fork-session", ugrave);
  assert.deepEqual([r.changes, r.took], [{ "fork-session": ["cmd+ù"] }, []]);
  assert.equal(run(ugrave, r.changes), "fork-session");
  assert.equal(run(four, r.changes), "session-4", "French ⌘ on the 4 key, which types ', is still Session 4");
  assert.equal(run(press("ü", { metaKey: true }, "BracketLeft")), "back", "with nothing on ⌘ü, it's the key a US keyboard has there");
  assert.equal(run(press("å", { metaKey: true, altKey: true }, "KeyA")), "next-unread", "a sign typed with ⌥ is still where the key is");
  const known = new Set(ACTIONS.map((a) => a.id));
  assert.deepEqual(parseKeys('{"fork-session":["Cmd+Ü"]}', known), { "fork-session": ["cmd+ü"] });
});

test("a press that, once set, wouldn't run the action again is refused", () => {
  const dead = press("Dead", { metaKey: true }, "BracketLeft");
  assert.match(record("stop", dead).error ?? "", /That key can't be used here; try another/, "French ^ is ⌘[ only by where it is, and Stop never runs that way");
  assert.ok(record("back", dead).changes, "Back can: it runs by where a key is");
  const umlaut = record("stop", press("ü", { metaKey: true }, "BracketLeft"));
  assert.deepEqual(umlaut.changes?.stop, ["cmd+ü"]);
  assert.equal(run(press("ü", { metaKey: true }, "BracketLeft"), umlaut.changes), "stop", "German ⌘ü stops the agent once set");
  assert.equal(recordPress({}, "stop", press("Shift", { shiftKey: true })), null, "a modifier on its own is nothing yet");
});
