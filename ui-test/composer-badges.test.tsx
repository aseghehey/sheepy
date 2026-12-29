// The badges above the message box that say what a session is (src/lib/badges/
// model.ts, runs-as.ts): the model and its effort, which opens the picker;
// the agent of its own it runs as. Not which agent runs it: the sidebar's
// icon after its title says that (lib/rowBadges/agent.ts), and the box's
// "Message Kiro". In a chat Sheepy's helper runs, for each agent, light and
// dark, wide and narrow. Each agent's tone, which the sidebar's icon is
// drawn in, is ui-test/agent-tones.test.tsx's.
import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { composerBadges, type ChatView } from "../src/lib/badges";
import modelBadge from "../src/lib/badges/model";
import runsAsBadge from "../src/lib/badges/runs-as";
import { AGENTS, AGENT_IDS } from "../src/lib/agents.js";
import { NO_EFFORT, defaultModelLabel } from "../src/lib/models.js";
import { effortShort, modelRow } from "../src/components/PickCard";
import * as Icons from "../src/components/icons";
// @ts-expect-error type error without @types/node package (as in vite.config.ts)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
// @ts-expect-error the same
import { dirname, join } from "node:path";

const KEY = "6b133875abcd";
const LOGS: Record<string, string> = {
  claude: "/h/.claude/projects/-srv-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl",
  codex: "/h/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-01a20000-0000-7000-8000-000000000010.jsonl",
  kiro: "/h/.kiro/sessions/9f86d081884c7d65/sess_0412402d-2239-43de-b2a4-2e360538da88/messages.jsonl",
};

/** A chat Sheepy's helper runs for `agent`, its state `state` as the helper writes it. */
// Claude Code's models, as its initialize lists them (lib/modelSource.js):
// its aliases, each with the model it stands for now.
const ALL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_MODELS = { default: "opus", models: [
  { slug: "opus", name: "Opus", resolved: "claude-opus-5-5" }, { slug: "opus[1m]", name: "Opus (1M context)", resolved: "claude-opus-5-5" },
  { slug: "fable", name: "Fable", resolved: "claude-fable-5" }, { slug: "sonnet", name: "Sonnet", resolved: "claude-sonnet-4-6" },
  { slug: "sonnet[1m]", name: "Sonnet (1M context)", resolved: "claude-sonnet-4-6" }, { slug: "haiku", name: "Haiku", resolved: "claude-haiku-4-5" },
].map((m) => ({ ...m, efforts: ALL_EFFORTS })) };

function serve(agent: string, state: Record<string, unknown>) {
  const term = { address: "vps/t7", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": KEY, "sheepy.agent": agent, "sheepy.title": "Fix checkout" },
    foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } };
  handlers.terminals = () => ({ terminals: [term] });
  handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_models = ({ agent: a }: any) => (a === "claude" ? CLAUDE_MODELS
    : { models: [{ slug: "fast-model", name: "fast-model", efforts: ["low", "high"], effort: null }, { slug: "deep-model", name: "deep-model", efforts: ["low", "high"], effort: null }], default: null });
  handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: LOGS[agent], version: HELPER_VERSION, ...state }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
}

async function open() {
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
  await screen.findByPlaceholderText(/^Message /);
  return waitFor(() => {
    const row = document.querySelector(".dock .badge-row") as HTMLElement;
    expect(row).toBeTruthy();
    return row;
  });
}
// The row's badges as drawn (not BadgeRow's copies to measure).
const badges = (row: HTMLElement) => [...row.querySelectorAll(".badge-fit [data-badge-id]")] as HTMLElement[];
const labels = (row: HTMLElement) => badges(row).map((b) => b.querySelector(".badge-label")?.textContent ?? b.getAttribute("aria-label"));
const iconHtml = (name: string) => render(<>{(Icons as any)[name]({ size: 12 })}</>, { container: document.createElement("div") }).container.querySelector("svg")!.innerHTML;
// Puts back HTMLElement's getBoundingClientRect after a test's own: its
// own again if it had one, else Element's, by not shadowing it.
const unmeasure = (was: unknown) => {
  if (was === Element.prototype.getBoundingClientRect) delete (HTMLElement.prototype as any).getBoundingClientRect;
  else HTMLElement.prototype.getBoundingClientRect = was as () => DOMRect;
};
const toneOfBadge = (b: HTMLElement) => /--badge-([a-z-]+)-fg/.exec(b.style.getPropertyValue("--b-fg"))?.[1];

afterEach(() => { delete document.documentElement.dataset.theme; delete (globalThis as any).__rowWidth; });

describe("which agent runs it", () => {
  it("has no badge: the sidebar's icon and the box say it", async () => {
    for (const id of AGENT_IDS) {
      expect(composerBadges({ agent: id, state: "idle", model: "fast-model" }).map((b) => b.id), id).toEqual(["model"]);
      serve(id, { model: "fast-model" });
      const row = await open();
      expect(labels(row), id).toEqual(["fast-model"]);
      expect(row.querySelector(`[style*="--badge-agent-"]`), id).toBeNull();
      expect((screen.getByPlaceholderText(/^Message /) as HTMLTextAreaElement).placeholder).toBe(`Message ${(AGENTS as any)[id].short}`);
      const label = within(document.querySelector("aside.sidebar") as HTMLElement).getByText("Fix checkout", { selector: ".row .label" });
      expect(within(label.closest(".row") as HTMLElement).getByRole("img", { name: (AGENTS as any)[id].label })).toBeTruthy();
      cleanup();
    }
  });
});

describe("the model's badge", () => {
  it("gives the model's short name and its effort, and only the model without one", () => {
    const view: ChatView = { agent: "claude", state: "idle", model: "claude-opus-5-5", effort: "high" };
    expect(modelBadge(view)).toEqual([{ id: "model", tone: "neutral", icon: "ModelIcon", label: "Opus 5.5 · high", title: "Model: claude-opus-5-5\nEffort: high", order: 1, priority: 35 }]);
    expect(modelBadge({ ...view, model: "fast-model", effort: null })[0].label).toBe("fast-model");
    expect(modelBadge({ ...view, model: "claude-opus-5.5", effort: null })[0].label).toBe("Opus 5.5");
    expect(modelBadge({ ...view, model: null })).toEqual([]);
    expect(modelBadge({ ...view, pickModel: true })[0]).toMatchObject({ action: "pick-model", title: "Model: claude-opus-5-5\nEffort: high\nClick to change" });
  });

  it("shows no effort for a model that has no effort setting, and says why", () => {
    const [b] = modelBadge({ agent: "kiro", state: "idle", model: "fast-model", effort: "high", efforts: [] });
    expect(b.label).toBe("fast-model");
    expect(b.title).toBe(`Model: fast-model\n${NO_EFFORT}`);
    expect(NO_EFFORT).toBe("This model has no effort setting");
    // Where the session doesn't say which efforts its model takes, the effort it says is shown.
    expect(modelBadge({ agent: "kiro", state: "idle", model: "fast-model", effort: "high", efforts: null })[0].label).toBe("fast-model · high");
  });

  it("in a Kiro chat on a model without an effort: no effort, why on hover; pressed, the picker with no effort control; /effort says why", async () => {
    serve("kiro", { model: "fast-model", effort: null, efforts: [] });
    const row = await open();
    const model = within(row).getByRole("button", { name: "fast-model" });
    expect(model.title).toBe(`Model: fast-model\n${NO_EFFORT}\nClick to change`);
    expect(toneOfBadge(model)).toBe("neutral");
    fireEvent.click(model);
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    expect(within(card).queryByRole("radiogroup", { name: "Effort" })).toBeNull();
    expect(within(card).queryByText(NO_EFFORT), "no words taking room: the badge's tooltip says it").toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    // Typed, /effort with a value isn't sent: the card says why there's none.
    const box = screen.getByPlaceholderText(/^Message /) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/effort high" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    const efforts = await screen.findByRole("dialog", { name: "Choose the effort" });
    expect(within(efforts).getByText(NO_EFFORT)).toBeTruthy();
    expect(callsOf("agent_command").filter((c) => c.command?.c === "effort")).toEqual([]);
  });

  it("in a Kiro chat on a model with an effort: shown, and changed from the picker the badge opens", async () => {
    serve("kiro", { model: "deep-model", effort: "low", efforts: ["low", "high"] });
    const row = await open();
    fireEvent.click(within(row).getByRole("button", { name: "deep-model · low" }));
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const efforts = within(card).getByRole("radiogroup", { name: "Effort" });
    expect(within(efforts).getAllByRole("radio").map((b) => [b.textContent, b.getAttribute("aria-checked")])).toEqual([["low", "true"], ["high", "false"]]);
    fireEvent.click(within(efforts).getByRole("radio", { name: "high" }));
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "effort", effort: "high" }));
  });
});

// A chat whose model isn't known yet (Claude Code says it only with its
// first turn's init, so a new chat on its default has none at first) still
// has the badge where it can pick one: its agent's default, as New session
// says it; without a picker (no helper) there's nothing to press, so the
// model alone where it's known.
describe("the model's badge before the model is known", () => {
  it("is the agent's default, as New session names it, where the chat can pick one; else none", () => {
    const view: ChatView = { agent: "claude", state: "idle", model: null, effort: null, pickModel: true };
    expect(defaultModelLabel("claude")).toBe("Claude's default");
    expect(defaultModelLabel("kiro")).toBe("Kiro's default");
    expect(modelBadge(view)).toEqual([{ id: "model", tone: "neutral", icon: "ModelIcon", label: "Claude's default", action: "pick-model",
      title: "Model: Claude's default, which Claude Code says with its first reply\nClick to change", order: 1, priority: 35 }]);
    expect(modelBadge({ ...view, agent: "codex" })[0].label).toBe("Codex's default");
    expect(modelBadge({ ...view, effort: "high" })[0].label).toBe("Claude's default · high");
    // No picker (a terminal's session, no helper): nothing to press, so nothing until it's known; known, the model without the action.
    expect(modelBadge({ ...view, pickModel: false })).toEqual([]);
    const known = modelBadge({ ...view, pickModel: false, model: "claude-opus-5-5" })[0];
    expect(known.label).toBe("Opus 5.5");
    expect(known.action).toBeUndefined();
  });

  it("in a new Claude Code chat on its default: Claude's default, pressed the picker; its model once its first turn says it", async () => {
    serve("claude", { model: null, effort: null, turns: 0 });
    const row = await open();
    const model = within(row).getByRole("button", { name: "Claude's default" });
    expect(model.title).toBe("Model: Claude's default, which Claude Code says with its first reply\nClick to change");
    fireEvent.click(model);
    expect(await screen.findByRole("dialog", { name: "Choose the model" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    // Its first turn's init says the model: the helper's state has it.
    const states = handlers.agent_states;
    handlers.agent_states = (a: any) => states(a).map((s: any) => ({ ...s, model: "claude-opus-5-5", turns: 1 }));
    await waitFor(() => expect(within(row).getByRole("button", { name: "Opus 5.5" })).toBeTruthy(), { timeout: 6000 });
    expect(within(row).queryByRole("button", { name: "Claude's default" })).toBeNull();
  }, 15000);
});

describe("as the row narrows", () => {
  it("the model's gives way before the agent it runs as; each with an icon to give way to", () => {
    const all = composerBadges({ agent: "claude", state: "idle", model: "claude-opus-5-5", effort: "high", runsAs: "oncall" });
    const of = (id: string) => all.find((b) => b.id === id)!;
    expect([of("model").priority, of("runs-as").priority]).toEqual([35, 85]);
    for (const id of ["model", "runs-as"]) expect(typeof (Icons as any)[of(id).icon!], id).toBe("function");
    // Where they are is their order's, not their priority's.
    expect(all.map((b) => b.id)).toEqual(["model", "runs-as"]);
  });
});

describe("the badge of the agent it runs as", () => {
  it("is Claude Code's agent's name, after the agent and the model; none for none", () => {
    expect(runsAsBadge({ agent: "claude", state: "idle", runsAs: "oncall" })).toEqual([{ id: "runs-as", tone: "accent", icon: "AgentIcon", label: "oncall", title: "Runs as Claude Code's oncall agent", order: 2, priority: 85 }]);
    expect(runsAsBadge({ agent: "claude", state: "idle", runsAs: null })).toEqual([]);
    expect(runsAsBadge({ agent: "claude", state: "idle" })).toEqual([]);
    const all = composerBadges({ agent: "claude", state: "working", model: "claude-opus-5-5", effort: "high", runsAs: "oncall" });
    expect(all.map((b) => b.id)).toEqual(["model", "runs-as", "activity"]);
  });

  it("in a Claude Code chat as an agent: after the model's, not on the box's edge; the header pill and the box's words as they were", async () => {
    serve("claude", { model: "claude-opus-5-5", effort: "high", agent_name: "oncall" });
    const row = await open();
    expect(labels(row)).toEqual(["Opus 5.5 · high", "oncall"]);
    const [, as] = badges(row);
    expect(as.title).toBe("Runs as Claude Code's oncall agent: switch to another");
    expect(toneOfBadge(as)).toBe("accent");
    expect(as.querySelector(".badge-icon svg")).toBeTruthy();
    expect(document.querySelector(".composer-as"), "not on the box's edge").toBeNull();
    expect(document.querySelector(".composer.as-agent")).toBeNull();
    expect(document.querySelector(".chat-head .agent-pill")?.textContent).toBe("oncall");
    expect((screen.getByPlaceholderText(/^Message /) as HTMLTextAreaElement).placeholder).toBe("Message oncall");
  });

  it("isn't there for Claude Code on its own, nor for Codex or Kiro", async () => {
    for (const [id, more] of [["claude", {}], ["codex", { agent_name: "oncall" }], ["kiro", { agent_name: "oncall" }]] as const) {
      serve(id, { model: "fast-model", ...more });
      const row = await open();
      expect(labels(row)).toEqual(["fast-model"]);
      cleanup();
    }
  });
});

// Pressed, a badge opens a small card above it, anchored to it, floating over
// the chat: nothing pushed about, on the window always, Escape and a press
// outside closing it, the keyboard in it.
describe("a badge's card", () => {
  const at = (el: HTMLElement, left: number, top: number) => {
    el.getBoundingClientRect = () => ({ left, top, right: left + 100, bottom: top + 22, width: 100, height: 22, x: left, y: top, toJSON() {} }) as DOMRect;
  };
  // jsdom lays nothing out: a card (badges/BadgePopover.tsx) is `width` by `height`.
  function sized(width: number, height: number) {
    const was = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.classList.contains("badge-popover") ? ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON() {} }) as DOMRect : was.call(this);
    };
    return () => { unmeasure(was); };
  }

  it("the model's: above the badge, over the chat; kept on the window; the focus in it, Escape back to the badge", async () => {
    const restore = sized(280, 200);
    try {
      serve("kiro", { model: "deep-model", effort: "low", efforts: ["low", "high"] });
      const row = await open();
      const model = within(row).getByRole("button", { name: "deep-model · low" });
      at(model, 900, 500);
      // Reached by the keyboard: the focus on it as it's pressed.
      model.focus();
      fireEvent.click(model);
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      expect(card.parentElement, "over the chat, not in the dock").toBe(document.body);
      expect(card.classList.contains("badge-popover")).toBe(true);
      expect(card.classList.contains("below")).toBe(false);
      expect(document.querySelector(".dock .pick-card"), "nothing between the row and the box").toBeNull();
      // Its bottom 6 px above the badge's top; its left edge moved in to keep it on the window.
      expect(card.style.top).toBe(`${500 - 6 - 200}px`);
      expect(card.style.left).toBe(`${innerWidth - 280 - 8}px`);
      expect(card.contains(document.activeElement), "the focus in it").toBe(true);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull();
      expect(document.activeElement).toBe(model);
      // Near the window's left edge, it starts at the badge's.
      at(model, 40, 500);
      fireEvent.click(model);
      expect((await screen.findByRole("dialog", { name: "Choose the model" })).style.left).toBe("40px");
    } finally { restore(); }
  });

  it("the model's: opened once its models are read, at its whole size above the badge", async () => {
    // A card 40 px tall, and 50 more for each model in it.
    const was = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (!this.classList.contains("badge-popover")) return was.call(this);
      const height = 40 + 50 * this.querySelectorAll(".menu-item").length;
      return ({ left: 0, top: 0, right: 280, bottom: height, width: 280, height, x: 0, y: 0, toJSON() {} }) as DOMRect;
    };
    try {
      serve("kiro", { model: "deep-model", effort: "low", efforts: ["low", "high"] });
      // On a machine of its own: its models are asked once while Sheepy runs (ModelMenu.tsx).
      const terms = handlers.terminals;
      handlers.terminals = (a: any) => ({ terminals: terms(a).terminals.map((t: any) => ({ ...t, address: "slowbox/t7" })) });
      handlers.machines = () => ({ machines: [{ name: "slowbox", state: "connected" }] });
      let answer: (v: unknown) => void = () => {};
      const models = handlers.agent_models;
      handlers.agent_models = (args: any) => new Promise((ok) => { answer = () => ok(models(args)); });
      const row = await open();
      const model = within(row).getByRole("button", { name: "deep-model · low" });
      at(model, 300, 500);
      fireEvent.click(model);
      await waitFor(() => expect(callsOf("agent_models").length).toBeGreaterThan(0));
      expect(screen.queryByRole("dialog", { name: "Choose the model" }), "not yet: its size isn't known").toBeNull();
      answer(null);
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      expect(card.querySelectorAll(".menu-item").length).toBe(2);
      expect(card.style.top).toBe(`${500 - 6 - 140}px`);
    } finally { unmeasure(was); }
  });

  it("the model's: a press outside closes it, a press inside doesn't; pressed again, the badge closes it", async () => {
    serve("kiro", { model: "deep-model", effort: "low", efforts: ["low", "high"] });
    const row = await open();
    const model = within(row).getByRole("button", { name: "deep-model · low" });
    fireEvent.click(model);
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    fireEvent.pointerDown(within(card).getByRole("radio", { name: "high" }));
    expect(screen.getByRole("dialog", { name: "Choose the model" })).toBeTruthy();
    fireEvent.pointerDown(screen.getByPlaceholderText(/^Message /));
    expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull();
    fireEvent.click(model);
    await screen.findByRole("dialog", { name: "Choose the model" });
    fireEvent.click(model);
    expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull();
  });

  it("the model's: a Menu, the current one checked and active; the keys move along it, Enter picks one and closes it", async () => {
    serve("claude", { model: "sonnet", effort: "high" });
    const row = await open();
    fireEvent.click(within(row).getByRole("button", { name: /^Sonnet/ }));
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const list = within(card).getByRole("listbox", { name: "Models" });
    expect(list.classList.contains("menu-list")).toBe(true);
    const options = within(list).getAllByRole("option");
    // Each model Claude Code lists a row: its name, a 1M one's detail beside it.
    expect(options.map((o) => [o.querySelector(".menu-label")!.textContent, o.querySelector(".menu-detail")?.textContent ?? null]))
      .toEqual([["Opus", null], ["Opus", "1M context"], ["Fable", null], ["Sonnet", null], ["Sonnet", "1M context"], ["Haiku", null]]);
    const sonnet = within(card).getByRole("option", { name: "Sonnet" });
    expect(sonnet.getAttribute("aria-selected")).toBe("true");
    expect(sonnet.querySelector(".menu-check"), "a check on the current one").toBeTruthy();
    expect(options.filter((o) => o.querySelector(".menu-check"))).toHaveLength(1);
    // The list holds the focus, the current row active.
    const active = () => list.querySelector(".menu-item[data-active]");
    await waitFor(() => expect(document.activeElement).toBe(list));
    expect(active()).toBe(sonnet);
    expect(list.getAttribute("aria-activedescendant")).toBe(sonnet.id);
    // A small heading, no Close, no Effort… button.
    expect(card.querySelector(".menu-header")!.textContent).toBe("Model");
    expect(within(card).queryByRole("button", { name: /^(Close|Effort…)$/ })).toBeNull();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(active()).toBe(options[4]);
    fireEvent.keyDown(list, { key: "End" });
    expect(active()).toBe(options[5]);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(active(), "round to the first").toBe(options[0]);
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(active(), "round to the last").toBe(options[5]);
    fireEvent.keyDown(list, { key: "Home" });
    expect(active()).toBe(options[0]);
    fireEvent.keyDown(list, { key: "f" });
    expect(active(), "typed, to the row it starts").toBe(options[2]);
    // The pointer moves the same highlight.
    fireEvent.mouseMove(options[3]);
    expect(active()).toBe(options[3]);
    // The efforts the current model takes, in the menu's footer, the current one checked; along them with ← →.
    const efforts = within(card).getByRole("radiogroup", { name: "Effort" });
    expect(efforts.closest(".menu-footer")).toBeTruthy();
    expect(within(efforts).getAllByRole("radio").map((r) => [r.textContent, r.getAttribute("aria-checked")]))
      .toEqual([["low", "false"], ["med", "false"], ["high", "true"], ["xhigh", "false"], ["max", "false"]]);
    within(efforts).getByRole("radio", { name: "high" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(within(efforts).getByRole("radio", { name: "xhigh" }));
    // Enter picks the active row, through the helper, and closes the card.
    fireEvent.mouseMove(options[2]);
    list.focus();
    fireEvent.keyDown(list, { key: "Enter" });
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "model", model: "fable" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull());
    expect(callsOf("agent_command").filter((c) => c.command?.c === "model")).toHaveLength(1);
  });

  it("the model's: a full model id, as Claude Code's log says it, checks the alias it's under, and only that one", async () => {
    // By what an alias stands for (modelIn), else by the alias the id is under (modelAlias): a 1M id, an older one.
    for (const [model, want] of [["claude-opus-5-5[1m]", "Opus, 1M context"], ["claude-opus-5-5", "Opus"], ["claude-sonnet-4-6[1m]", "Sonnet, 1M context"], ["claude-3-5-haiku-20241022", "Haiku"]] as const) {
      serve("claude", { model, effort: "high" });
      const row = await open();
      fireEvent.click(within(row).getByRole("button", { name: /· high$/ }));
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      const options = within(card).getAllByRole("option");
      expect(options, `${model}: no row added`).toHaveLength(6);
      const checked = options.filter((o) => o.getAttribute("aria-selected") === "true");
      expect(checked.map((o) => o.getAttribute("aria-label")), model).toEqual([want]);
      expect(checked[0].querySelector(".menu-check"), model).toBeTruthy();
      expect(card.querySelector(".menu-item[data-active]"), model).toBe(checked[0]);
      cleanup();
    }
  });

  it("the model's: one Claude Code doesn't list, of no family with an alias, is a row of its own, the one checked", async () => {
    serve("claude", { model: "fast-model", effort: "high" });
    const row = await open();
    fireEvent.click(within(row).getByRole("button", { name: /^fast-model/ }));
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const options = within(card).getAllByRole("option");
    expect(options).toHaveLength(7);
    expect(options.filter((o) => o.getAttribute("aria-selected") === "true").map((o) => o.getAttribute("aria-label"))).toEqual(["fast-model"]);
  });

  it("the model's: an effort picked changes it in place, the card staying open, the new one checked", async () => {
    serve("claude", { model: "sonnet", effort: "high" });
    const row = await open();
    fireEvent.click(within(row).getByRole("button", { name: /^Sonnet/ }));
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    fireEvent.click(within(card).getByRole("radio", { name: "low" }));
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "send", text: "/effort low" }));
    await waitFor(() => expect(within(card).getByRole("radio", { name: "low" }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByRole("dialog", { name: "Choose the model" })).toBe(card);
  });

  it("/effort typed: the efforts its model takes as the menu's rows, the current one checked; one picked is sent and closes it", async () => {
    serve("claude", { model: "sonnet", effort: "high" });
    await open();
    const box = screen.getByPlaceholderText(/^Message /) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/effort" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    const card = await screen.findByRole("dialog", { name: "Choose the effort" });
    const list = within(card).getByRole("listbox", { name: "Efforts" });
    expect(within(list).getAllByRole("option").map((o) => [o.getAttribute("aria-label"), o.getAttribute("aria-selected")]))
      .toEqual([["low", "false"], ["medium", "false"], ["high", "true"], ["xhigh", "false"], ["max", "false"]]);
    expect(card.querySelector(".menu-header")!.textContent).toBe("Effort");
    expect(within(card).queryByRole("radiogroup"), "no segments beside its rows").toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(list));
    fireEvent.keyDown(list, { key: "Home" });
    fireEvent.keyDown(list, { key: "Enter" });
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "send", text: "/effort low" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose the effort" })).toBeNull());
  });

  it("a model's row: the name its agent gives it, else its id as people say it; a bracket or a 1M id its detail", () => {
    expect(modelRow({ id: "claude-sonnet-5-5", label: "Sonnet 5.5" })).toEqual({ name: "Sonnet 5.5", more: null });
    expect(modelRow({ id: "sonnet[1m]", label: "Sonnet (1M context)" })).toEqual({ name: "Sonnet", more: "1M context" });
    expect(modelRow({ id: "default", label: "Default" })).toEqual({ name: "Default", more: null });
    expect(modelRow({ id: "gpt-6-sol", label: "GPT-6 Sol" })).toEqual({ name: "GPT-6 Sol", more: null });
    // Kiro's: its name is its id.
    expect(modelRow({ id: "claude-opus-5.5", label: "claude-opus-5.5" })).toEqual({ name: "Opus 5.5", more: null });
    expect(modelRow({ id: "fast-model", label: "fast-model" })).toEqual({ name: "fast-model", more: null });
    // The session's own, added by its id.
    expect(modelRow({ id: "claude-opus-4-1[1m]", label: "Opus 4.1 (1M)" })).toEqual({ name: "Opus 4.1", more: "1M context" });
    expect(modelRow({ id: "claude-opus-4-1[1m]", label: "claude-opus-4-1[1m]" })).toEqual({ name: "Opus 4.1", more: "1M context" });
    expect(effortShort("medium")).toBe("med");
    expect(effortShort("xhigh")).toBe("xhigh");
  });

  it("the agent's it runs as: Switch to…, in a card above the badge, placed again as its list grows; Escape back to it", async () => {
    // A card 60 px tall and 40 more for each agent in it; its size watched as a browser would.
    const was = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (!this.classList.contains("badge-popover")) return was.call(this);
      const height = 60 + 40 * this.querySelectorAll(".agent-row").length;
      return ({ left: 0, top: 0, right: 360, bottom: height, width: 360, height, x: 0, y: 0, toJSON() {} }) as DOMRect;
    };
    const seen: (() => void)[] = [];
    const RO = (globalThis as any).ResizeObserver;
    (globalThis as any).ResizeObserver = class { constructor(f: () => void) { seen.push(f); } observe() {} disconnect() {} };
    try {
      serve("claude", { model: "claude-opus-5-5", effort: "high", agent_name: "oncall" });
      let answer: () => void = () => {};
      handlers.claude_agents = () => new Promise((ok) => { answer = () => ok({ agents: [{ name: "oncall", description: "On call", source: "user" }, { name: "reviewer", description: "Reviews", source: "user" }], skipped: [], partial: false }); });
      const row = await open();
      const as = within(row).getByRole("button", { name: "oncall" });
      at(as, 200, 520);
      as.focus();
      fireEvent.click(as);
      const card = await screen.findByRole("dialog", { name: "Switch to…" });
      expect(card.parentElement).toBe(document.body);
      expect(card.classList.contains("badge-popover")).toBe(true);
      expect(within(card).getByText("Switch to…")).toBeTruthy();
      // While it looks: None alone.
      expect(card.style.top).toBe(`${520 - 6 - 100}px`);
      answer();
      await waitFor(() => expect(card.querySelectorAll(".agent-row").length).toBe(3));
      // Its size watched: placed again on the next frame (BadgePopover batches it).
      act(() => seen.forEach((f) => f()));
      await waitFor(() => expect(card.style.top).toBe(`${520 - 6 - 180}px`));
      expect(card.contains(document.activeElement), "the focus in it").toBe(true);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Switch to…" })).toBeNull();
      expect(document.activeElement).toBe(as);
    } finally { unmeasure(was); (globalThis as any).ResizeObserver = RO; }
  });

  // A long list in a short window: the card is held to BadgePopover's cap
  // (popoverMaxHeight) and its one .popover-scroll part, the list, is all
  // that scrolls (styles.css): its heading and buttons stay in view.
  const styles: string = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
  const rule = (selector: string) => {
    const at = styles.indexOf(`\n${selector} {`);
    expect(at, selector).toBeGreaterThan(-1);
    return styles.slice(at, styles.indexOf("}", at));
  };
  function shortWindow(height: number) {
    const was = Object.getOwnPropertyDescriptor(window, "innerHeight")!;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    return () => Object.defineProperty(window, "innerHeight", was);
  }
  const partsOf = (card: HTMLElement) => [...card.children] as HTMLElement[];

  it("the model's, with 40 models in a short window: capped, its list alone scrolls, its heading and efforts outside it", async () => {
    const restore = shortWindow(400);
    try {
      serve("kiro", { model: "model-3", effort: "low", efforts: ["low", "high"] });
      // On a machine of its own: its models are asked once while Sheepy runs (ModelMenu.tsx).
      const terms = handlers.terminals;
      handlers.terminals = (a: any) => ({ terminals: terms(a).terminals.map((t: any) => ({ ...t, address: "bigbox/t7" })) });
      handlers.machines = () => ({ machines: [{ name: "bigbox", state: "connected" }] });
      handlers.agent_models = () => ({ models: Array.from({ length: 40 }, (_, i) => ({ slug: `model-${i}`, name: `model-${i}`, efforts: ["low", "high"], effort: null })), default: null });
      const row = await open();
      const model = within(row).getByRole("button", { name: "model-3 · low" });
      at(model, 300, 360);
      fireEvent.click(model);
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      await waitFor(() => expect(card.querySelectorAll(".menu-item").length).toBe(40));
      // 40% of the window it's in (no chat laid out here: the window's 400 px).
      expect(card.style.maxHeight).toBe("160px");
      // A Menu, the popover's content: its list the one part that scrolls, its heading and efforts (its footer) around it.
      const menu = card.querySelector(":scope > .menu") as HTMLElement;
      expect(menu).toBeTruthy();
      const scrolls = card.querySelectorAll(".popover-scroll");
      expect(scrolls).toHaveLength(1);
      const list = scrolls[0] as HTMLElement;
      expect(list.classList.contains("menu-list")).toBe(true);
      expect(list.querySelectorAll(".menu-item").length).toBe(40);
      const head = menu.querySelector(".menu-header") as HTMLElement, footer = within(card).getByRole("radiogroup", { name: "Effort" }).closest(".menu-footer") as HTMLElement;
      expect([head.parentElement, list.parentElement, footer.parentElement]).toEqual([menu, menu, menu]);
      expect([...menu.children]).toEqual([head, list, footer]);
      // The menus' size (styles/menu.css), not one of its own: no padding, gap, width or height of PickCard's.
      expect(styles).not.toMatch(/\n\.badge-popover\.pick-pop \{/);
      expect(styles).not.toMatch(/\.pick-(row|list|head|name|more|check|hint)\b/);
    } finally { restore(); }
  });

  it("Switch to…, with many agents in a short window: capped, its list alone scrolls, its search outside it", async () => {
    const restore = shortWindow(400);
    try {
      serve("claude", { model: "claude-opus-5-5", effort: "high", agent_name: "agent-0" });
      // On a machine of its own: a list of agents its own, not one read for an earlier test.
      const terms = handlers.terminals;
      handlers.terminals = (a: any) => ({ terminals: terms(a).terminals.map((t: any) => ({ ...t, address: "manybox/t7" })) });
      handlers.machines = () => ({ machines: [{ name: "manybox", state: "connected" }] });
      handlers.claude_agents = () => ({ agents: Array.from({ length: 30 }, (_, i) => ({ name: `agent-${i}`, description: `Agent ${i}`, source: "user" })), skipped: [], partial: false });
      const row = await open();
      const as = within(row).getByRole("button", { name: "agent-0" });
      at(as, 200, 360);
      fireEvent.click(as);
      const card = await screen.findByRole("dialog", { name: "Switch to…" });
      await waitFor(() => expect(card.querySelectorAll(".agent-row").length).toBe(31));
      expect(card.style.maxHeight).toBe("160px");
      // Its one .popover-scroll part is the list's column: in it, the rows alone scroll.
      const scrolls = partsOf(card).filter((p) => p.classList.contains("popover-scroll"));
      expect(scrolls).toHaveLength(1);
      const [part] = scrolls;
      expect(part.classList.contains("agent-picker")).toBe(true);
      const rows = part.querySelector(":scope > .agent-rows") as HTMLElement;
      expect(rows.querySelectorAll(".agent-row").length).toBe(31);
      const search = within(card).getByRole("combobox", { name: "Find an agent" });
      expect(search.parentElement).toBe(part);
      expect(rows.contains(search)).toBe(false);
      expect(rule(".agent-picker.inside")).toMatch(/display:\s*flex;\s*flex-direction:\s*column/);
      expect(rule(".agent-picker.inside")).not.toMatch(/max-height|overflow/);
      expect(rule(".agent-picker.inside > :not(.agent-rows)")).toMatch(/flex:\s*none/);
      expect(rule(".agent-rows")).toMatch(/min-height:\s*0;\s*overflow-y:\s*auto/);
    } finally { restore(); }
  });
});

// At the smallest window with the sidebar open the row has about 240 px:
// the activity in full, the rest behind "+N". The model's badge is still
// there to press, from the "+N" list, and its picker opens from "+N".
describe("a row of 240 px", () => {
  it("keeps the model's picker one press away, through +N", async () => {
    // jsdom lays nothing out: a row 240 px wide, each badge as wide as its words (as ui-test/badge-fit.test.tsx).
    const letters = (el: Element) => (el.getAttribute("data-label") ?? el.textContent ?? "").length * 6;
    const wide = (el: Element): number => {
      if (el.classList.contains("badge-fit")) return 240;
      if (el.classList.contains("badge-floor")) return 56;
      if (el.classList.contains("badge-more")) return 30;
      if (el.classList.contains("badge-label")) return Math.min(276, letters(el));
      const b = el.matches("[data-ghost], [data-ghost-compact]") ? el.firstElementChild : el.classList.contains("badge") ? el : null;
      if (!b) return 0;
      if (b.classList.contains("compact")) return 28;
      const label = b.querySelector(".badge-label");
      return 18 + (b.querySelector(".badge-icon") ? 17 : 0) + (b.querySelector(".badge-busy") ? 14 : 0) + (label ? wide(label) : 0);
    };
    const proto = Element.prototype as any;
    const was = proto.getBoundingClientRect;
    proto.getBoundingClientRect = function (this: Element) {
      const width = wide(this);
      return { left: 0, right: width, width, top: 500, bottom: 522, height: 22, x: 0, y: 500, toJSON() {} } as DOMRect;
    };
    try {
      serve("claude", { model: "claude-opus-5-5", effort: "high", agent_name: "oncall", state: "working" });
      const row = await open();
      await waitFor(() => expect(callsOf("follow").some((f) => f.id === `agent:vps:${KEY}`)).toBe(true));
      emit("log", { id: `agent:vps:${KEY}`, first: false, from: 0, to: 2, lines: [
        { at: 0, line: JSON.stringify({ t: "status", state: "working" }) },
        { at: 1, line: JSON.stringify({ t: "doing", heard: Date.now(), steps: [{ id: "u1", tool: "Bash", what: "Run the tests", since: Date.now() - 5000 }],
          tasks: [{ id: "b1", kind: "command", what: "npm run dev", state: "running", since: Date.now() - 60000 }], context: { used: 30000, max: 200000 } }) },
      ] });
      const more = await waitFor(() => { const m = row.querySelector(".badge-fit .badge-more") as HTMLButtonElement | null; expect(m).toBeTruthy(); return m!; }, { timeout: 5000 });
      expect(row.querySelector('.badge-fit [data-badge-id="model"]'), "the model's is behind +N").toBeNull();
      expect(more.getAttribute("aria-label")).toContain("Opus 5.5 · high");
      fireEvent.click(more);
      const list = await screen.findByRole("dialog", { name: /more about this session/ });
      fireEvent.click(within(list).getByRole("button", { name: "Opus 5.5 · high" }));
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      expect(card.classList.contains("badge-popover")).toBe(true);
      expect(card.contains(document.activeElement), "the focus in it").toBe(true);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull();
      expect(document.activeElement, "back to +N, which it opened from").toBe(more);
    } finally { proto.getBoundingClientRect = was; }
  });
});

// Real models' names, long ones too: the badge's words its short name where
// it has one, the whole on hover. (How a long one is cut, and when, is the
// row's: components/badges/.)
describe("a long model's name", () => {
  it("is the model's short name where it has one, with its effort, the whole on hover", () => {
    for (const [model, label] of [["claude-opus-5-5[1m]", "Opus 5.5 (1M)"], ["claude-sonnet-5.6", "Sonnet 5.6"], ["gpt-5.6-terra", "GPT-5.6 Terra"]]) {
      const [b] = modelBadge({ agent: "kiro", state: "idle", model, effort: "high", efforts: ["low", "high"] });
      expect(b.label.startsWith(label), `${model}: ${b.label}`).toBe(true);
      expect(b.title).toBe(`Model: ${model}\nEffort: high`);
    }
    const [long] = modelBadge({ agent: "kiro", state: "idle", model: "qwen3-coder-next-preview-long-context", effort: "high" });
    expect(long.label).toBe("qwen3-coder-next-preview-long-context · high");
  });

  it("in a chat, the badge's words are the whole short name, with a chip before them", async () => {
    serve("claude", { model: "claude-opus-5-5[1m]", effort: "high" });
    const row = await open();
    const [model] = badges(row);
    expect(model.querySelector(".badge-label")!.textContent).toMatch(/^Opus 5\.5.* · high$/);
    expect(model.title).toContain("Model: claude-opus-5-5[1m]");
    expect(model.querySelector(".badge-icon svg")!.innerHTML).toBe(iconHtml("ModelIcon"));
  });
});
