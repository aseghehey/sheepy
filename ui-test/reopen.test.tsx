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
function base(terminals: any[] = [], holder: string | ((a: any) => string) = "H1") {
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

describe("sessions that couldn't come back after a restart", () => {
  const CANT_TELL = "Sheepy can't tell whether it's open on devdesk already (lsof didn't answer in 5 s), so nothing was started: try again in a moment.";
  const UNSEEN = JSON.stringify({ error: {
    message: "It's open in Sheepy already, but in nothing Sheepy shows: chat helper abcd1234abcd on devdesk has it, running for 2 days, with no terminal of its own. End that helper to go on with it here",
    holder: { machine: "devdesk", key: "abcd1234abcd", since: 1700000000000, sure: true } } });
  const later = async (ms: number) => { for (let i = 0; i < Math.ceil(ms / 2500); i++) await act(async () => { await vi.advanceTimersByTimeAsync(2500); }); };

  it("are tried again when what failed can clear, and listed with why meanwhile, until they're back", async () => {
    base([], "H1");
    let failing = true;
    handlers.resume = ({ session }: any) => { if (failing) throw CANT_TELL; return `devdesk/n-${session}`; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/A session on devdesk couldn't come back after the restart yet/)).toBeTruthy();
    expect(screen.getByText(/“Fix checkout”: Sheepy can't tell whether it's open on devdesk already/)).toBeTruthy();
    expect(screen.getByText(/Sheepy tries again at/)).toBeTruthy();
    const tried = callsOf("resume").length;
    expect(tried).toBeGreaterThanOrEqual(1);
    failing = false;
    await later(31000);
    await waitFor(() => expect(callsOf("resume").length).toBe(tried + 1));
    await waitFor(() => expect(screen.queryByText(/couldn't come back after the restart yet/)).toBeNull());
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devdesk/n-s1", group: "Shop" }]));
  });

  it("stop being tried after 10 minutes, and wait for the person, whose Resume brings them back", async () => {
    base([], "H1");
    let failing = true;
    handlers.resume = ({ session }: any) => { if (failing) throw CANT_TELL; return `devdesk/n-${session}`; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    await later(11 * 60 * 1000);
    const tries = callsOf("resume").length;
    // 5 s, 15 s, 30 s, then each minute within 10 minutes of the first.
    expect(tries).toBeGreaterThanOrEqual(10);
    expect(tries).toBeLessThanOrEqual(13);
    expect(await screen.findByText(/Sheepy stopped trying on its own/)).toBeTruthy();
    await later(5 * 60 * 1000);
    expect(callsOf("resume").length).toBe(tries);
    failing = false;
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(callsOf("resume").length).toBe(tries + 1));
    expect(callsOf("resume")[tries]).toEqual({ machine: "devdesk", project: "/srv/shop", session: "s1", title: "Fix checkout", agent: "claude" });
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devdesk/n-s1", group: "Shop" }]));
    await waitFor(() => expect(screen.queryByText(/couldn't come back after the restart yet/)).toBeNull());
  });

  it("held by a helper nothing shows: said exactly, with a way through that ends that helper and resumes", async () => {
    base([], "H1");
    handlers.resume = ({ session, clear }: any) => { if (clear !== "abcd1234abcd") throw UNSEEN; return `devdesk/n-${session}`; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/but in nothing Sheepy shows: chat helper abcd1234abcd on devdesk has it, running for 2 days/)).toBeTruthy();
    expect(screen.getByText(/“Fix checkout”: a chat helper nothing shows holds it \(said below\)/)).toBeTruthy();
    expect(screen.queryByText(/"error"/)).toBeNull();
    fireEvent.click(screen.getByText("End that helper and resume"));
    await waitFor(() => expect(callsOf("resume").slice(-1)[0]).toEqual({ machine: "devdesk", project: "/srv/shop", session: "s1", title: "Fix checkout", agent: "claude", clear: "abcd1234abcd" }));
    await waitFor(() => expect(screen.queryByText("End that helper and resume")).toBeNull());
    await waitFor(() => expect(screen.queryByText(/couldn't come back after the restart yet/)).toBeNull());
  });

  it("held by a helper that's working: the way through asks first, as ending it ends that turn", async () => {
    base([], "H1");
    const BUSY = JSON.stringify({ error: {
      message: "It's open in Sheepy already, but in nothing Sheepy shows: chat helper abcd1234abcd on devdesk has it, running for 1 hour, with no terminal of its own. It's working on a turn now: ending it ends that turn. End that helper to go on with it here",
      holder: { machine: "devdesk", key: "abcd1234abcd", since: 1700000000000, sure: true, busy: "working" } } });
    handlers.resume = ({ session, clear }: any) => { if (clear !== "abcd1234abcd") throw BUSY; return `devdesk/n-${session}`; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/It's working on a turn now: ending it ends that turn/)).toBeTruthy();
    fireEvent.click(screen.getByText("End that helper and resume"));
    expect(await screen.findByText(/Its turn ends with it/)).toBeTruthy();
    expect(callsOf("resume").some((c: any) => c.clear)).toBe(false);
    fireEvent.click(screen.getByText("Cancel"));
    fireEvent.click(await screen.findByText("End that helper and resume"));
    fireEvent.click(await screen.findByText("End it anyway"));
    await waitFor(() => expect(callsOf("resume").slice(-1)[0]).toMatchObject({ session: "s1", clear: "abcd1234abcd" }));
  });

  it("a Resume that fails before the tries are done leaves them going", async () => {
    base([], "H1");
    handlers.resume = () => { throw CANT_TELL; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/Sheepy tries again at/)).toBeTruthy();
    const tried = callsOf("resume").length;
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(callsOf("resume").length).toBe(tried + 1));
    expect(await screen.findByText(/Sheepy tries again at/)).toBeTruthy();
    expect(screen.queryByText(/Sheepy stopped trying on its own/)).toBeNull();
    await later(61000);
    expect(callsOf("resume").length).toBeGreaterThan(tried + 1);
  });

  it("one the person dismisses goes from the list and isn't tried again on its own", async () => {
    base([], "H1");
    handlers.resume = () => { throw CANT_TELL; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/A session on devdesk couldn't come back after the restart yet/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Dismiss Fix checkout"));
    await waitFor(() => expect(screen.queryByText(/couldn't come back after the restart yet/)).toBeNull());
    const tried = callsOf("resume").length;
    await later(120000);
    expect(callsOf("resume").length).toBe(tried);
  });

  it("a hidden helper's hold the person dismissed isn't said again with each try", async () => {
    base([], "H1");
    handlers.resume = () => { throw UNSEEN; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/but in nothing Sheepy shows: chat helper abcd1234abcd/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(/but in nothing Sheepy shows/)).toBeNull());
    const tried = callsOf("resume").length;
    await later(61000);
    expect(callsOf("resume").length).toBeGreaterThan(tried);
    expect(screen.queryByText(/but in nothing Sheepy shows/)).toBeNull();
  });

  it("a hidden helper's hold goes once the session runs again", async () => {
    base([], "H1");
    handlers.agent_states = () => [];
    handlers.resume = () => { throw UNSEEN; };
    store([rec("s1")]);
    render(<App />);
    await pastGrace();
    expect(await screen.findByText(/but in nothing Sheepy shows: chat helper abcd1234abcd/)).toBeTruthy();
    handlers.agent_states = () => [{ key: "abcd1234abcd", state: "idle", session: "s1", title: "Fix checkout" }];
    emit("terminals", { terminals: [helperTerm("devdesk/n-s1", "abcd1234abcd")] });
    await waitFor(() => expect(screen.queryByText(/but in nothing Sheepy shows/)).toBeNull());
  });

  it("one that runs again and is lost to a second restart is reopened again", async () => {
    base([], "H1");
    handlers.agent_states = () => [];
    const kept = store([rec("s1")]);
    render(<App />);
    await pastGrace();
    await waitFor(() => expect(callsOf("resume").length).toBe(1));
    // Back in its chat there.
    handlers.agent_states = () => [{ key: "aaaaaaaaaaaa", state: "idle", session: "s1", title: "Fix checkout" }];
    emit("terminals", { terminals: [helperTerm("devdesk/n-s1", "aaaaaaaaaaaa")] });
    await waitFor(() => expect(kept.s1.state).toBe("open"));
    // A second restart there, while Sheepy is open.
    handlers.herdr_holder = () => "H2";
    handlers.agent_states = () => [];
    emit("terminals", { terminals: [] });
    await pastGrace();
    await waitFor(() => expect(callsOf("resume").length).toBe(2));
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
