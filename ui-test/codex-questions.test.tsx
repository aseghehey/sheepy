// Every question Codex asks is a card: its own questions (in Sheepy's chat,
// and in a session running in its terminal, where Codex folds them away
// until Shift+Left), an MCP server's form, and a request Sheepy doesn't know.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { repliesOf } from "../src/lib/agents/codex/questions.js";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: async () => {}, revealItemInDir: async () => {} }));

const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const idOf = (item: string, place: number) => JSON.stringify(["request_user_input_async", item, place]);

// ---- in Sheepy's chat (a helper)

const KEY = "6b133875abcd";
const LOG = "/h/.codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00-11111111-2222-4333-8444-555555555555.jsonl";
function serveChat() {
  handlers.terminals = () => ({ terminals: [{ address: "devhost/t7", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": KEY, "sheepy.agent": "codex", "sheepy.title": "Tidy router", "sheepy.group": "Shop" },
    foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } }] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.agent_models = () => ({ models: [] });
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state: "waiting", session: "s1", log: LOG, model: "gpt-5.5", effort: "high", version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.agent_command = () => null;
}
const events = (...es: any[]) => emit("log", { id: `agent:devhost:${KEY}`, first: true, from: 0, to: 10, lines: es.map((e, i) => ({ at: i, line: JSON.stringify(e) })) });
async function openChat() {
  serveChat();
  render(<App />);
  fireEvent.click(await side().findByText("Tidy router"));
  await waitFor(() => expect(callsOf("follow").some((f) => f.file === `/h/.sheepy/agents/${KEY}/events.jsonl`)).toBe(true));
}
const lastAnswer = () => callsOf("agent_command").slice(-1)[0]?.command;

describe("Codex's questions in Sheepy's chat", () => {
  it("its own: a card with its options and room for the person's words, answered by each question's id", async () => {
    await openChat();
    events({ t: "ask", id: "request_user_input_async:call_1", tool: "AskUserQuestion", kind: "request_user_input_async", input: { questions: [
      { id: idOf("call_1", 0), header: "", question: "Which way?", options: [{ label: "Left", description: "" }, { label: "Right", description: "" }] },
      { id: idOf("call_1", 1), header: "", question: "How far?", options: null },
    ] } });
    expect(await screen.findByText("Codex is asking")).toBeTruthy();
    fireEvent.click(screen.getByText("Right"));
    fireEvent.change(screen.getByPlaceholderText("Your answer"), { target: { value: "Two blocks" } });
    fireEvent.click(screen.getByText("Send the answers"));
    await waitFor(() => expect(lastAnswer()).toEqual({ c: "answer", id: "request_user_input_async:call_1", behavior: "allow",
      result: { answers: { [idOf("call_1", 0)]: { answers: ["Right"] }, [idOf("call_1", 1)]: { answers: ["Two blocks"] } } } }));
  });

  it("one Sheepy doesn't know: its raw request, to decline or to take to a terminal", async () => {
    await openChat();
    handlers.agent_to_terminal = () => "devhost/t8";
    events({ t: "ask", id: 73, tool: "item/plan/requestApproval", kind: "item/plan/requestApproval", plain: true, unknown: true,
      input: { threadId: "th", turnId: "T1", plan: "1. Ship it" }, reason: "Approve the plan?" });
    expect(await screen.findByText("item/plan/requestApproval")).toBeTruthy();
    expect(document.querySelector("pre.ask-code")!.textContent).toContain('"plan": "1. Ship it"');
    expect(screen.queryByText("Allow")).toBeNull();
    fireEvent.click(screen.getByText("Decline"));
    await waitFor(() => expect(lastAnswer()).toEqual({ c: "answer", id: 73, behavior: "deny", decision: "decline" }));
    // Another, answered in Codex's own screen.
    events({ t: "asked", id: 73 }, { t: "ask", id: 74, tool: "item/plan/requestApproval", kind: "item/plan/requestApproval", plain: true, unknown: true, input: {} });
    await waitFor(() => expect(screen.queryByText(/"plan"/)).toBeNull());
    fireEvent.click(within(document.querySelector(".question") as HTMLElement).getByText("Open in terminal"));
    await waitFor(() => expect(callsOf("agent_to_terminal").length).toBe(1));
  });

  it("an MCP server's form: each field a question, sent in its own type", async () => {
    await openChat();
    events({ t: "ask", id: 92, tool: "Question", kind: "mcpServer/elicitation/request", input: { serverName: "tracker", mode: "form", message: "Who owns it?",
      requestedSchema: { type: "object", required: ["team"], properties: { team: { type: "string", title: "Team", enum: ["pay", "ship"], enumNames: ["Payments", "Shipping"] }, count: { type: "integer", title: "How many" } } } } });
    expect(await screen.findByText("tracker is asking: Who owns it?")).toBeTruthy();
    fireEvent.click(screen.getByText("Shipping"));
    fireEvent.change(screen.getByPlaceholderText("Your answer"), { target: { value: "3" } });
    fireEvent.click(screen.getByText("Send the answers"));
    await waitFor(() => expect(lastAnswer()).toEqual({ c: "answer", id: 92, behavior: "allow", result: { action: "accept", content: { team: "ship", count: 3 } } }));
  });

  it("an MCP server's form: a label with a comma stays one, fields with the same title keep their own answers, a number field waits for a number", async () => {
    await openChat();
    events({ t: "ask", id: 93, tool: "Question", kind: "mcpServer/elicitation/request", input: { serverName: "trips", mode: "form", message: "Where to?",
      requestedSchema: { type: "object", required: ["count"], properties: {
        cities: { type: "array", items: { enum: ["paris", "rome"] }, enumNames: ["Paris, France", "Rome"] },
        from: { type: "string", title: "Name" }, to: { type: "string", title: "Name" }, count: { type: "integer", title: "How many" } } } } });
    expect(await screen.findByText("trips is asking: Where to?")).toBeTruthy();
    fireEvent.click(screen.getByText("Paris, France"));
    const [from, to, count] = screen.getAllByPlaceholderText("Your answer");
    fireEvent.change(from, { target: { value: "Ada" } });
    fireEvent.change(to, { target: { value: "Bo" } });
    fireEvent.change(count, { target: { value: "abc" } });
    expect(screen.getByRole("alert").textContent).toBe("This needs a whole number.");
    expect((screen.getByText("Send the answers") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(count, { key: "Enter" });
    expect(callsOf("agent_command")).toEqual([]);
    fireEvent.change(count, { target: { value: "2" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByText("Send the answers"));
    await waitFor(() => expect(lastAnswer()).toEqual({ c: "answer", id: 93, behavior: "allow",
      result: { action: "accept", content: { cities: ["paris"], from: "Ada", to: "Bo", count: 2 } } }));
  });

  it("an MCP server's request a card can't answer (a device's proof): declined, or taken to a terminal", async () => {
    await openChat();
    events({ t: "ask", id: 93, tool: "Question", kind: "mcpServer/elicitation/request", input: { serverName: "vault", mode: "openai/userVerification", title: "Verify", description: "Touch your key", challenge: "c" } });
    expect(await screen.findByText(/can't answer this here/)).toBeTruthy();
    expect(screen.queryByText("Allow")).toBeNull();
    fireEvent.click(screen.getByText("Decline"));
    await waitFor(() => expect(lastAnswer()).toEqual({ c: "answer", id: 93, behavior: "deny", result: { action: "decline" } }));
  });
});

// ---- in its terminal

const TERM_LOG = "/home/me/.codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00-11111111-2222-4333-8444-666666666666.jsonl";
const user = (text: string) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const asks = (id: string, questions: any[]) => ({ type: "event_msg", payload: { type: "item_completed", turn_id: "T1",
  item: { type: "AgentMessage", id, content: [{ type: "Text", text: questions.map((q) => q.title).join("\n\n") }], delivery: "async", questions } } });
const lines = (...ls: any[]) => ls.map((l, i) => ({ at: i * 100, line: JSON.stringify(l) }));
async function openTerminal() {
  handlers.terminals = () => ({ terminals: [{ address: "t2", state: "live", title: null, labels: {},
    foreground: { name: "codex", pid: 71, cwd: "/srv/api" }, status: { app: "codex", state: "working" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => TERM_LOG;
  render(<App />);
  fireEvent.click(await side().findByText("api", { selector: ".row .label" }));
  await waitFor(() => expect(callsOf("follow").length).toBe(1));
}

describe("Codex's own questions in a session in its terminal", () => {
  it("show from its log as a card, though its screen folds them away; answered by typing Codex's own answer into it", async () => {
    await openTerminal();
    emit("log", { id: "session:t2", first: true, from: 0, to: 200, lines: lines(user("Tidy the router"), asks("call_1", [{ title: "Which way?", options: ["Left", "Right"] }])) });
    expect(await screen.findByText("Codex is asking")).toBeTruthy();
    expect(screen.getAllByText("Which way?").length).toBe(2);
    fireEvent.click(screen.getByText("Left"));
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("send")[0].address).toBe("t2");
    expect(repliesOf(callsOf("send")[0].text)).toEqual([{ answer: "Left", question: "Which way?", questionItemId: idOf("call_1", 0) }]);
    await waitFor(() => expect(screen.queryByText("Codex is asking")).toBeNull());
  });

  it("answered before (in Sheepy's chat, then moved to the terminal), aren't asked again; the answer shows as Codex's terminal shows it", async () => {
    await openTerminal();
    const answer = `<send_user_message_question_reply>\n[{"answer":"Left","question":"Which way?","questionItemId":${JSON.stringify(idOf("call_1", 0))}}]\n</send_user_message_question_reply>`;
    emit("log", { id: "session:t2", first: true, from: 0, to: 300, lines: lines(user("Tidy the router"), asks("call_1", [{ title: "Which way?", options: ["Left"] }]), user(answer)) });
    expect(await screen.findByText("Left")).toBeTruthy();
    expect(document.querySelector("blockquote")!.textContent).toContain("Which way?");
    expect(screen.queryByText("Codex is asking")).toBeNull();
  });

  it("skipped: gone from here, nothing typed", async () => {
    await openTerminal();
    emit("log", { id: "session:t2", first: true, from: 0, to: 200, lines: lines(asks("call_1", [{ title: "Which way?", options: ["Left", "Right"] }])) });
    fireEvent.click(await screen.findByText("Skip"));
    await waitFor(() => expect(screen.queryByText("Codex is asking")).toBeNull());
    expect(callsOf("send")).toEqual([]);
  });
});
