// The terminal panel's hooks. React warns of hooks called in a changing
// order only once per component in a run, so this file holds this test alone.
import { expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import App from "../src/App";
import { handlers } from "./tauri";

const term = (address: string, title: string, cwd: string) => ({
  address, state: "live", agent: "claude", title, labels: {}, foreground: { name: "claude", pid: address.length + 7, cwd }, status: { state: "idle" },
});

it("opening the terminal keeps its hooks in order", async () => {
  handlers.terminals = () => ({ terminals: [term("t1", "Tune cache", "/srv/api"), term("t2", "Write docs", "/srv/shop")] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => null;
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
  try {
    render(<App />);
    await screen.findByText("Write docs");
    fireEvent.keyDown(window, { key: "1", metaKey: true });
    await waitFor(() => expect(document.querySelector(".chat-title")?.textContent).toBe("Tune cache"));
    fireEvent.keyDown(window, { key: "`", ctrlKey: true, code: "Backquote" });
    await waitFor(() => expect((document.querySelector(".shell-panel") as HTMLElement | null)?.hidden).toBe(false));
    expect(errors.filter((e) => /order of Hooks/.test(e))).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});
