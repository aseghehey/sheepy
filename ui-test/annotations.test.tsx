// Annotations in a chat: each queued one's text highlighted in place with a
// numbered marker, linked to its chip in the dock; finished ones folded to
// one row there, opened to edit or remove. jsdom draws nothing, so the
// window's text highlights (CSS Custom Highlights) are stood in by a record
// of the ranges given to each, and the stylesheet is read for what it gives.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { MARK } from "../src/components/AnnoMarks";
import annotations, { ANNOTATIONS_PRIORITY } from "../src/lib/badges/annotations";
import { fitBadges } from "../src/lib/badgeFit";
import { priorityOf } from "../src/lib/badges";
import { handlers, emit, callsOf } from "./tauri";
import { colour, contrast, css, derived, over, themes } from "./cssColours";
// @ts-expect-error no @types/node here (as in badges.test.tsx)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { dirname, join } from "node:path";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";

const painted = new Map<string, Range[]>();
// The badge row finds its badges by CSS.escape, which jsdom's CSS lacks too.
const escape = (v: string) => v.replace(/["\\]/g, "\\$&");
const lit = (name: string) => (painted.get(name) ?? []).map((r) => r.toString());
beforeEach(() => {
  (globalThis as any).Highlight = class { ranges: Range[]; constructor(...r: Range[]) { this.ranges = r; } };
  (globalThis as any).CSS = { escape, highlights: {
    set: (k: string, h: any) => painted.set(k, h.ranges),
    delete: (k: string) => painted.delete(k),
  } };
});
afterEach(() => { painted.clear(); delete (globalThis as any).Highlight; delete (globalThis as any).CSS; });

function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
}
const line = (role: string, text: string) => JSON.stringify(role === "user"
  ? { type: "user", message: { role: "user", content: text } }
  : { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const REPLY = "The cache times out after thirty seconds. Raise the cache limit, then retry the payment.";
const log = (lines: { at: number; line: string }[], first = true) =>
  act(() => emit("log", { id: "session:t1", first, from: 0, to: 1000, lines }));

async function openChat() {
  serve();
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").length).toBe(1));
  log([{ at: 0, line: line("user", "Why does the cache drop payments?") }, { at: 100, line: line("assistant", REPLY) }]);
  await screen.findByText(/Raise the cache limit/);
}

/** The `nth` place (from 0) `quote` is in the conversation's text, selected as the person would, then commented on. */
async function annotate(quote: string, nth: number, comment: string) {
  const walk = document.createTreeWalker(document.querySelector(".conversation")!, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    for (let i = n.nodeValue!.indexOf(quote); i >= 0; i = n.nodeValue!.indexOf(quote, i + 1)) {
      if (seen++ !== nth) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + quote.length);
      (range as any).getClientRects = () => [{ right: 300, bottom: 200, left: 260, top: 184 }];
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      fireEvent.mouseUp(document);
      fireEvent.mouseDown(await screen.findByTitle("Quote this (then comment)"));
      const box = await screen.findByRole("dialog", { name: "Comment on the quote" });
      const text = within(box).getByRole("textbox");
      fireEvent.change(text, { target: { value: comment } });
      fireEvent.keyDown(text, { key: "Enter" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Comment on the quote" })).toBeNull());
      return;
    }
  }
  throw new Error(`"${quote}" isn't in the conversation ${nth + 1} times`);
}

const marks = () => [...document.querySelectorAll<HTMLElement>(".conversation .anno-mark")];
const badge = () => document.querySelector<HTMLElement>('.dock .badge-fit [data-badge-id="annotations"]');
const rows = () => screen.queryAllByRole("option");
/** The badge pressed: its menu, open. */
async function openMenu() {
  fireEvent.click(badge()!);
  return screen.findByRole("listbox", { name: "Annotations" });
}
/** The text just before a highlighted range, in its text node. */
const before = (r: Range, n = 6) => r.startContainer.nodeValue!.slice(Math.max(0, r.startOffset - n), r.startOffset);

describe("annotations' markers in the conversation", () => {
  it("highlight the very text quoted, not another place it's said, with a numbered marker in its message", async () => {
    await openChat();
    await annotate("cache", 2, "make it 60");
    await waitFor(() => expect(lit("sheepy-anno")).toEqual(["cache"]));
    // The second "cache" of the reply (the first is in the question), not the first.
    expect(before(painted.get("sheepy-anno")![0], 10)).toBe("Raise the ");
    const [mark] = marks();
    expect(mark.textContent).toBe("1");
    expect(mark.closest(".entry")!.textContent).toContain("Raise the cache limit");
    expect(mark.getAttribute("aria-label")).toBe("Annotation 1: make it 60");
    // The messages themselves aren't changed: no marks or spans in the text.
    expect(document.querySelector(".conversation .md mark, .conversation .md .anno-mark")).toBeNull();
  });

  it("follow the message as it's drawn anew (the reply goes on), and drop quietly once the text is gone", async () => {
    await openChat();
    await annotate("thirty seconds", 0, "");
    await waitFor(() => expect(lit("sheepy-anno")).toEqual(["thirty seconds"]));
    const was = painted.get("sheepy-anno")![0];
    // The reply streams on: the same entry, drawn again with more in it.
    log([{ at: 200, line: line("assistant", "I've raised it to sixty.") }], false);
    await screen.findByText(/raised it to sixty/);
    await waitFor(() => expect(painted.get("sheepy-anno")![0]).not.toBe(was));
    expect(lit("sheepy-anno")).toEqual(["thirty seconds"]);
    expect(marks()).toHaveLength(1);
    // The log read again, that reply now saying something else: nothing to mark, nothing broken.
    log([{ at: 0, line: line("user", "Why does the cache drop payments?") }, { at: 100, line: line("assistant", "Payments retry now.") }]);
    await screen.findByText("Payments retry now.");
    await waitFor(() => expect(painted.has("sheepy-anno")).toBe(false));
    expect(marks()).toHaveLength(0);
    // Still queued, so it still goes with the next message.
    expect(badge()!.textContent).toBe("1 annotation");
  });

  it("are cleared once the message they go with is sent", async () => {
    await openChat();
    await annotate("cache limit", 0, "how high?");
    await waitFor(() => expect(marks()).toHaveLength(1));
    const box = screen.getByPlaceholderText(/Message Claude/);
    fireEvent.change(box, { target: { value: "and ship it" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("send")[0].text).toBe("> cache limit\n\nhow high?\n\nand ship it");
    await waitFor(() => expect(marks()).toHaveLength(0));
    expect(painted.has("sheepy-anno")).toBe(false);
    expect(painted.has("sheepy-anno-hot")).toBe(false);
    expect(badge()).toBeNull();
  });

  it("where the window can't highlight text, shade it with boxes beside the text instead", async () => {
    delete (globalThis as any).Highlight;
    (globalThis as any).CSS = { escape };
    const proto = Range.prototype as any;
    proto.getClientRects = function () { return [{ left: 120, top: 40, width: 50, height: 20, right: 170, bottom: 60 }]; };
    try {
      await openChat();
      await annotate("cache", 1, "");
      await waitFor(() => expect(document.querySelectorAll(".conversation .anno-shade")).toHaveLength(1));
      const shade = document.querySelector<HTMLElement>(".conversation .anno-shade")!;
      expect([shade.style.left, shade.style.top, shade.style.width, shade.style.height]).toEqual(["120px", "40px", "50px", "20px"]);
      // The marker beside its part of the message, centred on the quote's first line.
      expect(marks()[0].style.top).toBe(`${40 + (20 - MARK.size) / 2}px`);
    } finally { delete proto.getClientRects; }
  });
});

describe("the annotations badge and its menu", () => {
  it("counts the finished ones, never one still being written, and is gone with none", async () => {
    await openChat();
    expect(badge()).toBeNull();
    await annotate("thirty seconds", 0, "too short");
    expect(badge()!.textContent).toBe("1 annotation");
    // The next one, still being written: its comment box stays open as it's typed in, and it isn't counted.
    const node = document.createTreeWalker(document.querySelector(".conversation .msg-row.theirs")!, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(node, REPLY.indexOf("retry"));
    range.setEnd(node, REPLY.indexOf("retry") + 5);
    (range as any).getClientRects = () => [{ right: 300, bottom: 200, left: 260, top: 184 }];
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(document);
    fireEvent.mouseDown(await screen.findByTitle("Quote this (then comment)"));
    const draft = await screen.findByRole("dialog", { name: "Comment on the quote" });
    fireEvent.change(within(draft).getByRole("textbox"), { target: { value: "how many times" } });
    expect(screen.getByRole("dialog", { name: "Comment on the quote" })).toBe(draft);
    expect(badge()!.textContent).toBe("1 annotation");
    expect(marks()).toHaveLength(1);
    // The finished ones aren't open in the dock: folded into the badge.
    expect(document.querySelector(".dock .tray")).toBeNull();
    // Added, it's finished, and into the badge it goes.
    fireEvent.keyDown(within(draft).getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(badge()!.textContent).toBe("2 annotations"));
    expect(document.querySelector(".dock .tray")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Comment on the quote" })).toBeNull();
  });

  it("leaves out the one open in the dock to edit: not counted, not in the menu, its marker taking you back to it", async () => {
    await openChat();
    await annotate("thirty seconds", 0, "too short");
    await annotate("cache limit", 0, "how high?");
    await openMenu();
    fireEvent.click(rows()[1]);
    const input = screen.getByRole("textbox", { name: "Comment on annotation 2" });
    // Being written: in the dock, out of the badge, which counts the other one.
    expect(badge()!.textContent).toBe("1 annotation");
    await openMenu();
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["thirty seconds, too short"]);
    expect(rows().map((r) => r.querySelector(".anno-num")!.textContent)).toEqual(["1"]);
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Annotations" }), { key: "Escape" });
    // Its marker is still there (it still goes with the next message), and pressed goes back to it, not to the menu.
    await waitFor(() => expect(marks()).toHaveLength(2));
    fireEvent.click(marks().find((m) => m.textContent === "2")!);
    expect(screen.queryByRole("listbox", { name: "Annotations" })).toBeNull();
    expect(document.activeElement).toBe(input);
    // The other one opened instead: the first is finished and back in the badge, the second out of it.
    await openMenu();
    fireEvent.click(rows()[0]);
    expect(screen.queryByRole("textbox", { name: "Comment on annotation 2" })).toBeNull();
    expect(badge()!.textContent).toBe("1 annotation");
    await openMenu();
    expect(rows().map((r) => r.querySelector(".anno-num")!.textContent)).toEqual(["2"]);
    // With only one, open: no badge at all, until it's done.
    fireEvent.click(within(rows()[0]).getByRole("button", { name: "Remove annotation 2" }));
    expect(badge()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(badge()!.textContent).toBe("1 annotation");
  });

  it("lists a row each: its number, its quote on one line, its comment, and × to remove it", async () => {
    await openChat();
    await annotate("thirty seconds", 0, "too short");
    await annotate("cache limit", 0, "");
    const list = await openMenu();
    expect(document.activeElement).toBe(list);
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["thirty seconds, too short", "cache limit"]);
    expect(rows().map((r) => r.querySelector(".anno-num")!.textContent)).toEqual(["1", "2"]);
    expect(within(rows()[1]).getByRole("button", { name: "Remove annotation 2" })).toBeTruthy();
    // ×: gone from the menu, the badge and the conversation, the rest numbered again; the menu stays open.
    fireEvent.click(within(rows()[0]).getByRole("button", { name: "Remove annotation 1" }));
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["cache limit"]);
    expect(badge()!.textContent).toBe("1 annotation");
    await waitFor(() => expect(marks().map((m) => m.textContent)).toEqual(["1"]));
    expect(lit("sheepy-anno-hot")).toEqual(["cache limit"]);
    // Delete removes the row the keys are on; with none left, the badge and its menu are gone.
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Annotations" }), { key: "Delete" });
    await waitFor(() => expect(badge()).toBeNull());
    expect(screen.queryByRole("listbox", { name: "Annotations" })).toBeNull();
    expect(marks()).toHaveLength(0);
  });

  it("lights the marker and the text of the row the pointer or the keys are on, and a marker pointed at lights too", async () => {
    await openChat();
    await annotate("thirty seconds", 0, "");
    await annotate("cache limit", 0, "");
    await waitFor(() => expect(marks()).toHaveLength(2));
    const mark = (n: string) => marks().find((m) => m.textContent === n)!;
    fireEvent.mouseEnter(mark("1"));
    expect(mark("1").classList.contains("hot")).toBe(true);
    expect(lit("sheepy-anno-hot")).toEqual(["thirty seconds"]);
    fireEvent.mouseLeave(mark("1"));
    expect(painted.has("sheepy-anno-hot")).toBe(false);
    const list = await openMenu();
    // The first row is the keys' at first.
    expect(mark("1").classList.contains("hot")).toBe(true);
    fireEvent.mouseMove(rows()[1]);
    expect(mark("2").classList.contains("hot")).toBe(true);
    expect(mark("1").classList.contains("hot")).toBe(false);
    expect(lit("sheepy-anno-hot")).toEqual(["cache limit"]);
    expect(lit("sheepy-anno")).toEqual(["thirty seconds"]);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(mark("1").classList.contains("hot")).toBe(true);
    // The other way: a marker pointed at, the menu open, lights its row (the keys go on from there).
    fireEvent.mouseEnter(mark("2"));
    expect(list.getAttribute("aria-activedescendant")).toBe(rows()[1].id);
    expect(rows()[1].hasAttribute("data-active")).toBe(true);
    expect(lit("sheepy-anno-hot")).toEqual(["cache limit"]);
    // Left, its row stays the keys', still lit.
    fireEvent.mouseLeave(mark("2"));
    expect(mark("2").classList.contains("hot")).toBe(true);
    expect(lit("sheepy-anno-hot")).toEqual(["cache limit"]);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(mark("1").classList.contains("hot")).toBe(true);
    // Closed: nothing lit.
    fireEvent.keyDown(list, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "Annotations" })).toBeNull());
    expect(marks().some((m) => m.classList.contains("hot"))).toBe(false);
  });

  it("a marker pressed opens the menu at its row, and a row picked opens it in the dock to edit, back into the badge when done", async () => {
    await openChat();
    await annotate("thirty seconds", 0, "too short");
    await annotate("cache limit", 0, "how high?");
    await waitFor(() => expect(marks()).toHaveLength(2));
    const mark = marks().find((m) => m.textContent === "2")!;
    // Its press keeps the conversation's selection.
    expect(fireEvent.mouseDown(mark)).toBe(false);
    fireEvent.click(mark);
    const list = await screen.findByRole("listbox", { name: "Annotations" });
    expect(list.getAttribute("aria-activedescendant")).toBe(rows()[1].id);
    expect(mark.classList.contains("hot")).toBe(true);
    fireEvent.keyDown(list, { key: "Enter" });
    // Open in the dock, the menu closed, ready to type in at the end of its comment.
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "Annotations" })).toBeNull());
    const input = screen.getByRole("textbox", { name: "Comment on annotation 2" }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe("how high?".length);
    // It stays open while it's written.
    fireEvent.change(input, { target: { value: "how high? 60s?" } });
    expect(screen.getByRole("textbox", { name: "Comment on annotation 2" })).toBe(input);
    expect(JSON.parse(localStorage.getItem("annos:t1")!)[1].comment).toBe("how high? 60s?");
    expect(marks().find((m) => m.textContent === "2")!.getAttribute("aria-label")).toBe("Annotation 2: how high? 60s?");
    // Enter: done, back into the badge, and back to the message box.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.querySelector(".dock .tray")).toBeNull();
    expect(document.activeElement).toBe(screen.getByPlaceholderText(/Message Claude/));
    expect(badge()!.textContent).toBe("2 annotations");
    // Picked with the pointer, Escape and Done finish it too, and × in it removes it.
    await openMenu();
    fireEvent.click(rows()[0]);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Comment on annotation 1" }), { key: "Escape" });
    expect(document.querySelector(".dock .tray")).toBeNull();
    await openMenu();
    fireEvent.click(rows()[0]);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(document.querySelector(".dock .tray")).toBeNull();
    await openMenu();
    fireEvent.click(rows()[0]);
    fireEvent.click(within(document.querySelector(".dock .tray") as HTMLElement).getByRole("button", { name: "Remove annotation 1" }));
    expect(document.querySelector(".dock .tray")).toBeNull();
    expect(JSON.parse(localStorage.getItem("annos:t1")!).map((a: any) => a.comment)).toEqual(["how high? 60s?"]);
  });
});

// What the stylesheets give `el`: every declaration of the rules (outside
// @media) whose selectors it matches, later ones last.
const plain = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, "");
const rules = [...plain.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
function styleOf(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rules) {
    let hit = false;
    try { hit = el.matches(r.sel); } catch { /* a selector jsdom doesn't know (::highlight) */ }
    if (!hit) continue;
    for (const d of r.body.split(";")) {
      const i = d.indexOf(":");
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}

describe("ten annotations", () => {
  it("are one badge in the dock, not ten cards: the dock under its cap, the one being edited giving way within it", async () => {
    serve();
    localStorage.setItem("annos:t1", JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, quote: `a long quote number ${i} that goes on and on`, comment: "" }))));
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    const dock = (await screen.findByPlaceholderText(/Message Claude/)).closest(".dock")!;
    expect(styleOf(dock)["max-height"]).toBe("60%");
    expect(badge()!.textContent).toBe("10 annotations");
    // Folded: nothing but the badge, in the badge row's one line.
    expect(dock.querySelector(".tray")).toBeNull();
    expect(dock.querySelectorAll(".tray-item, input")).toHaveLength(0);
    // The menu floats over the chat, out of the dock, and only its list scrolls.
    const list = await openMenu();
    expect(rows()).toHaveLength(10);
    expect(dock.contains(list)).toBe(false);
    expect(styleOf(list)["overflow-y"]).toBe("auto");
    // One open to edit: it gives way first, to a floor, as the quotes did, and only it is in the dock.
    fireEvent.click(rows()[9]);
    const tray = dock.querySelector(".tray")!;
    expect(tray.querySelectorAll(".tray-item")).toHaveLength(1);
    expect(styleOf(tray).flex).toMatch(/^0 [2-9] auto$/);
    expect(styleOf(tray)["min-height"]).toMatch(/^[1-9][\d.]*rem$/);
    expect(styleOf(tray.querySelector(".tray-list")!)["overflow-y"]).toBe("auto");
  });
});

describe("the annotations badge in a narrow window", () => {
  it("is the provider's: none without annotations, the count, and a button", () => {
    expect(annotations({ agent: "claude", state: "idle" })).toEqual([]);
    expect(annotations({ agent: "claude", state: "idle", annotations: 0 })).toEqual([]);
    const [b] = annotations({ agent: "claude", state: "idle", annotations: 3 });
    expect(b).toMatchObject({ id: "annotations", label: "3 annotations", action: "annotations", priority: 70 });
    expect(b.icon, "an icon alone would lose the count").toBeUndefined();
    expect(b.title).toBe("3 annotations go with your next message. Press to see, edit or remove them.");
    expect(annotations({ agent: "claude", state: "idle", annotations: 1 })[0].title).toMatch(/^1 annotation goes/);
  });

  it("keeps its words beside the agent's activity in the smallest row, the quieter badges folded, and gives way only to a warning", () => {
    expect(priorityOf({ priority: ANNOTATIONS_PRIORITY })).toBe(70);
    // Widths measured in headless Chrome with the demo window (light theme,
    // zoom 1): "3 annotations" 94.3, "Working…" with its spinner 87.8,
    // "Bash · 12s" 90.5, a long step 149.2, "+N" 32.9, gaps 6; the model
    // (an icon) and context as the row has them. 240 is the badge row of the
    // smallest window.
    const items = [
      { id: "model", order: 1, priority: 35, full: 140, compact: 28, min: 90 },
      { id: "activity", order: 100, priority: 90, full: 90.5, compact: null, min: 70 },
      { id: "background", order: 110, priority: 40, full: 110, compact: null, min: 80 },
      // One that sets no priority (the default, 50), as a new provider's would.
      { id: "plain", order: 150, priority: 50, full: 80, compact: null, min: 70 },
      { id: "context", order: 200, priority: 25, full: 90, compact: null, min: 70 },
      { id: "annotations", order: 210, priority: ANNOTATIONS_PRIORITY, full: 94.3, compact: null, min: 80 },
    ];
    const at = (width: number, list = items) => Object.fromEntries(fitBadges({ width, gap: 6, more: 32.9, items: list }).badges.map((b) => [b.id, b.width != null ? "cut" : b.mode]));
    // The smallest row: the work in hand and the person's annotations, everything else in "+N".
    expect(at(240)).toEqual({ model: "hidden", activity: "full", background: "hidden", plain: "hidden", context: "hidden", annotations: "full" });
    // With more room the agent's quieter badges come back, lowest last: the context stays in "+N".
    expect(at(480)).toEqual({ model: "compact", activity: "full", background: "full", plain: "full", context: "hidden", annotations: "full" });
    expect(at(240, items.map((i) => (i.id === "activity" ? { ...i, full: 87.8 } : i))).annotations).toBe("full");
    // An activity long enough (a step's words and clock) leaves no room: then it's in "+N", which opens its menu.
    expect(at(240, items.map((i) => (i.id === "activity" ? { ...i, full: 149.2 } : i))).annotations).toBe("hidden");
    // At a warning (context at 80), that keeps its place before them.
    const warn = items.map((i) => (i.id === "context" ? { ...i, priority: 80 } : i));
    expect(at(240, warn)).toMatchObject({ activity: "full", context: "full", annotations: "hidden" });
  });
});

describe("the annotations' look", () => {
  it("places markers by the size the stylesheet draws them, and moves nothing with reduced motion", () => {
    expect(derived["--anno-mark"]).toBe(`${MARK.size}px`);
    // Every transition of theirs is inside the no-preference query, so reduced motion has none.
    const sheet = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles/annotations.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const motion = /@media \(prefers-reduced-motion: no-preference\) \{(?:[^{}]*\{[^}]*\})*\s*\}/g;
    expect(sheet.match(motion)?.join("")).toMatch(/transition:/);
    expect(sheet.replace(motion, "")).not.toMatch(/(transition|animation)/);
  });

  it("reads in light, dark and every colour theme: the text under a highlight, a marker's number, lit or not", () => {
    for (const [name, theme] of themes) {
      const bg = colour(theme["--bg"], theme), card = over(colour(theme["--card"], theme), bg), fg = colour(theme["--fg"], theme);
      for (const v of ["--anno-text", "--anno-text-hot"]) {
        const under = over(colour(derived[v], theme), bg);
        expect(contrast(fg, under), `${v} in ${name}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(fg, card), `a number in ${name}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg, over(colour(derived["--anno-num-hot"], theme), card)), `a lit number in ${name}`).toBeGreaterThanOrEqual(4.5);
      // The ring is seen: it differs from the card it's drawn round.
      expect(contrast(over(colour(derived["--anno-ring"], theme), card), card), `a marker's ring in ${name}`).toBeGreaterThanOrEqual(1.5);
    }
  });
});
