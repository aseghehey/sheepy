// A newer release: offered, installed with one click, or put off.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";

function base() {
  handlers.terminals = () => ({ terminals: [] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.setup_status = () => ({ herdr_core: { installed: true, version: "hc" }, encontra: { installed: true, path: "/e" }, agents: { claude: "/c", codex: null, kiro: null }, arch: "aarch64" });
}

describe("updates", () => {
  it("offers a newer release and installs it with one click", async () => {
    base();
    handlers.update_check = () => ({ current: "0.1.0", latest: "v0.2.0", newer: true });
    handlers.update_install = () => new Promise(() => {}); // restarts the app; never answers
    render(<App />);
    expect(await screen.findByText("Sheepy 0.2.0 is available.")).toBeTruthy();
    fireEvent.click(screen.getByText("Update"));
    expect(await screen.findByText(/Updating to Sheepy v0.2.0/)).toBeTruthy();
    expect(callsOf("update_install").length).toBe(1);
  });

  it("shows what's new in the release before updating, and nothing to show without notes", async () => {
    base();
    handlers.update_check = () => ({ current: "0.2.2", latest: "v0.2.3", newer: true, notes: "## What's new\n\n- Slash commands work.\n- Themes." });
    render(<App />);
    fireEvent.click(await screen.findByText("What's new"));
    expect(screen.getByText("Slash commands work.")).toBeTruthy();
    expect(screen.getByText("Themes.")).toBeTruthy();
    fireEvent.click(screen.getByText("Hide what's new"));
    expect(screen.queryByText("Themes.")).toBeNull();
  });

  it("offers no notes when the release has none", async () => {
    base();
    handlers.update_check = () => ({ current: "0.2.2", latest: "v0.2.3", newer: true, notes: null });
    render(<App />);
    expect(await screen.findByText("Sheepy 0.2.3 is available.")).toBeTruthy();
    expect(screen.queryByText("What's new")).toBeNull();
  });

  it("says why an update failed, and can try again", async () => {
    base();
    handlers.update_check = () => ({ current: "0.1.0", latest: "v0.2.0", newer: true });
    handlers.update_install = () => { throw "the download is damaged (checksum mismatch); try again."; };
    render(<App />);
    fireEvent.click(await screen.findByText("Update"));
    expect(await screen.findByText(/checksum mismatch/)).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("stays quiet when up to date, and after Later for that version", async () => {
    base();
    handlers.update_check = () => ({ current: "0.2.0", latest: "v0.2.0", newer: false });
    const { unmount } = render(<App />);
    await waitFor(() => expect(callsOf("update_check").length).toBe(1));
    expect(screen.queryByText(/is available/)).toBeNull();
    unmount();
    handlers.update_check = () => ({ current: "0.1.0", latest: "v0.2.0", newer: true });
    localStorage.setItem("update.later", "v0.2.0");
    render(<App />);
    await waitFor(() => expect(callsOf("update_check").length).toBe(2));
    expect(screen.queryByText(/is available/)).toBeNull();
  });

  it("asks again when the window comes to the front after 15 minutes, not sooner, and offers what's new then", async () => {
    base();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      handlers.update_check = () => ({ current: "0.2.6", latest: "v0.2.6", newer: false });
      render(<App />);
      await waitFor(() => expect(callsOf("update_check").length).toBe(1));
      now += 14 * 60 * 1000;
      fireEvent.focus(window);
      expect(callsOf("update_check").length).toBe(1);
      handlers.update_check = () => ({ current: "0.2.6", latest: "v0.2.7", newer: true });
      now += 60 * 1000;
      fireEvent.focus(window);
      expect(await screen.findByText("Sheepy 0.2.7 is available.")).toBeTruthy();
      expect(callsOf("update_check").length).toBe(2);
      fireEvent.focus(window);
      expect(callsOf("update_check").length).toBe(2);
    } finally { clock.mockRestore(); }
  });

  it("asks every hour", async () => {
    const every = vi.spyOn(window, "setInterval");
    try {
      base();
      handlers.update_check = () => ({ current: "0.2.6", latest: "v0.2.6", newer: false });
      render(<App />);
      await waitFor(() => expect(callsOf("update_check").length).toBe(1));
      expect(every.mock.calls.some((c) => c[1] === 3600000)).toBe(true);
      expect(every.mock.calls.some((c) => c[1] === 6 * 3600000)).toBe(false);
    } finally { every.mockRestore(); }
  });
});
