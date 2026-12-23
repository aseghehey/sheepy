// What Sheepy's check last found wrong on each machine (sessions_state's
// violations, decision 22): under the machine in the sidebar, one line each
// in plain words, at most five, then how many more; nothing where there are
// none; never an id, an address or a kind's code.
import { describe, expect, it } from "vitest";
import { render, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers } from "./tauri";
import { WAIT } from "./patience";

const ID = "5791b893-935c-4c6e-a1d2-3b4c5d6e7f80";
const CODES = ["two_copies", "closed_running", "lost", "action_stuck", "fork_mismatch", "helper_gone_twice"];
const session = (address: string, title: string) => ({ address, state: "live", agent: "claude", title, labels: {},
  foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } });
let violations: Record<string, any[]> = {};

function serve() {
  handlers.terminals = () => ({ terminals: [session("t1", "Here"), session("vps/t2", "On vps"), session("devdesk/t3", "On devdesk")] });
  handlers.machines = () => ({ machines: [{ name: "vps", state: "connected" }, { name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  // devdesk still being checked: the window looks at the record every second.
  handlers.sessions_state = () => ({ acting: false, sessions: [], machines: ["", "vps", "devdesk"].map((machine) => ({ machine,
    reach: { now: machine === "devdesk" ? "checking" : "live" }, violations: violations[machine] ?? [] })) });
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const hostOf = (name: string) => (side().getByText(name, { selector: ".host-toggle .label" }).closest(".host") as HTMLElement);
// The lines of the check's note under a machine (its only note while it's live or checking).
const linesUnder = (name: string) => [...(within(hostOf(name)).queryByRole("status")?.children ?? [])].map((l) => l.textContent);

describe("each machine's check violations, under it", () => {
  it("each kind in its words under its own machine; nothing where there are none, and once the check finds none", async () => {
    violations = {
      vps: [
        // What sessions_state never sends, sent anyway: none of it shows.
        { kind: "two_copies", session: "Fix the build", about: "vps/t2,vps/t9", conversation: ID },
        { kind: "closed_running", session: "Old docs" },
        { kind: "lost", session: null },
        { kind: "action_stuck", session: "Fix the build" },
        { kind: "fork_mismatch", session: null },
      ],
      "": [{ kind: "helper_gone_twice", session: "Here" }],
    };
    serve();
    render(<App />);
    await side().findByText("On devdesk");
    await waitFor(() => expect(linesUnder("vps")).toHaveLength(5));
    expect(linesUnder("vps")).toEqual([
      "“Fix the build” runs twice here.",
      "“Old docs” is closed in Sheepy's record, but it runs here.",
      "A session had a terminal here, and now has neither a terminal nor a record of its end.",
      "Sheepy's action on “Fix the build” hasn't finished.",
      "A session's terminal names another parent than Sheepy's record.",
    ]);
    expect(linesUnder("This computer")).toEqual(["Sheepy's check found a problem with “Here”: helper gone twice"]);
    expect(linesUnder("devdesk")).toEqual([]);
    expect(within(hostOf("devdesk")).getByText("checking…")).toBeTruthy();
    // Its sessions stay listed, as herdr-core has them.
    expect(within(hostOf("vps")).getByText("On vps")).toBeTruthy();
    const text = document.body.textContent ?? "";
    for (const leak of [ID, ID.slice(0, 8), "vps/t2", "vps/t9", ...CODES.filter((c) => c.includes("_"))]) expect(text).not.toContain(leak);
    const notes = [...document.querySelectorAll(".host-note")].map((n) => n.textContent).join("\n");
    for (const code of CODES) expect(notes).not.toContain(code);
    // The check finds none on vps now: its note goes.
    violations = { "": violations[""] };
    await waitFor(() => expect(linesUnder("vps")).toEqual([]), WAIT);
    expect(linesUnder("This computer")).toHaveLength(1);
  });

  it("at most five lines under a machine, then how many more", async () => {
    violations = { vps: ["A", "B", "C", "D", "E", "F", "G"].map((name) => ({ kind: "two_copies", session: name })) };
    serve();
    render(<App />);
    await side().findByText("On vps");
    await waitFor(() => expect(linesUnder("vps")).toEqual([
      "“A” runs twice here.", "“B” runs twice here.", "“C” runs twice here.", "“D” runs twice here.", "“E” runs twice here.",
      "and 2 more",
    ]));
    expect(linesUnder("This computer")).toEqual([]);
  });
});
