import { useState } from "react";
import { core } from "../lib/core";

// For a machine herdr-core marked as needing a login: once the person's
// credentials work again, one click reconnects it (herdr-core doesn't try
// again by itself). What happened is said next to the button.
export function Reconnect({ machine, onConnected }: { machine: string; onConnected?: () => void }) {
  const [state, setState] = useState<{ busy: boolean; note: string | null; failed: boolean }>({ busy: false, note: null, failed: false });
  const go = async () => {
    setState({ busy: true, note: null, failed: false });
    try {
      const said = await core.machineLogin(machine);
      setState({ busy: false, note: said, failed: false });
      onConnected?.();
    } catch (e) {
      setState({ busy: false, note: String(e), failed: true });
    }
  };
  return (
    <span className="reconnect">
      <button className="link" disabled={state.busy} onClick={go}>{state.busy ? "Reconnecting…" : "Reconnect"}</button>
      {state.note && <span className={`reconnect-note ${state.failed ? "failed" : ""}`}>{state.note}</span>}
    </span>
  );
}
