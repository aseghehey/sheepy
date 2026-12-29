// How long things take (⌘K): the store's summaries, as a table.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { Timings } from "../src/components/Timings";
import { handlers } from "./tauri";

describe("how long things take", () => {
  it("shows each kind on each machine: typical, slow, slowest, failures, and its steps", async () => {
    handlers.store_timings = () => [
      { kind: "new", machine: null, count: 4, failed: 1, p50: 3000, p90: 14279, max: 14279, last: 1, steps: [["look", 30], ["start", 150], ["ready", 2790], ["agent", 2400]] },
      { kind: "open", machine: "devhost", count: 9, failed: 0, p50: 820, p90: 1300, max: 2100, last: 2, steps: [["read", 810]] },
    ];
    render(<Timings onClose={() => {}} />);
    const rows = await screen.findAllByRole("row");
    expect(rows).toHaveLength(3);
    const first = within(rows[1]);
    expect(first.getByText("New session")).toBeTruthy();
    expect(first.getByText("this computer")).toBeTruthy();
    expect(first.getByText("3.0 s")).toBeTruthy();
    expect(first.getAllByText("14 s")).toHaveLength(2);
    expect(first.getByText(/1 failed/)).toBeTruthy();
    expect(first.getByText("look 30 ms · start 150 ms · ready 2.8 s (agent 2.4 s)")).toBeTruthy();
    const second = within(rows[2]);
    expect(second.getByText("Open a chat")).toBeTruthy();
    expect(second.getByText("devhost")).toBeTruthy();
    expect(second.queryByText(/failed/)).toBeNull();
  });

  it("says when nothing is timed yet, and closes", async () => {
    handlers.store_timings = () => [];
    let closed = 0;
    render(<Timings onClose={() => closed++} />);
    expect(await screen.findByText(/Nothing timed yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(closed).toBe(2);
  });

  it("a store that can't be read says so", async () => {
    handlers.store_timings = () => { throw "the session store couldn't be opened"; };
    render(<Timings onClose={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/couldn't be opened/);
  });
});
