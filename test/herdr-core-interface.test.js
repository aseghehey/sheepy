// Every part of herdr-core Sheepy relies on is listed, with the real tests
// that exercise it against the real binary (scripts/herdr-core-interface.mjs):
// Sheepy's code can't give herdr-core a command or flag the list doesn't
// have, and every test it names exists and runs in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COMMANDS, OTHER_PROGRAMS, HERDR_WORDS, READS, testsNamed, withoutTests, productionFiles, scan, argvSeen, unseen,
} from "../scripts/herdr-core-interface.mjs";

const root = new URL("..", import.meta.url).pathname;
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("every herdr-core command and flag in Sheepy's code is listed, with real tests; every other flag is another program's, said why", () => {
  const files = productionFiles(root);
  assert.ok(files.includes("src-tauri/src/lib.rs") && files.includes("src-tauri/src/core_update.rs"), files.join(" "));
  assert.ok(!files.some((f) => f.endsWith("fake.rs") || f.endsWith("scenarios.rs") || f.endsWith("real_update.rs") || f.endsWith("real_crash.rs")), "the tests' own aside");
  const commands = new Set();
  const flags = new Set();
  for (const f of files) {
    const found = scan(withoutTests(read(f)));
    for (const c of found.commands) commands.add(`${c}\t${f}`);
    for (const x of found.flags) flags.add(`${x}\t${f}`);
  }
  const herdrFlags = new Set(Object.values(COMMANDS).flatMap((c) => c.flags));
  const unlisted = [...commands].filter((c) => !COMMANDS[c.split("\t")[0]]);
  assert.deepEqual(unlisted, [], "herdr-core commands in Sheepy's code no entry in COMMANDS covers");
  const unknown = [...flags].filter((x) => { const f = x.split("\t")[0]; return !herdrFlags.has(f) && !OTHER_PROGRAMS[f]; });
  assert.deepEqual(unknown, [], "flags in Sheepy's code that are neither a listed herdr-core flag nor another program's");
  // It found what's there: not a scan that finds nothing.
  const heads = new Set([...commands].map((c) => c.split("\t")[0]));
  for (const c of ["events", "get", "run", "send", "keys", "interrupt", "read", "machine ls", "machine update", "update", "server status", "exec"]) {
    assert.ok(heads.has(c), `the scan finds ${c}`);
  }
  // Every listed command is in Sheepy's code (none kept that isn't used), each with a real test.
  for (const [c, { tests, where }] of Object.entries(COMMANDS)) {
    assert.ok(tests.length, `${c}: a real test`);
    assert.ok(where, `${c}: where Sheepy gives it`);
    if (c !== "attach") assert.ok(heads.has(c), `${c} is listed but not in Sheepy's code`);
  }
});

test("the scan: a command line's head and its flags, tests aside", () => {
  const code = `
    fn a() { hc::run(&["send", at, &text, "--force"]).await; }
    fn b() { let mut args: Vec<String> = vec!["run".into(), "--bg".into()]; args.push("--on".into()); }
    fn c() { hc::run(&["machine", "update", name, "--json"]).await; run_for(&["server", "status", "--json"]); }
    #[cfg(test)]
    mod tests { fn t() { hc::run(&["templates", "--everything"]); } }
  `;
  const { commands, flags } = scan(withoutTests(code));
  assert.deepEqual([...commands].sort(), ["machine update", "run", "send", "server status"]);
  assert.deepEqual([...flags].sort(), ["--bg", "--force", "--json", "--on"]);
  // A command herdr-core has that the list doesn't: the test above would fail on it.
  const unlisted = scan('hc::run(&["wait", at, "--json"])');
  assert.ok(unlisted.commands.has("wait") && !COMMANDS.wait);
  assert.ok(HERDR_WORDS.includes("wait"));
  assert.equal(withoutTests("a #[cfg(test)] fn x() { y(); } b #[cfg(test)] use z; c"), "a  b  c");
  // A one-word command line counts; an index (`v["keep"]`, `x()["run"]`) isn't one.
  assert.deepEqual([...scan('run_for(&["--version"], d); hc::run(&[ "keep" ])').commands].sort(), ["--version", "keep"]);
  assert.deepEqual([...scan('a.detail["keep"].as_str(); t()["run"]; m["ls"]').commands], []);
});

test("every real test the list names exists, and runs in a script CI runs", () => {
  const rust = productionFiles(root).concat(["src-tauri/src/sessions/scenarios.rs", "src-tauri/src/sessions/real_update.rs", "src-tauri/src/sessions/real_crash.rs"]).map(read).join("\n");
  const scripts = read("scripts/real-machine.sh") + read("scripts/real-update.sh") + read("scripts/real-crash.sh");
  const filters = [...scripts.matchAll(/cargo test --locked (\S+) -- --ignored/g)].map((m) => m[1]);
  for (const t of testsNamed()) {
    assert.match(rust, new RegExp(`#\\[ignore\\]\\s*\\n(?:\\s*#\\[[^\\n]*\\]\\s*\\n)*\\s*(?:async )?fn ${t}\\(`), `${t} is a real test`);
    assert.ok(filters.some((f) => t.includes(f)), `${t} runs in real-machine.sh, real-update.sh or real-crash.sh`);
  }
  for (const group of ["fields", "labels", "osc", "errors"]) assert.ok(Object.keys(READS[group]).length, group);
});

test("the argv check: each listed command and flag must have been given the real one", () => {
  const line = (...w) => w.map((x) => `${x}\x1f`).join("");
  const all = Object.entries(COMMANDS).map(([c, { flags }]) => line(...c.split(" "), "x", ...flags, "--", "--not-a-flag")).join("\n");
  assert.deepEqual(unseen(argvSeen(all)), []);
  const without = all.split("\n").filter((l) => !l.startsWith(line("keys"))).join("\n").replace(`${line("--force")}`, "");
  assert.deepEqual(unseen(argvSeen(without)).sort(), ["keys", "send --force"].sort());
  // A program's own flags, after `--`, aren't herdr-core's.
  assert.ok(!argvSeen(line("exec", "--json", "--", "sh", "-c")).get("exec").has("-c"));
  // `--on=vps` counts as --on.
  assert.ok(argvSeen(line("ls", "--json", "--on=vps")).get("ls").has("--on"));
});

test("the gate checks the argv logs of its real runs against the list", () => {
  const gate = read("scripts/herdr-core-gate.sh");
  assert.match(gate, /SHEEPY_REAL_ARGV_LOG=/);
  assert.match(gate, /node "\$root\/scripts\/herdr-core-interface\.mjs" argv /);
});
