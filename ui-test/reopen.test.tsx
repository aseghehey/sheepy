// Sessions lost to a restart come back; ones closed or quit stay closed.
// Their records are kept in SQLite: here a stand-in store (store_sessions,
// store_apply) and herdr-core's holder id (herdr_holder).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { GRACE_MS } from "../src/lib/revive.js";

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "setInterval", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

/** A store answering store_sessions from `records`, store_apply into it. */
function store(records: any[] = []) {
  const kept: Record<string, any> = Object.fromEntries(records.map((r) => [r.session, r]));
  handlers.store_sessions = () => Object.values(kept);
  handlers.store_apply = ({ changes }: any) => { for (const c of changes) kept[c.record.session] = c.record; return null; };
  return kept;
}
const rec = (session: string, extra: Record<string, any> = {}) => ({
  session, machine: "devdesk", agent: "claude", address: `devdesk/${session}`, cwd: "/srv/shop", title: "Fix checkout", group: "Shop",
  state: "open", why: "started", holder: "H0", seen: Date.now(), changed: Date.now(), ...extra,
});
function base(terminals: any[] = [], holder: any = "H1") {
  handlers.terminals = () => ({ terminals });
  handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.resume = ({ session }: any) => `devdesk/n-${session}`;
  handlers.set_group = () => null;
  handlers.herdr_holder = typeof holder === "function" ? holder : () => holder;
}
/** Past the grace a missing session gets, and the holder read after it. */
// (Each step its own act: the window's effects run between them.)
const pastGrace = async () => { for (let i = 0; i < 8; i++) await act(async () => { await vi.advanceTimersByTimeAsync(GRACE_MS / 4); }); };
const helperTerm = (address: string, key: string) => ({
  address, state: "live", agent: null, title: "", status: null,
  foreground: { name: "Python", pid: 70, cwd: "/srv/shop" }, labels: { "sheepy.helper": key, "sheepy.agent": "claude" },
});

describe("sessions lost to a restart", () => {
  it("are reopened in their folder, with their name and group, and it's said", async () => {
    base([], "H1");
    const kept = store([rec("s1"), rec("s2", { cwd: "/srv/api", title: "Tune cache", group: null })]);
    render(<App />);
    await pastGrace();
    await waitFor(() => expect(callsOf("resume").length).toBe(2));
    expect(callsOf("resume")).toContainEqual({ machine: "devdesk", project: "/srv/shop", session: "s1", title: "Fix checkout", agent: "claude" });
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devdesk/n-s1", group: "Shop" }]));
    expect(await screen.findByText("Reopened 2 sessions on devdesk.")).toBeTruthy();
    expect(kept.s1.state).toBe("lost");
    expect(kept.s1.why).toMatch(/restarted/);
  });

  it("aren't while herdr-core is being updated there or here: nothing is settled, and the gap counts for nothing after (decision 28)", async () => {
    base([helperTerm("devdesk/t1", "aaaaaaaaaaaa")], "H1");
    handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
    let reach: Record<string, any> = { "": { now: "live" }, devdesk: { now: "live" } };
    handlers.sessions_state = () => ({ acting: false, sessions: [], machines: Object.entries(reach).map(([machine, r]) => ({ machine, reach: r })) });
    const kept = store([rec("s1", { address: "devdesk/t1", holder: "H1" })]);
    render(<App />);
    await waitFor(() => expect(kept.s1.state).toBe("open"));
    for (const where of ["devdesk", ""]) {
      // The update: its terminal, its helper and its holder unread for a while.
      reach = where ? { "": { now: "live" }, devdesk: { now: "updating" } } : { "": { now: "updating" }, devdesk: { now: "updating" } };
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      handlers.agent_states = () => [];
      handlers.herdr_holder = () => "H2";
      emit("terminals", { terminals: [] });
      await pastGrace();
      await pastGrace();
      expect(callsOf("resume")).toEqual([]);
      expect(kept.s1.state).toBe("open");
      // Back, as it was: nothing happened.
      handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
      handlers.herdr_holder = () => "H1";
      emit("terminals", { terminals: [helperTerm("devdesk/t1", "aaaaaaaaaaaa")] });
      reach = { "": { now: "live" }, devdesk: { now: "live" } };
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      await pastGrace();
      expect(kept.s1.state).toBe("open");
      expect(callsOf("resume")).toEqual([]);
    }
    // Truly gone once it's live: lost and reopened, as before.
    handlers.agent_states = () => [];
    handlers.herdr_holder = () => "H2";
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("lost"));
  });

  it("aren't reopened when still open in Sheepy or running somewhere else", async () => {
    base([helperTerm("devdesk/t9", "6b133875abcd")], "H1");
    handlers.agent_states = () => [{ key: "6b133875abcd", state: "idle", session: "s1" }];
    handlers.discover = () => ({ sessions: [{ agent: "claude", pid: 900, ancestors: [1], session: "s2", cwd: "/srv/api", log: "/l", app: "iTerm" }] });
    const kept = store([rec("s1", { address: "devdesk/t2" }), rec("s2")]);
    render(<App />);
    await pastGrace();
    expect(callsOf("resume")).toEqual([]);
    expect(kept.s1).toMatchObject({ state: "open", address: "devdesk/t9", holder: "H1" });
    expect(kept.s2.state).toBe("open");
  });

  it("aren't by this window while another Sheepy holds the lock, acting or only watching; are once this one holds it", async () => {
    base([], "H1");
    const kept = store([rec("s1")]);
    let loops: any = { held: true, here: false, acts: true, waits: false };
    handlers.sessions_acting = () => loops;
    render(<App />);
    await pastGrace();
    expect(callsOf("resume")).toEqual([]);
    // That one only watches: its own window decides, not this one.
    loops = { held: true, here: false, acts: false, waits: true };
    await pastGrace();
    expect(callsOf("resume")).toEqual([]);
    expect(kept.s1.state).toBe("open");
    // It quit; this one's loops took the lock, watching: this window decides now.
    loops = { held: true, here: true, acts: false, waits: false };
    await pastGrace();
    await waitFor(() => expect(callsOf("resume").length).toBe(1));
  });

  it("aren't when they quit under the same herdr-core (Sheepy closed meanwhile)", async () => {
    base([], "H0");
    const kept = store([rec("s1")]);
    render(<App />);
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("quit"));
    expect(callsOf("resume")).toEqual([]);
  });

  it("aren't while their machine's holder can't be read", async () => {
    base([], () => { throw new Error("unreachable"); });
    const kept = store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(kept.s1.state).toBe("open");
    expect(callsOf("resume")).toEqual([]);
  });

  it("what Sheepy remembered before records is taken over once, and brought back", async () => {
    base([], "H1");
    const kept = store([]);
    localStorage.setItem("open.sessions", JSON.stringify({
      s1: { session: "s1", machine: "devdesk", agent: "claude", address: "devdesk/t2", cwd: "/srv/shop", title: "Fix checkout", group: "Shop", seen: Date.now() },
    }));
    render(<App />);
    await waitFor(() => expect(localStorage.getItem("open.sessions")).toBeNull());
    expect(kept.s1).toMatchObject({ holder: null, why: "remembered from before" });
    await pastGrace();
    await waitFor(() => expect(callsOf("resume").map((c: any) => c.session)).toEqual(["s1"]));
  });
});

describe("a session that ended while open", () => {
  it("says why on its page, and resumes from there in its folder and group", async () => {
    handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "zsh", title: "", labels: {}, foreground: { name: "zsh", pid: 5, cwd: "/srv/shop" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.herdr_holder = () => "L";
    handlers.resume = () => "t7";
    handlers.set_group = () => null;
    store([rec("s1", { machine: null, address: "t1", state: "quit", why: "its agent ended while herdr-core kept running" })]);
    render(<App />);
    await waitFor(() => expect(callsOf("store_sessions").length).toBe(1));
    emit("dev-open", "t1");
    expect(await screen.findByText(/This session isn't running any more \(its agent ended while herdr-core kept running\)/)).toBeTruthy();
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(callsOf("resume")[0]).toEqual({ machine: null, project: "/srv/shop", session: "s1", title: "Fix checkout", agent: "claude" }));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "t7", group: "Shop" }]));
  });
});

describe("sessions closed or quit on purpose", () => {
  function serveTwo() {
    base([helperTerm("t1", "aaaaaaaaaaaa"), helperTerm("t2", "bbbbbbbbbbbb")], "L1");
    handlers.machines = () => ({ machines: [] });
    handlers.agent_states = () => [
      { key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" },
      { key: "bbbbbbbbbbbb", state: "idle", session: "s2", title: "Tune cache" },
    ];
    handlers.close_session = () => null;
    return store([]);
  }
  const closeFirst = async () => {
    fireEvent.click(await screen.findByLabelText("Close Fix checkout"));
    fireEvent.click(await screen.findByText("Close session"));
    await waitFor(() => expect(callsOf("close_session")).toEqual([{ address: "t1" }]));
  };

  it("a closed one stays closed, even when herdr-core restarts after", async () => {
    const kept = serveTwo();
    render(<App />);
    await waitFor(() => expect(Object.keys(kept).sort()).toEqual(["s1", "s2"]));
    await closeFirst();
    expect(kept.s1.state).toBe("closing");
    // herdr-core still lists it for a moment: it stays closing.
    emit("terminals", { terminals: [helperTerm("t1", "aaaaaaaaaaaa"), helperTerm("t2", "bbbbbbbbbbbb")] });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(kept.s1.state).toBe("closing");
    handlers.agent_states = () => [{ key: "bbbbbbbbbbbb", state: "idle", session: "s2", title: "Tune cache" }];
    emit("terminals", { terminals: [helperTerm("t2", "bbbbbbbbbbbb")] });
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("closed"));
    // Then herdr-core restarts: s2 was lost, s1 stays closed.
    handlers.herdr_holder = () => "L2";
    handlers.agent_states = () => [];
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(kept.s2.state).toBe("lost"));
    await waitFor(() => expect(callsOf("resume").map((c: any) => c.session)).toEqual(["s2"]));
    expect(kept.s1.state).toBe("closed");
  });

  it("one that couldn't be closed is open again", async () => {
    const kept = serveTwo();
    handlers.close_session = () => { throw new Error("busy"); };
    render(<App />);
    await waitFor(() => expect(Object.keys(kept).sort()).toEqual(["s1", "s2"]));
    await closeFirst();
    await waitFor(() => expect(kept.s1.state).toBe("open"));
    expect(kept.s1.why).toMatch(/couldn't be closed: .*busy/);
  });

  it("a session from before a herdr-core update that quits after it stays quit, not reopened", async () => {
    // Recorded under L1; herdr-core updated: L1 keeps its terminals, a new holder (L2) is current.
    base([helperTerm("t1", "aaaaaaaaaaaa")], "L1");
    handlers.machines = () => ({ machines: [] });
    handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
    const kept = store([]);
    render(<App />);
    await waitFor(() => expect(kept.s1?.state).toBe("open"));
    expect(kept.s1.holder).toBe("L1");
    handlers.herdr_holder = () => ({ id: "L2", live: ["L1", "L2"] });
    handlers.agent_states = () => [];
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("quit"));
    expect(callsOf("resume")).toEqual([]);
  });

  it("just after a herdr-core update (no current holder: the one from before keeps its terminals), a session that quits stays quit", async () => {
    base([helperTerm("t1", "aaaaaaaaaaaa")], "L1");
    handlers.machines = () => ({ machines: [] });
    handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
    const kept = store([]);
    render(<App />);
    await waitFor(() => expect(kept.s1?.state).toBe("open"));
    // herdr_holder's answer then: L1 alone, not current.
    handlers.herdr_holder = () => ({ id: "L1", live: ["L1"] });
    handlers.agent_states = () => [];
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("quit"));
    expect(callsOf("resume")).toEqual([]);
  });

  it("with its holder gone after all (the machine restarted), it's lost and reopened", async () => {
    base([helperTerm("t1", "aaaaaaaaaaaa")], { id: "L1", live: ["L1"] });
    handlers.machines = () => ({ machines: [] });
    handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
    const kept = store([]);
    render(<App />);
    await waitFor(() => expect(kept.s1?.state).toBe("open"));
    expect(kept.s1.holder).toBe("L1");
    handlers.herdr_holder = () => ({ id: "L2", live: ["L2"] });
    handlers.agent_states = () => [];
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("lost"));
  });

  it("the only session quitting while herdr-core kept running stays quit", async () => {
    base([helperTerm("t1", "aaaaaaaaaaaa")], "L1");
    handlers.machines = () => ({ machines: [] });
    handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
    const kept = store([]);
    render(<App />);
    await waitFor(() => expect(kept.s1?.state).toBe("open"));
    handlers.agent_states = () => [];
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(kept.s1.state).toBe("quit"));
    expect(callsOf("resume")).toEqual([]);
  });
});
