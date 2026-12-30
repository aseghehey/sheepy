import { useState } from "react";
import { core } from "../lib/core";
import { ASYNC_ASK, replyText } from "../lib/agents/codex/questions.js";
import { AskCard } from "./AskCard";

// Codex's own questions in a session that runs in its terminal, from its log
// (lib/agents/codex/questions.js): its terminal folds them away until
// Shift+Left, so they're shown here, and answered by typing the answer into
// its terminal as Codex's own message box words it. Skipped, or answered, a
// question goes from here at once; the log then says what became of it.
export function OwnQuestions({ address, transcript, agentName }: { address: string; transcript: any; agentName: string }) {
  const [done, setDone] = useState<Set<string>>(() => new Set());
  const first = (transcript?.openQuestions?.() ?? []).find((m: { id: string }) => !done.has(m.id));
  if (!first) return null;
  const ask = { id: first.id, tool: "AskUserQuestion", kind: ASYNC_ASK, input: { questions: first.questions }, suggestions: [], reason: null };
  const onAnswer = async (a: { behavior: string; result?: any }) => {
    const given = a.result?.answers ?? {};
    const answers = first.questions.flatMap((q: any) => {
      const words = (given[q.id]?.answers ?? []).join(", ");
      return words.trim() ? [[q, words]] : [];
    });
    if (a.behavior === "allow" && answers.length) await core.send(address, replyText(answers));
    setDone((d) => new Set(d).add(first.id));
  };
  return <AskCard key={first.id} ask={ask} agentName={agentName} onAnswer={onAnswer} />;
}
