import { plainError } from "../lib/errors.js";
import { useEffect, useRef, useState } from "react";
import { useReturnFocus } from "./focus";
import { pressable } from "./pressable";
import { Reconnect } from "./Reconnect";
import { core, type Terminal } from "../lib/core";
import { mergeResults, sessionLabel, snippetParts, archivedMatching, ago, terminalOfLive, searchNotes } from "../lib/palette.js";
import type { Target } from "./Sidebar";
import { RowBadges } from "./RowBadges";
import { AGENT_IDS, agentNamed, can } from "../lib/agents.js";

// The agents that keep a list of their conversations themselves.
const KEEP_A_LIST = AGENT_IDS.filter((id) => can(id, "keepsSavedList"));

type Tab = "search" | "archived";

/**
 * ⌘K: search what was said in every session on every machine (encontra),
 * or browse recent sessions that aren't running: resume one, or rename it.
 * Opening a running one goes to its conversation.
 */
export function Palette({ open, tab: initialTab = "search", onClose, machines, known = [], terminals, onOpen }: {
  open: boolean; tab?: Tab; onClose: () => void; machines: (string | null)[]; terminals: Terminal[];
  known?: { name: string; state: string }[];
  onOpen: (t: Target) => void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  useEffect(() => { if (open) setTab(initialTab); }, [open, initialTab]);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"best" | "recent">(() => (localStorage.getItem("palette.sort") === "recent" ? "recent" : "best"));
  const [results, setResults] = useState<any[]>([]);
  const [lists, setLists] = useState<{ machine: string | null; answer: any }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; name: string } | null>(null);
  const box = useRef<HTMLInputElement>(null);
  const run = useRef(0);

  useEffect(() => { if (open) setTimeout(() => box.current?.select(), 0); }, [open, tab]);
  useReturnFocus(open);
  useEffect(() => { localStorage.setItem("palette.sort", sort); }, [sort]);

  // Machines whose answer failed (by name, "" for this computer): said, not
  // left out silently.
  const [failed, setFailed] = useState<Record<string, string>>({});
  const fail = (m: string | null, e: unknown) => setFailed((f) => ({ ...f, [m ?? ""]: String(e) }));
  const ok = (m: string | null) => setFailed((f) => {
    if (!((m ?? "") in f)) return f;
    const rest = { ...f };
    delete rest[m ?? ""];
    return rest;
  });

  // Every machine's sessions, for names and Archived (once per opening):
  // Claude Code's from encontra, the others' from the list each agent keeps
  // (by its own names). A machine without one just has none of its.
  useEffect(() => {
    if (!open) return;
    Promise.all(machines.map(async (m) => {
      const kept = Promise.all(KEEP_A_LIST.map((agent) => core.savedSessions(m, agent).then((a) => a?.sessions ?? []).catch(() => []))).then((l) => l.flat());
      try {
        const answer = await core.search(m, ["sessions", "--update", "--limit", "500"]);
        ok(m);
        return { machine: m, answer: { ...answer, sessions: [...(answer?.sessions ?? []), ...(await kept)] } };
      } catch (e) {
        fail(m, e);
        const tasks = await kept;
        return { machine: m, answer: tasks.length ? { sessions: tasks } : null };
      }
    })).then(setLists);
  }, [open, machines.join(",")]);

  // Searching, a quarter second after typing stops; only the latest answer counts.
  useEffect(() => {
    if (!open) return;
    const query = q.trim();
    // Archived searches what was said too, once there are a few letters.
    if (!query || (tab === "archived" && query.length < 3)) { setResults([]); return; }
    const id = ++run.current;
    const t = setTimeout(async () => {
      setBusy(true);
      const order = sort === "recent" ? ["--recent"] : [];
      const answers = await Promise.all(machines.map(async (m) => ({
        machine: m,
        answer: await core.search(m, ["query", "--json", "--sessions", tab === "archived" ? "60" : "15", "--hits", "3", ...order, query])
          .then((a) => { ok(m); return a; })
          .catch((e) => { fail(m, e); return null; }),
      })));
      if (id !== run.current) return;
      setResults(mergeResults(answers, sort));
      setBusy(false);
    }, 250);
    return () => clearTimeout(t);
  }, [q, sort, open, tab, machines.join(",")]);

  const info = (machine: string | null, session: string) =>
    lists.find((l) => l.machine === machine)?.answer?.sessions?.find((s: any) => s.session === session);

  const openSession = async (machine: string | null, s: any, hit?: any) => {
    setError(null);
    const full = info(machine, s.session) ?? s;
    const running = terminalOfLive(full.live, machine, terminals);
    // At the matched message: its offset in the log, and the words to mark.
    const jump = hit ? { offset: hit.offset, words: q.trim() } : undefined;
    if (running) {
      onOpen({ kind: "session", address: running.address, title: sessionLabel(full), jump });
      return onClose();
    }
    try {
      setBusy(true);
      const address = await core.resume(machine, full.project ?? "", full.session, sessionLabel(full), full.agent ?? undefined);
      onOpen({ kind: "session", address, title: sessionLabel(full), jump });
      onClose();
    } catch (e) { setError(plainError(e)); } finally { setBusy(false); }
  };

  const rename = async (machine: string | null, s: any, name: string) => {
    const clean = name.replace(/\s+/g, " ").trim();
    setRenaming(null);
    if (!clean) return;
    try {
      await core.search(machine, ["rename", "--file", s.file, "--session", s.session, "--name", clean]);
      setLists((ls) => ls.map((l) => l.machine !== machine ? l : { ...l, answer: { ...l.answer, sessions: l.answer.sessions.map((x: any) => x.session === s.session ? { ...x, name: clean } : x) } }));
    } catch (e) { setError(String(e)); }
  };

  if (!open) return null;
  const { rows: allRows, running } = tab === "archived" ? archivedMatching(lists, q, results) : { rows: [], running: 0 };
  const rows = allRows.slice(0, 200);
  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search conversations" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
        <div className="palette-tabs">
          <button className={tab === "search" ? "on" : ""} onClick={() => setTab("search")}>Search conversations</button>
          <button className={tab === "archived" ? "on" : ""} onClick={() => setTab("archived")}>Archived</button>
          <span style={{ flex: 1 }} />
          {tab === "search" && (
            <div className="seg small">
              <button className={sort === "best" ? "on" : ""} onClick={() => setSort("best")}>Best</button>
              <button className={sort === "recent" ? "on" : ""} onClick={() => setSort("recent")}>Newest</button>
            </div>
          )}
        </div>
        <input ref={box} className="palette-input" value={q} spellCheck={false}
          placeholder={tab === "search" ? "Search what was said in every session (words, \"a phrase\", -not, in:folder, after:7d)" : "Filter by name, folder, or what was said"}
          onChange={(e) => setQ(e.target.value)} />
        {error && <div className="banner">{error}</div>}
        {searchNotes(known, failed).map((n: any) => (
          <div key={n.text} className="banner info">{n.text}{n.reconnect && <> <Reconnect machine={n.reconnect} /></>}</div>
        ))}
        <div className="palette-list">
          {tab === "search" && !q.trim() && <div className="hint">Type to search what was said in every session, on every machine.</div>}
          {tab === "search" && q.trim() && !busy && !results.length && <div className="hint">Nothing found.</div>}
          {tab === "search" && results.map((s) => {
            const full = info(s.machine, s.session) ?? s;
            const live = Boolean(full.live);
            return (
              <button key={`${s.machine}:${s.session}`} className="result" onClick={() => openSession(s.machine, s, s.hits?.[0])}>
                <div className="result-head">
                  <span className={`dot ${live ? "dot-working" : ""}`} />
                  <span className="label">{sessionLabel(full)}</span>
                  <span className="meta">{[s.machine, ago(s.last_ts)].filter(Boolean).join(" · ")}</span>
                </div>
                {(s.hits ?? []).map((h: any, i: number) => (
                  <div key={i} className="snippet" {...pressable(() => openSession(s.machine, s, h))}>
                    <span className="role">{h.role === "user" ? "You" : agentNamed(s.agent).short}</span>
                    {snippetParts(h.snippet, h.highlights).map((p, j) => (p.hit ? <mark key={j}>{p.text}</mark> : <span key={j}>{p.text}</span>))}
                  </div>
                ))}
              </button>
            );
          })}
          {tab === "archived" && running > 0 && (
            <div className="hint">{running} running session{running === 1 ? "" : "s"} also match{running === 1 ? "es" : ""}: see Search conversations.</div>
          )}
          {tab === "archived" && rows.map((s: any) => {
            const key = `${s.machine}:${s.session}`;
            return (
              <div key={key} className="result archived">
                <div className="result-head">
                  {renaming?.key === key ? (
                    <input className="rename" autoFocus value={renaming.name} onChange={(e) => setRenaming({ key, name: e.target.value })}
                      onKeyDown={(e) => { if (e.key === "Enter") rename(s.machine, s, renaming.name); else if (e.key === "Escape") setRenaming(null); }}
                      onBlur={() => setRenaming(null)} />
                  ) : <><span className="label with-badges">{s.label}</span><RowBadges row={{ agent: s.agent }} /></>}
                  <span className="meta">{[s.machine, (s.project ?? "").split("/").filter(Boolean).pop(), ago(s.last_ts)].filter(Boolean).join(" · ")}</span>
                  {can(s.agent, "keepsSavedList") ? <span className="chip">{agentNamed(s.agent).short}</span> : <button className="link" onClick={() => setRenaming({ key, name: s.label })}>Rename</button>}
                  <button className="link" disabled={busy} onClick={() => openSession(s.machine, s, s.hit)}>Resume</button>
                </div>
                {s.hit && (
                  <div className="snippet">
                    {snippetParts(s.hit.snippet, s.hit.highlights).map((p: any, j: number) => (p.hit ? <mark key={j}>{p.text}</mark> : <span key={j}>{p.text}</span>))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
