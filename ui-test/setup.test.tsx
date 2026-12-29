// First launch: the setup screen, and encontra installed where it's missing.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";

const ready = { herdr_core: { installed: true, version: "hc 0.1.21" }, encontra: { installed: true, path: "/h/.local/bin/encontra" }, agents: { claude: "/h/bin/claude", codex: null, kiro: null }, arch: "aarch64" };
function base() {
  handlers.terminals = () => ({ terminals: [] });
  handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.ensure_encontra = () => null;
}

describe("setting Sheepy up", () => {
  it("opens on a fresh Mac and installs herdr-core, then encontra, with one button", async () => {
    base();
    let status: any = { ...ready, herdr_core: { installed: false, version: null }, encontra: { installed: false, path: null } };
    handlers.setup_status = () => status;
    handlers.setup_install = ({ item }: any) => {
      if (item === "herdr-core") status = { ...status, herdr_core: { installed: true, version: "hc 0.1.21" } };
      if (item === "encontra") status = { ...status, encontra: { installed: true, path: "/h/.local/bin/encontra" } };
      return `${item} is installed`;
    };
    render(<App />);
    expect(await screen.findByRole("dialog", { name: "Set up Sheepy" })).toBeTruthy();
    fireEvent.click(await screen.findByText("Set up"));
    await waitFor(() => expect(screen.getByText("Sheepy is ready")).toBeTruthy());
    expect(callsOf("setup_install").map((c) => c.item)).toEqual(["herdr-core", "encontra"]);
    expect(screen.getByText("Start")).toBeTruthy();
  });

  it("points to Claude Code when no agent is installed, and says what failed", async () => {
    base();
    handlers.setup_status = () => ({ ...ready, agents: {}, herdr_core: { installed: false, version: null } });
    handlers.setup_install = () => { throw "herdr-core didn't install: cannot reach releases.herdr.dev"; };
    render(<App />);
    expect(await screen.findByText(/npm install -g @anthropic-ai\/claude-code/)).toBeTruthy();
    fireEvent.click(await screen.findByText("Set up"));
    expect(await screen.findByText(/cannot reach releases.herdr.dev/)).toBeTruthy();
  });

  it("stays out of the way on a Mac that's ready, and installs encontra on machines missing it", async () => {
    base();
    handlers.setup_status = () => ready;
    handlers.ensure_encontra = ({ machine }: any) => (machine === "devdesk" ? "encontra is installed on devdesk" : null);
    render(<App />);
    expect(await screen.findByText("encontra is installed on devdesk")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Set up Sheepy" })).toBeNull();
    expect(callsOf("ensure_encontra").map((c) => c.machine).sort()).toEqual(["devdesk", null].sort());
  });

  it("opens from ⌘K to check again, and closes", async () => {
    base();
    handlers.setup_status = () => ready;
    render(<App />);
    await waitFor(() => expect(callsOf("setup_status").length).toBe(1));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(await screen.findByText("Check setup…"));
    expect(await screen.findByText("Sheepy is ready")).toBeTruthy();
    fireEvent.click(screen.getByText("Close"));
    expect(screen.queryByText("Sheepy is ready")).toBeNull();
  });
});
