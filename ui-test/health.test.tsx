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

  it("alerts through Sheepy's own notifications from the app, else the plugin", async () => {
    handlers.machine_stats = () => "cpu=10\nmem=20\ndisk=/|100|97\n";
    handlers.notify_send = () => true;
    render(<Probe names={["vps"]} onStats={() => {}} />);
    await waitFor(() => expect(callsOf("notify_send")).toHaveLength(1));
    expect(callsOf("notify_send")[0].note).toMatchObject({ title: "vps: disk / 97% full", sound: false, address: null, id: "health:vps:vps: disk / 97% full" });
    expect((globalThis as any).__notify.sent).toEqual([]);
  });

  it("without them (tauri dev), the plugin", async () => {
    handlers.machine_stats = () => "cpu=10\nmem=20\ndisk=/|100|97\n";
    render(<Probe names={["vps"]} onStats={() => {}} />);
    await waitFor(() => expect((globalThis as any).__notify.sent).toHaveLength(1));
    expect((globalThis as any).__notify.sent[0]).toMatchObject({ title: "vps: disk / 97% full" });
  });
});
