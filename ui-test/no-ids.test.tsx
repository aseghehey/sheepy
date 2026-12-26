// No id in any text the window shows (decision 1): not a conversation's,
// a terminal's address, a helper's key or a process id, in what's written
// or in a tooltip or a label read aloud, wherever a name has nothing better
// to fall back on: the sidebar, a chat, outside sessions, the reconciler's
// lines and notices, Archived, and the notification settings.
import { describe, expect, it } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const ID = "5791b893-935c-4c6e-a1d2-3b4c5d6e7f80";
const OTHER = "6802c904-a46d-4d7f-b2e3-4c5d6e7f8091";
const OUTSIDE = "7913da15-b57e-4e80-83f4-5d6e7f8091a2";
const KEY = "9e8d7c6b5a41";
// Ids that must not show, whole or as a prefix (Sheepy once showed 8 characters).
const IDS = [ID, OTHER, OUTSIDE, KEY, "vps/t9431", "t8642", "4242", "4321", "5353"]
  .flatMap((x) => [x, x.length > 8 ? x.slice(0, 8) : x]);

// Everything shown: the text, and what tooltips, labels and placeholders say.
function shown() {
  const parts = [document.body.textContent ?? ""];
  for (const el of document.body.querySelectorAll("*")) {
    for (const a of ["title", "aria-label", "placeholder", "alt", "aria-description"]) {
      const v = el.getAttribute(a);
      if (v) parts.push(v);
    }
  }
  return parts.join("\n");
}
const leaks = () => IDS.filter((x) => shown().includes(x));

function serve() {
  handlers.terminals = () => ({ terminals: [
    // No title, and its folder is the root: once named by its address.
    { address: "vps/t9431", state: "live", agent: "claude", title: "", labels: {}, cwd: "/",
      foreground: { name: "claude", pid: 4242, cwd: "/" }, status: { state: "idle" } },
    // Sheepy's chat with no name of its own yet.
    { address: "t8642", state: "live", agent: null, title: "", status: null, cwd: "/",
      labels: { "sheepy.helper": KEY, "sheepy.agent": "claude" }, foreground: { name: "Python", pid: 4321, cwd: "/" } },
  ] });
  handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.locate = () => null;
  handlers.agent_states = () => [{ key: KEY, state: "idle", session: null, log: null, version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
  handlers.discover = ({ machine }: any) => ({ sessions: machine === "vps" ? [] : [
    { agent: "codex", pid: 5353, ancestors: [1], cwd: "", session: OUTSIDE, log: `/h/.codex/sessions/rollout-x-${OUTSIDE}.jsonl`, title: null, status: "idle", app: null },
  ] });
  handlers.sessions_acting = () => true;
  handlers.sessions_state = () => ({ acting: true, beat: { app: "sheepy 0.2.1", pid: 4321, beat: Date.now() - 120_000 },
    actions: [{ kind: "resume", state: "waiting", machine: "vps", session: "shop", attempts: 1, error: "it didn't start.", retry_at: Date.now() }],
    machines: [{ machine: "", reach: { now: "live" } }, { machine: "vps", reach: { now: "live" } }], sessions: [] });
  handlers.search = ({ machine, args }: any) => (args[0] === "sessions" && !machine
    ? { sessions: [{ session: ID, project: "/srv/api", last_ts: Date.now() - 60_000, live: false }, { session: OTHER, last_ts: Date.now() - 120_000, live: false }] }
    : { sessions: [] });
  handlers.saved_sessions = ({ agent }: any) => agent !== "codex" ? { sessions: [] } : ({ sessions: [] });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

describe("no id in any rendered text", () => {
  it("across the sidebar, a chat, outside sessions, the reconciler, Archived and the notification settings", async () => {
    serve();
    render(<App />);
    // The sidebar: named by their agent, or as new, not by their address.
    expect(await side().findByText("Claude Code", { selector: ".row .label" })).toBeTruthy();
    expect(await side().findByText("New session", { selector: ".row .label" })).toBeTruthy();
    expect(await side().findByText("Codex", { selector: ".row .label" })).toBeTruthy();
    // The reconciler's lines, and an end's notice.
    expect(await screen.findByText(/hasn't answered since/)).toBeTruthy();
    await waitFor(() => {
      act(() => { emit("reconciler", { key: `ended:vps:${OTHER}`, failed: true, machine: "vps", resume: true,
        conversation: { machine: "vps", agent: "claude", agent_session_id: OTHER, cwd: "/", title: null, grp: null },
        text: "“a session” ended on vps (its agent quit). Sheepy no longer runs it." }); });
      expect(screen.queryByText(/Sheepy no longer runs it/)).not.toBeNull();
    });
    expect(leaks()).toEqual([]);
    // A chat open, before its first message.
    fireEvent.click(side().getByText("New session", { selector: ".row .label" }));
    expect(await screen.findByRole("button", { name: "Fork this session" })).toBeTruthy();
    expect(leaks()).toEqual([]);
    // An outside session's chat.
    fireEvent.click(side().getByText("Codex", { selector: ".row .label" }));
    expect(await screen.findByText(/Read-only here/)).toBeTruthy();
    expect(leaks()).toEqual([]);
    // Archived: named by their folder, else as a session.
    act(() => { window.dispatchEvent(new Event("sheepy:search")); });
    fireEvent.click(await screen.findByRole("button", { name: "Archived" }));
    expect(await screen.findByText("api", { selector: ".result .label" })).toBeTruthy();
    expect(screen.getByText("Session", { selector: ".result .label" })).toBeTruthy();
    expect(leaks()).toEqual([]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // The notification settings, a session muted.
    act(() => { window.dispatchEvent(new Event("sheepy:toggle-mute")); });
    act(() => { window.dispatchEvent(new Event("sheepy:notifications")); });
    expect(await screen.findByRole("dialog", { name: "Notifications" })).toBeTruthy();
    expect(leaks()).toEqual([]);
  });
});
