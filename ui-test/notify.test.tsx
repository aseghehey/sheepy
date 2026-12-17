// Notifications in the window (components/Notifications.tsx): what's sent
// to the Mac and shown in Sheepy as sessions need the person, finish, or
// stop; the dock's badge; a click on one; the settings; muting.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const term = (n: number, title: string) => ({ address: `t${n}`, state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": `6b13387${n}abcd`, "sheepy.agent": "claude", "sheepy.title": title },
  foreground: { name: "Python", pid: 70 + n, cwd: "/srv/shop" } });
const NOW = Date.now();
const base = (n: number, more: any = {}) => ({ key: `6b13387${n}abcd`, state: "working", session: `s${n}`, log: `/h/.claude/projects/-srv-shop/s${n}.jsonl`,
  version: HELPER_VERSION, title: n === 1 ? "Fix checkout" : "Router work", state_at: NOW - 1000, input_at: NOW - 90000, asks: [], background: [], queued: 0, stopped: false, turns: 0, ...more });

let states: any[] = [];
function serve(initial: any[]) {
  states = initial;
  handlers.terminals = () => ({ terminals: [term(1, "Fix checkout"), term(2, "Router work")] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => states;
  handlers.agent_events = (a: any) => `/h/.sheepy/agents/${a.key}/events.jsonl`;
}
const log = () => (globalThis as any).__notify;
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
let front = false;
afterEach(() => { vi.restoreAllMocks(); front = false; });
const focus = (on: boolean) => { front = on; };
const stubFocus = () => vi.spyOn(document, "hasFocus").mockImplementation(() => front);
// Helper states are read every 2.5 s.
const SLOW = { timeout: 4500 };

describe("notifications", () => {
  it("a question, with Sheepy in the background: on the Mac with its words and a sound, the dock bounces, the badge counts it", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    render(<App />);
    await side().findByText("Fix checkout");
    await waitFor(() => expect(log().window.some(([n]: any[]) => n === "setBadgeCount")).toBe(true), SLOW);
    expect(log().sent).toEqual([]);
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Tea or coffee?" }] }), base(2)];
    await waitFor(() => expect(log().sent).toHaveLength(1), SLOW);
    expect(log().sent[0]).toMatchObject({ title: "Fix checkout needs you", body: "Tea or coffee?", sound: "NSUserNotificationDefaultSoundName", extra: { address: "t1" } });
    expect(log().window).toContainEqual(["requestUserAttention", 2]);
    await waitFor(() => expect(log().window).toContainEqual(["setBadgeCount", 1]));
    // Clicking it: Sheepy comes to the front, at that session.
    act(() => { log().click({ actionId: "tap", notification: { extra: { address: "t1" } } }); });
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    expect(log().window.map(([n]: any[]) => n)).toEqual(expect.arrayContaining(["setFocus", "unminimize", "show"]));
  }, 15000);

  it("from the app: Sheepy's own notifications, taken back once stale, and a click opens the session", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    handlers.notify_send = () => true;
    render(<App />);
    await side().findByText("Fix checkout");
    await new Promise((r) => setTimeout(r, 2600));
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Tea or coffee?" }] }), base(2, { state: "waiting", asks: [{ id: "q2", text: "Ship it?" }] })];
    await waitFor(() => expect(callsOf("notify_send")).toHaveLength(2), SLOW);
    expect(callsOf("notify_send")[0].note).toEqual({ id: "r1", title: "Fix checkout needs you", body: "Tea or coffee?", sound: true, address: "t1" });
    expect(log().sent).toEqual([]); // not the plugin as well
    expect(log().window).toContainEqual(["requestUserAttention", 2]);
    // Router work's question answered elsewhere: its notification goes.
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Tea or coffee?" }] }), base(2)];
    await waitFor(() => expect(callsOf("notify_withdraw")).toContainEqual({ sent: [{ address: "t2", id: "q2" }], session: null }), SLOW);
    // A click: Rust brings Sheepy up and says which session; it opens, and what's left about it goes.
    focus(true);
    act(() => { emit("sheepy:notification-open", "t1"); });
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    await waitFor(() => expect(callsOf("notify_withdraw")).toContainEqual({ sent: [], session: "t1" }), SLOW);
    // Taken back once: nothing left to take.
    const n = callsOf("notify_withdraw").length;
    await new Promise((r) => setTimeout(r, 2600));
    expect(callsOf("notify_withdraw")).toHaveLength(n);
    // Clicks about several sessions, or one that's gone, open nothing.
    act(() => { emit("sheepy:notification-open", null); emit("sheepy:notification-open", "t9"); });
    expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout");
  }, 20000);

  it("done, in front on another session: a notice in Sheepy, not the Mac; Open goes there", async () => {
    stubFocus();
    focus(true);
    serve([base(1), base(2)]);
    render(<App />);
    fireEvent.click(await side().findByText("Router work"));
    // A finished turn (turns + 1), as the helper says it.
    states = [base(1, { state: "idle", state_at: Date.now(), turns: 1, reply: "All 12 tests pass." }), base(2)];
    const notice = await screen.findByText("Fix checkout is done", {}, SLOW);
    expect(screen.getByText("All 12 tests pass.")).toBeTruthy();
    expect(log().sent).toEqual([]);
    fireEvent.click(within(notice.closest(".banner") as HTMLElement).getByText("Open"));
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    expect(screen.queryByText("Fix checkout is done")).toBeNull();
  }, 15000);

  it("nothing replayed when Sheepy starts, and nothing for quick work", async () => {
    stubFocus();
    serve([base(1, { state: "waiting", asks: [{ id: "r0", text: "An old question" }] }), base(2, { state: "idle", reply: "Old news" })]);
    render(<App />);
    await side().findByText("Fix checkout");
    await new Promise((r) => setTimeout(r, 3000));
    states = [base(1, { state: "waiting", asks: [{ id: "r0", text: "An old question" }] }), base(2, { state: "idle", input_at: Date.now() - 5000, state_at: Date.now(), reply: "Quick" })];
    await new Promise((r) => setTimeout(r, 3000));
    expect(log().sent).toEqual([]);
  }, 15000);

  it("the settings: Done off, saved; and a muted session says nothing", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    render(<App />);
    fireEvent.click(await side().findByText("Router work"));
    act(() => { window.dispatchEvent(new CustomEvent("sheepy:notifications")); });
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    // Wait after done: a choice while Done is on.
    fireEvent.click(within(within(dialog).getByRole("group", { name: "Done: wait after done" })).getByText("1 min"));
    expect(JSON.parse(localStorage.getItem("notify.settings")!).done.wait).toBe(60000);
    // Sound: the bell; off for Done by default, on when pressed.
    const bell = within(dialog).getByRole("button", { name: "Done: sound" });
    expect(bell.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(bell);
    expect(JSON.parse(localStorage.getItem("notify.settings")!).done.sound).toBe(true);
    fireEvent.click(within(within(dialog).getByRole("group", { name: "Done: where" })).getByText("Off"));
    expect(JSON.parse(localStorage.getItem("notify.settings")!).done.how).toBe("off");
    expect((within(dialog).getByRole("button", { name: "Done: sound" }) as HTMLButtonElement).disabled).toBe(true); // sound only with the Mac
    expect(within(dialog).queryByRole("group", { name: "Done: wait after done" })).toBeNull();
    expect(within(dialog).getByRole("group", { name: "New release: where" }).textContent).not.toContain("Off");
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    // Router work open: mute it from ⌘K.
    act(() => { window.dispatchEvent(new CustomEvent("sheepy:toggle-mute")); });
    await waitFor(() => expect(JSON.parse(localStorage.getItem("notify.muted")!)).toEqual(["6b133872abcd"]));
    states = [base(1, { state: "idle", state_at: Date.now(), turns: 1, reply: "Done here" }), base(2, { state: "waiting", asks: [{ id: "q", text: "Muted?" }] })];
    await new Promise((r) => setTimeout(r, 3200));
    expect(log().sent).toEqual([]); // Done is off, and Router work is muted
    act(() => { window.dispatchEvent(new CustomEvent("sheepy:notifications")); });
    const again = await screen.findByRole("dialog", { name: "Notifications" });
    expect(within(again).getByText(/Router work/)).toBeTruthy();
    fireEvent.click(within(again).getByRole("button", { name: "Unmute Router work" }));
    expect(JSON.parse(localStorage.getItem("notify.muted")!)).toEqual([]);
  }, 15000);
});
