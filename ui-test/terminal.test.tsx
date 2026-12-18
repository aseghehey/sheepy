// A session's own terminal screen in the chat pane.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { Composer } from "../src/components/Composer";
import { handlers, emit, callsOf, calls } from "./tauri";

const CLAUDE = { address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
  foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } };
// `listed`: the session as herdr-core lists it; `now`: as it answers when
// asked again (hc get), right before Sheepy types into it.
function serve(listed: any = CLAUDE, now: any = listed) {
  handlers.terminals = () => ({ terminals: [listed] });
  handlers.terminal = () => now;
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
  // Claude Code's screen as herdr-core reads it: its input box (rules 73
  // columns wide) holding `text`, or a question in its place (null).
  const box = (text: string) => ["", "─".repeat(60) + " Tune cache ─",
    ...text.split("\n").map((l, i) => (i ? `  ${l}` : `❯\u00a0${l}`)), "─".repeat(73), "  ⏵⏵ auto mode on"].join("\n");
  const QUESTION = ["", " Do you want to run this command?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"].join("\n");
  // A stand-in for that input box: Sheepy's paste goes in, and Ctrl+U
  // (pressed by herdr-core) empties it. What the person types there, a
  // test sets itself.
  function claudeInput(text: string | null = "") {
    const input = { text };
    handlers.screen = () => (input.text === null ? QUESTION : box(input.text));
    handlers.terminal_input = ({ data }: { data: string }) => {
      if (input.text !== null && data.startsWith("\x1b[200~")) input.text += data.slice(6, -6);
    };
    handlers.keys = ({ keys }: { keys: string[] }) => { if (keys.includes("ctrl+u")) input.text = ""; };
    return input;
  }
  async function open(listed: any = CLAUDE, now: any = listed) {
    serve(listed, now);
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    return (await screen.findByPlaceholderText(/Message (Claude|Codex)/)) as HTMLTextAreaElement;
  }
  const type = (input: HTMLTextAreaElement, value: string) => fireEvent.change(input, { target: { value } });
  // The terminal opened (the n-th time) and drawn: Sheepy starts on its draft then.
  const toTerminal = async (n = 1) => {
    fireEvent.click(screen.getByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(n));
    const id = callsOf("terminal_open")[n - 1].id;
    emit("pty", { id, data: btoa("screen") });
    return { term: (globalThis as any).__term, id };
  };
  const toChat = async () => {
    fireEvent.click(screen.getByText("Chat"));
    return (await screen.findByPlaceholderText("Message Claude")) as HTMLTextAreaElement;
  };
  // The chat's draft put in the terminal's empty input by Sheepy, then back to the chat.
  async function copied(text: string) {
    const input = await open();
    const there = claudeInput("");
    type(input, text);
    const { term } = await toTerminal();
    await waitFor(() => expect(there.text).toBe(text));
    return { there, term, input: await toChat() };
  }
  // Every promise already settled has run what follows it, and React has drawn the result.
  const settled = () => act(() => new Promise((r) => setTimeout(r, 0)));
  const reads = () => callsOf("screen").length;
  const pastes = () => callsOf("terminal_input").filter((c) => c.data.startsWith("\x1b[200~"));
  const at = (cmd: string, from = 0) => calls.findIndex((c, i) => i >= from && c.cmd === cmd);
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const banner = () => document.querySelector(".composer-wrap .banner")?.textContent ?? null;

  it("typed in the terminal: in the message box too, focused, and still in the terminal", async () => {
    await open();
    const input = claudeInput("");
    const { term } = await toTerminal();
    await settled();
    input.text = "fix the cache\nand its tests";
    term.typed("f");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("fix the cache\nand its tests"));
    expect(document.activeElement).toBe(back);
    expect(callsOf("keys")).toEqual([]);
    expect(pastes()).toEqual([]);
    expect(input.text).toBe("fix the cache\nand its tests");
  });

  it("typed in the chat: put in the terminal's empty input once it draws, as one paste", async () => {
    const input = await open();
    claudeInput("");
    type(input, "from the chat\nline two");
    fireEvent.click(screen.getByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(1));
    const drawn = calls.length;
    emit("pty", { id: callsOf("terminal_open")[0].id, data: btoa("screen") });
    await waitFor(() => expect(pastes().length).toBe(1));
    expect(at("screen")).toBeGreaterThanOrEqual(drawn);
    expect(callsOf("terminal_input")).toEqual([{ id: callsOf("terminal_open")[0].id, data: "\x1b[200~from the chat\nline two\x1b[201~" }]);
    expect(callsOf("keys")).toEqual([]);
  });

  it("the terminal already holds the chat's draft (wrapped or spaced its own way): nothing typed", async () => {
    const input = await open();
    claudeInput("fix the\ncache");
    type(input, "fix the cache");
    await toTerminal();
    await waitFor(() => expect(reads()).toBe(1));
    await settled();
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([]);
    // Sheepy's own copy, shown wrapped: not emptied and put in again.
    await toChat();
    await toTerminal(2);
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([]);
  });

  it("part of an older copy in the terminal, cut there unseen: left as it is, and a send from the chat says so", async () => {
    const { there } = await copied("fix the cache");
    there.text = "fix";
    type(screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement, "fix the cache now");
    await toTerminal(2);
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(callsOf("keys")).toEqual([]);
    expect(pastes().length).toBe(1);
    const input = await toChat();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(banner()).toMatch(/still holds part of an earlier copy of this message/));
    expect(callsOf("send")).toEqual([]);
    expect(there.text).toBe("fix");
  });

  it("a draft of the person's own in the terminal (or a greyed suggestion): left as it is on opening it", async () => {
    const input = await open();
    const there = claudeInput("typed in the terminal");
    type(input, "typed in the chat");
    await toTerminal();
    await waitFor(() => expect(reads()).toBe(1));
    await settled();
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([]);
    expect(there.text).toBe("typed in the terminal");
    there.text = "typed in the terminal, more";
    (globalThis as any).__term.typed(", more");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("typed in the chat");
  });

  it("an older copy Sheepy put in the terminal: replaced by the chat's newer draft, once seen emptied", async () => {
    const input = await open();
    const there = claudeInput("");
    type(input, "fix");
    await toTerminal(1);
    await waitFor(() => expect(there.text).toBe("fix"));
    const back = await toChat();
    type(back, "fix the cache");
    const from = calls.length;
    await toTerminal(2);
    await waitFor(() => expect(there.text).toBe("fix the cache"));
    expect(calls.slice(from).map((c) => c.cmd).filter((c) => ["screen", "keys", "terminal_input"].includes(c)))
      .toEqual(["screen", "keys", "screen", "terminal_input"]);
  });

  it("a long paste the terminal shows folded: never brought into the chat, and never emptied by Sheepy", async () => {
    const input = await open();
    const there = claudeInput("");
    type(input, "hi");
    const { term } = await toTerminal(1);
    await waitFor(() => expect(there.text).toBe("hi"));
    term.typed("\x1b[200~a long log\x1b[201~");
    there.text = "hi[Pasted text #1 +40 lines]";
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("hi");
    await toTerminal(2);
    await waitFor(() => expect(reads()).toBe(3));
    await settled();
    const chat = await toChat();
    fireEvent.keyDown(chat, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("keys")).toEqual([]);
    expect(there.text).toBe("hi[Pasted text #1 +40 lines]");
  });

  it("a send from the chat: the terminal's copy goes first, seen gone before the send", async () => {
    const { there, input } = await copied("fix the cache");
    const from = calls.length;
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(calls.slice(from).map((c) => c.cmd).filter((c) => c !== "save_image")).toEqual(["screen", "terminal", "keys", "screen", "send"]);
    expect(callsOf("keys")).toEqual([{ address: "t1", keys: ["ctrl+e", "ctrl+u", "ctrl+u", "ctrl+e", "ctrl+u", "ctrl+u"] }]);
    expect(callsOf("send")[0]).toMatchObject({ address: "t1", text: "fix the cache" });
    expect(there.text).toBe("");
  });

  it("the terminal's copy not seen emptied (the cursor mid-way, or vim mode): the send is refused, and says why", async () => {
    const { there, input } = await copied("fix the cache");
    handlers.keys = () => { there.text = "cache"; };
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(banner()).toMatch(/still holds part of an earlier copy of this message/));
    expect(callsOf("send")).toEqual([]);
    expect(input.value).toBe("fix the cache");
    // Still there on a second try: refused again.
    const tried = reads();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(reads()).toBe(tried + 1));
    await settled();
    expect(banner()).toMatch(/still holds part of an earlier copy of this message/);
    expect(callsOf("send")).toEqual([]);
    expect(callsOf("keys").length).toBe(3);
  });

  it("the terminal's input can't be read before a send: refused once, and sent when asked again", async () => {
    const { input } = await copied("fix the cache");
    handlers.screen = () => { throw "herdr-core isn't answering"; };
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(banner()).toMatch(/couldn't make sure this session's terminal input is empty \(herdr-core isn't answering\)/));
    expect(callsOf("send")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "fix the cache", force: false }]));
  });

  it("a read of the terminal that never answers: the send gives up within its time limit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout"] });
    try {
      const { input } = await copied("fix the cache");
      handlers.screen = () => new Promise(() => {});
      const before = reads();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(reads()).toBe(before + 1));
      expect(banner()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      await waitFor(() => expect(banner()).toMatch(/couldn't make sure .* \(took longer than \d+ s\)/));
      expect(callsOf("send")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a draft of the person's own in the terminal, never Sheepy's: a send from the chat leaves it, without reading the screen first", async () => {
    const input = await open();
    claudeInput("typed earlier");
    type(input, "from the chat");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("send")[0]).toMatchObject({ address: "t1", text: "from the chat" });
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("screen")).toEqual([]);
  });

  it.each(["\r", "1"])("answering a question in the terminal (%j): the chat keeps its draft", async (key) => {
    {
      const input = await open();
      const there = claudeInput(null);
      type(input, "a long draft");
      const { term } = await toTerminal();
      await waitFor(() => expect(reads()).toBe(1));
      await settled();
      expect(callsOf("terminal_input")).toEqual([]);
      term.typed(key);
      there.text = "";
      const back = await toChat();
      await settled();
      expect(back.value).toBe("a long draft");
      expect(localStorage.getItem("draft:t1")).toBe("a long draft");
    }
  });

  it("sent from the terminal: the message box empties once the conversation shows it sent, and not before", async () => {
    const input = await open();
    await waitFor(() => expect(callsOf("follow").some((c: any) => c.id === "session:t1")).toBe(true));
    const said = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: said("send me") }] });
    const there = claudeInput("");
    type(input, "send me");
    const { term } = await toTerminal();
    await waitFor(() => expect(there.text).toBe("send me"));
    term.typed("\r");
    there.text = "";
    const back = await toChat();
    await settled();
    expect(back.value).toBe("send me");
    // The log grows with something else: the older "send me" in it isn't this one.
    const reply = JSON.stringify({ type: "assistant", message: { role: "assistant", model: "m", content: [{ type: "text", text: "Done." }] } });
    emit("log", { id: "session:t1", from: 100, to: 150, lines: [{ at: 100, line: reply }] });
    expect(await screen.findByText("Done.")).toBeTruthy();
    await settled();
    expect(back.value).toBe("send me");
    emit("log", { id: "session:t1", from: 150, to: 200, lines: [{ at: 150, line: said("send me") }] });
    await waitFor(() => expect(back.value).toBe(""));
    expect(localStorage.getItem("draft:t1")).toBeNull();
  });

  it.each(["\x0b", "\x1b[3~", "\t", "\x1b[A"])("an edit in the terminal Sheepy didn't use to count (%j: Ctrl+K, Delete, Tab, Up): the message box gets the result", async (key) => {
    {
      const input = await open();
      const there = claudeInput("");
      type(input, "fix the cache");
      const { term } = await toTerminal();
      await waitFor(() => expect(there.text).toBe("fix the cache"));
      there.text = key === "\t" || key === "\x1b[A" ? "fix the cache and its tests" : "fix";
      term.typed(key);
      const back = await toChat();
      await waitFor(() => expect(back.value).toBe(there.text));
    }
  });

  it("only deleted in the terminal, and a greyed suggestion shows: not taken for a draft", async () => {
    const input = await open();
    const there = claudeInput("");
    type(input, "fix");
    const { term } = await toTerminal();
    await waitFor(() => expect(there.text).toBe("fix"));
    there.text = 'Try "refactor <filepath>"';
    for (let i = 0; i < 3; i++) term.typed("\x7f");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("fix");
  });

  it("a slow read of the terminal: what's typed in the chat meanwhile stays", async () => {
    const input = await open();
    const there = claudeInput("");
    type(input, "fix");
    const { term } = await toTerminal();
    await waitFor(() => expect(there.text).toBe("fix"));
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    const before = reads();
    term.typed("x");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(before + 1));
    type(back, "typed meanwhile");
    there.text = "fix the terminal's";
    await act(async () => { slow.resolve(box(there.text!)); await slow.promise; });
    await settled();
    expect(back.value).toBe("typed meanwhile");
    expect(localStorage.getItem("draft:t1")).toBe("typed meanwhile");
    // The terminal's draft isn't taken for the chat's copy: a send leaves it.
    claudeInput(there.text);
    fireEvent.keyDown(back, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("keys")).toEqual([]);
  });

  it("typing in the terminal while the chat's draft is on its way there: Sheepy types nothing", async () => {
    const input = await open();
    claudeInput("");
    type(input, "from the chat");
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    const { term, id } = await toTerminal();
    await waitFor(() => expect(reads()).toBe(1));
    term.typed("a");
    // Read before that key reached it.
    await act(async () => { slow.resolve(box("")); await slow.promise; });
    await settled();
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([{ id, data: "a" }]);
  });

  it("no input box on screen when sending (a question or a menu): sent as an answer while the agent asks, else refused once", async () => {
    const { there, input } = await copied("fix the cache");
    there.text = null;
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(banner()).toMatch(/couldn't make sure this session's terminal input is empty \(it isn't on its screen: a menu may be open there\)/));
    expect(callsOf("send")).toEqual([]);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send")).toEqual([{ address: "t1", text: "fix the cache", force: false }]));
    expect(callsOf("keys")).toEqual([]);
  });

  it("no input box on screen because the agent asks a question: a send from the chat answers it, nothing pressed", async () => {
    const { there, input } = await copied("yes, the second");
    there.text = null;
    const asking = { ...CLAUDE, status: { state: "blocked" } };
    handlers.terminals = () => ({ terminals: [asking] });
    handlers.terminal = () => asking;
    emit("terminals", { terminals: [asking] });
    await settled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("send")[0]).toMatchObject({ address: "t1", text: "yes, the second" });
    expect(callsOf("keys")).toEqual([]);
    expect(banner()).toBeNull();
  });

  it("a paste's end marker in the draft is taken out, so the paste can't end early", async () => {
    const input = await open();
    claudeInput("");
    type(input, "log: \x1b[201~\x1b[A after");
    await toTerminal();
    await waitFor(() => expect(pastes().length).toBe(1));
    expect(pastes()[0].data).toBe("\x1b[200~log: \x1b[A after\x1b[201~");
  });

  it("a space at the end goes both ways (the screen doesn't show one), and only a space is typed raw", async () => {
    const input = await open();
    const there = claudeInput("Chat");
    type(input, "Chat ");
    const { term, id } = await toTerminal();
    await waitFor(() => expect(callsOf("terminal_input").length).toBe(1));
    expect(callsOf("terminal_input")[0]).toEqual({ id, data: " " });
    expect(callsOf("keys")).toEqual([]);
    there.text = "Chat terminal";
    term.typed("terminal");
    term.typed(" ");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("Chat terminal "));
  });

  it("a tab or a line break at the end of the chat's draft: not typed raw (a Tab would take a suggestion)", async () => {
    const input = await open();
    claudeInput("Chat");
    type(input, "Chat\t");
    await toTerminal();
    await settled();
    expect(callsOf("terminal_input")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
  });

  it("the message box takes the terminal's draft only over the text it was read against, and is focused", () => {
    localStorage.setItem("draft:t1", "typed meanwhile");
    const { rerender } = render(<Composer address="t1" working={false} brought={{ id: 1, text: "from the terminal", over: "before" }} />);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(input.value).toBe("typed meanwhile");
    (document.activeElement as HTMLElement | null)?.blur();
    rerender(<Composer address="t1" working={false} brought={{ id: 2, text: "from the terminal", over: "typed meanwhile" }} />);
    expect(input.value).toBe("from the terminal");
    expect(document.activeElement).toBe(input);
  });

  // Sheepy types only into Claude Code's own input: never into a shell the
  // session left behind, Kiro or Codex, nor once Claude Code is gone from it.
  const shell = { ...CLAUDE, agent: null, foreground: { name: "zsh", pid: 8, cwd: "/srv/api" }, status: null };
  const kiro = { ...CLAUDE, agent: "kiro", foreground: { name: "kiro-cli", pid: 8, cwd: "/srv/api" } };
  it.each([
    ["its agent ended, and a shell is in front now", shell, shell],
    ["Kiro in front now", kiro, kiro],
    ["listed as Claude Code, but a shell in front when asked again", CLAUDE, shell],
  ])("a terminal that isn't Claude Code's (%s): nothing typed into it", async (_name, listed, now) => {
    const input = await open();
    handlers.terminals = () => ({ terminals: [listed] });
    handlers.terminal = () => now;
    emit("terminals", { terminals: [listed] });
    await settled();
    const there = claudeInput("");
    type(input, "rm -rf build\nmake deploy");
    await toTerminal();
    await settled();
    expect(callsOf("terminal_input")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
    expect(there.text).toBe("");
    // Read only while it's listed as Claude Code, and asked again before typing.
    expect(callsOf("screen").length).toBe(listed === CLAUDE ? 1 : 0);
    expect(callsOf("terminal").length).toBe(listed === CLAUDE ? 1 : 0);
  });

  it("Codex: its draft not read, and nothing typed into its terminal", async () => {
    const input = await open({ ...CLAUDE, agent: "codex", foreground: { name: "codex", pid: 8, cwd: "/srv/api" } });
    claudeInput("");
    type(input, "from the chat");
    await toTerminal();
    await settled();
    expect(callsOf("screen")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([]);
    fireEvent.click(screen.getByText("Chat"));
    const back = (await screen.findByPlaceholderText("Message Codex")) as HTMLTextAreaElement;
    fireEvent.keyDown(back, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    // (Its screen is read after a send, but to see if another app holds it: Chat.tsx.)
    expect(callsOf("terminal")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([]);
  });

  it("a shell Sheepy left behind: shown as its terminal, and nothing typed into it", async () => {
    const left = { ...shell, labels: { "sheepy.left": "t1" } };
    localStorage.setItem("draft:t1", "rm -rf build\nmake deploy");
    serve(left);
    claudeInput("");
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(1));
    emit("pty", { id: callsOf("terminal_open")[0].id, data: btoa("$ ") });
    await settled();
    expect(callsOf("screen")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
  });
});
