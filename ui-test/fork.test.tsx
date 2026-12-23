// Forking a session: a new one with the conversation so far, opened in its place.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { handlers, callsOf, emit } from "./tauri";
import { HELPER_VERSION } from "../src/lib/helper.js";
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
  handlers.fork_session = () => "t9";
}
// A fork's name: a random cheese and animal, never its parent's.
const A_NAME = expect.stringMatching(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
const side = () => within(document.querySelector("aside.sidebar") as HTMLElement);

describe("forking a session", () => {
  it("starts a fork of this conversation, named as one, and opens it", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    fireEvent.click(await screen.findByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: null }]));
    await waitFor(() => expect(document.querySelector(".chat-title")?.textContent).toBe(callsOf("fork_session")[0].title));
    expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ kind: "session", address: "t9" });
  });

  it("from ⌘K too; a fork that fails says why and stays put", async () => {
    localStorage.removeItem("target");
    serve();
    handlers.fork_session = () => { throw "the fork didn't start: claude isn't installed there"; };
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await screen.findByRole("button", { name: "Fork this session" });
    window.dispatchEvent(new Event("sheepy:fork-session"));
    expect(await screen.findByText(/the fork didn't start/, {}, WAIT)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "t1" });
  });
});

// A session Sheepy's helper runs on this computer, before its first message:
// its helper knows no conversation yet, so it has no log.
const FRESH = "c0ffee00c0ff";
const FRESH_LOG = "/h/.claude/projects/-srv-shop/9d1c7a52-1f2e-4a3b-8c4d-5e6f7a8b9c0d.jsonl";
const FORK_FIRST = "Send a message first: there's no conversation to fork yet.";
function serveFresh() {
  handlers.terminals = () => ({ terminals: [{ address: "t3", state: "live", agent: null, title: "", status: null,
    labels: { "sheepy.helper": FRESH, "sheepy.agent": "claude", "sheepy.title": "Brie Otter" },
    foreground: { name: "Python", pid: 30, cwd: "/srv/shop" } }] });
  handlers.machines = () => ({ machines: [] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [{ key: FRESH, state: "idle", session: null, log: null, version: HELPER_VERSION }];
  handlers.agent_events = () => `/h/.sheepy/agents/${FRESH}/events.jsonl`;
  handlers.agent_command = () => null;
  handlers.fork_session = () => "t9";
}
const forkButton = () => screen.findByRole("button", { name: "Fork this session" });

describe("before a session's first message", () => {
  it("Fork is there but can't be used, says to send a message first, and starts nothing; then it forks", async () => {
    localStorage.removeItem("target");
    serveFresh();
    render(<App />);
    fireEvent.click(await side().findByText("Brie Otter"));
    const fork = await forkButton();
    expect(fork.getAttribute("aria-disabled")).toBe("true");
    expect(fork.title).toBe(FORK_FIRST);
    fireEvent.click(fork);
    expect(await screen.findByText(FORK_FIRST)).toBeTruthy();
    window.dispatchEvent(new Event("sheepy:fork-session"));
    expect(callsOf("fork_session")).toEqual([]);
    // The first message: the helper names the conversation and its log,
    // and the log has it.
    await waitFor(() => expect(callsOf("follow").some((f: any) => f.id === `agent::${FRESH}`)).toBe(true));
    emit("log", { id: `agent::${FRESH}`, first: true, from: 0, to: 10, lines: [
      { at: 0, line: JSON.stringify({ t: "session", session: "9d1c7a52-1f2e-4a3b-8c4d-5e6f7a8b9c0d", log: FRESH_LOG }) }] });
    await waitFor(() => expect(callsOf("follow").some((f: any) => f.file === FRESH_LOG)).toBe(true));
    emit("log", { id: "session:t3", first: true, from: 0, to: 100, lines: [say("u1", "Find the slow query"), reply("a1", "It's the join.")]
      .map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
    await screen.findByText("It's the join.");
    await waitFor(() => expect((screen.getByRole("button", { name: "Fork this session" })).getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t3", log: FRESH_LOG, title: A_NAME, at: "a1" }]));
  });

  it("a Codex session whose log has nothing said in it yet can't be forked either", async () => {
    localStorage.removeItem("target");
    const CODEX_LOG = "/h/.codex/sessions/2026/12/23/rollout-2026-12-23T04-00-00-01a23391-ddb5-7183-a25d-c6052d8c7d86.jsonl";
    handlers.terminals = () => ({ terminals: [{ address: "t4", state: "live", title: null, labels: {},
      foreground: { name: "codex", pid: 41, cwd: "/srv/api" }, status: { app: "codex", state: "idle" } }] });
    handlers.machines = () => ({ machines: [] });
    handlers.ssh_hosts = () => [];
    handlers.models = () => [];
    handlers.discover = () => ({ sessions: [] });
    handlers.locate = () => CODEX_LOG;
    handlers.fork_session = () => "t9";
    render(<App />);
    fireEvent.click(await side().findByText("api", { selector: ".row .label" }));
    await following("t4");
    emit("log", { id: "session:t4", first: true, from: 0, to: 100, lines: [
      { type: "session_meta", payload: { id: "01a23391-ddb5-7183-a25d-c6052d8c7d86", cwd: "/srv/api" } },
      { type: "turn_context", payload: { model: "openai.gpt-5.6-sol", effort: "high" } },
    ].map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
    await waitFor(async () => expect((await forkButton()).getAttribute("aria-disabled")).toBe("true"));
    expect((await forkButton()).title).toBe(FORK_FIRST);
    window.dispatchEvent(new Event("sheepy:fork-session"));
    expect(await screen.findByText(FORK_FIRST)).toBeTruthy();
    expect(callsOf("fork_session")).toEqual([]);
  });
});

const say = (uuid: string, text: string) => ({ type: "user", uuid, message: { role: "user", content: text } });
const reply = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
const conversation = (address = "t1", records = [say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u2", "Fix it"), reply("a2", "Fixed.")]) =>
  emit("log", { id: `session:${address}`, first: true, from: 0, to: 100, lines: records.map((r, i) => ({ at: i, line: JSON.stringify(r) })) });
// The conversation's own log is followed (not just the helper's events),
// so what's sent for it is taken.
const following = (address: string) => waitFor(() => expect(callsOf("follow").some((c: any) => c.id === `session:${address}` && !c.plain)).toBe(true));
// The conversation's own messages, not the outline's list of prompts.
const NOT_OUTLINE = { ignore: "script, style, .outline *" };
const rowOf = (text: string) => screen.getByText(text, NOT_OUTLINE).closest(".msg-row") as HTMLElement;

describe("a message's actions", () => {
  it("are icons, named for what they do; Copy copies the message and shows a check", async () => {
    localStorage.removeItem("target");
    serve();
    const wrote: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { wrote.push(t); } } });
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("It's the join on orders.");
    const actions = rowOf("It's the join on orders.").querySelector(".msg-actions") as HTMLElement;
    const fork = within(actions).getByRole("button", { name: "Fork" });
    const copy = within(actions).getByRole("button", { name: "Copy" });
    for (const b of [fork, copy]) {
      expect(b.textContent).toBe("");
      expect(b.querySelector("svg")).toBeTruthy();
      expect(b.title).not.toBe("");
    }
    fireEvent.click(copy);
    await waitFor(() => expect(within(actions).getByRole("button", { name: "Copied" })).toBeTruthy());
    expect(wrote).toEqual(["It's the join on orders."]);
    expect(within(actions).getByRole("button", { name: "Copied" }).classList.contains("done")).toBe(true);
    // Back to Copy after a moment.
    await waitFor(() => expect(within(actions).getByRole("button", { name: "Copy" })).toBeTruthy(), WAIT);
  });
});

describe("forking from a point in the conversation", () => {
  it("a reply forks through it; the header's Fork, from the latest reply", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("It's the join on orders.");
    fireEvent.click(within(rowOf("It's the join on orders.")).getByRole("button", { name: "Fork" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: "a1" }]));
    expect(localStorage.getItem("draft:t9")).toBeNull();
  });

  it("a message of the person's forks from before it, the message waiting in the fork's message box", async () => {
    localStorage.removeItem("target");
    localStorage.removeItem("draft:t9");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("Fix it", NOT_OUTLINE);
    expect(within(rowOf("Find the slow query")).queryByRole("button", { name: "Fork" })).toBeNull();
    fireEvent.click(within(rowOf("Fix it")).getByRole("button", { name: "Fork" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: "a1" }]));
    await waitFor(() => expect(localStorage.getItem("draft:t9")).toBe("Fix it"));
  });

  it("from the header: through the latest reply", async () => {
    localStorage.removeItem("target");
    serve();
    render(<App />);
    fireEvent.click(await side().findByText("Tune cache"));
    await following("t1");
    conversation();
    await screen.findByText("Fixed.");
    fireEvent.click(screen.getByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toEqual([{ address: "t1", log: LOG, title: A_NAME, at: "a2" }]));
  });
});

// Two sessions Sheepy's helper runs on devdesk: the original (t1, "p1") and a fork of it (t2).
const KEY1 = "aaaa1111aaaa", KEY2 = "bbbb2222bbbb";
const P1 = "0412402d-2239-43de-b2a4-2e360538da88", F1 = "1512402d-2239-43de-b2a4-2e360538da88";
const helperTerm = (n: number, key: string, title: string) => ({ address: `devdesk/t${n}`, state: "live", agent: null, title: "", status: null,
  labels: { "sheepy.helper": key, "sheepy.agent": "claude", "sheepy.title": title, "sheepy.group": "Shop" },
  foreground: { name: "Python", pid: 70 + n, cwd: "/srv/shop" } });
function serveForks({ parentOpen = true, forkSession = F1 as string | null } = {}) {
  handlers.terminals = () => ({ terminals: [...(parentOpen ? [helperTerm(1, KEY1, "Brie Otter")] : []), helperTerm(2, KEY2, "Gouda Heron")] });
  handlers.machines = () => ({ machines: [{ name: "devdesk", state: "connected" }] });
  handlers.ssh_hosts = () => [];
  handlers.models = () => [];
  handlers.discover = () => ({ sessions: [] });
  handlers.agent_states = () => [
    ...(parentOpen ? [{ key: KEY1, state: "idle", session: P1, log: `/h/.claude/projects/-srv-shop/${P1}.jsonl`, version: HELPER_VERSION, title: "Brie Otter" }] : []),
    { key: KEY2, state: "idle", session: forkSession, fork: P1, fork_at: "a1", log: `/h/.claude/projects/-srv-shop/${forkSession ?? P1}.jsonl`, version: HELPER_VERSION, title: "Gouda Heron" },
  ];
  handlers.agent_events = ({ key }: any) => `/h/.sheepy/agents/${key}/events.jsonl`;
  handlers.store_sessions = () => [{ session: P1, machine: "devdesk", agent: "claude", address: "devdesk/t1", cwd: "/srv/shop", title: "Brie Otter",
    group: "Shop", state: parentOpen ? "open" : "closed", why: "closed in Sheepy", holder: "H1", seen: Date.now(), changed: Date.now() }];
  handlers.store_apply = () => null;
  handlers.store_forks = () => [];
  handlers.store_fork = () => null;
  handlers.herdr_holder = () => "H1";
  handlers.resume = () => "devdesk/t5";
}

describe("a fork, shown as one", () => {
  it("its sidebar row says Forked, and its link to its parent is kept once it has its own id", async () => {
    localStorage.removeItem("target");
    serveForks();
    render(<App />);
    const row = (await side().findByText("Gouda Heron")).closest(".row") as HTMLElement;
    await waitFor(() => expect(within(row).getByText("Forked")).toBeTruthy());
    const parent = side().getByText("Brie Otter").closest(".row") as HTMLElement;
    expect(within(parent).queryByText("Forked")).toBeNull();
    await waitFor(() => expect(callsOf("store_fork")).toEqual([{ fork: { session: F1, machine: "devdesk", parent: P1, at: "a1", agent: "claude", cwd: "/srv/shop", title: "Brie Otter" } }]));
  });

  it("sits right under its parent in the sidebar, a step in, and the group's sessions are nested under it", async () => {
    localStorage.removeItem("target");
    serveForks();
    // Another session in the group that started between them.
    const base = handlers.terminals;
    handlers.terminals = () => {
      const [parent, fork] = base({}).terminals;
      return { terminals: [parent, { ...helperTerm(3, "cccc3333cccc", "Tune queue"), address: "devdesk/t1b" }, fork] };
    };
    render(<App />);
    await side().findByText("Gouda Heron");
    const names = () => [...document.querySelectorAll("aside.sidebar .window-rows .row .label")].map((e) => e.textContent);
    await waitFor(() => expect(names().indexOf("Gouda Heron")).toBe(names().indexOf("Brie Otter") + 1));
    expect(names()).toContain("Tune queue");
    const fork = side().getByText("Gouda Heron").closest(".fork-child") as HTMLElement;
    expect(fork.style.getPropertyValue("--depth")).toBe("1");
    expect(side().getByText("Brie Otter").closest(".fork-child")).toBeNull();
    expect(side().getByText("Tune queue").closest(".window-rows")).toBeTruthy();
  });

  it("a fork with no id of its own yet is a fork too, and isn't kept as one until it has", async () => {
    localStorage.removeItem("target");
    serveForks({ forkSession: null });
    render(<App />);
    const row = (await side().findByText("Gouda Heron")).closest(".row") as HTMLElement;
    await waitFor(() => expect(within(row).getByText("Forked")).toBeTruthy());
    expect(callsOf("store_fork")).toEqual([]);
  });

  it("its chat shows where it began, and opens its parent where it runs", async () => {
    localStorage.removeItem("target");
    serveForks();
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devdesk/t2");
    conversation("devdesk/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u3", "Try an index instead")]);
    await screen.findByText("Try an index instead", NOT_OUTLINE);
    const divider = document.querySelector(".forked-from") as HTMLElement;
    expect(divider.textContent).toMatch(/Forked from Brie Otter/);
    // After the reply it was forked through, before the fork's own messages.
    const order = [...document.querySelectorAll(".forked-from, .msg-row")].map((e) => e.classList.contains("forked-from") ? "|" : e.textContent?.slice(0, 8));
    expect(order.indexOf("|")).toBe(2);
    fireEvent.click(within(divider).getByRole("button", { name: "Brie Otter" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "devdesk/t1" }));
    expect(callsOf("resume")).toEqual([]);
  });

  it("carries its parent's earlier conversation, before the parent's last compaction, view only", async () => {
    localStorage.removeItem("target");
    serveForks();
    const B = "b0b0b0b0-0000-4000-8000-000000000001";
    const PARENT_LOG = `/h/.claude/projects/-srv-shop/${P1}.jsonl`;
    handlers.log_line_of = () => 500;
    handlers.page = ({ file, from, to }: any) => file === PARENT_LOG
      ? { from: 0, to, lines: [say("p1", "Earlier question"), reply("p2", "Earlier answer")].map((r, i) => ({ at: i * 200, line: JSON.stringify(r) })).filter((l) => l.at >= from && l.at < to) }
      : { from, to, lines: [] };
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devdesk/t2");
    conversation("devdesk/t2", [{ type: "custom-title", customTitle: "Gouda Heron" } as any, { type: "system", subtype: "compact_boundary", uuid: B, logicalParentUuid: "p2" } as any,
      say("u1", "Find the slow query"), reply("a1", "It's the join on orders."), say("u3", "Try an index instead")]);
    await screen.findByText("Try an index instead", NOT_OUTLINE);
    // Its own log is all here, and begins at the parent's compaction: the rest is in the parent's.
    await waitFor(() => expect(callsOf("log_line_of")).toEqual([{ machine: "devdesk", file: PARENT_LOG, uuid: B }]));
    fireEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));
    expect(await screen.findByText("Earlier answer", NOT_OUTLINE)).toBeTruthy();
    expect(callsOf("page").filter((c: any) => c.file === PARENT_LOG).map((c: any) => c.to)).toEqual([500]);
    // All of it now: nothing earlier to load.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull());
    // The parent's part: copied from, never forked from (the fork's agent has only the summary of it).
    expect(within(rowOf("Earlier answer")).queryByRole("button", { name: "Fork" })).toBeNull();
    expect(within(rowOf("Earlier answer")).getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(within(rowOf("Earlier question")).queryByRole("button", { name: "Fork" })).toBeNull();
    expect(within(rowOf("It's the join on orders.")).getByRole("button", { name: "Fork" })).toBeTruthy();
    // In order: the parent's earlier conversation, then the fork's log, the divider after its point.
    const order = [...document.querySelectorAll(".forked-from, .msg-row")].map((e) => e.classList.contains("forked-from") ? "|" : e.textContent?.slice(0, 8));
    expect(order).toEqual(["Earlier ", "Earlier ", "Find the", "It's the", "|", "Try an i"]);
  });

  it("without the parent's log, or a fork log that begins with the conversation, there's nothing earlier", async () => {
    localStorage.removeItem("target");
    serveForks();
    handlers.log_line_of = () => null;
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devdesk/t2");
    conversation("devdesk/t2", [{ type: "system", subtype: "compact_boundary", uuid: "b0b0b0b0-0000-4000-8000-000000000002" } as any, say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    await screen.findByText("It's the join on orders.", NOT_OUTLINE);
    await waitFor(() => expect(callsOf("log_line_of").length).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
    cleanup();
    localStorage.removeItem("target");
    serveForks();
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devdesk/t2");
    conversation("devdesk/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    await screen.findByText("It's the join on orders.", NOT_OUTLINE);
    await new Promise((r) => setTimeout(r, 50));
    expect(callsOf("log_line_of").length).toBe(1);
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
  });

  it("a parent that isn't running any more is resumed, in its folder and group", async () => {
    localStorage.removeItem("target");
    serveForks({ parentOpen: false });
    render(<App />);
    fireEvent.click(await side().findByText("Gouda Heron"));
    await following("devdesk/t2");
    conversation("devdesk/t2", [say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    const divider = await waitFor(() => { const d = document.querySelector(".forked-from"); if (!d) throw new Error("no divider yet"); return d as HTMLElement; });
    fireEvent.click(within(divider).getByRole("button", { name: "Brie Otter" }));
    await waitFor(() => expect(callsOf("resume")).toEqual([{ machine: "devdesk", project: "/srv/shop", session: P1, title: "Brie Otter", agent: null }]));
    await waitFor(() => expect(callsOf("set_group")).toEqual([{ address: "devdesk/t5", group: "Shop" }]));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("target") ?? "null")).toMatchObject({ address: "devdesk/t5" }));
  });
});

describe("a fork's name", () => {
  afterEach(() => vi.restoreAllMocks());
  it("is a random one of its own, not its parent's, and not one a session has", async () => {
    localStorage.removeItem("target");
    serveForks();
    // The first random pick is taken (the fork's own name); the next isn't.
    const picks = [0, 0, 0.5, 0.5];
    vi.spyOn(Math, "random").mockImplementation(() => picks.shift() ?? 0.25);
    const states = handlers.agent_states;
    handlers.agent_states = () => states({}).map((s: any) => (s.key === KEY2 ? { ...s, title: "Asiago Aardvark" } : s));
    handlers.terminals = () => ({ terminals: [helperTerm(1, KEY1, "Brie Otter"), helperTerm(2, KEY2, "Asiago Aardvark")] });
    handlers.fork_session = () => "devdesk/t9";
    render(<App />);
    fireEvent.click(await side().findByText("Asiago Aardvark"));
    await following("devdesk/t2");
    conversation("devdesk/t2", [{ type: "custom-title", customTitle: "Brie Otter" } as any, say("u1", "Find the slow query"), reply("a1", "It's the join on orders.")]);
    await screen.findByText("It's the join on orders.");
    fireEvent.click(screen.getByRole("button", { name: "Fork this session" }));
    await waitFor(() => expect(callsOf("fork_session")).toHaveLength(1));
    const name = callsOf("fork_session")[0].title;
    expect(name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(name).not.toBe("Asiago Aardvark");
    expect(name).not.toMatch(/Brie|Otter|fork/i);
  });
});
