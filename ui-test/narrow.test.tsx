// A narrow chat (beside the file panel, or a small window): the header's
// word buttons are icons, the place it runs is left out, and the message
// box's words are short enough for one line.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";

const KEY = "6b133875abcd";
function serve(state: string) {
  handlers.terminals = () => ({ terminals: [{ address: "devhost/t7", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": KEY, "sheepy.agent": "claude", "sheepy.title": "Fix checkout" }, foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } }] });
  handlers.machines = () => ({ machines: [{ name: "devhost", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: KEY, state, session: "s1", log: "/h/.claude/projects/-srv-shop/s1.jsonl", version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${KEY}/events.jsonl`;
}
const chatWidth = (px: number) => vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
  const w = this.classList?.contains("chat") ? px : 0;
  return { width: w, height: 0, top: 0, left: 0, right: w, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
});
afterEach(() => { vi.restoreAllMocks(); });

async function open() {
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").length).toBeGreaterThan(0));
}

describe("a narrow chat", () => {
  it("shows its header's word buttons as icons, still named, and a short placeholder", async () => {
    chatWidth(450);
    serve("working");
    await open();
    await waitFor(() => expect(document.querySelector(".chat.narrow")).toBeTruthy());
    const btn = await screen.findByRole("button", { name: "Open in terminal" });
    expect(btn.querySelector("svg")).toBeTruthy();
    expect(await screen.findByPlaceholderText("Queued until Claude is ready")).toBeTruthy();
  });

  it("isn't narrow when wide: the long words", async () => {
    chatWidth(900);
    serve("working");
    await open();
    expect(await screen.findByPlaceholderText("Message Claude (it's queued until Claude is ready)")).toBeTruthy();
    expect(document.querySelector(".chat.narrow")).toBeNull();
  });
});
