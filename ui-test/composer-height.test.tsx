// How tall the message box and the dock under the conversation may grow.
// jsdom has no layout: a text area's scrollHeight is stood in by its lines
// (20px each), the chat's size by its getBoundingClientRect, and what the
// stylesheet gives an element by the rules whose selectors it matches.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
// @ts-expect-error no @types/node here (as in badges.test.tsx)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { dirname, join } from "node:path";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
import { Composer } from "../src/components/Composer";
import { TEXT_ROOM, textCap } from "../src/components/useAutoGrow";
import { AT_END, keepEnd } from "../src/lib/keepEnd";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "../src/styles.css"), "utf8");
const permission = readFileSync(join(here, "../test/fixtures/permission-unsure.txt"), "utf8");

const LINE = 20;
// A text area's scrollHeight, rounded to a pixel as a browser's is: its
// lines, each its line-height (LINE unless it sets one), its padding, and
// with a scroll bar showing, `bars.get(el)` more (the text is narrower and
// wraps more). Its scrollTop is kept between 0 and as far as its height lets it go.
const bars = new WeakMap<HTMLTextAreaElement, number>();
const tops = new WeakMap<HTMLTextAreaElement, number>();
const lineOf = (el: HTMLTextAreaElement) => parseFloat(el.style.lineHeight) || LINE;
const padOf = (el: HTMLTextAreaElement) => (parseFloat(el.style.paddingTop) || 0) + (parseFloat(el.style.paddingBottom) || 0);
const textHeight = (el: HTMLTextAreaElement) => Math.round(el.value.split("\n").length * lineOf(el) + padOf(el) + (el.style.overflowY === "auto" ? bars.get(el) ?? 0 : 0));
const clampTop = (el: HTMLTextAreaElement, v: number) => Math.max(0, Math.min(v, textHeight(el) - (parseFloat(el.style.height) || 0)));
const area = HTMLTextAreaElement.prototype;
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
const px = (el: HTMLElement) => parseFloat(el.style.height);

// Each ResizeObserver made, so a test can say "this changed size".
let observers: { fn: () => void; els: Element[] }[] = [];
class Watch { els: Element[] = []; constructor(public fn: () => void) { observers.push(this); } observe(el: Element) { this.els.push(el); } unobserve() {} disconnect() {} }
const resized = (el: Element) => act(() => { observers.filter((o) => o.els.includes(el)).forEach((o) => o.fn()); });

let chatHeight = 400;
const rect = (h: number) => ({ top: 0, left: 0, right: 800, bottom: h, width: 800, height: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
beforeEach(() => {
  Object.defineProperty(area, "scrollHeight", { configurable: true, get(this: HTMLTextAreaElement) { return textHeight(this); } });
  Object.defineProperty(area, "scrollTop", { configurable: true,
    get(this: HTMLTextAreaElement) { return clampTop(this, tops.get(this) ?? 0); }, set(this: HTMLTextAreaElement, v: number) { tops.set(this, clampTop(this, v)); } });
  observers = [];
  vi.stubGlobal("ResizeObserver", Watch);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 });
  chatHeight = 400;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("chat") ? rect(chatHeight) : rect(0);
  });
});
afterEach(() => { delete (area as any).scrollHeight; delete (area as any).scrollTop; vi.unstubAllGlobals(); vi.restoreAllMocks(); Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 }); });

/** The message box in a chat `chatHeight` tall, in a window 1000 tall. */
function boxInChat(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const r = render(<div className="chat"><Composer address="t1" working={false} {...props} /></div>);
  const el = screen.getByRole("textbox", { name: "Message Claude" }) as HTMLTextAreaElement;
  el.style.lineHeight = `${LINE}px`;
  return { el, chat: r.container.querySelector(".chat")! };
}
// Typed (the caret ends at the end, as typing on does).
const type = (el: HTMLTextAreaElement, value: string) => fireEvent.change(el, { target: { value } });
// Typed over [from, to) in the middle, the caret after it, as the editor does.
const typeAt = (el: HTMLTextAreaElement, from: number, to: number, insert: string) => {
  el.setRangeText(insert, from, to, "end");
  fireEvent.input(el);
};

describe("the message box's height", () => {
  it("is capped by its chat's height, not the window's, and follows the chat as it changes", () => {
    const { el, chat } = boxInChat();
    type(el, lines(30));
    // A quarter of the 400px chat (the window would allow 333px, its third).
    expect(px(el)).toBe(100);
    // A full screen: the chat is 1400 tall, and ten lines are the smaller.
    chatHeight = 1400;
    resized(chat);
    expect(px(el)).toBe(TEXT_ROOM.lines * 20);
  });

  it("textCap: the lines or the chat's share, whichever is less, and never under one line", () => {
    expect(textCap(900, 20, 14)).toBe(214);
    expect(textCap(400, 20, 14)).toBe(100);
    expect(textCap(1400, 20, 14)).toBe(214);
    expect(textCap(40, 20, 14)).toBe(34);
  });

  it("one line sits on the box's centre line: as much room above it as below, to the pixel", () => {
    const { el } = boxInChat();
    // As the stylesheet had it: a 20.3px line and 7px of padding, 34.3px, which scrollHeight rounds to 34.
    Object.assign(el.style, { lineHeight: "20.3px", paddingTop: "7px", paddingBottom: "7px" });
    const insets = () => {
      const above = parseFloat(el.style.paddingTop);
      const lineCount = el.value.split("\n").length;
      return [above, px(el) - above - lineCount * 20.3];
    };
    for (const text of ["Retry the payment with backoff", lines(3), ""]) {
      type(el, text);
      const [above, below] = insets();
      expect(Math.abs(above - below), JSON.stringify({ text: text.slice(0, 12), above, below })).toBeLessThan(1);
    }
    // As it has it now: padding that makes one line the send button's 32px.
    Object.assign(el.style, { paddingTop: "5.85px", paddingBottom: "5.85px" });
    type(el, "one line");
    expect(px(el)).toBeCloseTo(32, 5);
    const [above, below] = insets();
    expect(above).toBeCloseTo(below, 5);
  });

  it("shows a scroll bar only once its text is taller than the cap", () => {
    const { el } = boxInChat();
    type(el, lines(3));
    expect(el.style.overflowY).toBe("hidden");
    expect(px(el)).toBe(60);
    type(el, lines(5));
    expect(el.style.overflowY).toBe("hidden");
    expect(px(el)).toBe(100);
    type(el, lines(6));
    expect(el.style.overflowY).toBe("auto");
    expect(px(el)).toBe(100);
  });

  it("is measured without its scroll bar: text cut back under the cap loses the bar, and the height doesn't jump", () => {
    const { el } = boxInChat();
    // A scroll bar narrows the text, which then wraps onto 30px more.
    bars.set(el, 30);
    type(el, lines(30));
    expect(el.style.overflowY).toBe("auto");
    type(el, lines(31));
    expect(px(el)).toBe(100);
    type(el, lines(4));
    expect(el.style.overflowY).toBe("hidden");
    expect(px(el)).toBe(80);
    type(el, lines(4) + "!");
    expect(px(el)).toBe(80);
  });

  it("keeps the caret in view: the end shown as it's typed at, where it was when typing mid-text", () => {
    const { el } = boxInChat();
    type(el, lines(30));
    expect(el.scrollTop).toBe(600 - 100);
    // Scrolled up to edit line 3: an edit there keeps that place.
    el.scrollTop = 40;
    typeAt(el, 19, 20, "three");
    expect(el.value.split("\n")[2]).toBe("line three");
    expect(el.scrollTop).toBe(40);
    // And a paste of many lines at the end shows the end.
    typeAt(el, el.value.length, el.value.length, "\n" + lines(20));
    expect(el.scrollTop).toBe(1000 - 100);
  });

  it("shrinks back to one line once the message is sent", async () => {
    const sendVia = vi.fn(async () => {});
    const { el } = boxInChat({ sendVia });
    type(el, lines(30));
    expect(px(el)).toBe(100);
    fireEvent.keyDown(el, { key: "Enter" });
    await waitFor(() => expect(sendVia).toHaveBeenCalled());
    await waitFor(() => expect(el.value).toBe(""));
    expect(px(el)).toBe(20);
    expect(el.style.overflowY).toBe("hidden");
    expect(el.scrollTop).toBe(0);
  });
});

// What the stylesheet gives `el`: every declaration of the rules (outside
// @media) whose selectors it matches, later ones last, as a map.
const plain = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, "");
const rules = [...plain.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
function styleOf(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rules) {
    let hit = false;
    try { hit = el.matches(r.sel); } catch { /* a selector jsdom doesn't know */ }
    if (!hit) continue;
    for (const d of r.body.split(";")) {
      const i = d.indexOf(":");
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}
const claude = (address: string, extra: any = {}) => ({
  address, state: "live", agent: "claude", title: null,
  foreground: { name: "claude", pid: 100 + address.length, cwd: "/home/me/code/shop" },
  labels: {}, status: { app: "claude-code", state: "idle" }, ...extra,
});
const picture = (name: string) => new File(["hello"], name, { type: "image/png" });
const clipboard = (files: File[]) => ({ items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })), files, types: ["Files"], getData: () => "" });

/** The open chat with everything the dock can hold at once: a permission card, quotes, images and a long message. */
async function crowdedDock() {
  handlers.terminals = () => ({ terminals: [claude("t1", { title: "Fix checkout", status: { app: "claude-code", state: "blocked" } })] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.locate = () => "/h/.claude/projects/-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
  handlers.screen = () => permission;
  localStorage.setItem("annos:t1", JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ id: `a${i}`, quote: `quote ${i}`, comment: "" }))));
  render(<App />);
  fireEvent.click(await screen.findByText("Fix checkout"));
  const box = await screen.findByPlaceholderText(/Message Claude|Answer/) as HTMLTextAreaElement;
  fireEvent.paste(box, { clipboardData: clipboard(Array.from({ length: 12 }, (_, i) => picture(`${i}.png`))) });
  await waitFor(() => expect(screen.getAllByRole("img", { name: /^Image/ })).toHaveLength(12));
  fireEvent.change(box, { target: { value: lines(40) } });
  const dock = box.closest(".dock") as HTMLElement;
  await waitFor(() => expect(dock.querySelector(".question")).toBeTruthy());
  return { box, dock, card: dock.querySelector(".question") as HTMLElement };
}

describe("the dock, with a card, quotes, images and a long message at once", () => {
  it("is capped as a whole: the conversation keeps 40% of the chat; the box and its controls keep their size, at the bottom", async () => {
    const { box, dock } = await crowdedDock();
    const d = styleOf(dock);
    expect(d["max-height"]).toBe("60%");
    expect(d["justify-content"]).toBe("flex-end");
    expect(d["flex-direction"]).toBe("column");
    const wrap = box.closest(".composer-wrap")!;
    expect(wrap.parentElement).toBe(dock);
    expect(styleOf(wrap).flex).toBe("none");
    // The box's own cap is the script's (a share of the chat), not a share of the window.
    expect(styleOf(box)["max-height"]).toBeUndefined();
    // The long parts scroll inside themselves.
    const images = dock.querySelector(".composer-images")!;
    expect(styleOf(images)["max-height"]).toMatch(/^\d+px$/);
    expect(styleOf(images)["overflow-y"]).toBe("auto");
    // An annotation open to edit (the rest wait in their badge's menu: ui-test/annotations.test.tsx).
    fireEvent.click(dock.querySelector('[data-badge-id="annotations"]')!);
    fireEvent.click((await screen.findAllByRole("option"))[0]);
    const tray = dock.querySelector(".tray")!;
    expect(tray.parentElement).toBe(dock);
    expect(styleOf(tray).flex).toMatch(/^0 [1-9]\d* auto$/);
    expect(styleOf(tray)["min-height"]).toMatch(/^[1-9][\d.]*rem$/);
    expect(styleOf(tray.querySelector(".tray-list")!)["overflow-y"]).toBe("auto");
    // Quotes give way before the card does.
    const shrink = (el: Element) => Number(styleOf(el).flex.split(" ")[1]);
    expect(shrink(tray)).toBeGreaterThan(shrink(dock.querySelector(".question")!));
  });

  it("keeps a permission card in view and reachable: it gives way only to a floor, scrolls inside itself, and sits above the box", async () => {
    const { box, dock, card } = await crowdedDock();
    expect(card.parentElement).toBe(dock);
    const s = styleOf(card);
    expect(s.flex).toMatch(/^0 1 auto$/);
    expect(s["min-height"]).toMatch(/^[1-9][\d.]*rem$/);
    expect(s["overflow-y"]).toBe("auto");
    // Its choices are in it, so scrolling it reaches them; it comes before the box, which it never covers.
    expect(card.textContent).toMatch(/Yes/);
    expect(card.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the dock floats over the conversation", () => {
  async function openChat() {
    handlers.terminals = () => ({ terminals: [claude("t1", { title: "Fix checkout" })] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.locate = () => "/h/.claude/projects/-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
    render(<App />);
    fireEvent.click(await screen.findByText("Fix checkout"));
    const box = await screen.findByPlaceholderText(/Message Claude/);
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }) }] });
    const dock = box.closest(".dock") as HTMLElement;
    const chat = dock.closest(".chat") as HTMLElement;
    await waitFor(() => expect(chat.querySelector("[data-virtuoso-scroller] .dock-space")).toBeTruthy());
    const scroller = chat.querySelector("[data-virtuoso-scroller]") as HTMLElement;
    // A scroller 500 tall whose content is the messages (1000) and the room kept for the dock.
    let top = 0;
    const height = () => 1000 + (parseFloat(chat.style.getPropertyValue("--dock-h")) || 0);
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = Math.min(Math.max(0, v), height() - 500); } });
    let dockH = 80;
    Object.defineProperty(dock, "offsetHeight", { configurable: true, get: () => dockH });
    resized(dock);
    return { chat, dock, scroller, grow: (h: number) => { dockH = h; resized(dock); } };
  }

  it("the conversation's room under its last message tracks the dock's height", async () => {
    const { chat, grow } = await openChat();
    expect(chat.style.getPropertyValue("--dock-h")).toBe("80px");
    grow(260);
    expect(chat.style.getPropertyValue("--dock-h")).toBe("260px");
    expect(styleOf(chat.querySelector(".dock-space")!).height).toMatch(/var\(--dock-h/);
  });

  it("at the end, the last message stays in view as the bar grows; scrolled back, the place is kept", async () => {
    const { scroller, grow } = await openChat();
    scroller.scrollTop = scroller.scrollHeight;
    expect(scroller.scrollTop).toBe(580);
    grow(260);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
    grow(120);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = 100;
    grow(300);
    expect(scroller.scrollTop).toBe(100);
  });

  it("keepEnd: back to the end only for a scroller that was within AT_END of it", () => {
    const el = document.createElement("div");
    let h = 1000, top = 500 - AT_END;
    Object.defineProperty(el, "scrollHeight", { get: () => h });
    Object.defineProperty(el, "clientHeight", { value: 500 });
    Object.defineProperty(el, "scrollTop", { get: () => top, set: (v: number) => { top = Math.min(v, h - 500); } });
    keepEnd(el, () => { h = 1200; });
    expect(top).toBe(700);
    top = 100;
    keepEnd(el, () => { h = 1400; });
    expect(top).toBe(100);
    expect(() => keepEnd(null, () => {})).not.toThrow();
  });

  it("still follows new output at the end, and ↓ Latest still jumps there", async () => {
    await openChat();
    const v = (globalThis as any).__virtuoso;
    expect(v.followOutput(true)).toBe("smooth");
    expect(v.followOutput(false)).toBe(false);
    expect(v.atBottomThreshold).toBe(AT_END);
    act(() => v.atBottomStateChange(false));
    fireEvent.click(await screen.findByText("↓ Latest"));
    expect((globalThis as any).__scrolledTo.at(-1)).toMatchObject({ index: expect.any(Number), align: "end" });
  });

  it("takes clicks only on its own parts: beside them, and on its scrim, they go through to the conversation", async () => {
    const { dock } = await openChat();
    expect(styleOf(dock)["pointer-events"]).toBe("none");
    expect(styleOf(dock).position).toBe("absolute");
    for (const part of Array.from(dock.children)) expect(styleOf(part)["pointer-events"]).toBe("auto");
    // Nothing inside a part turns clicks back off for the space around it.
    const box = dock.querySelector(".composer")!;
    expect(styleOf(box)["pointer-events"]).toBeUndefined();
  });
});

describe("the message box never scrolls sideways", () => {
  it("while the agent works it says only …, and screen readers (and a hover) are told what a message does then", () => {
    const { rerender } = render(<div className="chat"><Composer address="t1" agentName="Codex" working /></div>);
    const el = screen.getByPlaceholderText("…") as HTMLTextAreaElement;
    expect(el.getAttribute("aria-label")).toBe("Message Codex");
    const note = document.getElementById(el.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe("Codex is working: a message waits until it's ready.");
    expect(el.title).toBe(note?.textContent);
    // Read, not drawn.
    expect(styleOf(note!).position).toBe("absolute");
    expect(styleOf(note!).clip).toMatch(/rect\(0/);
    // Ready: whom it's to, and nothing more to say.
    rerender(<div className="chat"><Composer address="t1" agentName="Codex" working={false} /></div>);
    expect(el.placeholder).toBe("Message Codex");
    expect(el.getAttribute("aria-describedby")).toBeNull();
    expect(el.title).toBe("");
  });

  it("its text area shrinks to its row, wraps anywhere and hides what's past its sides, with a placeholder or an unbroken address", () => {
    // jsdom lays nothing out, so this reads the rules the box gets; headless Chrome measured scrollWidth = clientWidth (PR #136).
    const { el } = boxInChat({ working: true });
    const s = styleOf(el);
    expect(s["min-width"]).toBe("0");
    expect(s["overflow-x"]).toBe("hidden");
    expect(s["overflow-wrap"]).toBe("anywhere");
    type(el, `https://example.com/${"a".repeat(400)}`);
    type(el, lines(40));
    // The script sets only the up-and-down scroll; sideways stays hidden.
    expect(el.style.overflowX).toBe("");
    expect(el.style.overflowY).toBe("auto");
  });
});
