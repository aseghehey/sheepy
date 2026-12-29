// An agent Sheepy knows no models of (every feature false, as a new one
// starts): no model or effort menu anywhere, and not Claude Code's list.
// Kiro stands in for it, with its features turned off here.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { NewSessionPalette } from "../src/components/NewSessionPalette";
import { ModelMenu } from "../src/components/ModelMenu";
import { PickCard } from "../src/components/PickCard";
import { handlers, callsOf } from "./tauri";

vi.mock("../src/lib/agents.json", async (actual) => {
  const real: any = ((await actual()) as any).default;
  const none = Object.fromEntries(Object.keys(real.kiro.features).map((f) => [f, false]));
  return { default: { ...real, kiro: { ...real.kiro, features: none } } };
});

describe("an agent with no models known", () => {
  it("is started from the palette with no model or effort to choose, and none sent", async () => {
    localStorage.setItem("new.model", "opus");
    handlers.list_dirs = () => ({ state: "dir", path: "/home/me", dirs: [] });
    handlers.new_session = () => "t9";
    const onStarted = vi.fn();
    render(<NewSessionPalette hosts={[]} initial={{ machine: null, folder: "", group: "" }} folders={() => []} groups={() => []} onDone={() => {}} onStarted={onStarted} />);
    expect(screen.getByLabelText("Model")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "kiro" } });
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(screen.queryByLabelText("Effort")).toBeNull();
    await screen.findByText("Start in ~");
    fireEvent.keyDown(screen.getByLabelText("Folder"), { key: "Enter" });
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(callsOf("new_session")[0]).toMatchObject({ agent: "kiro", model: null, effort: null });
    expect(callsOf("agent_models")).toEqual([]);
    expect(localStorage.getItem("new.model")).toBe("opus");
  });

  it("has no model menu in its header, and no Claude Code models to pick in its chat", () => {
    const { container } = render(<ModelMenu address="t2" agent="kiro" status="idle" shown={{ model: null, effort: null, pending: false }} onChanged={() => {}} />);
    expect(container.innerHTML).toBe("");
    render(<PickCard what="model" agent="kiro" machine={null} current={{ model: null, effort: null }} onPick={async () => {}} onClose={() => {}} />);
    expect(screen.queryByText("Opus")).toBeNull();
    expect(screen.queryByText("Sonnet")).toBeNull();
  });

  it("leaves Claude Code its aliases", () => {
    render(<PickCard what="model" agent="claude" machine={null} current={{ model: null, effort: null }} onPick={async () => {}} onClose={() => {}} />);
    expect(screen.getByRole("option", { name: "Opus" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Opus, 1M context" })).toBeTruthy();
  });
});
