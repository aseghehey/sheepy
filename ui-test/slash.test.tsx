// Slash commands: suggested as "/" is typed, and the menus they open shown
// in the conversation even though the agent doesn't report waiting.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Composer } from "../src/components/Composer";
import { QuestionCard } from "../src/components/QuestionCard";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";

import claudeEffort from "../test/fixtures/claude-effort.txt?raw";
import claudeModel from "../test/fixtures/claude-model.txt?raw";
import codexPermissions from "../test/fixtures/codex-permissions.txt?raw";

const FIXTURES: Record<string, string> = { "claude-effort": claudeEffort, "claude-model": claudeModel, "codex-permissions": codexPermissions };
const fixture = (name: string) => FIXTURES[name];

describe("the slash menu", () => {
  const typeIn = (agent: "claude" | "codex" = "claude", name = "Claude") => {
    const r = render(<Composer agent={agent} agentName={name} address="t1" working={false} />);
    return { ...r, box: screen.getByPlaceholderText(`Message ${name}`) as HTMLTextAreaElement };
  };
  const menu = () => screen.getByRole("listbox", { name: "Slash commands" });
  const names = () => [...menu().querySelectorAll(".menu-label")].map((n) => n.textContent);
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  const picked = () => document.getElementById(box().getAttribute("aria-activedescendant") ?? "")?.querySelector(".menu-label")?.textContent;

  it("lists the agent's commands as / is typed, under their groups, each with what it does and what it takes", () => {
    const { box } = typeIn();
    fireEvent.change(box, { target: { value: "/" } });
    expect([...menu().querySelectorAll(".menu-section-title")].map((g) => g.textContent)).toEqual(["Session", "Context", "Project"]);
    const model = screen.getByRole("option", { name: "/model, Choose the model" });
    expect(model.querySelector(".menu-hint")?.textContent).toBe("[model]");
    expect(box.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[0].id);
    expect(box.getAttribute("aria-controls")).toBe(menu().id);
  });

  it("narrows as a name is typed, best match first, without headings; and runs the picked one with Enter", async () => {
    const onSent = vi.fn();
    render(<Composer agent="claude" address="t1" working={false} onSent={onSent} />);
    fireEvent.change(box(), { target: { value: "/cost" } });
    expect(menu().querySelectorAll(".menu-section-title").length).toBe(0);
    expect(names()).toEqual(["/usage"]);
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "/usage", force: false }]));
    expect(onSent).toHaveBeenCalledWith("/usage", false);
  });

  it("moves with the arrows round the list, fills in with Tab, and fills in one that needs more; Home and End stay the box's", () => {
    const { box } = typeIn();
    fireEvent.change(box, { target: { value: "/st" } });
    expect(picked()).toBe("/status");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(picked()).toBe(names().slice(-1)[0]);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(picked()).toBe("/usage");
    expect(fireEvent.keyDown(box, { key: "Home" }), "the caret's").toBe(true);
    expect(picked()).toBe("/usage");
    fireEvent.change(box, { target: { value: "/c" } });
    expect(names().length).toBeGreaterThan(2);
    expect(picked(), "typing starts again at the best match").toBe(names()[0]);
    fireEvent.change(box, { target: { value: "/st" } });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(picked()).toBe("/usage");
    fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("/usage ");
    fireEvent.change(box, { target: { value: "/ren" } });
    expect(picked(), "a new name starts at the best match").toBe("/rename");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("/rename ");
    expect(callsOf("send")).toEqual([]);
  });

  it("the pointer picks what it's over, and a click runs it, the box keeping the focus", async () => {
    const { box } = typeIn();
    box.focus();
    fireEvent.change(box, { target: { value: "/co" } });
    const context = screen.getByRole("option", { name: /^\/context,/ });
    fireEvent.mouseMove(context);
    expect(box.getAttribute("aria-activedescendant")).toBe(context.id);
    expect(fireEvent.mouseDown(context)).toBe(false);
    fireEvent.click(context);
    expect(document.activeElement).toBe(box);
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "/context", force: false }]));
  });

  it("floats above the box in a popover, out of the dock (it never moves the box), as tall as a popover at most; Esc hides it", () => {
    const { box, container } = typeIn();
    fireEvent.change(box, { target: { value: "/" } });
    const pop = menu().closest(".badge-popover") as HTMLElement;
    expect(pop).toBeTruthy();
    expect(container.contains(pop)).toBe(false);
    expect(pop.querySelector(":scope > .menu.slash-menu")).toBeTruthy();
    expect(pop.style.maxHeight).toMatch(/^\d+px$/);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(box, { target: { value: "/m" } });
    expect(menu(), "typing shows it again").toBeTruthy();
  });

  it("offers Codex's own commands in its terminal, and sends anything else as typed", async () => {
    const { box } = typeIn("codex", "Codex");
    fireEvent.change(box, { target: { value: "/" } });
    expect(names()).toContain("/permissions");
    expect(names()).not.toContain("/effort");
    fireEvent.change(box, { target: { value: "/my-skill do it" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send")[0].text).toBe("/my-skill do it"));
  });
});

describe("a menu a slash command opened", () => {
  it("/effort: a slider shown as drawn, with the keys its hint names", async () => {
    handlers.screen = () => fixture("claude-effort");
    const { container } = render(<QuestionCard address="t1" transcript={null} watch />);
    await waitFor(() => expect(container.querySelector("pre.menu-panel")).toBeTruthy());
    expect(container.querySelector("pre.menu-panel")!.textContent).toMatch(/^Effort\n\nFaster/);
    for (const k of ["←", "→", "Use this session only", "Save", "Cancel", "Toggle"]) expect(screen.getByText(k)).toBeTruthy();
    fireEvent.click(screen.getByText("→"));
    await waitFor(() => expect(callsOf("keys")[0]).toEqual({ address: "t1", keys: ["right"] }));
    fireEvent.click(screen.getByText("Use this session only"));
    await waitFor(() => expect(callsOf("keys")[1].keys).toEqual(["s"]));
  });

  it("/model: its choices by name, a click only highlights one, the actions are buttons", async () => {
    handlers.screen = () => fixture("claude-model");
    render(<QuestionCard address="t1" transcript={null} watch />);
    expect(await screen.findByText("Sonnet")).toBeTruthy();
    expect(screen.queryByText(/↑ 2 more/)).toBeNull();
    fireEvent.click(screen.getByText("Sonnet"));
    await waitFor(() => expect(callsOf("keys")[0].keys).toEqual(["up", "up", "up", "up", "up", "up"]));
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(callsOf("keys")[1].keys).toEqual(["enter"]));
  });

  it("Codex's /permissions: just its title and choices, a click picks one", async () => {
    handlers.screen = () => fixture("codex-permissions");
    render(<QuestionCard address="t2" transcript={null} watch />);
    expect(await screen.findByText("Update Model Permissions")).toBeTruthy();
    expect(screen.queryByText(/To get started/)).toBeNull();
    fireEvent.click(screen.getByText("Read Only"));
    await waitFor(() => expect(callsOf("keys")[0].keys).toEqual(["down", "down", "down", "enter"]));
    expect(screen.getByText("Back")).toBeTruthy();
  });

  it("goes once the menu closes, and when none opened", async () => {
    let shown = fixture("claude-effort");
    handlers.screen = () => shown;
    const gone = vi.fn();
    const { container } = render(<QuestionCard address="t1" transcript={null} watch onGone={gone} />);
    await waitFor(() => expect(container.querySelector("pre.menu-panel")).toBeTruthy());
    shown = "❯ \n";
    await waitFor(() => expect(gone).toHaveBeenCalled(), WAIT);

    const never = vi.fn();
    handlers.screen = () => "just output\n";
    render(<QuestionCard address="t3" transcript={null} watch onGone={never} />);
    await waitFor(() => expect(never).toHaveBeenCalled(), WAIT);
  });
});

describe("in a conversation", () => {
  it("a slash command shows the agent's menu while it reports idle, and isn't queued", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout", labels: {},
      foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
    handlers.screen = () => fixture("claude-effort");
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t1", first: true, from: 0, to: 10, lines: [] });
    const box = await screen.findByPlaceholderText("Message Claude");
    fireEvent.change(box, { target: { value: "/effort" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("The agent's menu")).toBeTruthy();
    expect(document.querySelector("pre.menu-panel")).toBeTruthy();
    expect(screen.queryByText(/Queued|Sending…/)).toBeNull();
  });
});

import claudeConfig from "../test/fixtures/claude-config.txt?raw";
import { WAIT } from "./patience";
describe("a settings panel", () => {
  it("/config: settings and their values in rows, a click goes there and presses Enter, the card stays in bounds", async () => {
    handlers.screen = () => claudeConfig;
    const { container } = render(<QuestionCard address="t1" transcript={null} watch />);
    expect(await screen.findByText("Session recap")).toBeTruthy();
    expect(container.querySelectorAll(".setting").length).toBe(41);
    expect((screen.getByText("Thinking can't be turned off for Opus").closest("button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Session recap"));
    await waitFor(() => expect(callsOf("keys")[0].keys).toEqual([...Array(7).fill("down"), "enter"]));
    expect(container.textContent).not.toMatch(/╭|╰/);
    expect(screen.queryByText(/settings are open on top/)).toBeNull();
  });

  it("over a prompt the agent waits on, says so instead of passing the settings off as its question", async () => {
    handlers.screen = () => claudeConfig;
    render(<QuestionCard address="t1" transcript={null} />);
    expect(await screen.findByText(/Claude Code's settings are open on top of what the agent is waiting for/)).toBeTruthy();
  });
});

describe("half a command", () => {
  it("isn't sent: a lone / or the start of a command name says why and keeps it", async () => {
    render(<Composer agent="claude" address="t1" working={false} />);
    const box = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/con" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText(/“\/con” isn't a whole command/)).toBeTruthy();
    expect(box.value).toBe("/con");
    expect(screen.getByRole("listbox", { name: "Slash commands" })).toBeTruthy();
    expect(callsOf("send")).toEqual([]);
  });
});
