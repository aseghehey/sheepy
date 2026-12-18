// The conversation's outline: the person's prompts, floating at its right
// edge, each a way back to it.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { WAIT } from "./patience";

const LOG = "/h/.claude/projects/-srv-api/0412402d-2239-43de-b2a4-2e360538da88.jsonl";
function serve() {
  handlers.terminals = () => ({ terminals: [{ address: "t1", state: "live", agent: "claude", title: "Tune cache", labels: {},
    foreground: { name: "claude", pid: 7, cwd: "/srv/api" }, status: { state: "idle" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => LOG;
}
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);
const say = (uuid: string, text: string) => ({ type: "user", uuid, message: { role: "user", content: text } });
const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
const open = async (records: any[]) => {
  localStorage.removeItem("target");
  serve();
  render(<App />);
  fireEvent.click(await side().findByText("Tune cache"));
  await waitFor(() => expect(callsOf("follow").some((c: any) => c.id === "session:t1" && !c.plain)).toBe(true));
  emit("log", { id: "session:t1", first: true, from: 0, to: 100, lines: records.map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
};

describe("the outline", () => {
  it("lists the person's prompts, the first in view marked, and goes to one when clicked", async () => {
    await open([say("u1", "Find the slow query\nin the orders service"), reply("a1", "It's the join."), say("u2", "Add an index"), reply("a2", "Added."), say("u3", "Ship it")]);
    const nav = await screen.findByRole("navigation", { name: "Outline of this conversation" });
    const items = within(nav).getAllByRole("listitem");
    expect(items.map((b) => b.textContent)).toEqual(["1Find the slow query", "2Add an index", "3Ship it"]);
    expect(items[0].getAttribute("aria-current")).toBe("true");
    expect(nav.querySelectorAll(".outline-tick")).toHaveLength(3);
    // Near (drawn, in view): a smooth scroll, and the prompt glows where it lands.
    (globalThis as any).__scrolledTo = [];
    fireEvent.click(items[2]);
    expect((globalThis as any).__scrolledTo).toEqual([{ index: 4, align: "start", behavior: "smooth", offset: -12 }]);
    await waitFor(() => expect(document.querySelector('.entry[data-index="4"]')?.classList.contains("landed")).toBe(true));
    await waitFor(() => expect(document.querySelector(".entry.landed")).toBeNull(), WAIT);
    expect((globalThis as any).__scrolledTo).toEqual([{ index: 4, align: "start", behavior: "smooth", offset: -12 }]);
  });

  it("scrolling up on entering a conversation isn't undone by its going to the end", async () => {
    await open([say("u1", "Find the slow query"), reply("a1", "It's the join."), say("u2", "Add an index")]);
    await screen.findByRole("navigation", { name: "Outline of this conversation" });
    (globalThis as any).__scrolledTo = [];
    fireEvent.wheel(document.querySelector(".virtuoso") as HTMLElement, { deltaY: -400 });
    await new Promise((r) => setTimeout(r, 800));
    expect((globalThis as any).__scrolledTo).toEqual([]);
  });

  it("fades to a prompt far off: out, there, back in", async () => {
    await open([say("u1", "Find the slow query"), reply("a1", "It's the join."), say("u2", "Add an index"), reply("a2", "Added.")]);
    const nav = await screen.findByRole("navigation", { name: "Outline of this conversation" });
    // The first prompt, far above the view.
    const target = document.querySelector('.entry[data-index="0"]') as HTMLElement;
    target.getBoundingClientRect = () => ({ top: -9000, bottom: -8900, left: 0, right: 0, width: 0, height: 100, x: 0, y: -9000, toJSON() {} }) as DOMRect;
    (globalThis as any).__scrolledTo = [];
    fireEvent.click(within(nav).getAllByRole("listitem")[0]);
    expect(document.querySelector(".conversation")?.classList.contains("fading")).toBe(true);
    expect((globalThis as any).__scrolledTo).toEqual([]);
    await waitFor(() => expect((globalThis as any).__scrolledTo).toEqual([{ index: 0, align: "start", behavior: "auto", offset: -12 }]));
    // Nothing takes it back to the end afterwards (entering a conversation goes there again for a moment).
    await new Promise((r) => setTimeout(r, 800));
    expect((globalThis as any).__scrolledTo).toEqual([{ index: 0, align: "start", behavior: "auto", offset: -12 }]);
    await waitFor(() => expect(document.querySelector(".conversation")?.classList.contains("fading")).toBe(false));
    expect(document.querySelector('.entry[data-index="0"]')?.classList.contains("landed")).toBe(true);
  });

  it("isn't shown for a conversation of one prompt", async () => {
    await open([say("u1", "Find the slow query"), reply("a1", "It's the join.")]);
    await screen.findByText("It's the join.");
    expect(screen.queryByRole("navigation", { name: "Outline of this conversation" })).toBeNull();
  });
});
