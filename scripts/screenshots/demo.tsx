// Sheepy's window with made-up sessions, for the README's screenshots.
// ?scene= picks what's shown (see SCENES), ?theme=light|dark its colours.
// Nothing here reaches a real machine: every command answers from below.
import { handlers, emit } from "./mock-tauri";
import { HELPER_VERSION } from "../../src/lib/helper.js";

const params = new URLSearchParams(location.search);
(globalThis as any).DEBUG_SHOTS = params.has("debug");
const scene = params.get("scene") ?? "chat";
const theme = params.get("theme") ?? "light";

const HOME = "/Users/sam";
const LOG = `${HOME}/.claude/projects/-Users-sam-code-storefront/5f1c2a9e-3b7d-4e21-9a0c-6d8e4f2b1a77.jsonl`;

const term = (address: string, title: string, cwd: string, state: string, group: string | null, agent = "claude", pid = 100) => ({
  address, title, state: "live", agent,
  foreground: { name: agent, pid, cwd },
  labels: group ? { "sheepy.group": group } : {},
  status: { app: agent === "claude" ? "claude-code" : "codex", state },
});
const TERMINALS = [
  term("t1", "Retry failed payments", `${HOME}/code/storefront`, "idle", "Checkout", "claude", 101),
  term("t2", "Flaky cart test", `${HOME}/code/storefront`, "done", "Checkout", "claude", 102),
  term("t3", "Receipt emails", `${HOME}/code/storefront`, "idle", "Checkout", "codex", 103),
  term("t4", "Release notes for 2.4", `${HOME}/code/docs-site`, "idle", null, "claude", 104),
  term("devbox/t5", "Migrate orders table", "/home/sam/api", "blocked", "API", "claude", 105),
  term("devbox/t6", "Rate limiter benchmarks", "/home/sam/api", "working", "API", "codex", 106),
];

let at = 0;
const ts = () => new Date(Date.UTC(2026, 11, 17, 15, 2, at++ * 7)).toISOString();
const user = (text: string) => ({ type: "user", uuid: `u${at}`, timestamp: ts(), message: { role: "user", content: text } });
const say = (text: string) => ({ type: "assistant", uuid: `a${at}`, timestamp: ts(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }] } });
const tool = (id: string, name: string, input: any) => ({ type: "assistant", uuid: `a${at}`, timestamp: ts(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: string) => ({ type: "user", uuid: `r${at}`, timestamp: ts(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });

const CONVERSATION = [
  user("Payments that fail with a timeout are dropped. Retry them, with backoff, and don't charge anyone twice."),
  tool("c1", "Grep", { pattern: "chargeCard\\(", path: "src" }),
  result("c1", "src/checkout/pay.ts:42\nsrc/checkout/pay.test.ts:18"),
  tool("c2", "Read", { file_path: `${HOME}/code/storefront/src/checkout/pay.ts` }),
  result("c2", "…"),
  say(`The charge goes out once, in \`src/checkout/pay.ts\`, and a timeout is treated as a decline. Retrying it as is could charge twice, so the plan is:

1. **Send an idempotency key** with every charge, made from the order id, so the processor ignores a repeat.
2. **Retry only timeouts and 5xx**, three times, at 1s, 4s and 16s with jitter.
3. **Keep the order pending** until a retry succeeds or the last one fails.

I've written it up in \`docs/checkout-retries.md\`.`),
  user("Looks right. Go ahead, and add a test for the double charge."),
  tool("c3", "Edit", { file_path: `${HOME}/code/storefront/src/checkout/pay.ts`, old_string: "await processor.charge(order)", new_string: "await withRetry(() => processor.charge(order, { idempotencyKey: order.id }))" }),
  result("c3", "The file has been updated."),
  tool("c4", "Write", { file_path: `${HOME}/code/storefront/src/checkout/retry.ts`, content: "…" }),
  result("c4", "File created."),
  tool("c5", "Bash", { command: "npm test -- checkout", description: "Run the checkout tests" }),
  result("c5", "✓ 14 passed"),
  say(`Done. A timed-out charge is now retried with the same key:

\`\`\`ts
export async function withRetry<T>(fn: () => Promise<T>, delays = [1000, 4000, 16000]) {
  for (const [i, ms] of delays.entries()) {
    try { return await fn(); }
    catch (e) { if (!retryable(e) || i === delays.length - 1) throw e; }
    await sleep(ms * (0.8 + Math.random() * 0.4));
  }
}
\`\`\`

The new test charges an order, times out the first answer, and checks the processor saw **one** charge. All 14 checkout tests pass.`),
];

const DOC = `# Retrying failed payments

A charge that times out is retried, never declined outright.

## Rules

- Every charge carries an **idempotency key**: the order id.
- Only timeouts and 5xx answers are retried.
- Three retries, at 1s, 4s and 16s, each ±20%.
- The order stays *pending* until a charge succeeds or the last retry fails.

## Not retried

| Answer | Why |
|---|---|
| Card declined | The bank said no |
| Fraud check | Retrying looks worse |
| 4xx | Our request is wrong |
`;

// The agent's own screen, for the Terminal view: what Claude Code draws in
// its terminal for the end of the conversation above, `cols` wide.
function agentScreen(cols: number) {
  const w = Math.min(cols - 2, 100);
  const esc = (c: string) => `\x1b[${c}m`, off = esc("0");
  const orange = (t: string) => `${esc("38;2;215;119;87")}${t}${off}`;
  const dim = (t: string) => `${esc("2")}${t}${off}`;
  const bold = (t: string) => `${esc("1")}${t}${off}`;
  const box = (lines: string[], color = dim) => [
    color(`╭${"─".repeat(w - 2)}╮`),
    ...lines.map((l) => `${color("│")} ${l}${" ".repeat(Math.max(0, w - 4 - l.replace(/\x1b\[[0-9;]*m/g, "").length))} ${color("│")}`),
    color(`╰${"─".repeat(w - 2)}╯`),
  ];
  const removed = (t: string) => `${esc("48;2;92;34;38")}${t.padEnd(w - 8)}${off}`;
  const added = (t: string) => `${esc("48;2;30;72;44")}${t.padEnd(w - 8)}${off}`;
  return [
    ...box([`${orange("✻")} Welcome to ${bold("Claude Code")}!`, "", dim("  cwd: /Users/sam/code/storefront")], orange),
    "",
    dim("> Looks right. Go ahead, and add a test for the double charge."),
    "",
    `${esc("32")}⏺${off} ${bold("Update")}(src/checkout/pay.ts)`,
    `  ⎿  Updated ${bold("src/checkout/pay.ts")} with 1 addition and 1 removal`,
    `       ${dim("40")}   const order = await orders.get(id);`,
    `       ${removed("41 -   await processor.charge(order);")}`,
    `       ${added("41 +   await withRetry(() => processor.charge(order, { idempotencyKey: order.id }));")}`,
    `       ${dim("42")}   await orders.markPaid(order.id);`,
    "",
    `${esc("32")}⏺${off} ${bold("Write")}(src/checkout/retry.ts)`,
    `  ⎿  Wrote ${bold("18")} lines to ${bold("src/checkout/retry.ts")}`,
    "",
    `${esc("32")}⏺${off} ${bold("Bash")}(npm test -- checkout)`,
    `  ⎿  ${esc("32")}✓${off} src/checkout/pay.test.ts ${dim("(9 tests)")}`,
    `     ${esc("32")}✓${off} src/checkout/retry.test.ts ${dim("(5 tests)")}`,
    `     ${bold("Tests")}  ${esc("32")}14 passed${off} (14)`,
    "",
    `⏺ Done. A timed-out charge is now retried with the same key, and the new test`,
    `  checks the processor saw ${bold("one")} charge. All 14 checkout tests pass.`,
    "",
    ...box([">"]),
    dim("  ? for shortcuts"),
  ].join("\r\n");
}

const STATS = "cpu=23\nmem_total=34359738368\nmem_used=19864223744\nuptime=413000\nload=2.1 1.8 1.6\ndisk=/|994662584320|402653184000";

Object.assign(handlers, {
  terminals: () => ({ terminals: TERMINALS }),
  machines: () => ({ machines: [{ name: "devbox", state: "connected" }] }),
  ssh_hosts: () => ["devbox", "gpu-box"],
  setup_status: () => { throw "skipped for the screenshots"; },
  update_check: () => ({ current: "0.2.1", latest: null, newer: false }),
  newer_installed: () => false,
  machine_stats: () => STATS,
  models: ({ pids }: any) => pids.map((pid: number) => ({ pid, model: "claude-opus-5-5", effort: "high", at: "2026-12-17T15:00:00Z" })),
  agent_models: () => ({ models: [{ slug: "gpt-5.5-codex", name: "GPT-5.5 Codex", efforts: ["low", "medium", "high"], effort: "medium" }], default: "gpt-5.5-codex" }),
  discover: () => ({ sessions: [] }),
  agent_states: () => [],
  store_sessions: () => [],
  store_forks: () => [],
  store_timings: () => [],
  user_name: () => "Sam",
  locate: () => LOG,
  subagents: () => [],
  asks: () => [],
  screen: () => "",
  herdr_holder: () => "demo",
  list_dirs: ({ folder }: any) => ({ state: "dir", path: folder, dirs: ["api", "docs-site", "storefront", "warehouse"] }),
  read_file: ({ path }: any) => ({ path, size: DOC.length, mtime: 1, text: DOC, data: null }),
  terminal_open: ({ id, cols }: any) => {
    const data = btoa(String.fromCharCode(...new TextEncoder().encode(agentScreen(cols))));
    setTimeout(() => emit("pty", { id, data }), 50);
  },
  follow: ({ id }: any) => {
    if (id === "session:t1") setTimeout(() => emit("log", {
      id, first: true, from: 0, to: CONVERSATION.length,
      lines: CONVERSATION.map((r, i) => ({ at: i, line: JSON.stringify(r) })),
    }), 50);
  },
});

// The background tasks' popover (?scene=tasks&tasks=N): the first session
// is a chat Sheepy runs, whose helper lists N background tasks, one failed
// and some done; the scene presses their badge.
const TASKS = Number(params.get("tasks") ?? 3);
if (scene === "tasks") {
  const KEY = "5d0c9e21aa07";
  const T0 = Date.now();
  const WHAT = ["Run the checkout tests", "Typecheck the storefront", "Review the retry policy", "Build the receipts email", "Lint src/checkout",
    "Benchmark the rate limiter", "Seed the orders fixtures", "Watch the payment webhook logs", "Rebuild the search index", "Check the migration plan"];
  const tasks = Array.from({ length: TASKS }, (_, i) => {
    const state = i === 2 ? "failed" : i % 4 === 3 ? "done" : "running";
    return { id: `b${i}`, kind: i % 3 === 2 ? "agent" : "command", what: `${WHAT[i % WHAT.length]}${i >= WHAT.length ? ` (${Math.floor(i / WHAT.length) + 1})` : ""}`,
      state, since: T0 - 8000 - i * 23_000, ended: state === "running" ? null : T0 - 3000 - i * 4000, now: null };
  });
  Object.assign(TERMINALS[0], { foreground: { name: "Python", pid: 101, cwd: `${HOME}/code/storefront` }, status: null,
    labels: { "sheepy.group": "Checkout", "sheepy.helper": KEY, "sheepy.agent": "claude", "sheepy.title": "Retry failed payments" } });
  const follow = handlers.follow;
  Object.assign(handlers, {
    agent_states: () => [{ key: KEY, state: "idle", session: "s1", log: LOG, model: "claude-opus-5-5", effort: "high", version: HELPER_VERSION }],
    agent_events: () => `${HOME}/.sheepy/agents/${KEY}/events.jsonl`,
    agent_command: () => null,
    follow: (args: any) => {
      if (args.id === `agent::${KEY}`) {
        const doing = { t: "doing", heard: Date.now(), steps: [], tasks, context: { used: 61_000, max: 200_000, threshold: 167_000 } };
        setTimeout(() => emit("log", { id: args.id, first: true, from: 0, to: 1, lines: [{ at: 0, line: JSON.stringify(doing) }] }), 50);
      }
      return follow(args);
    },
  });
}

localStorage.clear();
localStorage.setItem("view", JSON.stringify({ theme }));
localStorage.setItem("target", JSON.stringify({ kind: "session", address: "t1" }));
// The Terminal view, chosen as the person would (kept per session).
if (scene === "terminal") localStorage.setItem("view.term:t1", "1");

// Ten annotations kept from before (no place in the conversation), for the dock's cap.
if (scene === "annotations-ten") {
  localStorage.setItem("annos:t1", JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, quote: `A quote kept from an earlier look, number ${i + 1}, long enough to wrap onto a second line in the dock`, comment: i % 2 ? "Why this?" : "" }))));
}

// The person annotating as they would: text selected in the conversation,
// the “” button, a comment, Enter.
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const typed = (el: HTMLTextAreaElement, text: string) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};
async function annotate(quote: string, comment: string) {
  const walk = document.createTreeWalker(document.querySelector(".conversation")!, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const i = n.nodeValue!.indexOf(quote);
    if (i < 0) continue;
    const r = document.createRange();
    r.setStart(n, i);
    r.setEnd(n, i + quote.length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await wait(80);
    document.querySelector(".quote-pill")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await wait(80);
    const box = document.querySelector<HTMLTextAreaElement>(".quote-box textarea")!;
    typed(box, comment);
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await wait(80);
    return;
  }
}
async function threeAnnotations() {
  await annotate("same key", "Same key on every retry? Check the processor allows that.");
  await annotate("times out the first answer", "Time out the second one too.");
  await annotate("All 14 checkout tests pass", "");
  await wait(150);
}
const pressBadge = () => (document.querySelector('.badge-fit [data-badge-id="annotations"]') as HTMLElement | null)?.click();

// What each scene does once the window is drawn.
const key = (k: string, mods: KeyboardEventInit = {}) => window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...mods }));
const SCENES: Record<string, () => void> = {
  chat: () => {},
  terminal: () => {},
  "new-session": () => window.dispatchEvent(new Event("sheepy:new-session")),
  palette: () => key("k", { metaKey: true }),
  // The plan the agent named, opened from its link in the conversation.
  viewer: () => ([...document.querySelectorAll<HTMLElement>(".chat a, .chat button, .chat code")].find((el) => el.textContent?.includes("checkout-retries.md")))?.click(),
  tasks: () => (document.querySelector('.badge-fit [data-badge-id="background"]') as HTMLElement | null)?.click(),
  // Annotations: marked in the conversation (the second pointed at), in their badge; its menu; one open to edit.
  annotations: async () => {
    await threeAnnotations();
    document.querySelectorAll(".anno-mark")[1]?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  },
  "annotations-menu": async () => { await threeAnnotations(); pressBadge(); },
  "annotations-edit": async () => {
    await threeAnnotations();
    pressBadge();
    await wait(150);
    (document.querySelectorAll(".annos-pop [role=option]")[1] as HTMLElement | undefined)?.click();
  },
  "annotations-ten": async () => {
    pressBadge();
    await wait(150);
    (document.querySelectorAll(".annos-pop [role=option]")[9] as HTMLElement | undefined)?.click();
  },
};

await import("../../src/main.tsx");
setTimeout(() => SCENES[scene]?.(), 800);
