// Keyboard shortcuts doing what they say in the window: each pressed through
// App's listener, with what it should change checked.
import { beforeEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

const term = (address: string, title: string, cwd: string, extra: any = {}) => ({
  address, state: "live", agent: "claude", title, labels: {}, foreground: { name: "claude", pid: address.length + 7, cwd }, status: { state: "idle" }, ...extra,
});
// Tune cache and Fix build in /srv/api, Write docs in /srv/shop; Write docs has news. `working`: that session's agent is busy.
function serve(working?: string) {
  localStorage.setItem("seen", JSON.stringify({ t1: { at: 1, turn: 1 }, t2: { at: 1, turn: 1 }, t3: { at: 1, turn: 1 } }));
  const status = (address: string) => ({ state: address === working ? "working" : "idle" });
  handlers.terminals = () => ({ terminals: [
    term("t1", "Tune cache", "/srv/api", { turn: 1, status_ms: 0, status: status("t1") }),
    term("t2", "Fix build", "/srv/api", { turn: 1, status_ms: 0, status: status("t2") }),
    term("t3", "Write docs", "/srv/shop", { turn: 4, status: { state: "done" }, status_ms: 5000 }),
  ] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
  handlers.read_file = ({ path }: any) => ({ path, size: 6, mtime: 1, text: "# Plan", data: null });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const title = () => document.querySelector(".chat-title")?.textContent;
const press = (key: string, mods: any = {}, target: any = window) => fireEvent.keyDown(target, { key, ...mods });
const unreadRows = () => document.querySelectorAll("aside.sidebar button.row.unread").length;
const line = (role: string, text: string) => JSON.stringify(role === "user"
  ? { type: "user", message: { role: "user", content: text } }
  : { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

// Opens Tune cache, with these messages in its conversation.
async function openFirst(messages: [string, string][] = []) {
  render(<App />);
  await side().findByText("Write docs");
  press("1", { metaKey: true });
  await waitFor(() => expect(title()).toBe("Tune cache"));
  await waitFor(() => expect(callsOf("follow").length).toBeGreaterThan(0));
  if (!messages.length) return;
  emit("log", { id: "session:t1", first: true, from: 0, to: 100 * messages.length,
    lines: messages.map(([role, text], i) => ({ at: i * 100, line: line(role, text) })) });
  await waitFor(() => expect(document.querySelectorAll(".conversation .msg-row").length).toBe(messages.length));
}

beforeEach(() => { localStorage.clear(); });

describe("what the shortcuts do", () => {
  it("⇧⌘F shows and hides search; so does the sidebar's search button", async () => {
    serve();
    render(<App />);
    await side().findByText("Write docs");
    press("F", { metaKey: true, shiftKey: true });
    expect(await screen.findByRole("dialog", { name: "Search conversations" })).toBeTruthy();
    press("F", { metaKey: true, shiftKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search conversations" })).toBeNull());
    fireEvent.click(side().getByRole("button", { name: "Search conversations" }));
    expect(await screen.findByRole("dialog", { name: "Search conversations" })).toBeTruthy();
  });

  it("⌘. stops a working agent, and sends nothing to an idle one", async () => {
    serve("t1");
    await openFirst();
    press(".", { metaKey: true });
    await waitFor(() => expect(callsOf("interrupt")).toEqual([{ address: "t1" }]));
    press("2", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Fix build"));
    press(".", { metaKey: true });
    await waitFor(() => expect(document.querySelector(".composer-wrap textarea")).toBeTruthy());
    expect(callsOf("interrupt")).toEqual([{ address: "t1" }]);
  });

  it("⌘G goes where the find bar's Enter goes, and ⇧⌘G where ⇧Enter goes", async () => {
    serve();
    await openFirst([["user", "alpha one"], ["assistant", "alpha two"], ["user", "alpha three"]]);
    press("f", { metaKey: true });
    const box = await screen.findByPlaceholderText("Find in this conversation");
    const count = () => document.querySelector(".find-count")?.textContent;
    // Each from the start: a new query starts the matches again.
    const fromStart = async (go: () => void) => {
      fireEvent.change(box, { target: { value: "alph" } });
      fireEvent.change(box, { target: { value: "alpha" } });
      await waitFor(() => expect(count()).toBe("– of 3"));
      go();
      await waitFor(() => expect(count()).not.toBe("– of 3"));
      return count();
    };
    const enter = await fromStart(() => press("Enter", {}, box));
    const shiftEnter = await fromStart(() => press("Enter", { shiftKey: true }, box));
    expect(enter).not.toBe(shiftEnter);
    expect(await fromStart(() => press("g", { metaKey: true }))).toBe(enter);
    expect(await fromStart(() => press("G", { metaKey: true, shiftKey: true }))).toBe(shiftEnter);
  });

  // ⇧Esc set for Mark all as read, as a person can.
  const markAllOnShiftEsc = () => localStorage.setItem("keys", JSON.stringify({ "mark-all-read": ["shift+escape"] }));

  it("an open menu has Esc wherever the focus is: ⇧Esc closes the View menu and marks nothing read", async () => {
    markAllOnShiftEsc();
    serve();
    await openFirst();
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar, names and zoom"));
    expect(document.querySelector(".view-menu .popover")).toBeTruthy();
    press("Escape", { shiftKey: true }, document.body);
    await waitFor(() => expect(document.querySelector(".view-menu .popover")).toBeNull());
    expect(unreadRows()).toBe(1);
  });

  it("with a menu open and the focus nowhere, ⌘. closes the menu and stops nothing", async () => {
    serve("t1");
    await openFirst();
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar, names and zoom"));
    expect(document.querySelector(".view-menu .popover")).toBeTruthy();
    expect(press(".", { metaKey: true, code: "Period" }, document.body)).toBe(false);
    await waitFor(() => expect(document.querySelector(".view-menu .popover")).toBeNull());
    expect(callsOf("interrupt")).toEqual([]);
  });

  it("in the file viewer, ⇧Esc is the viewer's Esc: it closes, and marks nothing read", async () => {
    markAllOnShiftEsc();
    serve();
    await openFirst([["assistant", "The plan is in /srv/shop/PLAN.md."]]);
    fireEvent.click(screen.getByText("/srv/shop/PLAN.md"));
    const viewer = await waitFor(() => { const el = document.querySelector("aside.viewer") as HTMLElement | null; expect(el).toBeTruthy(); return el!; });
    const button = viewer.querySelector("button") as HTMLButtonElement;
    press("Escape", { shiftKey: true }, button);
    await waitFor(() => expect(document.querySelector("aside.viewer")).toBeNull());
    expect(unreadRows()).toBe(1);
  });

  it("Type a message puts the keyboard in the message box", async () => {
    localStorage.setItem("keys", JSON.stringify({ "focus-message": ["ctrl+cmd+m"] }));
    serve();
    await openFirst();
    const box = await waitFor(() => { const el = document.querySelector(".composer-wrap textarea") as HTMLElement | null; expect(el).toBeTruthy(); return el!; });
    box.blur();
    press("m", { metaKey: true, ctrlKey: true }, document.body);
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("a key pressed while an input method is composing runs nothing", async () => {
    serve();
    render(<App />);
    await side().findByText("Write docs");
    expect(press("k", { metaKey: true, isComposing: true })).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull();
  });

  it("a shortcut pressed in ⌘K closes it: ⌘N there opens New session instead", async () => {
    serve();
    render(<App />);
    await side().findByText("Write docs");
    press("k", { metaKey: true });
    const query = within(await screen.findByRole("dialog", { name: "Commands" })).getByRole("combobox");
    press("n", { metaKey: true }, query);
    expect(await screen.findByLabelText("Folder")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull();
  });

  it("closing the panel while setting a shortcut leaves the shortcuts working", async () => {
    serve();
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Change the shortcut for Next session" }));
    fireEvent.mouseDown(dialog.parentElement as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
    press("k", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
  });

  it("the panel lists each group once", async () => {
    serve();
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    const headings = [...screen.getByRole("dialog", { name: "Keyboard shortcuts" }).querySelectorAll(".pop-heading")].map((h) => h.textContent);
    expect(headings.length).toBeGreaterThan(1);
    expect(headings).toEqual([...new Set(headings)]);
  });

  it("the View menu shows the zoom shortcuts as they're set", async () => {
    localStorage.setItem("keys", JSON.stringify({ "zoom-in": ["ctrl+cmd+="] }));
    serve();
    await openFirst();
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar, names and zoom"));
    expect(document.querySelector(".view-menu .pop-hint")?.textContent).toBe("⌃⌘= and ⌘- zoom, ⌘0 resets");
  });

  it("⌘1 is the first session shown: one in a folded group doesn't count", async () => {
    localStorage.setItem("folded", JSON.stringify(["local:folder:/srv/api"]));
    serve();
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Write docs"));
  });
});
