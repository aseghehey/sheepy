// Where the model picker's choices come from (lib/modelSource.js): the
// agent's own list, kept, and shown even when the agent can't be asked.
import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { PickCard } from "../src/components/PickCard";
import { handlers, callsOf } from "./tauri";
import { KEPT_PREFIX, listOf } from "../src/lib/modelSource.js";

// As Claude Code 2.1.358 lists them (test/fixtures/models/claude-initialize.jsonl).
const CLAUDE = { stamp: "0123456789abcdef", default: "claude-opus-5-6", models: [
  { slug: "default", name: "Default", efforts: ["low", "high"], resolved: "claude-opus-5-6" },
  { slug: "fable", name: "Fable", efforts: ["low", "high"], resolved: "claude-fable-5" },
  { slug: "claude-sonnet-5-5", name: "Sonnet 5.5", efforts: ["low", "high"], resolved: "claude-sonnet-5-5" },
  { slug: "example-router", name: "Example Router", efforts: [], resolved: "example-router" },
] };
const pick = (current: string | null = null, machine: string | null = null) =>
  render(<PickCard what="model" agent="claude" machine={machine} current={{ model: current, effort: null }} onPick={async () => {}} onClose={() => {}} />);

describe("the model picker's choices", () => {
  it("are the models Claude Code lists, asked of it, not a list of Sheepy's", async () => {
    handlers.agent_models = () => CLAUDE;
    pick();
    const card = screen.getByRole("dialog", { name: "Choose the model" });
    for (const name of ["Default", "Fable", "Sonnet 5.5", "Example Router"]) expect(await within(card).findByText(name)).toBeTruthy();
    expect(callsOf("agent_models")).toEqual([{ machine: null, agent: "claude", stamp: null }]);
  });

  it("mark the session's model whether it's named by the alias it was chosen as or by the model that alias stands for, adding no second one", async () => {
    handlers.agent_models = () => CLAUDE;
    for (const current of ["claude-fable-5", "fable"]) {
      const { unmount } = pick(current);
      const card = screen.getByRole("dialog", { name: "Choose the model" });
      const fable = await within(card).findByRole("option", { name: "Fable" });
      expect(fable.getAttribute("aria-selected"), current).toBe("true");
      expect(within(card).getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true").length, current).toBe(1);
      expect(within(card).getAllByRole("option").length, current).toBe(4);
      unmount();
    }
    pick("claude-opus-5-6");
    const card = screen.getByRole("dialog", { name: "Choose the model" });
    expect((await within(card).findByRole("option", { name: "Default" })).getAttribute("aria-selected"), "what the default stands for, with no other named").toBe("true");
  });

  it("fail open: the last list Claude Code gave, with the session's own model, and how to type another", async () => {
    localStorage.setItem(`${KEPT_PREFIX}claude:vps`, JSON.stringify({ models: listOf(CLAUDE), standard: null, stamp: CLAUDE.stamp, at: 1 }));
    handlers.agent_models = () => { throw "claude: command not found"; };
    pick("claude-opus-4-1", "vps");
    const card = screen.getByRole("dialog", { name: "Choose the model" });
    expect(within(card).getByText("Fable")).toBeTruthy();
    expect(within(card).getByText("Opus 4.1")).toBeTruthy();
    expect(await within(card).findByText(/couldn't be read just now: these are the ones it listed last\. Type \/model and a model's id/)).toBeTruthy();
  });
});
