// The sidebar's groups: the person's own, the rest by folder (newest first),
// or one list, chosen in the Aa menu.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";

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

  it("list a shell Sheepy left in its group, as a shell: its screen opens, and closing it says what ends", async () => {
    serve();
    handlers.terminals = () => ({ terminals: [
      t("t1", "/w/shop", 100, { "sheepy.group": "Release week" }, "Fix checkout"),
      { address: "t2", state: "live", title: "", status_ms: 50, status: null,
        labels: { "sheepy.group": "Release week", "sheepy.title": "Cut the release", "sheepy.left": "0412402d-2239-43de-b2a4-2e360538da88" },
        foreground: { name: "sh", argv: ["sh"], pid: 9, cwd: "/w/infra" } },
      // A shell of the person's own: not Sheepy's to list.
      { address: "t3", state: "live", title: "", labels: {}, foreground: { name: "zsh", argv: ["zsh"], pid: 8, cwd: "/w/infra" } },
    ] });
    // What Sheepy remembered of the conversation that ran there: it went on elsewhere.
    handlers.store_sessions = () => [{ session: "0412402d-2239-43de-b2a4-2e360538da88", machine: null, agent: "claude", address: "t2",
      cwd: "/w/infra", title: "Cut the release", group: "Release week", state: "quit", why: "its agent ended", holder: "L", seen: 1, changed: 1 }];
    handlers.store_apply = () => null;
    handlers.herdr_holder = () => "L";
    render(<App />);
    await waitFor(() => expect(callsOf("store_sessions").length).toBe(1));
    await waitFor(() => expect(rows()).toEqual(["Fix checkout", "Cut the release"]));
    expect(heads()).toEqual(["Release week"]);
    const row = screen.getByText("Cut the release", { selector: ".row .label" }).closest(".row")!;
    expect(within(row as HTMLElement).getByRole("img", { name: "Shell" })).toBeTruthy();
    expect(within(screen.getByText("Fix checkout", { selector: ".row .label" }).closest(".row") as HTMLElement).queryByRole("img", { name: "Shell" })).toBeNull();
    fireEvent.click(row);
    await waitFor(() => expect(callsOf("terminal_open")[0]).toMatchObject({ address: "t2" }));
    expect(screen.queryByText("Chat", { selector: ".view-switch button" })).toBeNull();
    expect(screen.queryByText(/isn't running any more/)).toBeNull();
    handlers.close_session = () => null;
    fireEvent.click(screen.getByLabelText("Close Cut the release"));
    expect(await screen.findByText("Its shell ends, with anything still running in it, and its terminal is removed.")).toBeTruthy();
    fireEvent.click(screen.getByText("Close terminal"));
    await waitFor(() => expect(callsOf("close_session")).toEqual([{ address: "t2" }]));
  });

  it("closing a group with a shell Sheepy left in it says the shell's work ends too", async () => {
    serve();
    handlers.terminals = () => ({ terminals: [
      t("t1", "/w/shop", 100, { "sheepy.group": "Release week" }, "Fix checkout"),
      { address: "t2", state: "live", title: "", status_ms: 50, status: null,
        labels: { "sheepy.group": "Release week", "sheepy.title": "Cut the release", "sheepy.left": "0412402d-2239-43de-b2a4-2e360538da88" },
        foreground: { name: "sh", argv: ["sh"], pid: 9, cwd: "/w/infra" } },
    ] });
    render(<App />);
    await waitFor(() => expect(rows()).toEqual(["Fix checkout", "Cut the release"]));
    fireEvent.click(screen.getByTitle("Close every session in Release week…"));
    expect(await screen.findByText("2 sessions end and their terminals are removed. The conversation stays in its log: you can resume it from Archived (⇧⌘F). A shell among them ends with anything still running in it.")).toBeTruthy();
  });

  it("closing a group of agents alone says nothing of a shell", async () => {
    serve();
    handlers.terminals = () => ({ terminals: [
      t("t1", "/w/shop", 100, { "sheepy.group": "Release week" }, "Fix checkout"),
      t("t4", "/w/shop", 90, { "sheepy.group": "Release week" }, "Ship it"),
    ] });
    render(<App />);
    await waitFor(() => expect(rows()).toEqual(["Fix checkout", "Ship it"]));
    fireEvent.click(screen.getByTitle("Close every session in Release week…"));
    expect(await screen.findByText("2 sessions end and their terminals are removed. The conversation stays in its log: you can resume it from Archived (⇧⌘F).")).toBeTruthy();
  });
});
