// A session's own terminal screen in the chat pane.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf, calls } from "./tauri";

function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/-srv-api/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

describe("a session's terminal", () => {
  it("shows the agent's own screen live, takes typing, and detaches when switched back", async () => {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    fireEvent.click(await screen.findByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open")[0]).toMatchObject({ address: "t1", cols: 80, rows: 24 }));
    const id = callsOf("terminal_open")[0].id;
    emit("pty", { id, data: btoa("hello from the TUI") });
    const term = (globalThis as any).__term;
    await waitFor(() => expect(term.written.join("")).toContain("hello from the TUI"));
    term.typed("y");
    await waitFor(() => expect(callsOf("terminal_input")).toEqual([{ id, data: "y" }]));
    expect(screen.queryByPlaceholderText("Message Claude")).toBeNull();
    expect(localStorage.getItem("view.term:t1")).toBe("1");
    fireEvent.click(screen.getByText("Chat"));
    await waitFor(() => expect(callsOf("terminal_close")).toEqual([{ id }]));
    expect(await screen.findByPlaceholderText("Message Claude")).toBeTruthy();
  });
});

describe("a draft, the same in the terminal and the chat until it's sent", () => {
  const box = (...rows: string[]) => ["", "─".repeat(60) + " Tune cache ─", ...rows, "─".repeat(73), "  ⏵⏵ auto mode on"].join("\n");
  async function open() {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
  }
  const toTerminal = async (n: number) => {
    fireEvent.click(screen.getByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(n));
    return { term: (globalThis as any).__term, id: callsOf("terminal_open")[n - 1].id };
  };
  const toChat = async () => {
    fireEvent.click(screen.getByText("Chat"));
    return (await screen.findByPlaceholderText("Message Claude")) as HTMLTextAreaElement;
  };

  it("typed in the terminal: in the message box too, and still in the terminal", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0fix the cache", "  and its tests");
    const { term } = await toTerminal(1);
    term.typed("f");
    const input = await toChat();
    await waitFor(() => expect(input.value).toBe("fix the cache\nand its tests"));
    expect(callsOf("keys")).toEqual([]);
  });

  it("sent from the chat: the terminal's copy goes first, so the send isn't held behind it", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0fix the cache");
    const { term } = await toTerminal(1);
    term.typed("f");
    const input = await toChat();
    await waitFor(() => expect(input.value).toBe("fix the cache"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("keys")[0].address).toBe("t1");
    expect(new Set(callsOf("keys")[0].keys)).toEqual(new Set(["ctrl+u"]));
    expect(callsOf("send")[0]).toMatchObject({ address: "t1", text: "fix the cache" });
    const at = (cmd: string) => calls.findIndex((c) => c.cmd === cmd);
    expect(at("keys")).toBeLessThan(at("send"));
  });

  it("a draft already in the terminal, never opened here: it goes before a send from the chat", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0typed earlier");
    const input = await screen.findByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "from the chat" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(new Set(callsOf("keys")[0].keys)).toEqual(new Set(["ctrl+u"]));
    expect(callsOf("send")[0]).toMatchObject({ address: "t1", text: "from the chat" });
    const at = (cmd: string) => calls.findIndex((c) => c.cmd === cmd);
    expect(at("keys")).toBeLessThan(at("send"));
  });

  it("typed in the chat: put in the terminal's input on opening it, in place of what's there", async () => {
    await open();
    // Emptied by Ctrl+U (pressed by herdr-core, not through the view).
    handlers.screen = () => box(callsOf("keys").length ? "❯\u00a0" : "❯\u00a0old");
    const input = await screen.findByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "from the chat" } });
    const { id } = await toTerminal(1);
    // Not before it draws.
    await new Promise((r) => setTimeout(r, 30));
    expect(callsOf("terminal_input")).toEqual([]);
    emit("pty", { id, data: btoa("screen") });
    await waitFor(() => expect(callsOf("terminal_input").length).toBe(1));
    expect(new Set(callsOf("keys")[0].keys)).toEqual(new Set(["ctrl+u"]));
    const { id: to, data } = callsOf("terminal_input")[0];
    expect(to).toBe(id);
    expect(data).toBe("\x1b[200~from the chat\x1b[201~");
  });

  it("the terminal's input not emptied: the message box's draft isn't put on after it", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0stuck");
    const input = await screen.findByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "from the chat" } });
    const { id } = await toTerminal(1);
    emit("pty", { id, data: btoa("screen") });
    await waitFor(() => expect(callsOf("keys").length).toBe(3));
    await new Promise((r) => setTimeout(r, 30));
    expect(callsOf("terminal_input")).toEqual([]);
  });

  it("a space at the end goes both ways (the screen doesn't show one)", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0Chat");
    const input = await screen.findByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Chat " } });
    const { id, term } = await toTerminal(1);
    emit("pty", { id, data: btoa("screen") });
    await waitFor(() => expect(callsOf("terminal_input").length).toBe(1));
    expect(callsOf("terminal_input")[0].data).toBe(" ");
    expect(callsOf("keys")).toEqual([]);
    handlers.screen = () => box("❯\u00a0Chat terminal");
    term.typed("terminal");
    term.typed(" ");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("Chat terminal "));
  });

  it("sent in the terminal (Enter): the message box empties, without reading the screen", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0a suggestion greyed");
    const input = await screen.findByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "send me" } });
    const { term } = await toTerminal(1);
    const reads = callsOf("screen").length;
    term.typed("\r");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe(""));
    expect(callsOf("screen").length).toBe(reads);
  });

  it("arrow keys or the mouse in the terminal aren't typing: the message box keeps its draft", async () => {
    await open();
    handlers.screen = () => box("❯\u00a0");
    const input = await screen.findByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "keep me" } });
    const { term } = await toTerminal(1);
    term.typed("\x1b[A");
    term.typed("\x1b[<64;10;5M");
    const back = await toChat();
    await new Promise((r) => setTimeout(r, 30));
    expect(back.value).toBe("keep me");
  });
});
