// Read and unread sessions in the sidebar.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit } from "./tauri";

const term = (address: string, title: string, state: string, status_ms: number, turn?: number) => ({
  address, state: "live", agent: "claude", title, labels: {},
  foreground: { name: "claude", pid: address.length + 10, cwd: "/srv/shop" },
  status: { app: "claude-code", state }, status_ms, turn,
});

function serve(terminals: any[]) {
  handlers.terminals = () => ({ terminals });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => null;
}
const row = (title: string) => within(document.querySelector("aside.sidebar") as HTMLElement).getByText(title).closest("button.row") as HTMLElement;

describe("read and unread sessions", () => {
  it("first time seen: a reply no one has opened is unread, a settled session isn't", async () => {
    serve([term("t1", "Fix checkout", "done", 5000, 3), term("t2", "Router work", "idle", 6000, 2)]);
    render(<App />);
    await screen.findByText("Fix checkout");
    await waitFor(() => expect(row("Fix checkout").classList.contains("unread")).toBe(true));
    expect(row("Router work").classList.contains("unread")).toBe(false);
  });

  it("stays unread once its status settles from done to idle, until it's opened", async () => {
    localStorage.setItem("seen", JSON.stringify({ t1: { at: 1000, turn: 4 }, t2: { at: 1000, turn: 1 } }));
    serve([term("t1", "Fix checkout", "done", 5000, 5), term("t2", "Router work", "idle", 900, 1)]);
    render(<App />);
    await screen.findByText("Fix checkout");
    expect(row("Fix checkout").classList.contains("unread")).toBe(true);
    emit("terminals", { terminals: [term("t1", "Fix checkout", "idle", 6000, 5), term("t2", "Router work", "idle", 900, 1)] });
    await waitFor(() => expect(row("Fix checkout").querySelector(".unread-dot")).toBeTruthy());
    fireEvent.click(row("Fix checkout"));
    await waitFor(() => expect(row("Fix checkout").classList.contains("unread")).toBe(false));
    expect(JSON.parse(localStorage.getItem("seen")!).t1.turn).toBe(5);
  });

  it("a session the agent finished since it was last seen is unread, and opening it reads it", async () => {
    localStorage.setItem("seen", JSON.stringify({ t1: { at: 1000 }, t2: { at: 9000 } }));
    serve([term("t1", "Fix checkout", "done", 5000), term("t2", "Router work", "done", 6000)]);
    render(<App />);
    await screen.findByText("Fix checkout");
    expect(row("Fix checkout").classList.contains("unread")).toBe(true);
    expect(row("Router work").classList.contains("unread")).toBe(false);
    expect(screen.getByTitle("1 unread")).toBeTruthy();
    fireEvent.click(row("Fix checkout"));
    await waitFor(() => expect(row("Fix checkout").classList.contains("unread")).toBe(false));
    expect(JSON.parse(localStorage.getItem("seen")!).t1.at).toBeGreaterThan(5000);
  });

  it("becomes unread when the agent finishes a new turn while another session is open", async () => {
    localStorage.setItem("seen", JSON.stringify({ t1: { at: 9000 }, t2: { at: 9000 } }));
    serve([term("t1", "Fix checkout", "working", 8000), term("t2", "Router work", "idle", 8000)]);
    render(<App />);
    await screen.findByText("Router work");
    fireEvent.click(row("Router work"));
    expect(row("Fix checkout").classList.contains("unread")).toBe(false);
    emit("terminals", { terminals: [term("t1", "Fix checkout", "done", Date.now() + 1000), term("t2", "Router work", "idle", 8000)] });
    await waitFor(() => expect(row("Fix checkout").classList.contains("unread")).toBe(true));
  });

  it("marks a row unread and read again from its button, and keeps it", async () => {
    serve([term("t1", "Fix checkout", "idle", 5000)]);
    render(<App />);
    await screen.findByText("Fix checkout");
    fireEvent.click(screen.getByLabelText("Mark as unread"));
    expect(row("Fix checkout").classList.contains("unread")).toBe(true);
    expect(JSON.parse(localStorage.getItem("seen")!).t1.unread).toBe(true);
    fireEvent.click(screen.getByLabelText("Mark as read"));
    expect(row("Fix checkout").classList.contains("unread")).toBe(false);
  });

  it("marks everything read from ⌘K", async () => {
    localStorage.setItem("seen", JSON.stringify({ t1: { at: 1 }, t2: { at: 1, unread: true } }));
    serve([term("t1", "Fix checkout", "done", 5000), term("t2", "Router work", "idle", 5000)]);
    render(<App />);
    await screen.findByText("Fix checkout");
    expect(document.querySelectorAll("button.row.unread").length).toBe(2);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(await screen.findByText("Mark all sessions as read"));
    await waitFor(() => expect(document.querySelectorAll("button.row.unread").length).toBe(0));
  });
});

describe("the read/unread button", () => {
  it("is an opened envelope to mark read, a closed one to mark unread", async () => {
    localStorage.setItem("seen", JSON.stringify({ t1: { at: 1 } }));
    serve([term("t1", "Fix checkout", "done", 5000), term("t2", "Router work", "idle", 5000)]);
    render(<App />);
    await screen.findByText("Fix checkout");
    const read = within(row("Fix checkout")).getByLabelText("Mark as read");
    expect(read.querySelector("svg path")).toBeTruthy();
    expect(read.querySelector("svg rect")).toBeNull();
    const unread = within(row("Router work")).getByLabelText("Mark as unread");
    expect(unread.querySelector("svg rect")).toBeTruthy();
    // No model or effort on the rows.
    expect(row("Fix checkout").querySelector(".row-model")).toBeNull();
  });
});
