// Images pasted into the message box (src/lib/images.js), and the helper
// saving them for Codex, which takes an image as a file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { imageExt, imageFiles, fromDataUrl, fitWithin, withImagePaths, savedImages } from "../src/lib/images.js";
import { scratch } from "./scratch.js";

test("only the pictures the agents take: png, jpeg, gif, webp", () => {
  assert.equal(imageExt("image/png"), "png");
  assert.equal(imageExt("IMAGE/JPEG"), "jpeg");
  assert.equal(imageExt("image/webp"), "webp");
  assert.equal(imageExt("image/svg+xml"), null);
  assert.equal(imageExt("text/plain"), null);
  assert.equal(imageExt(undefined), null);
});

test("a paste's or a drop's image files: its items first, else its files", () => {
  const png = { type: "image/png", name: "a.png" };
  const items = [
    { kind: "string", type: "text/plain", getAsFile: () => null },
    { kind: "file", type: "image/png", getAsFile: () => png },
    { kind: "file", type: "application/pdf", getAsFile: () => ({ type: "application/pdf" }) },
  ];
  assert.deepEqual(imageFiles({ items, files: [] }), [png]);
  const jpg = { type: "image/jpeg" };
  assert.deepEqual(imageFiles({ items: [], files: [jpg, { type: "text/plain" }] }), [jpg]);
  assert.deepEqual(imageFiles({ items: [items[0]], files: [] }), []);
  assert.deepEqual(imageFiles(null), []);
});

test("a data: URL's type and base64", () => {
  assert.deepEqual(fromDataUrl("data:image/png;base64,iVBORw0KGgo="), { ext: "png", data: "iVBORw0KGgo=" });
  assert.equal(fromDataUrl("data:text/plain;base64,aGk="), null);
  assert.equal(fromDataUrl("not a url"), null);
});

test("a big image is drawn smaller, keeping its shape; a small one as it is", () => {
  assert.deepEqual(fitWithin(4000, 2000), { width: 2000, height: 1000 });
  assert.deepEqual(fitWithin(1000, 3000), { width: 667, height: 2000 });
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
});

test("for an agent in a terminal: the saved images' paths after the message", () => {
  assert.equal(withImagePaths("what's wrong here?", ["~/.sheepy/images/a.png"]), "what's wrong here? ~/.sheepy/images/a.png");
  assert.equal(withImagePaths("", ["/x/a.png", "/x/b.png"]), "/x/a.png /x/b.png");
  assert.equal(withImagePaths("hi", []), "hi");
});

test("the helper saves Codex's images in the session's folder, with a picture's extension only", () => {
  const helper = new URL("../src-tauri/src/sheepy_agent.py", import.meta.url).pathname;
  const folder = scratch("sheepy-images-");
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("helper", sys.argv[1])
h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)
print(json.dumps(h.save_images(sys.argv[2], [{"ext": "png", "data": "aGVsbG8="}, {"ext": "../sh", "data": "aGk="}])))`;
  const paths = JSON.parse(execFileSync("python3", ["-c", code, helper, folder], { encoding: "utf8" }));
  assert.equal(paths.length, 2);
  assert.ok(paths[0].endsWith(".png") && paths[1].endsWith(".png"));
  for (const p of paths) assert.equal(dirname(p), join(folder, "images"));
  assert.equal(readFileSync(paths[0], "utf8"), "hello");
});

test("a message's saved images: shown as pictures, their paths taken out of its text", () => {
  assert.deepEqual(savedImages("look /Users/me/.sheepy/images/pasted-17.png"), { text: "look", paths: ["/Users/me/.sheepy/images/pasted-17.png"] });
  assert.deepEqual(savedImages("~/.sheepy/images/pasted-1.jpeg ~/.sheepy/images/pasted-2.png"), { text: "", paths: ["~/.sheepy/images/pasted-1.jpeg", "~/.sheepy/images/pasted-2.png"] });
  assert.deepEqual(savedImages("see ~/notes/pasted-1.png and /tmp/.sheepy/images/x.png"), { text: "see ~/notes/pasted-1.png and /tmp/.sheepy/images/x.png", paths: [] });
  // The test setup's own folder (SHEEPY_DIR=.sheepy-test) too, and no other name.
  assert.deepEqual(savedImages("~/.sheepy-test/images/pasted-3.png"), { text: "", paths: ["~/.sheepy-test/images/pasted-3.png"] });
  assert.deepEqual(savedImages("~/.sheepyx/images/pasted-3.png"), { text: "~/.sheepyx/images/pasted-3.png", paths: [] });
  assert.deepEqual(savedImages("hi"), { text: "hi", paths: [] });
});
