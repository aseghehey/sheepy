// /mcp in Sheepy's chat: the session's MCP servers, and reconnecting them,
// through the helper (on another machine here), without its terminal.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const KEY = "6b133875abcd";
const LOG = "/h/.claude/projects/-srv-shop/s1.jsonl";
const term = (agent: "claude" | "codex") => ({ address: "devdesk/t7", state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": KEY, "sheepy.agent": agent, "sheepy.title": "Fix checkout" },
  foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } });

function serve(agent: "claude" | "codex" = "claude") {
  handlers.terminals = () => ({ terminals: [term(agent)] });
  handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: LOG, version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const events = (...es: any[]) => emit("log", { id: `agent:devdesk:${KEY}`, first: true, from: 0, to: 10, lines: es.map((e, i) => ({ at: i, line: JSON.stringify(e) })) });
// What it writes while the chat reads it (not the first read, its past).
const later = (...es: any[]) => emit("log", { id: `agent:devdesk:${KEY}`, first: false, from: 10, to: 20, lines: es.map((e, i) => ({ at: 10 + i, line: JSON.stringify(e) })) });
const commands = () => callsOf("agent_command").map((c) => c.command);
const SERVERS = [
  { name: "github", status: "connected", scope: "user", tools: 12, error: null },
  { name: "files", status: "failed", scope: "project", tools: 0, error: "connection closed" },
];

async function slashMcp(agentName: string) {
  render(<App />);
  fireEvent.click(await side().findByText("Fix checkout"));
  const box = await screen.findByPlaceholderText(`Message ${agentName}`);
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
  events({ t: "ready" });
  fireEvent.change(box, { target: { value: "/mcp" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(commands()).toContainEqual({ c: "mcp" }));
  expect(commands().some((c) => c.c === "send")).toBe(false);
  return screen.findByRole("dialog", { name: "MCP servers" });
}

describe("/mcp in the chat", () => {
  it("closes on ⌘. from its buttons, as on Esc, without stopping the agent", async () => {
    serve("claude");
    let stops = 0;
    window.addEventListener("sheepy:stop", () => stops++);
    const card = await slashMcp("Claude");
    events({ t: "ready" }, { t: "mcp", servers: SERVERS });
    const reconnect = await within(card).findByRole("button", { name: "Reconnect github" });
    reconnect.focus();
    fireEvent.keyDown(reconnect, { key: ".", code: "Period", metaKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "MCP servers" })).toBeNull());
    expect(stops).toBe(0);
  });

  it("lists Claude Code's servers with their state, and reconnects one", async () => {
    serve("claude");
    const card = await slashMcp("Claude");
    expect(within(card).getByText(/Asking Claude Code/)).toBeTruthy();
    events({ t: "ready" }, { t: "mcp", servers: SERVERS });
    expect(await within(card).findByText("github")).toBeTruthy();
    expect(within(card).getByText("Connected · 12 tools · user")).toBeTruthy();
    expect(within(card).getByText("connection closed")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Reconnect files" }));
    await waitFor(() => expect(commands()).toContainEqual({ c: "mcp_reconnect", name: "files" }));
    expect(within(card).getByText("Reconnecting…")).toBeTruthy();
    events({ t: "ready" }, { t: "mcp", servers: SERVERS }, { t: "mcp", servers: [SERVERS[0], { ...SERVERS[1], status: "connected", tools: 3, error: null }] });
    expect(await within(card).findByText("Connected · 3 tools · project")).toBeTruthy();
    expect(within(card).queryByText("Reconnecting…")).toBeNull();
    fireEvent.click(within(card).getByText("Close"));
    expect(screen.queryByRole("dialog", { name: "MCP servers" })).toBeNull();
  });

  it("Codex: its servers reloaded all together", async () => {
    serve("codex");
    const card = await slashMcp("Codex");
    events({ t: "ready" }, { t: "mcp", servers: SERVERS });
    await within(card).findByText("github");
    expect(within(card).queryByRole("button", { name: /^Reconnect / })).toBeNull();
    fireEvent.click(within(card).getByText("Reload all"));
    await waitFor(() => expect(commands()).toContainEqual({ c: "mcp_reconnect", name: null }));
  });

  it("says why when the servers can't be read", async () => {
    serve("claude");
    const card = await slashMcp("Claude");
    events({ t: "ready" }, { t: "mcp", error: "not supported" });
    expect(await within(card).findByRole("alert")).toHaveProperty("textContent", "not supported");
  });
});

describe("/mcp, quickly", () => {
  it("Enter runs Sheepy's /mcp even when the agent lists longer commands starting the same", async () => {
    serve("claude");
    render(<App />);
    fireEvent.click(await side().findByText("Fix checkout"));
    const box = await screen.findByPlaceholderText("Message Claude");
    await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
    events({ t: "ready" }, { t: "commands", commands: [{ name: "mcp__github__review", help: "A server's prompt" }, { name: "compact", help: "" }] });
    fireEvent.change(box, { target: { value: "/mcp" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("dialog", { name: "MCP servers" })).toBeTruthy();
    expect(commands().some((c) => c.c === "send")).toBe(false);
  });

  it("shows the list the helper already read at once, and says it's refreshing", async () => {
    serve("claude");
    const card = await (async () => {
      render(<App />);
      fireEvent.click(await side().findByText("Fix checkout"));
      const box = await screen.findByPlaceholderText("Message Claude");
      await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
      events({ t: "ready" }, { t: "mcp", servers: SERVERS });
      fireEvent.change(box, { target: { value: "/mcp" } });
      fireEvent.keyDown(box, { key: "Enter" });
      return screen.findByRole("dialog", { name: "MCP servers" });
    })();
    expect(within(card).getByText("github")).toBeTruthy();
    expect(within(card).getByText("Refreshing…")).toBeTruthy();
    events({ t: "ready" }, { t: "mcp", servers: SERVERS }, { t: "mcp", servers: SERVERS });
    await waitFor(() => expect(within(card).queryByText("Refreshing…")).toBeNull());
  });
});

describe("/mcp on a session started before Sheepy had it", () => {
  it("says its helper is older, instead of asking forever", async () => {
    serve("claude");
    const card = await slashMcp("Claude");
    later({ t: "error", text: "unknown command 'mcp'" });
    expect((await within(card).findByRole("alert")).textContent).toMatch(/helper is older than this Sheepy/);
    expect(within(card).queryByText(/Asking Claude Code/)).toBeNull();
  });
});
