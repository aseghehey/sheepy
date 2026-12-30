// Switching a session to another of Claude Code's agents mid-conversation:
// a handoff (src-tauri/src/lib.rs `switch_to`), from its header pill,
// Choose an agent… or /agent; refused while it's busy (it switches once
// it's finished, if asked); the new session's chat shows the old one's
// messages above a divider. And what opens from the header closes with
// Escape and a press outside it, the topmost first (components/layers.ts).
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { StatusCard } from "../src/components/StatusCard";
import { Confirm } from "../src/components/Confirm";
import { openLayers } from "../src/components/layers";
import { handlers, callsOf, emit } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const AGENTS = {
  agents: [
    { name: "oncall", description: "Pages through alerts and says what broke", source: "project", plugin: null, path: "/srv/shop/.claude/agents/oncall.md" },
    { name: "reviewer", description: "Reviews a diff for bugs", source: "user", plugin: null, path: "/home/me/.claude/agents/reviewer.md" },
  ],
  skipped: [],
  partial: false,
};
const KEY = "6b133875abcd";
const NEW_KEY = "7c244986bcde";
const OLD = "00000000-0000-4000-8000-000000000019";
const NEW = "00000000-0000-4000-8000-000000000032";
const DIR = "/h/.claude/projects/-srv-shop";

const term = (address: string, key: string) => ({ address, state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": key, "sheepy.agent": "claude", "sheepy.title": "Fix checkout" },
  foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } });

function serve(agentName: string | null, state = "idle") {
  const now = { agentName, state };
  handlers.terminals = () => ({ terminals: [term("devhost/t7", KEY)] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.claude_agents = () => AGENTS;
  handlers.agent_states = () => [
    { key: KEY, state: now.state, session: OLD, log: `${DIR}/${OLD}.jsonl`, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION, agent_name: now.agentName },
    { key: NEW_KEY, state: "idle", session: NEW, log: `${DIR}/${NEW}.jsonl`, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION, agent_name: "oncall" },
  ];
  handlers.agent_events = ({ key }: any) => `/h/.sheepy/agents/${key}/events.jsonl`;
  handlers.agent_command = () => null;
  // The switch: a new session as the agent, the old one gone from the list.
  handlers.switch_agent = () => {
    handlers.terminals = () => ({ terminals: [term("devhost/t8", NEW_KEY)] });
    emit("terminals", { terminals: [term("devhost/t8", NEW_KEY)] });
    return "devhost/t8";
  };
  // The old conversation's log, read for what came before the handoff.
  handlers.page = ({ file }: any) => file === `${DIR}/${OLD}.jsonl`
    ? { from: 0, to: 300, lines: [
      { at: 0, line: JSON.stringify({ type: "user", sessionId: OLD, message: { role: "user", content: "Fix checkout" } }) },
      { at: 100, line: JSON.stringify({ type: "assistant", sessionId: OLD, message: { role: "assistant", content: [{ type: "text", text: "The retry was missing." }] } }) },
    ] }
    : { from: 0, to: 0, lines: [] };
  return now;
}

const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const one = async (selector: string) => waitFor(() => {
  const el = document.querySelector(selector) as HTMLElement;
  expect(el, selector).toBeTruthy();
  return el;
});
const say = (box: HTMLElement, text: string) => {
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Escape" });
  fireEvent.keyDown(box, { key: "Enter" });
};

async function openChat() {
  render(<App />);
  fireEvent.click(await side().findByText("Fix checkout"));
  const box = await one(".composer textarea");
  await waitFor(() => expect(callsOf("follow").some((f) => f.id === "session:devhost/t7")).toBe(true));
  emit("log", { id: "session:devhost/t7", first: true, from: 0, to: 1, lines: [{ at: 0, line: JSON.stringify({ type: "user", message: { role: "user", content: "Fix checkout" } }) }] });
  await screen.findByText("Fix checkout", { selector: ".bubble *" });
  return box as HTMLTextAreaElement;
}

const switchList = () => screen.getByRole("dialog", { name: "Switch to…" });
const agentRow = (name: string) => within(switchList()).getByText(name).closest("button") as HTMLElement;

describe("switching a session to another agent", () => {
  it("from its pill: the same list, titled Switch to…, with what it runs as checked", async () => {
    serve("reviewer");
    await openChat();
    const pill = await one(".chat-head .agent-pill");
    expect(pill.getAttribute("aria-label")).toBe("Runs as reviewer: switch to another agent");
    fireEvent.click(pill);
    const list = await screen.findByRole("dialog", { name: "Switch to…" });
    expect(within(list).getByText("Switch to…")).toBeTruthy();
    await waitFor(() => expect(within(list).getByText("oncall")).toBeTruthy());
    expect(agentRow("reviewer").className).toContain("chosen");
    expect(within(list).getByText("— Claude Code on its own")).toBeTruthy();
    expect(callsOf("claude_agents").slice(-1)[0]).toEqual({ machine: "devhost", folder: "/srv/shop" });
  });

  it("asks first, then starts the new one and opens it: its earlier messages above a divider, its pill and box the new agent's", async () => {
    serve("reviewer");
    await openChat();
    fireEvent.click(await one(".chat-head .agent-pill"));
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    fireEvent.click(agentRow("oncall"));
    const ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText("Switch to oncall?")).toBeTruthy();
    expect(within(ask).getByText("oncall starts a fresh conversation that's given this one so far; this one is kept (Archived).")).toBeTruthy();
    expect(callsOf("switch_agent")).toEqual([]);
    // Nothing is lost: the app's primary button, not the destructive one.
    expect(within(ask).getByText("Switch").className).toBe("primary");
    fireEvent.click(within(ask).getByText("Switch"));
    await waitFor(() => expect(callsOf("switch_agent")).toEqual([{ address: "devhost/t7", key: KEY, agentName: "oncall" }]));
    // The new session, in the same place: its log begins with the handoff.
    await waitFor(() => expect(callsOf("follow").some((f) => f.id === "session:devhost/t8")).toBe(true));
    const handoff = `<sheepy-handoff from="${OLD}" was="reviewer" to="oncall" end="300">\nYou're taking over…\n</sheepy-handoff>\nThat's the conversation so far.`;
    emit("log", { id: "session:devhost/t8", first: true, from: 0, to: 2, lines: [
      { at: 0, line: JSON.stringify({ type: "user", sessionId: NEW, message: { role: "user", content: handoff } }) },
      { at: 1, line: JSON.stringify({ type: "assistant", sessionId: NEW, message: { role: "assistant", content: [{ type: "text", text: "I have it." }] } }) },
    ] });
    const DIVIDER = { name: "Switched to oncall · earlier messages were passed on from reviewer" };
    await screen.findByRole("separator", DIVIDER);
    // The old conversation's own messages, read from its log, above it.
    await waitFor(() => expect(callsOf("page").some((p) => p.file === `${DIR}/${OLD}.jsonl` && p.to === 300)).toBe(true));
    const earlier = await screen.findByText("The retry was missing.");
    const divider = screen.getByRole("separator", DIVIDER);
    expect(earlier.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("I have it.").compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    // Nothing of the handoff shows as a message of the person's.
    expect(document.body.textContent).not.toContain("You're taking over");
    await waitFor(() => expect(document.querySelector(".chat-head .agent-pill")?.textContent).toBe("oncall"));
    expect((screen.getByPlaceholderText(/^Message /) as HTMLTextAreaElement).placeholder).toBe("Message oncall");
    expect(document.querySelector(".runs-as-note"), "the divider says it").toBeNull();
    expect(side().getAllByText("Fix checkout").length).toBe(1);
  });

  it("is refused while it works: nothing is switched unless asked to, then once it's finished", async () => {
    const now = serve("reviewer", "working");
    await openChat();
    fireEvent.click(await one(".chat-head .agent-pill"));
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    fireEvent.click(agentRow("oncall"));
    const ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText("Switch to oncall once it's finished?")).toBeTruthy();
    expect(within(ask).getByText(/^It's working, so it can't switch now: what it's doing would be cut off\. oncall starts a fresh conversation/)).toBeTruthy();
    fireEvent.click(within(ask).getByText("Cancel"));
    expect(callsOf("switch_agent")).toEqual([]);
    // Asked again, and to switch once it's finished.
    fireEvent.click(await one(".chat-head .agent-pill"));
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    fireEvent.click(agentRow("oncall"));
    const later = within(await screen.findByRole("alertdialog")).getByText("Switch when it's finished");
    expect(later.className).toBe("primary");
    fireEvent.click(later);
    expect(await screen.findByText(/Switches to oncall once it's finished\./)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 300));
    expect(callsOf("switch_agent")).toEqual([]);
    now.state = "idle";
    await waitFor(() => expect(callsOf("switch_agent")).toEqual([{ address: "devhost/t7", key: KEY, agentName: "oncall" }]), { timeout: 6000 });
  });

  it("waiting on a question, says so; and Don't switch takes back a switch asked for", async () => {
    const now = serve("reviewer", "waiting");
    await openChat();
    fireEvent.click(await one(".chat-head .agent-pill"));
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    fireEvent.click(agentRow("oncall"));
    const ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText(/^It's waiting on your answer, so it can't switch now\./)).toBeTruthy();
    fireEvent.click(within(ask).getByText("Switch when it's finished"));
    fireEvent.click(await screen.findByText("Don't switch"));
    now.state = "idle";
    await new Promise((r) => setTimeout(r, 3000));
    expect(callsOf("switch_agent")).toEqual([]);
  }, 10000);

  it("/agent: alone the list, with a name that one, none Claude Code on its own, a bad name said", async () => {
    serve("reviewer");
    const box = await openChat();
    say(box, "/agent");
    await screen.findByRole("dialog", { name: "Switch to…" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Switch to…" })).toBeNull();
    say(box, "/agent none");
    let ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText("Switch to Claude Code on its own?")).toBeTruthy();
    fireEvent.click(within(ask).getByText("Switch"));
    await waitFor(() => expect(callsOf("switch_agent")).toEqual([{ address: "devhost/t7", key: KEY, agentName: null }]));
  });

  it("/agent with a name it already runs as, or none an agent can have, says so and sends nothing", async () => {
    serve("reviewer");
    const box = await openChat();
    say(box, "/agent reviewer");
    expect(await screen.findByText("It runs as reviewer already.")).toBeTruthy();
    say(box, "/agent two words");
    expect(await screen.findByText("“two words” isn't an agent's name.")).toBeTruthy();
    say(box, "/agent oncall");
    expect(within(await screen.findByRole("alertdialog")).getByText("Switch to oncall?")).toBeTruthy();
    expect(callsOf("agent_command").filter((c) => String(c.command?.text ?? "").startsWith("/agent"))).toEqual([]);
  });

  it("for a session with no agent: Choose an agent…, with None checked", async () => {
    serve(null);
    await openChat();
    const choose = await screen.findByRole("button", { name: "Choose an agent…" });
    expect(document.querySelector(".chat-head .agent-pill")).toBeNull();
    fireEvent.click(choose);
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    expect(agentRow("None").className).toContain("chosen");
    fireEvent.click(agentRow("reviewer"));
    expect(within(await screen.findByRole("alertdialog")).getByText("Switch to reviewer?")).toBeTruthy();
  });

  it("a switch that fails says why, and the session stays as it was", async () => {
    serve("reviewer");
    handlers.switch_agent = () => { throw "Claude Code has no agent ‘oncall’ on devhost, so Sheepy didn't start the session without it. This session goes on as it was."; };
    await openChat();
    fireEvent.click(await one(".chat-head .agent-pill"));
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    fireEvent.click(agentRow("oncall"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByText("Switch"));
    expect(await screen.findByText(/This session goes on as it was\./)).toBeTruthy();
    expect(document.querySelector(".chat-head .agent-pill")?.textContent).toBe("reviewer");
  });
});

describe("what opens from the header closes with Escape and a press outside, the topmost first", () => {
  it("the Switch to… list: Escape wherever the focus is, back to the pill; a press outside; not one inside", async () => {
    serve("reviewer");
    const box = await openChat();
    const pill = await one(".chat-head .agent-pill");
    fireEvent.click(pill);
    await waitFor(() => expect(within(switchList()).getByText("oncall")).toBeTruthy());
    fireEvent.pointerDown(within(switchList()).getByText("oncall"));
    expect(switchList()).toBeTruthy();
    // Focus left on the pill (as a click there leaves it).
    pill.focus();
    fireEvent.keyDown(pill, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Switch to…" })).toBeNull();
    expect(document.activeElement).toBe(pill);
    fireEvent.click(pill);
    await screen.findByRole("dialog", { name: "Switch to…" });
    fireEvent.pointerDown(box);
    expect(screen.queryByRole("dialog", { name: "Switch to…" })).toBeNull();
    expect(openLayers()).toBe(0);
  });

  it("/status's card: Escape with the focus anywhere, a press outside; focus in, then back", async () => {
    serve("reviewer");
    const box = await openChat();
    box.focus();
    say(box, "/status");
    const card = await screen.findByRole("dialog", { name: "Session status" });
    expect(document.activeElement).toBe(within(card).getByText("Close"));
    fireEvent.pointerDown(within(card).getByText("Runs as"));
    expect(screen.getByRole("dialog", { name: "Session status" })).toBeTruthy();
    // The focus elsewhere: on the pill.
    const pill = await one(".chat-head .agent-pill");
    pill.focus();
    fireEvent.keyDown(pill, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Session status" })).toBeNull();
    box.focus();
    say(box, "/status");
    await screen.findByRole("dialog", { name: "Session status" });
    fireEvent.pointerDown(document.querySelector(".chat-head .chat-sub") as HTMLElement);
    expect(screen.queryByRole("dialog", { name: "Session status" })).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it("the card open, a press on the pill closes it and opens the list; one Escape closes only that", async () => {
    serve("reviewer");
    const box = await openChat();
    say(box, "/status");
    await screen.findByRole("dialog", { name: "Session status" });
    const pill = await one(".chat-head .agent-pill");
    fireEvent.pointerDown(pill);
    fireEvent.click(pill);
    expect(screen.queryByRole("dialog", { name: "Session status" })).toBeNull();
    await screen.findByRole("dialog", { name: "Switch to…" });
    expect(openLayers()).toBe(1);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Switch to…" })).toBeNull();
    expect(openLayers()).toBe(0);
  });

  it("a confirm over a card: Escape closes the confirm, then the card; a press on the backdrop only the confirm", () => {
    const closed: string[] = [];
    const ui = (confirm: boolean, card = true) => (
      <>
        {card && <StatusCard rows={[["Session", "Fix checkout"]]} onClose={() => closed.push("card")} />}
        <Confirm request={confirm ? { title: "Switch to oncall?", body: "…", action: "Switch", run: () => {} } : null} onClose={() => closed.push("confirm")} />
      </>
    );
    const { rerender } = render(ui(true));
    expect(openLayers()).toBe(2);
    // A confirm that doesn't say it's safe keeps the destructive style.
    expect(screen.getByText("Switch").className).toBe("danger");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closed).toEqual(["confirm"]);
    rerender(ui(false));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closed).toEqual(["confirm", "card"]);
    rerender(ui(true));
    fireEvent.pointerDown(document.querySelector(".palette-backdrop") as HTMLElement);
    expect(closed).toEqual(["confirm", "card", "confirm"]);
    rerender(ui(false, false));
    expect(openLayers()).toBe(0);
  });
});
