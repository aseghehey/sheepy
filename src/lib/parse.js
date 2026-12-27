// Turns Claude Code and Codex session logs (JSONL) into chat entries:
// { kind: "user" | "assistant" | "tools" | "note", key, text, images, items }.
// Images come out as { data (base64) | path, ext } for the view to cache.

import { addPlaces, placesOf } from "./workplaces.js";
import { handoffOf, switchedText } from "./handoff.js";

const MAX_RESULT = 6000;

const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "");

// Anything content-like (string, [{text}], {output}) as plain text.
/** A Codex error as a person reads it: the message, without the URL and request id. */
export function codexError(message) {
  return String(message ?? "").split(/,\s*(?:url|request id):/i)[0].replace(/^unexpected status \d+ [A-Za-z ]+?:\s*/i, "").trim() || "The turn failed";
}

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

const extOf = (media) => ({ "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" })[media] ?? "png";

function fromDataUrl(url) {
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
  constructor(kind, { sidechain = false } = {}) {
    this.kind = kind;
    this.sidechain = sidechain;
    this.entries = [];
    // The handoff it began with (lib/handoff.js), once read: a session
    // switched to another agent.
    this.handoff = null;
    this.tools = new Map();
    this.next = 0;
    this.title = null;
    // Messages waiting in Claude Code's own queue (sent while it worked), as its
    // queue operations record them: taken in order, absorbed mid-turn, or popped
    // back into its input.
    this.queue = [];
    // What the log says the session runs on (Claude doesn't log its effort).
    this.model = null;
    this.effort = null;
    // Tokens the session used, per model, from its replies (each counted once).
    this.tokens = {};
    this.counted = new Set();
    // The folders its agent worked in, oldest first (lib/workplaces.js):
    // where a relative path it writes may be from.
    this.places = [];
    // Where the conversation can be forked from (forkPoint). Claude Code: its
    // latest reply that's text alone (a cut there leaves no tool call
    // unanswered). Codex: whole turns, by id, once they're over.
    this.safe = null;
    this.turn = null;
    this.done = null;
    this.finished = new Set();
    // How many entries there were where each point ends: a fork from one
    // shows where it began.
    this.ends = {};
  }

  /**
   * Where a fork from entry `i` starts from: { at, draft }. A reply: the
   * conversation through it (Codex: through its turn, once that's over). A
   * message of the person's: the conversation before it, the message in the
   * fork's message box to send again or change. Null where there's none.
   */
  forkPoint(i) {
    const e = this.entries[i];
    if (!e) return null;
    // A fork's parent's earlier conversation (offsets below 0): view only.
    if (e.from != null && e.from < 0) return null;
    if (e.kind === "user") return e.command || !e.before ? null : { at: e.before, draft: e.text ?? "" };
    if (e.kind !== "assistant") return null;
    if (this.kind === "codex") return e.turn && this.finished.has(e.turn) ? { at: e.turn, draft: null } : null;
    return e.point ? { at: e.point, draft: null } : null;
  }

  /** The latest point to fork from: Claude Code's latest text reply, Codex's latest finished turn. */
  latestPoint() { return this.kind === "codex" ? this.done : this.safe; }

  // Codex: a turn is over; what's shown so far is where a fork through it starts.
  endTurn(id) {
    if (!id || this.finished.has(id)) return;
    this.finished.add(id);
    this.done = id;
    this.ends[id] = this.entries.length;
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

  user(text, images = []) {
    text = (text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
      // A long paste is wrapped in <pasted_content id="…">: shown as what was pasted.
      .replace(/<\/?pasted_content\b[^>]*>/g, "").trim();
    // The conversation it took over, passed on as its first message: a
    // divider, the old conversation's own messages above it.
    const handed = handoffOf(text);
    if (handed) {
      this.handoff = handed;
      return this.push({ kind: "note", handoff: handed, text: switchedText(handed) });
    }
    // Slash commands and their output, as Claude Code records them.
    const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
    if (cmd) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
      // /compact is logged again after the compaction: shown once, before it.
      const [before, note] = this.entries.slice(-2);
      if (note?.compact && before?.kind === "user" && before.text === `${cmd[1].trim()}${args ? " " + args : ""}`) return;
      return this.push({ kind: "user", command: true, text: `${cmd[1].trim()}${args ? " " + args : ""}`, images: [] });
    }
    const out = /<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>/.exec(text);
    if (out) {
      const o = stripAnsi(out[1]).trim();
      if (/^Compacted\b/.test(o) && this.entries.some((e) => e.compact)) return;
      if (o) this.push({ kind: "output", text: o });
      return;
    }
    if (/^<local-command-caveat>/.test(text)) return;
    const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
    if (bash) text = "! " + bash[1];
    const stdout = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(text);
    if (stdout) return this.note(stripAnsi(stdout[1]).trim().split("\n").slice(-6).join("\n"));
    if (/^\[Request interrupted/.test(text)) return this.note("Interrupted");
    // Other tag-wrapped injections (task notifications, environment context).
    if (/^<([a-z_-]+)[^>]*>[\s\S]*<\/\1>$/.test(text)) return;
    // An image Claude Code took from a pasted path is "[Image #2]" in the text: the picture shows instead.
    if (images.length) text = text.replace(/\[Image #\d+\]/g, "").replace(/[ \t]{2,}/g, " ").trim();
    if (!text && !images.length) return;
    // A message of the person's in the conversation is no longer queued,
    // whatever the queue's records said (they drift over a long session: a
    // "dequeue" doesn't say which it took, and some are never recorded).
    const taken = text.replace(/\s+/g, " ").trim();
    const at = this.queue.findIndex((q) => String(q ?? "").replace(/<\/?pasted_content[^>]*>/g, " ").replace(/\s+/g, " ").trim() === taken);
    if (at >= 0) this.queue.splice(at, 1);
    // A fork from here: the conversation before this message.
    this.push({ kind: "user", text, images, before: this.latestPoint() });
  }

  // The context card, in place of the terminal's drawing of the same numbers.
  contextCard(md) {
    const tokens = /\*\*Tokens:\*\*\s*([\d.]+[km]?)\s*\/\s*([\d.]+[km]?)\s*\((\d+)%\)/i.exec(md);
    const table = /### Estimated usage by category\s*\n([\s\S]*?)(?:\n\s*\n|\n###|$)/.exec(md)?.[1] ?? "";
    const cats = table.split("\n").slice(2).map((l) => l.split("|").map((x) => x.trim()).filter(Boolean))
      .filter((c) => c.length >= 3).map(([name, tokens, pct]) => ({ name, tokens, pct: parseFloat(pct) || 0 }));
    const win = { k: 1e3, m: 1e6 };
    const max = /([\d.]+)([km]?)$/.exec(tokens?.[2] ?? "");
    const size = (v) => { const m = /([\d.]+)([km]?)$/.exec(v ?? ""); return m ? parseFloat(m[1]) * (win[m[2]] ?? 1) : null; };
    if (max) this.context = { used: size(tokens[1]) ?? this.context?.used ?? 0, window: size(tokens[2]) };
    const card = { kind: "card", card: "context", model: /\*\*Model:\*\*\s*(\S+)/.exec(md)?.[1] ?? null,
      used: tokens?.[1], max: tokens?.[2], pct: tokens ? Number(tokens[3]) : null, cats };
    const prev = this.last();
    if (prev?.kind === "output") { Object.keys(prev).forEach((k) => k !== "key" && delete prev[k]); Object.assign(prev, card); }
    else this.push(card);
  }

  assistant(text) {
    if (!text?.trim()) return;
    const prev = this.last();
    if (prev?.kind === "assistant") { prev.text += "\n\n" + text; prev.to = this.at ?? prev.to; }
    else this.push({ kind: "assistant", text, turn: this.turn });
  }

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

  // `at`: the line's byte offset in the log, when known.
  feed(line, at = null) {
    this.at = at;
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (this.kind === "codex") this.codex(d);
    else this.claude(d);
  }

  claude(d) {
    if (d.isSidechain && !this.sidechain) return;
    if (d.type === "queue-operation") {
      const text = typeof d.content === "string" ? d.content : "";
      if (d.operation === "enqueue") this.queue.push(text);
      else if (d.operation === "dequeue") this.queue.shift();
      // A removal of something not here (queued in a part of the log not read) takes nothing else.
      else if (d.operation === "remove") { const i = this.queue.indexOf(text); if (i >= 0) this.queue.splice(i, 1); }
      else if (d.operation === "popAll") this.queue = [];
      return;
    }
    // A name the person gave (/rename) wins over Claude Code's own title.
    if (d.type === "custom-title" && d.customTitle) { this.title = d.customTitle; this.named = true; }
    if (d.type === "ai-title" && d.aiTitle && !this.named) this.title = d.aiTitle;
    // Each message logs the permission mode it was sent in.
    if (d.type === "user" && d.permissionMode) this.mode = d.permissionMode;
    if (d.type === "system" && d.subtype === "compact_boundary") {
      // Until the next reply says exactly, the summary plus what every request carries.
      // Never more than before compacting.
      const after = d.compactMetadata?.postTokens, before = d.compactMetadata?.preTokens ?? Infinity;
      if (after != null) this.context = { used: Math.min(after + (this.base ?? 0), before), window: this.context?.window ?? null };
      return this.push({ kind: "note", text: "Conversation compacted", compact: true });
    }
    // Slash commands and what they print, in newer versions of Claude Code.
    if (d.type === "system" && d.subtype === "local_command" && typeof d.content === "string") return this.user(d.content);
    // A message sent while the agent worked and taken into that turn is logged
    // as an attachment, not a user message. Only the person's own.
    const q = d.attachment;
    if (q?.type === "queued_command" && (q.origin?.kind ?? "human") === "human" && (q.commandMode ?? "prompt") === "prompt") {
      if (typeof q.prompt === "string") return this.user(q.prompt);
      const blocks = Array.isArray(q.prompt) ? q.prompt : [];
      const images = blocks.filter((b) => b.type === "image" && b.source?.data).map((b) => ({ data: b.source.data, ext: extOf(b.source.media_type) }));
      return this.user(blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"), images);
    }
    if (d.type === "user") {
      // /context also logs its numbers as markdown: they become a card.
      const meta = d.message?.content;
      if (d.isMeta && typeof meta === "string" && meta.startsWith("## Context Usage")) return this.contextCard(meta);
      if (d.isCompactSummary && typeof meta === "string") {
        const note = [...this.entries].reverse().find((e) => e.compact);
        // Without the note to Claude at its end ("If you need specific details…").
        if (note) note.summary = meta.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
          .replace(/\n+If you need specific details from before compaction[\s\S]*$/, "").trim();
        return;
      }
      if (d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return;
      const c = d.message?.content;
      if (typeof c === "string") return this.user(c);
      if (!Array.isArray(c)) return;
      const texts = [], images = [];
      for (const b of c) {
        if (b.type === "text") texts.push(b.text);
        else if (b.type === "image" && b.source?.data) images.push({ data: b.source.data, ext: extOf(b.source.media_type) });
        else if (b.type === "tool_result") this.toolResult(b.tool_use_id, b.content, b.is_error);
      }
      if (texts.length || images.length) this.user(texts.join("\n"), images);
    } else if (d.type === "assistant") {
      if (d.message?.model && !d.message.model.startsWith("<")) this.model = d.message.model;
      const u = d.message?.usage, id = d.message?.id;
      // How full the context is: what the latest reply was sent and wrote.
      if (u && !d.message.model?.startsWith("<")) {
        if (this.base == null) this.base = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        this.context = { used: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0), window: this.context?.window ?? null };
      }
      // Not the parent's earlier conversation's: the fork didn't spend those.
      if (u && id && !(this.at < 0) && !this.counted.has(id) && !d.message.model?.startsWith("<")) {
        this.counted.add(id);
        const m = (this.tokens[d.message.model] ??= { input: 0, output: 0 });
        m.input += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        m.output += u.output_tokens ?? 0;
      }
      const blocks = d.message?.content ?? [];
      for (const b of blocks) {
        if (b.type === "text") this.assistant(b.text);
        else if (b.type === "tool_use") this.toolUse(b.id, b.name, b.input);
      }
      // A reply that's text alone: a fork can go through it.
      if (d.uuid && !(this.at < 0) && blocks.some((b) => b.type === "text" && b.text?.trim()) && !blocks.some((b) => b.type === "tool_use")) {
        this.safe = d.uuid;
        const last = this.last();
        if (last?.kind === "assistant") last.point = d.uuid;
        this.ends[d.uuid] = this.entries.length;
      }
    }
  }

  codex(d) {
    const p = d.payload ?? {};
    // Turns, for forking: one starting ends the one before.
    if (d.type === "event_msg" && p.type === "task_started") {
      this.endTurn(this.turn);
      this.turn = p.turn_id ?? p.turn_attribution?.turn_id ?? null;
    } else if (d.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) {
      // How it ended (interrupted, or its error) goes with it.
      if (p.type === "turn_aborted") this.note("Interrupted");
      else if (p.error?.message) this.push({ kind: "note", error: true, text: codexError(p.error.message) });
      return this.endTurn(p.turn_id ?? this.turn);
    }
    if (d.type === "compacted") return this.note("Conversation compacted");
    if (d.type === "turn_context") {
      this.model = p.model ?? this.model;
      this.effort = p.effort ?? p.collaboration_mode?.settings?.reasoning_effort ?? this.effort;
      // Which of /permissions' presets this turn ran with.
      const box = p.sandbox_policy?.type;
      if (box) this.mode = box === "read-only" ? "read" : box === "danger-full-access" ? "full" : p.approvals_reviewer === "auto_review" ? "auto" : "ask";
      return;
    }
    if (d.type === "event_msg" && p.type === "turn_aborted") return this.note("Interrupted");
    // A turn that failed (a model the provider doesn't serve, a lost connection):
    // its error, without the request's URL and id.
    const failed = d.type === "event_msg" && (p.type === "task_complete" ? p.error?.message : p.type === "error" || p.type === "stream_error" ? p.message : null);
    if (failed) return this.push({ kind: "note", error: true, text: codexError(failed) });
    // Codex's running totals: tokens, how full the context is, and its limits.
    if (d.type === "event_msg" && p.type === "token_count") {
      const total = p.info?.total_token_usage;
      if (total) this.tokens = { [this.model ?? "codex"]: { input: total.input_tokens ?? 0, output: (total.output_tokens ?? 0) + (total.reasoning_output_tokens ?? 0) } };
      if (p.info) this.context = { used: p.info.last_token_usage?.total_tokens ?? 0, window: p.info.model_context_window ?? null };
      if (p.rate_limits) this.limits = p.rate_limits;
      return;
    }
    if (d.type !== "response_item") return;
    if (p.type === "message") {
      if (p.role === "assistant") return this.assistant(toText(p.content.filter((c) => c.type === "output_text")));
      if (p.role !== "user") return;
      const texts = [], images = [];
      for (const c of p.content ?? []) {
        if (c.type === "input_image") { const img = fromDataUrl(c.image_url); if (img) images.push(img); continue; }
        let t = (c.text ?? "").trim();
        if (!t || /^<\/?image\b/.test(t) || /^<([a-z_-]+)[^>]*>[\s\S]*<\/\1>$/.test(t) || /^# AGENTS\.md/.test(t)) continue;
        // The desktop app lists attachments, then "## My request:".
        const req = t.indexOf("## My request:");
        if (t.startsWith("# Files mentioned by the user:")) t = req >= 0 ? t.slice(req + 14).trim() : "";
        if (t) texts.push(t);
      }
      if (texts.length || images.length) this.user(texts.join("\n"), images);
    } else if (/_call$/.test(p.type)) {
      this.toolUse(p.call_id ?? p.id, p.name ?? p.type.replace(/_call$/, ""), p.arguments ?? p.input ?? p.action);
    } else if (/_call_output$/.test(p.type)) {
      this.toolResult(p.call_id, p.output, p.status === "failed");
    }
  }
}
