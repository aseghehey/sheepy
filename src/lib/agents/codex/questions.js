// What Codex asks the person, in the window's words: its own questions
// (request_user_input_async), which come as a message of its turn rather than
// a request, and an MCP server's form. Plain functions, tested in
// test/codex-questions.test.js.
//
// Codex's own questions: an agentMessage item (in its log, an AgentMessage
// item, or an agent_message event in older logs) with `questions`, each a
// title and maybe options. Its terminal folds them away until Shift+Left.
// The answer is a message of the person's, REPLY_START, a JSON list of
// { answer, question, questionItemId }, REPLY_END (codex-rs/context-fragments/
// src/answered_question.rs at 0.180); a question's id is JSON's [ASYNC_ASK,
// its item's id, its place]. The helper (agents/codex/run.py) does the same
// for the chat.

export const ASYNC_ASK = "request_user_input_async";
const REPLY_START = "<send_user_message_question_reply>";
const REPLY_END = "</send_user_message_question_reply>";
// How much of a question an answer repeats, in UTF-8 bytes, as Codex's.
const REPLY_QUESTION_BYTES = 512;

/**
 * The questions message `id` asks (`asked`: Codex's [{ title, options }]),
 * as its item/tool/requestUserInput asks them, so they're answered the
 * same way: [{ id, header, question, options }].
 */
export function ownQuestions(id, asked) {
  if (!Array.isArray(asked)) return [];
  return asked.flatMap((q, place) => {
    if (!q || !String(q.title ?? "").trim()) return [];
    const options = (Array.isArray(q.options) ? q.options : []).map(String).filter((o) => o.trim()).map((label) => ({ label, description: "" }));
    return [{ id: JSON.stringify([ASYNC_ASK, id, place]), header: "", question: String(q.title), options: options.length ? options : null }];
  });
}

/** A question as an answer repeats it: its first REPLY_QUESTION_BYTES, on one line. */
export function replyQuestion(question) {
  const bytes = new TextEncoder().encode(String(question ?? "")).slice(0, REPLY_QUESTION_BYTES);
  return new TextDecoder().decode(bytes).replace(/\uFFFD$/, "").replace(/[\r\n]/g, " ");
}

// $ and @ escaped, as Codex's own clients do, so Codex doesn't take them as a
// skill or a mention; in a terminal, so its message box doesn't open a menu.
const inert = (value) => JSON.stringify(value).replace(/\$/g, "\\u0024").replace(/@/g, "\\u0040");

/** The person's message answering Codex's own questions: `answers` is [[question, answer]], each question as ownQuestions gives it. */
export function replyText(answers) {
  const entries = answers.map(([q, answer]) => `{"answer":${inert(answer)},"question":${inert(replyQuestion(q.question))},"questionItemId":${inert(q.id)}}`);
  return `${REPLY_START}[${entries.join(",")}]${REPLY_END}`;
}

/** What a message of the person's answers: [{ answer, question, questionItemId }]; null for one that isn't such an answer. */
export function repliesOf(text) {
  const t = String(text ?? "").trim();
  if (!t.startsWith(REPLY_START) || !t.endsWith(REPLY_END)) return null;
  let entries;
  try { entries = JSON.parse(t.slice(REPLY_START.length, -REPLY_END.length)); } catch { return null; }
  const list = (Array.isArray(entries) ? entries : [entries]).filter((e) => e && typeof e === "object");
  return list.length ? list : null;
}

/** Such a message as Codex's terminal shows it: each question quoted, then its answer; null for any other. */
export function replyShown(text) {
  const replies = repliesOf(text);
  return replies && replies.map((r) => `> ${r.question ?? ""}\n\n${r.answer ?? ""}`).join("\n\n");
}

/**
 * Codex's own questions still open in a conversation, kept as its log is
 * read: asked since the person last wrote in their own words, and not
 * answered since. Codex's terminal drops them at their turn's end, but a
 * move between Sheepy's chat and a terminal ends the turn, so they're kept
 * until the person goes on. An answer counts for a question it names by id
 * or by its words (a resumed conversation may give its messages new ids).
 */
export class OpenQuestions {
  constructor() { this.byMessage = new Map(); }

  asked(id, asked) {
    const qs = ownQuestions(id, asked);
    if (qs.length) this.byMessage.set(id, qs);
  }

  /** A message of the person's: an answer settles what it answers; their own words, all. */
  said(text) {
    const replies = repliesOf(text);
    if (!replies) return this.byMessage.clear();
    const ids = new Set(replies.map((r) => r.questionItemId));
    const words = new Set(replies.map((r) => replyQuestion(r.question)));
    for (const [id, qs] of this.byMessage) {
      const left = qs.filter((q) => !ids.has(q.id) && !words.has(replyQuestion(q.question)));
      if (left.length) this.byMessage.set(id, left);
      else this.byMessage.delete(id);
    }
  }

  /** [{ id: the message's, questions }], oldest first. */
  list() { return [...this.byMessage].map(([id, questions]) => ({ id, questions })); }
}

// ---- an MCP server's form (mcpServer/elicitation/request, form mode)

const fieldsOf = (schema) => Object.entries(schema?.properties ?? {}).filter(([, f]) => f && typeof f === "object");

/** A field's choices: [label, value] (an enum, one of several, yes or no), or null for one typed. */
function choicesOf(f) {
  const items = f.type === "array" ? f.items ?? {} : f;
  if (Array.isArray(items.enum)) return items.enum.map((v, i) => [String(f.enumNames?.[i] ?? v), v]);
  const titled = items.oneOf ?? items.anyOf;
  if (Array.isArray(titled)) return titled.map((o) => [String(o.title ?? o.const), o.const]);
  if (f.type === "boolean") return [["Yes", true], ["No", false]];
  return null;
}

const questionOf = (name, f) => String(f.title ?? name) + (f.description ? `\n\n${f.description}` : "");

const isNumber = (f) => f.type === "number" || f.type === "integer";

/**
 * An MCP server's form as questions, a field each, with the field's name as
 * its id: its choices, or the person's words (`needs`: a number, or a whole
 * one); those not required may be left.
 */
export function formQuestions(schema) {
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return fieldsOf(schema).map(([name, f]) => ({
    id: name, question: questionOf(name, f), multiSelect: f.type === "array",
    options: choicesOf(f)?.map(([label]) => ({ label })) ?? null, optional: !required.has(name),
    ...(isNumber(f) ? { needs: f.type } : {}),
  }));
}

/** What's wrong with the words typed for question `q`, in plain words, else null: one that needs a number and isn't one. */
export function answerProblem(q, words) {
  const typed = String(words ?? "").trim();
  if (!q?.needs || !typed) return null;
  const n = Number(typed);
  if (q.needs === "integer") return Number.isInteger(n) ? null : "This needs a whole number.";
  return Number.isFinite(n) ? null : "This needs a number.";
}

/** The form's content from the answers ({ [field's name]: [the labels picked, or the words typed] }), each in its field's type; a field left empty isn't in it. */
export function formContent(schema, answers) {
  const content = {};
  for (const [name, f] of fieldsOf(schema)) {
    const given = (answers?.[name] ?? []).map((a) => String(a).trim()).filter(Boolean);
    if (!given.length) continue;
    const choices = choicesOf(f);
    const valueOf = (label) => choices?.find(([l]) => l === label)?.[1] ?? label;
    if (f.type === "array") content[name] = given.map(valueOf);
    else if (isNumber(f)) content[name] = Number(given[0]);
    else content[name] = valueOf(given[0]);
  }
  return content;
}

/**
 * How Sheepy's card answers an MCP server's request: "page" (a page to
 * open), "form" (fields to fill), "confirm" (a form without fields), or
 * "elsewhere" (one it can't, such as a device's proof: decline it, or
 * answer it in a terminal).
 */
export function elicitationWay(input) {
  if (input?.mode === "url") return "page";
  const schema = input?.requestedSchema;
  if (!schema || typeof schema !== "object" || !schema.properties || typeof schema.properties !== "object") return "elsewhere";
  return fieldsOf(schema).length ? "form" : "confirm";
}
