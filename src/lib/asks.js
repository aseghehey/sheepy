// A permission prompt in Claude Code's own words. Sessions Sheepy starts
// file each request (the tool and its exact input) as Claude Code makes it
// (src-tauri/src/asks.rs); the prompt on the screen says the same thing,
// wrapped and framed for the terminal. These find the request the prompt is
// about and what else the prompt says. Tested in test/asks.test.js.

// Letters and digits only: what survives the terminal's wrapping and frame.
const flat = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * What a request asks to do: { title, code, note }. `code` is shown as is
 * (the command, the file, the address), `note` is the agent's own reason.
 * @param {{ tool: string, input: any } | null | undefined} req
 */
export function describeAsk(req) {
  const t = req?.tool ?? "";
  const i = req?.input ?? {};
  if (t === "Bash") return { title: "Run a command", code: String(i.command ?? ""), note: String(i.description ?? "") };
  if (FILE_TOOLS.has(t)) return { title: t === "Write" ? "Write a file" : "Edit a file", code: String(i.file_path ?? i.notebook_path ?? ""), note: "" };
  if (t === "WebFetch") return { title: "Fetch a web page", code: String(i.url ?? ""), note: "" };
  return { title: t, code: JSON.stringify(i, null, 2), note: "" };
}

// What the screen must show for the prompt to be about `req`: the start of
// its command or address; for a file, its name (the prompt may show it
// relative to the folder).
function keyOf(req) {
  const { code } = describeAsk(req);
  if (FILE_TOOLS.has(req?.tool)) return flat(code.split("/").pop());
  if (req?.tool === "Bash" || req?.tool === "WebFetch") return flat(code).slice(0, 80);
  return "";
}

/**
 * The request the prompt on the screen is about: the newest one whose
 * command (or file, or address) it shows. null when none is, and the prompt
 * is shown from the screen as before.
 * @param {{ tool: string, input: any }[] | null | undefined} requests
 * @param {{ lines?: string[], question?: string } | null | undefined} q
 */
export function askOnScreen(requests, q) {
  const screen = flat((q?.lines ?? []).join(" ") || q?.question);
  if (!screen) return null;
  for (const r of [...(requests ?? [])].reverse()) {
    const key = keyOf(r);
    if (key.length >= 4 && screen.includes(key)) return r;
  }
  return null;
}

/**
 * What else the prompt says besides the request itself: why it asks, a
 * warning, its question ("Do you want to proceed?"). Its header, the agent's
 * reason and the command, already shown from the request, are left out, and
 * so are the rules drawn around the command.
 * @param {{ lines?: string[] } | null | undefined} q
 * @param {{ tool: string, input: any }} req
 */
export function promptNotes(q, req) {
  const d = describeAsk(req);
  const code = flat(d.code);
  const note = flat(d.note);
  const header = flat(`${req?.tool ?? ""} command`);
  return (q?.lines ?? []).filter((l) => {
    const f = flat(l);
    if (!f || f === header) return false;
    if (f.length >= 3 && (code.includes(f) || note.includes(f))) return false;
    return true;
  });
}
