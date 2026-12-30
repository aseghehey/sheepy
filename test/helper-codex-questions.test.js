// The helper (src-tauri/src/sheepy_agent.py) against a stand-in for Codex's
// app-server (test/chat.js): every question Codex can ask reaches the person
// as a card and is answered in the shape Codex reads; one the helper doesn't
// know still reaches them; Codex's own questions (request_user_input_async)
// are answered as Codex's own clients answer them, and a move to the chat
// brings back those still open.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { CODEX, chatWith, pick } from "./chat.js";
import { PATIENT, until } from "./patience.js";
import { replyText, repliesOf } from "../src/lib/agents/codex/questions.js";

const test = (name, fn) => nodeTest(name, { timeout: 5 * PATIENT }, fn);
const chat = chatWith({ codex: CODEX });

const note = (method, params) => ({ method, params });
const ask = (id, method, params) => ({ id, method, params });
const started = (id) => note("turn/started", { threadId: "thread-1", turn: { id, items: [], status: "inProgress" } });
const done = (id) => note("turn/completed", { threadId: "thread-1", turn: { id, items: [], status: "completed" } });
// A message of Codex's asking questions of its own, as its app-server says it.
const asking = (id, questions) => ({ type: "agentMessage", id, text: questions.map((q) => q.title).join("\n\n"), phase: "final_answer", delivery: "async", questions });
const said = (it) => note("item/completed", { threadId: "thread-1", turnId: "T1", item: it });
const idOf = (item, place) => JSON.stringify(["request_user_input_async", item, place]);
// Its answer, as Codex reads it (codex-rs/context-fragments/src/answered_question.rs).
const reply = (entries) => `<send_user_message_question_reply>\n[${entries.map((e) => JSON.stringify({ answer: e.answer, question: e.question, questionItemId: e.id })).join(",")}]\n</send_user_message_question_reply>`;
const replies = (requests, method) => requests.filter((r) => r.method === method).map((r) => r.params.input?.[0]?.text);

test("Codex: more permissions are granted as asked, for the turn or the session, or none; a request it doesn't know is a card, declined; one for what Sheepy never offers is refused at once", async (t) => {
  const permissions = { fileSystem: { write: ["/srv/shop/dist"] }, network: { enabled: true } };
  const perm = (id) => ask(id, "item/permissions/requestApproval", { threadId: "thread-1", turnId: "T1", itemId: `p${id}`, cwd: "/srv/shop", startedAtMs: 1, permissions, reason: "Build into dist" });
  const unknown = ask(73, "item/plan/requestApproval", { threadId: "thread-1", turnId: "T1", plan: "1. Ship it", message: "Approve the plan?" });
  // Asked only of a client that offered them (ServerRequest.json at 0.180).
  const notOffered = [ask(74, "item/tool/call", { threadId: "thread-1", turnId: "T1", callId: "c1", tool: "lookup", arguments: {} }),
    ask(75, "account/chatgptAuthTokens/refresh", { reason: "unauthorized" }), ask(76, "attestation/generate", {})];
  const s = chat(t, "codex", { reactions: [{ on: { method: "turn/start" }, say: [started("T1"), perm(70), perm(71), perm(72), ...notOffered, unknown] }] });
  await s.event("ready", (e) => e.t === "ready");
  await s.command({ c: "send", text: "Build it" });
  await until("four cards", () => s.state()?.asks.length === 4);
  assert.deepEqual(pick(s.state(), ["state", "asks"]).asks.at(-1), { id: 73, text: "Approve the plan?", kind: "permission" },
    "the one it doesn't know, in its own words");
  await s.command({ c: "answer", id: 70, behavior: "allow", decision: "accept" });
  await s.command({ c: "answer", id: 71, behavior: "allow", decision: "acceptForSession" });
  await s.command({ c: "answer", id: 72, behavior: "deny", decision: "decline" });
  await s.command({ c: "answer", id: 73, behavior: "deny" });
  await until("the last answer", () => s.requests().some((r) => r.id === 73 && !r.method));
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.requests().filter((r) => !r.method), [
    { jsonrpc: "2.0", id: 74, error: { code: -32601, message: "Sheepy gives Codex no tools of its own" } },
    { jsonrpc: "2.0", id: 75, error: { code: -32601, message: "Sheepy keeps no ChatGPT tokens for Codex" } },
    { jsonrpc: "2.0", id: 76, error: { code: -32601, message: "Sheepy doesn't attest" } },
    { jsonrpc: "2.0", id: 70, result: { permissions, scope: "turn" } },
    { jsonrpc: "2.0", id: 71, result: { permissions, scope: "session" } },
    { jsonrpc: "2.0", id: 72, result: { permissions: {}, scope: "turn" } },
    { jsonrpc: "2.0", id: 73, error: { code: -32601, message: "The person declined it in Sheepy's chat" } },
  ], "refused at once, with why, what Sheepy never offers; permissions in the shape Codex reads (a decision alone grants nothing); the unknown one declined, so the turn goes on");
  assert.deepEqual(s.events("ask").map((e) => e.id), [70, 71, 72, 73], "no card for what Sheepy never offers");
  assert.deepEqual(s.events("ask").at(-1), { t: "ask", id: 73, tool: "item/plan/requestApproval", input: unknown.params, reason: "Approve the plan?",
    blocking: true, plain: true, kind: "item/plan/requestApproval", unknown: true }, "the card has its raw request");
});

test("Codex: its own questions are a card; the answer goes into the turn that runs, else is the next turn; they outlive their turn; the person's own words drop them", async (t) => {
  const first = asking("call_1", [{ title: "Which way?", options: ["Left", "Right"] }, { title: "Why @that $one?" }]);
  const second = asking("call_2", [{ title: "Keep the cache?", options: ["Yes", "No"] }]);
  const third = asking("call_3", [{ title: "Anything else?" }]);
  const s = chat(t, "codex", { reactions: [
    { on: { method: "turn/start" }, say: [started("T1"), said(first)] },
    { on: { method: "turn/steer" }, say: [said(second), done("T1")] },
    { on: { method: "turn/start" }, say: [started("T2"), said(third), done("T2")] },
  ] });
  await s.event("ready", (e) => e.t === "ready");
  await s.command({ c: "send", text: "Tidy the router" });
  await until("its questions' card", () => s.events("ask").length === 1);
  assert.deepEqual(pick(s.state(), ["state", "asks"]), { state: "working", asks: [] },
    "Codex works on past its own questions: still working, so the person can stop it");
  const card = s.events("ask")[0];
  assert.deepEqual(card, { t: "ask", id: "request_user_input_async:call_1", tool: "AskUserQuestion", kind: "request_user_input_async", reason: null, blocking: false,
    input: { questions: [
      { id: idOf("call_1", 0), header: "", question: "Which way?", options: [{ label: "Left", description: "" }, { label: "Right", description: "" }] },
      { id: idOf("call_1", 1), header: "", question: "Why @that $one?", options: null },
    ] } }, "worded as Codex's own question requests are, so the window answers them the same way");
  // Answered while its turn runs: into that turn, as Codex's terminal sends it.
  await s.command({ c: "answer", id: card.id, behavior: "allow", result: { answers: { [idOf("call_1", 0)]: { answers: ["Left"] }, [idOf("call_1", 1)]: { answers: ["It's \"faster\"\nby far"] } } } });
  await until("the next question, after the turn's end", () => s.state()?.turns === 1 && s.state()?.asks.length === 1);
  assert.deepEqual(pick(s.state(), ["state", "asks"]), { state: "waiting", asks: [{ id: "request_user_input_async:call_2", text: "Keep the cache?", kind: "question" }] },
    "still open once its turn has ended, and waiting on the person now that nothing runs");
  // Answered with no turn running: the next turn's message.
  await s.command({ c: "answer", id: "request_user_input_async:call_2", behavior: "allow", result: { answers: { [idOf("call_2", 0)]: { answers: ["No"] } } } });
  await until("the third question", () => s.state()?.turns === 2 && s.state()?.asks.length === 1);
  await s.command({ c: "send", text: "That's all, thanks" });
  await until("the person's message's turn", () => replies(s.requests(), "turn/start").length === 3);
  assert.equal(await s.stop(), 0);
  const steered = s.requests().filter((r) => r.method === "turn/steer");
  assert.deepEqual(steered.map((r) => r.params.expectedTurnId), ["T1"]);
  const answer = steered[0].params.input[0].text;
  assert.deepEqual(repliesOf(answer), [
    { answer: "Left", question: "Which way?", questionItemId: idOf("call_1", 0) },
    { answer: "It's \"faster\"\nby far", question: "Why @that $one?", questionItemId: idOf("call_1", 1) },
  ], "each answer with its question and its id");
  assert.match(answer, /^<send_user_message_question_reply>\n\[\{"answer":"Left","question":"Which way\?","questionItemId":/);
  assert.ok(answer.includes('"question":"Why \\u0040that \\u0024one?"'), "$ and @ in a question kept inert, as Codex's own clients do");
  assert.deepEqual(replies(s.requests(), "turn/start"), ["Tidy the router", reply([{ answer: "No", question: "Keep the cache?", id: idOf("call_2", 0) }]), "That's all, thanks"]);
  assert.deepEqual(s.events("asked"), [
    { t: "asked", id: "request_user_input_async:call_1", behavior: "allow" },
    { t: "asked", id: "request_user_input_async:call_2", behavior: "allow" },
    { t: "asked", id: "request_user_input_async:call_3", cancelled: true },
  ], "the third dropped once the person wrote in their own words, as Codex's own terminal does");
  assert.deepEqual(s.state().asks, []);
});

test("Codex: a skipped question of its own sends nothing", async (t) => {
  const s = chat(t, "codex", { reactions: [{ on: { method: "turn/start" }, say: [started("T1"), said(asking("call_1", [{ title: "Which way?" }])), done("T1")] }] });
  await s.event("ready", (e) => e.t === "ready");
  await s.command({ c: "send", text: "go" });
  await until("its card", () => s.state()?.asks.length === 1);
  await s.command({ c: "answer", id: "request_user_input_async:call_1", behavior: "deny", result: { answers: {} } });
  await until("no card", () => s.state()?.asks.length === 0);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.requests().filter((r) => ["turn/start", "turn/steer"].includes(r.method)).map((r) => r.method), ["turn/start"]);
});

test("Codex moved to the chat: its own questions still open are cards again; those answered (in its terminal, or Sheepy's) or left for the person's own words aren't", async (t) => {
  const user = (text) => ({ type: "userMessage", id: `u-${text.length}`, content: [{ type: "text", text, text_elements: [] }] });
  // A resumed thread gives its messages new ids (item-N), so an answer
  // written before names one Codex has since renumbered: its words still match.
  const turns = [
    { id: "T1", status: "completed", items: [user("Tidy the router"), asking("item-1", [{ title: "Left for good?" }]), user("Never mind that")] },
    { id: "T2", status: "interrupted", items: [
      asking("item-2", [{ title: "Which way?", options: ["Left", "Right"] }, { title: "How far?" }, { title: "Why?" }]),
      // Answered in Codex's terminal (its id from before), and in Sheepy's terminal card (lib/agents/codex/questions.js).
      user(reply([{ answer: "Left", question: "Which way?", id: idOf("call_9", 0) }])),
      user(replyText([[{ id: idOf("item-2", 2), question: "Why?" }, "Faster"]])),
      asking("item-3", [{ title: "Keep the cache?", options: ["Yes", "No"] }]),
    ] },
  ];
  const thread = { thread: { id: "thread-1", path: "/srv/codex/rollout-thread-1.jsonl", name: "Router", cwd: "/srv/shop", turns }, model: "gpt-5.5", reasoningEffort: "medium" };
  const s = chat(t, "codex", { answers: { "thread/resume": [{ result: thread }] } }, { args: ["--resume", "thread-1"] });
  await s.event("ready", (e) => e.t === "ready");
  await until("the open questions' cards", () => s.state()?.asks.length === 2);
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("ask").map((e) => [e.id, e.input.questions.map((q) => [q.id, q.question])]), [
    ["request_user_input_async:item-2", [[idOf("item-2", 1), "How far?"]]],
    ["request_user_input_async:item-3", [[idOf("item-3", 0), "Keep the cache?"]]],
  ]);
});

test("Codex forked: no questions of its own from before; a fork is a new conversation", async (t) => {
  const turns = [{ id: "T1", status: "completed", items: [asking("item-1", [{ title: "Which way?" }])] }];
  const thread = { thread: { id: "thread-2", path: "/srv/codex/rollout-thread-2.jsonl", name: null, cwd: "/srv/shop", turns }, model: "gpt-5.5" };
  const s = chat(t, "codex", { answers: { "thread/fork": [{ result: thread }] } }, { args: ["--resume", "thread-1", "--fork", "1"] });
  await s.event("ready", (e) => e.t === "ready");
  await s.event("its MCP servers, after the thread", (e) => e.t === "mcp");
  assert.equal(await s.stop(), 0);
  assert.deepEqual(s.events("ask"), []);
});
