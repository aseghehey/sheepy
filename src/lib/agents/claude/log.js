// Claude Code's log: ~/.claude/projects/<folder>/<session id>.jsonl.

import { Transcript, cleanMessage, extOf, stripAnsi } from "../../parse.js";
import { handoffOf, switchedText } from "../../handoff.js";

/** The session a log file is, by its name; null for a file that isn't one. */
export const idOfLog = (file) => /(?:^|\/)([0-9a-f-]{16,})\.jsonl$/i.exec(file)?.[1] ?? null;

export class ClaudeLog extends Transcript {
  reset() {
    super.reset();
    // The replies whose tokens are counted (each is logged more than once).
    this.counted = new Set();
    // What every request carries: the first one's size.
    this.base = null;
  }

  // Claude Code forks through a reply that's text alone: a cut there leaves
  // no tool call unanswered.
  pointOf(e) { return e.point ?? null; }

  user(text, images = []) {
    text = cleanMessage(text);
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
    text = cleanMessage(text, images.length > 0);
    if (!text && !images.length) return;
    // A message of the person's in the conversation is no longer queued,
    // whatever the queue's records said (they drift over a long session: a
    // "dequeue" doesn't say which it took, and some are never recorded).
    const taken = text.replace(/\s+/g, " ").trim();
    const at = this.queue.findIndex((q) => String(q ?? "").replace(/<\/?pasted_content[^>]*>/g, " ").replace(/\s+/g, " ").trim() === taken);
    if (at >= 0) this.queue.splice(at, 1);
    super.user(text, images);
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

  /** @param {any} d */
  read(d) {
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
      return this.compacted();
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
        // Without the note to Claude at its end ("If you need specific details…").
        this.summarized(meta.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
          .replace(/\n+If you need specific details from before compaction[\s\S]*$/, "").trim());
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
        const last = this.last();
        if (last?.kind === "assistant") last.point = d.uuid;
        this.endAt(d.uuid);
      }
    }
  }
}
