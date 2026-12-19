// How the app is packaged (src-tauri/tauri.conf.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const conf = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));

test("the macOS app is signed as a whole (ad hoc), so macOS lets it send notifications", () => {
  // Without it only the binary carries the linker's signature, under a name
  // that isn't the app's identifier, and macOS refuses its notifications.
  assert.equal(conf("../src-tauri/tauri.conf.json").bundle.macOS?.signingIdentity, "-");
  // The dev app's config is laid over this one and keeps it.
  assert.equal(conf("../src-tauri/tauri.dev.conf.json").bundle?.macOS?.signingIdentity, undefined);
});
