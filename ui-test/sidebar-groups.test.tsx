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
  it("are the person's own and each folder's, in an order that stays put, without resumed sessions' own groups", async () => {
    serve();
    render(<App />);
    await waitFor(() => expect(rows()).toContain("Fix checkout"));
    // The person's own first, then folders by name; sessions as they started (here, by address).
    expect(heads()).toEqual(["Release week", "api", "old", "shop"]);
    expect(rows()).toEqual(["Cut the release", "Add health check", "Old work", "Fix checkout", "Tune cache"]);
    expect(heads()).not.toContain("Resumed");
  });

  it("show one sign per row: a dot only while a session works or needs you", async () => {
    serve();
    handlers.terminals = () => ({ terminals: [
      { ...t("t1", "/w/shop", 100, {}, "Idle one"), status: { state: "idle" } },
      { ...t("t2", "/w/shop", 90, {}, "Done one"), status: { state: "done" } },
      { ...t("t3", "/w/shop", 80, {}, "Busy one"), status: { state: "working" } },
      { ...t("t4", "/w/shop", 70, {}, "Asking one"), status: { state: "blocked" } },
    ] });
    render(<App />);
    await waitFor(() => expect(rows()).toContain("Asking one"));
    const dotOf = (name: string) => screen.getByText(name, { selector: ".row .label" }).closest(".row")!.querySelector(".dot");
    expect(dotOf("Idle one")).toBeNull();
    expect(dotOf("Done one")).toBeNull();
    expect(dotOf("Busy one")!.className).toContain("dot-working");
    expect(dotOf("Asking one")!.className).toContain("dot-blocked");
  });

  it("can be one list, newest first, the person's own groups kept", async () => {
    serve();
    render(<App />);
    await waitFor(() => expect(rows()).toContain("Fix checkout"));
    fireEvent.click(screen.getByText("Fix checkout", { selector: ".row .label" }));
    fireEvent.click(await screen.findByTitle("Font, width, appearance, sidebar, names and zoom"));
    fireEvent.click(screen.getByText("Newest first"));
    await waitFor(() => expect(heads()).toEqual(["Sessions", "Release week"]));
    expect(rows()).toEqual(["Add health check", "Tune cache", "Fix checkout", "Old work", "Cut the release"]);
    expect(JSON.parse(localStorage.getItem("view") ?? "{}").groupBy).toBe("none");
  });
});
