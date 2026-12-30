// An agent's session log (JSONL) as chat entries:
// { kind: "user" | "assistant" | "tools" | "note", key, text, images, items }.
// Images come out as { data (base64) | path, ext } for the view to cache.
//
// Transcript is what every agent's log has in common: a conversation's
// entries, its tool calls and their results, and where it can be forked
// from. Each agent's own reader (agents/<agent>/log.js) extends it and says
// what a line of its log means (`read`); lib/logs.js picks the reader.

import { addPlaces, placesOf } from "./workplaces.js";

const MAX_RESULT = 6000;

export const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "");

/** Anything content-like (string, [{text}], {output}) as plain text. */
export function toText(x) {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return x.map(toText).filter(Boolean).join("\n");
  if (typeof x === "object") {
    if (typeof x.text === "string") return x.text;
    if (x.output != null) return toText(x.output);
    if (x.content != null) return toText(x.content);
  }
  return "";
}

export const extOf = (media) => ({ "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" })[media] ?? "png";

export function fromDataUrl(url) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url ?? "");
  return m ? { data: m[2], ext: extOf(m[1]) } : null;
}

// A one-line description of a tool call's input.
/** The shell command a tool call runs, in full: Claude Code's `command`, Codex's `cmd`. */
export function commandOf(input) {
  let v = input;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  const c = v?.command ?? v?.cmd;
  if (typeof c === "string" && c) return c;
  if (Array.isArray(c) && c.length && c.every((x) => typeof x === "string")) return c.join(" ");
  return null;
}

export function summarize(input) {
  let v = input;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return v.split("\n")[0]; } }
  if (v && typeof v === "object") {
    for (const k of ["description", "command", "cmd", "file_path", "path", "pattern", "url", "query", "prompt", "name"]) {
      const x = v[k];
      if (typeof x === "string" && x) return x.split("\n")[0];
      if (Array.isArray(x) && x.length) return x.join(" ").split("\n")[0];
    }
    if (v.action) return summarize(v.action);
    const first = Object.values(v).find((x) => typeof x === "string");
    if (first) return first.split("\n")[0];
  }
  return "";
}

export class Transcript {
  // `sidechain`: the log is a sub-agent's own, whose every line is marked as
  // a side chain; read them instead of skipping them.
  constructor({ sidechain = false } = {}) {
    this.sidechain = sidechain;
    this.reset();
  }

  /** Nothing read yet. */
  reset() {
    this.entries = [];
    // The handoff it began with (lib/handoff.js), once read: a session
    // switched to another agent.
    this.handoff = null;
    this.tools = new Map();
    this.next = 0;
    this.title = null;
    // Messages waiting in the agent's own queue (sent while it worked), when
    // its log says.
    this.queue = [];
    // What the log says the session runs on, and which permissions it has.
    this.model = null;
    this.effort = null;
    this.mode = undefined;
    // How full its context is: { used, window } in tokens, or { percent }.
    this.context = undefined;
    // Tokens the session used, per model.
    this.tokens = {};
    // The folders its agent worked in, oldest first (lib/workplaces.js):
    // where a relative path it writes may be from.
    this.places = [];
    // Where the conversation can be forked from (forkPoint): whole turns,
    // once they're over. `points`: each finished turn's fork point, by the
    // turn's id; `safe`: the latest point.
    this.turn = null;
    this.points = new Map();
    this.safe = null;
    // How many entries there were where each point ends: a fork from one
    // shows where it began.
    this.ends = {};
  }

  // What each agent's reader does its own way.

  /** Reads one line of the log, parsed. */
  read(_line) { throw new Error("each agent's reader says how its log is read"); }

  /** The fork point through reply `e`: its turn's, once that's over; else null. */
  pointOf(e) { return this.points.get(e.turn) ?? null; }

  // `at`: the line's byte offset in the log, when known.
  feed(line, at = null) {
    this.at = at;
    let d;
    try { d = JSON.parse(line); } catch { return; }
    this.read(d);
  }

  /**
   * Where a fork from entry `i` starts from: { at, draft }. A reply: the
   * conversation through it, or through its turn (pointOf). A message of the
   * person's: the conversation before it, the message in the fork's message
   * box to send again or change. Null where there's none.
   */
  forkPoint(i) {
    const e = this.entries[i];
    if (!e) return null;
    // A fork's parent's earlier conversation (offsets below 0): view only.
    if (e.from != null && e.from < 0) return null;
    if (e.kind === "user") return e.command || !e.before ? null : { at: e.before, draft: e.text ?? "" };
    const at = e.kind === "assistant" ? this.pointOf(e) : null;
    return at ? { at, draft: null } : null;
  }

  /** The latest point to fork from. */
  latestPoint() { return this.safe; }

  // What's shown so far is where a fork from `point` starts.
  endAt(point) {
    this.safe = point;
    this.ends[point] = this.entries.length;
  }

  // A turn is over: the conversation can be forked through it, from `point`.
  endTurn(turn, point = turn) {
    if (!turn || this.points.has(turn)) return;
    this.points.set(turn, point);
    this.endAt(point);
  }

  push(entry) {
    entry.key = `e${this.next++}`;
    // The log lines it came from, by byte offset: a search hit names one.
    entry.from = entry.to = this.at ?? null;
    this.entries.push(entry);
    return entry;
  }

  last() { return this.entries[this.entries.length - 1]; }

  // The entry a log offset falls in: the last one starting at or before it.
  /** The first entry of the log's own (not a fork's parent's earlier conversation); 0 when there's none of that. */
  ownFrom() {
    const i = this.entries.findIndex((e) => e.from == null || e.from >= 0);
    return i < 0 ? this.entries.length : i;
  }

  entryAt(offset) {
    let found = -1;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e.from == null) continue;
      if (e.from > offset) break;
      found = i;
    }
    return found;
  }

  note(text) { if (text) this.push({ kind: "note", text }); }

  failed(text) { this.push({ kind: "note", error: true, text }); }

  /** The conversation was summarized here; its summary comes with `summarized`. */
  compacted() { this.push({ kind: "note", text: "Conversation compacted", compact: true }); }

  summarized(text) {
    const note = [...this.entries].reverse().find((e) => e.compact);
    if (note) note.summary = text;
  }

  user(text, images = []) {
    text = cleanMessage(text, images.length > 0);
    if (!text && !images.length) return;
    // A fork from here: the conversation before this message.
    this.push({ kind: "user", text, images, before: this.latestPoint() });
  }

  assistant(text) {
    if (!text?.trim()) return;
    const prev = this.last();
    if (prev?.kind === "assistant" && this.goesOn(prev)) { prev.text += "\n\n" + text; prev.to = this.at ?? prev.to; }
    else this.push({ kind: "assistant", text, turn: this.turn });
  }

  /** Whether what it says next goes on with `reply`, its last words. */
  goesOn(_reply) { return true; }

  toolUse(id, name, input) {
    let group = this.last();
    if (group?.kind !== "tools") group = this.push({ kind: "tools", items: [] });
    else group.to = this.at ?? group.to;
    const item = { id, name, summary: summarize(input), result: null, error: false, images: [] };
    // A question the agent asks keeps its own words (header, question, options
    // with descriptions), so the chat can show it properly rather than as the
    // terminal draws it.
    if (name === "AskUserQuestion" && Array.isArray(input?.questions)) item.questions = input.questions;
    // A command in full (the summary is its first line): a permission prompt
    // about it shows it from here, exactly (lib/asks.js).
    const command = commandOf(input);
    if (command) item.command = command;
    this.places = addPlaces(this.places, placesOf(input));
    group.items.push(item);
    if (id) this.tools.set(id, item);
  }

  toolResult(id, content, error) {
    const item = this.tools.get(id);
    if (!item) return;
    const parts = Array.isArray(content) ? content : [content];
    for (const p of parts) {
      if (p?.type === "image" && p.source?.data) item.images.push({ data: p.source.data, ext: extOf(p.source.media_type) });
      if (p?.type === "input_image") { const img = fromDataUrl(p.image_url); if (img) item.images.push(img); }
    }
    const text = stripAnsi(toText(content));
    item.result = text.length > MAX_RESULT ? text.slice(0, MAX_RESULT) + "\n…" : text;
    item.error = Boolean(error);
  }
}

/**
 * A message without what's put around it for the agent; with `pictures`, nor
 * their places in it ("[Image #2]", as Claude Code and Codex mark a pasted
 * one): the pictures show instead.
 */
export function cleanMessage(text, pictures = false) {
  text = (text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    // A long paste is wrapped in <pasted_content id="…">: shown as what was pasted.
    .replace(/<\/?pasted_content\b[^>]*>/g, "").trim();
  return pictures ? text.replace(/\[Image #\d+\]/g, "").replace(/[ \t]{2,}/g, " ").trim() : text;
}
