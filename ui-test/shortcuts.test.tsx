// Keyboard shortcuts: the defaults, going between sessions, and changing them.
import { beforeEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";
// @ts-expect-error type error without @types/node package (as in vite.config.ts)
import { readFileSync } from "node:fs";
// @ts-expect-error the same
import { fileURLToPath } from "node:url";
// @ts-expect-error the same
import { dirname, join } from "node:path";

const term = (address: string, title: string, cwd: string, extra: any = {}) => ({
  address, state: "live", agent: "claude", title, labels: {}, foreground: { name: "claude", pid: address.length + 7, cwd }, status: { state: "idle" }, ...extra,
});
function serve() {
  handlers.terminals = () => ({ terminals: [term("t1", "Tune cache", "/srv/api"), term("t2", "Fix build", "/srv/api"), term("t3", "Write docs", "/srv/shop")] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => null;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const title = () => document.querySelector(".chat-title")?.textContent;
const press = (key: string, mods: any = {}, target: any = window) => fireEvent.keyDown(target, { key, ...mods });
const panel = () => within(screen.getByRole("dialog", { name: "Keyboard shortcuts" }));
// The panel lists every action: more than this many rows have a Change or Set.
const ACTION_ROWS_AT_LEAST = 20;
// styles.css has more than this many rules for the panel.
const PANEL_RULES_AT_LEAST = 5;
// The sidebar's sessions, top to bottom.
const listed = () => [...document.querySelectorAll("aside.sidebar button.row .label")].map((e) => e.textContent);
// The open session's message box, once it's drawn.
const messageBox = () => waitFor(() => {
  const el = document.querySelector(".composer-wrap textarea") as HTMLTextAreaElement | null;
  expect(el?.isConnected).toBe(true);
  return el!;
});
const unreadRows = () => document.querySelectorAll("aside.sidebar button.row.unread").length;
// Lets the tasks already queued run first: a closing dialog gives the focus
// back in a setTimeout, queued before this one.
const queuedTasks = () => new Promise((done) => setTimeout(done, 0));
// Write docs has news; the others were read. `working`: that session's agent is busy.
function withUnread(working?: string) {
  localStorage.setItem("seen", JSON.stringify({ t1: { at: 1, turn: 1 }, t2: { at: 1, turn: 1 }, t3: { at: 1, turn: 1 } }));
  const status = (address: string) => ({ state: address === working ? "working" : "idle" });
  handlers.terminals = () => ({ terminals: [
    term("t1", "Tune cache", "/srv/api", { turn: 1, status_ms: 0, status: status("t1") }),
    term("t2", "Fix build", "/srv/api", { turn: 1, status_ms: 0, status: status("t2") }),
    term("t3", "Write docs", "/srv/shop", { turn: 4, status: { state: "done" }, status_ms: 5000 }),
  ] });
}
// xterm.js is a stand-in in these tests (setup.ts): a terminal's own text field.
function terminalField() {
  const xterm = document.createElement("div");
  xterm.className = "xterm";
  const input = document.createElement("textarea");
  xterm.appendChild(input);
  document.body.appendChild(xterm);
  return input;
}

beforeEach(() => { localStorage.clear(); serve(); });

describe("keyboard shortcuts", () => {
  it("⌃Tab and ⌃⇧Tab go down and up the sidebar, round at the ends; ⌘1 and ⌘9 to the first and last", async () => {
    render(<App />);
    await side().findByText("Write docs");
    const order = listed();
    expect(order).toHaveLength(3);
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe(order[0]));
    press("Tab", { ctrlKey: true });
    await waitFor(() => expect(title()).toBe(order[1]));
    press("}", { metaKey: true, shiftKey: true, code: "BracketRight" });
    await waitFor(() => expect(title()).toBe(order[2]));
    press("Tab", { ctrlKey: true });
    await waitFor(() => expect(title()).toBe(order[0]), { timeout: 2000 });
    press("Tab", { ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(title()).toBe(order[2]));
    press("2", { metaKey: true });
    await waitFor(() => expect(title()).toBe(order[1]));
    press("9", { metaKey: true });
    await waitFor(() => expect(title()).toBe(order[2]));
  });

  it("⌥⌘A goes to the next unread session", async () => {
    localStorage.setItem("seen", JSON.stringify({ t1: { at: 1, turn: 1 }, t2: { at: 1, turn: 1 }, t3: { at: 1, turn: 1 } }));
    handlers.terminals = () => ({ terminals: [
      term("t1", "Tune cache", "/srv/api", { turn: 1, status_ms: 0 }),
      term("t2", "Fix build", "/srv/api", { turn: 1, status_ms: 0 }),
      term("t3", "Write docs", "/srv/shop", { turn: 4, status: { state: "done" }, status_ms: 5000 }),
    ] });
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    const first = listed()[0];
    await waitFor(() => expect(title()).toBe(first));
    press("å", { metaKey: true, altKey: true, code: "KeyA" });
    await waitFor(() => expect(title()).toBe("Write docs"));
  });

  it("⌘N starts a new session, ⌘/ lists the shortcuts", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("n", { metaKey: true });
    expect(await screen.findByLabelText("Folder")).toBeTruthy();
    press("Escape", {}, screen.getByLabelText("Folder"));
    press("/", { metaKey: true });
    expect(panel().getByText("Next session")).toBeTruthy();
    expect(panel().getAllByText("⌃⇥").length).toBe(1);
  });

  it("a shortcut set in the list runs its action, and the old one stops; kept across restarts; Reset brings it back", async () => {
    const { unmount } = render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Change the shortcut for Show commands" }));
    expect(panel().getByText(/Press the keys/)).toBeTruthy();
    press("p", { metaKey: true });
    await waitFor(() => expect(panel().getByText("⌘P")).toBeTruthy());
    expect(JSON.parse(localStorage.getItem("keys")!)).toEqual({ palette: ["cmd+p"] });
    fireEvent.click(panel().getByRole("button", { name: "Done" }));

    press("k", { metaKey: true });
    expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull();
    press("p", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
    press("p", { metaKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull());

    unmount();
    render(<App />);
    await side().findByText("Write docs");
    press("p", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
    press("p", { metaKey: true });
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Reset the shortcut for Show commands" }));
    expect(localStorage.getItem("keys")).toBe("{}");
    fireEvent.click(panel().getByRole("button", { name: "Done" }));
    press("k", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
  });

  it("taking another action's shortcut says so; one the Mac needs is refused; Escape cancels", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Fork this session" }));
    press("n", { metaKey: true });
    expect(await panel().findByText("⌘N now runs “Fork this session”; it was “New session…”'s.")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("keys")!)).toEqual({ "fork-session": ["cmd+n"], new: [] });

    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Restart this session" }));
    press("q", { metaKey: true });
    expect(panel().getByRole("alert").textContent).toBe("⌘Q quits Sheepy in every Mac app.");
    expect(panel().getByText(/Press the keys/)).toBeTruthy();
    press("Escape");
    expect(panel().queryByText(/Press the keys/)).toBeNull();
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("keys")!)).toEqual({ "fork-session": ["cmd+n"], new: [] });

    fireEvent.click(panel().getByRole("button", { name: "Reset all" }));
    expect(localStorage.getItem("keys")).toBe("{}");
  });

  it("a palette command without a shortcut can take one, and the palette shows it", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.change(panel().getByLabelText("Find an action or a shortcut"), { target: { value: "appearance dark" } });
    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Appearance: Dark" }));
    press("t", { metaKey: true, ctrlKey: true });
    await waitFor(() => expect(panel().getByText("⌃⌘T")).toBeTruthy());
    fireEvent.click(panel().getByRole("button", { name: "Done" }));
    press("t", { metaKey: true, ctrlKey: true });
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    press("k", { metaKey: true });
    const dark = (await screen.findByText("Appearance: Dark")).closest("button") as HTMLElement;
    expect(within(dark).getByText("⌃⌘T")).toBeTruthy();
  });

  it("while typing, only shortcuts with ⌘ or ⌃ run; a terminal keeps ⌃ keys", async () => {
    localStorage.setItem("keys", JSON.stringify({ "next-session": ["j"] }));
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    const order = listed();
    await waitFor(() => expect(title()).toBe(order[0]));
    const box = await waitFor(() => { const el = document.querySelector(".composer-wrap textarea") as HTMLTextAreaElement | null; expect(el).toBeTruthy(); return el!; });
    press("j", {}, box);
    expect(title()).toBe(order[0]);
    press("j");
    await waitFor(() => expect(title()).toBe(order[1]));
    // The new session's own message box: ⌘ keys run from it.
    const box2 = await waitFor(() => { const el = document.querySelector(".composer-wrap textarea") as HTMLTextAreaElement | null; expect(el?.isConnected).toBe(true); return el!; });
    press("k", { metaKey: true }, box2);
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
    press("k", { metaKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull());

    // A terminal: ⌃ keys are the shell's.
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const input = document.createElement("textarea");
    xterm.appendChild(input);
    document.body.appendChild(xterm);
    press("Tab", { ctrlKey: true, shiftKey: true }, input);
    expect(title()).toBe(order[1]);
    // …but ⌃` is the panel's own, and ⌘ keys still run.
    press("`", { ctrlKey: true, code: "Backquote" }, input);
    await waitFor(() => expect((document.querySelector(".shell-panel") as HTMLElement).hidden).toBe(false));
    press("k", { metaKey: true }, input);
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
    xterm.remove();
  });
});

describe("where shortcuts run, and the keyboard's focus", () => {
  it("a shortcut without ⌘ or ⌃ never runs while typing or in a terminal, whichever action it has", async () => {
    localStorage.setItem("keys", JSON.stringify({ "mark-all-read": ["m"], shell: ["t"] }));
    withUnread();
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe(listed()[0]));
    const box = await messageBox();
    expect(press("m", {}, box)).toBe(true);
    expect(unreadRows()).toBe(1);
    const shell = terminalField();
    expect(press("t", {}, shell)).toBe(true);
    expect(document.querySelector(".shell-panel")).toBeNull();
    shell.parentElement!.remove();
    // Outside a text field, M is the shortcut.
    expect(press("m", {}, document.body)).toBe(false);
    await waitFor(() => expect(unreadRows()).toBe(0));
  });

  it("⇧Esc is Esc in the message box and in a dialog; ⇧⌘A marks every session read, even while typing", async () => {
    withUnread("t1");
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
    const box = await messageBox();
    press("Escape", { shiftKey: true }, box);
    await waitFor(() => expect(callsOf("interrupt")).toEqual([{ address: "t1" }]));
    expect(unreadRows()).toBe(1);

    window.dispatchEvent(new Event("sheepy:close-session"));
    const ask = await screen.findByRole("alertdialog");
    const cancel = within(ask).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    press("Escape", { shiftKey: true }, cancel);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(unreadRows()).toBe(1);

    press("Escape", { shiftKey: true }, document.body);
    expect(unreadRows()).toBe(1);
    press("A", { metaKey: true, shiftKey: true }, await messageBox());
    await waitFor(() => expect(unreadRows()).toBe(0));
  });

  it("⌘. in a dialog is its Cancel: it closes it, and the working agent goes on", async () => {
    withUnread("t1");
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
    await messageBox();
    window.dispatchEvent(new Event("sheepy:close-session"));
    const ask = await screen.findByRole("alertdialog");
    const cancel = within(ask).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(press(".", { metaKey: true, code: "Period" }, cancel)).toBe(false);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    press("/", { metaKey: true });
    const search = await waitFor(() => panel().getByLabelText("Find an action or a shortcut"));
    press(".", { metaKey: true, code: "Period" }, search);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
    expect(callsOf("interrupt")).toEqual([]);
    // Outside a dialog, ⌘. stops it.
    press(".", { metaKey: true, code: "Period" }, await messageBox());
    await waitFor(() => expect(callsOf("interrupt")).toEqual([{ address: "t1" }]));
  });

  it("⌘K → Keyboard shortcuts… puts the keyboard in the panel; Esc closes it without stopping the agent, and the message box gets it back", async () => {
    withUnread("t1");
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
    const box = await messageBox();
    await waitFor(() => expect(document.activeElement).toBe(box));
    press("k", { metaKey: true }, box);
    const query = within(await screen.findByRole("dialog", { name: "Commands" })).getByRole("combobox");
    fireEvent.change(query, { target: { value: "keyboard shortcuts" } });
    press("Enter", {}, query);
    const find = await panel().findByLabelText("Find an action or a shortcut");
    await queuedTasks();
    expect(document.activeElement).toBe(find);
    press("Escape", {}, find);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(callsOf("interrupt")).toEqual([]);
  });

  it("⌘K → Find in this conversation leaves the keyboard in the find box", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    const box = await messageBox();
    await waitFor(() => expect(document.activeElement).toBe(box));
    press("k", { metaKey: true }, box);
    const query = within(await screen.findByRole("dialog", { name: "Commands" })).getByRole("combobox");
    fireEvent.change(query, { target: { value: "find in this conversation" } });
    press("Enter", {}, query);
    const find = await screen.findByPlaceholderText("Find in this conversation");
    await queuedTasks();
    expect(document.activeElement).toBe(find);
  });

  it("⌘/ from the message box, then Done: the message box has the keyboard again", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    const box = await messageBox();
    await waitFor(() => expect(document.activeElement).toBe(box));
    press("/", { metaKey: true }, box);
    await waitFor(() => expect(document.activeElement).toBe(panel().getByLabelText("Find an action or a shortcut")));
    fireEvent.click(panel().getByRole("button", { name: "Done" }));
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("every control in the panel's rows can take the keyboard: none is hidden until the pointer is over it", async () => {
    // Vitest leaves CSS files empty, and jsdom can't read all of styles.css:
    // the panel's own rules are read from the file beside this test's
    // folder, wherever the tests are run from, and given to it.
    const styles: string = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
    const sheet = document.createElement("style");
    sheet.textContent = (styles.match(/[^{}]+\{[^{}]*\}/g) ?? []).filter((rule) => /shortcut/.test(rule.split("{")[0])).join("\n");
    document.head.appendChild(sheet);
    expect(sheet.sheet!.cssRules.length).toBeGreaterThan(PANEL_RULES_AT_LEAST);
    try {
      render(<App />);
      await side().findByText("Write docs");
      press("/", { metaKey: true });
      const controls = [...screen.getByRole("dialog", { name: "Keyboard shortcuts" }).querySelectorAll(".shortcut button")];
      expect(controls.length).toBeGreaterThan(ACTION_ROWS_AT_LEAST);
      const hidden = (el: Element | null): boolean => {
        for (; el; el = el.parentElement) {
          const s = getComputedStyle(el);
          if (s.display === "none" || s.visibility === "hidden") return true;
        }
        return false;
      };
      const unreachable = controls.filter(hidden).map((b) => b.getAttribute("aria-label"));
      expect(unreachable).toEqual([]);
    } finally {
      sheet.remove();
    }
  });

  it("a shortcut pressed the moment the sessions are drawn goes by them", async () => {
    // Pressed from a MutationObserver: after the rows are in the page, before React's effects run.
    const pressed = new Promise<void>((done) => {
      const watch = new MutationObserver(() => {
        if (!document.querySelector("aside.sidebar button.row")) return;
        watch.disconnect();
        press("1", { metaKey: true });
        done();
      });
      watch.observe(document.body, { childList: true, subtree: true });
    });
    render(<App />);
    await pressed;
    await waitFor(() => expect(title()).toBe(listed()[0]));
  });

  it("next unread opens a session in a folded group, and unfolds it", async () => {
    withUnread();
    localStorage.setItem("folded", JSON.stringify(["local:folder:/srv/shop"]));
    render(<App />);
    await side().findByText("Fix build");
    expect(side().queryByText("Write docs")).toBeNull();
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
    press("å", { metaKey: true, altKey: true, code: "KeyA" });
    await waitFor(() => expect(title()).toBe("Write docs"));
    expect(await side().findByText("Write docs")).toBeTruthy();
  });

  it("⌃Tab skips a session that is closing", async () => {
    handlers.close_session = () => new Promise(() => {});
    render(<App />);
    await side().findByText("Write docs");
    press("2", { metaKey: true });
    const second = listed()[1];
    await waitFor(() => expect(title()).toBe(second));
    window.dispatchEvent(new Event("sheepy:close-session"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Close session" }));
    await waitFor(() => expect(document.querySelector("aside.sidebar button.row.closing")).toBeTruthy());
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe(listed()[0]));
    press("Tab", { ctrlKey: true });
    await waitFor(() => expect(title()).toBe(listed()[2]));
  });

  it("⌘1 and ⌃Tab follow the sidebar's group order", async () => {
    localStorage.setItem("group.order", JSON.stringify({ "host:local": ["local:folder:/srv/shop", "local:folder:/srv/api"] }));
    render(<App />);
    await side().findByText("Write docs");
    expect(listed()).toEqual(["Write docs", "Tune cache", "Fix build"]);
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Write docs"));
    press("Tab", { ctrlKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
  });

  it("a shortcut's keys are the window's alone: ⌃Tab in the message box doesn't also indent the list item", async () => {
    // One session, so the message box stays as it is.
    handlers.terminals = () => ({ terminals: [term("t1", "Tune cache", "/srv/api")] });
    render(<App />);
    await side().findByText("Tune cache");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
    const box = await messageBox();
    fireEvent.change(box, { target: { value: "- item" } });
    expect(press("Tab", { ctrlKey: true }, box)).toBe(false);
    expect(box.value).toBe("- item");
    // Tab on its own still indents it.
    press("Tab", {}, box);
    await waitFor(() => expect(box.value).toBe("  - item"));
  });

  it("while a shortcut is being set, the keys pressed run nothing", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Fork this session" }));
    press("n", { metaKey: true });
    expect(await panel().findByText(/⌘N now runs “Fork this session”/)).toBeTruthy();
    expect(screen.queryByLabelText("Folder")).toBeNull();
  });

  it("a stored shortcut for an action that's gone leaves its key alone", async () => {
    localStorage.setItem("keys", JSON.stringify({ "theme-gone": ["cmd+e"], constructor: ["cmd+j"] }));
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    const box = await messageBox();
    fireEvent.change(box, { target: { value: "abc" } });
    box.setSelectionRange(0, 3);
    press("e", { metaKey: true }, box);
    await waitFor(() => expect(box.value).toBe("`abc`"));
  });

  it("⌘+ zooms in where + is its own key: the number pad, and a German keyboard", async () => {
    render(<App />);
    await side().findByText("Write docs");
    const zoom = () => JSON.parse(localStorage.getItem("view") ?? "{}").zoom ?? 1;
    press("+", { metaKey: true, code: "NumpadAdd" });
    await waitFor(() => expect(zoom()).toBe(1.1));
    press("+", { metaKey: true, code: "BracketRight" });
    await waitFor(() => expect(zoom()).toBe(1.25));
  });
});

describe("the shortcuts panel, from the keyboard and against lockouts", () => {
  const changeCommands = () => panel().getByRole("button", { name: "Change the shortcut for Show commands" });

  it("Show commands and Keyboard shortcuts can't be left without a shortcut", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Remove ⌘K from Show commands" }));
    expect(panel().getByRole("alert").textContent).toMatch(/“Show commands” needs a shortcut/);
    fireEvent.click(panel().getByRole("button", { name: "Remove ⌘/ from Keyboard shortcuts…" }));
    expect(panel().getByRole("alert").textContent).toMatch(/“Keyboard shortcuts…” needs a shortcut/);
    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Fork this session" }));
    press("k", { metaKey: true });
    expect(panel().getByRole("alert").textContent).toMatch(/“Show commands” needs a shortcut/);
    press("Escape");
    expect(localStorage.getItem("keys")).toBeNull();
    fireEvent.click(panel().getByRole("button", { name: "Done" }));
    press("k", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
  });

  it("stored shortcuts that leave Show commands and Keyboard shortcuts with none load as their defaults", async () => {
    localStorage.setItem("keys", JSON.stringify({ palette: [], shortcuts: [] }));
    render(<App />);
    await side().findByText("Write docs");
    press("k", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Commands" })).toBeTruthy();
    press("/", { metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
  });

  it("after Change, the keyboard stays in the panel: on Cancel while recording, then on Change; Esc closes it", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    changeCommands().focus();
    fireEvent.click(changeCommands());
    const cancel = panel().getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    press("p", { metaKey: true }, cancel);
    await waitFor(() => expect(document.activeElement).toBe(changeCommands()));
    expect(JSON.parse(localStorage.getItem("keys")!)).toEqual({ palette: ["cmd+p"] });
    // Cancelling with Esc ends there too.
    fireEvent.click(changeCommands());
    press("Escape", {}, document.activeElement);
    await waitFor(() => expect(document.activeElement).toBe(changeCommands()));
    press("Escape", {}, document.activeElement);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
  });

  it("Esc closes the panel wherever the focus is, and Tab goes round inside it", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    const search = panel().getByLabelText("Find an action or a shortcut");
    const done = panel().getByRole("button", { name: "Done" });
    done.focus();
    expect(press("Tab", {}, done)).toBe(false);
    expect(document.activeElement).toBe(search);
    expect(press("Tab", { shiftKey: true }, search)).toBe(false);
    expect(document.activeElement).toBe(done);
    (document.activeElement as HTMLElement).blur();
    press("Tab", {}, document.body);
    expect(document.activeElement).toBe(search);
    (document.activeElement as HTMLElement).blur();
    press("Escape", {}, document.body);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
  });

  it("taking a key a dialog uses for itself asks for it twice", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Change the shortcut for Show or hide the sidebar" }));
    press("s", { metaKey: true });
    expect(panel().getByRole("alert").textContent).toMatch(/⌘S saves the file in Agent settings.*again/);
    expect(localStorage.getItem("keys")).toBeNull();
    // Another key a dialog uses asks too.
    press("Enter", { metaKey: true });
    expect(panel().getByRole("alert").textContent).toMatch(/⌘↩ starts the first choice in New session.*again/);
    press("s", { metaKey: true });
    expect(panel().getByRole("alert").textContent).toMatch(/⌘S/);
    press("s", { metaKey: true });
    await waitFor(() => expect(JSON.parse(localStorage.getItem("keys")!)).toEqual({ sidebar: ["cmd+s"] }));
  });

  it("⇧Esc closes the panel, as Esc does", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    press("Escape", { shiftKey: true }, panel().getByLabelText("Find an action or a shortcut"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull());
  });

  it("a press another action ran by another reading moves to the new action, with a note (French ⌘&, ⌘1)", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Fork this session" }));
    press("&", { metaKey: true, code: "Digit1" });
    await waitFor(() => expect(panel().getByRole("status").textContent).toMatch(/⌘& now runs “Fork this session”; it was “Session 1 in the sidebar”'s/));
    expect(JSON.parse(localStorage.getItem("keys")!)).toEqual({ "fork-session": ["cmd+&"], "session-1": [] });
  });

  it("Show commands can't be left with only a key that doesn't run while typing", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Change the shortcut for Show commands" }));
    press("k");
    expect(panel().getByRole("alert").textContent).toMatch(/“Show commands” needs a shortcut with ⌘ or ⌃/);
    press("Escape");
    expect(localStorage.getItem("keys")).toBeNull();
  });

  it("a plain-key shortcut doesn't run in a menu picked from by typing", async () => {
    localStorage.setItem("keys", JSON.stringify({ "next-session": ["o"] }));
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe(listed()[0]));
    const menu = document.createElement("select");
    document.body.appendChild(menu);
    expect(press("o", {}, menu)).toBe(true);
    expect(title()).toBe(listed()[0]);
    menu.remove();
  });
});


describe("⌘. is Cancel in every dialog, and while the panel waits for a key", () => {
  const stops = () => { const seen = { n: 0 }; window.addEventListener("sheepy:stop", () => seen.n++); return seen; };
  const cmdDot = (target: any = window) => press(".", { metaKey: true, code: "Period" }, target);
  const openTune = async () => {
    withUnread("t1");
    render(<App />);
    await side().findByText("Write docs");
    press("1", { metaKey: true });
    await waitFor(() => expect(title()).toBe("Tune cache"));
    return messageBox();
  };

  it("closes ⌘K, New session and Agent settings from the field that has the keyboard, and stops nothing", async () => {
    const seen = stops();
    await openTune();
    press("k", { metaKey: true });
    const find = within(await screen.findByRole("dialog", { name: "Commands" })).getByRole("combobox");
    await waitFor(() => expect(document.activeElement).toBe(find));
    cmdDot(find);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Commands" })).toBeNull());
    press("n", { metaKey: true });
    const fresh = await screen.findByRole("dialog", { name: "New Claude Code session" });
    await waitFor(() => expect(fresh.contains(document.activeElement)).toBe(true));
    cmdDot(document.activeElement);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New Claude Code session" })).toBeNull());
    press(",", { metaKey: true });
    const settings = await screen.findByRole("dialog", { name: "Agent settings" });
    const host = settings.querySelector("select") as HTMLSelectElement;
    host.focus();
    cmdDot(host);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Agent settings" })).toBeNull());
    expect(seen.n).toBe(0);
  });

  it("is ⌘. whatever key Stop has: ⌘. cancels, and Stop's own key still stops", async () => {
    localStorage.setItem("keys", JSON.stringify({ stop: ["ctrl+cmd+x"] }));
    const seen = stops();
    const box = await openTune();
    window.dispatchEvent(new Event("sheepy:close-session"));
    const cancel = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    cmdDot(cancel);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    press("x", { metaKey: true, ctrlKey: true }, box);
    expect(seen.n).toBe(1);
  });

  // Dialogs of one layer stack in page order, and every dialog sits above the menus.
  it("with the focus nowhere, goes to the dialog on top: the confirmation over the panel", async () => {
    await openTune();
    window.dispatchEvent(new Event("sheepy:close-session"));
    const cancel = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    press("/", { metaKey: true }, cancel);
    await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    (document.activeElement as HTMLElement | null)?.blur();
    cmdDot(document.body);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
  });

  it("with the focus nowhere, goes to the dialog on top: Agent settings over the View menu", async () => {
    await openTune();
    fireEvent.click(screen.getByTitle("Font, width, appearance, sidebar, names and zoom"));
    press(",", { metaKey: true }, document.body);
    await screen.findByRole("dialog", { name: "Agent settings" });
    expect(document.querySelector(".view-menu .popover")).toBeTruthy();
    (document.activeElement as HTMLElement | null)?.blur();
    cmdDot(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Agent settings" })).toBeNull());
  });

  it("while the panel waits for a key, ⌘. cancels, as Esc does", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Set the shortcut for Fork this session" }));
    cmdDot();
    await waitFor(() => expect(panel().queryByRole("button", { name: "Cancel" })).toBeNull());
    expect(localStorage.getItem("keys")).toBeNull();
    expect(panel().getByRole("button", { name: "Remove ⌘. from Stop the agent" })).toBeTruthy();
  });

  it("a key that, once set, wouldn't run the action is refused with a note", async () => {
    render(<App />);
    await side().findByText("Write docs");
    press("/", { metaKey: true });
    fireEvent.click(panel().getByRole("button", { name: "Change the shortcut for Stop the agent" }));
    press("Dead", { metaKey: true, code: "BracketLeft" });
    expect(panel().getByRole("alert").textContent).toBe("That key can't be used here; try another.");
    press("Escape");
    expect(localStorage.getItem("keys")).toBeNull();
  });

  it("the close confirmation names the search shortcut as it's set", async () => {
    localStorage.setItem("keys", JSON.stringify({ search: ["alt+cmd+f"] }));
    await openTune();
    window.dispatchEvent(new Event("sheepy:close-session"));
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("you can resume it from Archived (⌥⌘F).");
  });
});
