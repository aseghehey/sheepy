import { useEffect, useRef, useState } from "react";
import { core } from "../lib/core";
import { parsePrompt, choose, clean, freeTextOption, typedIn, toFreeText, menuAtBottom, menuHint, hintKeys, menuPanel, settingsRows, settingsKeys } from "../lib/prompt.js";
import { askOnScreen, describeAsk, promptNotes } from "../lib/asks.js";
import { Markdown } from "./Markdown";
import { plainError } from "../lib/errors.js";

// The agent is waiting on a menu (a question it asked, a permission): its
// choices as buttons. The terminal's screen says what's selected and, for a
// question in several parts, which parts are answered; the log has the
// question in the agent's own words (AskUserQuestion), when it is one.
//
// An option that takes the person's own words ("Type something.") opens a
// field here: Enter moves the agent's selection to that option (arrow keys
// only, no Enter there, which would submit it empty), empties what's already
// typed there, then types the answer and presses Enter once.
//
// A permission prompt of a Claude Code session Sheepy started is shown from
// the request Claude Code filed for it (lib/asks.js): its command exactly,
// not read back off the screen. Without one, from the screen as before.
//
// `watch`: a menu the person opened with a slash command (/model, /effort,
// /status), which the agent doesn't report as waiting: shown while it's on
// the screen, its choices as buttons or, without choices (a slider, a
// panel), as drawn; the keys its hint line names as buttons either way.
// `onGone` once it's closed (or never opened).
// A question as the terminal shows it: plain text, never Markdown (a command's
// `*` and `_` stay), its paragraphs apart, a "$ command" as code.
function ScreenText({ text }: { text: string }) {
  return (
    <div className="ask">
      {text.split("\n\n").map((p, i) => (/^\$\s/.test(p) ? <pre key={i} className="ask-code">{p.replace(/^\$\s+/, "")}</pre> : <p key={i} className="ask-line">{p}</p>))}
    </div>
  );
}

// Keys a panel names inside it ("Tab to toggle"), besides its hint line's.
const panelKeys = (panel: string) => hintKeys([...panel.matchAll(/\b(Tab|Space)\s+to\s+\w+/gi)].map((m) => m[0]).join(" · "));
const MOVES = new Set(["enter", "esc", "left", "right", "up", "down"]);

export function QuestionCard({ address, transcript, machine = null, session = null, watch = false, onGone }:
  { address: string; transcript: any; version?: number; machine?: string | null; session?: string | null; watch?: boolean; onGone?: () => void }) {
  const [screen, setScreen] = useState<string | null>(null);
  const [typing, setTyping] = useState<number | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  const [reads, setReads] = useState(0);
  const read = () => core.screen(address, 60).then(setScreen).catch(() => {});
  useEffect(() => {
    let alive = true;
    const tick = () => core.screen(address, 60).then((s) => { if (alive) { setScreen(s); setReads((r) => r + 1); } }).catch(() => {});
    tick();
    const t = setInterval(tick, watch ? 700 : 1500);
    return () => { alive = false; clearInterval(t); };
  }, [address, watch]);
  useEffect(() => { if (typing != null) field.current?.focus(); }, [typing]);

  // A watched menu counts only while it's at the bottom of the screen: the
  // agent's input box isn't one.
  const atBottom = screen ? menuAtBottom(screen) : null;
  const q: any = screen && (!watch || atBottom) ? parsePrompt(screen) : null;
  const panel = !q && atBottom && screen ? menuPanel(screen) : null;
  const offered = (() => {
    const all = [...hintKeys(q || panel ? menuHint(screen) : null), ...(panel ? panelKeys(panel) : [])];
    const seen = new Set<string>();
    return all.filter((b) => { const k = b.keys.join(" "); if (seen.has(k)) return false; seen.add(k); return true; });
  })();
  // A menu with its own actions on the highlighted choice ("s to use this
  // session only"): a click only highlights it, the action is a button.
  const pickOnly = watch && offered.some((b) => !MOVES.has(b.keys[0]));
  // Closed (two reads without it), or never opened (about four seconds).
  const seenMenu = useRef(false);
  const misses = useRef(0);
  useEffect(() => {
    if (!watch || !reads) return;
    if (atBottom) { seenMenu.current = true; misses.current = 0; return; }
    misses.current += 1;
    if ((seenMenu.current && misses.current >= 2) || misses.current >= 6) onGone?.();
  }, [reads, watch]);
  const items = (transcript?.entries ?? []).flatMap((e: any) => (e.kind === "tools" ? e.items : []));
  // The requests filed for this session, read again when the prompt changes;
  // the hook can file a request a moment after the prompt shows.
  const [asks, setAsks] = useState<{ tool: string; input: any }[]>([]);
  const latest = useRef<any>(null);
  latest.current = q;
  const promptKey = q ? q.question : "";
  useEffect(() => {
    if (!session || !promptKey) return;
    let alive = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fetch = () => core.asks(machine, session).then((r) => {
      if (!alive) return;
      setAsks(r ?? []);
      if (!askOnScreen(r, latest.current) && ++tries < 5) timer = setTimeout(fetch, 1000);
    }).catch(() => {});
    fetch();
    return () => { alive = false; clearTimeout(timer); };
  }, [session, machine, promptKey]);
  // A command waiting in the log (Codex's exec_command, Claude Code's Bash)
  // says it exactly too, for sessions the hook doesn't reach.
  const pending = items.filter((i: any) => i.result == null && i.command).map((i: any) => ({ tool: "Bash", input: { command: i.command } }));
  const req: any = q ? askOnScreen([...pending, ...asks], q) : null;
  const said = req ? describeAsk(req) : null;
  const ask = [...items].reverse().find((i: any) => i.name === "AskUserQuestion" && i.result == null && i.questions?.length);
  const norm = (x: string) => (x ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const question = ask ? (ask.questions.find((x: any) => q && norm(q.question).includes(norm(x.question).slice(0, 40))) ?? null) : null;
  const settings: { name: string; value: string; more: boolean; note: boolean }[] | null = q && !question ? settingsRows(q.options) : null;

  const keys = async (k: string[]) => {
    setError(null);
    try { await core.keys(address, k); } catch (e) { setError(plainError(e)); }
    setTimeout(read, 250);
  };
  const submit = async (n: number) => {
    const text = answer.trim();
    if (!text || !q) return;
    setBusy(true);
    setError(null);
    try {
      const moves = toFreeText(q, n);
      if (moves.length) await core.keys(address, moves);
      await new Promise((r) => setTimeout(r, 250));
      await core.send(address, text, true);
      setTyping(null);
      setAnswer("");
    } catch (e) { setError(plainError(String(e).replace(/^blocked: /, ""))); } finally { setBusy(false); setTimeout(read, 300); }
  };

  // Only a real question: a menu on the screen, or one the agent asked in the
  // log that's waiting for its answer. Never the terminal's raw screen.
  if (!q && !question && !panel) return null;
  return (
    <div className="question">
      <div className="question-head">
        <span>{watch ? "The agent's menu" : "The agent is asking"}</span>
        {q?.steps && (
          <span className="steps">
            {q.steps.map((st: any, i: number) => <span key={i} className={`step ${st.done ? "done" : ""}`}>{st.done ? "✓ " : ""}{st.label}</span>)}
          </span>
        )}
      </div>
      {question?.header && <div className="chip">{question.header}</div>}
      {said ? (
        <div className="ask">
          <div className="ask-title">{said.title}{said.note && <span className="ask-note"> · {said.note}</span>}</div>
          <pre className="ask-code">{said.code}</pre>
          {promptNotes(q, req).map((l, i) => <p key={i} className="ask-line">{l}</p>)}
        </div>
      ) : question?.question ? <Markdown text={question.question} /> : q?.question ? <ScreenText text={q.question} /> : null}
      {panel && <pre className="menu-panel">{panel}</pre>}
      {q && settings && !watch && (
        // The agent waits on something (a permission, a question) and a
        // settings panel was opened over it: what it waits on is under it.
        <div className="banner">Claude Code's settings are open on top of what the agent is waiting for. Close them (Esc) to see it and answer.</div>
      )}
      {q && settings && (
        // A settings list (/config): each setting and its value; a click goes
        // to it and presses Enter (toggles it, or opens its own list). In a
        // menu with actions of its own (/model's "s"), it only goes to it.
        <div className="settings-menu" role="list">
          {settings.map((r, n) => (
            <button key={n} role="listitem" className={`setting ${n === q.selected ? "on" : ""} ${r.note ? "note" : ""}`} disabled={busy || r.note}
              onClick={() => { const k = settingsKeys(settings, q.selected, n); if (k) keys(pickOnly ? k.slice(0, -1) : k); }}>
              <span className="setting-name">{r.name}</span>
              {!r.note && <span className="setting-value">{r.value}{r.more ? " ›" : ""}</span>}
            </button>
          ))}
        </div>
      )}
      {q && !settings && (() => { const freeAt = freeTextOption(q.options); return (
        <div className="choices">
          {q.options.map((o: string, n: number) => {
            const opt = question?.options?.[n];
            const free = n === freeAt;
            const draft = free ? typedIn(q, n) : "";
            // A choice drawn as columns ("Sonnet    Sonnet 5.5 · Efficient…"): its name, then the rest.
            const [name, ...rest] = clean(o).split(/\s{2,}/);
            const label = free ? "Type something" : opt?.label ?? (q.details?.[n] ? clean(o) : name);
            const desc = free ? (draft ? `Typed so far: ${draft}` : "Your own answer") : opt?.description ?? (q.details?.[n] || rest.join(" · "));
            if (free && typing === n) {
              return (
                <div key={n} className="choice on typing">
                  <span className="choice-n">{n + 1}</span>
                  <span className="choice-body">
                    <textarea ref={field} rows={2} value={answer} placeholder="Your answer" spellCheck disabled={busy}
                      onChange={(e) => setAnswer(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(n); }
                        else if (e.key === "Escape") { e.preventDefault(); setTyping(null); }
                      }} />
                    <span className="choice-desc">{busy ? "Sending…" : "Enter sends this answer · Esc goes back"}</span>
                  </span>
                </div>
              );
            }
            return (
              <button key={n} className={`choice ${n === q.selected ? "on" : ""}`} disabled={busy}
                onClick={() => (free ? (setTyping(n), setAnswer(draft)) : keys(pickOnly ? choose(q.selected, n).slice(0, -1) : choose(q.selected, n)))}>
                <span className="choice-n">{n + 1}</span>
                <span className="choice-body">
                  <span className="choice-label">{label}</span>
                  {desc && <span className="choice-desc">{desc}</span>}
                </span>
              </button>
            );
          })}
        </div>
      ); })()}
      {error && <div className="banner">{error}</div>}
      <div className="question-keys">
        {q?.steps && <><button onClick={() => keys(["left"])} title="The previous part">← Back</button><button onClick={() => keys(["right"])} title="The next part">Next →</button></>}
        {offered.map((b) => <button key={b.keys.join(" ")} title={b.title} onClick={() => keys(b.keys)}>{b.label}</button>)}
        {!offered.some((b) => b.keys[0] === "esc") && <button onClick={() => keys(["esc"])}>Esc</button>}
      </div>
    </div>
  );
}
