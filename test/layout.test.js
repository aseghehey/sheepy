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

test("the badges above the message box never clip their letters, at any zoom or font", () => {
  // The row is fitted to its room (components/badges/BadgeRow.tsx), so nothing in it hides overflow:
  // a clip there cut descenders and accents off with a badge's fixed height.
  for (const name of [".badge-row", ".badge-fit"]) assert.doesNotMatch(bodyOf(name), /overflow(-[xy])?:\s*(hidden|clip)/, `${name} doesn't clip`);
  for (const name of [".badge", ".badge.sm", ".badge.compact", ".badge.sm.compact"]) {
    assert.ok(bodyOf(name), `${name} is styled`);
    const body = bodyOf(name);
    assert.doesNotMatch(body, /(^|[;\s])(height|max-height):/, `${name}: a least height only, it grows with its text`);
    const lh = body.match(/line-height:\s*([\d.]+)(px)?/);
    if (lh) assert.ok(!lh[2] && Number(lh[1]) >= 1.3, `${name}: a line tall enough for its letters, as a multiple of its font (${lh[0]})`);
  }
  assert.match(bodyOf(".badge"), /min-height:\s*\d+px/);
  assert.match(bodyOf(".badge"), /line-height:\s*1\.[3-9]/);
  // The label hides what's past its ellipsis, so it keeps room above and below its line.
  const label = bodyOf(".badge-label");
  assert.match(label, /text-overflow:\s*ellipsis/);
  assert.match(label, /padding-block:\s*[1-9]/);
  assert.doesNotMatch(label, /line-height:\s*(1(;|\s|$)|0|[\d.]+px)/);
});

test("a small badge is only smaller: the same tones, so the same contrast", () => {
  const sm = all.filter((r) => /(^|,)\s*\.badge\.sm\b/.test(r.full)).map((r) => r.body).join(";");
  assert.match(sm, /font-size:\s*\d/);
  assert.doesNotMatch(sm, /(^|[;\s])(color|background|border(-color)?|--b-[a-z]+):/);
});

test("a badge's popover never takes much of the window, scrolls inside itself, and opens and closes with a short fade that reduced motion stops", () => {
  const pop = bodyOf(".badge-popover");
  // Until BadgePopover places it and sets its own (popoverMaxHeight: 40% of the chat, 24rem, the room by its badge).
  assert.match(pop, /max-height:\s*min\(40vh,\s*24rem\)/);
  assert.match(pop, /overflow-y:\s*auto/);
  assert.match(pop, /overscroll-behavior:\s*contain/);
  assert.doesNotMatch(pop, /overflow(-y)?:\s*(hidden|visible|clip)/);
  // Closed (until [data-open]): see-through, 4px towards its badge; a short fade and slide between.
  assert.match(pop, /opacity:\s*0/);
  assert.match(pop, /transform:\s*translateY\(4px\)/);
  const transition = /transition:\s*([^;]+)/.exec(pop)?.[1] ?? "";
  assert.match(transition, /opacity\s+0?\.\d+s/);
  assert.match(transition, /transform\s+0?\.\d+s/);
  for (const s of transition.matchAll(/(\d*\.?\d+)s/g)) assert.ok(Number(s[1]) <= 0.2, `${s[0]}: short`);
  const open = all.filter((r) => /(^|,)\s*\.badge-popover\[data-open\]\s*(,|$)/.test(r.full)).map((r) => r.body).join(";");
  assert.match(open, /opacity:\s*1/);
  assert.match(open, /transform:\s*none/);
  // Below its badge it slides from the other side.
  assert.match(all.filter((r) => /(^|,)\s*\.badge-popover\.below\s*(,|$)/.test(r.full)).map((r) => r.body).join(";"), /translateY\(-4px\)/);
  // Reduced motion: no transition, and nowhere to slide from.
  const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{((?:[^{}]*\{[^}]*\}\s*)+)\}/g)].map((m) => m[1]).join("\n");
  const still = [...reduced.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => m[1].split(",").some((s) => s.trim() === ".badge-popover")).map((m) => m[2]).join(";");
  assert.match(still, /transition:\s*none/);
  assert.match(still, /transform:\s*none/);
});

test("a badge's popover and the model picker are columns whose one marked list scrolls: their heading and buttons stay in view", () => {
  const rulesFor = (re) => all.filter((r) => re.test(r.full)).map((r) => r.body).join(";");
  const pop = bodyOf(".badge-popover");
  assert.match(pop, /display:\s*flex/);
  assert.match(pop, /flex-direction:\s*column/);
  // Nothing marked: the card itself scrolls, as before. A list marked: only it.
  assert.match(pop, /overflow-y:\s*auto/);
  assert.match(rulesFor(/^\.badge-popover:has\(> \.popover-scroll\)$/), /overflow-y:\s*hidden/);
  const region = rulesFor(/^:is\(\.badge-popover, \.question\.pick-card\) > \.popover-scroll$/);
  assert.match(region, /flex:\s*1 1 auto/);
  assert.match(region, /min-height:\s*0/);
  assert.match(region, /overflow-y:\s*auto/);
  assert.match(region, /overscroll-behavior:\s*contain/);
  // Every other part keeps its size, so it never shrinks out of view.
  assert.match(rulesFor(/^\.badge-popover > \*, \.question\.pick-card > \*$/), /flex:\s*none/);
  // The model picker: a column that doesn't scroll as a whole (PickCard sets its max-height).
  const pick = rulesFor(/^\.question\.pick-card$/);
  assert.match(pick, /display:\s*flex/);
  assert.match(pick, /flex-direction:\s*column/);
  assert.match(pick, /overflow-y:\s*hidden/);
  // The "+N" list stays a row of badges in its column card.
  assert.match(bodyOf(".badge-more-list"), /flex-direction:\s*row/);
});

test("the message box's height is the script's (a share of the chat), never a share of the window", () => {
  // useAutoGrow holds it to TEXT_ROOM of the chat; a vh cap would be the window's, and with the
  // terminal panel open a third of the window was half the chat.
  const box = all.filter((r) => /(^|,)\s*\.composer textarea\s*(,|$)/.test(r.full)).map((r) => r.body).join(";");
  assert.ok(box, "styled");
  assert.doesNotMatch(box, /max-height:\s*[\d.]+vh/);
});

test("the dock floats over the conversation's bottom, never covers more than 60% of the chat, and grows up from the message box", () => {
  const dock = bodyOf(".dock");
  assert.match(dock, /position:\s*absolute/);
  assert.match(dock, /bottom:\s*0/);
  assert.match(dock, /max-height:\s*60%/, "the conversation keeps at least 40% of the chat");
  assert.match(dock, /flex-direction:\s*column/);
  assert.match(dock, /justify-content:\s*flex-end/, "filled past its cap, it spills upwards, the message box staying at the bottom");
  // A scrim fades the text passing behind it, from the theme's own background.
  assert.match(dock, /background:\s*linear-gradient\([^;]*var\(--bg\)/);
  // It takes no clicks itself: only its parts do.
  assert.match(dock, /pointer-events:\s*none/);
  const parts = all.filter((r) => r.full === ".dock > *").map((r) => r.body).join(";");
  assert.match(parts, /pointer-events:\s*auto/);
  assert.match(parts, /flex:\s*none/, "its parts keep their size unless named below");
  // A card and the quotes give way (the quotes first), each to a floor, and scroll inside themselves.
  const card = all.filter((r) => r.full === ".dock > .question").map((r) => r.body).join(";");
  assert.match(card, /flex:\s*0 1 auto/);
  assert.match(card, /min-height:\s*[1-9][\d.]*rem/);
  assert.match(bodyOf(".question"), /overflow-y:\s*auto/);
  const tray = all.filter((r) => r.full === ".dock > .tray:has(> .tray-list)").map((r) => r.body).join(";");
  assert.match(tray, /flex:\s*0 [2-9] auto/);
  assert.match(tray, /min-height:\s*[1-9][\d.]*rem/);
  assert.match(all.filter((r) => r.full === ".dock > .tray > .tray-list").map((r) => r.body).join(";"), /min-height:\s*0/);
  assert.match(bodyOf(".tray-list"), /overflow-y:\s*auto/);
  // Images to send: a row and a half at most, then they scroll.
  const images = bodyOf(".composer-images");
  assert.match(images, /max-height:\s*\d+px/);
  assert.match(images, /overflow-y:\s*auto/);
});

test("the message box is a card floating over the text: rounded, the theme's card colour and shadow, and a plain edge with increased contrast", () => {
  const card = bodyOf(".composer");
  assert.match(card, /border-radius:\s*\d+px/);
  assert.match(card, /background:\s*var\(--card\)/);
  assert.match(card, /box-shadow:[^;]*var\(--shadow\)/, "--shadow is set for light, dark and every palette (themes.js)");
  const focused = all.filter((r) => r.full === ".composer:focus-within").map((r) => r.body).join(";");
  assert.match(focused, /box-shadow:[^;]*var\(--shadow\)/);
  const contrast = [...css.matchAll(/@media \(prefers-contrast: more\) \{((?:[^{}]*\{[^}]*\}\s*)+)\}/g)].map((m) => m[1]).join("\n");
  const plain = [...contrast.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => m[1].split(",").some((s) => s.trim() === ".composer")).map((m) => m[2]).join(";");
  assert.match(plain, /border:\s*1px solid var\(--fg\)/);
  // Nothing on the dock or the box moves: no animation for reduced motion to stop.
  for (const name of [".dock", ".composer", ".composer-wrap"]) assert.doesNotMatch(bodyOf(name), /(transition|animation):/, name);
});

test("one line of the message box is as tall as its send button, with equal padding above and below, so its text is on the button's centre line", () => {
  // The height is whole lines plus this padding (useAutoGrow), never a pixel or two more below the text.
  const area = all.filter((r) => r.full === ".composer textarea").map((r) => r.body).join(";");
  assert.match(area, /line-height:\s*var\(--lh\)/);
  assert.match(area, /padding:\s*max\(0px,\s*calc\(\(var\(--send-h\) - var\(--lh\) \* 1em\) \/ 2\)\) 0/);
  const send = all.filter((r) => r.full === ".send").map((r) => r.body).join(";");
  assert.match(send, /height:\s*var\(--send-h\)/);
  assert.match(bodyOf(".composer"), /--send-h:\s*\d+px/);
  // The button stays by the last line as the text grows.
  assert.match(bodyOf(".composer"), /align-items:\s*flex-end/);
});
