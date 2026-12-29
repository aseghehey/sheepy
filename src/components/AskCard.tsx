import { useState } from "react";
import { describeAsk } from "../lib/asks.js";
import { answerFor } from "../lib/helper.js";
import { Markdown } from "./Markdown";
import { plainError } from "../lib/errors.js";
import { openUrl } from "@tauri-apps/plugin-opener";

// `plain`: `tool` is only a name to show (an ACP tool call's title), never a card's.
type Ask = { id: string | number; tool: string; kind: string | null; input: any; suggestions: any[]; reason: string | null; plain?: boolean };
type Answer = ReturnType<typeof answerFor>;

// What the agent asks, in a session Sheepy's helper runs: from its request
// itself (the tool and its exact input), never read off a screen. A command,
// an edit or a page to fetch: allow, allow and don't ask again (the rules
// the agent suggested), or deny. Claude Code's questions (AskUserQuestion):
// each with its choices, several when it takes several, or the person's own
// words. A plan (ExitPlanMode): approve it, or keep planning. A plain one
// (a tool the agent names itself): its name and its whole input.
export function AskCard({ ask, agentName, onAnswer }: { ask: Ask; agentName: string; onAnswer: (a: Answer) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = async (choice: "allow" | "always" | "deny", answers: Record<string, string> | null = null) => {
    setBusy(true);
    setError(null);
    try { await onAnswer(answerFor(ask, choice, answers)); } catch (e) { setError(plainError(e)); setBusy(false); }
  };
  const head = <div className="question-head"><span>{agentName} is asking</span></div>;

  if (!ask.plain && ask.tool === "AskUserQuestion" && Array.isArray(ask.input?.questions)) {
    return <Questions ask={ask} head={head} busy={busy} error={error} onDone={(a) => answer("allow", a)} onSkip={() => answer("deny")} />;
  }
  if (!ask.plain && ask.tool === "ExitPlanMode") {
    return (
      <div className="question">
        {head}
        <div className="ask-title">Approve this plan?</div>
        {ask.input?.plan && <div className="ask-plan"><Markdown text={String(ask.input.plan)} /></div>}
        <div className="question-keys">
          <button className="primary" disabled={busy} onClick={() => answer("allow")}>Approve the plan</button>
          <button disabled={busy} onClick={() => answer("deny")}>Keep planning</button>
        </div>
        {error && <div className="banner">{error}</div>}
      </div>
    );
  }
  const said = ask.plain ? { title: ask.tool, code: JSON.stringify(ask.input ?? {}, null, 2), note: "" }
    : ask.kind ? codexAsk(ask) : describeAsk({ tool: ask.tool, input: ask.input });
  const reason = ask.reason ?? ask.input?.reason ?? null;
  // An MCP server's sign-in (URL mode): its page, shown whole, opened in
  // the browser by the person's Allow; accepted without it, nothing signs
  // in, and the server asks again at its next start.
  const page = pageOf(ask);
  const allow = async () => {
    if (page) {
      try { await openUrl(page); } catch (e) { setError(plainError(e)); return; }
    }
    await answer("allow");
  };
  return (
    <div className="question">
      {head}
      <div className="ask">
        <div className="ask-title">{said.title}{said.note && <span className="ask-note"> · {said.note}</span>}</div>
        {said.code && <pre className="ask-code">{said.code}</pre>}
        {page && <p className="ask-line ask-page">{page}</p>}
        {reason && <p className="ask-line">{typeof reason === "string" ? reason : JSON.stringify(reason)}</p>}
      </div>
      <div className="question-keys">
        <button className="primary" disabled={busy} onClick={allow} title={page ? `Opens ${page}` : undefined}>{page ? "Open the page" : "Allow"}</button>
        {!page && (ask.kind || ask.suggestions?.length > 0) && (
          <button disabled={busy} onClick={() => answer("always")} title={ask.kind ? "Allow it for the rest of this session" : "Allow it, and the rules the agent suggested, so it doesn't ask again"}>
            {ask.kind ? "Allow for this session" : "Allow and don't ask again"}
          </button>
        )}
        <button disabled={busy} onClick={() => answer("deny")}>Deny</button>
      </div>
      {error && <div className="banner">{error}</div>}
    </div>
  );
}

// Codex's requests: a command, a change to files, more permissions.
function codexAsk(ask: Ask) {
  const i = ask.input ?? {};
  const command = Array.isArray(i.command) ? i.command.join(" ") : i.command;
  if (ask.tool === "Bash") return { title: "Run a command", code: String(command ?? ""), note: i.cwd ? `in ${i.cwd}` : "" };
  if (ask.tool === "Edit") {
    const files: string[] = Array.isArray(i.files) ? i.files : Object.keys(i.changes ?? i.fileChanges ?? {});
    return { title: files.length === 1 ? "Change a file" : "Change files", code: files.join("\n"), note: "" };
  }
  if (ask.tool === "Permissions") return { title: "Allow more", code: JSON.stringify(i.permissions ?? i, null, 2), note: "" };
  if (ask.kind === "mcpServer/elicitation/request") return { title: `${i.serverName ?? "An MCP server"} is asking`, code: String(i.message ?? ""), note: "" };
  return { title: ask.tool, code: JSON.stringify(i, null, 2), note: "" };
}

/** The page an MCP server's URL-mode request asks the person to open (a web address only), else null. */
export function pageOf(ask: Ask): string | null {
  const i = ask.input ?? {};
  if (ask.kind !== "mcpServer/elicitation/request" || i.mode !== "url" || typeof i.url !== "string") return null;
  try {
    const u = new URL(i.url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

// Claude Code's AskUserQuestion; Codex's questions have an id, and may be secret.
type Question = { question: string; header?: string; multiSelect?: boolean; isSecret?: boolean; options?: { label: string; description?: string }[] | null };

// Claude Code's questions: each answered in turn, then sent at once.
function Questions({ ask, head, busy, error, onDone, onSkip }: {
  ask: Ask; head: React.ReactNode; busy: boolean; error: string | null;
  onDone: (answers: Record<string, string>) => void; onSkip: () => void;
}) {
  const questions: Question[] = ask.input.questions;
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [own, setOwn] = useState<Record<string, string>>({});
  const toggle = (q: Question, label: string) => setPicked((p) => {
    const now = p[q.question] ?? [];
    return { ...p, [q.question]: q.multiSelect ? (now.includes(label) ? now.filter((x) => x !== label) : [...now, label]) : [label] };
  });
  const answerOf = (q: Question) => (own[q.question]?.trim() ? own[q.question].trim() : (picked[q.question] ?? []).join(", "));
  const complete = questions.every((q) => answerOf(q));
  const submit = () => onDone(Object.fromEntries(questions.map((q) => [q.question, answerOf(q)])));
  return (
    <div className="question">
      {head}
      {questions.map((q) => (
        <div key={q.question} className="ask-question">
          {q.header && <div className="chip">{q.header}</div>}
          <Markdown text={q.question} />
          <div className="choices">
            {(q.options ?? []).map((o, n) => {
              const on = (picked[q.question] ?? []).includes(o.label) && !own[q.question]?.trim();
              return (
                <button key={o.label} className={`choice ${on ? "on" : ""}`} disabled={busy} aria-pressed={on}
                  onClick={() => { setOwn((x) => ({ ...x, [q.question]: "" })); toggle(q, o.label); if (questions.length === 1 && !q.multiSelect) onDone({ [q.question]: o.label }); }}>
                  <span className="choice-n">{n + 1}</span>
                  <span className="choice-body"><span className="choice-label">{o.label}</span>{o.description && <span className="choice-desc">{o.description}</span>}</span>
                </button>
              );
            })}
            <input className="choice-own" type={q.isSecret ? "password" : "text"} placeholder={q.options?.length ? "Or your own answer" : "Your answer"} value={own[q.question] ?? ""} disabled={busy}
              onChange={(e) => setOwn((x) => ({ ...x, [q.question]: e.target.value }))}
              onKeyDown={(e) => { if (e.key === "Enter" && complete) { e.preventDefault(); submit(); } }} />
          </div>
        </div>
      ))}
      <div className="question-keys">
        {(questions.length > 1 || questions.some((q) => q.multiSelect) || Object.values(own).some((v) => v.trim())) && (
          <button className="primary" disabled={busy || !complete} onClick={submit}>Send the answers</button>
        )}
        <button disabled={busy} onClick={onSkip}>Skip</button>
      </div>
      {error && <div className="banner">{error}</div>}
    </div>
  );
}
