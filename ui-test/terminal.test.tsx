// A session's own terminal screen in the chat pane.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { Composer } from "../src/components/Composer";
import { READ_MS } from "../src/components/draftMirror";
import { handlers, emit, callsOf, calls } from "./tauri";

const CLAUDE = { address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
  foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } };
function serve(listed: any = CLAUDE) {
  handlers.terminals = () => ({ terminals: [listed] });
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


describe("a draft typed in the terminal, brought to the chat", () => {
  // Claude Code's screen as herdr-core reads it: its input box (rules 73
  // columns wide) holding `text`, or a question in its place (null).
  const box = (text: string) => ["", "─".repeat(60) + " Tune cache ─",
    ...text.split("\n").map((l, i) => (i ? `  ${l}` : `❯\u00a0${l}`)), "─".repeat(73), "  ⏵⏵ auto mode on"].join("\n");
  const QUESTION = ["", " Do you want to run this command?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"].join("\n");
  // A stand-in for that input box: what the person types there, a test sets.
  function claudeInput(text: string | null = "") {
    const input = { text };
    handlers.screen = () => (input.text === null ? QUESTION : box(input.text));
    return input;
  }
  async function open(listed: any = CLAUDE) {
    serve(listed);
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    return (await screen.findByPlaceholderText(/Message (Claude|Codex)/)) as HTMLTextAreaElement;
  }
  const type = (input: HTMLTextAreaElement, value: string) => fireEvent.change(input, { target: { value } });
  // The terminal opened (the n-th time) and drawn.
  const toTerminal = async (n = 1) => {
    fireEvent.click(screen.getByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(n));
    const id = callsOf("terminal_open")[n - 1].id;
    emit("pty", { id, data: btoa("screen") });
    await settled();
    return { term: (globalThis as any).__term, id };
  };
  const toChat = async () => {
    fireEvent.click(screen.getByText("Chat"));
    return (await screen.findByPlaceholderText(/^(Message Claude|Answer the question above)/)) as HTMLTextAreaElement;
  };
  // Typed in the terminal: the screen shows `shown`, the keys went as `keys`.
  const typeThere = (term: any, input: { text: string | null }, shown: string, ...keys: string[]) => {
    for (const k of keys) term.typed(k);
    input.text = shown;
  };
  // Every promise already settled has run what follows it, and React has drawn the result.
  const settled = () => act(() => new Promise((r) => setTimeout(r, 0)));
  // Reads of the whole screen, as for its draft (a question card reads its last 60 lines).
  const reads = () => callsOf("screen").filter((c) => c.lines === 0).length;
  const note = () => document.querySelector(".composer-wrap .banner.info")?.textContent ?? null;
  const said = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
  const reply = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", model: "m", content: [{ type: "text", text }] } });
  const loaded = async (...lines: string[]) => {
    await waitFor(() => expect(callsOf("follow").some((c: any) => c.id === "session:t1")).toBe(true));
    emit("log", { id: "session:t1", first: true, from: 0, to: lines.length * 100, lines: lines.map((line, i) => ({ at: i * 100, line })) });
    await settled();
  };
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  };

  it("typed in the terminal: in the message box too, focused, and still in the terminal", async () => {
    await open();
    const input = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, input, "fix the cache\nand its tests", "f");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("fix the cache\nand its tests"));
    expect(document.activeElement).toBe(back);
    expect(input.text).toBe("fix the cache\nand its tests");
    // Still in the terminal, where herdr-core would hold a send from here behind it: said, until it's changed here.
    expect(note()).toBe("Brought from the terminal, where it's still typed: empty it there before you send it from here, or it's sent twice.");
    type(back, "fix the cache\nand its tests, now");
    expect(note()).toBeNull();
  });

  it("Sheepy never types into the terminal: a chat draft isn't put there, and a send from the chat goes as it is", async () => {
    const input = await open();
    claudeInput("");
    // herdr-core says Claude Code is in front, if asked: nothing stops a paste but Sheepy itself.
    handlers.terminal = () => CLAUDE;
    type(input, "from the chat");
    const { id, term } = await toTerminal();
    term.typed("x");
    const back = await toChat();
    await settled();
    expect(back.value).toBe("from the chat");
    expect(callsOf("terminal_input")).toEqual([{ id, data: "x" }]);
    const from = calls.length;
    fireEvent.keyDown(back, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("send")[0]).toEqual({ address: "t1", text: "from the chat", force: false });
    expect(calls.slice(from).map((c) => c.cmd).filter((c) => c === "screen" || c === "keys" || c === "terminal")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
  });

  it("a different draft in each: the message box keeps its own, and says the terminal has another", async () => {
    const input = await open();
    const there = claudeInput("");
    type(input, "typed in the chat");
    const { term } = await toTerminal();
    typeThere(term, there, "typed in the terminal", "t");
    const back = await toChat();
    await waitFor(() => expect(note()).toBe("The terminal has a different draft: it's still there, and this one stays."));
    expect(back.value).toBe("typed in the chat");
    // Gone once the draft here changes, or the terminal opens again.
    type(back, "typed in the chat, more");
    expect(note()).toBeNull();
    type(back, "typed in the chat");
    expect(note()).not.toBeNull();
    await toTerminal(2);
    await toChat();
    expect(note()).toBeNull();
  });

  it("the same draft in both (wrapped its own way there): left as it is, no note", async () => {
    const input = await open();
    const there = claudeInput("");
    type(input, "fix the cache");
    const { term } = await toTerminal();
    typeThere(term, there, "fix the\ncache", "x");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("fix the cache");
    expect(note()).toBeNull();
  });

  it("a draft brought from the terminal, not changed in the chat: the terminal's newer one takes its place", async () => {
    await open();
    const there = claudeInput("");
    const first = await toTerminal(1);
    typeThere(first.term, there, "fix", "fix");
    let back = await toChat();
    await waitFor(() => expect(back.value).toBe("fix"));
    const second = await toTerminal(2);
    typeThere(second.term, there, "fix the cache", " the cache");
    back = await toChat();
    await waitFor(() => expect(back.value).toBe("fix the cache"));
    // Changed in the chat since: it's the chat's own now, and stays.
    type(back, "fix the cache, mine");
    const third = await toTerminal(3);
    typeThere(third.term, there, "fix the cache now", " now");
    back = await toChat();
    await waitFor(() => expect(note()).not.toBeNull());
    expect(back.value).toBe("fix the cache, mine");
  });

  it("a long paste the terminal shows folded: not brought into the chat", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "hi[Pasted text #1 +40 lines]", "\x1b[200~a long log\x1b[201~");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("");
    expect(note()).toBeNull();
  });

  it.each(["\r", "1"])("answering a question in the terminal (%j), or emptying its draft: the chat keeps its own", async (key) => {
    const input = await open();
    const there = claudeInput(null);
    type(input, "a long draft");
    const { term } = await toTerminal();
    typeThere(term, there, "", key);
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("a long draft");
    expect(localStorage.getItem("draft:t1")).toBe("a long draft");
    expect(note()).toBeNull();
  });

  it("a brought draft sent from the terminal, as it was or with more added: the message box empties once the log shows it", async () => {
    await open();
    await loaded(said("send me"));
    const there = claudeInput("");
    const first = await toTerminal(1);
    typeThere(first.term, there, "send me", "send me");
    let back = await toChat();
    await waitFor(() => expect(back.value).toBe("send me"));
    const second = await toTerminal(2);
    typeThere(second.term, there, "", " please", "\r");
    back = await toChat();
    await settled();
    expect(back.value).toBe("send me");
    // The log grows with something else first: the older "send me" in it isn't this one.
    emit("log", { id: "session:t1", from: 100, to: 150, lines: [{ at: 100, line: reply("Done.") }] });
    expect(await screen.findByText("Done.")).toBeTruthy();
    await settled();
    expect(back.value).toBe("send me");
    emit("log", { id: "session:t1", from: 150, to: 200, lines: [{ at: 150, line: said("send me please") }] });
    await waitFor(() => expect(back.value).toBe(""));
    expect(localStorage.getItem("draft:t1")).toBeNull();
    expect(localStorage.getItem("draft.brought:t1")).toBeNull();
  });

  it("a brought draft changed in the chat, then something like it sent: the chat's stays", async () => {
    await open();
    await loaded();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "send me", "send me");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("send me"));
    type(back, "send me, edited here");
    emit("log", { id: "session:t1", from: 0, to: 100, lines: [{ at: 0, line: said("send me") }] });
    expect(await screen.findAllByText("send me")).toBeTruthy();
    await settled();
    expect(back.value).toBe("send me, edited here");
    expect(localStorage.getItem("draft.brought:t1")).toBeNull();
  });

  it("brought before the log loaded: an older message the same as it doesn't empty the message box", async () => {
    localStorage.setItem("view.term:t1", "1");
    serve();
    const there = claudeInput("");
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(1));
    emit("pty", { id: callsOf("terminal_open")[0].id, data: btoa("screen") });
    await settled();
    typeThere((globalThis as any).__term, there, "continue", "continue");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("continue"));
    await loaded(reply("Ready."), said("continue"), reply("Done."));
    expect(await screen.findByText("Done.")).toBeTruthy();
    emit("log", { id: "session:t1", from: 300, to: 400, lines: [{ at: 300, line: reply("Still here.") }] });
    expect(await screen.findByText("Still here.")).toBeTruthy();
    await settled();
    expect(back.value).toBe("continue");
  });

  it.each([["\x0b", "fix"], ["\x1b[3~", "fix"], ["\t", "fix the cache and its tests"], ["\x1b[A", "fix the cache and its tests"]])(
    "an edit in the terminal (%j: Ctrl+K, Delete, Tab, Up): the message box gets the result", async (key, result) => {
      await open();
      const there = claudeInput("fix the cache");
      const { term } = await toTerminal();
      typeThere(term, there, result, key);
      const back = await toChat();
      await waitFor(() => expect(back.value).toBe(result));
    });

  it.each([[[] as string[]], [["x", " it"]]])("deleting in the terminal (after typing %j), then a greyed suggestion shows: not taken for a draft", async (typedFirst) => {
    await open();
    const there = claudeInput("fix");
    const { term } = await toTerminal();
    typeThere(term, there, 'Try "refactor <filepath>"', ...typedFirst, "\x15");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(back.value).toBe("");
  });

  it("deleting a little of what was typed in the terminal: what's left is brought", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "hello worl", "hello", " world", "\x7f");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("hello worl"));
  });

  it("a slow read of the terminal: what's typed in the chat meanwhile stays", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    typeThere(term, there, "from the terminal", "x");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    type(back, "typed meanwhile");
    await act(async () => { slow.resolve(box("from the terminal")); await slow.promise; });
    await settled();
    expect(back.value).toBe("typed meanwhile");
    expect(note()).toBeNull();
    expect(localStorage.getItem("draft.brought:t1")).toBeNull();
  });

  it("back in the terminal before the read answered: nothing brought, nothing recorded", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    typeThere(term, there, "from the terminal", "x");
    fireEvent.click(screen.getByText("Chat"));
    await waitFor(() => expect(reads()).toBe(2));
    fireEvent.click(screen.getByText("Terminal"));
    await act(async () => { slow.resolve(box("from the terminal")); await slow.promise; });
    await settled();
    expect(localStorage.getItem("draft.brought:t1")).toBeNull();
    expect(localStorage.getItem("draft:t1")).toBeNull();
  });

  it("the session's log changed (a new one started) after a draft was brought: a message in the new one doesn't empty it", async () => {
    await open();
    await loaded(said("earlier"));
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "fix the cache", "fix the cache");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("fix the cache"));
    const NEW_LOG = "/h/.claude/projects/-srv-api/9a12402d-2239-43de-b2a4-2e360538da88.jsonl";
    handlers.locate = () => NEW_LOG;
    const moved = { ...CLAUDE, foreground: { ...CLAUDE.foreground, pid: 9 } };
    handlers.terminals = () => ({ terminals: [moved] });
    emit("terminals", { terminals: [moved] });
    await waitFor(() => expect(callsOf("follow").some((c: any) => c.file === NEW_LOG)).toBe(true));
    emit("log", { id: "session:t1", first: true, from: 0, to: 200, lines: [{ at: 0, line: reply("New start.") }, { at: 100, line: said("fix the cache please") }] });
    expect(await screen.findByText("New start.")).toBeTruthy();
    await settled();
    expect(back.value).toBe("fix the cache");
  });

  it("a read of the terminal past its time limit does nothing, even when it answers after", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout"] });
    try {
      await open();
      claudeInput("");
      const { term } = await toTerminal();
      const slow = deferred<string>();
      handlers.screen = () => slow.promise;
      term.typed("x");
      const back = await toChat();
      await waitFor(() => expect(reads()).toBe(2));
      await act(async () => { await vi.advanceTimersByTimeAsync(READ_MS - 1); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      await act(async () => { slow.resolve(box("too late")); await slow.promise; });
      await settled();
      expect(back.value).toBe("");
      expect(localStorage.getItem("draft.brought:t1")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("in time, a read just under the limit still brings the draft", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout"] });
    try {
      await open();
      claudeInput("");
      const { term } = await toTerminal();
      const slow = deferred<string>();
      handlers.screen = () => slow.promise;
      term.typed("x");
      const back = await toChat();
      await waitFor(() => expect(reads()).toBe(2));
      await act(async () => { await vi.advanceTimersByTimeAsync(READ_MS / 2); });
      await act(async () => { slow.resolve(box("just in time")); await slow.promise; });
      await waitFor(() => expect(back.value).toBe("just in time"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("a space at the end of what was typed there comes too (the screen doesn't show one)", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "Chat terminal", "Chat terminal", " ");
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("Chat terminal "));
  });

  it("clicking Terminal again while it's shown: what was typed there still comes to the chat", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "keep me", "k");
    fireEvent.click(screen.getByText("Terminal"));
    const back = await toChat();
    await waitFor(() => expect(back.value).toBe("keep me"));
  });

  it("the agent asks a question: nothing read on going back to the chat", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    const asking = { ...CLAUDE, status: { state: "blocked" } };
    handlers.terminals = () => ({ terminals: [asking] });
    emit("terminals", { terminals: [asking] });
    await settled();
    typeThere(term, there, "1", "1");
    const before = reads();
    const back = await toChat();
    await settled();
    expect(reads()).toBe(before);
    expect(back.value).toBe("");
  });

  it("asked a question while the read was on its way: nothing brought", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    typeThere(term, there, "fix it", "x");
    const back = await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    const asking = { ...CLAUDE, status: { state: "blocked" } };
    handlers.terminals = () => ({ terminals: [asking] });
    emit("terminals", { terminals: [asking] });
    await settled();
    await act(async () => { slow.resolve(box("fix it")); await slow.promise; });
    await settled();
    expect(back.value).toBe("");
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

  // Read only while Claude Code is in front: never a shell the session left
  // behind, Kiro or Codex.
  const shell = { ...CLAUDE, agent: null, foreground: { name: "zsh", pid: 8, cwd: "/srv/api" }, status: null };
  const kiro = { ...CLAUDE, agent: "kiro", foreground: { name: "kiro-cli", pid: 8, cwd: "/srv/api" } };
  const codex = { ...CLAUDE, agent: "codex", foreground: { name: "codex", pid: 8, cwd: "/srv/api" } };
  it.each([["its agent ended, and a shell is in front now", shell], ["Kiro in front now", kiro], ["Codex", codex]])(
    "a terminal that isn't Claude Code's (%s): its screen isn't read, nothing brought", async (_name, now) => {
      await open(now === codex ? codex : CLAUDE);
      handlers.terminals = () => ({ terminals: [now] });
      emit("terminals", { terminals: [now] });
      await settled();
      const there = claudeInput("");
      const { term } = await toTerminal();
      typeThere(term, there, "rm -rf build", "r");
      fireEvent.click(screen.getByText("Chat"));
      await settled();
      expect(callsOf("screen").filter((c) => c.lines === 0 && now !== codex)).toEqual([]);
      expect(callsOf("keys")).toEqual([]);
      expect((screen.getByPlaceholderText(/Message (Claude|Codex)/) as HTMLTextAreaElement).value).toBe("");
    });

  it("a shell Sheepy left behind: shown as its terminal, and its screen isn't read", async () => {
    const left = { ...shell, labels: { "sheepy.left": "t1" } };
    serve(left);
    claudeInput("");
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(1));
    emit("pty", { id: callsOf("terminal_open")[0].id, data: btoa("$ ") });
    await settled();
    expect(callsOf("screen")).toEqual([]);
  });
});
