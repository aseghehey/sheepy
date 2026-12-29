// The conversation's list: its header and footer stay put as the
// conversation grows (made anew, the list remounted and measured them on
// every message, which showed as blank flashes while scrolling).
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";

const LOG = "/h/.claude/projects/-srv-api/00000000-0000-4000-8000-000000000019.jsonl";
function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => LOG;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const line = (at: number, r: any) => ({ at, line: JSON.stringify(r) });
const say = (uuid: string, text: string) => ({ type: "user", uuid, message: { role: "user", content: text } });
const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });

describe("the conversation's list", () => {
  it("keeps its header and footer as messages come", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("follow").some((c: any) => c.id === "session:t1" && !c.plain)).toBe(true));
    emit("log", { id: "session:t1", first: true, from: 500, to: 600, truncated: true, lines: [line(500, say("u1", "Find the slow query")), line(550, reply("a1", "It's the join."))] });
    await screen.findByText("It's the join.");
    const footer = document.querySelector(".dock-space");
    const header = screen.getByRole("button", { name: "Load earlier messages" });
    expect(footer).toBeTruthy();
    emit("log", { id: "session:t1", from: 600, to: 700, lines: [line(600, say("u2", "Fix it")), line(650, reply("a2", "Fixed."))] });
    await screen.findByText("Fixed.");
    expect(document.querySelector(".dock-space")).toBe(footer);
    expect(screen.getByRole("button", { name: "Load earlier messages" })).toBe(header);
  });

  it("draws well ahead above, so a fast scroll up doesn't come to blank space", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await waitFor(() => expect(callsOf("follow").some((c: any) => c.id === "session:t1" && !c.plain)).toBe(true));
    emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: [line(0, say("u1", "Find the slow query"))] });
    await screen.findByText("Find the slow query");
    const props = (globalThis as any).__virtuoso;
    expect(props.increaseViewportBy.top).toBeGreaterThanOrEqual(3000);
    expect(props.minOverscanItemCount.top).toBeGreaterThanOrEqual(10);
    expect(props.defaultItemHeight).toBeGreaterThan(0);
  });
});

describe("a message's Markdown", () => {
  it("is made once, and taken as kept when the message comes back into view", async () => {
    const { Markdown, markdownBuilds } = await import("../src/components/Markdown");
    const text = "A `join` on **orders**:\n\n```sql\nselect 1;\n```\n";
    const before = markdownBuilds();
    const first = render(<Markdown text={text} />);
    expect(first.container.querySelector("strong")?.textContent).toBe("orders");
    first.unmount();
    const again = render(<Markdown text={text} />);
    expect(again.container.querySelector("code.hljs, pre code")).toBeTruthy();
    expect(markdownBuilds() - before).toBe(1);
    // The person's own message is its own (as typed: no emphasis).
    const typed = render(<Markdown text={text} typed />);
    expect(typed.container.querySelector("strong")).toBeNull();
    expect(markdownBuilds() - before).toBe(2);
  });
});
