// A session's sub-agents under it in the sidebar: folded to what's running.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import App from "../src/App";
import { handlers } from "./tauri";

const agent = (i: number, finished: boolean) => ({
  id: `a${i}`, file: `/h/.claude/projects/p/s1/subagents/agent-a${i}.jsonl`, size: 10, mtime: 1000 - i,
  meta: { description: `Task ${i}`, agentType: "general-purpose", finished },
});

function serve(subagents: any[]) {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Fix checkout", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "working" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
  handlers.subagents = () => subagents;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

async function openSession() {
  render(<App />);
  fireEvent.click(await screen.findByText("Fix checkout"));
  return await side().findByText(/^\d+ sub-agents?$/);
}

describe("sub-agents in the sidebar", () => {
  it("are hidden until listed: only the counts, running ones too", async () => {
    serve([agent(1, false), agent(2, true), agent(3, true), agent(4, false)]);
    const head = await openSession();
    expect(head.closest("button")!.getAttribute("aria-expanded")).toBe("false");
    expect(side().getByText("4 sub-agents")).toBeTruthy();
    expect(side().getByText("2 running")).toBeTruthy();
    expect(side().queryByText("Task 1")).toBeNull();
    expect(side().queryByText("Task 4")).toBeNull();
    fireEvent.click(head);
    expect(side().getByText("Task 1")).toBeTruthy();
    expect(side().getByText("Task 2")).toBeTruthy();
  });

  it("expand to the newest, all on asking, and fold again, remembered per session", async () => {
    serve(Array.from({ length: 12 }, (_, i) => agent(i, i !== 0)));
    const head = await openSession();
    expect(side().queryByText("Task 5")).toBeNull();
    fireEvent.click(head);
    expect(side().getByText("Task 5")).toBeTruthy();
    expect(side().queryByText("Task 11")).toBeNull();
    fireEvent.click(side().getByText("Show all 12 sub-agents"));
    expect(side().getByText("Task 11")).toBeTruthy();
    expect(localStorage.getItem("subagents.open:t1")).toBe("1");
    fireEvent.click(side().getByText("12 sub-agents"));
    expect(side().queryByText("Task 5")).toBeNull();
    expect(localStorage.getItem("subagents.open:t1")).toBeNull();
  });

  it("show only the header when none is running, and keep the open one in view", async () => {
    serve([agent(1, true), agent(2, true)]);
    await openSession();
    expect(side().getByText("2 sub-agents")).toBeTruthy();
    expect(side().queryByText("Task 1")).toBeNull();
    fireEvent.click(side().getByText("2 sub-agents"));
    fireEvent.click(side().getByText("Task 2"));
    fireEvent.click(side().getByText("2 sub-agents"));
    expect(side().getByText("Task 2")).toBeTruthy();
    expect(side().queryByText("Task 1")).toBeNull();
  });
});
