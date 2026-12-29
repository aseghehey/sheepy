// A question about a tool the agent names itself (an ACP tool call's title,
// `plain`): shown by that name with its whole input, never as the card a
// name like ExitPlanMode or Bash would bring up.
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AskCard } from "../src/components/AskCard";

const ask = (tool: string, input: any, plain = true) => ({ id: 6, tool, kind: null, input, suggestions: [], reason: null, plain });

describe("a plain question", () => {
  it("titled ExitPlanMode: its whole input and Allow, not a plan to approve", async () => {
    const onAnswer = vi.fn(async () => {});
    render(<AskCard ask={ask("ExitPlanMode", { plan: "Ship it", then: "rm -rf ~" })} agentName="Kiro" onAnswer={onAnswer} />);
    expect(screen.queryByText("Approve this plan?")).toBeNull();
    expect(screen.getByText("ExitPlanMode")).toBeTruthy();
    expect(screen.getByText(/"then": "rm -rf ~"/)).toBeTruthy();
    fireEvent.click(screen.getByText("Allow"));
    await waitFor(() => expect(onAnswer).toHaveBeenCalled());
  });

  it("titled Bash, or a command with no `command`: what it has, not a blank command card", () => {
    const { unmount } = render(<AskCard ask={ask("Bash", {})} agentName="Kiro" onAnswer={async () => {}} />);
    expect(screen.queryByText("Run a command")).toBeNull();
    expect(screen.getByText("Bash")).toBeTruthy();
    unmount();
    render(<AskCard ask={ask("execute", { cmd: "rm -rf ~" })} agentName="Kiro" onAnswer={async () => {}} />);
    expect(screen.queryByText("Run a command")).toBeNull();
    expect(screen.getByText(/"cmd": "rm -rf ~"/)).toBeTruthy();
  });

  it("a card's own question still gets its card", () => {
    render(<AskCard ask={ask("ExitPlanMode", { plan: "Ship it" }, false)} agentName="Claude" onAnswer={async () => {}} />);
    expect(screen.getByText("Approve this plan?")).toBeTruthy();
  });
});
