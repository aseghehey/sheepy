// Kiro sessions: listed, read as a chat, started from the palette with the
// models Kiro offers, and run in Sheepy's chat through its helper.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { McpCard } from "../src/components/McpCard";
import { NewSessionPalette } from "../src/components/NewSessionPalette";
import { Palette } from "../src/components/Palette";
import { PickCard } from "../src/components/PickCard";
import { ModelMenu } from "../src/components/ModelMenu";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { NO_EFFORT } from "../src/lib/models.js";
import { handlers, emit, callsOf } from "./tauri";

const ID = "sess_0412402d-2239-43de-b2a4-2e360538da88";
const LOG = `/home/me/.kiro/sessions/0123456789abcdef/${ID}/messages.jsonl`;
const KEY = "6b133875abcd";
const kiroTerm = { address: "t2", state: "live", title: "kiro-cli", labels: {},
  foreground: { name: "kiro-cli", pid: 71, cwd: "/srv/api" }, status: { app: "kiro", state: "idle" } };
const helperTerm = { address: "t7", state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": KEY, "sheepy.agent": "kiro", "sheepy.title": "Brie Otter" }, foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } };
const lines = [
  { id: "m1", payload: { type: "user", content: "Add a health check" } }, { id: "m2", payload: { type: "turn_start", turnId: "T1" } },
  { id: "m3", payload: { type: "assistant", operationType: "Reasoning", content: "Where are the routes?" } },
  { id: "m4", payload: { type: "assistant", operationType: "Say", content: "Added /health to the router.", turnId: "T1" } },
  { id: "m5", payload: { type: "session_metadata", key: "contextUsage", value: { usagePercentage: 41.7 } } },
  { id: "m6", payload: { type: "turn_end", turnId: "T1", stopReason: "end_turn" } },
].map((l, i) => ({ at: i * 100, line: JSON.stringify(l) }));
const MODELS = { models: [{ slug: "auto", name: "Auto", efforts: [], effort: null }, { slug: "sonnet-x", name: "Sonnet X", efforts: ["low", "high"], effort: "high" }], default: "auto" };

function serve(terminal: any, log = LOG) {
  handlers.terminals = () => ({ terminals: [terminal] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => log;
  handlers.agent_models = () => MODELS;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
async function open(terminal: any, name: string, log = LOG, logLines = lines) {
  serve(terminal, log);
  render(<App />);
  fireEvent.click(await side().findByText(name, { selector: ".row .label" }));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === log)).toBe(true));
  emit("log", { id: `session:${terminal.address}`, first: true, lines: logLines, from: 0, to: 600 });
  expect(await screen.findByText("Added /health to the router.")).toBeTruthy();
}
async function openInChat(id = ID, log = LOG, logLines = lines) {
  handlers.agent_states = () => [{ key: KEY, state: "idle", session: id, log, title: "Brie Otter", model: "auto", version: HELPER_VERSION }];
  handlers.agent_events = () => `/home/me/.sheepy/agents/${KEY}/events.jsonl`;
  await open(helperTerm, "Brie Otter", log, logLines);
}
async function run(command: string) {
  const box = screen.getByPlaceholderText("Message Kiro");
  fireEvent.change(box, { target: { value: command } });
  fireEvent.keyDown(box, { key: "Enter" });
}
const told = () => callsOf("agent_command").map((c) => c.command);

describe("Kiro sessions", () => {
  it("are listed by their folder, and open as a chat read from Kiro's log", async () => {
    await open(kiroTerm, "api");
    expect(screen.getByText("Add a health check")).toBeTruthy();
    expect(screen.queryByText("Where are the routes?")).toBeNull();
    expect(screen.getByPlaceholderText("Message Kiro")).toBeTruthy();
    expect(screen.getByTitle(/Restart this session \(Kiro again/)).toBeTruthy();
    // Not Claude Code's: sub-agents' logs, a name typed as /rename.
    expect(callsOf("subagents")).toEqual([]);
    expect(document.querySelector(".chat-title.editable")).toBeNull();
  });

  it("fork through a turn, by its last message", async () => {
    await open(kiroTerm, "api");
    handlers.fork_session = () => "t9";
    fireEvent.click(screen.getByLabelText("Fork this session"));
    await waitFor(() => expect(callsOf("fork_session")[0]).toMatchObject({ address: "t2", log: LOG, at: "m6" }));
  });

  it("move to Sheepy's chat as Kiro's", async () => {
    await open(kiroTerm, "api");
    handlers.agent_from_terminal = () => "t7";
    fireEvent(window, new Event("sheepy:move-to-chat"));
    await waitFor(() => expect(callsOf("agent_from_terminal")[0]).toMatchObject({ address: "t2", pid: 71, agent: "kiro", session: ID }));
  });

  it("in Sheepy's chat are renamed, and given an effort, through Kiro's protocol", async () => {
    await openInChat();
    expect(screen.getByText("Open in terminal").closest("button")!.title).toContain("(Kiro's own screen)");
    fireEvent.doubleClick(document.querySelector(".chat-title.editable") as HTMLElement);
    const name = document.querySelector("input.rename") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Health check" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await waitFor(() => expect(told()).toEqual([{ c: "rename", name: "Health check" }]));
    await run("/effort high");
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "effort", effort: "high" }]));
    await run("/model sonnet-x");
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "model", model: "sonnet-x" }]));
  });

  it("say their status in Sheepy's chat, the context as a share", async () => {
    await openInChat();
    // The badge above the message box, from the share alone.
    expect(await screen.findByText("42% context")).toBeTruthy();
    await run("/status");
    const card = await screen.findByRole("dialog", { name: "Session status" });
    expect(within(card).getByText("42%")).toBeTruthy();
    expect(within(card).getByText("Kiro")).toBeTruthy();
  });
});

// A session of Kiro's v2 engine (kiro-cli 2's default): its log is
// ~/.kiro/sessions/cli/<id>.jsonl, a line for each message.
const V2 = "0b0e7a52-3f0c-4d0e-9f5e-2f6f0a4f6f10";
const V2_LOG = `/home/me/.kiro/sessions/cli/${V2}.jsonl`;
const v2Lines = [
  { version: "v1", kind: "Prompt", data: { message_id: "m1", content: [{ kind: "text", data: "Add a health check" }], meta: { timestamp: 1798000000 } } },
  { version: "v1", kind: "AssistantMessage", data: { message_id: "m2", content: [{ kind: "thinking", data: { text: "Where are the routes?" } }, { kind: "text", data: "Added /health to the router." }] } },
].map((l, i) => ({ at: i * 100, line: JSON.stringify(l) }));
const V2_FORKS = "Kiro's v2 engine can't fork a session: only a session of its v3 engine (kiro-cli chat --v3) can be forked.";
const V2_RENAMES = "Kiro's v2 engine can't rename a session: it names one itself.";

describe("Kiro sessions of its v2 engine", () => {
  it("open as a chat read from its log, and move to Sheepy's chat", async () => {
    await open(kiroTerm, "api", V2_LOG, v2Lines);
    expect(screen.getByText("Add a health check")).toBeTruthy();
    expect(screen.queryByText("Where are the routes?")).toBeNull();
    handlers.agent_from_terminal = () => "t7";
    fireEvent(window, new Event("sheepy:move-to-chat"));
    await waitFor(() => expect(callsOf("agent_from_terminal")[0]).toMatchObject({ address: "t2", pid: 71, agent: "kiro", session: V2 }));
  });

  it("can't be forked, and Fork says why rather than starting one", async () => {
    await open(kiroTerm, "api", V2_LOG, v2Lines);
    handlers.fork_session = () => "t9";
    const fork = screen.getByLabelText("Fork this session");
    expect(fork.getAttribute("aria-disabled")).toBe("true");
    expect(fork.title).toBe(V2_FORKS);
    fireEvent.click(fork);
    expect(await screen.findByText(V2_FORKS)).toBeTruthy();
    expect(screen.queryByLabelText("Fork")).toBeNull();
    expect(callsOf("fork_session")).toEqual([]);
  });

  it("in Sheepy's chat can't be renamed, its title saying why, but take a model and an effort", async () => {
    await openInChat(V2, V2_LOG, v2Lines);
    const title = document.querySelector(".chat-title") as HTMLElement;
    expect(title.classList.contains("editable")).toBe(false);
    expect(title.title).toBe(V2_RENAMES);
    fireEvent.doubleClick(title);
    expect(document.querySelector("input.rename")).toBeNull();
    await run("/effort high");
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "effort", effort: "high" }]));
    await run("/model sonnet-x");
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "model", model: "sonnet-x" }]));
  });
});

describe("a Kiro model without an effort setting", () => {
  // Its helper says which efforts its model takes now: [] for none.
  async function openWith(efforts: string[] | undefined) {
    handlers.agent_states = () => [{ key: KEY, state: "idle", session: ID, log: LOG, title: "Brie Otter", model: "auto", effort: null, efforts, version: HELPER_VERSION }];
    handlers.agent_events = () => `/home/me/.sheepy/agents/${KEY}/events.jsonl`;
    await open(helperTerm, "Brie Otter");
  }

  it("an effort typed for it opens the card, which says there's none, and nothing is sent", async () => {
    await openWith([]);
    await run("/effort high");
    const card = await screen.findByRole("dialog", { name: "Choose the effort" });
    expect(within(card).getByText(NO_EFFORT)).toBeTruthy();
    expect(within(card).queryAllByRole("button")).toEqual([]);
    expect(told().filter((c: any) => c.c === "effort")).toEqual([]);
  });

  it("the model card has no effort control for a model without one, nor words for it", async () => {
    await openWith([]);
    await run("/model");
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    expect(within(card).queryByRole("radiogroup", { name: "Effort" })).toBeNull();
    expect(within(card).queryByText(NO_EFFORT)).toBeNull();
    expect(within(card).queryByRole("button", { name: /Effort/ })).toBeNull();
  });

  it("a model with one: the efforts its session says are its segments, and one picked is sent", async () => {
    await openWith(["low", "xhigh"]);
    await run("/model");
    const card = await screen.findByRole("dialog", { name: "Choose the model" });
    const efforts = within(card).getByRole("radiogroup", { name: "Effort" });
    expect(within(efforts).getAllByRole("radio").map((b) => b.textContent)).toEqual(["low", "xhigh"]);
    fireEvent.click(within(efforts).getByRole("radio", { name: "xhigh" }));
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "effort", effort: "xhigh" }]));
    // The card stays, the new one checked.
    await waitFor(() => expect(within(efforts).getByRole("radio", { name: "xhigh" }).getAttribute("aria-checked")).toBe("true"));
  });

  it("an error from before the chat opened isn't told again as it opens; one while it's open is", async () => {
    await openWith([]);
    const id = `agent::${KEY}`;
    await waitFor(() => expect(callsOf("follow").some((f) => f.id === id)).toBe(true));
    emit("log", { id, first: true, from: 0, to: 3, lines: [{ t: "ready" }, { t: "error", text: "Kiro doesn't let its effort be changed here" }, { t: "status", state: "idle" }]
      .map((e, i) => ({ at: i, line: JSON.stringify(e) })) });
    await screen.findByRole("group", { name: "About this session" });
    expect(screen.queryByRole("alert")).toBeNull();
    emit("log", { id, first: false, from: 3, to: 4, lines: [{ at: 3, line: JSON.stringify({ t: "error", text: "Out of credits" }) }] });
    expect((await screen.findByRole("alert")).textContent).toBe("Out of credits");
  });

  it("an older helper, which says nothing of efforts: its no-effort error isn't one, and no effort is offered after it", async () => {
    await openWith(undefined);
    const id = `agent::${KEY}`;
    await waitFor(() => expect(callsOf("follow").some((f) => f.id === id)).toBe(true));
    await run("/effort high");
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "effort", effort: "high" }]));
    emit("log", { id, first: false, from: 0, to: 1, lines: [{ at: 0, line: JSON.stringify({ t: "error", text: "Kiro doesn't let its effort be changed here" }) }] });
    await run("/effort");
    const card = await screen.findByRole("dialog", { name: "Choose the effort" });
    expect(within(card).getByText(NO_EFFORT)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /^auto/ }).title).toContain(NO_EFFORT);
  });

  it("a helper that doesn't say: the efforts Kiro lists for the model, as before", async () => {
    await openWith(undefined);
    await run("/effort high");
    await waitFor(() => expect(told().slice(-1)).toEqual([{ c: "effort", effort: "high" }]));
  });
});

describe("starting a Kiro session", () => {
  const palette = (onStarted = vi.fn()) => {
    handlers.list_dirs = () => ({ state: "dir", path: "/home/me", dirs: [] });
    handlers.new_session = () => "t9";
    render(<NewSessionPalette hosts={[]} initial={{ machine: null, folder: "", group: "" }} folders={() => []} groups={() => []} onDone={() => {}} onStarted={onStarted} />);
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "kiro" } });
    return onStarted;
  };
  it("offers the models Kiro says it has, its default named, and keeps the choice as Kiro's", async () => {
    handlers.agent_models = () => MODELS;
    const onStarted = palette();
    expect(screen.getByRole("dialog", { name: "New Kiro session" })).toBeTruthy();
    const model = screen.getByLabelText("Model");
    expect(await within(model).findByText("Kiro's default (Auto)")).toBeTruthy();
    expect(callsOf("agent_models")).toEqual([{ machine: null, agent: "kiro" }]);
    fireEvent.change(model, { target: { value: "sonnet-x" } });
    const effort = screen.getByLabelText("Effort");
    expect(within(effort).getByText("Default (high)")).toBeTruthy();
    fireEvent.change(effort, { target: { value: "low" } });
    await screen.findByText("Start in ~");
    fireEvent.keyDown(screen.getByLabelText("Folder"), { key: "Enter" });
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ agent: "kiro", model: "sonnet-x", effort: "low" });
    expect([localStorage.getItem("new.kiro.model"), localStorage.getItem("new.kiro.effort"), localStorage.getItem("new.model")]).toEqual(["sonnet-x", "low", null]);
  });

  it("starts with Kiro's default when the chosen model isn't offered there any more", async () => {
    localStorage.setItem("new.kiro.model", "retired");
    handlers.agent_models = () => ({ models: null });
    const onStarted = palette();
    await within(screen.getByLabelText("Model")).findByText("Kiro's default");
    await screen.findByText("Start in ~");
    fireEvent.keyDown(screen.getByLabelText("Folder"), { key: "Enter" });
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ agent: "kiro", model: null, effort: null });
  });
});

describe("Kiro's choices and lists", () => {
  it("a model without efforts says so; models that can't be read say that", async () => {
    handlers.agent_models = () => MODELS;
    const props = { agent: "kiro" as const, onPick: async () => {}, onClose: () => {} };
    const { rerender } = render(<PickCard {...props} what="effort" machine="vps" current={{ model: "auto", effort: null }} />);
    expect(screen.getByText("Reading the models…")).toBeTruthy();
    expect(await screen.findByText(NO_EFFORT)).toBeTruthy();
    handlers.agent_models = () => { throw "kiro-cli isn't installed there"; };
    rerender(<PickCard {...props} what="model" machine="devdesk" current={{ model: null, effort: null }} />);
    expect(await screen.findByText("Its models couldn't be read.")).toBeTruthy();
  });

  it("an effort in its terminal goes in as typed, with no restart", async () => {
    handlers.agent_models = () => MODELS;
    handlers.send = () => null;
    render(<ModelMenu address="t2" machine="kiro-host" agent="kiro" status="idle" shown={{ model: "Sonnet X", effort: null, pending: false, id: "sonnet-x" }} onChanged={() => {}} />);
    await waitFor(() => expect(within(screen.getByLabelText("Effort")).getByText("low")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "low" } });
    await waitFor(() => expect(callsOf("send")[0]).toMatchObject({ address: "t2", text: "/effort low" }));
  });

  it("its MCP servers are listed, with nothing to reconnect", () => {
    render(<McpCard agent="kiro" servers={[{ name: "github", status: "connected", tools: 2 }]} error={null} onRefresh={() => {}} onReconnect={() => {}} onClose={() => {}} />);
    expect(screen.getByText("Connected · 2 tools")).toBeTruthy();
    expect(screen.queryByText(/Reconnect|Reload/)).toBeNull();
  });

  it("its finished conversations are in Archived, and resume as Kiro's", async () => {
    handlers.search = () => ({ sessions: [], total: 0 });
    handlers.saved_sessions = ({ agent }: any) => ({ sessions: agent === "kiro"
      ? [{ agent, session: ID, name: "Add a health check", project: "/srv/api", last_ts: Date.now() - 60000, file: LOG, live: null }] : [] });
    handlers.resume = () => "t9";
    render(<Palette open tab="archived" onClose={() => {}} machines={[null]} known={[]} terminals={[]} onOpen={() => {}} />);
    const row = (await screen.findByText("Add a health check")).closest(".result") as HTMLElement;
    expect(row.querySelector(".chip")!.textContent).toBe("Kiro");
    fireEvent.click(row.querySelector("button.link") as HTMLElement);
    await waitFor(() => expect(callsOf("resume")[0]).toMatchObject({ session: ID, project: "/srv/api", agent: "kiro" }));
  });

  it("those outside Sheepy say they're Kiro's", async () => {
    serve(kiroTerm);
    handlers.discover = () => ({ sessions: [{ agent: "kiro", pid: 900, ancestors: [1], cwd: "/srv/web", session: ID, log: LOG, title: "Tidy the menu", status: null, app: "tmux" }] });
    render(<App />);
    const row = (await side().findByText("Tidy the menu")).closest("button") as HTMLElement;
    expect(row.textContent).toContain("Kiro · tmux");
  });
});
