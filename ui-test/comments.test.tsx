// Comments on a file in the viewer, discussed with the agent: select text,
// comment, publish (a line in the document's comments file, a message to
// the session it was opened from), the agent's replies, resolving, stale
// threads, and the list a narrow viewer has instead of a margin.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import App from "../src/App";
import { handlers, emit, callsOf } from "./tauri";
import { commentsName } from "../src/lib/comments.js";
import { HELPER_VERSION } from "../src/lib/helper.js";

afterEach(() => { vi.useRealTimers(); });

const DOC = "/srv/shop/PLAN.md";
const PLAN = ["# Shop plan", "", "We ship on Friday. Then we rest.", "", "## Next steps", "", "- Back up first.", "- Warm the cache."].join("\n");
const NAME = commentsName(DOC);
const HOME = "/Users/ana/.sheepy/comments";
const T = 1765700000000;

// The document and its comments file, as the machine has them.
let doc = { text: PLAN, mtime: 1000 };
let notes: Record<string, string> = {};

function serve({ address = "t1", helper = false }: { address?: string; helper?: boolean } = {}) {
  doc = { text: PLAN, mtime: 1000 };
  notes = {};
  const term = helper
    ? { address, state: "live", agent: null, title: "", status: null, labels: { "sheepy.helper": "6b133875abcd", "sheepy.agent": "claude", "sheepy.title": "Fix checkout" },
      foreground: { name: "Python", pid: 70, cwd: "/srv/shop" } }
    : { address, state: "live", agent: "claude", title: "Fix checkout", labels: {}, foreground: { name: "claude", pid: 7, cwd: "/srv/shop" }, status: { state: "idle" } };
  handlers.terminals = () => ({ terminals: [term] });
  handlers.machines = () => ({ machines: address.includes("/") ? [{ name: "devdesk", state: "connected" }] : [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.locate = () => "/h/.claude/projects/p/s1.jsonl";
  handlers.user_name = () => "Ana Lima";
  if (helper) {
    handlers.agent_states = () => [{ key: "6b133875abcd", state: "idle", session: "s1", log: "/h/.claude/projects/p/s1.jsonl", version: HELPER_VERSION }];
    handlers.agent_events = () => "/h/.sheepy/agents/6b133875abcd/events.jsonl";
    handlers.agent_command = () => null;
  }
  handlers.read_file = ({ path, known }: any) => {
    if (path.startsWith("~/.sheepy/comments/")) {
      const name = path.split("/").pop();
      if (!(name in notes)) throw `There's no file at ${HOME}/${name}`;
      return { path: `${HOME}/${name}`, size: notes[name].length, mtime: 1, text: notes[name], data: null };
    }
    if (path !== DOC) throw `There's no file at ${path}`;
    if (known && known.mtime === doc.mtime) return { path, size: doc.text.length, mtime: doc.mtime, text: null, data: null };
    return { path, size: doc.text.length, mtime: doc.mtime, text: doc.text, data: null };
  };
  handlers.comments_append = ({ name, records }: any) => {
    notes[name] = (notes[name] ?? "") + records.map((r: any) => `${JSON.stringify(r)}\n`).join("");
    return `${HOME}/${name}`;
  };
}
const write = (...records: any[]) => { notes[NAME] = (notes[NAME] ?? "") + records.map((r) => `${JSON.stringify(r)}\n`).join(""); };
const line = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

async function openPlan({ address = "t1", wide = true } = {}) {
  if (wide) localStorage.setItem("view", JSON.stringify({ viewerWidth: 900 }));
  render(<App />);
  fireEvent.click(await within(document.querySelector("aside.sidebar") as HTMLElement).findByText("Fix checkout"));
  await waitFor(() => expect(callsOf("follow").some((f: any) => f.id === `session:${address}`)).toBe(true));
  emit("log", { id: `session:${address}`, first: true, from: 0, to: 100, lines: [{ at: 0, line: line(`Wrote ${DOC} for review.`) }] });
  await openLink(await screen.findByText(DOC));
  await viewer().findByRole("heading", { name: "Shop plan" });
}
const viewer = () => within(document.querySelector("aside.viewer") as HTMLElement);
// A file link opens once Sheepy has looked it up (lib/located.js).
async function openLink(link: HTMLElement) {
  fireEvent.click(link);
  await waitFor(() => expect(document.querySelector("aside.viewer")).toBeTruthy());
}
const thread = (id: string) => document.querySelector(`aside.viewer .c-card[data-id="${id}"]`) as HTMLElement | null;

// Selects `text` in the drawn document, as dragging over it would.
function select(text: string) {
  const root = document.querySelector("aside.viewer .doc") as HTMLElement;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const i = (n.nodeValue ?? "").indexOf(text);
    if (i < 0) continue;
    const r = document.createRange();
    r.setStart(n, i);
    r.setEnd(n, i + text.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    fireEvent.mouseUp(root);
    return;
  }
  throw new Error(`"${text}" isn't in the document`);
}

async function comment(quote: string, text: string) {
  select(quote);
  fireEvent.click(await viewer().findByRole("button", { name: "Comment" }));
  // The new draft is the focused one.
  const box = await waitFor(() => { const b = document.querySelector("aside.viewer .c-card.draft.on textarea") as HTMLTextAreaElement; expect(b).toBeTruthy(); return b; });
  expect(box.getAttribute("aria-label")).toBe("Comment");
  fireEvent.change(box, { target: { value: text } });
  return box;
}

describe("commenting on a file in the viewer", () => {
  it("selects text, drafts a comment, publishes it: a line in the comments file and a message to the session", async () => {
    serve();
    await openPlan();
    // Wide enough for a margin, but none until there's something in it.
    expect(document.querySelector("aside.viewer .c-margin")).toBeNull();
    const box = await comment("ship on Friday", "Can it be Monday?");
    expect(document.querySelector("aside.viewer .viewer-page.with-margin .c-margin .c-card.draft")).toBeTruthy();
    // A draft: kept until it's published, and nothing written yet.
    expect(viewer().getByText("Draft")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(`comments.drafts:\u0000${DOC}`)!)[0]).toMatchObject({ kind: "thread", quote: "ship on Friday", text: "Can it be Monday?" });
    expect(callsOf("comments_append")).toEqual([]);
    fireEvent.click(viewer().getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    const [append] = callsOf("comments_append");
    expect(append.machine).toBeNull();
    expect(append.name).toBe(NAME);
    expect(append.records).toEqual([
      expect.objectContaining({ t: "thread", id: "c1", doc: DOC, quote: "ship on Friday", prefix: "Shop plan We", suffix: ". Then we rest. Next steps Back ", heading: "Shop plan", author: "user", name: "Ana Lima" }),
      expect.objectContaining({ t: "comment", thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "Can it be Monday?" }),
    ]);
    const [sent] = callsOf("send");
    expect(sent.address).toBe("t1");
    expect(sent.text).toBe([
      `Comment c1 on \`${DOC}\`, under “Shop plan”:`, "", "> ship on Friday", "", "Can it be Monday?", "",
      `Answer in the thread by appending one JSON line to \`${HOME}/${NAME}\`:`,
      '`{"thread":"c1","author":"agent","text":"…"}`',
      'You may also edit the document, or comment on other text with `{"quote":"exact text","author":"agent","text":"…"}`.',
    ].join("\n"));
    // The thread, with the person's name; the draft gone; the chat shows the message going.
    await waitFor(() => expect(thread("c1")).toBeTruthy());
    expect(within(thread("c1")!).getByText("Ana Lima")).toBeTruthy();
    expect(within(thread("c1")!).getByText("Can it be Monday?")).toBeTruthy();
    expect(box.isConnected).toBe(false);
    expect(localStorage.getItem(`comments.drafts:\u0000${DOC}`)).toBeNull();
    await waitFor(() => expect(document.querySelector(".conversation .bubble.queued")?.textContent).toContain("Comment c1"));
  });

  it("keeps a draft across reopening, and discards it", async () => {
    serve();
    await openPlan();
    await comment("Back up first.", "How?");
    fireEvent.click(viewer().getByLabelText("Close the viewer"));
    await openLink(screen.getByText(DOC));
    await viewer().findByRole("heading", { name: "Shop plan" });
    expect((await viewer().findByLabelText("Comment") as HTMLTextAreaElement).value).toBe("How?");
    fireEvent.click(viewer().getByRole("button", { name: "Discard" }));
    expect(viewer().queryByLabelText("Comment")).toBeNull();
    expect(localStorage.getItem(`comments.drafts:\u0000${DOC}`)).toBeNull();
    expect(callsOf("comments_append")).toEqual([]);
  });

  it("publishes several drafts together as one message", async () => {
    serve();
    await openPlan();
    await comment("ship on Friday", "Monday?");
    await comment("Warm the cache.", "Which one?");
    expect(viewer().queryByRole("button", { name: "Publish all (2)" })).toBeTruthy();
    fireEvent.click(viewer().getByRole("button", { name: "Publish all (2)" }));
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("comments_append").length).toBe(1);
    expect(callsOf("comments_append")[0].records.map((r: any) => `${r.t}:${r.thread ?? r.id}`)).toEqual(["thread:c1", "comment:c1", "thread:c2", "comment:c2"]);
    expect(callsOf("send")[0].text).toMatch(/^2 comments on `\/srv\/shop\/PLAN.md`:\n\nc1, under “Shop plan”:\n> ship on Friday\n\nMonday\?\n\nc2, under “Next steps”:\n> Warm the cache.\n\nWhich one\?/);
    await waitFor(() => expect(thread("c2")).toBeTruthy());
  });

  it("sends through the helper for a session Sheepy's helper runs, on its machine", async () => {
    serve({ address: "devdesk/t7", helper: true });
    await openPlan({ address: "devdesk/t7" });
    await comment("ship on Friday", "Monday?");
    fireEvent.click(viewer().getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(callsOf("agent_command").length).toBe(1));
    expect(callsOf("comments_append")[0].machine).toBe("devdesk");
    expect(callsOf("agent_command")[0]).toEqual({ machine: "devdesk", key: "6b133875abcd", command: { c: "send", text: expect.stringContaining("Comment c1 on `/srv/shop/PLAN.md`") } });
    expect(callsOf("send")).toEqual([]);
  });

  it("says so when it's saved but the agent couldn't be told", async () => {
    serve();
    handlers.send = () => { throw "blocked: Claude is asking a question"; };
    await openPlan();
    await comment("ship on Friday", "Monday?");
    fireEvent.click(viewer().getByRole("button", { name: "Publish" }));
    expect((await viewer().findByRole("alert")).textContent).toContain("Saved, but Claude wasn't told: Claude is asking a question");
    expect(thread("c1")).toBeTruthy();
  });

  it("shows the agent's reply once the comments file has it", async () => {
    serve();
    write({ t: "thread", id: "c1", doc: DOC, quote: "ship on Friday", prefix: "Shop plan We", suffix: ".", heading: "Shop plan", author: "user", name: "Ana Lima", at: T },
      { t: "comment", thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "Can it be Monday?", at: T });
    await openPlan();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // The viewer opened before the clock was faked: open it again under it.
    fireEvent.click(viewer().getByLabelText("Close the viewer"));
    fireEvent.click(screen.getByText(DOC));
    await waitFor(() => expect(thread("c1")).toBeTruthy());
    expect(within(thread("c1")!).queryByText("Claude")).toBeNull();
    // Written by hand: no type, no id, no time.
    write({ thread: "c1", author: "agent", text: "Monday works. I'll **update** the plan." });
    await act(async () => { vi.advanceTimersByTime(2100); });
    await waitFor(() => expect(within(thread("c1")!).queryByText("Claude")).toBeTruthy());
    const reply = thread("c1")!.querySelectorAll(".c-comment")[1] as HTMLElement;
    expect(reply.className).toContain("agent");
    expect(within(reply).getByText("agent").className).toContain("c-badge");
    expect(reply.querySelector("strong")?.textContent).toBe("update");
    expect(reply.querySelector(".c-avatar")!.textContent).toBe("C");
    // A line it got wrong is skipped; the rest still shows.
    notes[NAME] += "{not json\n";
    write({ thread: "c1", author: "agent", text: "Done." });
    await act(async () => { vi.advanceTimersByTime(2100); });
    await waitFor(() => expect(within(thread("c1")!).queryByText("Done.")).toBeTruthy());
  });

  it("shows the agent's own thread on text it quoted", async () => {
    serve();
    write({ quote: "Warm the cache.", author: "agent", text: "Which cache?" });
    await openPlan();
    const card = await waitFor(() => { const c = document.querySelector("aside.viewer .c-card") as HTMLElement; expect(c).toBeTruthy(); return c; });
    expect(within(card).getByText("Which cache?")).toBeTruthy();
    expect(within(card).getByText("Claude")).toBeTruthy();
    expect(card.className).not.toContain("stale");
  });

  it("resolves a thread, hides it behind Resolved (N), and reopens it", async () => {
    serve();
    write({ t: "thread", id: "c1", quote: "ship on Friday", author: "user", name: "Ana Lima", at: T }, { thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "Monday?", at: T });
    await openPlan();
    await waitFor(() => expect(thread("c1")).toBeTruthy());
    expect(viewer().getByLabelText("Comments").textContent).toBe("1");
    fireEvent.click(within(thread("c1")!).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(thread("c1")).toBeNull());
    expect(callsOf("comments_append")[0]).toEqual({ machine: null, name: NAME, records: [expect.objectContaining({ t: "resolve", thread: "c1", author: "user", name: "Ana Lima" })] });
    // Resolving doesn't message the agent.
    expect(callsOf("send")).toEqual([]);
    fireEvent.click(viewer().getByRole("button", { name: "Resolved (1)" }));
    await waitFor(() => expect(thread("c1")).toBeTruthy());
    expect(thread("c1")!.className).toContain("resolved");
    expect(within(thread("c1")!).getByText(/Resolved by Ana Lima/)).toBeTruthy();
    fireEvent.click(within(thread("c1")!).getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(callsOf("comments_append")[1].records[0]).toMatchObject({ t: "reopen", thread: "c1" }));
    await waitFor(() => expect(thread("c1")!.className).not.toContain("resolved"));
    expect(viewer().queryByRole("button", { name: /Resolved/ })).toBeNull();
  });

  it("replies in a thread: the agent is told, as when publishing", async () => {
    serve();
    write({ t: "thread", id: "c1", quote: "ship on Friday", heading: "Shop plan", author: "user", name: "Ana Lima", at: T }, { thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "Monday?", at: T },
      { thread: "c1", author: "agent", text: "Tuesday?" });
    await openPlan();
    await waitFor(() => expect(thread("c1")).toBeTruthy());
    fireEvent.click(thread("c1")!);
    const box = await within(thread("c1")!).findByLabelText("Reply to c1");
    fireEvent.change(box, { target: { value: "Tuesday is fine." } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf("send").length).toBe(1));
    expect(callsOf("comments_append")[0].records).toEqual([expect.objectContaining({ t: "comment", thread: "c1", id: "c1.3", text: "Tuesday is fine." })]);
    expect(callsOf("send")[0].text).toMatch(/^Reply in comment thread c1 on `\/srv\/shop\/PLAN.md`:\n\n> ship on Friday\n\nTuesday is fine.\n\nAnswer in the thread/);
    await waitFor(() => expect(within(thread("c1")!).getByText("Tuesday is fine.")).toBeTruthy());
  });

  it("marks a thread stale when the document no longer has its text, and keeps it readable and resolvable", async () => {
    serve();
    write({ t: "thread", id: "c1", quote: "Back up first.", heading: "Next steps", author: "user", name: "Ana Lima", at: T }, { thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "How?", at: T },
      { t: "thread", id: "c2", quote: "ship on Friday", author: "user", name: "Ana Lima", at: T }, { thread: "c2", id: "c2.1", author: "user", name: "Ana Lima", text: "Monday?", at: T });
    await openPlan();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    fireEvent.click(viewer().getByLabelText("Close the viewer"));
    fireEvent.click(screen.getByText(DOC));
    await waitFor(() => expect(thread("c1")).toBeTruthy());
    expect(thread("c1")!.className).not.toContain("stale");
    // The agent rewrote the list: "Back up first." is gone, the rest moved.
    doc = { text: ["# Shop plan", "", "Intro first.", "", "We ship on Friday. Then we rest.", "", "## Next steps", "", "- Warm the cache."].join("\n"), mtime: 2000 };
    await act(async () => { vi.advanceTimersByTime(2100); });
    await waitFor(() => expect(thread("c1")!.className).toContain("stale"));
    expect(within(thread("c1")!).getByText("References deleted text")).toBeTruthy();
    expect(thread("c1")!.querySelector(".c-quote del")!.textContent).toBe("Back up first.");
    expect(within(thread("c1")!).getByText("How?")).toBeTruthy();
    expect(thread("c2")!.className).not.toContain("stale");
    fireEvent.click(within(thread("c1")!).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(callsOf("comments_append")[0].records[0]).toMatchObject({ t: "resolve", thread: "c1" }));
  });

  it("puts stale threads after every thread that has a place, even when their heading comes first", async () => {
    serve();
    write({ t: "thread", id: "c1", quote: "A line that was deleted.", heading: "Shop plan", author: "user", name: "Ana Lima", at: T }, { thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "Gone?", at: T },
      { t: "thread", id: "c2", quote: "Warm the cache.", heading: "Next steps", author: "user", name: "Ana Lima", at: T }, { thread: "c2", id: "c2.1", author: "user", name: "Ana Lima", text: "Which?", at: T });
    await openPlan();
    await waitFor(() => expect(thread("c1")?.className).toContain("stale"));
    const order = [...document.querySelectorAll("aside.viewer .c-card[data-id]")].map((el) => el.getAttribute("data-id"));
    expect(order).toEqual(["c2", "c1"]);
  });

  it("is a list in the viewer when it's too narrow for a margin: toggled from the header, with a count", async () => {
    const seen: string[] = [];
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { seen.push(this.textContent ?? ""); });
    serve();
    write({ t: "thread", id: "c1", quote: "Warm the cache.", author: "user", name: "Ana Lima", at: T }, { thread: "c1", id: "c1.1", author: "user", name: "Ana Lima", text: "Which?", at: T },
      { t: "thread", id: "c2", quote: "ship on Friday", author: "user", name: "Ana Lima", at: T }, { thread: "c2", id: "c2.1", author: "user", name: "Ana Lima", text: "Monday?", at: T });
    await openPlan({ wide: false });
    const toggle = viewer().getByLabelText("Comments");
    await waitFor(() => expect(toggle.textContent).toBe("2"));
    expect(document.querySelector("aside.viewer .c-margin")).toBeNull();
    expect(document.querySelector("aside.viewer .c-drawer")).toBeNull();
    fireEvent.click(toggle);
    const drawer = document.querySelector("aside.viewer .c-drawer") as HTMLElement;
    expect(drawer).toBeTruthy();
    // In the document's order, each with its quote.
    expect([...drawer.querySelectorAll(".c-card")].map((c) => (c as HTMLElement).dataset.id)).toEqual(["c2", "c1"]);
    expect(within(thread("c1")!).getByText("Warm the cache.")).toBeTruthy();
    fireEvent.click(thread("c1")!);
    expect(thread("c1")!.className).toContain("on");
    expect(seen).toContain("Warm the cache.");
    // Commenting opens it, with the draft in it.
    fireEvent.click(toggle);
    expect(document.querySelector("aside.viewer .c-drawer")).toBeNull();
    await comment("Then we rest.", "Really?");
    expect(document.querySelector("aside.viewer .c-drawer .c-card.draft")).toBeTruthy();
    expect(toggle.textContent).toBe("3");
    scroll.mockRestore();
  });

  it("uses \"User\" when the Mac has no name for the person", async () => {
    serve();
    handlers.user_name = () => null;
    await openPlan();
    await comment("ship on Friday", "Monday?");
    fireEvent.click(viewer().getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(callsOf("comments_append").length).toBe(1));
    expect(callsOf("comments_append")[0].records[0].name).toBe("User");
  });
});
