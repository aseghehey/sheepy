import { useRef } from "react";
import { useLayer } from "./layers";

export interface ConfirmRequest {
  title: string;
  body: string;
  action: string;
  run: () => Promise<void> | void;
  // An action that loses nothing (a switch keeps the conversation): the
  // app's primary button, not the red one for what can't be undone.
  safe?: boolean;
}

// Asking before something that can't be undone. The focus starts on Cancel,
// so Enter alone never confirms; Escape (wherever the focus is) or a press
// outside cancels, closing it before anything opened under it (layers.ts).
// Once it closes, the focus goes back to what had it.
export function Confirm({ request, onClose }: { request: ConfirmRequest | null; onClose: () => void }) {
  return request ? <Asking request={request} onClose={onClose} /> : null;
}

function Asking({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayer(box, () => onClose(), { focus: cancel });
  return (
    <div className="palette-backdrop">
      <div ref={box} className="confirm" role="alertdialog" aria-labelledby="confirm-title">
        <div id="confirm-title" className="confirm-title">{request.title}</div>
        <div className="confirm-body">{request.body}</div>
        <div className="form-actions">
          <button ref={cancel} onClick={onClose}>Cancel</button>
          <button className={request.safe ? "primary" : "danger"} onClick={async () => { onClose(); await request.run(); }}>{request.action}</button>
        </div>
      </div>
    </div>
  );
}
