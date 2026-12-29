import { canHighlight } from "./findHighlights";

// The highlights on the conversation's text that queued annotations quote:
// every one quietly ("sheepy-anno"), the one pointed at (its row in the
// annotations badge's menu, or its marker) stronger ("sheepy-anno-hot").
// Drawn over the text with CSS Custom Highlights, so the messages
// themselves aren't changed. Each entry
// on screen shows its own annotations' ranges (AnnoMarks); they're joined
// here, since a highlight's name is the window's, not an entry's.

const QUIET = "sheepy-anno";
const HOT = "sheepy-anno-hot";

const shown = new Map<object, Map<string, Range>>();
let hot: string | null = null;

/** Sets the window's two annotation highlights from what every entry shows now. */
function paint() {
  if (!canHighlight()) return;
  const api = (globalThis as any).CSS.highlights;
  const H = (globalThis as any).Highlight;
  const quiet: Range[] = [], now: Range[] = [];
  for (const ranges of shown.values()) for (const [id, r] of ranges) (id === hot ? now : quiet).push(r);
  if (quiet.length) api.set(QUIET, new H(...quiet)); else api.delete(QUIET);
  if (now.length) api.set(HOT, new H(...now)); else api.delete(HOT);
}

/** What one entry (`owner`) highlights now, by annotation id; null or none when it highlights nothing any more. */
export function showRanges(owner: object, ranges: Map<string, Range> | null): void {
  if (ranges?.size) shown.set(owner, ranges);
  else shown.delete(owner);
  paint();
}

/** The annotation pointed at, highlighted stronger; null for none. */
export function pointAt(id: string | null): void {
  if (hot === id) return;
  hot = id;
  paint();
}
