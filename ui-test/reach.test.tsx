// What Sheepy knows of each machine's sessions (sessions_state's reach,
// decisions 8 and 9): one it's still checking says so, one whose look failed
// shows why under it, and the others show as they are.
import { describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers } from "./tauri";
import { WAIT } from "./patience";

const session = (address: string, title: string) => ({ address, state: "live", agent: "claude", title, labels: {},
  foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } });
const RETRY = new Date(2026, 11, 23, 9, 5).getTime();
let reach: Record<string, any> = {};

function serve() {
  handlers.terminals = () => ({ terminals: [session("t1", "Here"), session("vps/t2", "On vps"), session("devdesk/t3", "On devdesk"), session("box/t4", "On box")] });
  handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }, { name: "devdesk", state: "connected" }, { name: "box", state: "unreachable" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.sessions_state = () => ({ acting: false, sessions: [], machines: Object.entries(reach).map(([machine, r]) => ({ machine, reach: r })) });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const hostOf = (name: string) => (side().getByText(name, { selector: ".host-toggle .label" }).closest(".host") as HTMLElement);

describe("each machine, as Sheepy knows its sessions", () => {
  it("still checking: says so until it's known; a failed look: why, and when it looks again; the rest as they are", async () => {
    reach = { "": { now: "live" }, vps: { now: "down", why: "vps didn't answer within 30 s", retry_at: RETRY }, devdesk: { now: "checking" },
      box: { now: "down", why: "box is unreachable: connection refused", retry_at: null } };
    serve();
    render(<App />);
    await side().findByText("On devdesk");
    await waitFor(() => expect(within(hostOf("devdesk")).getByText("checking…")).toBeTruthy());
    expect(within(hostOf("vps")).getByRole("status").textContent).toBe("vps didn't answer within 30 s: Sheepy looks again at 09:05.");
    expect(within(hostOf("vps")).queryByText("checking…")).toBeNull();
    // Its sessions stay listed, as herdr-core has them.
    expect(within(hostOf("vps")).getByText("On vps")).toBeTruthy();
    expect(within(hostOf("This computer")).queryByRole("status")).toBeNull();
    expect(within(hostOf("This computer")).queryByText("checking…")).toBeNull();
    // herdr-core can't reach box: its own word for that, once, not Sheepy's too.
    expect(within(hostOf("box")).getByText(/Out of reach \(unreachable\)/)).toBeTruthy();
    expect(within(hostOf("box")).queryByText(/connection refused/)).toBeNull();
    // devdesk read: known now.
    reach = { ...reach, devdesk: { now: "live" } };
    await waitFor(() => expect(within(hostOf("devdesk")).queryByText("checking…")).toBeNull(), WAIT);
    expect(screen.queryAllByText("checking…")).toEqual([]);
  });

  it("herdr-core being updated: \"updating…\", never down or checking, its sessions listed; then as it is", async () => {
    reach = { "": { now: "live" }, vps: { now: "updating" }, devdesk: { now: "live" }, box: { now: "live" } };
    serve();
    render(<App />);
    await side().findByText("On vps");
    await waitFor(() => expect(within(hostOf("vps")).getByText("updating…")).toBeTruthy());
    expect(within(hostOf("vps")).queryByText("checking…")).toBeNull();
    expect(within(hostOf("vps")).queryByRole("status")).toBeNull();
    expect(within(hostOf("vps")).getByText("On vps")).toBeTruthy();
    expect(within(hostOf("devdesk")).queryByText("updating…")).toBeNull();
    // This computer's update: every machine with it.
    reach = { "": { now: "updating" }, vps: { now: "updating" }, devdesk: { now: "updating" }, box: { now: "live" } };
    await waitFor(() => expect(within(hostOf("This computer")).getByText("updating…")).toBeTruthy(), WAIT);
    expect(within(hostOf("devdesk")).getByText("updating…")).toBeTruthy();
    expect(screen.queryAllByRole("status")).toEqual([]);
    reach = { "": { now: "live" }, vps: { now: "live" }, devdesk: { now: "live" }, box: { now: "live" } };
    await waitFor(() => expect(screen.queryAllByText("updating…")).toEqual([]), WAIT);
  });

  it("a machine whose line reconnects as its herdr-core is updated: \"updating…\", not out of reach", async () => {
    reach = { "": { now: "live" }, vps: { now: "updating" }, devdesk: { now: "live" }, box: { now: "updating" } };
    serve();
    // vps's line is coming back; box's is lost for now.
    handlers.machines = () => ({ machines: [{ name: "vps", state: "connecting" }, { name: "devdesk", state: "connected" }, { name: "box", state: "unreachable" }] });
    render(<App />);
    await side().findByText("On vps");
    await waitFor(() => expect(within(hostOf("vps")).getByText("updating…")).toBeTruthy());
    expect(within(hostOf("box")).getByText("updating…")).toBeTruthy();
    for (const m of ["vps", "box"]) {
      expect(within(hostOf(m)).queryByText(/Out of reach/)).toBeNull();
      expect(hostOf(m).querySelector(".host-toggle .dot")).toBeNull();
      expect(within(hostOf(m)).queryByRole("status")).toBeNull();
    }
    // The update done, still out of reach: said as before.
    reach = { ...reach, box: { now: "live" } };
    await waitFor(() => expect(within(hostOf("box")).getByText(/Out of reach \(unreachable\)/)).toBeTruthy(), WAIT);
    expect(within(hostOf("box")).queryByText("updating…")).toBeNull();
  });
});
