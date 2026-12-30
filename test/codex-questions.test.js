// What Codex asks, in the window's words (src/lib/agents/codex/questions.js),
// and its own questions as its log says them (src/lib/agents/codex/log.js):
// still open, answered, or left for the person's own words, whichever of
// Sheepy's chat or a terminal the session ran in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answerProblem, elicitationWay, formContent, formQuestions, ownQuestions, repliesOf, replyQuestion, replyShown, replyText } from "../src/lib/agents/codex/questions.js";
import { logReader } from "../src/lib/logs.js";

const idOf = (item, place) => JSON.stringify(["request_user_input_async", item, place]);

test("its own questions are worded as its question requests are, each with its id; empty ones are left out", () => {
  assert.deepEqual(ownQuestions("call_1", [{ title: "Which way?", options: ["Left", " ", "Right"] }, { title: " " }, null, { title: "Why?", options: [] }]), [
    { id: idOf("call_1", 0), header: "", question: "Which way?", options: [{ label: "Left", description: "" }, { label: "Right", description: "" }] },
    { id: idOf("call_1", 3), header: "", question: "Why?", options: null },
  ]);
  assert.deepEqual(ownQuestions("call_1", null), []);
});

test("an answer is Codex's own reply, on one line, $ and @ inert; read back, and shown as Codex's terminal shows it", () => {
  const q = ownQuestions("call_1", [{ title: "Use $skill or @file?\nSay" }])[0];
  const text = replyText([[q, "Both: @a and $b,\nthen \"done\""]]);
  assert.equal(text.includes("\n"), false, "one line, so typing it into a terminal sends it whole");
  assert.equal(/[@$]/.test(text), false);
  assert.deepEqual(repliesOf(text), [{ answer: "Both: @a and $b,\nthen \"done\"", question: "Use $skill or @file? Say", questionItemId: q.id }]);
  assert.equal(replyShown(text), "> Use $skill or @file? Say\n\nBoth: @a and $b,\nthen \"done\"");
  // As Codex's own clients write it: a list on lines of its own, or one reply.
  const codex = `<send_user_message_question_reply>\n[{"answer":"Left","question":"Which way?","questionItemId":${JSON.stringify(idOf("c", 0))}}]\n</send_user_message_question_reply>`;
  assert.equal(replyShown(codex), "> Which way?\n\nLeft");
  assert.deepEqual(repliesOf('<send_user_message_question_reply>{"answer":"x","question":"q"}</send_user_message_question_reply>'), [{ answer: "x", question: "q" }]);
  for (const other of ["Left", "<send_user_message_question_reply>not json</send_user_message_question_reply>", "<send_user_message_question_reply>[]</send_user_message_question_reply>", null]) {
    assert.equal(repliesOf(other), null, String(other));
    assert.equal(replyShown(other), null);
  }
});

test("an answer repeats at most 512 bytes of its question, never half a letter", () => {
  assert.equal(new TextEncoder().encode(replyQuestion("é".repeat(400))).length, 512);
  assert.equal(replyQuestion("a" + "é".repeat(300)), "a" + "é".repeat(255));
});

test("an MCP server's form: a question a field, its choices or the person's words, and content in each field's type", () => {
  const schema = { type: "object", required: ["team", "count", "urgent"], properties: {
    team: { type: "string", title: "Team", description: "Who owns it", enum: ["pay", "ship"], enumNames: ["Payments", "Shipping"] },
    size: { type: "string", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }] },
    count: { type: "integer", title: "How many" },
    urgent: { type: "boolean", title: "Urgent" },
    tags: { type: "array", title: "Tags", items: { anyOf: [{ const: "a", title: "Alpha" }, { const: "b", title: "Beta" }] } },
    note: { type: "string", title: "Note" },
  } };
  const qs = formQuestions(schema);
  assert.deepEqual(qs.map((q) => [q.id, q.question, q.options?.map((o) => o.label) ?? null, q.multiSelect, q.optional]), [
    ["team", "Team\n\nWho owns it", ["Payments", "Shipping"], false, false],
    ["size", "size", ["Small", "Large"], false, true],
    ["count", "How many", null, false, false],
    ["urgent", "Urgent", ["Yes", "No"], false, false],
    ["tags", "Tags", ["Alpha", "Beta"], true, true],
    ["note", "Note", null, false, true],
  ]);
  assert.deepEqual(qs.map((q) => q.needs ?? null), [null, null, "integer", null, null, null], "how many needs a whole number");
  const answers = { team: ["Shipping"], size: ["Large"], count: ["3"], urgent: ["No"], tags: ["Alpha", "Beta"], note: [" "] };
  assert.deepEqual(formContent(schema, answers), { team: "ship", size: "l", count: 3, urgent: false, tags: ["a", "b"] }, "a field left empty isn't sent");
  assert.deepEqual(formContent(undefined, null), {});
});

test("an MCP server's form: each field answered by its name, a picked label with a comma stays one, and a number field takes only a number", () => {
  const schema = { type: "object", properties: {
    from: { type: "string", title: "Name" }, to: { type: "string", title: "Name" },
    cities: { type: "array", items: { enum: ["Paris, France", "Rome"] } }, price: { type: "number" },
  } };
  assert.deepEqual(formContent(schema, { from: ["Ada"], to: ["Bo"], cities: ["Paris, France"], price: ["2.5"] }),
    { from: "Ada", to: "Bo", cities: ["Paris, France"], price: 2.5 });
  const [, , , price] = formQuestions(schema);
  assert.equal(answerProblem(price, "abc"), "This needs a number.");
  assert.equal(answerProblem({ needs: "integer" }, "2.5"), "This needs a whole number.");
  assert.equal(answerProblem({ needs: "integer" }, " 3 "), null);
  assert.equal(answerProblem(price, "-1e3"), null);
  assert.equal(answerProblem(price, " "), null, "nothing typed: not a wrong number (left out, or still to answer)");
  assert.equal(answerProblem({ question: "Why?" }, "abc"), null, "words where words are asked for");
});

test("how an MCP server's request is answered: a page, a form, a confirmation, or elsewhere", () => {
  assert.equal(elicitationWay({ mode: "url", url: "https://x.test" }), "page");
  assert.equal(elicitationWay({ mode: "form", requestedSchema: { type: "object", properties: { a: { type: "string" } } } }), "form");
  assert.equal(elicitationWay({ mode: "form", requestedSchema: { type: "object", properties: {} } }), "confirm");
  assert.equal(elicitationWay({ mode: "openai/userVerification", challenge: "c", title: "t", description: "d" }), "elsewhere");
  assert.equal(elicitationWay({ mode: "openai/form", requestedSchema: true }), "elsewhere");
});

// ---- its log

const event = (type, more = {}) => ({ type: "event_msg", payload: { type, ...more } });
const user = (text) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
// Its message asking questions of its own, as a log with items keeps it, and as an older log (its event) does.
const asks = (id, questions) => event("item_completed", { thread_id: "th", turn_id: "T1", item: { type: "AgentMessage", id, content: [{ type: "Text", text: questions.map((q) => q.title).join("\n\n") }], phase: "final_answer", delivery: "async", questions } });
const asksOlder = (questions) => event("agent_message", { message: questions.map((q) => q.title).join("\n\n"), phase: "final_answer", delivery: "async", questions });
function read(...lines) {
  const t = logReader("codex");
  lines.forEach((l, i) => t.feed(JSON.stringify(l), i * 100));
  return t;
}
const open = (t) => t.openQuestions().map((m) => [m.id, m.questions.map((q) => q.question)]);

test("its log: its own questions are its words in the chat, and open until answered, wherever the answer was written", () => {
  const way = [{ title: "Which way?", options: ["Left", "Right"] }, { title: "How far?" }];
  const t = read(user("Tidy the router"), asks("call_1", way), event("task_complete", { turn_id: "T1" }));
  assert.deepEqual(t.entries.map((e) => [e.kind, e.text]), [["user", "Tidy the router"], ["assistant", "Which way?\n\nHow far?"]]);
  assert.deepEqual(open(t), [["call_1", ["Which way?", "How far?"]]], "still open after its turn's end (a move ends it)");
  // Answered in Codex's terminal, then in Sheepy's (the helper's words, or the terminal card's).
  const [first, second] = ownQuestions("call_1", way);
  t.feed(JSON.stringify(user(`<send_user_message_question_reply>\n[{"answer":"Left","question":"Which way?","questionItemId":${JSON.stringify(first.id)}}]\n</send_user_message_question_reply>`)), 300);
  assert.deepEqual(open(t), [["call_1", ["How far?"]]]);
  t.feed(JSON.stringify(user(replyText([[second, "Two blocks"]]))), 400);
  assert.deepEqual(open(t), [], "none left: no card in either view");
  assert.deepEqual(t.entries.slice(2).map((e) => [e.kind, e.text]), [["user", "> Which way?\n\nLeft"], ["user", "> How far?\n\nTwo blocks"]], "the answers, as Codex's terminal shows them");
});

test("its log: an answer naming a question by its words counts; the person's own words leave the rest; an older log's too", () => {
  const t = read(asksOlder([{ title: "Keep the cache?" }, { title: "Why?" }]));
  assert.deepEqual(open(t), [["line-0", ["Keep the cache?", "Why?"]]]);
  t.feed(JSON.stringify(user(`<send_user_message_question_reply>[{"answer":"No","question":"Keep the cache?","questionItemId":${JSON.stringify(idOf("call_7", 0))}}]</send_user_message_question_reply>`)), 100);
  assert.deepEqual(open(t), [["line-0", ["Why?"]]], "a resumed conversation's ids differ: its words match");
  t.feed(JSON.stringify(user("<environment_context>x</environment_context>")), 200);
  assert.deepEqual(open(t), [["line-0", ["Why?"]]], "what Codex adds isn't the person's words");
  t.feed(JSON.stringify(user("Never mind, ship it")), 300);
  assert.deepEqual(open(t), []);
  t.feed(JSON.stringify(event("agent_message", { message: "Done." })), 400);
  t.feed(JSON.stringify(event("item_completed", { item: { type: "AgentMessage", id: "m", content: [{ type: "Text", text: "Done." }] } })), 500);
  assert.deepEqual(open(t), [], "a message without questions asks none");
  assert.equal(t.entries.filter((e) => e.text === "Done.").length, 0, "its plain messages come from its response items, as before");
});
