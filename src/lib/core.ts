// The window's side of Sheepy's Rust commands (src-tauri/src/lib.rs).
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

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

export const machineOf = (address: string): string | null => (address.includes("/") ? address.split("/")[0] : null);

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
  search: (machine: string | null, args: string[]) => invoke<any>("search", { machine, args }),
  follow: (id: string, machine: string | null, file: string, plain = false) => invoke<void>("follow", { id, machine, file, plain }),
  unfollow: (id: string) => invoke<void>("unfollow", { id }),
  machines: () => invoke<{ machines: Machine[] }>("machines"),
  setupStatus: () => invoke<any>("setup_status"),
  setupInstall: (item: "herdr-core" | "encontra", machine: string | null) => invoke<string>("setup_install", { item, machine }),
  agentSettingsRead: (machine: string | null, agent: "claude" | "codex") =>
    invoke<{ path: string; text: string; exists: boolean }>("agent_settings_read", { machine, agent }),
  agentSettingsWrite: (machine: string | null, agent: "claude" | "codex", text: string) =>
    invoke<string>("agent_settings_write", { machine, agent, text }),
  updateCheck: () => invoke<{ current: string; latest: string | null; newer: boolean; notes?: string | null }>("update_check"),
  updateInstall: () => invoke<void>("update_install"),
  prewarm: (machine: string | null) => invoke<string[]>("prewarm", { machine }),
  ensureEncontra: (machine: string | null) => invoke<string | null>("ensure_encontra", { machine }),
  codexModels: (machine: string | null) =>
    invoke<{ models: { slug: string; name: string; efforts: string[]; effort: string | null }[]; default?: string | null }>("codex_models", { machine }),
  discover: (machine: string | null) => invoke<{ sessions: any[]; note?: string }>("discover", { machine }),
  takeOver: (machine: string | null, pid: number, agent: string, session: string, cwd: string, title: string | null) =>
    invoke<string>("take_over", { machine, pid, agent, session, cwd, title }),
  endOutside: (machine: string | null, pid: number, agent: string) => invoke<string>("end_outside", { machine, pid, agent }),
  machineLogin: (machine: string) => invoke<string>("machine_login", { machine }),
  machineAdd: (target: string, name?: string) => invoke<unknown>("machine_add", { target, name: name ?? null }),
  codexTasks: (machine: string | null) => invoke<{ sessions: any[] }>("codex_tasks", { machine }),
  resume: (machine: string | null, project: string, session: string, title?: string, agent?: "claude" | "codex") =>
    invoke<string>("resume", { machine, project, session, title: title ?? null, agent: agent ?? null }),
  models: (machine: string | null, pids: number[]) =>
    invoke<{ pid: number; model: string | null; effort: string | null; at: string | null }[]>("models", { machine, pids }),
  machineStats: (machine: string | null) => invoke<string>("machine_stats", { machine }),
  setGroup: (address: string, group: string) => invoke<void>("set_group", { address, group }),
  newSession: (machine: string | null, folder: string | null, group: string | null, model: string | null = null, effort: string | null = null, create = false, agent: "claude" | "codex" = "claude", structured: boolean | null = null) =>
    invoke<string>("new_session", { machine, folder, group, model, effort, create, agent, structured }),
  // Sessions run through the agent's own protocol (src-tauri/src/agentd.rs).
  agentCommand: (machine: string | null, key: string, command: Record<string, unknown>) => invoke<void>("agent_command", { machine, key, command }),
  agentStates: (machine: string | null) => invoke<any[]>("agent_states", { machine }),
  agentEvents: (machine: string | null, key: string) => invoke<string>("agent_events", { machine, key }),
  agentClean: (machine: string | null, running: string[]) => invoke<string[]>("agent_clean", { machine, running }),
  agentRestart: (address: string, key: string, agent: string, session: string, cwd: string, title: string | null, group: string | null) =>
    invoke<string>("agent_restart", { address, key, agent, session, cwd, title, group }),
  agentToTerminal: (address: string, key: string, agent: string, session: string, cwd: string, title: string | null, group: string | null) =>
    invoke<string>("agent_to_terminal", { address, key, agent, session, cwd, title, group }),
  agentFromTerminal: (address: string, pid: number, agent: string, session: string, cwd: string, title: string | null, group: string | null) =>
    invoke<string>("agent_from_terminal", { address, pid, agent, session, cwd, title, group }),
  listDirs: (machine: string | null, folder: string) =>
    invoke<{ state: "dir" | "missing" | "file" | "denied"; path: string; dirs: string[] }>("list_dirs", { machine, folder }),
  sshHosts: () => invoke<string[]>("ssh_hosts"),
  closeSession: (address: string) => invoke<void>("close_session", { address }),
  // Each session's record and state, kept in SQLite (src-tauri/src/store.rs).
  storeSessions: () => invoke<any[]>("store_sessions"),
  storeApply: (changes: { record: any; from: string | null }[]) => invoke<void>("store_apply", { changes }),
  storeEvents: (session: string | null = null, limit: number | null = null) => invoke<any[]>("store_events", { session, limit }),
  // The id of the herdr-core process keeping a machine's terminals; new when it restarts.
  herdrHolder: (machine: string | null) => invoke<string | null>("herdr_holder", { machine }),
  restartSession: (address: string, log: string, model: string | null = null, effort: string | null = null) =>
    invoke<string>("restart_session", { address, log, model, effort }),
  logDir: () => invoke<string>("log_dir"),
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
  onPty: (fn: (e: { id: string; data?: string; exit?: boolean }) => void): Promise<UnlistenFn> => listen<any>("pty", (e) => fn(e.payload)),
};
