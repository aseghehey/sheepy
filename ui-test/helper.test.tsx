// Sessions Sheepy's helper runs through the agent's own protocol: their
// status, what they ask, sending, the model, and moving to a terminal.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

// The pages the window opened in the browser.
const opened = vi.hoisted(() => [] as string[]);
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: async (url: string) => { opened.push(url); }, revealItemInDir: async () => {} }));

const KEY = "6b133875abcd";
const LOG = "/h/.claude/projects/-srv-shop/s1.jsonl";
const helperTerm = { address: "devhost/t7", state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": KEY, "sheepy.agent": "claude", "sheepy.title": "Fix checkout", "sheepy.group": "Shop" },
  foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } };

function serve(state = "waiting") {
  handlers.terminals = () => ({ terminals: [helperTerm] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state, session: "s1", log: LOG, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
  handlers.agent_models = () => ({ models: [{ slug: "opus", name: "Opus", efforts: ["low", "high"], resolved: "claude-opus-5-5" }, { slug: "opus[1m]", name: "Opus (1M context)", efforts: ["low", "high"], resolved: "claude-opus-5-5" }, { slug: "sonnet", name: "Sonnet", efforts: ["low", "high"] }], default: "claude-opus-5-5" });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const events = (...es: any[]) => emit("log", { id: `agent:devhost:${KEY}`, first: true, from: 0, to: 10, lines: es.map((e, i) => ({ at: i, line: JSON.stringify(e) })) });

async function openIt() {
  render(<App />);
  fireEvent.click(await side().findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl` && f.plain === true)).toBe(true));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === LOG)).toBe(true));
}

describe("a session Sheepy's helper runs", () => {
  it("is listed by its name, waiting when its agent asks, its log read from the helper", async () => {
    serve("waiting");
    await openIt();
    await waitFor(() => expect(document.querySelector("aside.sidebar .row .dot-blocked")).toBeTruthy());
    expect(callsOf("locate")).toEqual([]);
    const sub = document.querySelector(".chat-head .chat-sub") as HTMLElement;
    expect(sub.textContent).toBe("devhost · shop");
    expect(sub.title).toBe("/srv/shop");
  });

  it("shows what the agent asks from its request, and answers through the helper", async () => {
    serve("waiting");
    await openIt();
    events({ t: "ready" }, { t: "ask", id: "r1", tool: "Bash", input: { command: "for f in ${a%%:*}; do echo; done", description: "Loop" }, suggestions: [{ type: "addRules" }] });
    expect(await screen.findByText("Run a command")).toBeTruthy();
    expect(document.querySelector("pre.ask-code")!.textContent).toBe("for f in ${a%%:*}; do echo; done");
    fireEvent.click(screen.getByText("Allow and don't ask again"));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]).toEqual({ machine: "devhost", key: KEY,
      command: { c: "answer", id: "r1", behavior: "allow", updatedPermissions: [{ type: "addRules" }] } }));
    events({ t: "ask", id: "r1", tool: "Bash", input: { command: "x" } }, { t: "asked", id: "r1" });
    await waitFor(() => expect(screen.queryByText("Run a command")).toBeNull());
  });

  it("answers Claude Code's question with the chosen option", async () => {
    serve("waiting");
    await openIt();
    events({ t: "ask", id: "r2", tool: "AskUserQuestion", input: { questions: [{ question: "Which size?", header: "Size", options: [{ label: "S", description: "Small" }, { label: "L" }] }] } });
    fireEvent.click(await screen.findByText("Small"));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toEqual({ c: "answer", id: "r2", behavior: "allow",
      updatedInput: { questions: [{ question: "Which size?", header: "Size", options: [{ label: "S", description: "Small" }, { label: "L" }] }], answers: { "Which size?": "S" } } }));
  });

  it("sends messages, stops, and changes the model through the helper, with the agent's own commands to suggest", async () => {
    serve("idle");
    await openIt();
    events({ t: "commands", commands: [{ name: "review-pr", help: "Review a pull request" }] });
    const box = await screen.findByPlaceholderText("Message Claude");
    fireEvent.change(box, { target: { value: "/rev" } });
    expect(await screen.findByText("/review-pr")).toBeTruthy();
    fireEvent.change(box, { target: { value: "Fix the tests" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toEqual({ c: "send", text: "Fix the tests" }));
    expect(callsOf("send")).toEqual([]);
    // No dropdowns in the header: /model shows the choices, /effort with a level sets it.
    expect(screen.queryByLabelText("Model")).toBeNull();
    const say = (text: string) => { fireEvent.change(box, { target: { value: text } }); fireEvent.keyDown(box, { key: "Escape" }); fireEvent.keyDown(box, { key: "Enter" }); };
    say("/model");
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    // Each model Claude Code lists a row: its name, the 1M one's detail beside it, the session's checked.
    const options = await waitFor(() => { const all = within(card).getAllByRole("option"); expect(all.length).toBe(3); return all; });
    expect(options.map((o) => [o.getAttribute("aria-label"), o.getAttribute("aria-selected")])).toEqual([["Opus", "true"], ["Opus, 1M context", "false"], ["Sonnet", "false"]]);
    fireEvent.click(within(card).getByRole("option", { name: "Sonnet" }));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toEqual({ c: "model", model: "sonnet" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose the model" })).toBeNull());
    say("/effort low");
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toEqual({ c: "send", text: "/effort low" }));
    say("/effort");
    expect(await screen.findByRole("dialog", { name: "Choose the effort" })).toBeTruthy();
  });

  it("answers the agent's screen-only commands itself: /status as a card, /config as Agent settings", async () => {
    serve("idle");
    await openIt();
    const box = await screen.findByPlaceholderText("Message Claude");
    fireEvent.change(box, { target: { value: "/status" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    const card = await screen.findByRole("dialog", { name: "Session status" });
    expect(within(card).getByText("s1")).toBeTruthy();
    expect(within(card).getByText("/srv/shop")).toBeTruthy();
    expect(within(card).getByText("devhost")).toBeTruthy();
    // ⌘. on its button closes it, as Esc does.
    const close = within(card).getByRole("button", { name: "Close" });
    close.focus();
    fireEvent.keyDown(close, { key: ".", code: "Period", metaKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Session status" })).toBeNull());
    let opened = 0;
    window.addEventListener("sheepy:agent-settings", () => opened++);
    fireEvent.change(box, { target: { value: "/config" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(opened).toBe(1);
    expect(callsOf("agent_command").filter((c) => c.command.c === "send")).toEqual([]);
  });

  it("opens in a terminal of its own, on the terminal's screen: the same conversation, folder and group", async () => {
    serve("idle");
    handlers.agent_to_terminal = () => "devhost/t8";
    await openIt();
    fireEvent.click(await screen.findByText("Open in terminal"));
    await waitFor(() => expect(callsOf("agent_to_terminal")[0]).toEqual({ address: "devhost/t7", key: KEY, agent: "claude", session: "s1", cwd: "/srv/shop", title: "Fix checkout", group: "Shop" }));
    await waitFor(() => expect(localStorage.getItem("view.term:devhost/t8")).toBe("1"));
  });
});

describe("a Codex session in the chat", () => {
  const codexTerm = { ...helperTerm, labels: { ...helperTerm.labels, "sheepy.agent": "codex" } };
  function serveCodex(state = "waiting") {
    serve(state);
    handlers.terminals = () => ({ terminals: [codexTerm] });
    handlers.agent_models = () => ({ models: [] });
  }

  it("answers Codex's question by its id, a secret one hidden as it's typed", async () => {
    serveCodex();
    await openIt();
    events({ t: "ask", id: 9, tool: "AskUserQuestion", kind: "item/tool/requestUserInput", input: { questions: [
      { id: "size", header: "Size", question: "Which size?", options: [{ label: "S", description: "Small" }] },
      { id: "token", header: "Token", question: "Your token?", options: null, isSecret: true },
    ] } });
    fireEvent.click(await screen.findByText("Small"));
    const secret = screen.getByPlaceholderText("Your answer") as HTMLInputElement;
    expect(secret.type).toBe("password");
    fireEvent.change(secret, { target: { value: "abc" } });
    fireEvent.click(screen.getByText("Send the answers"));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0].command).toEqual({ c: "answer", id: 9, behavior: "allow",
      result: { answers: { size: { answers: ["S"] }, token: { answers: ["abc"] } } } }));
  });

  it("shows the files a change touches, and allows it for the session", async () => {
    serveCodex();
    await openIt();
    events({ t: "ask", id: 4, tool: "Edit", kind: "item/fileChange/requestApproval", input: { files: ["src/a.rs", "src/b.rs"], reason: "Fix the parser" } });
    expect(await screen.findByText("Change files")).toBeTruthy();
    expect(document.querySelector("pre.ask-code")!.textContent).toBe("src/a.rs\nsrc/b.rs");
    expect(screen.getByText("Fix the parser")).toBeTruthy();
    fireEvent.click(screen.getByText("Allow for this session"));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0].command).toEqual({ c: "answer", id: 4, behavior: "allow", decision: "acceptForSession" }));
  });

  it("opens an MCP server's sign-in page when the person allows it, and only then accepts", async () => {
    serve("waiting");
    await openIt();
    opened.length = 0;
    const url = "https://sign-in.example/connect?client=sheepy";
    events({ t: "ask", id: 0, tool: "Question", kind: "mcpServer/elicitation/request",
      input: { threadId: "th1", turnId: null, serverName: "chat-tools", mode: "url", message: "Connect your account to use its tools.", url, elicitationId: "e1" } });
    expect(await screen.findByText("chat-tools is asking")).toBeTruthy();
    // The page, whole, before anything opens it.
    expect(document.querySelector(".ask-page")!.textContent).toBe(url);
    expect(screen.queryByText("Allow for this session")).toBeNull();
    fireEvent.click(screen.getByText("Open the page"));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toEqual({ c: "answer", id: 0, behavior: "allow", result: { action: "accept", content: {} } }));
    expect(opened).toEqual([url]);
    // A form, or a page that isn't on the web, opens nothing: a plain Allow.
    opened.length = 0;
    events({ t: "asked", id: 0 }, { t: "ask", id: 1, tool: "Question", kind: "mcpServer/elicitation/request",
      input: { serverName: "chat-tools", mode: "url", message: "Run this.", url: "file:///etc/passwd" } });
    await waitFor(() => expect(document.querySelector(".ask-page")).toBeNull());
    expect(await screen.findByText("Allow")).toBeTruthy();
    fireEvent.click(screen.getByText("Allow"));
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toMatchObject({ c: "answer", id: 1, behavior: "allow" }));
    expect(opened).toEqual([]);
  });

  it("suggests only the commands that work in the chat", async () => {
    serveCodex("idle");
    await openIt();
    const box = await screen.findByPlaceholderText("Message Codex");
    fireEvent.change(box, { target: { value: "/" } });
    const names = [...document.querySelectorAll(".slash-menu .menu-label")].map((e) => e.textContent);
    expect(names, "by group: the session's, then the context's").toEqual(["/model", "/effort", "/status", "/config", "/mcp", "/help", "/compact"]);
  });

  it("lists what its helper has queued, a /compact too, until it starts", async () => {
    serveCodex("working");
    await openIt();
    emit("log", { id: "session:devhost/t7", first: true, from: 0, to: 1, lines: [{ at: 0, line: JSON.stringify(
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix checkout" }] } }) }] });
    expect(await screen.findByText("Fix checkout", { selector: ".bubble *" })).toBeTruthy();
    events({ t: "queue", texts: ["Add the tests"] }, { t: "queue", texts: ["Add the tests", "/compact"] });
    const bubbles = () => [...document.querySelectorAll(".bubble.queued")].map((b) => b.textContent);
    await waitFor(() => expect(bubbles()).toEqual(["Add the tests◷ Queued · sends when Codex is ready", "/compact◷ Queued · runs when Codex is ready"]));
    events({ t: "queue", texts: [] });
    await waitFor(() => expect(screen.queryByText(/^◷ Queued/)).toBeNull());
  });

  // The helper's queue is exactly what it hasn't sent Codex yet, so all of it shows.
  const said = (text: string) => emit("log", { id: "session:devhost/t7", first: true, from: 0, to: 1, lines: [{ at: 0, line: JSON.stringify(
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }) }] });
  const queuedBubbles = () => [...document.querySelectorAll(".bubble.queued")].map((b) => b.textContent);
  const sends = (text: string) => `${text}◷ Queued · sends when Codex is ready`;
  it.each([
    ["a text the person sent before", "continue", ["continue"]],
    ["the same command twice", "Fix checkout", ["/compact", "/compact"]],
    ["a text a recent message holds", "please run the tests again now", ["run the tests"]],
  ])("lists what its helper has queued as it is: %s", async (_, before, queued) => {
    serveCodex("working");
    await openIt();
    said(before);
    expect(await screen.findByText(before, { selector: ".bubble *" })).toBeTruthy();
    events({ t: "queue", texts: queued });
    await waitFor(() => expect(queuedBubbles()).toEqual(queued.map((q) => q.startsWith("/") ? `${q}◷ Queued · runs when Codex is ready` : sends(q))));
  });

  // Sent again from here, "continue" is in the conversation already, so the
  // window's own list hides it; the helper's queue shows it, once.
  it("shows a message sent from here again once its helper lists it, once", async () => {
    serveCodex("working");
    await openIt();
    said("continue");
    expect(await screen.findByText("continue", { selector: ".bubble *" })).toBeTruthy();
    const box = await screen.findByPlaceholderText("Message Codex (it's queued until Codex is ready)");
    fireEvent.change(box, { target: { value: "continue" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("agent_command").slice(-1)[0]!.command).toEqual({ c: "send", text: "continue" }));
    events({ t: "queue", texts: ["continue"] });
    await waitFor(() => expect(queuedBubbles()).toEqual([sends("continue")]));
  });
});

describe("a conversation's reading errors", () => {
  it("read as words, and go once reading works again, with nothing new to show", async () => {
    serve("idle");
    await openIt();
    emit("log", { id: "session:devhost/t7", first: true, from: 0, to: 0, lines: [] });
    emit("log", { id: "session:devhost/t7", error: '{"error":{"hint":"check, then retry","kind":"unavailable","message":"lost the line to devhost during the call"}}' });
    expect(await screen.findByText("Lost the line to devhost during the call (check, then retry).")).toBeTruthy();
    expect(screen.queryByText(/"kind"/)).toBeNull();
    emit("log", { id: "session:devhost/t7", ok: true });
    await waitFor(() => expect(screen.queryByText(/Lost the line to devhost/)).toBeNull());
  });
});

describe("keeping helpers current", () => {
  it("clears ended helpers' folders once, and moves an idle session on an older helper to this one", async () => {
    serve("idle");
    handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: LOG, version: 1, title: "Fix checkout", turns: 0 }];
    handlers.agent_clean = () => [];
    handlers.agent_restart = () => "devhost/t8";
    render(<App />);
    await waitFor(() => expect(callsOf("agent_clean")).toEqual([{ machine: "devhost", running: [KEY] }]));
    await waitFor(() => expect(callsOf("agent_restart")).toEqual([{ address: "devhost/t7", key: KEY, agent: "claude", session: "s1", cwd: "/srv/shop", title: "Fix checkout", group: "Shop" }]));
  });

  it("leaves an older helper that has had a turn where it is: it can't say whether work still runs in the background", async () => {
    serve("idle");
    handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: LOG, version: 1, title: "Fix checkout", turns: 2 }];
    handlers.agent_clean = () => [];
    handlers.agent_restart = () => "devhost/t8";
    render(<App />);
    // Its state has been read and the helpers checked (the same render cleans their folders).
    await waitFor(() => expect(callsOf("agent_clean")).toEqual([{ machine: "devhost", running: [KEY] }]));
    expect(await side().findByText("Fix checkout")).toBeTruthy();
    expect(callsOf("agent_restart")).toEqual([]);
  });
});

describe("a session in a terminal", () => {
  it("moves to Sheepy's chat: the agent there stops, its conversation goes on through a helper", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
      foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.locate = () => "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
    handlers.agent_from_terminal = () => "t9";
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    // Not a button beside Chat | Terminal: a command in ⌘K.
    await waitFor(() => expect(callsOf("locate").length).toBeGreaterThan(0));
    expect(screen.queryByText("Chat here")).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(await screen.findByText("Move this session to Sheepy's chat"));
    await waitFor(() => expect(callsOf("agent_from_terminal")[0]).toEqual({ address: "t1", pid: 7, agent: "claude",
      session: "00000000-0000-4000-8000-000000000019", cwd: "/srv/api", title: "Tune cache", group: null }));
  });

  it("asked to move to a terminal, says it's in its terminal already", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
      foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.locate = () => "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("locate").length).toBeGreaterThan(0));
    window.dispatchEvent(new Event("sheepy:move-to-terminal"));
    expect(await screen.findByText(/already in its terminal/)).toBeTruthy();
    expect(callsOf("agent_to_terminal")).toEqual([]);
  });
});
