// What a busy agent is doing, in the chat: the badges above the message box
// (live: the clocks in them tick), why a message sent meanwhile waits, with
// Send now when it can go at once, and the list of its background tasks (in
// the background badge's popover).
// Each ticks on its own, so the chat around them doesn't render every second.
import { useEffect, useMemo, useState } from "react";
import { composerBadges, type BadgeSpec, type ChatView } from "../lib/badges";
import { BadgeRow } from "./badges/BadgeRow";
import { runningTasks, taskState, taskText, waitingWhy } from "../lib/doing.js";

/** Now, again every second while `on` (a clock shows seconds). */
export function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** The badges above the message box, from `view`, with the time now; `onAction` is told a pressed badge's element too, to anchor a popover to. */
export function ChatBadges({ view, onAction }: { view: ChatView; onAction?: (action: string, spec: BadgeSpec, el: HTMLElement) => void }) {
  const ticking = view.state === "working" || runningTasks(view.doing).length > 0;
  const now = useNow(ticking);
  const specs = useMemo(() => composerBadges({ ...view, now }), [view, now]);
  return <BadgeRow specs={specs} onAction={onAction} />;
}

/**
 * Under the messages waiting for a working agent: why they wait, and Send now
 * when they can go at once (`onSendNow`; none: they can't), or Stop when it
 * may be stuck. `notice`: the helper's word on the last Send now.
 */
export function WaitingWhy({ doing, agent, agentName, onSendNow, onStop, notice }: {
  doing: any; agent: string; agentName: string; onSendNow?: () => void; onStop: () => void; notice?: string | null;
}) {
  const now = useNow(true);
  const why = waitingWhy(doing, now, agent, agentName);
  return (
    <div className={`waiting-why${why.stuck ? " stuck" : ""}`} role="status">
      <span>{notice || why.text}</span>
      {why.stuck ? <button className="link" onClick={onStop}>Stop</button>
        : why.now && onSendNow && <button className="link" title={why.how} onClick={onSendNow}>Send now</button>}
    </div>
  );
}

/**
 * What the background badge's popover lists (Chat.tsx draws it in a
 * BadgePopover anchored to the badge): the agent's background tasks, each
 * with its state and time, ticking while one runs. Each row is kept by its
 * task's id, so the list updates where it is and its scroll stays put.
 * Only the list scrolls (`.popover-scroll`): its heading stays in view.
 */
export function BackgroundTasks({ tasks, agentName }: { tasks: any[]; agentName: string }) {
  const now = useNow(tasks.some((t) => t.state === "running"));
  return (
    <>
      <div className="tasks-head">{agentName}'s background tasks</div>
      {tasks.length ? (
        <dl className="status-rows popover-scroll">
          {tasks.map((t) => (
            <div key={t.id} className={`status-row task-${t.state}`}>
              <dt title={t.now ? `${taskText(t)} (${t.now})` : taskText(t)}>{taskText(t)}{t.kind === "agent" ? " · sub-agent" : ""}</dt>
              <dd>{taskState(t, now)}</dd>
            </div>
          ))}
        </dl>
      ) : <div className="hint">None now.</div>}
    </>
  );
}
