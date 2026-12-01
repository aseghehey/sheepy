// Codex sessions: listed, read as a chat, and started from the palette.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { NewSessionPalette } from "../src/components/NewSessionPalette";
import { handlers, emit, callsOf } from "./tauri";

const LOG = "/home/me/.codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-01a23391-ddb5-7183-a25d-c6052d8c7d86.jsonl";
const codexTerm = { address: "t2", state: "live", title: null, labels: {},
  foreground: { name: "launcher", pid: 71, cwd: "/srv/api" }, status: { app: "codex", state: "idle" } };
const lines = [
  { type: "session_meta", payload: { id: "01a23391", cwd: "/srv/api" } },
  { type: "turn_context", payload: { model: "openai.gpt-5.6-sol", effort: "high" } },
  { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } },
  { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a health check" }] } },
  { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{\"cmd\":\"ls\"}", call_id: "c1" } },
  { type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "src\n" } },
  { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Added /health to the router." }] } },
].map((l, i) => ({ at: i * 100, line: JSON.stringify(l) }));

function serve() {
  handlers.terminals = () => ({ terminals: [codexTerm] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = ({ pids }: any) => pids.map((pid: number) => ({ pid, model: "openai.gpt-5.6-sol", effort: "high", at: "2026-12-01T21:45:45Z" }));
  handlers.locate = () => LOG;
}

describe("Codex sessions", () => {
  it("are listed with their model, and open as a chat read from Codex's log", async () => {
    serve();
    render(<App />);
    const side = within(document.querySelector("aside.sidebar") as HTMLElement);
    expect(await side.findByText("api")).toBeTruthy();
    expect(side.queryByText("GPT-5.6 Sol · high")).toBeNull();
    fireEvent.click(side.getByText("api"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    expect(callsOf("follow")[0]).toMatchObject({ file: LOG, plain: true });
    emit("log", { id: "session:t2", first: true, lines, from: 0, to: 700 });
    expect(await screen.findByText("Add a health check")).toBeTruthy();
    expect(screen.getByText("Added /health to the router.")).toBeTruthy();
    expect(screen.queryByText(/environment_context/)).toBeNull();
    expect(screen.getByPlaceholderText("Message Codex")).toBeTruthy();
    // Codex has no sub-agents or /rename here; its model is shown, not changed.
    expect(callsOf("subagents")).toEqual([]);
    expect(document.querySelector(".chat-title.editable")).toBeNull();
    await waitFor(() => expect((screen.getByLabelText("Model") as HTMLSelectElement).selectedOptions[0].textContent).toBe("GPT-5.6 Sol"));
  });

  it("start from the palette with one of Codex's own models and efforts", async () => {
    handlers.list_dirs = () => ({ state: "dir", path: "/home/me", dirs: [] });
    handlers.new_session = () => "t9";
    handlers.codex_models = () => ({ models: [
      { slug: "openai.gpt-6-sol", name: "GPT-6 Sol", efforts: ["low", "medium", "high", "ultra"], effort: "medium" },
      { slug: "openai.gpt-5.5", name: "GPT-5.5", efforts: ["low", "medium", "high"], effort: "medium" },
    ] });
    const onStarted = vi.fn();
    render(<NewSessionPalette hosts={[]} initial={{ machine: null, folder: "", group: "" }}
      folders={() => []} groups={() => []} onDone={() => {}} onStarted={onStarted} />);
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
    const model = screen.getByLabelText("Model") as HTMLSelectElement;
    await waitFor(() => expect(within(model).getByText("GPT-6 Sol")).toBeTruthy());
    fireEvent.change(model, { target: { value: "openai.gpt-6-sol" } });
    const effort = screen.getByLabelText("Effort") as HTMLSelectElement;
    expect(within(effort).getByText("Default (medium)")).toBeTruthy();
    expect(within(effort).getByText("ultra")).toBeTruthy();
    fireEvent.change(effort, { target: { value: "ultra" } });
    await screen.findByText("Start in ~");
    fireEvent.keyDown(screen.getByLabelText("Folder"), { key: "Enter" });
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ agent: "codex", model: "openai.gpt-6-sol", effort: "ultra" });
    expect(localStorage.getItem("new.agent")).toBe("codex");
    expect(localStorage.getItem("new.codex.model")).toBe("openai.gpt-6-sol");
  });

  it("start with Codex's defaults when its models can't be listed", async () => {
    handlers.list_dirs = () => ({ state: "dir", path: "/home/me", dirs: [] });
    handlers.new_session = () => "t9";
    handlers.codex_models = () => { throw "codex isn't installed there"; };
    localStorage.setItem("new.codex.model", "openai.gpt-6-sol");
    const onStarted = vi.fn();
    render(<NewSessionPalette hosts={[]} initial={{ machine: null, folder: "", group: "" }}
      folders={() => []} groups={() => []} onDone={() => {}} onStarted={onStarted} />);
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
    await waitFor(() => expect(within(screen.getByLabelText("Model")).getByText("Codex's default")).toBeTruthy());
    await screen.findByText("Start in ~");
    fireEvent.keyDown(screen.getByLabelText("Folder"), { key: "Enter" });
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ agent: "codex", model: null, effort: null });
  });


  it("show a turn that failed as its error, not as a question to answer", async () => {
    serve();
    handlers.terminals = () => ({ terminals: [{ ...codexTerm, status: { app: "codex", state: "error" } }] });
    render(<App />);
    const side = within(document.querySelector("aside.sidebar") as HTMLElement);
    fireEvent.click(await side.findByText("api"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t2", first: true, from: 0, to: 300, lines: [
      { at: 0, line: JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }) },
      { at: 100, line: JSON.stringify({ type: "event_msg", payload: { type: "task_complete", error: { message: "unexpected status 404 Not Found: The model 'openai.gpt-6.2-sol' does not exist, url: https://x.test, request id: r1" } } }) },
    ] });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The model 'openai.gpt-6.2-sol' does not exist");
    expect(screen.getByPlaceholderText("Message Codex")).toBeTruthy();
    expect(screen.queryByPlaceholderText(/Answer the question/)).toBeNull();
  });
});
