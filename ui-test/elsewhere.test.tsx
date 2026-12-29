// Sessions running outside Sheepy: found, read, and continued here.
import { describe, expect, it } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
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
// The same, with "API work" idle: it can be moved to the chat.
function serveIdle() {
  serve();
  handlers.discover = () => ({ sessions: [{ ...outside[0], status: "idle" }, outside[1]] });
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

  it("open read-only from their log, and move to the chat after asking", async () => {
    serveIdle();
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
    fireEvent.click(screen.getByText("Move to chat"));
    expect(screen.getByText(/Move “API work” to the chat\?/)).toBeTruthy();
    expect(screen.getByText(/readies its chat here first, while it runs in iTerm/)).toBeTruthy();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Move to chat"));
    await waitFor(() => expect(callsOf("take_over")).toEqual([{ machine: null, pid: 101, agent: "claude", session: "s-api", cwd: "/srv/api", title: "API work" }]));
  });

  it("wait while the agent works there, and move once it's idle", async () => {
    serve();
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    const move = await screen.findByText("Move to chat");
    expect((move as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("It's working there: move it to the chat once it's idle.")).toBeTruthy();
    handlers.discover = () => ({ sessions: [{ ...outside[0], status: "waiting" }, outside[1]] });
    fireEvent.focus(window);
    expect(await screen.findByText("It's waiting for an answer there: answer it, then move it to the chat.")).toBeTruthy();
    expect((screen.getByText("Move to chat") as HTMLButtonElement).disabled).toBe(true);
    serveIdle();
    fireEvent.focus(window);
    await waitFor(() => expect((screen.getByText("Move to chat") as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/It's working there/)).toBeNull();
    expect(callsOf("take_over")).toEqual([]);
  });

  it("once it's no longer in the machine's latest look, says so, not what it said when it was opened", async () => {
    serve();
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    expect(await screen.findByText("It's working there: move it to the chat once it's idle.")).toBeTruthy();
    // It started again there, as another process, now idle: the one opened is gone.
    handlers.discover = () => ({ sessions: [{ ...outside[0], pid: 909, status: "idle" }, outside[1]] });
    fireEvent.focus(window);
    expect(await screen.findByText(/isn't running there as it was any more/)).toBeTruthy();
    expect(screen.queryByText(/It's working there/)).toBeNull();
    expect((screen.getByText("Move to chat") as HTMLButtonElement).disabled).toBe(true);
    expect(callsOf("take_over")).toEqual([]);
  });

  it("say why the move didn't work, and stay read-only", async () => {
    serveIdle();
    handlers.take_over = () => { throw "it didn't stop: quit it where it runs, then try again"; };
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    fireEvent.click(await screen.findByText("Move to chat"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Move to chat"));
    expect(await screen.findByText(/it didn't stop/)).toBeTruthy();
    expect(screen.getByText("Move to chat")).toBeTruthy();
  });

  it("are moved once however often it's clicked, and say where it was left when it fails", async () => {
    serveIdle();
    let fail: (why: string) => void = () => {};
    handlers.take_over = () => new Promise((_, reject) => { fail = reject; });
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    fireEvent.click(await screen.findByText("Move to chat"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Move to chat"));
    const busy = await screen.findByText("Moving…");
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsOf("take_over")).toHaveLength(1);
    fail("It ended there, but couldn't start here: no folder /srv/api. The conversation is kept: resume it from Archived (⌘⇧F).");
    expect(await screen.findByText(/It ended there, but couldn't start here: no folder \/srv\/api\. .*Archived \(⌘⇧F\)/)).toBeTruthy();
    expect((screen.getByText("Move to chat") as HTMLButtonElement).disabled).toBe(false);
    expect(callsOf("take_over")).toHaveLength(1);
  });

  it("stay listed when a later look fails", async () => {
    serve();
    render(<App />);
    await side().findByText("API work");
    handlers.discover = () => { throw "cannot reach vps: ssh: connect to host vps port 22: Connection refused"; };
    const before = callsOf("discover").length;
    fireEvent.focus(window);
    await waitFor(() => expect(callsOf("discover").length).toBeGreaterThan(before));
    await act(async () => {}); // the failed look handled
    expect(side().getByText("API work")).toBeTruthy();
  });

  it("show nothing when a machine has none, or can't be asked", async () => {
    serve();
    handlers.discover = () => { throw "python3 missing"; };
    render(<App />);
    await side().findByText("Mine");
    expect(side().queryByText("Sessions outside Sheepy")).toBeNull();
  });
});

describe("sessions outside Sheepy on every machine it reaches (decision 7)", () => {
  it("are listed under their own machine, as they are now, read-only, never kept, and named without ids", async () => {
    let busy = true;
    handlers.terminals = () => ({ terminals: [mine] });
    handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.locate = () => null;
    handlers.store_apply = () => null;
    handlers.discover = ({ machine }: any) => ({ sessions: machine === "vps"
      ? [{ agent: "claude", pid: 4242, ancestors: [1], cwd: "/", session: "7d2c0a1e-5b6f-4c3d-9e8f-0a1b2c3d4e5f", log: "/h/.claude/projects/-/7d2c0a1e-5b6f-4c3d-9e8f-0a1b2c3d4e5f.jsonl",
        title: null, status: busy ? "busy" : "idle", app: null }]
      : [outside[0]] });
    render(<App />);
    await side().findByText("API work");
    const vps = side().getByText("vps", { selector: ".host-toggle .label" }).closest(".host") as HTMLElement;
    const here = side().getByText("This computer", { selector: ".host-toggle .label" }).closest(".host") as HTMLElement;
    // vps is asked on its own: its answer may come after this computer's.
    expect(await within(vps).findByText("Claude Code")).toBeTruthy();
    expect(within(vps).getByText("1 busy · 1")).toBeTruthy();
    expect(within(vps).queryByText("API work")).toBeNull();
    expect(within(here).queryByText("Claude Code", { selector: ".label" })).toBeNull();
    // No process id or conversation id anywhere in the list.
    expect(document.querySelector("aside.sidebar")!.textContent).not.toMatch(/4242|7d2c0a1e/);
    // As it is now: idle at the next look.
    busy = false;
    fireEvent.focus(window);
    await waitFor(() => expect(within(vps).queryByText("1 busy · 1")).toBeNull());
    expect(within(vps).getByText("1")).toBeTruthy();
    // Read-only, from its log, saying where it runs.
    fireEvent.click(within(vps).getByText("Claude Code"));
    expect(await screen.findByText("Running in another app on vps. Read-only here.")).toBeTruthy();
    expect(screen.queryByPlaceholderText(/Message/)).toBeNull();
    // Nothing of it is kept.
    expect(JSON.stringify(callsOf("store_apply"))).not.toContain("7d2c0a1e");
    expect(JSON.stringify(callsOf("store_fork"))).not.toContain("7d2c0a1e");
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

describe("a conversation running twice", () => {
  it("marks the outside copy and ends just it, after asking", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t2d", state: "live", agent: "codex", title: null, labels: {},
      foreground: { name: "codex", pid: 19, cwd: "/w" }, status: { app: "codex", state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.locate = () => null;
    handlers.discover = () => ({ sessions: [
      { agent: "codex", pid: 10, ancestors: [1], cwd: "/w/api", session: "c1", log: "/c/1.jsonl", title: null, status: null, app: null },
      { agent: "codex", pid: 20, ancestors: [19, 1], cwd: "/w/api", session: "c1", log: "/c/1.jsonl", title: null, status: null, app: "herdr" },
    ] });
    handlers.end_outside = () => "ended";
    render(<App />);
    expect(await side().findByText("Also open in Sheepy")).toBeTruthy();
    fireEvent.click(side().getByText("api"));
    expect(await screen.findByText(/A second copy of a conversation/)).toBeTruthy();
    expect(screen.queryByText("Move to chat")).toBeNull();
    fireEvent.click(screen.getByText("End this copy"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("End this copy"));
    await waitFor(() => expect(callsOf("end_outside")).toEqual([{ machine: null, pid: 10, agent: "codex", session: "c1" }]));
    expect(callsOf("take_over")).toEqual([]);
  });
});

describe("a session moving between Sheepy's chat and a terminal", () => {
  it("never shows outside Sheepy when the terminal it ran in ends (Move to chat), though the last look still lists it", async () => {
    serve();
    render(<App />);
    await side().findByText("API work");
    expect(side().queryByText("Mine (Sheepy's)")).toBeNull();
    // Its terminal ended (the move to the chat ends it); the machine's last
    // look, from before, still lists its agent.
    act(() => emit("terminals", { terminals: [] }));
    await waitFor(() => expect(side().queryByText("Mine")).toBeNull());
    expect(side().queryByText("Mine (Sheepy's)")).toBeNull();
    expect(side().getByText("API work")).toBeTruthy();
  });

  it("is Sheepy's from the first moment of the terminal it opens in (Open in terminal, a resume), before herdr-core shows what's in front", async () => {
    serve();
    const opened = { address: "t2", state: "live", agent: "claude", title: "Opened", labels: { "sheepy.agent_session_id": "s-new" }, pid: 801, foreground: null, status: null };
    handlers.terminals = () => ({ terminals: [mine, opened] });
    handlers.discover = () => ({ sessions: [...outside, { agent: "claude", pid: 801, ancestors: [7, 1], cwd: "/srv/shop", session: "s-new", log: "/h/n.jsonl", title: "Just opened", status: "idle", app: "herdr" }] });
    render(<App />);
    await side().findByText("API work");
    expect(side().queryByText("Just opened")).toBeNull();
  });

  it("moved to the chat from outside: gone from outside at once, and the machine looked at again", async () => {
    serveIdle();
    let moved = false;
    handlers.take_over = () => { moved = true; return "t7"; };
    // Until the next look, discovery's answer from before the move.
    const before = [{ ...outside[0], status: "idle" }, outside[1]];
    handlers.discover = () => ({ sessions: moved ? [outside[1]] : before });
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    fireEvent.click(await screen.findByText("Move to chat"));
    const looks = callsOf("discover").length;
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Move to chat"));
    await waitFor(() => expect(callsOf("take_over").length).toBe(1));
    await waitFor(() => expect(side().queryByText("API work")).toBeNull());
    expect(callsOf("discover").length).toBeGreaterThan(looks);
  });

  it("a look begun before the move that answers after the move's own doesn't bring the moved copy back", async () => {
    serveIdle();
    const before = [{ ...outside[0], status: "idle" }, outside[1]];
    handlers.take_over = () => "t7";
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    fireEvent.click(await screen.findByText("Move to chat"));
    // The regular look begins, and is slow to answer.
    let answer: (v: any) => void = () => {};
    handlers.discover = () => new Promise((r) => { answer = r; });
    act(() => { fireEvent.focus(window); });
    // The move, and its own look, which no longer finds it.
    handlers.discover = () => ({ sessions: [outside[1]] });
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Move to chat"));
    await waitFor(() => expect(side().queryByText("API work")).toBeNull());
    // Then the earlier look answers, from before the move.
    await act(async () => { answer({ sessions: before }); await Promise.resolve(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(side().queryByText("API work")).toBeNull();
  });

  it("Move to chat refused by a helper nothing shows offers to end that helper and move it", async () => {
    serveIdle();
    const UNSEEN = JSON.stringify({ error: {
      message: "It's open in Sheepy already, but in nothing Sheepy shows: chat helper abcd1234abcd on this computer has it, running for 2 hours, with no terminal of its own, so it was left running there. End that helper to go on with it here",
      holder: { machine: null, key: "abcd1234abcd", since: 1700000000000, sure: true } } });
    handlers.take_over = ({ clear }: any) => { if (clear !== "abcd1234abcd") throw UNSEEN; return "t7"; };
    render(<App />);
    await side().findByText("Sessions outside Sheepy");
    fireEvent.click(side().getByText("API work"));
    fireEvent.click(await screen.findByText("Move to chat"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Move to chat"));
    fireEvent.click(await screen.findByText("End that helper and move it"));
    await waitFor(() => expect(callsOf("take_over").slice(-1)[0]).toEqual({ machine: null, pid: 101, agent: "claude", session: "s-api", cwd: "/srv/api", title: "API work", clear: "abcd1234abcd" }));
    await waitFor(() => expect(screen.queryByText("End that helper and move it")).toBeNull());
  });
});
