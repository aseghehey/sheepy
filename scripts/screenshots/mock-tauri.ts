// Tauri stood in for the screenshots: commands answer from `handlers`, and
// events go to whoever listens, as in ui-test/tauri.ts. The plugins' and
// the window's calls do nothing.
type Handler = (args: any) => any;
export const handlers: Record<string, Handler> = {};
const listeners = new Map<string, Set<(e: { payload: any }) => void>>();

export async function invoke(cmd: string, args?: any) {
  if ((globalThis as any).DEBUG_SHOTS) console.log("invoke", cmd, JSON.stringify(args ?? {}).slice(0, 200));
  const h = handlers[cmd];
  return h ? h(args ?? {}) : null;
}
export async function listen(name: string, fn: (e: { payload: any }) => void) {
  if (!listeners.has(name)) listeners.set(name, new Set());
  listeners.get(name)!.add(fn);
  return () => listeners.get(name)?.delete(fn);
}
export function emit(name: string, payload: any) {
  for (const fn of listeners.get(name) ?? []) fn({ payload });
}

// @tauri-apps/plugin-log, plugin-opener, plugin-notification
export const error = async (..._: any[]) => {};
export const warn = error, info = error, debug = error;
export const openUrl = error, revealItemInDir = error;
export const isPermissionGranted = async () => false;
export const requestPermission = async () => "denied";
export const sendNotification = () => {};
export const onAction = async (_: any) => ({ unregister: error });

// @tauri-apps/api/window: the window's own calls (the dock's badge, a
// bounce, focus), each answered at once with nothing.
export const UserAttentionType = { Critical: 1, Informational: 2 };
export const getCurrentWindow = () => new Proxy({}, { get: () => error });
