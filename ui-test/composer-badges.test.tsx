// The badges above the message box that say what a session is (src/lib/badges/
// model.ts, runs-as.ts): the model and its effort, which opens the picker;
// the agent of its own it runs as. Not which agent runs it: the sidebar's
// icon after its title says that (lib/rowBadges/agent.ts), and the box's
// "Message Kiro". In a chat Sheepy's helper runs, for each agent, light and
// dark, wide and narrow. And each agent's tone, which the sidebar's icon is
// drawn in.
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
import * as Icons from "../src/components/icons";
import { agentToneCss, logoInColour } from "../src/lib/agentTones.js";
import { PALETTES, paletteVars } from "../src/lib/themes.js";
// @ts-expect-error type error without @types/node package (as in vite.config.ts)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
// @ts-expect-error the same
import { dirname, join } from "node:path";

const KEY = "6b133875abcd";
const LOGS: Record<string, string> = {
  claude: "/h/.claude/projects/-srv-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl",
  codex: "/h/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-01a23391-ddb5-7183-a25d-c6052d8c7d86.jsonl",
  kiro: "/h/.kiro/sessions/9f86d081884c7d65/sess_0412402d-2239-43de-b2a4-2e360538da88/messages.jsonl",
};

/** A chat Sheepy's helper runs for `agent`, its state `state` as the helper writes it. */
function serve(agent: string, state: Record<string, unknown>) {
  const term = { address: "vps/t7", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": KEY, "sheepy.agent": agent, "sheepy.title": "Fix checkout" },
    foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } };
  handlers.terminals = () => ({ terminals: [term] });
  handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_models = () => ({ models: [{ slug: "fast-model", name: "fast-model", efforts: ["low", "high"], effort: null }, { slug: "deep-model", name: "deep-model", efforts: ["low", "high"], effort: null }], default: null });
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
      const height = 40 + 50 * this.querySelectorAll(".pick-row").length;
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
      expect(card.querySelectorAll(".pick-row").length).toBe(2);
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

  it("the model's: compact rows, the current one checked and in focus; the keys move along them, Enter picks one and closes it", async () => {
    serve("claude", { model: "sonnet", effort: "high" });
    const row = await open();
    fireEvent.click(within(row).getByRole("button", { name: /^Sonnet/ }));
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const options = within(card).getAllByRole("option");
    expect(options.map((o) => [o.querySelector(".pick-name")!.textContent, o.querySelector(".pick-more")?.textContent ?? null]))
      .toEqual([["Opus", null], ["Opus", "1M context"], ["Fable", null], ["Sonnet", null], ["Sonnet", "1M context"], ["Haiku", null]]);
    const sonnet = within(card).getByRole("option", { name: "Sonnet" });
    expect(sonnet.getAttribute("aria-selected")).toBe("true");
    expect(sonnet.querySelector(".pick-check svg"), "a check on the current one").toBeTruthy();
    expect(options.filter((o) => o.querySelector(".pick-check svg"))).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(sonnet));
    // No heading of its own beyond a small one, no Close, no Effort… button.
    expect(card.querySelector(".pick-head")!.textContent).toBe("Model");
    expect(within(card).queryByRole("button", { name: /^(Close|Effort…)$/ })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[4]);
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(options[5]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement, "the last stays").toBe(options[5]);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(options[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement, "the first stays").toBe(options[0]);
    // The pointer moves the highlight with it.
    fireEvent.mouseEnter(options[2]);
    expect(document.activeElement).toBe(options[2]);
    // The efforts the current model takes, under the list, the current one checked; along them with ← →.
    const efforts = within(card).getByRole("radiogroup", { name: "Effort" });
    expect(within(efforts).getAllByRole("radio").map((r) => [r.textContent, r.getAttribute("aria-checked")]))
      .toEqual([["low", "false"], ["med", "false"], ["high", "true"], ["xhigh", "false"], ["max", "false"]]);
    within(efforts).getByRole("radio", { name: "high" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(within(efforts).getByRole("radio", { name: "xhigh" }));
    // Enter on a row picks it, through the helper, and closes the card.
    options[2].focus();
    fireEvent.keyDown(options[2], { key: "Enter" });
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "model", model: "fable" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull());
    expect(callsOf("agent_command").filter((c) => c.command?.c === "model")).toHaveLength(1);
  });

  it("the model's: a full model id, as Claude Code says it, checks the alias it's under, and only that one", async () => {
    for (const [model, want] of [["claude-opus-5-5[1m]", "Opus, 1M context"], ["claude-opus-5-5", "Opus"], ["claude-sonnet-4-6[1m]", "Sonnet, 1M context"], ["claude-3-5-haiku-20241022", "Haiku"]] as const) {
      serve("claude", { model, effort: "high" });
      const row = await open();
      fireEvent.click(within(row).getByRole("button", { name: /· high$/ }));
      const card = await screen.findByRole("dialog", { name: "Choose the model" });
      const checked = within(card).getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true");
      expect(checked.map((o) => o.getAttribute("aria-label")), model).toEqual([want]);
      expect(checked[0].querySelector(".pick-check svg"), model).toBeTruthy();
      await waitFor(() => expect(document.activeElement, model).toBe(checked[0]));
      cleanup();
    }
  });

  it("the model's: one of no family with an alias checks none", async () => {
    serve("claude", { model: "fast-model", effort: "high" });
    const row = await open();
    fireEvent.click(within(row).getByRole("button", { name: /^fast-model/ }));
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    expect(within(card).getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(0);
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
      await waitFor(() => expect(card.querySelectorAll(".pick-row").length).toBe(40));
      // 40% of the window it's in (no chat laid out here: the window's 400 px).
      expect(card.style.maxHeight).toBe("160px");
      const scrolls = partsOf(card).filter((p) => p.classList.contains("popover-scroll"));
      expect(scrolls).toHaveLength(1);
      const [list] = scrolls;
      expect(list.classList.contains("pick-list")).toBe(true);
      expect(list.querySelectorAll(".pick-row").length).toBe(40);
      const head = card.querySelector(".pick-head") as HTMLElement, efforts = within(card).getByRole("radiogroup", { name: "Effort" });
      expect(head.parentElement, "its heading, outside the list").toBe(card);
      expect(efforts.parentElement, "its efforts, outside the list").toBe(card);
      expect(partsOf(card).indexOf(head)).toBeLessThan(partsOf(card).indexOf(list));
      expect(partsOf(card).indexOf(list)).toBeLessThan(partsOf(card).indexOf(efforts));
      // Compact: 4 px around and between, 25 px rows of 12.5 px, the list never past 270 px.
      expect(rule(".badge-popover.pick-pop")).toMatch(/padding:\s*4px;\s*gap:\s*4px;\s*border-radius:\s*10px/);
      expect(rule(".badge-popover.pick-pop")).toMatch(/min-width:\s*200px;\s*max-width:\s*min\(280px/);
      expect(rule(".pick-row")).toMatch(/min-height:\s*25px;\s*padding:\s*0 7px;.*font-size:\s*12\.5px/);
      expect(rule(".pick-list")).toMatch(/max-height:\s*270px/);
      // No scroll of its own beside the popover's.
      expect(rule(".badge-popover.pick-pop")).not.toMatch(/overflow|max-height/);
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

// Each agent's tone as the window gets it (lib/agentTones.js, put in beside
// the themes by main.tsx) over styles.css's theme colours, worked out as a
// browser would for Sheepy's light and dark and every colour theme: its name
// 4.5:1 and its icon (drawn in the same colour) 3:1 on its tint over the
// window.
describe("each agent's tone", () => {
  const styles: string = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
  const tones = agentToneCss();
  const block = (css: string, selector: string) => {
    const at = css.indexOf(`${selector} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };
  const varsOf = (text: string) => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const light = { ...varsOf(block(styles, ':root, [data-theme-preview="light"], [data-theme-preview="dark"]')), ...varsOf(block(tones, ':root, [data-theme-preview="light"], [data-theme-preview="dark"]')) };
  const dark = { ...light, ...varsOf(block(styles, ':root[data-theme="dark"], [data-theme-preview="dark"]')), ...varsOf(block(tones, ':root[data-theme="dark"], [data-theme-preview="dark"]')) };
  const all = varsOf(block(tones, ":root, [data-theme-preview]"));
  type Rgba = [number, number, number, number];
  const hex = (h: string): Rgba => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 1];
  const colour = (v: string, theme: Record<string, string>): Rgba => {
    v = v.trim();
    if (v === "transparent") return [0, 0, 0, 0];
    if (/^#[0-9a-f]{6}$/i.test(v)) return hex(v);
    const rgba = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(v);
    if (rgba) return rgba.slice(1).map(Number) as Rgba;
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    if (ref) return colour(theme[ref[1]] ?? all[ref[1]], theme);
    const mix = /^color-mix\(in srgb, (.+) ([\d.]+)%, (.+)\)$/.exec(v);
    if (!mix) throw new Error(`can't read ${v}`);
    const [a, b, p] = [colour(mix[1], theme), colour(mix[3], theme), Number(mix[2]) / 100];
    const alpha = a[3] * p + b[3] * (1 - p);
    const ch = (i: number) => (alpha ? (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha : 0);
    return [ch(0), ch(1), ch(2), alpha];
  };
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba;
  const lum = ([r, g, b]: Rgba) => [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
    .reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (x: Rgba, y: Rgba) => { const [a, b] = [lum(x), lum(y)].sort((m, n) => n - m); return (a + 0.05) / (b + 0.05); };
  const themes: [string, Record<string, string>][] = [["light", light], ["dark", dark],
    ...PALETTES.map((p) => [p.id, { ...(p.dark ? dark : light), ...paletteVars(p), ...varsOf(block(tones, `:root[data-theme="${p.id}"], [data-theme-preview="${p.id}"]`)) }] as [string, Record<string, string>])];

  it("is three colours for every agent, made from its hue and the theme's", () => {
    for (const id of AGENT_IDS) for (const part of ["fg", "bg", "border"]) expect(all[`--badge-agent-${id}-${part}`], `${id} ${part}`).toMatch(new RegExp(`var\\(--agent-${id}-hue\\)`));
  });

  it("reads in light, dark and every colour theme: the agent's name 4.5:1, its icon 3:1", () => {
    expect(themes.length).toBe(PALETTES.length + 2);
    for (const [name, theme] of themes) {
      const page = colour(theme["--bg"], theme);
      for (const id of AGENT_IDS) {
        const fg = colour(all[`--badge-agent-${id}-fg`], theme);
        const bg = over(colour(all[`--badge-agent-${id}-bg`], theme), page);
        const ratio = contrast(over(fg, bg), bg);
        expect(ratio, `${id}'s name in ${name}`).toBeGreaterThanOrEqual(4.5);
        expect(ratio, `${id}'s icon in ${name}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // A row's badges (components/RowBadges.tsx): the agent's in its tone, the
  // fork's and the shell's neutral, each icon on its tone's tint, over the
  // sidebar, a row under the pointer, a chosen row, and Archived's card and
  // its row under the pointer.
  it("draws a row's badges' icons 3:1 on every row they're on, in every theme", () => {
    // The look's :root (styles.css), where --hov and --sel are; the shared tones'.
    const sel = styles.indexOf("--sel:");
    const look = { ...varsOf(styles.slice(styles.lastIndexOf(":root {", sel), styles.indexOf("}", sel))), ...varsOf(block(styles, ":root, [data-theme-preview]")) };
    expect(look["--badge-neutral-fg"]).toBeTruthy();
    expect(look["--sel"]).toBe("color-mix(in srgb, var(--fg) 9%, transparent)");
    for (const [name, theme] of themes) {
      const t = { ...look, ...theme };
      const sidebar = colour(t["--sidebar"], t), card = colour(t["--card"], t);
      const unders: [string, Rgba][] = [["the sidebar", sidebar], ["a row under the pointer", over(colour(t["--hov"], t), sidebar)],
        ["a chosen row", over(colour(t["--sel"], t), sidebar)], ["Archived", card], ["Archived under the pointer", over(colour(t["--hover"], t), card)]];
      for (const tone of [...AGENT_IDS.map((id) => `agent-${id}`), "neutral"]) {
        for (const [where, under] of unders) {
          const tint = over(colour(t[`--badge-${tone}-bg`] ?? all[`--badge-${tone}-bg`], t), under);
          const fg = over(colour(t[`--badge-${tone}-fg`] ?? all[`--badge-${tone}-fg`], t), tint);
          expect(contrast(fg, tint), `${tone}'s icon on ${where} in ${name}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  // An agent's logo (components/icons.tsx): in its own colours in the
  // themes agents.json names (`badge.logo.colourOn`), each one where its
  // colours that meet the badge's tint (`outer`) read 3:1 on it over every
  // row it's on, and every such theme named; in the others in its tone, as
  // the test above checks. A logo that is a tile of its own (`tile`) is
  // never in its colours: on the row's tile it would be a square in a square.
  it("shows an agent's logo in its own colours just where they read 3:1, in its tone elsewhere", () => {
    const sel = styles.indexOf("--sel:");
    const look = { ...varsOf(styles.slice(styles.lastIndexOf(":root {", sel), styles.indexOf("}", sel))), ...varsOf(block(styles, ":root, [data-theme-preview]")) };
    const shown = new Set<string>();
    for (const [name, theme] of themes) {
      const t = { ...look, ...theme };
      const sidebar = colour(t["--sidebar"], t), card = colour(t["--card"], t);
      const unders: Rgba[] = [sidebar, over(colour(t["--hov"], t), sidebar), over(colour(t["--sel"], t), sidebar), card, over(colour(t["--hover"], t), card)];
      for (const id of AGENT_IDS) {
        const inColour = logoInColour(id, name);
        // The window's CSS for that theme shows that one of its two.
        expect(theme[`--agent-${id}-logo-colour`], `${id} in ${name}`).toBe(inColour ? "inline" : "none");
        expect(theme[`--agent-${id}-logo-mono`], `${id} in ${name}`).toBe(inColour ? "none" : "inline");
        const least = Math.min(...unders.flatMap((under) => {
          const tint = over(colour(t[`--badge-agent-${id}-bg`] ?? all[`--badge-agent-${id}-bg`], t), under);
          return (AGENTS as any)[id].badge.logo.outer.map((outer: string) => contrast(hex(outer), tint));
        }));
        const { tile } = (AGENTS as any)[id].badge.logo;
        if (inColour) {
          shown.add(id);
          expect(tile, `${id}'s logo is a tile of its own: never in its colours on the row's tile`).toBe(false);
          expect(least, `${id}'s logo in ${name}`).toBeGreaterThanOrEqual(3);
        } else if (!tile) expect(least, `${id}'s logo reads in ${name}: name it in colourOn`).toBeLessThan(3);
      }
    }
    // Every agent's whose logo isn't a tile of its own shows in its own colours in some theme.
    expect([...shown].sort()).toEqual(AGENT_IDS.filter((id) => !(AGENTS as any)[id].badge.logo.tile).sort());
    // Kiro's and Codex's are tiles (a purple, a white one): their glyphs alone, in the tone, so no square sits in a square.
    expect(AGENT_IDS.filter((id) => (AGENTS as any)[id].badge.logo.tile).sort()).toEqual(["codex", "kiro"]);
    expect(tones).toContain('.agent-logo[data-logo="kiro"] > .logo-colour { display: var(--agent-kiro-logo-colour, none); }');
  });

  // Each row badge is a small rounded tile (styles.css .row-badge > .badge):
  // one size (16 px wide, and as tall: its least height over its 12 px icon), its icon centred; the tile itself seen on the sidebar and on a
  // chosen row by its edge (a share of its text colour), 1.5:1 in every theme.
  it("draws a row's badges as tiles, one size, each seen on the sidebar and on a chosen row", () => {
    const rule = (selector: string) => { const at = styles.indexOf(`\n${selector} {`); expect(at, selector).toBeGreaterThan(-1); return styles.slice(at, styles.indexOf("}", at)); };
    const tile = rule(".row-badge > .badge");
    for (const want of [/width:\s*16px/, /min-height:\s*16px/, /padding:\s*0/, /border-radius:\s*4px/, /justify-content:\s*center/]) expect(tile).toMatch(want);
    const share = Number(/border-color:\s*color-mix\(in srgb, var\(--b-fg\) (\d+)%, transparent\)/.exec(tile)![1]) / 100;
    const sel = styles.indexOf("--sel:");
    const look = { ...varsOf(styles.slice(styles.lastIndexOf(":root {", sel), styles.indexOf("}", sel))), ...varsOf(block(styles, ":root, [data-theme-preview]")) };
    let least = 99;
    for (const [name, theme] of themes) {
      const t = { ...look, ...theme };
      const sidebar = colour(t["--sidebar"], t);
      for (const [where, under] of [["the sidebar", sidebar], ["a chosen row", over(colour(t["--sel"], t), sidebar)]] as [string, Rgba][]) {
        for (const tone of [...AGENT_IDS.map((id) => `agent-${id}`), "neutral"]) {
          const tint = over(colour(t[`--badge-${tone}-bg`] ?? all[`--badge-${tone}-bg`], t), under);
          const fg = colour(t[`--badge-${tone}-fg`] ?? all[`--badge-${tone}-fg`], t);
          const edge = over([fg[0], fg[1], fg[2], fg[3] * share] as Rgba, under);
          const r = contrast(edge, under);
          least = Math.min(least, r);
          expect(r, `${tone}'s tile on ${where} in ${name}`).toBeGreaterThanOrEqual(1.5);
          expect(lum(tint), `${tone}'s tint on ${where} in ${name}`).not.toBe(lum(under));
        }
      }
    }
    expect(least).toBeGreaterThanOrEqual(1.5);
  });

  it("is quiet: a soft tint, its text near the theme's own", () => {
    for (const [name, theme] of themes) {
      for (const id of AGENT_IDS) {
        expect(colour(all[`--badge-agent-${id}-bg`], theme)[3], `${id} in ${name}`).toBeLessThanOrEqual(0.15);
      }
    }
    // Codex: the theme's own text colour, near-black in light, near-white in dark.
    expect(lum(colour(all["--badge-agent-codex-fg"], light))).toBeLessThan(0.05);
    expect(lum(colour(all["--badge-agent-codex-fg"], dark))).toBeGreaterThan(0.8);
  });
});
