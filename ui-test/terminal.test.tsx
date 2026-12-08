// A session's own terminal screen in the chat pane.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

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
