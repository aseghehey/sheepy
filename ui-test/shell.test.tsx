// The terminal panel (⌃`): a shell of the person's own where the session runs.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

function serve() {
  handlers.terminals = () => ({ terminals: [
    { address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {}, foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } },
    { address: "devhost/t2", state: "live", agent: "claude", title: "Fix build", labels: {}, foreground: { name: "claude", pid: 8, cwd: "/home/me/ws" }, status: { state: "idle" } },
  ] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected", target: "me@devhost" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const panel = () => document.querySelector("section.shell-panel") as HTMLElement | null;

describe("the terminal panel", () => {
  it("opens a shell in the session's folder with ⌃`, takes typing, and keeps it running while hidden", async () => {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByPlaceholderText("Message Claude");
    fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true });
    await waitFor(() => expect(callsOf("shell_open")[0]).toMatchObject({ machine: null, cwd: "/srv/api", cols: 80, rows: 24 }));
    const id = callsOf("shell_open")[0].id;
    expect(within(panel()!).getByText("this computer")).toBeTruthy();
    emit("pty", { id, data: btoa("% ") });
    const term = (globalThis as any).__term;
    await waitFor(() => expect(term.written.join("")).toContain("% "));
    term.typed("echo hi\r");
    await waitFor(() => expect(callsOf("terminal_input")).toEqual([{ id, data: "echo hi\r" }]));
    // Hidden, not ended; shown again, the same shell.
    fireEvent.click(screen.getByLabelText("Hide the terminal"));
    expect(panel()!.hidden).toBe(true);
    expect(callsOf("terminal_close")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Terminal panel" }));
    expect(panel()!.hidden).toBe(false);
    expect(callsOf("shell_open")).toHaveLength(1);
  });

  it("on another machine's session, a shell there over ssh; this computer's stays", async () => {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByPlaceholderText("Message Claude");
    window.dispatchEvent(new Event("sheepy:toggle-shell"));
    await waitFor(() => expect(callsOf("shell_open")).toHaveLength(1));
    fireEvent.click(await side().findByText("Fix build"));
    await waitFor(() => expect(callsOf("shell_open")[1]).toMatchObject({ machine: "devhost", cwd: "/home/me/ws" }));
    expect(within(panel()!).getByText("ssh devhost")).toBeTruthy();
    expect(callsOf("terminal_close")).toEqual([]);
  });

  it("an ended shell can be started again", async () => {
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByPlaceholderText("Message Claude");
    fireEvent.keyDown(window, { key: "`", ctrlKey: true });
    await waitFor(() => expect(callsOf("shell_open")).toHaveLength(1));
    const id = callsOf("shell_open")[0].id;
    emit("pty", { id, exit: true });
    fireEvent.click(await within(panel()!).findByText("Start again"));
    await waitFor(() => expect(callsOf("shell_open")).toHaveLength(2));
    expect(callsOf("terminal_close")).toEqual([{ id }]);
  });
});
