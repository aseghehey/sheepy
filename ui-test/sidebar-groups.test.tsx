// The sidebar's groups: the person's own, the rest by folder (newest first),
// or one list, chosen in the Aa menu.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import App from "../src/App";
import { handlers } from "./tauri";

const t = (address: string, cwd: string, ms: number, labels: Record<string, string> = {}, title = "") => ({
  address, state: "live", agent: "claude", title, labels, status_ms: ms,
  foreground: { name: "claude", pid: 7, cwd }, status: { state: "idle" },
});

function serve() {
  handlers.terminals = () => ({ terminals: [
    t("t1", "/w/shop", 100, {}, "Fix checkout"),
    t("t2", "/w/api", 300, {}, "Add health check"),
    t("t3", "/w/shop", 200, {}, "Tune cache"),
    t("t4", "/w/infra", 50, { "sheepy.group": "Release week" }, "Cut the release"),
    t("t5", "/w/old", 10, { where: "Resumed / Something" }, "Old work"),
  ] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
}

const heads = () => [...document.querySelectorAll("aside.sidebar .window-toggle .label")].map((e) => e.textContent);
const rows = () => [...document.querySelectorAll("aside.sidebar .row .label")].map((e) => e.textContent);

describe("the sidebar's groups", () => {
  it("are the person's own and each folder's, the latest active first, without resumed sessions' own groups", async () => {
    serve();
    render(<App />);
    await waitFor(() => expect(rows()).toContain("Fix checkout"));
    expect(heads()).toEqual(["api", "shop", "Release week", "old"]);
    expect(rows()).toEqual(["Add health check", "Tune cache", "Fix checkout", "Cut the release", "Old work"]);
    expect(heads()).not.toContain("Resumed");
  });

  it("can be one list, newest first, the person's own groups kept", async () => {
    serve();
    render(<App />);
    await waitFor(() => expect(rows()).toContain("Fix checkout"));
    fireEvent.click(screen.getByText("Fix checkout", { selector: ".row .label" }));
    fireEvent.click(await screen.findByTitle("Font, width, appearance, sidebar and zoom"));
    fireEvent.click(screen.getByText("Newest first"));
    await waitFor(() => expect(heads()).toEqual(["Sessions", "Release week"]));
    expect(rows()).toEqual(["Add health check", "Tune cache", "Fix checkout", "Old work", "Cut the release"]);
    expect(JSON.parse(localStorage.getItem("view") ?? "{}").groupBy).toBe("none");
  });
});
