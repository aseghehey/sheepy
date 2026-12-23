// A session that ended without a close (decision 4): the reconciler's
// notice with Resume, on the Mac while Sheepy is in the background, and its
// chat shown as ended with Resume, from the record the reconciler keeps.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
import { WAIT } from "./patience";

const ID = "0412402d-2239-43de-b2a4-2e360538da88";
const LOG = `/h/.claude/projects/-srv-shop/${ID}.jsonl`;
const KEY = "6b133875abcd";
const conversation = { machine: "vps", agent: "claude", agent_session_id: ID, cwd: "/srv/shop", title: "Fix the build", grp: "Shop" };
// As the reconciler tells it (sessions/act.rs ended_notice).
const notice = { key: `ended:vps:${ID}`, failed: true, machine: "vps", resume: true, conversation,
  text: "“Fix the build” ended on vps (it was stopped outside Sheepy). Sheepy no longer runs it." };
const chat = { address: "vps/t1", state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": KEY, "sheepy.agent": "claude", "sheepy.title": "Fix the build", "sheepy.group": "Shop" },
  foreground: { name: "Python", pid: 71, cwd: "/srv/shop" } };

function serve() {
  handlers.terminals = () => ({ terminals: [] });
  handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.sessions_acting = () => true;
  handlers.resume = () => "vps/t5";
  handlers.set_group = () => null;
}
const banner = () => screen.findByText(notice.text, { exact: false });
const log = () => (globalThis as any).__notify;
let front = true;
afterEach(() => { vi.restoreAllMocks(); front = true; });
const inBackground = () => { front = false; vi.spyOn(document, "hasFocus").mockImplementation(() => front); };
// The reconciler tells the window, once the window listens: told until it shows.
const told = (n: any = notice) => waitFor(() => {
  act(() => { emit("reconciler", n); });
  expect(screen.queryByText(n.text, { exact: false })).not.toBeNull();
});

describe("the reconciler's notice of a session that ended", () => {
  it("says why, and Resume starts it again in its folder, with its name and group, and opens it", async () => {
    serve();
    localStorage.removeItem("target");
    render(<App />);
    await told();
    const b = (await banner()).closest(".banner") as HTMLElement;
    fireEvent.click(within(b).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(callsOf("resume")).toEqual([{ machine: "vps", project: "/srv/shop", session: ID, title: "Fix the build", agent: "claude" }]));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "vps/t5", group: "Shop" }]));
    await waitFor(() => expect(screen.queryByText(notice.text, { exact: false })).toBeNull());
    expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ kind: "session", address: "vps/t5", title: "Fix the build" });
  });

  it("a Resume that fails says why and stays, to try again; a later notice of it replaces it", async () => {
    serve();
    let tries = 0;
    handlers.resume = () => { tries += 1; if (tries === 1) throw "vps is unreachable: ssh: connect to host vps port 22: Connection refused"; return "vps/t5"; };
    render(<App />);
    await told();
    fireEvent.click(within((await banner()).closest(".banner") as HTMLElement).getByRole("button", { name: "Resume" }));
    expect(await screen.findByText(/Couldn't resume it: vps is unreachable/)).toBeTruthy();
    act(() => { emit("reconciler", notice); });
    await waitFor(() => expect(document.querySelectorAll(".notices .banner").length).toBe(1));
    expect(screen.queryByText(/Couldn't resume it/)).toBeNull();
    fireEvent.click(within((await banner()).closest(".banner") as HTMLElement).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(callsOf("resume").length).toBe(2));
    await waitFor(() => expect(screen.queryByText(notice.text, { exact: false })).toBeNull());
  });

  it("goes to the Mac while Sheepy is in the background: its name and where, not why", async () => {
    serve();
    inBackground();
    render(<App />);
    await told({ ...notice, text: "“Fix the build” ended on vps (its agent stopped with code 1: token sk-123 expired). Sheepy no longer runs it." });
    await waitFor(() => expect(log().sent).toHaveLength(1));
    expect(log().sent[0]).toMatchObject({ title: "Fix the build", body: "It ended on vps: Sheepy no longer runs it." });
    expect(JSON.stringify(log().sent)).not.toContain("sk-123");
    expect(JSON.stringify(log().sent)).not.toContain(ID);
    // The window has it too, with Resume, for when the person is back.
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("goes once the conversation runs again some other way, here and on the Mac", async () => {
    serve();
    inBackground();
    let terminals: any[] = [];
    handlers.terminals = () => ({ terminals });
    render(<App />);
    await told();
    await waitFor(() => expect(log().sent).toHaveLength(1));
    // Resumed elsewhere (from Archived, the chat's banner, a fork's parent link): its terminal runs it again.
    terminals = [{ ...chat, address: "vps/t7", labels: { ...chat.labels, "sheepy.agent_session_id": ID } }];
    act(() => { emit("terminals", { terminals }); });
    await waitFor(() => expect(screen.queryByText(notice.text, { exact: false })).toBeNull(), WAIT);
    await waitFor(() => expect(callsOf("notify_withdraw")).toContainEqual({ sent: [{ address: null, id: `ended:vps:${ID}` }], session: null }));
    expect(callsOf("resume")).toEqual([]);
  });

  it("a Resume that fails names no terminal, process or conversation id", async () => {
    serve();
    handlers.resume = () => { throw `It's open in Sheepy already (in vps/t5). Conversation ${ID}, process 4242.`; };
    render(<App />);
    await told();
    fireEvent.click(within((await banner()).closest(".banner") as HTMLElement).getByRole("button", { name: "Resume" }));
    const shown = await screen.findByText(/Couldn't resume it/);
    expect(shown.textContent).not.toMatch(/vps\/t5|4242/);
    expect(shown.textContent).not.toContain(ID);
  });

  it("not to the Mac while Sheepy is in front", async () => {
    serve();
    render(<App />);
    await told();
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(log().sent).toEqual([]);
  });

  it("not to the Mac when the person keeps them in Sheepy", async () => {
    serve();
    localStorage.setItem("notify.settings", JSON.stringify({ ended: { how: "app", sound: false } }));
    inBackground();
    render(<App />);
    await told();
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(log().sent).toEqual([]);
  });

  it("a notice that isn't an end has no Resume", async () => {
    serve();
    render(<App />);
    await told({ key: "action:7", failed: true, machine: "vps", resume: false, conversation,
      text: "Couldn't reopen “Fix the build” on vps: it didn't start. Sheepy tries again in 2 minutes." });
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  });
});

describe("the chat of a session that ended, while the reconciler acts", () => {
  it("is shown as ended, with why, from the record, and Resume starts it again in its group", async () => {
    serve();
    let gone = false;
    handlers.terminals = () => ({ terminals: gone ? [] : [chat] });
    handlers.agent_states = () => (gone ? [] : [{ key: KEY, state: "idle", session: ID, log: LOG, version: HELPER_VERSION }]);
    handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
    handlers.sessions_state = () => ({ acting: true, machines: [], sessions: gone
      ? [{ ...conversation, address: null, now: "archived", closed: false, why: "it was stopped outside Sheepy", at: 1 }]
      : [{ ...conversation, address: "vps/t1", now: "running", status: "idle" }] });
    render(<App />);
    fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix the build"));
    await waitFor(() => expect(callsOf("follow").some((f: any) => f.file === LOG)).toBe(true));
    expect(screen.queryByText(/isn't running any more/)).toBeNull();
    // It ends there; the reconciler archives it and removes its terminal.
    gone = true;
    act(() => { emit("terminals", { terminals: [] }); });
    expect(await screen.findByText("This session isn't running any more (it was stopped outside Sheepy). Its conversation is kept.", {}, WAIT)).toBeTruthy();
    fireEvent.click(within(document.querySelector(".ended-bar") as HTMLElement).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(callsOf("resume")).toEqual([{ machine: "vps", project: "/srv/shop", session: ID, title: "Fix the build", agent: "claude" }]));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "vps/t5", group: "Shop" }]));
  });
});

describe("the notification settings", () => {
  it("offer Ended: on the Mac and in Sheepy, or in Sheepy only", async () => {
    serve();
    render(<App />);
    await told();
    act(() => { window.dispatchEvent(new Event("sheepy:notifications")); });
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    const where = within(dialog).getByRole("group", { name: "Ended: where" });
    expect(within(where).getAllByRole("button").map((b) => b.textContent)).toEqual(["Mac and Sheepy", "Sheepy only"]);
    fireEvent.click(within(where).getByText("Sheepy only"));
    expect(JSON.parse(localStorage.getItem("notify.settings") ?? "{}").ended).toEqual({ how: "app", sound: false });
  });
});
