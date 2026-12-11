// Sessions that ended without being closed (a restart) come back.
import { describe, expect, it } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";

function base(terminals: any[] = []) {
  handlers.terminals = () => ({ terminals });
  handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.resume = ({ session }: any) => `devdesk/n-${session}`;
  handlers.set_group = () => null;
}
const remembered = (extra: Record<string, any> = {}) => localStorage.setItem("open.sessions", JSON.stringify({
  s1: { session: "s1", machine: "devdesk", agent: "claude", address: "devdesk/t2", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: Date.now() },
  s2: { session: "s2", machine: "devdesk", agent: "claude", address: "devdesk/t3", cwd: "/srv/api", title: "Tune cache", group: null, seen: Date.now() },
  ...extra,
}));

describe("sessions that ended without being closed", () => {
  it("are reopened in their folder, with their name and group, and it's said", async () => {
    base();
    remembered();
    render(<App />);
    await waitFor(() => expect(callsOf("resume").length).toBe(2));
    expect(callsOf("resume")).toContainEqual({ machine: "devdesk", project: "/srv/shop", session: "s1", title: "Fix checkout", agent: "claude" });
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devdesk/n-s1", group: "Shop" }]));
    expect(await screen.findByText("Reopened 2 sessions on devdesk.")).toBeTruthy();
  });

  it("aren't reopened when still open in Sheepy or running somewhere else", async () => {
    base([{ address: "devdesk/t9", state: "live", agent: null, title: "", status: null, foreground: { name: "Python", pid: 70, cwd: "/srv/shop" },
      labels: { "sheepy.helper": "6b133875abcd", "sheepy.agent": "claude" } }]);
    handlers.agent_states = () => [{ key: "6b133875abcd", state: "idle", session: "s1" }];
    handlers.discover = () => ({ sessions: [{ agent: "claude", pid: 900, ancestors: [1], session: "s2", cwd: "/srv/api", log: "/l", app: "iTerm" }] });
    remembered();
    render(<App />);
    await waitFor(() => expect(callsOf("discover").length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 300));
    expect(callsOf("resume")).toEqual([]);
  });

  it("aren't reopened once closed on purpose", async () => {
    base();
    remembered();
    localStorage.setItem("open.sessions", JSON.stringify({}));
    render(<App />);
    await waitFor(() => expect(callsOf("discover").length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 300));
    expect(callsOf("resume")).toEqual([]);
  });
});

describe("a session that ended while open", () => {
  it("says so on its page, and resumes from there in its folder and group", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "zsh", title: "", labels: {}, foreground: { name: "zsh", pid: 5, cwd: "/srv/shop" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    // Running elsewhere for now, so it isn't reopened by itself here.
    handlers.discover = () => ({ sessions: [{ agent: "claude", pid: 900, ancestors: [1], session: "s1", cwd: "/srv/shop", log: "/l", app: "iTerm" }] });
    handlers.resume = () => "t7";
    handlers.set_group = () => null;
    localStorage.setItem("open.sessions", JSON.stringify({ s1: { session: "s1", machine: null, agent: "claude", address: "t1", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: Date.now() } }));
    render(<App />);
    await waitFor(() => expect(callsOf("discover").length).toBeGreaterThan(0));
    emit("dev-open", "t1");
    expect(await screen.findByText(/This session isn't running any more/)).toBeTruthy();
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(callsOf("resume")[0]).toEqual({ machine: null, project: "/srv/shop", session: "s1", title: "Fix checkout", agent: "claude" }));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "t7", group: "Shop" }]));
  });
});

describe("sessions closed or quit on purpose", () => {
  const helperTerm = (address: string, key: string, created_ms: number) => ({
    address, state: "live", agent: null, title: "", status: null, created_ms,
    foreground: { name: "Python", pid: 70, cwd: "/srv/shop" }, labels: { "sheepy.helper": key, "sheepy.agent": "claude" },
  });
  const memory = () => JSON.parse(localStorage.getItem("open.sessions") ?? "{}");
  function serveTwo() {
    base([helperTerm("t1", "aaaaaaaaaaaa", 1), helperTerm("t2", "bbbbbbbbbbbb", 2)]);
    handlers.machines = () => ({ machines: [] });
    handlers.agent_states = () => [
      { key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" },
      { key: "bbbbbbbbbbbb", state: "idle", session: "s2", title: "Tune cache" },
    ];
    handlers.close_session = () => null;
    localStorage.setItem("open.sessions", "{}");
  }

  it("a closed one isn't remembered again while it's still shutting down", async () => {
    serveTwo();
    render(<App />);
    await waitFor(() => expect(Object.keys(memory()).sort()).toEqual(["s1", "s2"]));
    fireEvent.click(await screen.findByLabelText("Close Fix checkout"));
    fireEvent.click(await screen.findByText("Close session"));
    await waitFor(() => expect(callsOf("close_session")).toEqual([{ address: "t1" }]));
    // herdr-core still lists it for a moment.
    emit("terminals", { terminals: [helperTerm("t1", "aaaaaaaaaaaa", 1), helperTerm("t2", "bbbbbbbbbbbb", 2)] });
    await new Promise((r) => setTimeout(r, 200));
    expect(Object.keys(memory())).toEqual(["s2"]);
  });

  it("one whose agent quit while herdr-core kept running is forgotten; a restart's aren't", async () => {
    serveTwo();
    render(<App />);
    await waitFor(() => expect(Object.keys(memory()).sort()).toEqual(["s1", "s2"]));
    // s1 quit (/exit): its terminal went, t2 is still the same terminal.
    handlers.agent_states = () => [{ key: "bbbbbbbbbbbb", state: "idle", session: "s2", title: "Tune cache" }];
    emit("terminals", { terminals: [helperTerm("t2", "bbbbbbbbbbbb", 2)] });
    await waitFor(() => expect(Object.keys(memory())).toEqual(["s2"]));
    // Then herdr-core restarts: everything goes at once; s2 is kept to bring back.
    emit("terminals", { terminals: [] });
    await new Promise((r) => setTimeout(r, 200));
    expect(Object.keys(memory())).toEqual(["s2"]);
  });
});
