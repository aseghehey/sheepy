// A row's badges, right after a session's title (lib/rowBadges.ts, its
// providers in lib/rowBadges/, components/RowBadges.tsx): which agent it is,
// that it's a fork, that it's a shell Sheepy left. Each the shared Badge,
// icon-only and one size, what it says on hover and to assistive tech; on
// the sidebar's rows (Sheepy's sessions and those outside Sheepy) and in
// Archived. Never the Claude Code agent a session runs as.
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import App from "../src/App";
import { Palette } from "../src/components/Palette";
import { RowBadges } from "../src/components/RowBadges";
import { NARROW_KEEPS, ROW_ORDER, ROW_PROVIDERS, rowBadges, type RowBadgeSpec, type RowRegistered } from "../src/lib/rowBadges";
import agent from "../src/lib/rowBadges/agent";
import forked from "../src/lib/rowBadges/forked";
import shell from "../src/lib/rowBadges/shell";
import { AGENTS, AGENT_IDS } from "../src/lib/agents.js";
import * as Icons from "../src/components/icons";
import { handlers } from "./tauri";
// @ts-expect-error type error without @types/node package (as in vite.config.ts)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
// @ts-expect-error the same
import { dirname, join } from "node:path";

const FORK_TIP = "A fork of another conversation";
const SHELL_TIP = "A shell Sheepy left here when it moved the conversation on: close it once what runs in it is done";
const css: string = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
const iconHtml = (name: string) => render(<>{(Icons as any)[name]({ size: 12 })}</>, { container: document.createElement("div") }).container.querySelector("svg")!.innerHTML;
const spec = (id: string, order: number, more: Partial<RowBadgeSpec> = {}): RowBadgeSpec => ({ id, tone: "neutral", icon: "CheckIcon", label: id, order, priority: 50, ...more });
const provider = (name: string, provide: RowRegistered["provide"]): RowRegistered => ({ name, provide });

describe("the row badges' registry", () => {
  it("finds its providers by their files in src/lib/rowBadges, sorted by name", () => {
    expect(ROW_PROVIDERS.map((p) => p.name)).toEqual(["agent", "forked", "shell"]);
  });

  it("puts them in order: by order, then as given; agent, then forked, then shell", () => {
    expect(rowBadges({ agent: "kiro", forked: true, shell: true }).map((b) => b.id)).toEqual(["agent", "forked", "shell"]);
    expect(rowBadges({}, [provider("a", () => [spec("late", 5), spec("first", 0)]), provider("b", () => [spec("also-first", 0)])]).map((b) => b.id))
      .toEqual(["first", "also-first", "late"]);
  });

  it("leaves out what's broken: a provider that throws or gives no list, a badge without an id, label, tone or icon, one twice", () => {
    const onError = vi.fn();
    const out = rowBadges({}, [
      provider("throws", () => { throw new Error("boom"); }),
      provider("nonsense", () => "x" as unknown as RowBadgeSpec[]),
      provider("bad", () => [spec("ok", 0), { ...spec("noicon", 0), icon: "" }, { ...spec("nolabel", 0), label: "" }, { id: "", tone: "neutral", icon: "X", label: "x", order: 0, priority: 1 },
        null as unknown as RowBadgeSpec, spec("ok", 1, { label: "again" }), spec("nan", NaN, { priority: NaN })]),
    ], onError);
    expect(out.map((b) => [b.id, b.label, b.order, b.priority])).toEqual([["ok", "ok", 0, 50], ["nan", "nan", 0, 50]]);
    expect(onError.mock.calls.map((c) => c[0])).toEqual(["throws", "nonsense"]);
  });

  it("gives priorities that keep the agent's in a narrow sidebar, the tags' not", () => {
    const of = (id: string) => rowBadges({ agent: "claude", forked: true, shell: true }).find((b) => b.id === id)!;
    expect(of("agent").priority).toBeGreaterThanOrEqual(NARROW_KEEPS);
    expect(of("forked").priority).toBeLessThan(NARROW_KEEPS);
    expect(of("shell").priority).toBeLessThan(NARROW_KEEPS);
    expect(of("shell").priority).toBeLessThan(of("forked").priority);
  });
});

describe("each row badge's provider", () => {
  it("agent: each agent's own icon and tone, its name; none for an unknown agent or none", () => {
    for (const id of AGENT_IDS) {
      const about = (AGENTS as any)[id];
      expect(agent({ agent: id })).toEqual([{ id: "agent", tone: `agent-${id}`, icon: about.badge.icon, label: about.label, order: ROW_ORDER.who, priority: 80 }]);
    }
    expect(agent({ agent: "aider" })).toEqual([]);
    expect(agent({ agent: null })).toEqual([]);
    expect(agent({})).toEqual([]);
  });

  it("forked: the fork icon, Forked, its tooltip as it was; none on a row being closed", () => {
    expect(forked({ forked: true })).toEqual([{ id: "forked", tone: "neutral", icon: "ForkIcon", label: "Forked", title: FORK_TIP, order: ROW_ORDER.what, priority: 40 }]);
    expect(forked({ forked: true, closing: true })).toEqual([]);
    expect(forked({})).toEqual([]);
  });

  it("shell: the terminal icon, Shell, its tooltip as it was; none on a row being closed", () => {
    expect(shell({ shell: true })).toEqual([{ id: "shell", tone: "neutral", icon: "TerminalIcon", label: "Shell", title: SHELL_TIP, order: ROW_ORDER.what + 1, priority: 30 }]);
    expect(shell({ shell: true, closing: true })).toEqual([]);
    expect(shell({})).toEqual([]);
  });
});

describe("a row's badges, drawn", () => {
  it("each the shared Badge, icon-only, one size, its words on hover and to assistive tech", () => {
    render(<RowBadges row={{ agent: "kiro", forked: true, shell: true }} />);
    const all = [...document.querySelectorAll(".row-badges .badge")] as HTMLElement[];
    expect(all.map((b) => b.getAttribute("aria-label"))).toEqual(["Kiro", "Forked", "Shell"]);
    for (const b of all) {
      expect(b.classList.contains("compact"), "icon-only").toBe(true);
      expect(b.querySelector(".badge-label")).toBeNull();
      expect(b.getAttribute("role")).toBe("img");
      expect(b.tagName).toBe("SPAN");
    }
    expect(all.map((b) => b.title)).toEqual(["Kiro", `Forked\n${FORK_TIP}`, `Shell\n${SHELL_TIP}`]);
    expect(all.map((b) => b.querySelector(".badge-icon svg")!.innerHTML)).toEqual([iconHtml("KiroIcon"), iconHtml("ForkIcon"), iconHtml("TerminalIcon")]);
    expect(all[0].style.getPropertyValue("--b-fg")).toContain("--badge-agent-kiro-fg");
    expect(screen.getByRole("img", { name: "Forked" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Shell" })).toBeTruthy();
  });

  it("draws nothing for a row without any", () => {
    const { container } = render(<><RowBadges row={{}} /><RowBadges row={{ agent: "aider" }} /></>);
    expect(container.innerHTML).toBe("");
  });

  it("in a narrow sidebar, those of a low priority hide, the agent's stays; all one box, after the title", () => {
    render(<RowBadges row={{ agent: "claude", forked: true, shell: true }} />);
    const gives = [...document.querySelectorAll(".row-badge")].map((b) => [b.getAttribute("data-row-badge"), b.classList.contains("gives-way")]);
    expect(gives).toEqual([["agent", false], ["forked", true], ["shell", true]]);
    const narrow = /@container sidebar \(max-width: 250px\) \{ \.row-badge\.gives-way \{ display: none; \} \}/;
    expect(css).toMatch(narrow);
    expect(css).not.toMatch(/\.row-tag/);
    // One size for each: the shared Badge's small size, each with its id.
    expect([...document.querySelectorAll(".row-badges .badge")].map((b) => [b.classList.contains("sm"), b.getAttribute("data-badge-id")]))
      .toEqual([[true, "agent"], [true, "forked"], [true, "shell"]]);
    // The title gives way, the badges right after it, the rest of the row pushed on.
    expect(css).toMatch(/\.label\.with-badges \{ flex: 0 1 auto; \}/);
    expect(css).toMatch(/\.row-badges \{ flex: none;[^}]*margin: 0 auto 0 -4px;/);
  });
});

const PROGRAMS: Record<string, string> = { claude: "claude", codex: "codex", kiro: "kiro-cli" };
const TITLES: Record<string, string> = { claude: "Retry failed payments", codex: "Receipt emails", kiro: "Add a health check" };
const term = (id: string, n: number) => ({ address: `t${n}`, state: "live", agent: id, title: TITLES[id], labels: { "sheepy.group": "Checkout" },
  foreground: { name: PROGRAMS[id], pid: 100 + n, cwd: "/srv/shop" }, status: { app: id, state: "idle" } });
function serve(outside: any[] = []) {
  handlers.terminals = () => ({ terminals: AGENT_IDS.map((id, n) => term(id, n + 1)) });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => null;
  handlers.discover = () => ({ sessions: outside });
}
// Each agent's icon is its logo (components/icons.tsx `logo`, from Lobe
// Icons): its own colours and its mono drawing in the tone, 24×24 drawn at
// the row's 12 px, the theme showing one (lib/agentTones.js).
describe("each agent's logo", () => {
  it("is drawn twice, in its colours and in its tone, at the row's size", () => {
    for (const id of AGENT_IDS) {
      const { container } = render(<>{(Icons as any)[(AGENTS as any)[id].badge.icon]({ size: 12 })}</>, { container: document.createElement("div") });
      const logo = container.querySelector(".agent-logo") as HTMLElement;
      expect(logo.dataset.logo, id).toBe(id);
      const [colour, mono] = [logo.querySelector(":scope > svg.logo-colour")!, logo.querySelector(":scope > svg.logo-mono")!];
      for (const svg of [colour, mono]) {
        expect([svg.getAttribute("viewBox"), svg.getAttribute("width"), svg.getAttribute("height"), svg.getAttribute("aria-hidden")], id).toEqual(["0 0 24 24", "12", "12", "true"]);
        expect(svg.querySelectorAll("path").length, id).toBeGreaterThan(0);
      }
      // The mono one is all the tone (currentColor); the colour one its own, outer colours among them.
      expect(mono.getAttribute("fill"), id).toBe("currentColor");
      expect([...mono.querySelectorAll("path")].every((p) => !p.getAttribute("fill")), id).toBe(true);
      const fills = [...colour.querySelectorAll("path")].map((p) => p.getAttribute("fill")!.toLowerCase().replace(/^#fff$/, "#ffffff"));
      for (const outer of (AGENTS as any)[id].badge.logo.outer) expect(fills, id).toContain(outer);
    }
  });

  it("has what its colours need once in the window: Codex's gradient", async () => {
    serve();
    render(<App />);
    await side().findByText(TITLES.codex, { selector: ".row .label" });
    const codex = document.querySelector('.agent-logo[data-logo="codex"] .logo-colour path[fill^="url("]')!;
    const id = /^url\(#(.+)\)$/.exec(codex.getAttribute("fill")!)![1];
    expect(document.querySelectorAll(`linearGradient#${id}`)).toHaveLength(1);
    expect(document.getElementById(id)!.closest("svg")!.getAttribute("width")).toBe("0");
  });
});

const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const after = (label: HTMLElement) => label.nextElementSibling as HTMLElement;

describe("the agent's badge on a session's row", () => {
  it("is each agent's own, right after the title, before the row's own signs", async () => {
    serve();
    render(<App />);
    for (const id of AGENT_IDS) {
      const label = await side().findByText(TITLES[id], { selector: ".row .label" });
      const badges = after(label);
      expect(badges.classList.contains("row-badges"), id).toBe(true);
      expect(within(badges).getByRole("img", { name: (AGENTS as any)[id].label }).querySelector("svg")!.innerHTML).toBe(iconHtml((AGENTS as any)[id].badge.icon));
      expect(label.closest(".row")!.querySelector(".row-badges ~ .slot"), "the unread slot after it").toBeTruthy();
    }
  });

  it("is the program's, never the Claude Code agent a session runs as", async () => {
    serve();
    handlers.agent_states = () => [{ key: "6b133875abcd", state: "idle", session: "s1", log: "/h/l.jsonl", title: "Fix checkout", agent_name: "oncall", version: 14 }];
    handlers.terminals = () => ({ terminals: [{ address: "t7", state: "live", agent: null, title: "", status: null,
      labels: { "sheepy.helper": "6b133875abcd", "sheepy.agent": "claude", "sheepy.title": "Fix checkout" }, foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } }] });
    render(<App />);
    const row = (await side().findByText("Fix checkout", { selector: ".row .label" })).closest(".row") as HTMLElement;
    expect([...row.querySelectorAll(".row-badges .badge")].map((b) => b.getAttribute("aria-label"))).toEqual(["Claude Code"]);
    expect(row.textContent).not.toContain("oncall");
  });

  it("is on a session outside Sheepy's row too", async () => {
    serve([{ agent: "codex", pid: 201, ancestors: [200, 1], cwd: "/srv/api", session: "s-api", log: "/h/.codex/x.jsonl", title: "API work", status: "idle", app: "iTerm" }]);
    render(<App />);
    const label = await side().findByText("API work", { selector: ".row .label" });
    expect(within(after(label)).getByRole("img", { name: "Codex" })).toBeTruthy();
  });
});

describe("the agent's badge in Archived", () => {
  it("follows each conversation's name", async () => {
    handlers.search = () => ({ sessions: [], total: 0 });
    handlers.saved_sessions = ({ agent }: any) => ({ sessions: [{ agent, session: `s-${agent}`, name: `${agent} work`, project: "/srv/api", last_ts: Date.now() - 60000, file: `/h/${agent}.jsonl`, live: null }] });
    handlers.discover = () => ({ sessions: [] });
    render(<Palette open tab="archived" onClose={() => {}} machines={[null]} known={[]} terminals={[]} onOpen={() => {}} />);
    for (const id of ["codex", "kiro"]) {
      const label = await screen.findByText(`${id} work`, { selector: ".label" });
      expect(within(after(label)).getByRole("img", { name: (AGENTS as any)[id].label })).toBeTruthy();
    }
  });
});
