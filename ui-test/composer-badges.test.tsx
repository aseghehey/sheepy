// The badges above the message box that say what a session is (src/lib/badges/
// agent.ts, model.ts, runs-as.ts): which agent runs it, in its colour and with
// its icon; the model and its effort, which opens the picker; the agent of
// its own it runs as. In a chat Sheepy's helper runs, for each agent, light
// and dark, wide and narrow.
import { afterEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { composerBadges, type ChatView } from "../src/lib/badges";
import agentBadge from "../src/lib/badges/agent";
import modelBadge from "../src/lib/badges/model";
import runsAsBadge from "../src/lib/badges/runs-as";
import { AGENTS, AGENT_IDS } from "../src/lib/agents.js";
import { NO_EFFORT } from "../src/lib/models.js";
import * as Icons from "../src/components/icons";
import { agentToneCss } from "../src/lib/agentTones.js";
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
const badges = (row: HTMLElement) => [...row.querySelectorAll(".badge")] as HTMLElement[];
const labels = (row: HTMLElement) => badges(row).map((b) => b.querySelector(".badge-label")?.textContent ?? b.getAttribute("aria-label"));
const toneOfBadge = (b: HTMLElement) => /--badge-([a-z-]+)-fg/.exec(b.style.getPropertyValue("--b-fg"))?.[1];

afterEach(() => { delete document.documentElement.dataset.theme; delete (globalThis as any).__rowWidth; });

describe("the agent's badge", () => {
  it("is each agent's own: its name, its tone and its icon, from its data", () => {
    for (const id of AGENT_IDS) {
      const [b] = agentBadge({ agent: id, state: "idle" });
      const about = (AGENTS as any)[id];
      expect(b).toMatchObject({ id: "agent", tone: `agent-${id}`, icon: about.badge.icon, label: about.label, order: 0 });
      expect(typeof (Icons as any)[about.badge.icon], `${id}'s icon is one of icons.tsx`).toBe("function");
    }
    expect(AGENT_IDS.map((id) => (AGENTS as any)[id].label)).toEqual(["Claude Code", "Codex", "Kiro"]);
    expect(new Set(AGENT_IDS.map((id) => (AGENTS as any)[id].badge.icon)).size).toBe(AGENT_IDS.length);
    expect(agentBadge({ agent: "aider", state: "idle" })).toEqual([]);
    expect(agentBadge({ agent: null, state: "idle" })).toEqual([]);
  });

  for (const [id, name, state] of [
    ["kiro", "Kiro", { model: "fast-model", effort: null, efforts: [] }],
    ["claude", "Claude Code", { model: "claude-opus-5-5", effort: "high" }],
    ["codex", "Codex", { model: "gpt-5.6-sol", effort: "high" }],
  ] as const) {
    it(`in a ${name} chat: first in the row, its colour and its icon, light and dark`, async () => {
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        serve(id, state);
        const row = await open();
        const [agent] = badges(row);
        expect(agent.querySelector(".badge-label")!.textContent).toBe(name);
        expect(toneOfBadge(agent), theme).toBe(`agent-${id}`);
        expect(agent.title).toBe(`${name} runs this session`);
        expect(agent.tagName).toBe("SPAN");
        expect(agent.querySelector(".badge-icon")!.getAttribute("aria-hidden")).toBe("true");
        const { container } = render(<>{(Icons as any)[(AGENTS as any)[id].badge.icon]({ size: 12 })}</>, { container: document.createElement("div") });
        expect(agent.querySelector(".badge-icon svg")!.innerHTML).toBe(container.querySelector("svg")!.innerHTML);
        cleanup();
      }
    });
  }

  it("draws each agent with an icon of its own", async () => {
    const drawn = new Set<string>();
    for (const id of AGENT_IDS) {
      serve(id, { model: "fast-model" });
      const row = await open();
      drawn.add(badges(row)[0].querySelector(".badge-icon svg")!.innerHTML);
      cleanup();
    }
    expect(drawn.size).toBe(AGENT_IDS.length);
  });
});

describe("the model's badge", () => {
  it("gives the model's short name and its effort, and only the model without one", () => {
    const view: ChatView = { agent: "claude", state: "idle", model: "claude-opus-5-5", effort: "high" };
    expect(modelBadge(view)).toEqual([{ id: "model", tone: "neutral", label: "Opus 5.5 · high", title: "Model: claude-opus-5-5\nEffort: high", order: 1 }]);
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

  it("in a Kiro chat on a model without an effort: no effort, why on hover; pressed, the picker, whose effort says why too", async () => {
    serve("kiro", { model: "fast-model", effort: null, efforts: [] });
    const row = await open();
    const model = within(row).getByRole("button", { name: "fast-model" });
    expect(model.title).toBe(`Model: fast-model\n${NO_EFFORT}\nClick to change`);
    expect(toneOfBadge(model)).toBe("neutral");
    fireEvent.click(model);
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const effort = within(card).getByRole("button", { name: "Effort…" });
    expect(effort.hasAttribute("disabled")).toBe(true);
    expect(effort.title).toBe(NO_EFFORT);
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
    fireEvent.click(within(card).getByRole("button", { name: "Effort…" }));
    const efforts = await screen.findByRole("dialog", { name: "Choose the effort" });
    expect(within(efforts).getAllByRole("button").map((b) => b.textContent)).toEqual(["1low", "2high", "Close"]);
    fireEvent.click(within(efforts).getByText("high"));
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "effort", effort: "high" }));
  });
});

describe("the badge of the agent it runs as", () => {
  it("is Claude Code's agent's name, after the agent and the model; none for none", () => {
    expect(runsAsBadge({ agent: "claude", state: "idle", runsAs: "oncall" })).toEqual([{ id: "runs-as", tone: "accent", icon: "AgentIcon", label: "oncall", title: "Runs as Claude Code's oncall agent", order: 2 }]);
    expect(runsAsBadge({ agent: "claude", state: "idle", runsAs: null })).toEqual([]);
    expect(runsAsBadge({ agent: "claude", state: "idle" })).toEqual([]);
    const all = composerBadges({ agent: "claude", state: "working", model: "claude-opus-5-5", effort: "high", runsAs: "oncall" });
    expect(all.map((b) => b.id)).toEqual(["agent", "model", "runs-as", "working"]);
  });

  it("in a Claude Code chat as an agent: the third badge, not on the box's edge; the header pill and the box's words as they were", async () => {
    serve("claude", { model: "claude-opus-5-5", effort: "high", agent_name: "oncall" });
    const row = await open();
    expect(labels(row)).toEqual(["Claude Code", "Opus 5.5 · high", "oncall"]);
    const [, , as] = badges(row);
    expect(as.title).toBe("Runs as Claude Code's oncall agent");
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
      expect(labels(row)).toEqual([(AGENTS as any)[id].label, "fast-model"]);
      cleanup();
    }
  });
});

describe("narrow", () => {
  // jsdom lays nothing out: the row is as wide as __rowWidth, each badge 120 px wide, 30 px compact.
  function layOut(width: number) {
    (globalThis as any).__rowWidth = width;
    const proto = HTMLElement.prototype as any;
    const was = [Object.getOwnPropertyDescriptor(proto, "scrollWidth"), Object.getOwnPropertyDescriptor(proto, "clientWidth")];
    Object.defineProperty(proto, "clientWidth", { configurable: true, get() { return this.classList.contains("badge-row") ? (globalThis as any).__rowWidth : 0; } });
    Object.defineProperty(proto, "scrollWidth", { configurable: true, get() {
      if (!this.classList.contains("badge-row")) return 0;
      return [...this.querySelectorAll(".badge")].reduce((n: number, b: Element) => n + (b.classList.contains("compact") ? 30 : 120), 0);
    } });
    return () => { Object.defineProperty(proto, "scrollWidth", was[0] ?? { configurable: true, value: 0 }); Object.defineProperty(proto, "clientWidth", was[1] ?? { configurable: true, value: 0 }); };
  }

  it("shows the agent by its icon alone, its name on hover and to assistive tech; the model keeps its words", async () => {
    const restore = layOut(200);
    try {
      serve("kiro", { model: "fast-model", effort: null, efforts: [] });
      const row = await open();
      const agent = await within(row).findByRole("img", { name: "Kiro" });
      expect(agent.title).toBe("Kiro\nKiro runs this session");
      expect(agent.querySelector(".badge-label")).toBeNull();
      expect(agent.querySelector(".badge-icon svg")).toBeTruthy();
      expect(within(row).getByRole("button", { name: "fast-model" }).querySelector(".badge-label")!.textContent).toBe("fast-model");
    } finally { restore(); }
  });

  it("with room again, the agent's name comes back", async () => {
    const restore = layOut(600);
    try {
      serve("claude", { model: "claude-opus-5-5", effort: "high", agent_name: "oncall" });
      const row = await open();
      expect(labels(row)).toEqual(["Claude Code", "Opus 5.5 · high", "oncall"]);
      expect(badges(row).some((b) => b.classList.contains("compact"))).toBe(false);
    } finally { restore(); }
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
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    if (ref) return colour(theme[ref[1]] ?? all[ref[1]], theme);
    const mix = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(v);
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
