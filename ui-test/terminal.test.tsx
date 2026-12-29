// A session's own terminal screen in the chat pane.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { READ_MS } from "../src/components/draftMirror";
import { handlers, emit, callsOf, calls } from "./tauri";

const CLAUDE = { address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
  foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } };
const OTHER = { ...CLAUDE, address: "t2", title: "Other one", foreground: { ...CLAUDE.foreground, pid: 17 } };
function serve(listed: any = CLAUDE) {
  const all = Array.isArray(listed) ? listed : [listed];
  handlers.terminals = () => ({ terminals: all });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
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


describe("a session's terminal whose attach ends by itself", () => {
  const LOST = "[lost the core; it keeps t1 running: hc attach t1]";
  const settled = () => act(() => new Promise((r) => setTimeout(r, 20)));
  async function openTerminal() {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    fireEvent.click(await screen.findByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(1));
  }
  // The latest view's attach ends by itself, as pty.rs says.
  const endsByItself = () => emit("pty", { id: callsOf("terminal_open").slice(-1)[0].id, exit: true, code: 0, signal: null, said: LOST, closed: false });

  it("attaches again while herdr-core says the terminal runs, and stops after a few times a minute", async () => {
    handlers.terminal = () => ({ address: "t1", state: "live" });
    await openTerminal();
    for (let n = 2; n <= 4; n++) {
      endsByItself();
      await waitFor(() => expect(callsOf("terminal_open").length).toBe(n));
      expect(callsOf("terminal_open")[n - 1]).toMatchObject({ address: "t1" });
      expect(callsOf("terminal").slice(-1)[0]).toEqual({ address: "t1" });
    }
    // Each view had its own id; the ended ones were let go.
    const ids = callsOf("terminal_open").map((o) => o.id);
    expect(new Set(ids).size).toBe(4);
    expect(screen.queryByRole("status")).toBeNull();
    // A fourth end within the minute: it says so, and attaches again only when asked.
    endsByItself();
    expect(await screen.findByText(`The terminal still runs, but its view keeps being cut off (${LOST}).`, { exact: false })).toBeTruthy();
    await settled();
    expect(callsOf("terminal_open").length).toBe(4);
    fireEvent.click(screen.getByText("Attach again"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(5));
    await waitFor(() => expect(screen.queryByText(/keeps being cut off/)).toBeNull());
  });

  it("says the terminal ended only once herdr-core says it finished, or is gone", async () => {
    handlers.terminal = () => ({ address: "t1", state: "finished", reason: "exited", exit_code: 0 });
    await openTerminal();
    endsByItself();
    expect(await screen.findByText("The terminal ended (its program exited with code 0).")).toBeTruthy();
    expect(screen.queryByText("Attach again")).toBeNull();
    await settled();
    expect(callsOf("terminal_open").length).toBe(1);
  });

  it("says a terminal herdr-core no longer has is gone, and one it can't ask about isn't called ended", async () => {
    handlers.terminal = () => { throw new Error(JSON.stringify({ error: { kind: "not_found", message: 'no terminal "t1"' } })); };
    await openTerminal();
    endsByItself();
    expect(await screen.findByText("The terminal is gone: herdr-core no longer has it.")).toBeTruthy();
    handlers.terminal = () => { throw new Error("herdr-core didn't answer"); };
    fireEvent.click(screen.getByText("Chat"));
    fireEvent.click(screen.getByText("Terminal"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(2));
    endsByItself();
    expect(await screen.findByText(/Sheepy couldn't ask herdr-core about this terminal/)).toBeTruthy();
    expect(screen.queryByText(/ended/)).toBeNull();
    expect(screen.getByText("Attach again")).toBeTruthy();
  });
});

describe("a draft typed in the terminal, shown in the chat as a note", () => {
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
    return (await screen.findByPlaceholderText(/Message (Claude|Codex|Kiro)/)) as HTMLTextAreaElement;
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
  const noteEl = () => document.querySelector(".composer-wrap .banner.info");
  // The note's text (without its close button).
  const note = () => { const el = noteEl(); return el ? (el.querySelector("span") ?? el).textContent : null; };
  // The note for a terminal draft that starts with `shown`.
  const unsent = (shown: string) => `Unsent in the terminal: “${shown}”. Send or clear it there first: a message sent from here is added to it.`;
  const said = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
  const saidWithImage = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [
    { type: "text", text }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] } });
  // Typed in the terminal, then back to the chat: the note for `text` shows.
  const noted = async (text: string, n = 1) => {
    const there = claudeInput("");
    const { term } = await toTerminal(n);
    typeThere(term, there, text, "x");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent(text)));
    return there;
  };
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

  it.each([["empty", ""], ["its own draft", "typed in the chat"], ["the same draft", "fix the cache and its tests"]])(
    "typed in the terminal, the message box %s: a note says what's unsent there, and the box stays as it was", async (_name, own) => {
      const input = await open();
      const there = claudeInput("");
      type(input, own);
      const { term } = await toTerminal();
      typeThere(term, there, "fix the cache\nand its tests", "f");
      const back = await toChat();
      await waitFor(() => expect(note()).toBe(unsent("fix the cache…")));
      expect(back.value).toBe(own);
      expect(localStorage.getItem("draft:t1") ?? "").toBe(own);
      expect(there.text).toBe("fix the cache\nand its tests");
      // It stays while the person types here: the terminal's draft is still there.
      type(back, `${own} more`);
      expect(note()).toBe(unsent("fix the cache…"));
    });

  it("Sheepy never types into the terminal or the message box, and a send from the chat goes as it is", async () => {
    const input = await open();
    const there = claudeInput("");
    // herdr-core says Claude Code is in front, if asked: nothing stops a paste but Sheepy itself.
    handlers.terminal = () => CLAUDE;
    type(input, "from the chat");
    const { id, term } = await toTerminal();
    typeThere(term, there, "x", "x");
    const back = await toChat();
    await waitFor(() => expect(note()).toBe(unsent("x")));
    expect(back.value).toBe("from the chat");
    expect(callsOf("terminal_input")).toEqual([{ id, data: "x" }]);
    const from = calls.length;
    fireEvent.keyDown(back, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("send")[0]).toEqual({ address: "t1", text: "from the chat", force: false });
    expect(calls.slice(from).map((c) => c.cmd).filter((c) => c === "screen" || c === "keys" || c === "terminal")).toEqual([]);
    expect(callsOf("keys")).toEqual([]);
    expect(callsOf("terminal_input")).toEqual([{ id, data: "x" }]);
  });

  it("the note goes once the terminal's draft is emptied there, and stays over a visit that changed nothing", async () => {
    await open();
    const there = claudeInput("");
    const first = await toTerminal(1);
    typeThere(first.term, there, "fix", "fix");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("fix")));
    // Opened and left without typing: the draft there is as it was.
    await toTerminal(2);
    await toChat();
    await settled();
    expect(reads()).toBe(3); // on opening it only: nothing typed, so nothing read on leaving
    expect(note()).toBe(unsent("fix"));
    // Typed more there: the note follows.
    const third = await toTerminal(3);
    typeThere(third.term, there, "fix the cache", " the cache");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("fix the cache")));
    const fourth = await toTerminal(4);
    typeThere(fourth.term, there, "", "\x15");
    await toChat();
    await waitFor(() => expect(reads()).toBe(7));
    await settled();
    expect(note()).toBeNull();
  });

  it("a draft that's long, has control characters or looks like markup: shown as plain text, cut short, cleaned", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, `<b>bold</b> **not bold**\x1b[31m red\x07\u202e${" word".repeat(20)}\nsecond line`, "x");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent(`<b>bold</b> **not bold** red${" word".repeat(10)} w…`)));
    expect((noteEl()!.querySelector("span") ?? noteEl()!).children.length).toBe(0);
    expect(screen.getAllByRole("status")).toContain(noteEl());
  });

  it("a draft of only invisible characters: no note", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "\u200b\u2060", "x");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(note()).toBeNull();
  });

  it("a long paste the terminal shows folded: no note", async () => {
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

  it.each(["\r", "1"])("answering a question in the terminal (%j), or emptying its draft: no note, the chat keeps its own", async (key) => {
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

  it("the note goes once the log shows a newer message from the person, whatever it says: a send takes the terminal's input", async () => {
    const input = await open();
    await loaded(said("send me"));
    const there = claudeInput("");
    type(input, "mine");
    const { term } = await toTerminal();
    typeThere(term, there, "send me", "send me");
    const back = await toChat();
    await waitFor(() => expect(note()).toBe(unsent("send me")));
    // The log grows with something else first: the older "send me" in it isn't this one.
    emit("log", { id: "session:t1", from: 100, to: 150, lines: [{ at: 100, line: reply("Done.") }] });
    expect(await screen.findByText("Done.")).toBeTruthy();
    await settled();
    expect(note()).toBe(unsent("send me"));
    // A newer message, even one without the draft's text in it (the log leaves out a pasted image's "[Image #1]").
    emit("log", { id: "session:t1", from: 150, to: 200, lines: [{ at: 150, line: said("something else") }] });
    await waitFor(() => expect(note()).toBeNull());
    expect(back.value).toBe("mine");
    expect(there.text).toBe("send me");
  });

  it("a draft with a pasted image, sent: the note goes", async () => {
    await open();
    await loaded(said("earlier"));
    await noted("[Image #1] what is this");
    emit("log", { id: "session:t1", from: 100, to: 200, lines: [{ at: 100, line: saidWithImage("[Image #1] what is this please") }] });
    expect(await screen.findAllByText("what is this please")).not.toEqual([]);
    await waitFor(() => expect(note()).toBeNull());
  });

  it("noted before the log loaded: once it loads, a message from the person in it clears the note (it can't be told older)", async () => {
    localStorage.setItem("view.term:t1", "1");
    serve();
    const there = claudeInput("");
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("terminal_open").length).toBe(1));
    emit("pty", { id: callsOf("terminal_open")[0].id, data: btoa("screen") });
    await settled();
    typeThere((globalThis as any).__term, there, "continue", "continue");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("continue")));
    await loaded(reply("Ready."));
    expect(await screen.findByText("Ready.")).toBeTruthy();
    await settled();
    expect(note()).toBe(unsent("continue"));
    emit("log", { id: "session:t1", from: 100, to: 200, lines: [{ at: 100, line: said("continue") }] });
    await waitFor(() => expect(note()).toBeNull());
  });

  it("a new session (no log yet): the first message in the log that then starts clears the note", async () => {
    let file: string | null = null;
    serve();
    handlers.locate = () => file;
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByPlaceholderText(/Message Claude/);
    await noted("fix the cache");
    // The chat sends "please"; herdr-core adds it to the draft; Claude Code writes its log's first line.
    file = "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
    await waitFor(() => expect(callsOf("follow").some((c: any) => c.id === "session:t1" && c.file === file)).toBe(true), { timeout: 4000 });
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: said("fix the cache please") }] });
    await waitFor(() => expect(note()).toBeNull());
  }, 10000);

  it("a send from the chat while the read was on its way: no note after", async () => {
    await open();
    await loaded(said("earlier"));
    claudeInput("");
    const { term } = await toTerminal();
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    term.typed("f");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    emit("log", { id: "session:t1", from: 100, to: 200, lines: [{ at: 100, line: said("fix it please") }] });
    expect(await screen.findAllByText("fix it please")).not.toEqual([]);
    await act(async () => { slow.resolve(box("fix it")); await slow.promise; });
    await settled();
    expect(note()).toBeNull();
  });

  it("a send from the chat lands: the note goes; one that fails leaves it", async () => {
    await open();
    await noted("fix the cache");
    const input = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    handlers.send = () => { throw new Error("herdr-core isn't answering"); };
    type(input, "please");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    await settled();
    expect(note()).toBe(unsent("fix the cache"));
    handlers.send = () => null;
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(2));
    expect(callsOf("send")[1]).toEqual({ address: "t1", text: "please", force: false });
    await waitFor(() => expect(note()).toBeNull());
  });

  it("the note can be dismissed, and stays dismissed", async () => {
    await open([CLAUDE, OTHER]);
    await noted("fix the cache");
    fireEvent.click(within(noteEl() as HTMLElement).getByRole("button", { name: "Dismiss" }));
    expect(note()).toBeNull();
    fireEvent.click(side().getByText("Other one"));
    await waitFor(() => expect(document.querySelector(".chat-title")?.textContent).toBe("Other one"));
    fireEvent.click(side().getByText("Tune cache"));
    await screen.findByPlaceholderText(/Message Claude/);
    await settled();
    expect(note()).toBeNull();
  });

  it("another session, then back: the note is still there, and the terminal isn't read again", async () => {
    await open([CLAUDE, OTHER]);
    const there = await noted("fix the cache");
    const before = reads();
    fireEvent.click(side().getByText("Other one"));
    await waitFor(() => expect(document.querySelector(".chat-title")?.textContent).toBe("Other one"));
    expect(note()).toBeNull();
    fireEvent.click(side().getByText("Tune cache"));
    await screen.findByPlaceholderText(/Message Claude/);
    await settled();
    expect(note()).toBe(unsent("fix the cache"));
    expect(there.text).toBe("fix the cache");
    expect(reads()).toBe(before);
  });

  it("a sub-agent's view, then back: the note is still there", async () => {
    localStorage.setItem("feature:sidebarSubagents", "on");
    serve();
    handlers.subagents = () => [{ id: "a1", file: "/h/.claude/projects/-srv-api/s1/subagents/agent-a1.jsonl", size: 10, mtime: 999,
      meta: { description: "Task 1", agentType: "general-purpose", finished: false } }];
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByPlaceholderText(/Message Claude/);
    await noted("fix the cache");
    fireEvent.click(await side().findByText(/^1 sub-agent$/));
    fireEvent.click(side().getByText("Task 1"));
    await screen.findByText("A sub-agent's conversation, read-only.");
    // The sub-agent's own log has the person's (the parent's) prompt in it: not a send from this session.
    emit("log", { id: callsOf("follow").slice(-1)[0].id, first: true, from: 0, to: 100, lines: [{ at: 0, line: said("look into the cache") }] });
    await settled();
    fireEvent.click(side().getByText("Tune cache"));
    await screen.findByPlaceholderText(/Message Claude/);
    await settled();
    expect(note()).toBe(unsent("fix the cache"));
  });

  it.each([["\t", "fix the cache and its tests"], ["\x1b[A", "fix the cache and its tests"]])(
    "a key that puts text in, in the terminal (%j: Tab, Up): the note shows the result", async (key, result) => {
      await open();
      const there = claudeInput("fix the cache");
      const { term } = await toTerminal();
      typeThere(term, there, result, key);
      await toChat();
      await waitFor(() => expect(note()).toBe(unsent(result)));
    });

  it.each([["\x0b"], ["\x1b[3~"]])("deleting in the terminal (%j: Ctrl+K, Delete) from a draft noted before: the note shows what's left", async (key) => {
    await open();
    const there = await noted("fix the cache");
    const { term } = await toTerminal(2);
    typeThere(term, there, "fix", key);
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("fix")));
  });

  it("deleting in the terminal from text Sheepy didn't see typed: no note (it can't be told from a suggestion)", async () => {
    await open();
    const there = claudeInput("fix the cache");
    const { term } = await toTerminal();
    typeThere(term, there, "fix", "\x0b");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(note()).toBeNull();
  });

  it.each([[[] as string[]], [["x", " it"]]])("deleting in the terminal (after typing %j), then a greyed suggestion shows: no note", async (typedFirst) => {
    await open();
    const there = claudeInput("fix");
    const { term } = await toTerminal();
    typeThere(term, there, 'Try "refactor <filepath>"', ...typedFirst, "\x15");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(note()).toBeNull();
  });

  it("deleting a little of what was typed in the terminal: the note shows what's left", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "hello worl", "hello", " world", "\x7f");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("hello worl")));
  });

  it("a slow read of the terminal: what's typed in the chat meanwhile stays, and the note comes", async () => {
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
    expect(note()).toBe(unsent("from the terminal"));
  });

  it("back in the terminal before the read answered: no note, then or after", async () => {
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
    await toChat();
    await settled();
    expect(note()).toBeNull();
    expect(localStorage.getItem("draft:t1")).toBeNull();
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
      expect(note()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a read of the terminal that fails: the note stays as it was", async () => {
    await open();
    const there = claudeInput("");
    const first = await toTerminal(1);
    typeThere(first.term, there, "keep me noted", "k");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("keep me noted")));
    const second = await toTerminal(2);
    handlers.screen = () => { throw new Error("the session's machine went away"); };
    second.term.typed("x");
    await toChat();
    await waitFor(() => expect(reads()).toBe(4));
    await settled();
    expect(note()).toBe(unsent("keep me noted"));
  });

  it("in time, a read just under the limit still shows the note", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout"] });
    try {
      await open();
      claudeInput("");
      const { term } = await toTerminal();
      const slow = deferred<string>();
      handlers.screen = () => slow.promise;
      term.typed("x");
      await toChat();
      await waitFor(() => expect(reads()).toBe(2));
      await act(async () => { await vi.advanceTimersByTimeAsync(READ_MS / 2); });
      await act(async () => { slow.resolve(box("just in time")); await slow.promise; });
      await waitFor(() => expect(note()).toBe(unsent("just in time")));
    } finally {
      vi.useRealTimers();
    }
  });

  it("clicking Terminal again while it's shown: what was typed there is still noted", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "keep me", "k");
    fireEvent.click(screen.getByText("Terminal"));
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("keep me")));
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
    await toChat();
    await settled();
    expect(reads()).toBe(before);
    expect(note()).toBeNull();
  });

  it("asked a question while the read was on its way: no note", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    const slow = deferred<string>();
    handlers.screen = () => slow.promise;
    typeThere(term, there, "fix it", "x");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    const asking = { ...CLAUDE, status: { state: "blocked" } };
    handlers.terminals = () => ({ terminals: [asking] });
    emit("terminals", { terminals: [asking] });
    await settled();
    await act(async () => { slow.resolve(box("fix it")); await slow.promise; });
    await settled();
    expect(note()).toBeNull();
  });

  // Read only while Claude Code is in front: never a shell the session left
  // behind, Kiro or Codex.
  const shell = { ...CLAUDE, agent: null, foreground: { name: "zsh", pid: 8, cwd: "/srv/api" }, status: null };
  const kiro = { ...CLAUDE, agent: "kiro", foreground: { name: "kiro-cli", pid: 8, cwd: "/srv/api" } };
  const codex = { ...CLAUDE, agent: "codex", foreground: { name: "codex", pid: 8, cwd: "/srv/api" } };
  it.each([["its agent ended, and a shell is in front now", shell], ["Kiro in front now", kiro], ["Codex", codex]])(
    "a terminal that isn't Claude Code's (%s): its screen isn't read, no note", async (_name, now) => {
      await open(now === codex ? codex : CLAUDE);
      handlers.terminals = () => ({ terminals: [now] });
      emit("terminals", { terminals: [now] });
      await settled();
      const there = claudeInput("");
      const { term } = await toTerminal();
      typeThere(term, there, "rm -rf build", "r");
      fireEvent.click(screen.getByText("Chat"));
      await settled();
      expect(reads()).toBe(0);
      expect(callsOf("keys")).toEqual([]);
      expect((screen.getByPlaceholderText(/Message (Claude|Codex|Kiro)/) as HTMLTextAreaElement).value).toBe("");
      expect(note()).toBeNull();
    });

  // In front of the same process as Claude Code was: only the agent tells them apart.
  const samePid = (t: any) => ({ ...t, foreground: { ...t.foreground, pid: CLAUDE.foreground.pid } });
  it.each([["a shell", samePid(shell)], ["Kiro", samePid(kiro)], ["Codex", samePid(codex)], ["the session ended (not live)", { ...CLAUDE, state: "exited" }],
    ["Claude Code started again (another process)", { ...CLAUDE, foreground: { ...CLAUDE.foreground, pid: 9 } }]])(
    "listed with %s in front now: the note goes", async (_name, now) => {
      await open();
      await noted("fix it");
      handlers.terminals = () => ({ terminals: [now] });
      emit("terminals", { terminals: [now] });
      await waitFor(() => expect(note()).toBeNull());
    });

  it("the session missing from one listing: the note stays", async () => {
    await open();
    await noted("fix the cache");
    emit("terminals", { terminals: [] });
    await settled();
    emit("terminals", { terminals: [CLAUDE] });
    await settled();
    expect(note()).toBe(unsent("fix the cache"));
  });

  it.each(["\x1b[Z", "\x0f", "\x14", "\x12", "\x0c", "\x1b[2~", "\x1bOP", "\x1b[15~", "\x1b[0n", "\x1b[12;5R", "\x1b]11;rgb:0000/0000/0000\x1b\\"])(
    "a key or terminal reply that puts no text in (%j), over a greyed suggestion: no note, and no read on leaving", async (key) => {
      await open();
      claudeInput('Try "refactor <filepath>"');
      const { term } = await toTerminal();
      term.typed(key);
      await toChat();
      await settled();
      expect(reads()).toBe(1);
      expect(note()).toBeNull();
    });

  it.each([['Try "refactor <filepath>"'], ["run the tests"]])("a greyed suggestion (%j) there on opening, then Backspace: no note", async (suggestion) => {
    await open();
    claudeInput(suggestion);
    const { term } = await toTerminal();
    term.typed("\x7f");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(note()).toBeNull();
  });

  it.each([['Try "refactor <filepath>"'], ["run the tests"]])("typed, then deleted it all in the terminal (a suggestion, %j, shows): the note goes", async (suggestion) => {
    await open();
    const there = await noted("fix");
    const { term } = await toTerminal(2);
    typeThere(term, there, suggestion, " it", "\x15");
    await toChat();
    await waitFor(() => expect(reads()).toBe(4));
    await waitFor(() => expect(note()).toBeNull());
  });

  it("typed, then deleted what was typed: the draft before is still there, and noted", async () => {
    await open();
    const there = await noted("fix");
    const { term } = await toTerminal(2);
    typeThere(term, there, "fix", " it", "\x7f", "\x7f", "\x7f");
    await toChat();
    await waitFor(() => expect(reads()).toBe(4));
    await settled();
    expect(note()).toBe(unsent("fix"));
  });

  it("the opening read failed, then one Backspace: the note for a draft still there stays", async () => {
    await open();
    const there = await noted("fix the cache");
    handlers.screen = () => { throw new Error("ssh hiccup"); };
    const { term } = await toTerminal(2);
    claudeInput("fix the cach");
    term.typed("\x7f");
    await toChat();
    await waitFor(() => expect(reads()).toBe(4));
    await settled();
    expect(there.text).toBe("fix the cache");
    expect(note()).toBe(unsent("fix the cache"));
  });

  it("the opening read failed, then deleted it all, and Claude Code's placeholder shows: the note goes", async () => {
    await open();
    await noted("fix the cache");
    handlers.screen = () => { throw new Error("ssh hiccup"); };
    const { term } = await toTerminal(2);
    claudeInput('Try "refactor <filepath>"');
    term.typed("\x15");
    await toChat();
    await waitFor(() => expect(reads()).toBe(4));
    await waitFor(() => expect(note()).toBeNull());
  });

  it("deleting, then taking a prompt from history (Up): the note shows it", async () => {
    await open();
    const there = claudeInput("");
    const { term } = await toTerminal();
    typeThere(term, there, "an older prompt", "\x7f", "\x1b[A");
    await toChat();
    await waitFor(() => expect(note()).toBe(unsent("an older prompt")));
  });

  it("keys that put text in, the box then as it was on opening (a suggestion, Up then Down): no note", async () => {
    await open();
    claudeInput("run the tests");
    const { term } = await toTerminal();
    term.typed("\x1b[A");
    term.typed("\x1b[B");
    await toChat();
    await waitFor(() => expect(reads()).toBe(2));
    await settled();
    expect(note()).toBeNull();
  });

  it("clicking Chat while the chat is shown: the terminal isn't read again", async () => {
    await open();
    const there = await noted("x");
    there.text = 'Try "run the tests"';
    const before = reads();
    fireEvent.click(screen.getByText("Chat"));
    await settled();
    expect(reads()).toBe(before);
    expect(note()).toBe(unsent("x"));
  });

  it("the terminal drawing many times: read once on opening", async () => {
    await open();
    claudeInput("");
    const { id } = await toTerminal();
    for (const part of ["more", "and more", "redrawn"]) emit("pty", { id, data: btoa(part) });
    await settled();
    expect(reads()).toBe(1);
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
