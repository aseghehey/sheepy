// Each kind of slash command in Sheepy's chat (lib/slash.js `chat`), run from
// the menu as a person would: type its name, Enter. Sheepy's own open a
// picker or a card, the agent's go to the agent, and a terminal's say where
// it works.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const KEY = "6b133875abcd";
const LOG = "/h/.claude/projects/-srv-shop/s1.jsonl";
const MODELS = { models: [{ slug: "opus", name: "Opus", efforts: ["low", "high"], resolved: "claude-opus-5-5" }, { slug: "sonnet", name: "Sonnet", efforts: ["low", "high"] }] };

/** A session Sheepy's helper runs with `agent`, here, open in the window. */
async function openChat(agent: "claude" | "codex" | "kiro", title = "Fix checkout") {
  handlers.terminals = () => ({ terminals: [{ address: "t7", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": KEY, "sheepy.agent": agent, "sheepy.title": title }, foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: LOG, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
  handlers.agent_models = () => MODELS;
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText(title));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
}
const box = () => document.querySelector(".composer textarea") as HTMLTextAreaElement;
/** `text` typed and Enter pressed, the menu open as it is. */
const enter = (text: string) => { fireEvent.change(box(), { target: { value: text } }); fireEvent.keyDown(box(), { key: "Enter" }); };
const sent = () => callsOf("agent_command").map((c) => c.command).filter((c) => c.c === "send");
const banner = () => document.querySelector(".composer-wrap .banner")?.textContent;

describe("slash commands in Claude Code's chat", () => {
  it("/model and /effort from the menu open Sheepy's picker, the agent told nothing", async () => {
    await openChat("claude");
    enter("/model");
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    expect(await within(card).findByText("Sonnet")).toBeTruthy();
    expect(box().value).toBe("");
    enter("/effort");
    expect(await screen.findByRole("dialog", { name: "Choose the effort" })).toBeTruthy();
    expect(sent()).toEqual([]);
  });

  it("/model and /effort typed: the picker floats above the model's badge, over the badges and the box, not between them", async () => {
    await openChat("claude");
    for (const [typed, name] of [["/model", "Choose the model"], ["/effort", "Choose the effort"]]) {
      enter(typed);
      const card = await screen.findByRole("dialog", { name });
      expect(card.classList.contains("badge-popover"), `${typed}: the badge's popover`).toBe(true);
      expect(card.parentElement, `${typed}: over the chat, not in the dock`).toBe(document.body);
      expect(document.querySelector(".dock .pick-card"), `${typed}: nothing between the badges and the box`).toBeNull();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name })).toBeNull());
    }
  });

  it("the picker /model and /effort open is the compact one the model's badge opens: a Menu, the current one checked and in focus, its efforts below", async () => {
    await openChat("claude");
    enter("/model");
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const models = await within(card).findByRole("listbox", { name: "Models" });
    expect(models.classList.contains("menu-list")).toBe(true);
    // The session's claude-opus-5-5 is what "opus" stands for: that row, checked and active.
    await waitFor(() => expect(within(models).getAllByRole("option").map((o) => [o.getAttribute("aria-label"), o.getAttribute("aria-selected")]))
      .toEqual([["Opus", "true"], ["Sonnet", "false"]]));
    expect(models.querySelector(".menu-item[data-active]")?.getAttribute("aria-label")).toBe("Opus");
    await waitFor(() => expect(document.activeElement).toBe(models));
    const efforts = within(card).getByRole("radiogroup", { name: "Effort" });
    expect(efforts.closest(".menu-footer")).toBeTruthy();
    expect(within(efforts).getAllByRole("radio").map((r) => [r.textContent, r.getAttribute("aria-checked")])).toEqual([["low", "false"], ["high", "true"]]);
    expect(within(card).queryByRole("button", { name: /^(Close|Effort…)$/ })).toBeNull();
    // Esc closes it; /effort opens the efforts as the rows.
    fireEvent.keyDown(models, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull());
    enter("/effort");
    const effort = await screen.findByRole("dialog", { name: "Choose the effort" });
    expect(within(within(effort).getByRole("listbox", { name: "Efforts" })).getAllByRole("option").map((o) => [o.getAttribute("aria-label"), o.getAttribute("aria-selected")]))
      .toEqual([["low", "false"], ["high", "true"]]);
    expect(sent()).toEqual([]);
  });

  it("/agent is Sheepy's in Claude Code's chat: offered with the session's commands, and from the menu, the list to switch to", async () => {
    handlers.claude_agents = () => ({ agents: [{ name: "reviewer", description: "Reviews a diff", source: "user", plugin: null, path: "/home/me/.claude/agents/reviewer.md" }], skipped: [], partial: false });
    await openChat("claude");
    fireEvent.change(box(), { target: { value: "/age" } });
    const row = await screen.findByRole("option", { name: "/agent, Switch to another of Claude Code's agents" });
    expect(row).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("dialog", { name: "Switch to…" })).toBeTruthy();
    expect(sent()).toEqual([]);
  });

  it("/model with an id sets it; one that isn't an id says so and keeps what's typed", async () => {
    await openChat("claude");
    fireEvent.change(box(), { target: { value: "/model sonnet" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "model", model: "sonnet" }));
    enter("/model two words");
    expect(banner()).toBe("“two words” isn't a model's id.");
    expect(box().value).toBe("/model two words");
  });

  it("/status, /mcp and /config are Sheepy's: a card, a card, Agent settings", async () => {
    await openChat("claude");
    enter("/status");
    expect(await screen.findByRole("dialog", { name: "Session status" })).toBeTruthy();
    enter("/mcp");
    await waitFor(() => expect(callsOf("agent_command").map((c) => c.command)).toContainEqual({ c: "mcp" }));
    let settings = 0;
    window.addEventListener("sheepy:agent-settings", () => settings++);
    enter("/config");
    expect(settings).toBe(1);
    expect(sent()).toEqual([]);
  });

  it("/help is the menu: every command, under its group", async () => {
    await openChat("claude");
    enter("/help");
    expect(box().value).toBe("/");
    const menu = screen.getByRole("listbox", { name: "Slash commands" });
    expect([...menu.querySelectorAll(".menu-section-title")].map((t) => t.textContent)).toEqual(["Session", "Context", "Project"]);
    expect(sent()).toEqual([]);
  });

  it("/compact, /context and /clear go to Claude Code, as typed", async () => {
    await openChat("claude");
    const all = ["/compact", "/context", "/clear"];
    for (const [n, c] of all.entries()) {
      enter(c);
      await waitFor(() => expect(sent().map((c) => c.text)).toEqual(all.slice(0, n + 1)));
    }
  });

  it("a command only its terminal has isn't offered, and typed says so and how to get there, sending nothing; nor is one about the terminal's look", async () => {
    await openChat("claude");
    fireEvent.change(box(), { target: { value: "/" } });
    const names = [...document.querySelectorAll(".slash-menu .menu-label")].map((n) => n.textContent);
    expect(names).toContain("/model");
    expect(names).not.toContain("/permissions");
    expect(names).not.toContain("/color");
    expect(names).not.toContain("/focus");
    enter("/permissions");
    expect(banner()).toMatch(/^\/permissions works only in Claude's own terminal.*Move this session to a terminal/);
    expect(sent()).toEqual([]);
  });
});

describe("slash commands in Codex's and Kiro's chats", () => {
  it("Codex: /effort opens the effort picker", async () => {
    await openChat("codex");
    enter("/effort");
    expect(await screen.findByRole("dialog", { name: "Choose the effort" })).toBeTruthy();
    expect(sent()).toEqual([]);
  });

  it("Kiro: /compact isn't sent for its model to answer as if it ran it; it says it's the terminal's", async () => {
    await openChat("kiro", "Brie Otter");
    enter("/compact");
    expect(banner()).toMatch(/^\/compact works only in Kiro's own terminal/);
    expect(sent()).toEqual([]);
  });
});
