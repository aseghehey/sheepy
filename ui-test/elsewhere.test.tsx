// Sessions running outside Sheepy: found, read, and continued here.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";

const mine = { address: "t1", state: "live", agent: "claude", title: "Mine", labels: {},
  foreground: { name: "claude", pid: 500, cwd: "/srv/shop" }, status: { state: "idle" } };
const outside = [
  { agent: "claude", pid: 101, ancestors: [100, 1], cwd: "/srv/api", session: "s-api", log: "/h/.claude/projects/-srv-api/s-api.jsonl", title: "API work", status: "busy", app: "iTerm" },
  { agent: "claude", pid: 501, ancestors: [500, 1], cwd: "/srv/shop", session: "s-mine", log: "/h/l.jsonl", title: "Mine (Sheepy's)", status: "idle", app: "herdr" },
];

function serve() {
  handlers.terminals = () => ({ terminals: [mine] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => null;
  handlers.discover = () => ({ sessions: outside });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

describe("sessions running elsewhere", () => {
  it("are listed under their host, open, without Sheepy's own, and fold", async () => {
    serve();
    render(<App />);
    const head = await side().findByText("Sessions outside Sheepy");
    expect(side().getByText("1 busy · 1")).toBeTruthy();
    expect(side().getByText("API work")).toBeTruthy();
    expect(side().getByText("iTerm")).toBeTruthy();
    expect(side().queryByText("Mine (Sheepy's)")).toBeNull();
    fireEvent.click(head);
    expect(side().queryByText("API work")).toBeNull();
  });

  it("look again when the window comes back", async () => {
    serve();
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    const before = callsOf("discover").length;
    fireEvent.focus(window);
    expect(callsOf("discover").length).toBeGreaterThan(before);
  });

  it("open read-only from their log, and continue here after asking", async () => {
    serve();
    handlers.take_over = () => "t7";
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    await waitFor(() => expect(callsOf("follow")[0]).toMatchObject({ file: "/h/.claude/projects/-srv-api/s-api.jsonl" }));
    emit("log", { id: "ext:elsewhere:local:101", first: true, from: 0, to: 10, lines: [
      { at: 0, line: JSON.stringify({ type: "user", message: { role: "user", content: "Add rate limits" } }) },
    ] });
    expect(await screen.findByText("Add rate limits")).toBeTruthy();
    expect(screen.getByText(/Running in iTerm\. Read-only here\./)).toBeTruthy();
    expect(screen.queryByPlaceholderText(/Message/)).toBeNull();
    fireEvent.click(screen.getByText("Continue in Sheepy"));
    expect(screen.getByText(/Continue “API work” in Sheepy\?/)).toBeTruthy();
    fireEvent.click(screen.getByText("Continue here"));
    await waitFor(() => expect(callsOf("take_over")).toEqual([{ machine: null, pid: 101, agent: "claude", session: "s-api", cwd: "/srv/api", title: "API work" }]));
  });

  it("say why continuing didn't work, and stay read-only", async () => {
    serve();
    handlers.take_over = () => { throw "it didn't stop: quit it where it runs, then try again"; };
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    fireEvent.click(await screen.findByText("Continue in Sheepy"));
    fireEvent.click(screen.getByText("Continue here"));
    expect(await screen.findByText(/it didn't stop/)).toBeTruthy();
    expect(screen.getByText("Continue in Sheepy")).toBeTruthy();
  });

  it("show nothing when a machine has none, or can't be asked", async () => {
    serve();
    handlers.discover = () => { throw "python3 missing"; };
    render(<App />);
    await side().findByText("Mine");
    expect(side().queryByText("Sessions outside Sheepy")).toBeNull();
  });
});

describe("an odd discovery answer", () => {
  it("is nothing found, not a crash", async () => {
    serve();
    handlers.discover = () => null;
    render(<App />);
    expect(await side().findByText("Mine")).toBeTruthy();
    expect(side().queryByText("Sessions outside Sheepy")).toBeNull();
    expect(screen.queryByText(/hit a problem/)).toBeNull();
  });
});
