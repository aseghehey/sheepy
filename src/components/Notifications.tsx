import { useEffect, useMemo, useRef, useState } from "react";
import { sendNotification, isPermissionGranted, requestPermission, onAction } from "@tauri-apps/plugin-notification";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { decide, prime, parseSettings, waitingCount, muteKey, releaseNote, asksOf, STARTUP, WAITS, DEFAULTS } from "../lib/notify.js";
import { sessionTitle } from "../lib/sessions.js";
import { useReturnFocus } from "./focus";

type Note = { kind: string; to: string; address: string | null; title: string; body: string; sound: boolean; id: string };
type Settings = ReturnType<typeof parseSettings>;

// macOS's own notification sound.
const SOUND = "NSUserNotificationDefaultSoundName";
const TICK = 5000;

const focused = () => (typeof document.hasFocus === "function" ? document.hasFocus() : true);

async function toMac(n: Note) {
  if (!(await isPermissionGranted()) && (await requestPermission()) !== "granted") return;
  sendNotification({ title: n.title, body: n.body, ...(n.sound ? { sound: SOUND } : {}), extra: { address: n.address } });
}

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

  const live = useRef({ unread, onOpen, terms });
  live.current = { unread, onOpen, terms };
  useEffect(() => {
    const now = Date.now();
    memo.current = prime(memo.current, terms, { fresh: now - started.current < STARTUP });
    const front = focused();
    const r = decide(memo.current, terms, { now, focused: front, open, settings, muted, unread: (t: any) => live.current.unread(t) });
    memo.current = r.memo;
    for (const n of r.out as Note[]) {
      if (n.to === "mac") {
        toMac(n).catch(() => {});
        if (n.kind === "needs") getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
      } else {
        setNotices((x) => [...x.filter((y) => !(y.address === n.address && y.kind === n.kind)), n].slice(-3));
      }
    }
    // In the window: gone once the session is opened, or its question answered.
    setNotices((x) => {
      const keep = x.filter((n) => {
        if (front && n.address === open) return false;
        if (n.kind !== "needs") return true;
        const t = terms.find((y) => y.address === n.address);
        return Boolean(t && asksOf(t).some((q: any) => q.id === n.id));
      });
      return keep.length === x.length ? x : keep;
    });
  }, [terms, open, settings, muted, tick]);

  // The dock's badge: the sessions waiting on the person.
  const waiting = waitingCount(terms, muted);
  useEffect(() => { getCurrentWindow().setBadgeCount(waiting > 0 ? waiting : undefined).catch(() => {}); }, [waiting]);

  // A click on a notification: Sheepy in front, at that session.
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

  const toggleMute = (t: any) => {
    const k = muteKey(t);
    if (!k) return;
    setMuted(muted.includes(k) ? muted.filter((x) => x !== k) : [...muted, k]);
  };
  return { notices, dismiss: (id: string) => setNotices((x) => x.filter((n) => n.id !== id)), settings, setSettings, muted, setMuted, toggleMute };
}

/** The notices in the window: a session that needs you, is done, or stopped, with a way to it. */
export function NotifyNotices({ notices, onOpen, onDismiss }: { notices: Note[]; onOpen: (address: string) => void; onDismiss: (id: string) => void }) {
  return (
    <>
      {notices.map((n) => (
        <div key={n.id} className={`banner notify ${n.kind}`} role="status">
          <span className="notify-text"><strong>{n.title}</strong>{n.body && <span className="notify-body">{n.body}</span>}</span>
          {n.address && <button onClick={() => { onOpen(n.address!); onDismiss(n.id); }}>Open</button>}
          <button className="link" aria-label={`Dismiss: ${n.title}`} onClick={() => onDismiss(n.id)}>Dismiss</button>
        </div>
      ))}
    </>
  );
}

const ROWS: { kind: keyof typeof DEFAULTS; name: string; help: string; hows: [string, string][] }[] = [
  { kind: "needs", name: "Needs you", help: "An agent asks something, or waits on your OK", hows: [["both", "On the Mac and in Sheepy"], ["app", "In Sheepy only"], ["off", "Off"]] },
  { kind: "done", name: "Done", help: "An agent finished work that took 30 seconds or more", hows: [["both", "On the Mac and in Sheepy"], ["app", "In Sheepy only"], ["off", "Off"]] },
  { kind: "stopped", name: "Stopped", help: "An agent's turn failed", hows: [["both", "On the Mac and in Sheepy"], ["app", "In Sheepy only"], ["off", "Off"]] },
  { kind: "release", name: "New release", help: "A new Sheepy is ready to install", hows: [["both", "On the Mac and in Sheepy"], ["app", "In Sheepy only (the update bar)"]] },
];
const WAIT_LABEL: Record<number, string> = { 0: "Right away", 30000: "After 30 seconds", 60000: "After 1 minute", 300000: "After 5 minutes" };

/** ⌘K → Notifications…: how each signal reaches you, its sound, and the sessions muted. */
export function NotificationSettings({ settings, onChange, muted, onUnmute, terms, onClose }: {
  settings: Settings; onChange: (s: Settings) => void; muted: string[]; onUnmute: (key: string) => void; terms: any[]; onClose: () => void;
}) {
  useReturnFocus(true);
  const set = (kind: string, change: any) => onChange({ ...settings, [kind]: { ...(settings as any)[kind], ...change } });
  const names = useMemo(() => Object.fromEntries(terms.map((t) => [muteKey(t), sessionTitle(t) || t.address])), [terms]);
  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}>
      <div className="palette agent-settings notify-settings" role="dialog" aria-modal="true" aria-label="Notifications">
        <div className="palette-title">Notifications</div>
        <div className="settings-list">
          {ROWS.map((r) => {
            const s = (settings as any)[r.kind];
            return (
              <div key={r.kind} className="settings-row notify-row">
                <span className="settings-name">{r.name}<span className="settings-help">{r.help}</span></span>
                <span className="notify-controls">
                  <span className="select"><select aria-label={`${r.name}: how`} value={s.how} onChange={(e) => set(r.kind, { how: e.target.value })}>
                    {r.hows.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select></span>
                  {r.kind === "done" && (
                    <span className="select"><select aria-label="Done: wait after done" value={s.wait} disabled={s.how === "off"} onChange={(e) => set("done", { wait: Number(e.target.value) })}>
                      {WAITS.map((w) => <option key={w} value={w}>{WAIT_LABEL[w]}</option>)}
                    </select></span>
                  )}
                  <label className="notify-sound"><input type="checkbox" aria-label={`${r.name}: sound`} checked={s.sound} disabled={s.how !== "both"}
                    onChange={(e) => set(r.kind, { sound: e.target.checked })} /> Sound</label>
                </span>
              </div>
            );
          })}
          {muted.length > 0 && (
            <div className="settings-row notify-row">
              <span className="settings-name">Muted sessions<span className="settings-help">Mute or unmute one from ⌘K while it's open</span></span>
              <span className="notify-muted">
                {muted.map((k) => (
                  <span key={k} className="notify-mute">{names[k] ?? "A closed session"} <button className="link" onClick={() => onUnmute(k)}>Unmute</button></span>
                ))}
              </span>
            </div>
          )}
        </div>
        <div className="palette-foot">Nothing is sent for the session you're looking at. Sounds play with Mac notifications. macOS's own settings for Sheepy (and Focus) still apply.</div>
        <div className="form-actions"><button className="primary" autoFocus onClick={onClose}>Done</button></div>
      </div>
    </div>
  );
}
