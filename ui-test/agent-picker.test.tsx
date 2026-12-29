// The Claude agent a new session runs as (`claude --agent`), picked in
// New session; and the agent a session runs as, in its row and header.
import { beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error type error without @types/node package (as in vite.config.ts)
import { readFileSync } from "node:fs";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import { NewSessionPalette } from "../src/components/NewSessionPalette";
import { forgetAgents } from "../src/components/AgentPicker";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { AGENTS_FRESH_MS } from "../src/lib/claudeAgents.js";

const AGENTS = {
  agents: [
    { name: "oncall", description: "Pages through alerts and says what broke", source: "project", plugin: null, path: "/srv/shop/.claude/agents/oncall.md" },
    { name: "reviewer", description: "Reviews a diff for bugs", source: "user", plugin: null, path: "/home/me/.claude/agents/reviewer.md" },
    { name: "writer", description: "Drafts release notes", source: "user", plugin: null, path: "/home/me/.claude/agents/writer.md" },
    { name: "demo:lint", description: "Lints the changed files", source: "plugin", plugin: "demo", path: "/home/me/.claude/plugins/demo/agents/lint.md" },
  ],
  skipped: [],
  partial: false,
};

function serve(answer: any = AGENTS) {
  handlers.list_dirs = ({ folder }: any) => ({ state: "dir", path: folder.replace("~", "/home/me").replace(/\/$/, ""), dirs: [] });
  handlers.claude_agents = () => (typeof answer === "function" ? answer() : answer);
  handlers.new_session = () => "devdesk/t9";
}

function open() {
  const onDone = vi.fn();
  const onStarted = vi.fn();
  render(
    <NewSessionPalette hosts={["devdesk"]} initial={{ machine: "devdesk", folder: "/srv/shop", group: "" }}
      folders={() => []} groups={() => []} onDone={onDone} onStarted={onStarted} />,
  );
  return { input: screen.getByLabelText("Folder") as HTMLInputElement, onDone, onStarted };
}

const trigger = () => screen.getByRole("button", { name: /^Claude agent: / });
// The one chosen, as the row says it ("none" for none).
const chosenName = () => trigger().getAttribute("aria-label")!.replace(/^Claude agent: /, "");
const picker = () => screen.getByRole("dialog", { name: "Claude agents" });
const search = () => screen.getByLabelText("Find an agent") as HTMLInputElement;
const key = (el: Element, k: string) => fireEvent.keyDown(el, { key: k });
// The list as it reads: headings and each row's name (✓ for the chosen one).
const rows = () => [...picker().querySelectorAll(".pop-heading, .agent-row")].map((el) =>
  el.classList.contains("pop-heading") ? `# ${el.textContent}` : `${el.querySelector(".agent-name")!.textContent}${el.classList.contains("chosen") ? " ✓" : ""}`);
const highlighted = () => picker().querySelector(".agent-row.on .agent-name")?.textContent;

beforeEach(() => { forgetAgents(); localStorage.clear(); });

describe("the Claude agent picker", () => {
  it("is a row of its own for Claude Code only, starting on none, saying how many agents there are", async () => {
    let answer!: (v: any) => void;
    serve(() => new Promise((r) => { answer = r; }));
    open();
    const value = () => trigger().querySelector(".agent-choice-value")!.textContent;
    expect(chosenName()).toBe("none");
    expect(trigger().querySelector(".agent-choice-label")!.textContent).toBe("Claude agent");
    expect(trigger().querySelector("svg")).toBeTruthy();
    expect(value()).toBe("Looking on devdesk…");
    // Asked once the folder's settled, for the host and folder.
    await waitFor(() => expect(callsOf("claude_agents")).toEqual([{ machine: "devdesk", folder: "/srv/shop" }]));
    answer(AGENTS);
    await waitFor(() => expect(value()).toBe("None · choose one of 4 agents on devdesk"));
    // Under the other choices, not among them; and ⌘J in the palette's foot.
    expect(trigger().closest(".new-session-options")).toBeNull();
    expect(trigger().closest(".new-session-agent")).toBeTruthy();
    // The palette at its usual width: nothing widens it for the agent.
    expect(document.querySelector(".new-session-palette")!.className).toBe("palette new-session-palette");
    expect(screen.queryByText("Run as")).toBeNull();
    expect(document.querySelector(".palette-foot")!.textContent).toContain("⌘J agent");
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
    expect(screen.queryByRole("button", { name: /^Claude agent: / })).toBeNull();
    expect(document.querySelector(".palette-foot")!.textContent).not.toContain("⌘J");
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
    expect(chosenName()).toBe("none");
  });

  it("says when there's one agent, none, or they can't be read, and is still there to open", async () => {
    let answer: any = { agents: [AGENTS.agents[0]], skipped: [], partial: false };
    serve(() => { if (answer instanceof Error) throw answer.message; return answer; });
    open();
    const value = () => trigger().querySelector(".agent-choice-value")!.textContent;
    await waitFor(() => expect(value()).toBe("None · choose the one agent on devdesk"));
    cleanup(); forgetAgents();
    answer = { agents: [], skipped: [], partial: false };
    open();
    await waitFor(() => expect(value()).toBe("No agents on devdesk"));
    fireEvent.click(trigger());
    expect(await within(picker()).findByText("No agents on devdesk for this folder")).toBeTruthy();
    cleanup(); forgetAgents();
    answer = new Error("devdesk is unreachable");
    open();
    await waitFor(() => expect(value()).toBe("None · couldn't read the agents on devdesk"));
    fireEvent.click(trigger());
    expect(await within(picker()).findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("names the agent chosen, with what it's for", async () => {
    serve();
    open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("oncall"));
    fireEvent.click(within(picker()).getByText("oncall"));
    expect(chosenName()).toBe("oncall");
    expect(trigger().querySelector(".agent-choice-value")!.textContent).toBe("oncall · Pages through alerts and says what broke");
    expect(trigger().classList.contains("chosen")).toBe(true);
  });

  it("opens with ⌘J anywhere in New session", async () => {
    serve();
    const { input } = open();
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.keyDown(input, { key: "j", metaKey: true });
    await waitFor(() => expect(rows()).toContain("writer"));
    expect(document.activeElement).toBe(search());
    key(search(), "Escape");
    expect(document.activeElement).toBe(trigger());
    // Tab reaches it too: it's a button like the selects.
    expect(trigger().tabIndex).not.toBe(-1);
  });

  it("says it's looking on the host, then lists yours, this project's and each plugin's", async () => {
    let answer!: (v: any) => void;
    serve(() => new Promise((r) => { answer = r; }));
    const { input } = open();
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.click(trigger());
    expect(await within(picker()).findByText("Looking on devdesk…")).toBeTruthy();
    expect(rows()).toEqual(["None ✓"]);
    expect(picker().querySelector('[role="listbox"]')!.getAttribute("aria-busy")).toBe("true");
    await waitFor(() => expect(callsOf("claude_agents")).toEqual([{ machine: "devdesk", folder: "/srv/shop" }]));
    answer(AGENTS);
    await waitFor(() => expect(rows()).toEqual([
      "None ✓",
      "# Yours", "reviewer", "writer",
      "# This project", "oncall",
      "# Plugin demo", "demo:lint",
    ]));
    expect(within(picker()).queryByText("Looking on devdesk…")).toBeNull();
    // Each row: its name and the first line of what it's for.
    expect(within(picker()).getByText("Pages through alerts and says what broke")).toBeTruthy();
    expect(within(picker()).getByText("— Claude Code on its own")).toBeTruthy();
    expect(document.activeElement).toBe(search());
  });

  it("narrows as you type, and says when nothing matches", async () => {
    serve();
    open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("reviewer"));
    fireEvent.change(search(), { target: { value: "rev" } });
    expect(rows()).toEqual(["# Yours", "reviewer"]);
    fireEvent.change(search(), { target: { value: "alerts" } });
    expect(rows()).toEqual(["# This project", "oncall"]);
    fireEvent.change(search(), { target: { value: "LINT" } });
    expect(rows()).toEqual(["# Plugin demo", "demo:lint"]);
    fireEvent.change(search(), { target: { value: "nothing like it" } });
    expect(rows()).toEqual([]);
    expect(within(picker()).getByText("No agent matches “nothing like it”")).toBeTruthy();
  });

  it("is driven by the keyboard: arrows, Enter to pick, Esc to leave it as it was", async () => {
    serve();
    const { onDone } = open();
    trigger().focus();
    key(trigger(), "ArrowDown");
    await waitFor(() => expect(rows()).toContain("writer"));
    expect(highlighted()).toBe("None");
    key(search(), "ArrowUp");
    expect(highlighted(), "not above the first").toBe("None");
    key(search(), "ArrowDown");
    key(search(), "ArrowDown");
    expect(highlighted()).toBe("writer");
    for (let i = 0; i < 9; i++) key(search(), "ArrowDown");
    expect(highlighted(), "not past the last").toBe("demo:lint");
    key(search(), "Enter");
    expect(screen.queryByRole("dialog", { name: "Claude agents" })).toBeNull();
    expect(chosenName()).toBe("demo:lint");
    expect(document.activeElement).toBe(trigger());
    // Opened again: on the one chosen, marked; Esc closes it without a change
    // and leaves New session open.
    fireEvent.click(trigger());
    await waitFor(() => expect(highlighted()).toBe("demo:lint"));
    expect(rows()).toContain("demo:lint ✓");
    expect(rows()).toContain("None");
    key(search(), "ArrowUp");
    key(search(), "Escape");
    expect(screen.queryByRole("dialog", { name: "Claude agents" })).toBeNull();
    expect(chosenName()).toBe("demo:lint");
    expect(document.activeElement).toBe(trigger());
    expect(onDone).not.toHaveBeenCalled();
    // And back to none: Default.
    fireEvent.click(trigger());
    await waitFor(() => expect(highlighted()).toBe("demo:lint"));
    fireEvent.click(within(picker()).getByText("None"));
    expect(chosenName()).toBe("none");
  });

  it("closes on a click elsewhere, and Tab leaves it", async () => {
    serve();
    open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("writer"));
    fireEvent.pointerDown(screen.getByLabelText("Folder"));
    expect(screen.queryByRole("dialog", { name: "Claude agents" })).toBeNull();
    fireEvent.click(trigger());
    await screen.findByRole("dialog", { name: "Claude agents" });
    fireEvent.pointerDown(within(picker()).getByText("writer"));
    expect(screen.getByRole("dialog", { name: "Claude agents" })).toBeTruthy();
    key(search(), "Tab");
    expect(screen.queryByRole("dialog", { name: "Claude agents" })).toBeNull();
    expect(chosenName()).toBe("none");
  });

  it("starts the session as the agent picked, and lists it first next time", async () => {
    serve();
    const { input, onStarted } = open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("oncall"));
    fireEvent.click(within(picker()).getByText("oncall"));
    input.focus();
    await screen.findByText("Start in /srv/shop");
    key(input, "Enter");
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ machine: "devdesk", folder: "/srv/shop", agent: "claude", agentName: "oncall" });
    expect(JSON.parse(localStorage.getItem("new.agents.recent")!)).toEqual(["oncall"]);
  });

  it("lists the ones chosen lately first, newest first, and only those still there", async () => {
    serve();
    localStorage.setItem("new.agents.recent", JSON.stringify(["demo:lint", "gone", "writer"]));
    open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toEqual([
      "None ✓",
      "# Recent", "demo:lint", "writer",
      "# Yours", "reviewer",
      "# This project", "oncall",
    ]));
  });

  it("starts without an agent for Default, and for Codex whatever was picked", async () => {
    serve();
    const { input, onStarted } = open();
    await screen.findByText("Start in /srv/shop");
    key(input, "Enter");
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
    expect(callsOf("new_session")[0].agentName).toBeNull();
    expect(localStorage.getItem("new.agents.recent")).toBeNull();
  });

  it("passes no agent to Codex even after one was picked", async () => {
    serve();
    handlers.codex_models = () => ({ models: [] });
    const { input, onStarted } = open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("writer"));
    fireEvent.click(within(picker()).getByText("writer"));
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
    await screen.findByText("Start in /srv/shop");
    key(input, "Enter");
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ agent: "codex", agentName: null });
    expect(localStorage.getItem("new.agents.recent")).toBeNull();
  });

  it("goes back to Default on another host, and asks that host for its own", async () => {
    serve();
    open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("writer"));
    fireEvent.click(within(picker()).getByText("writer"));
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "" } });
    expect(chosenName()).toBe("none");
    fireEvent.click(trigger());
    await waitFor(() => expect(callsOf("claude_agents").length).toBe(2));
    expect(callsOf("claude_agents")[1].machine).toBeNull();
    await waitFor(() => expect(rows()).toContain("writer"));
  });

  it("asks for the folder typed, and again on opening once a while has passed", async () => {
    serve();
    const now = vi.spyOn(Date, "now");
    let t = 1_000_000;
    now.mockImplementation(() => t);
    try {
      const { input } = open();
      fireEvent.click(trigger());
      await waitFor(() => expect(rows()).toContain("writer"));
      key(search(), "Escape");
      // Opened again at once: what was found, without asking again.
      fireEvent.click(trigger());
      expect(rows()).toContain("writer");
      expect(callsOf("claude_agents").length).toBe(1);
      key(search(), "Escape");
      // A while later: shown at once, and asked again (it may have changed).
      t += AGENTS_FRESH_MS + 1;
      handlers.claude_agents = () => ({ agents: [AGENTS.agents[1]], skipped: [], partial: false });
      fireEvent.click(trigger());
      expect(rows()).toContain("writer");
      expect(within(picker()).getByText("Checking devdesk again…")).toBeTruthy();
      await waitFor(() => expect(rows()).toEqual(["None ✓", "# Yours", "reviewer"]));
      expect(callsOf("claude_agents").length).toBe(2);
      key(search(), "Escape");
      // Another folder is another question.
      fireEvent.change(input, { target: { value: "/srv/blog/" } });
      fireEvent.click(trigger());
      await waitFor(() => expect(callsOf("claude_agents").length).toBe(3));
      expect(callsOf("claude_agents")[2]).toEqual({ machine: "devdesk", folder: "/srv/blog" });
    } finally {
      now.mockRestore();
    }
  });

  it("says plainly when there are none, and where Claude Code looks", async () => {
    serve({ agents: [], skipped: [], partial: false });
    open();
    fireEvent.click(trigger());
    expect(await screen.findByText("No agents on devdesk for this folder")).toBeTruthy();
    expect(within(picker()).getByText(/~\/\.claude\/agents, the project's \.claude\/agents and enabled plugins' agents/)).toBeTruthy();
    expect(rows()).toEqual(["None ✓"]);
  });

  it("says why it couldn't read them, and tries again when asked", async () => {
    let fail = true;
    serve(() => { if (fail) throw "python3 isn't installed there, so Sheepy can't read its agents"; return AGENTS; });
    open();
    fireEvent.click(trigger());
    expect(await screen.findByText("Couldn't read the agents on devdesk")).toBeTruthy();
    expect(within(picker()).getByText("python3 isn't installed there, so Sheepy can't read its agents")).toBeTruthy();
    expect(rows(), "Default can still be picked").toEqual(["None ✓"]);
    fail = false;
    fireEvent.click(within(picker()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(rows()).toContain("oncall"));
    expect(screen.queryByText("Couldn't read the agents on devdesk")).toBeNull();
  });

  it("keeps what it knew when asking again fails", async () => {
    serve();
    const now = vi.spyOn(Date, "now");
    let t = 5_000_000;
    now.mockImplementation(() => t);
    try {
      open();
      fireEvent.click(trigger());
      await waitFor(() => expect(rows()).toContain("writer"));
      key(search(), "Escape");
      t += AGENTS_FRESH_MS + 1;
      handlers.claude_agents = () => { throw "devdesk is unreachable"; };
      fireEvent.click(trigger());
      expect(await within(picker()).findByText("Couldn't check again: showing what was there before")).toBeTruthy();
      expect(rows()).toContain("writer");
    } finally {
      now.mockRestore();
    }
  });

  it("says when files were passed over, and when not every file was read", async () => {
    serve({ ...AGENTS, skipped: [{ path: "/srv/shop/.claude/agents/bad.md", why: "has no description" }, { path: "/home/me/.claude/agents/x.md", why: "has no name" }], partial: true });
    open();
    fireEvent.click(trigger());
    const passed = await screen.findByText("2 agent files passed over");
    expect(passed.getAttribute("title")).toBe("/srv/shop/.claude/agents/bad.md: has no description\n/home/me/.claude/agents/x.md: has no name");
    expect(within(picker()).getByText("Not every file was read (too many, or it took too long)")).toBeTruthy();
  });

  it("shows a start Claude Code refused for a missing agent, and stays open", async () => {
    serve();
    handlers.new_session = () => { throw "Claude Code has no agent ‘oncall’ on devdesk, so Sheepy didn't start the session without it. Put the agent back (or pick another for a new session) and try again."; };
    const { input, onDone } = open();
    fireEvent.click(trigger());
    await waitFor(() => expect(rows()).toContain("oncall"));
    fireEvent.click(within(picker()).getByText("oncall"));
    await screen.findByText("Start in /srv/shop");
    key(input, "Enter");
    expect(await screen.findByText(/Claude Code has no agent ‘oncall’ on devdesk/)).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
    expect(chosenName()).toBe("oncall");
    expect(localStorage.getItem("new.agents.recent")).toBeNull();
  });

  it("opens under its row, as wide, so the folders under it don't show beside it", async () => {
    serve();
    open();
    const rect = (left: number, top: number, width: number, height: number) =>
      () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
    (document.querySelector(".new-session-palette") as HTMLElement).getBoundingClientRect = rect(300, 70, 680, 360);
    trigger().getBoundingClientRect = rect(312, 190, 656, 32);
    const wide = vi.spyOn(window, "innerWidth", "get").mockReturnValue(1280);
    fireEvent.click(trigger());
    await waitFor(() => expect(picker().style.width).toBe("656px"));
    wide.mockRestore();
    expect([picker().style.left, picker().style.top]).toEqual(["312px", "228px"]);
    // Its own edge and shadow, so it stands off the palette in dark too.
    const css = readFileSync("src/styles.css", "utf8");
    expect(css).toMatch(/^\.agent-picker\.popover \{ position: fixed; right: auto; z-index: 60; border: 1px solid color-mix\(in srgb, var\(--fg\) 14%, transparent\); box-shadow: var\(--shadow\);/m);
  });

  it("is drawn in light and dark from the window's colours alone", async () => {
    serve();
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      const { unmount } = render(
        <NewSessionPalette hosts={[]} initial={{ machine: null, folder: "/srv/shop", group: "" }}
          folders={() => []} groups={() => []} onDone={() => {}} onStarted={() => {}} />,
      );
      fireEvent.click(trigger());
      await waitFor(() => expect(rows()).toContain("writer"));
      // A floating surface over the palette, like the window's other popovers.
      expect(picker().classList.contains("popover")).toBe(true);
      expect(picker().parentElement).toBe(document.body);
      expect(within(picker()).getByText("Reviews a diff for bugs")).toBeTruthy();
      unmount();
    }
    delete document.documentElement.dataset.theme;
    // Its rules use the theme's colours only (so light, dark and every theme
    // draw it), and it moves only as the palette does (reduced motion too).
    const css = readFileSync("src/styles.css", "utf8");
    const own = css.split("\n").filter((l: string) => /^\.(agent-|row-agent|new-session-options \.option)|^\.row\.on \.row-agent/.test(l));
    expect(own.length).toBeGreaterThan(15);
    for (const rule of own) expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsl/i);
    expect(own.join("\n")).toMatch(/animation: pop-in 0\.14s ease-out/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\n\s+\*, \*::before, \*::after \{ animation-duration: 0\.01ms !important;/);
  });
});

describe("the agent a session runs as", () => {
  const KEY = "6b133875abcd";
  function serveApp(agentName: string | null, agent: "claude" | "codex" = "claude") {
    const term = { address: "devdesk/t7", state: "live", agent: null, title: "", status: null,
      labels: { "sheepy.helper": KEY, "sheepy.agent": agent, "sheepy.title": "Fix checkout" },
      foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } };
    handlers.terminals = () => ({ terminals: [term] });
    handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.agent_states = () => [{ key: KEY, state: "idle", session: "s1", log: "/h/.claude/projects/-srv-shop/s1.jsonl", model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION, agent_name: agentName }];
    handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
    handlers.agent_command = () => null;
  }
  const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
  const one = async (selector: string) => waitFor(() => {
    const el = document.querySelector(selector) as HTMLElement;
    expect(el, selector).toBeTruthy();
    return el;
  });
  async function openChat(agent: "claude" | "codex" = "claude") {
    render(<App />);
    fireEvent.click(await side().findByText("Fix checkout"));
    const box = await screen.findByPlaceholderText(/^Message /);
    // Its conversation so far: one message.
    await waitFor(() => expect(callsOf("follow").some((f) => f.id === "session:devdesk/t7")).toBe(true));
    emit("log", { id: "session:devdesk/t7", first: true, from: 0, to: 1, lines: [{ at: 0, line: JSON.stringify(agent === "codex"
      ? { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix checkout" }] } }
      : { type: "user", message: { role: "user", content: "Fix checkout" } }) }] });
    await screen.findByText("Fix checkout", { selector: ".bubble *" });
    return box;
  }

  it("is a tinted pill with its icon in the chat's header, which opens the list to switch from", async () => {
    serveApp("oncall");
    handlers.claude_agents = () => AGENTS;
    await openChat();
    const pill = await one(".chat-head .agent-pill");
    expect(pill.textContent).toBe("oncall");
    expect(pill.title).toBe("Runs as Claude Code's oncall agent: switch to another");
    expect(pill.querySelector("svg")).toBeTruthy();
    fireEvent.click(pill);
    const list = await screen.findByRole("dialog", { name: "Switch to…" });
    await waitFor(() => expect(within(list).getByText("oncall").closest("button")!.className).toContain("chosen"));
    // Where it runs stays as it was beside it.
    expect((document.querySelector(".chat-head .chat-sub") as HTMLElement).textContent).toBe("devdesk · shop");
  });

  it("is a badge above the message box, which says who you're messaging, and atop the conversation", async () => {
    serveApp("oncall");
    const box = await openChat();
    expect((box as HTMLTextAreaElement).placeholder).toBe("Message oncall");
    const row = await one(".dock .badge-row");
    // As the header's pill: pressed, the list to switch to another.
    const on = within(row).getByTitle("Runs as Claude Code's oncall agent: switch to another");
    expect(on.tagName).toBe("BUTTON");
    expect(on.textContent).toBe("oncall");
    expect(on.querySelector("svg")).toBeTruthy();
    // Once: not on the box's edge as well.
    expect(document.querySelectorAll(".composer-wrap [title^='Runs as'], .dock [title^='Runs as']").length).toBe(1);
    const note = await one(".runs-as-note");
    expect(note.textContent).toBe("Running as Claude Code's oncall agent");
    // /status, typed, has it too.
    fireEvent.change(box, { target: { value: "/status" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    const card = await screen.findByRole("dialog", { name: "Session status" });
    expect(within(card).getByText("Runs as")).toBeTruthy();
  });

  it("isn't in its sidebar row: the row is as for any session", async () => {
    serveApp("demo:reviewer");
    await openChat();
    await one(".chat-head .agent-pill");
    const row = side().getByText("Fix checkout").closest(".row") as HTMLElement;
    expect(row.querySelector(".row-agent, .agent-pill, svg[aria-hidden] + .agent-pill-name")).toBeNull();
    expect(row.textContent).not.toContain("demo:reviewer");
  });

  it("isn't anywhere for a session on Claude Code's default, which looks as before", async () => {
    serveApp(null);
    const box = await openChat();
    expect((box as HTMLTextAreaElement).placeholder).toBe("Message Claude");
    for (const sel of [".agent-pill", ".runs-as-note", ".badge[title^='Runs as']"]) expect(document.querySelector(sel), sel).toBeNull();
    fireEvent.change(box, { target: { value: "/status" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    const card = await screen.findByRole("dialog", { name: "Session status" });
    expect(within(card).queryByText("Runs as")).toBeNull();
  });

  it("is never shown for Codex", async () => {
    serveApp("oncall", "codex");
    const box = await openChat("codex");
    expect((box as HTMLTextAreaElement).placeholder).toBe("Message Codex");
    for (const sel of [".agent-pill", ".runs-as-note", ".badge[title^='Runs as']"]) expect(document.querySelector(sel), sel).toBeNull();
  });

  it("reads in light and dark from the theme's colours, and has no sidebar rule", () => {
    const css = readFileSync("src/styles.css", "utf8");
    expect(css).not.toMatch(/row-agent/);
    const pills = css.split("\n").filter((l: string) => /^(\.agent-pill|\.runs-as-note|:root \{ --agent-)/.test(l));
    expect(pills.length).toBeGreaterThan(5);
    for (const rule of pills) expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsl/i);
  });
});
