// The message box floats over the conversation, which keeps room for it.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

const claude = (address: string, extra: any = {}) => ({
  address, state: "live", agent: "claude", title: null,
  foreground: { name: "claude", pid: 100 + address.length, cwd: "/home/me/code/shop" },
  labels: {}, status: { app: "claude-code", state: "idle" }, ...extra,
});

describe("the dock", () => {
  it("holds the message box and floats over the conversation, which keeps room under its last message", async () => {
    handlers.terminals = () => ({ terminals: [claude("t1", { title: "Fix checkout" })] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.locate = () => "/h/.claude/projects/-shop/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
    render(<App />);
    fireEvent.click(await screen.findByText("Fix checkout"));
    const box = await screen.findByPlaceholderText(/Message Claude/);
    const dock = box.closest(".dock") as HTMLElement;
    expect(dock).toBeTruthy();
    const chat = dock.closest(".chat") as HTMLElement;
    expect(chat.classList.contains("docked")).toBe(true);
    // The dock sits beside the conversation (not in it), over its bottom.
    expect(dock.parentElement).toBe(chat);
    expect(chat.querySelector(".conversation .dock")).toBeNull();
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }) }] });
    await waitFor(() => expect(chat.querySelector(".conversation .dock-space")).toBeTruthy());
    // Its height is what the conversation keeps free.
    expect(chat.style.getPropertyValue("--dock-h")).toMatch(/^\d+px$/);
  });

  it("is drawn once, for the open conversation", async () => {
    handlers.terminals = () => ({ terminals: [claude("t1", { title: "Fix checkout" })] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.locate = () => null;
    render(<App />);
    fireEvent.click(await screen.findByText("Fix checkout"));
    await screen.findByPlaceholderText(/Message Claude/);
    expect(document.querySelectorAll(".dock").length).toBe(1);
  });
});
