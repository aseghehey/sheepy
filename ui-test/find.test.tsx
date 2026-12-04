// ⌘F: just the searched-for words highlighted, the current match apart.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

// The window's text highlights (CSS Custom Highlights), which jsdom lacks.
const painted = new Map<string, string[]>();
beforeEach(() => {
  (globalThis as any).Highlight = class { ranges: Range[]; constructor(...r: Range[]) { this.ranges = r; } };
  (globalThis as any).CSS = { highlights: {
    set: (k: string, h: any) => painted.set(k, h.ranges.map((r: Range) => r.toString())),
    delete: (k: string) => painted.delete(k),
  } };
});
afterEach(() => { painted.clear(); delete (globalThis as any).Highlight; delete (globalThis as any).CSS; });

function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
}
const line = (role: string, text: string) => JSON.stringify(role === "user"
  ? { type: "user", message: { role: "user", content: text } }
  : { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

describe("find in a conversation", () => {
  it("highlights only the matching words, and the current match apart", async () => {
    serve();
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t1", first: true, from: 0, to: 300, lines: [
      { at: 0, line: line("user", "Fix the checkout timeout") },
      { at: 100, line: line("assistant", "The checkout timeout came from the retry loop. Checkout works now.") },
    ] });
    await screen.findByText(/came from the retry loop/);
    fireEvent.click(screen.getByTitle("Find in this conversation (⌘F)"));
    fireEvent.change(screen.getByPlaceholderText("Find in this conversation"), { target: { value: "checkout" } });
    fireEvent.keyDown(screen.getByPlaceholderText("Find in this conversation"), { key: "Enter" });
    await waitFor(() => expect((painted.get("sheepy-find-current") ?? []).length).toBeGreaterThan(0));
    const all = [...(painted.get("sheepy-find") ?? []), ...(painted.get("sheepy-find-current") ?? [])];
    expect(all.map((t) => t.toLowerCase())).toEqual(["checkout", "checkout", "checkout"]);
    // No bolded words: the messages themselves aren't changed.
    expect(document.querySelector(".conversation strong")).toBeNull();
  });

  it("clears the highlights when find closes", async () => {
    serve();
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: line("user", "find me") }] });
    await screen.findByText("find me");
    fireEvent.click(screen.getByTitle("Find in this conversation (⌘F)"));
    fireEvent.change(screen.getByPlaceholderText("Find in this conversation"), { target: { value: "find" } });
    await waitFor(() => expect([...(painted.get("sheepy-find") ?? []), ...(painted.get("sheepy-find-current") ?? [])]).toEqual(["find"]));
    fireEvent.keyDown(screen.getByPlaceholderText("Find in this conversation"), { key: "Escape" });
    await waitFor(() => expect(painted.has("sheepy-find")).toBe(false));
  });
});

describe("the person's own messages", () => {
  const COMMAND = 'for spec in a:1,2; do f=${spec%%:*}; for l in ${${spec#*:}//,/ }; do echo "$f"; done; done\n# **not bold**\n_still_ as typed';

  async function open(text: string) {
    serve();
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
    await waitFor(() => expect(callsOf("follow").length).toBe(1));
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [{ at: 0, line: line("user", text) }] });
    await waitFor(() => expect(document.querySelector(".bubble .md.typed, .bubble .plain")).toBeTruthy());
    return document.querySelector(".bubble .md.typed, .bubble .plain") as HTMLElement;
  }

  it("show exactly as typed: no Markdown, line breaks kept", async () => {
    const plain = await open(COMMAND);
    expect(plain.textContent).toBe(COMMAND);
    expect(document.querySelector(".bubble em, .bubble strong, .bubble h1")).toBeNull();
  });

  it("mark what's searched for where the window can't highlight it", async () => {
    delete (globalThis as any).Highlight;
    delete (globalThis as any).CSS;
    await open("Fix the *checkout* timeout");
    fireEvent.click(screen.getByTitle("Find in this conversation (⌘F)"));
    fireEvent.change(screen.getByPlaceholderText("Find in this conversation"), { target: { value: "checkout" } });
    await waitFor(() => expect([...document.querySelectorAll(".bubble .plain mark")].map((m) => m.textContent)).toEqual(["checkout"]));
    expect(document.querySelector(".bubble .plain")!.textContent).toBe("Fix the *checkout* timeout");
  });
});
