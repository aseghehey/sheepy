// The parts of a conversation the person acts through: the question card,
// the message box, the model menu, and what catches a part that breaks.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QuestionCard } from "../src/components/QuestionCard";
import { Composer } from "../src/components/Composer";
import { ModelMenu } from "../src/components/ModelMenu";
import { ErrorBoundary } from "../src/components/ErrorBoundary";
import { handlers, callsOf } from "./tauri";

const MENU = `Which size?

❯ 1. S
     Small
  2. L
     Large
  3. Type something.
────────────────────────────────────────
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel`;

describe("the question card", () => {
  it("shows the agent's choices and picks one with the keys that select it", async () => {
    handlers.screen = () => MENU;
    render(<QuestionCard address="t1" transcript={null} />);
    expect(await screen.findByText("Which size?")).toBeTruthy();
    fireEvent.click(screen.getByText("L"));
    await waitFor(() => expect(callsOf("keys")[0]).toEqual({ address: "t1", keys: ["down", "enter"] }));
  });

  it("types an answer of the person's own: moves to the field without Enter, then sends it once", async () => {
    handlers.screen = () => MENU;
    render(<QuestionCard address="t1" transcript={null} />);
    fireEvent.click(await screen.findByText("Type something"));
    const box = screen.getByPlaceholderText("Your answer");
    fireEvent.change(box, { target: { value: "Medium" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "Medium", force: true }]));
    expect(callsOf("keys")[0].keys).toEqual(["down", "down"]);
    expect(callsOf("keys").flatMap((k) => k.keys)).not.toContain("enter");
  });

  it("draws nothing when there's no menu on the screen", async () => {
    handlers.screen = () => "just some output\n$ ";
    const { container } = render(<QuestionCard address="t1" transcript={null} />);
    await waitFor(() => expect(callsOf("screen").length).toBeGreaterThan(0));
    expect(container.innerHTML).toBe("");
  });

  it("shows a permission prompt from the request Claude Code filed, its command exactly", async () => {
    const command = 'for spec in a:1,2 b:3; do f=${spec%%:*}; echo "$f"; done';
    handlers.screen = () => [
      "─".repeat(40), " Bash command", " Loop over specs", "╌".repeat(40),
      ` │ ${command.slice(0, 30)}`, ` │ ${command.slice(30)}`, "╌".repeat(40),
      " Claude Code can't be sure it read this command the way the shell will.",
      " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel · Tab to amend",
    ].join("\n");
    handlers.asks = () => [{ tool: "Bash", input: { command: "ls", description: "List" } }, { tool: "Bash", input: { command, description: "Loop over specs" } }];
    const { container } = render(<QuestionCard address="devdesk/t1" machine="devdesk" session="6a6d8ac6-009a-430d-bd94-aa7632dcbd1f" transcript={null} />);
    expect(await screen.findByText("Run a command")).toBeTruthy();
    expect(container.querySelector("pre.ask-code")!.textContent).toBe(command);
    expect(screen.getByText(/can't be sure it read this command/)).toBeTruthy();
    expect(screen.getByText("Do you want to proceed?")).toBeTruthy();
    expect(screen.queryByText("Bash command")).toBeNull();
    expect(callsOf("asks")[0]).toEqual({ machine: "devdesk", session: "6a6d8ac6-009a-430d-bd94-aa7632dcbd1f" });
    fireEvent.click(screen.getByText("No"));
    await waitFor(() => expect(callsOf("keys")[0]).toEqual({ address: "devdesk/t1", keys: ["down", "enter"] }));
  });

  it("shows the prompt from the screen when no filed request matches it", async () => {
    handlers.screen = () => MENU;
    handlers.asks = () => [{ tool: "Bash", input: { command: "rm -rf build" } }];
    const { container } = render(<QuestionCard address="t1" session="6a6d8ac6-009a-430d-bd94-aa7632dcbd1f" transcript={null} />);
    expect(await screen.findByText("Which size?")).toBeTruthy();
    await waitFor(() => expect(callsOf("asks").length).toBeGreaterThan(0));
    expect(container.querySelector("pre.ask-code")).toBeNull();
  });

  it("shows a Codex approval from the command waiting in its log", async () => {
    const cmd = 'for spec in a:1,2; do f=${spec%%:*}; echo "$f" | tr , " "; done';
    handlers.screen = () => [
      "• Running for spec in a:1,2; do f=${spec%%:*}; echo…", "    + Show details", "",
      "  Would you like to run the following command?", "", "  Reason: Write the list?", "",
      `  $ ${cmd.slice(0, 55)}`, `  ${cmd.slice(56)}`, "", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");
    const transcript = { entries: [{ kind: "tools", items: [{ id: "c1", name: "exec_command", summary: cmd, command: cmd, result: null }] }] };
    const { container } = render(<QuestionCard address="t2" transcript={transcript} />);
    expect(await screen.findByText("Run a command")).toBeTruthy();
    expect(container.querySelector("pre.ask-code")!.textContent).toBe(cmd);
    expect(screen.getByText("Reason: Write the list?")).toBeTruthy();
    expect(screen.queryByText(/Show details/)).toBeNull();
    expect(callsOf("asks")).toEqual([]);
  });

  it("shows a prompt it can only read off the screen as plain text, a $ command as code", async () => {
    handlers.screen = () => [
      "  Would you like to run the following command?", "", "  $ echo ${a%%:*} *b*", "",
      "› 1. Yes, proceed (y)", "  2. No (esc)", "", "  Press enter to confirm or esc to cancel",
    ].join("\n");
    const { container } = render(<QuestionCard address="t2" transcript={null} />);
    expect(await screen.findByText("Would you like to run the following command?")).toBeTruthy();
    expect(container.querySelector("pre.ask-code")!.textContent).toBe("echo ${a%%:*} *b*");
    expect(container.querySelector(".question em, .question strong")).toBeNull();
  });

  it("doesn't look for filed requests without a session", async () => {
    handlers.screen = () => MENU;
    render(<QuestionCard address="t1" transcript={null} />);
    expect(await screen.findByText("Which size?")).toBeTruthy();
    expect(callsOf("asks")).toEqual([]);
  });

  it("shows a failed key press instead of breaking", async () => {
    handlers.screen = () => MENU;
    handlers.keys = () => { throw "devdesk is unreachable"; };
    render(<QuestionCard address="t1" transcript={null} />);
    fireEvent.click(await screen.findByText("L"));
    expect(await screen.findByText(/devdesk is unreachable/)).toBeTruthy();
  });
});

describe("the message box", () => {
  it("sends on Enter, keeps Shift+Enter for a new line, and clears after sending", async () => {
    const onSent = vi.fn();
    render(<Composer address="t1" working={false} onSent={onSent} />);
    const box = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Fix the tests" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(callsOf("send")).toEqual([]);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "Fix the tests", force: false }]));
    await waitFor(() => expect(box.value).toBe(""));
    expect(onSent).toHaveBeenCalledWith("Fix the tests", false);
  });

  it("keeps a draft per session", () => {
    const { unmount } = render(<Composer address="t1" working={false} />);
    fireEvent.change(screen.getByPlaceholderText("Message Claude"), { target: { value: "half a thought" } });
    unmount();
    render(<Composer address="t1" working={false} />);
    expect((screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement).value).toBe("half a thought");
  });

  it("answers a waiting question through its own field when the message can't go in as typed", async () => {
    handlers.send = ({ force }: any) => { if (!force) throw "blocked: t1 is blocked (question)"; };
    handlers.screen = () => MENU;
    render(<Composer address="t1" working={false} blocked />);
    const box = screen.getByPlaceholderText(/Answer the question above/);
    fireEvent.change(box, { target: { value: "Medium" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").slice(-1)[0]).toEqual({ address: "t1", text: "Medium", force: true }));
    expect(callsOf("keys")[0].keys).toEqual(["down", "down"]);
  });

  it("says why a message didn't go, and keeps it", async () => {
    handlers.send = () => { throw "lost the line to devdesk during the call"; };
    render(<Composer address="devdesk/t1" working={false} />);
    const box = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText(/lost the line to devdesk/)).toBeTruthy();
    expect(box.value).toBe("hello");
  });

  it("stops a working agent with the stop button", async () => {
    render(<Composer address="t1" working />);
    fireEvent.click(screen.getByTitle("Stop (Esc)"));
    await waitFor(() => expect(callsOf("interrupt")).toEqual([{ address: "t1" }]));
  });
});

describe("the model and effort dropdowns", () => {
  const shown = { model: "Opus 5.5", effort: "high", pending: false, id: "global.anthropic.claude-opus-5-5" };

  it("show what a Claude Code session runs with, and change it with its own commands", async () => {
    const onChanged = vi.fn();
    render(<ModelMenu address="t1" status="idle" shown={shown} onChanged={onChanged} />);
    const model = screen.getByLabelText("Model") as HTMLSelectElement;
    const effort = screen.getByLabelText("Effort") as HTMLSelectElement;
    expect(model.selectedOptions[0].textContent).toBe("Opus 5.5");
    expect(effort.value).toBe("high");
    fireEvent.change(model, { target: { value: "sonnet" } });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "/model sonnet", force: false }]));
    expect(onChanged).toHaveBeenCalledWith({ model: "sonnet" });
    fireEvent.change(effort, { target: { value: "xhigh" } });
    await waitFor(() => expect(callsOf("send").slice(-1)[0].text).toBe("/effort xhigh"));
  });

  it("can't change anything while the agent works", () => {
    render(<ModelMenu address="t1" status="working" shown={shown} onChanged={() => {}} />);
    expect((screen.getByLabelText("Model") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText("Effort") as HTMLSelectElement).disabled).toBe(true);
  });

  it("offer Codex's own models; a model goes in live, an effort restarts after asking", async () => {
    handlers.codex_models = () => ({ models: [
      { slug: "openai.gpt-5.6-sol", name: "GPT-5.6 Sol", efforts: ["low", "medium", "high"], effort: "low" },
      { slug: "openai.gpt-5.5", name: "GPT-5.5", efforts: ["low", "medium"], effort: "medium" },
    ] });
    const onRestart = vi.fn();
    render(<ModelMenu address="t2" machine="vps-codex" agent="codex" status="idle"
      shown={{ model: "GPT-5.6 Sol", effort: "high", pending: false, id: "openai.gpt-5.6-sol" }} onChanged={() => {}} onRestart={onRestart} />);
    const model = screen.getByLabelText("Model") as HTMLSelectElement;
    await waitFor(() => expect(model.value).toBe("openai.gpt-5.6-sol"));
    fireEvent.change(model, { target: { value: "openai.gpt-5.5" } });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t2", text: "/model openai.gpt-5.5", force: false }]));
    fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "medium" } });
    expect(onRestart).toHaveBeenCalledWith("medium");
    expect(callsOf("send").length).toBe(1);
  });

  it("say what's known before the first reply", () => {
    render(<ModelMenu address="t1" status="idle" shown={{ model: null, effort: null, pending: false, id: null }} onChanged={() => {}} />);
    expect((screen.getByLabelText("Model") as HTMLSelectElement).selectedOptions[0].textContent).toBe("Model");
  });
});


describe("a part of the window that breaks", () => {
  function Broken(): never { throw new Error("drawing failed"); }

  it("shows what went wrong with a way to try again, instead of a blank window", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ErrorBoundary label="sidebar"><Broken /></ErrorBoundary>);
    expect(screen.getByText("The sidebar hit a problem")).toBeTruthy();
    expect(screen.getByText(/drawing failed/)).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("offers a reload for the whole window", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ErrorBoundary label="window"><Broken /></ErrorBoundary>);
    expect(screen.getByText("Reload")).toBeTruthy();
  });
});
