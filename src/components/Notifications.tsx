import { useEffect, useMemo, useRef, useState } from "react";
import { sendNotification, isPermissionGranted, requestPermission, onAction } from "@tauri-apps/plugin-notification";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { info as logInfo, warn as logWarn } from "@tauri-apps/plugin-log";
import { adoptShown, decide, prime, dismissed, parseSettings, waitingCount, muteKey, releaseNote, endedNote, endedId, stillAsks, stillSigningIn, offerOf, WAITS, DEFAULTS } from "../lib/notify.js";
import { sessionTitle } from "../lib/sessions.js";
import { useReturnFocus } from "./focus";
import { BellIcon, BellOffIcon, CloseIcon } from "./icons";
import { useShortcutHint } from "./Shortcuts";

type Note = { kind: string; to: string; address: string | null; title: string; body: string; sound: boolean; id: string; about?: string[]; machine?: string };
type Settings = ReturnType<typeof parseSettings>;

// macOS's own notification sound.
const SOUND = "NSUserNotificationDefaultSoundName";
const TICK = 5000;

const focused = () => (typeof document.hasFocus === "function" ? document.hasFocus() : true);

// Sheepy sends its own (src-tauri/src/notify.rs) when it runs from its app;
// otherwise (tauri dev) the plugin does. Machines' health alerts come this way too.
export async function toMac(n: Note) {
  const note = { id: n.id, title: n.title, body: n.body, sound: n.sound, address: n.address };
  if (await invoke<boolean>("notify_send", { note }).catch(() => false)) return;
  if (!(await isPermissionGranted()) && (await requestPermission()) !== "granted") {
    logWarn(`notify: ${n.kind} for ${n.address ?? "several"} not sent: notifications aren't allowed`).catch(() => {});
    return;
  }
  sendNotification({ title: n.title, body: n.body, ...(n.sound ? { sound: SOUND } : {}), extra: { address: n.address } });
}

// Each notification in Sheepy's log (what, for which session, where), so a missing one can be traced.
const told = (n: Note) => logInfo(`notify: ${n.kind} for ${n.address ?? "several"} to ${n.to === "mac" ? "the Mac" : "Sheepy"}`).catch(() => {});

/**
 * Notifications (docs/design/notifications.md; the rules are lib/notify.js):
 * the sessions that need the person, are done, or stopped, told on the Mac
 * when Sheepy is in the background and in the window when it's in front;
 * the dock's badge counts the sessions waiting on the person.
 */
export function useNotify({ terms, open, unread, onOpen, release }: {
  terms: any[]; open: string | null; unread: (t: any) => boolean; onOpen: (address: string) => void; release: string | null;
}) {
  const [settings, setSettingsState] = useState<Settings>(() => parseSettings(localStorage.getItem("notify.settings")));
  const setSettings = (s: Settings) => { localStorage.setItem("notify.settings", JSON.stringify(s)); setSettingsState(s); };
  const [muted, setMutedState] = useState<string[]>(() => { try { const m = JSON.parse(localStorage.getItem("notify.muted") ?? "[]"); return Array.isArray(m) ? m.filter((x) => typeof x === "string") : []; } catch { return []; } });
  const setMuted = (m: string[]) => { localStorage.setItem("notify.muted", JSON.stringify(m)); setMutedState(m); };
  const [notices, setNotices] = useState<Note[]>([]);
  const memo = useRef<any>(null);
  const started = useRef(Date.now());
  const [tick, setTick] = useState(0);
  // Waits (after done, a background command) end with no news: a look now and then.
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), TICK); return () => clearInterval(t); }, []);
  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener("focus", again);
    window.addEventListener("blur", again);
    return () => { window.removeEventListener("focus", again); window.removeEventListener("blur", again); };
  }, []);

  // What macOS allows Sheepy ("unsupported" when the plugin sends): looked at
  // when Sheepy starts and comes to the front, so turning them on in System
  // Settings shows here without a restart.
  const [permission, setPermission] = useState<string | null>(null);
  const [declined, setDeclined] = useState(() => localStorage.getItem("notify.offer") === "declined");
  const look = () => { invoke<string>("notify_status").then((s) => setPermission(s ?? null)).catch(() => {}); };
  useEffect(() => {
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, []);
  const offer = offerOf({ status: permission, settings, declined });
  const turnOn = () => {
    if (permission === "unasked") invoke<string>("notify_request").then((s) => setPermission(s ?? null)).catch(() => {});
    else invoke("notify_open_settings").catch(() => {});
  };
  const notNow = () => { localStorage.setItem("notify.offer", "declined"); setDeclined(true); };

  // What went to the Mac, so it can be taken back once stale: a question
  // answered, or a session the person has opened. A fold of several, once
  // each session it names is opened or gone (`about`: those still news); a
  // machine's sign-in, once none of its sessions waits on it.
  const sent = useRef<{ address: string; id: string; kind: string }[]>([]);
  const folds = useRef<{ id: string; about: string[]; kind: string; machine?: string }[]>([]);
  // What macOS still shows from before Sheepy started: judged on the looks
  // below once each one's session is known (lib/notify.js adoptShown).
  const shown = useRef<{ address: string | null; id: string }[]>([]);
  useEffect(() => {
    invoke<{ address: string | null; id: string }[]>("notify_delivered").then((s) => { shown.current = s ?? []; }).catch(() => {});
  }, []);
  const live = useRef({ unread, onOpen, terms });
  live.current = { unread, onOpen, terms };
  useEffect(() => {
    const now = Date.now();
    memo.current = prime(memo.current, terms, { now, started: started.current });
    const front = focused();
    const r = decide(memo.current, terms, { now, focused: front, open, settings, muted, unread: (t: any) => live.current.unread(t) });
    memo.current = r.memo;
    for (const n of r.out as Note[]) {
      told(n);
      if (n.to === "mac") {
        if (n.address) sent.current.push({ address: n.address, id: n.id, kind: n.kind });
        else if (n.about) folds.current.push({ id: n.id, about: n.about, kind: n.kind, machine: n.machine });
        toMac(n).then(() => setTimeout(look, 1000)).catch((e) => logWarn(`notify: ${n.kind} for ${n.address ?? "several"} failed: ${e}`).catch(() => {}));
        if (n.kind === "needs") getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
      } else {
        setNotices((x) => [...x.filter((y) => !(y.address === n.address && y.kind === n.kind && y.machine === n.machine)), n].slice(-3));
      }
    }
    // From before Sheepy started: the stale ones go now, the rest as the ones sent since.
    const before = adoptShown(shown.current, terms);
    shown.current = before.wait;
    sent.current.push(...before.keep);
    // On the Mac: taken back the same way.
    const stale = sent.current.filter((x) => x.kind === "needs" && !(front && x.address === open) && !terms.some((t) => t.address === x.address && stillAsks(t, x.id)));
    const seen = front && open && sent.current.some((x) => x.address === open) ? open : null;
    folds.current = folds.current.map((f) => ({
      ...f,
      about: (f.kind === "needs" ? stillSigningIn(f, terms, muted) : f.about.filter((a) => terms.some((t) => t.address === a))).filter((a: string) => !(front && a === open)),
    }));
    const over = folds.current.filter((f) => !f.about.length);
    if (stale.length || seen || over.length || before.stale.length) {
      sent.current = sent.current.filter((x) => !stale.includes(x) && x.address !== seen);
      folds.current = folds.current.filter((f) => f.about.length);
      const back = [...before.stale, ...stale.map(({ address, id }) => ({ address, id })), ...over.map(({ id }) => ({ address: null, id }))];
      invoke("notify_withdraw", { sent: back, session: seen }).catch(() => {});
    }
    // In the window: gone once the session is opened, or its question answered.
    setNotices((x) => {
      const keep = x.filter((n) => {
        if (front && n.address && n.address === open) return false;
        if (n.kind !== "needs") return true;
        if (!n.address) return stillSigningIn(n, terms, muted).length > 0;
        const t = terms.find((y) => y.address === n.address);
        return Boolean(t && stillAsks(t, n.id));
      });
      return keep.length === x.length ? x : keep;
    });
  }, [terms, open, settings, muted, tick]);

  // The dock's badge: the sessions waiting on the person.
  const waiting = waitingCount(terms, muted);
  useEffect(() => { getCurrentWindow().setBadgeCount(waiting > 0 ? waiting : undefined).catch(() => {}); }, [waiting]);

  // A click on one of Sheepy's own (Rust has brought the window up): that session.
  useEffect(() => {
    const off = listen<string | null>("sheepy:notification-open", (e) => {
      const a = e.payload;
      if (typeof a === "string" && live.current.terms.some((t) => t.address === a)) live.current.onOpen(a);
    });
    return () => { off.then((f) => f()).catch(() => {}); };
  }, []);

  // A click on the plugin's: Sheepy in front, at that session.
  useEffect(() => {
    const off = onAction((e: any) => {
      const w = getCurrentWindow();
      w.unminimize().catch(() => {});
      w.show().catch(() => {});
      w.setFocus().catch(() => {});
      const a = e?.notification?.extra?.address;
      if (typeof a === "string" && live.current.terms.some((t) => t.address === a)) live.current.onOpen(a);
    });
    return () => { Promise.resolve(off).then((l: any) => l?.unregister?.()).catch(() => {}); };
  }, []);

  // A new release, once per version, on the Mac when asked for (the update bar shows it either way).
  useEffect(() => {
    const n = releaseNote(release, { focused: focused(), settings, told: localStorage.getItem("notify.release") });
    if (!n) return;
    localStorage.setItem("notify.release", release!);
    toMac(n as Note).catch(() => {});
  }, [release, settings, tick]);

  // A session that ended without a close (the reconciler's notice): on the
  // Mac while Sheepy is in the background; the window shows the notice itself.
  const endedSent = useRef<Set<string>>(new Set());
  const ended = (n: any) => {
    const note = endedNote(n, { focused: focused(), settings }) as Note | null;
    if (!note) return;
    told(note);
    endedSent.current.add(note.id);
    toMac(note).catch((e) => logWarn(`notify: ended failed: ${e}`).catch(() => {}));
  };
  // That conversation runs again: its "ended" on the Mac is no longer so.
  const endedOver = (c: { machine?: string | null; agent_session_id: string }) => {
    const id = endedId(c);
    if (!endedSent.current.delete(id)) return;
    invoke("notify_withdraw", { sent: [{ address: null, id }], session: null }).catch(() => {});
  };
  const toggleMute = (t: any) => {
    const k = muteKey(t);
    if (!k) return;
    setMuted(muted.includes(k) ? muted.filter((x) => x !== k) : [...muted, k]);
  };
  // A notice gone by itself; one the person dismissed, whose question then isn't sent to the Mac on leaving Sheepy.
  const expire = (id: string) => setNotices((x) => x.filter((y) => y.id !== id));
  const dismiss = (id: string) => {
    const n = notices.find((x) => x.id === id);
    if (n) memo.current = dismissed(memo.current, n);
    expire(id);
  };
  return { offer, permission, turnOn, notNow, notices, dismiss, expire, settings, setSettings, muted, setMuted, toggleMute, ended, endedOver };
}

/** Asks the person to turn on Mac notifications: macOS's prompt, or System Settings when they're off. Stays until done or "Not now". */
export function NotifyOffer({ offer, onTurnOn, onNotNow }: { offer: string | null; onTurnOn: () => void; onNotNow: () => void }) {
  if (!offer) return null;
  return (
    <div className="banner notify offer" role="status">
      <span className="notify-text">
        <strong>Turn on notifications</strong>
        <span className="notify-body">{offer === "settings" ? "They're off for Sheepy in System Settings, so nothing reaches your Mac." : "Get a Mac notification when an agent needs you."}</span>
      </span>
      <button onClick={onTurnOn}>{offer === "settings" ? "Open Settings" : "Turn on"}</button>
      <button className="link" onClick={onNotNow}>Not now</button>
    </div>
  );
}

/** How long a notice in the window stays: long enough to read, not so long they pile up. */
export const NOTICE_FOR = 8000;

/** The notices in the window: a session that needs you, is done, or stopped, with a way to it. Each goes by itself after a few seconds (`onExpire`), unless the pointer is on it. */
export function NotifyNotices({ notices, onOpen, onDismiss, onExpire }: { notices: Note[]; onOpen: (address: string) => void; onDismiss: (id: string) => void; onExpire: (id: string) => void }) {
  return <>{notices.map((n) => <Notice key={n.id} n={n} onOpen={onOpen} onDismiss={onDismiss} onExpire={onExpire} />)}</>;
}

function Notice({ n, onOpen, onDismiss, onExpire }: { n: Note; onOpen: (address: string) => void; onDismiss: (id: string) => void; onExpire: (id: string) => void }) {
  const [held, setHeld] = useState(false);
  const gone = useRef(onExpire);
  gone.current = onExpire;
  useEffect(() => {
    if (held) return;
    const t = setTimeout(() => gone.current(n.id), NOTICE_FOR);
    return () => clearTimeout(t);
  }, [held, n.id]);
  return (
    <div className={`banner notify ${n.kind}`} role="status" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
      <span className="notify-text"><strong>{n.title}</strong>{n.body && <span className="notify-body">{n.body}</span>}</span>
      {n.address && <button onClick={() => { onOpen(n.address!); onDismiss(n.id); }}>Open</button>}
      <button className="link" aria-label={`Dismiss: ${n.title}`} onClick={() => onDismiss(n.id)}>Dismiss</button>
    </div>
  );
}

const HOWS: [string, string][] = [["both", "Mac and Sheepy"], ["app", "Sheepy only"], ["off", "Off"]];
const ROWS: { kind: keyof typeof DEFAULTS; name: string; help: string; hows: [string, string][] }[] = [
  { kind: "needs", name: "Needs you", help: "A question, or an OK it waits on", hows: HOWS },
  { kind: "done", name: "Done", help: "Work of 30 s or more, finished", hows: HOWS },
  { kind: "stopped", name: "Stopped", help: "A turn failed", hows: HOWS },
  { kind: "ended", name: "Ended", help: "A session ended without a close: Sheepy no longer runs it", hows: HOWS.slice(0, 2) },
  { kind: "release", name: "New release", help: "A new Sheepy is ready", hows: HOWS.slice(0, 2) },
];
const WAIT_LABEL: Record<number, string> = { 0: "At once", 30000: "30 s", 60000: "1 min", 300000: "5 min" };

/** Buttons for one choice of a few, as the view menu has. */
function Seg({ label, value, options, onChange }: { label: string; value: any; options: [any, string][]; onChange: (v: any) => void }) {
  return (
    <div className="seg small" role="group" aria-label={label}>
      {options.map(([v, l]) => <button key={String(v)} className={v === value ? "on" : ""} aria-pressed={v === value} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
}

/** ⌘K → Notifications…: where each signal reaches you, its sound, and the sessions muted. */
export function NotificationSettings({ settings, onChange, muted, onUnmute, terms, onClose, permission = null, onTurnOn = () => {} }: {
  settings: Settings; onChange: (s: Settings) => void; muted: string[]; onUnmute: (key: string) => void; terms: any[]; onClose: () => void;
  permission?: string | null; onTurnOn?: () => void;
}) {
  useReturnFocus(true);
  const set = (kind: string, change: any) => onChange({ ...settings, [kind]: { ...(settings as any)[kind], ...change } });
  const names = useMemo(() => Object.fromEntries(terms.map((t) => [muteKey(t), sessionTitle(t)])), [terms]);
  const paletteHint = useShortcutHint("palette"); // the person can move ⌘K
  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="palette notify-settings" role="dialog" aria-modal="true" aria-label="Notifications">
        <div className="palette-title">Notifications</div>
        {(permission === "off" || permission === "unasked") && (
          <div className="notify-allow" role="status">
            <span>{permission === "off" ? "Mac notifications are off for Sheepy in System Settings." : "Sheepy hasn't asked to send Mac notifications yet."}</span>
            <button onClick={onTurnOn}>{permission === "off" ? "Open Settings" : "Turn on"}</button>
          </div>
        )}
        <div className="notify-list">
          {ROWS.map((r) => {
            const s = (settings as any)[r.kind];
            const mac = s.how === "both";
            return (
              <div key={r.kind} className={`notify-row ${s.how === "off" ? "off" : ""}`}>
                <div className="notify-what">
                  <span className="notify-name">{r.name}</span>
                  <span className="notify-help">{r.help}</span>
                </div>
                <div className="notify-how">
                  <Seg label={`${r.name}: where`} value={s.how} options={r.hows} onChange={(how) => set(r.kind, { how })} />
                  <button className={`notify-bell ${s.sound && mac ? "on" : ""}`} aria-label={`${r.name}: sound`} aria-pressed={s.sound && mac} disabled={!mac}
                    title={mac ? (s.sound ? "Sound on" : "Sound off") : "Sounds play with Mac notifications"}
                    onClick={() => set(r.kind, { sound: !s.sound })}>
                    {s.sound && mac ? <BellIcon /> : <BellOffIcon />}
                  </button>
                </div>
                {r.kind === "done" && s.how !== "off" && (
                  <div className="notify-wait">
                    <span>Wait after done</span>
                    <Seg label="Done: wait after done" value={s.wait} options={WAITS.map((w) => [w, WAIT_LABEL[w]])} onChange={(wait) => set("done", { wait })} />
                  </div>
                )}
              </div>
            );
          })}
          {muted.length > 0 && (
            <div className="notify-row">
              <div className="notify-what">
                <span className="notify-name">Muted</span>
                <span className="notify-help">Mute the open one from Show commands{paletteHint}</span>
              </div>
              <div className="notify-muted">
                {muted.map((k) => (
                  <span key={k} className="notify-chip">{names[k] ?? "A closed session"}
                    <button aria-label={`Unmute ${names[k] ?? "a closed session"}`} title="Unmute" onClick={() => onUnmute(k)}><CloseIcon size={10} /></button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="notify-foot">
          <span>Nothing is sent for the session you're looking at.</span>
          <span className="form-actions"><button className="primary" autoFocus onClick={onClose}>Done</button></span>
        </div>
      </div>
    </div>
  );
}
