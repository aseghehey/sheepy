// Machines' health: every machine asked at once.
import { describe, expect, it } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { useHealth } from "../src/components/Machines";
import { handlers, callsOf } from "./tauri";

function Probe({ names, onStats }: { names: (string | null)[]; onStats: (s: any) => void }) {
  onStats(useHealth(names));
  return null;
}

describe("machines' health", () => {
  it("is asked of every machine at once: one that doesn't answer holds up no other", async () => {
    handlers.machine_stats = ({ machine }: any) => (machine === "slow" ? new Promise(() => {}) : "cpu=10\nmem=20\n");
    let latest: any = {};
    render(<Probe names={["slow", null, "vps"]} onStats={(s) => { latest = s; }} />);
    await waitFor(() => expect(latest[""]?.cpu).toBe(10));
    await waitFor(() => expect(latest.vps?.mem).toBe(20));
    expect(latest.slow).toBeUndefined();
    expect(callsOf("machine_stats").map((c) => c.machine).sort()).toEqual([null, "slow", "vps"].sort() as any);
  });
});
