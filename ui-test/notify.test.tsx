// Notifications in the window (components/Notifications.tsx): what's sent
// to the Mac and shown in Sheepy as sessions need the person, finish, or
// stop; the dock's badge; a click on one; the settings; muting.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { WAIT } from "./patience";
import { HELPER_VERSION } from "../src/lib/helper.js";
import * as React from "react";
import { NotifyNotices, NOTICE_FOR } from "../src/components/Notifications";

const term = (n: number, title: string) => ({ address: `t${n}`, state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": `6b13387${n}abcd`, "sheepy.agent": "claude", "sheepy.title": title },
  foreground: { name: "Python", pid: 70 + n, cwd: "/srv/shop" } });
const NOW = Date.now();
// A helper's state as this Sheepy's helper writes it: with `reply` and `failed` (null: none).
const base = (n: number, more: any = {}) => ({ key: `6b13387${n}abcd`, state: "working", session: `s${n}`, log: `/h/.claude/projects/-srv-shop/s${n}.jsonl`,
  version: HELPER_VERSION, title: n === 1 ? "Fix checkout" : "Router work", state_at: NOW - 1000, input_at: NOW - 90000, asks: [], background: [], queued: 0, stopped: false, turns: 0,
  reply: null, failed: null, ...more });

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
// Helper states are read every 2.5 s: as long as that takes (ui-test/patience.ts).
const SLOW = WAIT;
// Until Sheepy has read the helpers' states `n` more times: what they say now
// has been seen (and, for a test that nothing happens, had its chance to).
// A count, not a time, so a slow computer only makes it take longer.
async function reads(n = 2) {
  const from = callsOf("agent_states").length;
  await waitFor(() => expect(callsOf("agent_states").length).toBeGreaterThanOrEqual(from + n), SLOW);
}

// The tests that render Sheepy wait on its reads of the helpers' states,
// 2.5 s apart, several to a test: more than vitest.config.ts's 20 s allows.
const READS = { timeout: 60_000 };

describe("notifications", READS, () => {
  it("a question, with Sheepy in the background: on the Mac (its session and that it asks, not its words) with a sound, the dock bounces, the badge counts it", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    render(<App />);
    await side().findByText("Fix checkout");
    await waitFor(() => expect(log().window.some(([n]: any[]) => n === "setBadgeCount")).toBe(true), SLOW);
    expect(log().sent).toEqual([]);
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Tea or coffee?" }] }), base(2)];
    await waitFor(() => expect(log().sent).toHaveLength(1), SLOW);
    expect(log().sent[0]).toMatchObject({ title: "Fix checkout needs you", body: "It asks a question", sound: "NSUserNotificationDefaultSoundName", extra: { address: "t1" } });
    expect(log().window).toContainEqual(["requestUserAttention", 2]);
    await waitFor(() => expect(log().window).toContainEqual(["setBadgeCount", 1]));
    // Clicking it: Sheepy comes to the front, at that session.
    act(() => { log().click({ actionId: "tap", notification: { extra: { address: "t1" } } }); });
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    expect(log().window.map(([n]: any[]) => n)).toEqual(expect.arrayContaining(["setFocus", "unminimize", "show"]));
  });

  it("from the app: Sheepy's own notifications, taken back once stale, and a click opens the session", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    handlers.notify_send = () => true;
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Tea or coffee?" }] }), base(2, { state: "waiting", asks: [{ id: "q2", text: "Ship it?" }] })];
    await waitFor(() => expect(callsOf("notify_send")).toHaveLength(2), SLOW);
    expect(callsOf("notify_send")[0].note).toEqual({ id: "t1:ask:r1", title: "Fix checkout needs you", body: "It asks a question", sound: true, address: "t1" });
    expect(log().sent).toEqual([]); // not the plugin as well
    expect(log().window).toContainEqual(["requestUserAttention", 2]);
    // Router work's question answered elsewhere: its notification goes.
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Tea or coffee?" }] }), base(2)];
    await waitFor(() => expect(callsOf("notify_withdraw")).toContainEqual({ sent: [{ address: "t2", id: "t2:ask:q2" }], session: null }), SLOW);
    // A click: Rust brings Sheepy up and says which session; it opens, and what's left about it goes.
    focus(true);
    act(() => { emit("sheepy:notification-open", "t1"); });
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    await waitFor(() => expect(callsOf("notify_withdraw")).toContainEqual({ sent: [], session: "t1" }), SLOW);
    // Taken back once: nothing left to take.
    const n = callsOf("notify_withdraw").length;
    await reads();
    expect(callsOf("notify_withdraw")).toHaveLength(n);
    // Clicks about several sessions, or one that's gone, open nothing.
    act(() => { emit("sheepy:notification-open", null); emit("sheepy:notification-open", "t9"); });
    expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout");
  });

  it("two sessions done at once: one Mac notification naming both, taken back once both are opened", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    handlers.notify_send = () => true;
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    states = [1, 2].map((n) => base(n, { state: "idle", state_at: Date.now(), turns: 1, reply: "Finished." }));
    await waitFor(() => expect(callsOf("notify_send")).toHaveLength(1), SLOW);
    const folded = callsOf("notify_send")[0].note;
    expect(folded).toEqual({ id: `t1:done:${NOW - 90000},t2:done:${NOW - 90000}`, title: "2 sessions done", body: "Fix checkout, Router work", sound: false, address: null });
    const takenBack = () => callsOf("notify_withdraw").filter((c: any) => c.sent.some((x: any) => x.id === folded.id));
    // One of them opened: the other is still news.
    focus(true);
    fireEvent.click(side().getByText("Fix checkout"));
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    await reads();
    expect(takenBack()).toEqual([]);
    // Both: it goes, once.
    fireEvent.click(side().getByText("Router work"));
    await waitFor(() => expect(takenBack()).toEqual([{ sent: [{ address: null, id: folded.id }], session: null }]), SLOW);
    await reads();
    expect(takenBack()).toHaveLength(1);
  });

  it("a machine's sign-in on the Mac: kept while any of its sessions waits, even one blocked after it was sent", async () => {
    stubFocus();
    const plain = (n: number, status: any) => ({ address: `t${n}`, state: "live", agent: "claude", title: `Plain ${n}`, labels: {},
      status, status_ms: status?.state === "blocked" ? Date.now() : NOW - 60000, foreground: { name: "claude", pid: 80 + n, cwd: "/srv/shop" } });
    const auth = { state: "blocked", kind: "auth", msg: "Please run /login" };
    const working = { state: "working" };
    serve([base(1)]);
    handlers.terminals = () => ({ terminals: [term(1, "Fix checkout"), plain(3, working), plain(4, working)] });
    handlers.notify_send = () => true;
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    act(() => { emit("terminals", { terminals: [term(1, "Fix checkout"), plain(3, auth), plain(4, working)] }); });
    await waitFor(() => expect(callsOf("notify_send").map((c: any) => c.note.title)).toEqual(["Sign in again on this computer"]), SLOW);
    const sent = callsOf("notify_send")[0].note;
    const takenBack = () => callsOf("notify_withdraw").filter((c: any) => c.sent.some((x: any) => x.id === sent.id));
    // Another blocked later, then the first signs in: one still waits.
    act(() => { emit("terminals", { terminals: [term(1, "Fix checkout"), plain(3, auth), plain(4, auth)] }); });
    await reads();
    act(() => { emit("terminals", { terminals: [term(1, "Fix checkout"), plain(3, working), plain(4, auth)] }); });
    await reads();
    expect(takenBack()).toEqual([]);
    expect(callsOf("notify_send")).toHaveLength(1);
    // None waits: it goes.
    act(() => { emit("terminals", { terminals: [term(1, "Fix checkout"), plain(3, working), plain(4, working)] }); });
    await waitFor(() => expect(takenBack()).toHaveLength(1), SLOW);
  });

  it("a fold is taken back once the sessions it names are opened or closed", async () => {
    stubFocus();
    serve([base(1), base(2)]);
    handlers.notify_send = () => true;
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    states = [1, 2].map((n) => base(n, { state: "idle", state_at: Date.now(), turns: 1, reply: "Finished." }));
    await waitFor(() => expect(callsOf("notify_send")).toHaveLength(1), SLOW);
    const folded = callsOf("notify_send")[0].note;
    const takenBack = () => callsOf("notify_withdraw").filter((c: any) => c.sent.some((x: any) => x.id === folded.id));
    focus(true);
    fireEvent.click(side().getByText("Fix checkout"));
    await reads();
    expect(takenBack()).toEqual([]);
    // Router work closed for good: nothing left in the fold that's news.
    act(() => { emit("terminals", { terminals: [term(1, "Fix checkout")] }); });
    await waitFor(() => expect(takenBack()).toEqual([{ sent: [{ address: null, id: folded.id }], session: null }]), SLOW);
  });

  it("a fold naming the session open in Sheepy's window, while Sheepy is in the background: kept until the person is back", async () => {
    stubFocus();
    focus(true);
    serve([base(1), base(2)]);
    handlers.notify_send = () => true;
    render(<App />);
    fireEvent.click(await side().findByText("Fix checkout"));
    await reads();
    focus(false);
    act(() => { window.dispatchEvent(new Event("blur")); });
    states = [1, 2].map((n) => base(n, { state: "idle", state_at: Date.now(), turns: 1, reply: "Finished." }));
    await waitFor(() => expect(callsOf("notify_send")).toHaveLength(1), SLOW);
    const folded = callsOf("notify_send")[0].note;
    expect(folded.title).toBe("2 sessions done");
    const takenBack = () => callsOf("notify_withdraw").filter((c: any) => c.sent.some((x: any) => x.id === folded.id));
    // Router work closed while the person is away: Fix checkout, open behind, still hasn't been seen.
    act(() => { emit("terminals", { terminals: [term(1, "Fix checkout")] }); });
    await reads();
    expect(takenBack()).toEqual([]);
    // Back in Sheepy, at Fix checkout: it goes.
    focus(true);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(takenBack()).toEqual([{ sent: [{ address: null, id: folded.id }], session: null }]), SLOW);
  });

  it("after a restart: what macOS still shows is taken back once stale; what's still news, once it is", async () => {
    stubFocus();
    serve([base(1), base(2, { state: "waiting", asks: [{ id: "q2", text: "Ship it?" }] })]);
    handlers.notify_send = () => true;
    // From before the restart: Fix checkout's question (answered since), Router work's (still asked), a closed session's Done.
    handlers.notify_delivered = () => [{ address: "t1", id: "t1:ask:r1" }, { address: "t2", id: "t2:ask:q2" }, { address: "t9", id: "t9:done:5" }];
    render(<App />);
    await side().findByText("Fix checkout");
    // Each taken back once its session is known: the closed one at once, the answered one once its state is read.
    const back = () => callsOf("notify_withdraw").flatMap((c: any) => c.sent.map((x: any) => x.id));
    await waitFor(() => expect(back().sort()).toEqual(["t1:ask:r1", "t9:done:5"]), SLOW);
    await reads();
    expect(back().sort()).toEqual(["t1:ask:r1", "t9:done:5"]); // Router work's, still asked, stays
    expect(callsOf("notify_send")).toEqual([]); // Router work's question was there before: not sent again
    // Router work's question answered: its notification from before goes too.
    states = [base(1), base(2)];
    await waitFor(() => expect(back().sort()).toEqual(["t1:ask:r1", "t2:ask:q2", "t9:done:5"]), SLOW);
  });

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
  });

  it("a question read in Sheepy isn't sent to the Mac on leaving; one still unread is, even once its notice went by itself", async () => {
    stubFocus();
    focus(true);
    serve([base(1), base(2)]);
    render(<App />);
    fireEvent.click(await side().findByText("Router work"));
    await reads();
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Deploy now?" }] }), base(2)];
    await screen.findByText("Fix checkout needs you", {}, SLOW);
    // Its session opened from the sidebar, not the notice, and read there.
    fireEvent.click(side().getByText("Fix checkout"));
    await waitFor(() => expect(document.querySelector(".chat-head")?.textContent).toContain("Fix checkout"));
    // Then a question in the other session, shown as a notice and not read.
    states = [base(1, { state: "waiting", asks: [{ id: "r1", text: "Deploy now?" }] }), base(2, { state: "waiting", asks: [{ id: "q2", text: "Ship it?" }] })];
    await screen.findByText("Router work needs you", {}, SLOW);
    // Its notice goes by itself (NOTICE_FOR): that isn't the person dismissing it.
    await waitFor(() => expect(screen.queryByText("Router work needs you")).toBeNull(), { timeout: NOTICE_FOR + SLOW.timeout });
    expect(log().sent).toEqual([]);
    // Leaving Sheepy: only the unread one goes to the Mac (both are looked at in one pass).
    focus(false);
    act(() => { window.dispatchEvent(new Event("blur")); });
    await waitFor(() => expect(log().sent.map((n: any) => n.title)).toEqual(["Router work needs you"]), SLOW);
  });

  it("two Codex sessions asking their question 0: two notices, each dismissed on its own and then not sent to the Mac", async () => {
    stubFocus();
    focus(true);
    serve([base(1), base(2)]);
    handlers.notify_send = () => true;
    const errors = vi.spyOn(console, "error");
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    states = [base(1, { state: "waiting", asks: [{ id: 0, text: "Run make deploy?" }] }), base(2, { state: "waiting", asks: [{ id: 0, text: "Edit a.js?" }] })];
    const first = await screen.findByText("Fix checkout needs you", {}, SLOW);
    expect(screen.getByText("Router work needs you")).toBeTruthy();
    fireEvent.click(within(first.closest(".banner") as HTMLElement).getByRole("button", { name: "Dismiss: Fix checkout needs you" }));
    expect(screen.queryByText("Fix checkout needs you")).toBeNull();
    expect(screen.getByText("Router work needs you")).toBeTruthy();
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("same key"))).toEqual([]);
    // Away: only the one not dismissed goes to the Mac (both are looked at in one pass), with an id Rust takes.
    focus(false);
    act(() => { window.dispatchEvent(new Event("blur")); });
    await waitFor(() => expect(callsOf("notify_send").map((c: any) => c.note)).toEqual([{ id: "t2:ask:0", title: "Router work needs you", body: "It asks a question", sound: true, address: "t2" }]), SLOW);
  });

  it("nothing replayed when Sheepy starts, and nothing for quick work", async () => {
    stubFocus();
    serve([base(1, { state: "waiting", asks: [{ id: "r0", text: "An old question" }] }), base(2, { state: "idle", reply: "Old news" })]);
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    states = [base(1, { state: "waiting", asks: [{ id: "r0", text: "An old question" }] }), base(2, { state: "idle", input_at: Date.now() - 5000, state_at: Date.now(), reply: "Quick" })];
    await reads();
    expect(log().sent).toEqual([]);
  });

  it("the settings: Done off, saved; and a muted session says nothing", async () => {
    stubFocus();
    localStorage.setItem("keys", JSON.stringify({ palette: ["cmd+p"] }));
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
    await reads();
    expect(log().sent).toEqual([]); // Done is off, and Router work is muted
    act(() => { window.dispatchEvent(new CustomEvent("sheepy:notifications")); });
    const again = await screen.findByRole("dialog", { name: "Notifications" });
    expect(within(again).getByText(/Router work/)).toBeTruthy();
    expect(within(again).getByText("Mute the open one from Show commands (⌘P)")).toBeTruthy(); // the palette's key as set
    fireEvent.click(within(again).getByRole("button", { name: "Unmute Router work" }));
    expect(JSON.parse(localStorage.getItem("notify.muted")!)).toEqual([]);
  });
});

describe("notices in the window", () => {
  const note = (id: string, title: string) => ({ kind: "done", to: "app", address: "t1", title, body: "", sound: false, id });
  function Host({ initial }: { initial: any[] }) {
    const [notes, setNotes] = React.useState(initial);
    const gone = (id: string) => setNotes((x) => x.filter((n) => n.id !== id));
    return <NotifyNotices notices={notes} onOpen={() => {}} onDismiss={gone} onExpire={gone} />;
  }
  afterEach(() => { vi.useRealTimers(); });

  it("go by themselves after a few seconds, each on its own clock", () => {
    vi.useFakeTimers();
    render(<Host initial={[note("a", "First is done"), note("b", "Second is done")]} />);
    act(() => { vi.advanceTimersByTime(NOTICE_FOR - 100); });
    expect(screen.getByText("First is done")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByText("First is done")).toBeNull();
    expect(screen.queryByText("Second is done")).toBeNull();
  });

  it("stay while the pointer is on one, and go a while after it leaves", () => {
    vi.useFakeTimers();
    render(<Host initial={[note("a", "Held is done")]} />);
    const card = screen.getByText("Held is done").closest(".banner") as HTMLElement;
    act(() => { vi.advanceTimersByTime(NOTICE_FOR / 2); });
    fireEvent.mouseEnter(card);
    act(() => { vi.advanceTimersByTime(NOTICE_FOR * 3); });
    expect(screen.getByText("Held is done")).toBeTruthy();
    fireEvent.mouseLeave(card);
    act(() => { vi.advanceTimersByTime(NOTICE_FOR - 100); });
    expect(screen.getByText("Held is done")).toBeTruthy(); // a full stay again, not what was left
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByText("Held is done")).toBeNull();
  });
});

describe("turning on Mac notifications", READS, () => {
  it("off in System Settings: a card that opens them, gone once they're on; and in the settings too", async () => {
    let status = "off";
    serve([base(1), base(2)]);
    handlers.notify_status = () => status;
    render(<App />);
    const card = (await screen.findByText("Turn on notifications")).closest(".banner") as HTMLElement;
    expect(card.textContent).toContain("off for Sheepy in System Settings");
    fireEvent.click(within(card).getByText("Open Settings"));
    await waitFor(() => expect(callsOf("notify_open_settings")).toHaveLength(1));
    act(() => { window.dispatchEvent(new CustomEvent("sheepy:notifications")); });
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    expect(within(dialog).getByText(/Mac notifications are off/)).toBeTruthy();
    // Turned on there; back in Sheepy, it's looked at again.
    status = "allowed";
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(screen.queryByText("Turn on notifications")).toBeNull());
    expect(within(dialog).queryByText(/Mac notifications are off/)).toBeNull();
  });

  it("never asked: Turn on brings macOS's prompt; allowed, the card goes", async () => {
    serve([base(1), base(2)]);
    handlers.notify_status = () => "unasked";
    handlers.notify_request = () => "allowed";
    render(<App />);
    const card = (await screen.findByText("Turn on notifications")).closest(".banner") as HTMLElement;
    fireEvent.click(within(card).getByText("Turn on"));
    await waitFor(() => expect(screen.queryByText("Turn on notifications")).toBeNull());
    expect(callsOf("notify_request")).toHaveLength(1);
    expect(callsOf("notify_open_settings")).toHaveLength(0);
  });

  it("Not now: gone, and not asked again", async () => {
    serve([base(1), base(2)]);
    handlers.notify_status = () => "off";
    const first = render(<App />);
    fireEvent.click(within((await screen.findByText("Turn on notifications")).closest(".banner") as HTMLElement).getByText("Not now"));
    expect(screen.queryByText("Turn on notifications")).toBeNull();
    expect(localStorage.getItem("notify.offer")).toBe("declined");
    first.unmount();
    render(<App />);
    await side().findByText("Fix checkout");
    await reads();
    expect(screen.queryByText("Turn on notifications")).toBeNull();
  });

  it("nothing asked when allowed, under tauri dev, or with nothing going to the Mac", async () => {
    for (const [status, settings] of [["allowed", null], ["unsupported", null], ["off", { needs: { how: "app" }, done: { how: "app" }, stopped: { how: "off" }, ended: { how: "app" }, release: { how: "app" } }]] as const) {
      if (settings) localStorage.setItem("notify.settings", JSON.stringify(settings));
      serve([base(1), base(2)]);
      handlers.notify_status = () => status;
      const r = render(<App />);
      await side().findByText("Fix checkout");
      await waitFor(() => expect(callsOf("notify_status").length).toBeGreaterThan(0));
      // Its answer has been drawn by the time Sheepy has read the helpers twice more.
      await reads();
      expect(screen.queryByText("Turn on notifications")).toBeNull();
      r.unmount();
      localStorage.clear();
    }
  });
});
