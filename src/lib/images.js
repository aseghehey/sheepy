// Images pasted or dropped into the message box. Plain functions, tested in
// test/images.test.js; reading files is the browser's (readImage).

const EXTS = { "image/png": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/gif": "gif", "image/webp": "webp" };

/** The extension an image of this type is sent with; null: not one the agents take. */
export const imageExt = (type) => EXTS[String(type ?? "").toLowerCase()] ?? null;

/** The image files among a paste's or a drop's (a DataTransfer's): [File]. */
export function imageFiles(transfer) {
  if (!transfer) return [];
  const files = [];
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind !== "file" || !imageExt(item.type)) continue;
    const f = item.getAsFile();
    if (f) files.push(f);
  }
  if (files.length) return files;
  return Array.from(transfer.files ?? []).filter((f) => imageExt(f.type));
}

// The agents take images up to 5 MB (as base64): bigger ones are made smaller.
export const MAX_BASE64 = 5 * 1024 * 1024;
const LONGEST = 2000;

/** A data: URL's parts: { ext, data } (data: base64), or null. */
export function fromDataUrl(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url ?? ""));
  const ext = m && imageExt(m[1]);
  return ext ? { ext, data: m[2] } : null;
}

/** The size an image is drawn at to be at most `longest` pixels on its longer side. */
export function fitWithin(width, height, longest = LONGEST) {
  const k = Math.min(1, longest / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** A message with the paths of the images saved for it (an agent in a terminal reads them). */
export function withImagePaths(text, paths) {
  if (!paths?.length) return text;
  return [text, ...paths].filter(Boolean).join(" ");
}

const asDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result));
  r.onerror = () => reject(new Error("couldn't read the image"));
  r.readAsDataURL(blob);
});

/** An image file as { ext, data }: made smaller (as JPEG) when too big to send. */
export async function readImage(file) {
  const img = fromDataUrl(await asDataUrl(file));
  if (!img) throw new Error("not an image Sheepy can send");
  if (img.data.length <= MAX_BASE64 || typeof createImageBitmap !== "function") return img;
  const bitmap = await createImageBitmap(file);
  const { width, height } = fitWithin(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
  const small = fromDataUrl(canvas.toDataURL("image/jpeg", 0.85));
  if (!small || small.data.length > MAX_BASE64) throw new Error("that image is too big to send");
  return small;
}

// A path withImagePaths added: an image Sheepy saved for a terminal's agent.
const SAVED = /(^|\s)((?:~|\/\S*)\/\.sheepy(?:-[A-Za-z0-9_]+)?\/images\/pasted-\d+\.(?:png|jpeg|gif|webp))(?=\s|$)/g;

/** A message's text without the saved images' paths, and those paths: { text, paths }. */
export function savedImages(text) {
  const paths = [];
  const rest = String(text ?? "").replace(SAVED, (_, before, path) => { paths.push(path); return before; });
  return paths.length ? { text: rest.trim(), paths } : { text, paths };
}
