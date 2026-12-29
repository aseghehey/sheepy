// The background badge's list of tasks, in a chat: a popover over the
// conversation, anchored to the badge (or the "+N" button it's folded
// into), that moves nothing in the dock, scrolls inside itself, closes on
// Escape and a press outside, and keeps its place as the tasks change. And
// the model picker, held to the same height, only its list scrolling.
import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { PickCard } from "../src/components/PickCard";

const KEY = "6b133875abcd";
const LOG = "/h/.claude/projects/-srv-shop/s1.jsonl";
function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "devhost/t7", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": KEY, "sheepy.agent": "claude", "sheepy.title": "Fix checkout", "sheepy.group": "Shop" },
    foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } }] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.codex_models = () => ({ models: [] });
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: LOG, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
}
// Each call is the whole of the events file so far (first: true).
const events = (...es: any[]) => emit("log", { id: `agent:devhost:${KEY}`, first: true, from: 0, to: 10, lines: es.map((e, i) => ({ at: i, line: JSON.stringify(e) })) });
const doing = (tasks: any[]) => ({ t: "doing", heard: Date.now(), steps: [], tasks, context: null });
const task = (i: number, state = "running", now = Date.now()) => ({ id: `b${i}`, kind: i % 3 ? "command" : "agent", what: `Task number ${i}`, state,
  since: now - 5000 - i * 1000, ended: state === "running" ? null : now - 1000, now: null });
const tasks = (n: number, state = "running") => Array.from({ length: n }, (_, i) => task(i, state));
const pop = () => screen.queryByRole("dialog", { name: "Background tasks" });
const rowsOf = (card: HTMLElement) => [...card.querySelectorAll(".status-row")];

async function openChat() {
  serve();
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === LOG)).toBe(true));
  emit("log", { id: "session:devhost/t7", first: true, from: 0, to: 0, lines: [] });
}
const badge = async (label: RegExp | string) => (await screen.findByText(label, { selector: ".badge-label" })).closest("button") as HTMLButtonElement;

// jsdom lays nothing out: the chat is 700 px tall in a 1000 px window, the
// badge 22 px tall at y 600, and a popover 30 px a row of tasks (plus 32 for
// its heading). Anything else keeps jsdom's.
const proto = Element.prototype as any;
const jsdomRect = proto.getBoundingClientRect;
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
function layOut() {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 });
  proto.getBoundingClientRect = function (this: Element) {
    if (this.classList.contains("chat")) return rect(0, 0, 900, 700);
    if (this.matches(".badge-fit [data-badge-id], .badge-fit .badge-more")) return rect(40, 600, 120, 22);
    if (this.classList.contains("badge-popover")) {
      const max = parseFloat((this as HTMLElement).style.maxHeight) || Infinity;
      return rect(0, 0, 360, Math.min(max, 32 + 30 * this.querySelectorAll(".status-row").length));
    }
    return jsdomRect.call(this);
  };
}
afterEach(() => { proto.getBoundingClientRect = jsdomRect; Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 }); });

describe("the background tasks' popover", () => {
  it("opens over the chat, above the badge: not in the row or the dock, nothing in the dock moves", async () => {
    layOut();
    await openChat();
    const now = Date.now();
    events(doing([
      { id: "b1", kind: "command", what: "Checking typecheck and test results", state: "running", since: now - 5000, ended: null, now: null },
      { id: "a1", kind: "agent", what: "Inspecting release-workflow.test.js failure", state: "running", since: now - 9000, ended: null, now: "Running node --test" },
      { id: "b2", kind: "command", what: "Build", state: "done", since: now - 60_000, ended: now - 20_000, now: null },
    ]));
    const button = await badge("2 in background");
    const dock = document.querySelector(".dock") as HTMLElement;
    const flow = () => [...dock.children];
    const before = flow();
    const row = button.closest(".badge-row")!, composer = dock.querySelector(".composer-wrap")!;
    fireEvent.click(button);
    const card = await screen.findByRole("dialog", { name: "Background tasks" });
    expect(card.classList.contains("badge-popover")).toBe(true);
    // Over the page, not in the dock's flow: the row and the message box are where they were.
    expect(card.parentElement).toBe(document.body);
    expect(dock.contains(card)).toBe(false);
    expect(flow()).toEqual(before);
    expect(flow().indexOf(row)).toBe(before.indexOf(row));
    expect(flow().indexOf(composer)).toBe(before.indexOf(composer));
    expect(row.nextElementSibling).toBe(before[before.indexOf(row) + 1]);
    // Above the badge: 3 rows (122 px) and the gap of 6 above y 600.
    expect(card.classList.contains("below")).toBe(false);
    expect(card.style.top).toBe(`${600 - 6 - 122}px`);
    const rows = rowsOf(card).map((r) => [r.querySelector("dt")!.textContent, r.querySelector("dd")!.textContent?.replace(/^running \d+s$/, "running Ns")]);
    expect(rows).toEqual([["Checking typecheck and test results", "running Ns"], ["Inspecting release-workflow.test.js failure · sub-agent", "running Ns"], ["Build", "done in 40s"]]);
    expect(card.textContent).toMatch(/^Claude's background tasks/);
  });

  it("closes on Escape, giving the focus back to the badge, on a press outside, and on the badge pressed again", async () => {
    await openChat();
    events(doing(tasks(3)));
    const button = await badge("3 in background");
    fireEvent.click(button);
    const card = await screen.findByRole("dialog", { name: "Background tasks" });
    expect(card.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(pop()).toBeNull());
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await screen.findByRole("dialog", { name: "Background tasks" });
    fireEvent.pointerDown(document.querySelector(".conversation, .chat-head") as HTMLElement);
    await waitFor(() => expect(pop()).toBeNull());
    fireEvent.click(button);
    await screen.findByRole("dialog", { name: "Background tasks" });
    // A press on the badge isn't outside it: the press toggles it shut.
    fireEvent.pointerDown(button);
    expect(pop()).not.toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(pop()).toBeNull());
  });

  it("is never taller than 40% of the chat, and scrolls inside itself past that", async () => {
    layOut();
    await openChat();
    events(doing(tasks(40)));
    fireEvent.click(await badge("40 in background"));
    const card = await screen.findByRole("dialog", { name: "Background tasks" });
    // 40% of the chat's 700 px, under 24rem (384 px) and the 586 px above the badge.
    expect(card.style.maxHeight).toBe("280px");
    // Every task is in it, in the one part that scrolls (.popover-scroll), its heading outside
    // that part so it stays in view; and it still sits above the badge.
    expect(rowsOf(card).length).toBe(40);
    const list = card.querySelector(".popover-scroll") as HTMLElement;
    expect(list.parentElement).toBe(card);
    expect(rowsOf(list).length).toBe(40);
    expect(list.contains(card.querySelector(".tasks-head"))).toBe(false);
    expect(card.querySelector(".tasks-head")!.parentElement).toBe(card);
    expect(card.classList.contains("below")).toBe(false);
  });

  it("updates live while open, its states and times, without moving its scroll", async () => {
    layOut();
    await openChat();
    const now = Date.now();
    events(doing(tasks(30)));
    fireEvent.click(await badge("30 in background"));
    const card = await screen.findByRole("dialog", { name: "Background tasks" });
    // A popover held to 280 px, its list scrolled down its 30 rows.
    expect(card.classList.contains("badge-popover")).toBe(true);
    expect(card.style.maxHeight).toBe("280px");
    const list = card.querySelector(".popover-scroll") as HTMLElement;
    list.scrollTop = 240;
    const first = rowsOf(card)[0];
    const clockWas = rowsOf(card)[5].querySelector("dd")!.textContent;
    // A tick: the running ones' clocks move on.
    await waitFor(() => expect(rowsOf(card)[5].querySelector("dd")!.textContent).not.toBe(clockWas), { timeout: 2500 });
    // Then three end and one more starts.
    events(doing([...tasks(30).map((t, i) => (i < 3 ? { ...t, state: "done", ended: now } : t)), task(30, "running")]));
    await waitFor(() => expect(rowsOf(card).length).toBe(31));
    expect(rowsOf(card)[0].querySelector("dd")!.textContent).toMatch(/^done in /);
    expect(rowsOf(card)[0].classList.contains("task-done")).toBe(true);
    // The same popover and rows, scrolled where they were.
    expect(pop()).toBe(card);
    expect(rowsOf(card)[0]).toBe(first);
    expect(card.querySelector(".popover-scroll")).toBe(list);
    expect(list.scrollTop).toBe(240);
    expect(card.style.top).toBe(`${600 - 6 - 280}px`);
    expect(await badge("28 in background")).toBeTruthy();
  });

  it("opens from the \"+N\" list when the badge is folded, anchored to the +N button", async () => {
    // Too narrow a row: the badge folds into +N.
    const fit = Element.prototype as any;
    const was = fit.getBoundingClientRect;
    fit.getBoundingClientRect = function (this: Element) {
      if (this.classList.contains("badge-fit")) return rect(0, 600, 40, 22);
      if (this.classList.contains("badge-more")) return rect(0, 600, 30, 22);
      if (this.matches("[data-ghost] , [data-ghost] *, .badge-floor")) return rect(0, 600, this.classList.contains("badge-floor") ? 56 : 160, 22);
      return was.call(this);
    };
    try {
      await openChat();
      events(doing(tasks(3)));
      const more = await waitFor(() => { const m = document.querySelector(".badge-fit .badge-more") as HTMLButtonElement; expect(m).toBeTruthy(); return m; });
      expect(document.querySelector('.badge-fit [data-badge-id="background"]')).toBeNull();
      more.focus();
      fireEvent.click(more);
      const list = await screen.findByRole("dialog", { name: /more about this session/ });
      fireEvent.click(within(list).getByRole("button", { name: "3 in background" }));
      const card = await screen.findByRole("dialog", { name: "Background tasks" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /more about this session/ })).toBeNull());
      expect(rowsOf(card).length).toBe(3);
      expect(card.classList.contains("below")).toBe(false);
      expect(card.contains(document.activeElement)).toBe(true);
      // Its anchor is the +N button: the focus goes back there.
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(pop()).toBeNull());
      expect(document.activeElement).toBe(more);
    } finally { fit.getBoundingClientRect = was; }
  });

  it("closes once the tasks, and so the badge, are gone", async () => {
    await openChat();
    events(doing(tasks(2)));
    fireEvent.click(await badge("2 in background"));
    await screen.findByRole("dialog", { name: "Background tasks" });
    events(doing([]));
    await waitFor(() => expect(pop()).toBeNull());
    expect(document.querySelector('[data-badge-id="background"]')).toBeNull();
  });
});

describe("the model picker", () => {
  it("with 40 models: held to the popovers' cap, only its list scrolls, its heading and efforts outside the list", async () => {
    const models = Array.from({ length: 40 }, (_, i) => ({ slug: `model-${i}`, name: `Model ${i}`, efforts: ["low", "high"] }));
    handlers.agent_models = () => ({ models });
    const host = document.createElement("div");
    host.className = "chat";
    document.body.appendChild(host);
    layOut();
    try {
      // A machine of its own: the models an agent offers are asked once a machine.
      render(<PickCard what="model" agent="codex" machine="forty-models" current={{ model: "model-3", effort: "low" }} onPick={async () => {}} onClose={() => {}} />, { container: host });
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      await waitFor(() => expect(within(card).getAllByRole("option").length).toBe(40));
      // 40% of the chat's 700 px, under 24rem.
      expect(card.style.maxHeight).toBe("280px");
      // A Menu (components/Menu.tsx): its list the one part that scrolls.
      const menu = card.querySelector(":scope > .menu") as HTMLElement;
      const scrolls = card.querySelectorAll(".popover-scroll");
      expect(scrolls.length).toBe(1);
      const list = scrolls[0] as HTMLElement;
      expect(list.classList.contains("menu-list")).toBe(true);
      expect(list.parentElement).toBe(menu);
      expect(within(list).getAllByRole("option").length).toBe(40);
      const head = menu.querySelector(".menu-header") as HTMLElement;
      const efforts = within(card).getByRole("radiogroup", { name: "Effort" });
      // The heading and the efforts (in the menu's footer) are around the list, not in it; no Close.
      for (const kept of [head, efforts]) expect(list.contains(kept)).toBe(false);
      expect(head.parentElement).toBe(menu);
      expect(efforts.closest(".menu-footer")?.parentElement).toBe(menu);
      expect([...menu.children].indexOf(head)).toBeLessThan([...menu.children].indexOf(list));
      expect([...menu.children].indexOf(efforts.closest(".menu-footer")!)).toBeGreaterThan([...menu.children].indexOf(list));
      expect(within(card).queryByRole("button", { name: "Close" })).toBeNull();
    } finally { host.remove(); }
  });
});
