// Codex's log: ~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<session id>.jsonl.

import { Transcript, fromDataUrl, toText } from "../../parse.js";
import { OpenQuestions, replyShown } from "./questions.js";

/** The session a log file is, by its name; null for a file that isn't one. */
export const idOfLog = (file) => /(?:^|\/)rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1] ?? null;

/** A Codex error as a person reads it: the message, without the URL and request id. */
export function codexError(message) {
  return String(message ?? "").split(/,\s*(?:url|request id):/i)[0].replace(/^unexpected status \d+ [A-Za-z ]+?:\s*/i, "").trim() || "The turn failed";
}

export class CodexLog extends Transcript {
  reset() {
    super.reset();
    this.questions = new OpenQuestions();
  }

  /** Codex's own questions still open: [{ id, questions }] (lib/agents/codex/questions.js). */
  openQuestions() { return this.questions.list(); }

  /** A message of Codex's with questions of its own: its words, and its questions. `id`: its item's. */
  asks(id, text, asked) {
    this.assistant(text);
    this.questions.asked(id, asked);
  }

  /** @param {any} d */
  read(d) {
    const p = d.payload ?? {};
    // Codex's own questions come only as its message's item (or, in an
    // older log, its event): no response_item says them.
    if (d.type === "event_msg" && p.type === "item_completed" && p.item?.type === "AgentMessage" && p.item.questions) {
      return this.asks(p.item.id, toText(p.item.content), p.item.questions);
    }
    if (d.type === "event_msg" && p.type === "agent_message" && p.questions) return this.asks(`line-${this.at ?? this.next}`, p.message, p.questions);
    // Turns, for forking: one starting ends the one before.
    if (d.type === "event_msg" && p.type === "task_started") {
      this.endTurn(this.turn);
      this.turn = p.turn_id ?? p.turn_attribution?.turn_id ?? null;
    } else if (d.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) {
      // How it ended (interrupted, or its error) goes with it.
      if (p.type === "turn_aborted") this.note("Interrupted");
      else if (p.error?.message) this.failed(codexError(p.error.message));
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
    if (failed) return this.failed(codexError(failed));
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
      // An answer to Codex's own questions, as its terminal shows one.
      const said = toText(p.content);
      const answer = replyShown(said);
      if (answer) {
        this.questions.said(said);
        return this.user(answer);
      }
      for (const c of p.content ?? []) {
        if (c.type === "input_image") { const img = fromDataUrl(c.image_url); if (img) images.push(img); continue; }
        let t = (c.text ?? "").trim();
        if (!t || /^<\/?image\b/.test(t) || /^<([a-z_-]+)[^>]*>[\s\S]*<\/\1>$/.test(t) || /^# AGENTS\.md/.test(t)) continue;
        // The desktop app lists attachments, then "## My request:".
        const req = t.indexOf("## My request:");
        if (t.startsWith("# Files mentioned by the user:")) t = req >= 0 ? t.slice(req + 14).trim() : "";
        if (t) texts.push(t);
      }
      if (texts.length || images.length) {
        this.questions.said(texts.join("\n"));
        this.user(texts.join("\n"), images);
      }
    } else if (/_call$/.test(p.type)) {
      this.toolUse(p.call_id ?? p.id, p.name ?? p.type.replace(/_call$/, ""), p.arguments ?? p.input ?? p.action);
    } else if (/_call_output$/.test(p.type)) {
      this.toolResult(p.call_id, p.output, p.status === "failed");
    }
  }
}
