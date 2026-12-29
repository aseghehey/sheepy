// A busy agent in the chat, from what its helper says it's doing (the
// `doing` event, lib/doing.js): the step it's on with its clock, its
// background tasks, how full its context is, why a message sent meanwhile
// waits with Send now, and Stop once it may be stuck.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const KEY = "6b133875abcd";
const LOG = "/h/.claude/projects/-srv-shop/s1.jsonl";
const term = (agent: string) => ({ address: "devdesk/t7", state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": KEY, "sheepy.agent": agent, "sheepy.title": "Fix checkout", "sheepy.group": "Shop" },
  foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } });

function serve(agent = "claude", state = "working") {
  handlers.terminals = () => ({ terminals: [term(agent)] });
  handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.codex_models = () => ({ models: [] });
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state, session: "s1", log: LOG, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
// Each call is the whole of the events file so far (first: true).
const events = (...es: any[]) => emit("log", { id: `agent:devdesk:${KEY}`, first: true, from: 0, to: 10, lines: es.map((e, i) => ({ at: i, line: JSON.stringify(e) })) });
const doing = (more: any = {}) => ({ t: "doing", heard: Date.now(), steps: [], tasks: [], context: null, ...more });
const step = (tool: string, what: string, ago: number) => ({ id: `u-${what}`, tool, what, since: Date.now() - ago, now: null });
const lastCommand = () => callsOf("agent_command").slice(-1)[0]?.command;
const badge = (label: RegExp | string) => screen.findByText(label, { selector: ".badge-label" });

async function openIt() {
  render(<App />);
  fireEvent.click(await side().findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
  // Its conversation, read (empty so far), so the messages waiting show under it.
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === LOG)).toBe(true));
  emit("log", { id: "session:devdesk/t7", first: true, from: 0, to: 0, lines: [] });
}

async function sendWhileBusy(agent = "Claude") {
  const box = await screen.findByPlaceholderText(new RegExp(`^Message ${agent}`));
  fireEvent.change(box, { target: { value: "Also fix the README" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(lastCommand()).toEqual({ c: "send", text: "Also fix the README" }));
}

describe("a busy agent, as its helper says", () => {
  it("shows the step it's on and how long it has run, ticking, with the others beside it", async () => {
    serve();
    await openIt();
    events(doing({ steps: [step("Bash", "Run the tests", 65_000), step("Read", "/srv/shop/src/parse.js", 3000)] }));
    const label = await badge(/^Reading parse\.js \+1 · \ds$/);
    const b = label.closest(".badge") as HTMLElement;
    expect(b.classList.contains("busy")).toBe(true);
    expect(b.title).toMatch(/^Claude is running:\nRun the tests: 1:0\d\nReading parse\.js: \ds$/);
    const before = label.textContent;
    await waitFor(() => expect(label.textContent).not.toBe(before), { timeout: 2500 });
  });

  it("lists its background tasks: how many run, and a popover with each one's state, closed with Escape", async () => {
    serve();
    await openIt();
    const now = Date.now();
    events(doing({ tasks: [
      { id: "b1", kind: "command", what: "Checking typecheck and test results", state: "running", since: now - 5000, ended: null, now: null },
      { id: "a1", kind: "agent", what: "Inspecting release-workflow.test.js failure", state: "running", since: now - 9000, ended: null, now: "Running node --test" },
      { id: "b2", kind: "command", what: "Build", state: "done", since: now - 60_000, ended: now - 20_000, now: null },
    ] }));
    const label = await badge("2 in background");
    const button = label.closest("button") as HTMLButtonElement;
    expect(button.title).toMatch(/^Checking typecheck and test results: running \ds\nInspecting release-workflow\.test\.js failure: running \ds\nBuild: done in 40s$/);
    fireEvent.click(button);
    const card = await screen.findByRole("dialog", { name: "Background tasks" });
    const rows = [...card.querySelectorAll(".status-row")].map((r) => [r.querySelector("dt")!.textContent, r.querySelector("dd")!.textContent]);
    expect(rows.map(([what]) => what)).toEqual(["Checking typecheck and test results", "Inspecting release-workflow.test.js failure · sub-agent", "Build"]);
    expect(rows.map(([, state]) => state?.replace(/^running \d+s$/, "running Ns"))).toEqual(["running Ns", "running Ns", "done in 40s"]);
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Background tasks" })).toBeNull());
  });

  it("shows how full its context is, in Claude Code's numbers; danger where it compacts", async () => {
    serve("claude", "idle");
    await openIt();
    events(doing({ context: { used: 19391, max: 400000, threshold: 367000 } }));
    const label = await badge("5% context");
    expect((label.closest(".badge") as HTMLElement).title).toBe("19,391 of 400,000 tokens of context used (5%)\nClaude compacts the conversation at 367,000 (92%)");
    events(doing({ context: { used: 367000, max: 400000, threshold: 367000 } }));
    expect((await badge("92% context")).closest(".badge")!.getAttribute("style")).toMatch(/--badge-danger-fg/);
  });

  it("says why a message waits for Claude, and Send now stops the step so Claude reads it at once", async () => {
    serve();
    await openIt();
    events(doing({ steps: [step("Bash", "Run the tests", 65_000)] }));
    await badge(/^Run the tests · /);
    await sendWhileBusy();
    const why = await screen.findByText(/^Claude is busy running “Run the tests” \(1:0\d\); your message goes in when that step ends\.$/);
    const now = within(why.closest(".waiting-why") as HTMLElement).getByText("Send now");
    expect(now.title).toBe("Send now: stop “Run the tests” so Claude reads your message at once");
    fireEvent.click(now);
    await waitFor(() => expect(lastCommand()).toEqual({ c: "interrupt" }));
  });

  it("while Claude thinks, between steps: it goes in at the next one, nothing to press", async () => {
    serve();
    await openIt();
    events(doing());
    await badge("Working…");
    await sendWhileBusy();
    const why = await screen.findByText("Claude is busy; your message goes in at its next step.");
    expect(within(why.closest(".waiting-why") as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("Codex: Send now steers what its helper holds into the turn; with no turn, the helper's word", async () => {
    serve("codex");
    await openIt();
    const busy = doing({ steps: [step("Bash", "npm test", 8000)] });
    events(busy, { t: "queue", texts: ["Also fix the README"] });
    const why = await screen.findByText(/^Codex is busy running “npm test” \(\ds\); your message goes when its turn ends\.$/);
    fireEvent.click(within(why.closest(".waiting-why") as HTMLElement).getByText("Send now"));
    await waitFor(() => expect(lastCommand()).toEqual({ c: "steer" }));
    events(busy, { t: "queue", texts: ["Also fix the README"] }, { t: "notice", from: "helper", text: "Codex isn't running a turn your messages can go into: they go when it's ready" });
    expect(await screen.findByText("Codex isn't running a turn your messages can go into: they go when it's ready")).toBeTruthy();
  });

  it("once it's quieter than it would be while working: says it may be stuck, and Stop stops it", async () => {
    serve();
    await openIt();
    // Claude Code beats every 30 s while Bash runs; three missed and more.
    events(doing({ heard: Date.now() - 100_000, steps: [step("Bash", "Run the tests", 200_000)] }));
    const label = await badge(/^May be stuck · quiet 1:4\d$/);
    fireEvent.click(label.closest("button") as HTMLButtonElement);
    await waitFor(() => expect(lastCommand()).toEqual({ c: "interrupt" }));
    await sendWhileBusy();
    const why = await screen.findByText(/^Claude has said nothing for 1:4\d: it may be stuck\. Your message goes when it's ready, or stop it\.$/);
    fireEvent.click(within(why.closest(".waiting-why") as HTMLElement).getByText("Stop"));
    await waitFor(() => expect(callsOf("agent_command").filter((c) => c.command.c === "interrupt").length).toBe(2));
  });
});
