// The window's side of Sheepy's Rust commands (src-tauri/src/lib.rs).
import { DEFAULT_AGENT } from "./agents.js";
import type { AgentId } from "./agents.js";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { loopsOf } from "./reconciler.js";
import { holderOf } from "./errors.js";

export interface Foreground { argv?: string[]; cwd?: string; name?: string; pid?: number }
export interface Terminal {
  address: string;
  state: string;
  title?: string | null;
  cwd?: string;
  turn?: number;
  agent?: string | null;
  foreground?: Foreground | null;
  labels?: Record<string, string>;
  status?: { app?: string; state?: string; msg?: string } | string | null;
  status_ms?: number;
  records?: Record<string, { app?: string; state?: string; title?: string }>;
  parent?: string | null;
}
export interface Machine { name: string; state: string; host?: string; target?: string; version?: string }
export interface Facts { terminals: Terminal[]; machines?: { name: string; state: string }[]; seq?: number }

export interface LogLine { at: number; line: string }
export interface LogEvent {
  id: string;
  lines?: LogLine[];
  from?: number;
  to?: number;
  first?: boolean;
  reset?: boolean;
  truncated?: boolean;
  error?: string;
}
export interface SubAgent { id: string; file: string; size: number; mtime: number; meta: Record<string, unknown> }

/** A file read for the viewer: no text when it hasn't changed since `known`; `data` (base64) for an image's bytes. */
export interface FileRead { path: string; size: number; mtime: number; text: string | null; data: string | null }

export const machineOf = (address: string): string | null => (address.includes("/") ? address.split("/")[0] : null);

/**
 * A session moved, resumed or forked on `machine` (null: this computer):
 * the window is told ("sheepy:moved"), so what discovery found there is
 * looked at again at once, and `ended`, the process of the copy the move
 * ended, if any, is no session outside Sheepy meanwhile (App.tsx). Its
 * new address, as the command gave it.
 */
function moved(machine: string | null, ended: number | null, address: string) {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("sheepy:moved", { detail: { machine, ended } }));
  return address;
}

/** A model an agent offers: its efforts, and the one it starts with. */
export interface AgentModel { slug: string; name: string; efforts: string[]; effort: string | null; resolved?: string | null }

export const core = {
  terminals: () => invoke<Facts>("terminals"),
  terminal: (address: string) => invoke<Terminal>("terminal", { address }),
  send: (address: string, text: string, force = false) => invoke<void>("send", { address, text, force }),
  keys: (address: string, keys: string[]) => invoke<void>("keys", { address, keys }),
  interrupt: (address: string) => invoke<string>("interrupt", { address }),
  screen: (address: string, lines = 60) => invoke<string>("screen", { address, lines }),
  asks: (machine: string | null, session: string) => invoke<{ tool: string; input: any }[]>("asks", { machine, session }),
  locate: (address: string, pid: number) => invoke<string | null>("locate", { address, pid }),
  subagents: (machine: string | null, file: string) => invoke<SubAgent[]>("subagents", { machine, file }),
  page: (machine: string | null, file: string, from: number, to: number) =>
    invoke<{ lines: LogLine[]; from: number; to: number }>("page", { machine, file, from, to }),
  logLineOf: (machine: string | null, file: string, uuid: string) => invoke<number | null>("log_line_of", { machine, file, uuid }),
  search: (machine: string | null, args: string[]) => invoke<any>("search", { machine, args }),
  follow: (id: string, machine: string | null, file: string, plain = false) => invoke<void>("follow", { id, machine, file, plain }),
  unfollow: (id: string) => invoke<void>("unfollow", { id }),
  machines: () => invoke<{ machines: Machine[] }>("machines"),
  setupStatus: () => invoke<any>("setup_status"),
  setupInstall: (item: "herdr-core" | "encontra", machine: string | null) => invoke<string>("setup_install", { item, machine }),
  agentSettingsRead: (machine: string | null, agent: AgentId) =>
    invoke<{ path: string; text: string; exists: boolean }>("agent_settings_read", { machine, agent }),
  readFile: (machine: string | null, path: string, known: { size: number; mtime: number } | null = null, binary = false) =>
    invoke<FileRead>("read_file", { machine, path, known, binary }),
  // A file the agent named by a relative path, looked for in `places` (the
  // folders it worked in) on its machine: the full paths of the files found.
  findWritten: (machine: string | null, places: string[], written: string) =>
    invoke<string[]>("find_written", { machine, places, written }),
  // Whether the files the links in an agent's message name are there (full
  // paths where they are, relative ones in `places`): for each path checked,
  // the files it is (none: not there); one not checked is left out.
  locateFiles: (machine: string | null, places: string[], paths: string[]) =>
    invoke<Record<string, string[]>>("locate_files", { machine, places, paths }),
  // Comments on a file in the viewer (src-tauri/src/comments.rs): lines
  // appended to ~/.sheepy/comments/<name> on the file's machine; its full path.
  commentsAppend: (machine: string | null, name: string, records: Record<string, unknown>[]) =>
    invoke<string>("comments_append", { machine, name, records }),
  userName: () => invoke<string | null>("user_name"),
  agentSettingsWrite: (machine: string | null, agent: AgentId, text: string) =>
    invoke<string>("agent_settings_write", { machine, agent, text }),
  updateCheck: () => invoke<{ current: string; latest: string | null; newer: boolean; notes?: string | null }>("update_check"),
  updateInstall: () => invoke<void>("update_install"),
  prewarm: (machine: string | null) => invoke<string[]>("prewarm", { machine }),
  ensureEncontra: (machine: string | null) => invoke<string | null>("ensure_encontra", { machine }),
  // The models an agent offers there, asked of its program (feature "asksForModels"),
  // with its version's stamp; given the stamp of the list kept, only `same` while
  // that's still its version's. Asked through lib/offers.ts modelsFor, never directly.
  agentModels: (machine: string | null, agent: AgentId, stamp: string | null = null) =>
    invoke<{ models?: AgentModel[]; default?: string | null; stamp?: string | null; same?: boolean }>("agent_models", { machine, agent, stamp }),
  discover: (machine: string | null) => invoke<{ sessions: any[]; note?: string }>("discover", { machine }),
  // `clear`, and a refusal by a helper nothing shows, as for `resume`: the
  // window offers to end that helper and move it (`take`: what to move).
  takeOver: (machine: string | null, pid: number, agent: string, session: string, cwd: string, title: string | null, clear?: string) =>
    invoke<string>("take_over", { machine, pid, agent, session, cwd, title, ...(clear ? { clear } : {}) })
      .then((a) => moved(machine, pid, a), (e) => {
        if (holderOf(e)) window.dispatchEvent(new CustomEvent("sheepy:held", { detail: { machine, project: cwd, session, title, agent, error: String(e), take: { pid } } }));
        throw e;
      }),
  endOutside: (machine: string | null, pid: number, agent: string, session: string) =>
    invoke<string>("end_outside", { machine, pid, agent, session }),
  machineLogin: (machine: string) => invoke<string>("machine_login", { machine }),
  machineAdd: (target: string, name?: string) => invoke<unknown>("machine_add", { target, name: name ?? null }),
  // The conversations an agent keeps a list of itself (feature "keepsSavedList"); the rest are encontra's to find.
  savedSessions: (machine: string | null, agent: AgentId) => invoke<{ sessions: any[] }>("saved_sessions", { machine, agent }),
  // `agent`: the conversation's (an id in agents.json); Sheepy says it can't for any other.
  // `clear`: the key of a helper that holds the conversation though nothing
  // shows it (errors.js `holderOf`), to end before resuming.
  // Refused because a helper nothing shows holds it, wherever the resume
  // came from: the window is told ("sheepy:held"), and offers to end that
  // helper and go on (App.tsx).
  resume: (machine: string | null, project: string, session: string, title?: string, agent?: string, clear?: string) =>
    invoke<string>("resume", { machine, project, session, title: title ?? null, agent: agent ?? null, ...(clear ? { clear } : {}) })
      .then((a) => moved(machine, null, a), (e) => {
        if (holderOf(e)) window.dispatchEvent(new CustomEvent("sheepy:held", { detail: { machine, project, session, title, agent, error: String(e) } }));
        throw e;
      }),
  models: (machine: string | null, pids: number[]) =>
    invoke<{ pid: number; model: string | null; effort: string | null; at: string | null }[]>("models", { machine, pids }),
  machineStats: (machine: string | null) => invoke<string>("machine_stats", { machine }),
  setGroup: (address: string, group: string) => invoke<void>("set_group", { address, group }),
  newSession: (machine: string | null, folder: string | null, group: string | null, model: string | null = null, effort: string | null = null, create = false, agent: AgentId = DEFAULT_AGENT, structured: boolean | null = null, title: string | null = null) =>
    invoke<string>("new_session", { machine, folder, group, model, effort, create, agent, structured, title }),
  // Sessions run through the agent's own protocol (src-tauri/src/agentd.rs).
  agentCommand: (machine: string | null, key: string, command: Record<string, unknown>) => invoke<void>("agent_command", { machine, key, command }),
  saveImage: (machine: string | null, ext: string, data: string) => invoke<string>("save_image", { machine, ext, data }),
  agentStates: (machine: string | null) => invoke<any[]>("agent_states", { machine }),
  agentEvents: (machine: string | null, key: string) => invoke<string>("agent_events", { machine, key }),
  agentClean: (machine: string | null, running: string[]) => invoke<string[]>("agent_clean", { machine, running }),
  agentRestart: (address: string, key: string, agent: string, session: string, cwd: string, title: string | null, group: string | null) =>
    invoke<string>("agent_restart", { address, key, agent, session, cwd, title, group }),
  agentToTerminal: (address: string, key: string, agent: string, session: string, cwd: string, title: string | null, group: string | null) =>
    invoke<string>("agent_to_terminal", { address, key, agent, session, cwd, title, group }).then((a) => moved(machineOf(address), null, a)),
  agentFromTerminal: (address: string, pid: number, agent: string, session: string, cwd: string, title: string | null, group: string | null) =>
    invoke<string>("agent_from_terminal", { address, pid, agent, session, cwd, title, group }).then((a) => moved(machineOf(address), pid, a)),
  listDirs: (machine: string | null, folder: string) =>
    invoke<{ state: "dir" | "missing" | "file" | "denied"; path: string; dirs: string[] }>("list_dirs", { machine, folder }),
  sshHosts: () => invoke<string[]>("ssh_hosts"),
  closeSession: (address: string) => invoke<void>("close_session", { address }),
  // Who runs the session loops on this Sheepy's folder, and whether that
  // one acts (src-tauri/src/sessions/watch.rs `loops`; lib/reconciler.js
  // loopsOf, windowRole); null: not known.
  sessionsActing: () => invoke<unknown>("sessions_acting").then(loopsOf),
  // The reconciler as the window shows it (src/lib/reconciler.js).
  sessionsState: () => invoke<any>("sessions_state"),
  // Each session's record and state, kept in SQLite (src-tauri/src/store.rs).
  storeSessions: () => invoke<any[]>("store_sessions"),
  storeApply: (changes: { record: any; from: string | null }[]) => invoke<void>("store_apply", { changes }),
  storeEvents: (session: string | null = null, limit: number | null = null) => invoke<any[]>("store_events", { session, limit }),
  // The id of the herdr-core process keeping a machine's terminals; new when it restarts.
  herdrHolder: (machine: string | null) => invoke<string | null>("herdr_holder", { machine }),
  restartSession: (address: string, log: string, model: string | null = null, effort: string | null = null) =>
    invoke<string>("restart_session", { address, log, model, effort }),
  // A new session with this one's conversation so far (src-tauri/src/lib.rs: fork_session).
  // `at`: from a point in the conversation (Transcript.forkPoint), else all of it.
  forkSession: (address: string, log: string, title: string, at: string | null = null) =>
    invoke<string>("fork_session", { address, log, title, at }).then((a) => moved(machineOf(address), null, a)),
  // Which sessions are forks of which (src-tauri/src/store.rs).
  storeForks: () => invoke<any[]>("store_forks"),
  storeTimings: () => invoke<{ kind: string; machine: string | null; count: number; failed: number; p50: number; p90: number; max: number; last: number; steps: [string, number][] }[]>("store_timings"),
  storeFork: (fork: { session: string; machine: string | null; parent: string; at: string | null; agent: string | null; cwd: string | null; title: string | null }) =>
    invoke<void>("store_fork", { fork }),
  logDir: () => invoke<string>("log_dir"),
  // Notifications through macOS's own notification center (src-tauri/src/notify.rs):
  // whether one was sent (false where there's no center: the window uses the plugin),
  // what macOS allows, asking for it, its settings, what it still shows, and taking back.
  notifySend: (note: { id: string; title: string; body: string; sound: boolean; address: string | null }) =>
    invoke<boolean>("notify_send", { note }),
  notifyStatus: () => invoke<string>("notify_status"),
  notifyRequest: () => invoke<string>("notify_request"),
  notifyOpenSettings: () => invoke<void>("notify_open_settings"),
  notifyDelivered: () => invoke<{ address: string | null; id: string }[]>("notify_delivered"),
  notifyWithdraw: (sent: { address: string | null; id: string }[], session: string | null) =>
    invoke<void>("notify_withdraw", { sent, session }),
  // Development only: the window drawn to a PNG, saved where the snapshot was asked for (main.tsx).
  saveSnapshot: (data: string) => invoke<void>("save_snapshot", { data }),
  // A development build runs under its dev server, which quitting stops: a
  // new copy would have nothing to load. It reloads its window instead.
  restart: () => (import.meta.env.DEV ? Promise.resolve(window.location.reload()) : invoke<void>("restart")),
  refreshNow: () => invoke<void>("refresh_now"),
  newerInstalled: () => invoke<boolean>("newer_installed"),
  onTerminals: (fn: (f: Facts) => void): Promise<UnlistenFn> => listen<Facts>("terminals", (e) => fn(e.payload)),
  onLog: (fn: (e: LogEvent) => void): Promise<UnlistenFn> => listen<LogEvent>("log", (e) => fn(e.payload)),
  // A session's own terminal screen (src-tauri/src/pty.rs).
  terminalOpen: (id: string, address: string, cols: number, rows: number) => invoke<void>("terminal_open", { id, address, cols, rows }),
  terminalInput: (id: string, data: string) => invoke<void>("terminal_input", { id, data }),
  terminalResize: (id: string, cols: number, rows: number) => invoke<void>("terminal_resize", { id, cols, rows }),
  terminalClose: (id: string) => invoke<void>("terminal_close", { id }),
  // A shell in the bottom panel: here (machine null) or ssh to a machine.
  shellOpen: (id: string, machine: string | null, cwd: string | null, cols: number, rows: number) => invoke<void>("shell_open", { id, machine, cwd, cols, rows }),
  // An end comes with its exit code, the signal that ended it, herdr-core's last note (never the agent's screen), and whether Sheepy ended it.
  onPty: (fn: (e: { id: string; data?: string; exit?: boolean; code?: number | null; signal?: string | null; said?: string; closed?: boolean }) => void): Promise<UnlistenFn> =>
    listen<any>("pty", (e) => fn(e.payload)),
};
