// Every part of herdr-core Sheepy relies on: each command and flag it
// gives, each JSON field and label it reads, each OSC report its helper
// writes, each error it tells apart; and, for each, the real tests that
// exercise it against the real binary (src-tauri/src/sessions/
// scenarios.rs, real_update.rs and real_crash.rs, run by
// scripts/real-machine.sh, scripts/real-update.sh and
// scripts/real-crash.sh through scripts/herdr-core-gate.sh).
//
// Kept honest two ways (test/herdr-core-interface.test.js):
// - Sheepy's own code (src-tauri/src, its tests aside) is scanned for
//   herdr-core's command words and for flags: one that's in neither
//   COMMANDS nor OTHER_PROGRAMS fails the test, so a new command or flag
//   can't be used without a real test named for it here; and each test
//   named here exists.
// - The real scripts note every command they give the real herdr-core
//   (SHEEPY_REAL_ARGV_LOG); `node scripts/herdr-core-interface.mjs argv
//   <log>…` fails unless each command and flag here was among them. The
//   gate runs it after the scripts.
//
//   node scripts/herdr-core-interface.mjs argv real-machine.argv real-update.argv

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * herdr-core's commands Sheepy gives: for each, its flags Sheepy passes,
 * where Sheepy gives it, and the real tests that give it to the real one.
 */
export const COMMANDS = {
  "events": { flags: ["--json"], where: "lib.rs follow_core, fresh_picture; scenarios.rs", tests: ["real_machine_observed", "real_start_times", "real_update_here_then_the_machine_nothing_noticed"] },
  "get": { flags: ["--json"], where: "lib.rs; act.rs Hands::get; core_update.rs kept", tests: ["real_machine_observed", "real_update_here_then_the_machine_nothing_noticed"] },
  "ls": { flags: ["--json", "--on"], where: "lib.rs list, own_list (the fallback for a release without `ls --on`)", tests: ["real_machine_open_and_not_open"] },
  "run": { flags: ["--bg", "--json", "--no-parent", "--keep", "--cwd", "--on", "--label"], where: "lib.rs start_helper, resume; act.rs", tests: ["real_helper_lost_with_its_holder_comes_back_on_its_conversation", "real_update_here_then_the_machine_nothing_noticed", "real_take_over_then_the_reconciler_finishes_a_reopen_left_part_way"] },
  "send": { flags: ["--force"], where: "lib.rs send_as", tests: ["real_update_here_then_the_machine_nothing_noticed", "real_send_to_a_terminal_blocked_by_auth_goes_with_force"] },
  "keys": { flags: [], where: "lib.rs keys", tests: ["real_update_here_then_the_machine_nothing_noticed"] },
  "interrupt": { flags: [], where: "lib.rs interrupt", tests: ["real_update_here_then_the_machine_nothing_noticed"] },
  "read": { flags: ["--lines"], where: "lib.rs screen", tests: ["real_update_here_then_the_machine_nothing_noticed"] },
  "kill": { flags: [], where: "lib.rs end_and_remove; act.rs Hands::end", tests: ["real_send_to_a_terminal_blocked_by_auth_goes_with_force", "real_update_here_then_the_machine_nothing_noticed", "real_helper_lost_with_its_holder_comes_back_on_its_conversation"] },
  "rm": { flags: [], where: "lib.rs end_and_remove; act.rs Hands::remove", tests: ["real_send_to_a_terminal_blocked_by_auth_goes_with_force", "real_update_here_then_the_machine_nothing_noticed", "real_helper_lost_with_its_holder_comes_back_on_its_conversation"] },
  "label": { flags: [], where: "lib.rs set_group, rename; act.rs Hands::label (`key=` removes)", tests: ["real_take_over_then_the_reconciler_finishes_a_reopen_left_part_way"] },
  "attach": { flags: [], where: "pty.rs attach_command (ATTACH_AGAIN)", tests: ["real_update_here_then_the_machine_nothing_noticed"] },
  "exec": { flags: ["--json", "--on", "--timeout", "-i"], where: "hc.rs exec_raw, exec_with_input (agentd.rs commands, states)", tests: ["real_helper_lost_with_its_holder_comes_back_on_its_conversation", "real_update_here_then_the_machine_nothing_noticed"] },
  "machine ls": { flags: ["--json"], where: "watch.rs; core_update.rs older_machines, back_up", tests: ["real_update_here_then_the_machine_nothing_noticed", "real_machine_not_answering"] },
  "machine add": { flags: ["--json", "--install", "--name"], where: "lib.rs add_machine", tests: ["real_a_machine_added_from_scratch_gets_this_computers_herdr_core"] },
  "machine update": { flags: ["--json"], where: "core_update.rs machine_update", tests: ["real_update_here_then_the_machine_nothing_noticed", "real_a_sheepy_killed_mid_update_is_bridged_by_the_next"] },
  "update": { flags: ["--version", "--json"], where: "core_update.rs update_here", tests: ["real_update_here_then_the_machine_nothing_noticed", "real_a_sheepy_killed_mid_update_is_bridged_by_the_next"] },
  "machine login": { flags: [], where: "lib.rs machine_login (in a terminal of its own, through `script`)", tests: ["real_machine_login_connects_it_again"] },
  "server start": { flags: [], where: "setup.rs start_core (after the installer)", tests: ["real_setup_starts_the_core_it_installed"] },
  "server status": { flags: ["--json"], where: "lib.rs herdr_holder (here, and on a machine through exec); setup.rs start_core (without --json, when start failed)", tests: ["real_update_here_then_the_machine_nothing_noticed", "real_helper_lost_with_its_holder_comes_back_on_its_conversation", "real_setup_starts_the_core_it_installed"] },
  "--version": { flags: [], where: "core_update.rs version_here; lib.rs", tests: ["real_update_here_then_the_machine_nothing_noticed"] },
};

/**
 * herdr-core's own command words (its cli.rs COMMANDS, and update), for the
 * scan: one of these at the head of a command line in Sheepy's code must
 * be in COMMANDS.
 */
export const HERDR_WORDS = ["run", "ls", "get", "kill", "rm", "label", "keep", "send", "wait", "keys", "interrupt", "attach", "read", "put", "exec", "file", "events", "templates", "schema", "server", "machine", "update"];

/**
 * Flags in Sheepy's code that aren't herdr-core's: each program's, and why
 * it's there. A flag the scan finds must be here or in COMMANDS.
 */
export const OTHER_PROGRAMS = {
  "--resume": "Claude Code's and Codex's: the conversation a session resumes (agentd.rs helper_argv, lib.rs)",
  "--model": "the agent's model (agentd.rs helper_argv)",
  "--effort": "the agent's effort (agentd.rs helper_argv)",
  "--name": "the agent's session name (agentd.rs helper_argv); herdr-core's `machine add --name` is listed there too",
  "--fork": "the helper's: a forked conversation (lib.rs start_helper)",
  "--fork-at": "the helper's: where a fork starts (lib.rs start_helper)",
  "--hold": "the helper's: a held start (agentd.rs HOLD)",
  "--settings": "Claude Code's: Sheepy's permission settings (lib.rs agent_argv)",
  "--dangerously-skip-permissions": "Claude Code's (lib.rs agent_argv): Sheepy asks for each permission itself",
  "--help": "an agent's own (lib.rs: what a program takes)",
  "--version": "an agent's own (`claude --version`, a held chat's check), and herdr-core's, listed in COMMANDS",
  "--managed-daemon": "Codex's app-server, read in a process's arguments (lib.rs codex_app_server: a shared one)",
  "--listen": "Codex's app-server, read in a process's arguments (lib.rs codex_app_server: a shared one)",
  "--file": "encontra's (search.rs)",
  "--db": "encontra's (search.rs)",
  "--old": "encontra's (search.rs)",
  "--tail": "encontra's (search.rs)",
  "--to": "encontra's (search.rs)",
  "--from": "encontra's (search.rs)",
  "--wait": "encontra's (search.rs)",
  "--command": "a shell's, as herdr-core reports what's in front (view.rs shell_root)",
  "--commands": "a shell's, as herdr-core reports what's in front (view.rs shell_root)",
  "--json": "herdr-core's (listed in COMMANDS), and encontra's",
  "--on": "herdr-core's, listed in COMMANDS",
};

/** What Sheepy reads of herdr-core's answers, and the real tests that read it from the real one. */
export const READS = {
  fields: {
    "terminal: address, created_ms, state, pid, keep, reason, finished_ms, exit_code, cwd, argv, labels": ["real_machine_observed", "real_update_here_then_the_machine_nothing_noticed"],
    "terminal: foreground {pid, argv, name, cwd}": ["real_update_here_then_the_machine_nothing_noticed", "real_helper_lost_with_its_holder_comes_back_on_its_conversation"],
    "terminal: status {state, app, kind} (OSC 7501)": ["real_helper_lost_with_its_holder_comes_back_on_its_conversation"],
    "events: the first snapshot {terminals, seq}, `event` {seq, terminal, type, data}, `missed` {seq, terminals}": ["real_update_here_then_the_machine_nothing_noticed", "real_start_times"],
    "machine ls: machines[] {name, state, version, network, why}": ["real_update_here_then_the_machine_nothing_noticed", "real_machine_not_answering"],
    "server status: holder {instance, pid}, holders[] {instance, terminals, current}": ["real_update_here_then_the_machine_nothing_noticed", "real_helper_lost_with_its_holder_comes_back_on_its_conversation"],
    "run --json: address": ["real_update_here_then_the_machine_nothing_noticed"],
    "exec --json: code, stdout, stderr": ["real_update_here_then_the_machine_nothing_noticed"],
    "update --json / machine update --json: release, now, was, restarted, version": ["real_update_here_then_the_machine_nothing_noticed"],
  },
  labels: {
    "sheepy.agent_session_id, sheepy.title, sheepy.group, sheepy.helper, sheepy.agent, sheepy.fork_of, sheepy.fork_at": ["real_machine_observed", "real_update_here_then_the_machine_nothing_noticed", "real_take_over_then_the_reconciler_finishes_a_reopen_left_part_way"],
  },
  osc: {
    "7501: the helper's status (idle, working, blocked, error)": ["real_helper_lost_with_its_holder_comes_back_on_its_conversation"],
    "7577: the command herdr-core starts a kept helper again with": ["real_helper_lost_with_its_holder_comes_back_on_its_conversation"],
  },
  errors: {
    "{kind, message, hint} on stderr, exit codes (hc.rs CoreError)": ["real_machine_open_and_not_open", "real_machine_not_answering"],
    "unavailable: \"the core restarted while this ran\", \"lost the line to <m>\" (hc.rs restarted)": ["real_update_here_then_the_machine_nothing_noticed"],
    "not_found, blocked (auth), finished": ["real_send_to_a_terminal_blocked_by_auth_goes_with_force"],
    "attach's end on stderr: \"[lost the core; it keeps …]\", \"[detached from …]\", \"[… finished: …]\" (pty.rs ATTACH_AGAIN)": ["real_update_here_then_the_machine_nothing_noticed"],
  },
};

/** Every real test named here. */
export function testsNamed() {
  const all = [...Object.values(COMMANDS).flatMap((c) => c.tests)];
  for (const group of Object.values(READS)) for (const tests of Object.values(group)) all.push(...tests);
  return [...new Set(all)];
}

/** `text` (Rust) without its `#[cfg(test)]` modules and items. */
export function withoutTests(text) {
  let out = "";
  let i = 0;
  const mark = "#[cfg(test)]";
  for (;;) {
    const at = text.indexOf(mark, i);
    if (at < 0) return out + text.slice(i);
    out += text.slice(i, at);
    // The item it marks: to its end, a `;` or its matching brace.
    let j = at + mark.length;
    let depth = 0;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) { j++; break; } }
      else if (c === ";" && depth === 0) { j++; break; }
    }
    i = j;
  }
}

/** The production Rust files: src-tauri/src, the test-only ones aside. */
export function productionFiles(root, dir = "src-tauri/src") {
  const testOnly = new Set(["src-tauri/src/hc/fake.rs", "src-tauri/src/sessions/scenarios.rs", "src-tauri/src/sessions/real_update.rs", "src-tauri/src/sessions/real_crash.rs"]);
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) return productionFiles(root, p);
    return e.name.endsWith(".rs") && !testOnly.has(p) && !/^tests?(_|\.rs$)/.test(e.name) ? [p] : [];
  });
}

/**
 * What Sheepy's code `text` gives herdr-core: each command line's head (a
 * string list starting with one of herdr-core's words, `machine` and
 * `server` with the next; not an index, `v["keep"]`), and every flag it
 * has anywhere.
 */
export function scan(text) {
  const commands = new Set();
  const list = /(?:(?<![\w\])])\[|vec!\[)\s*"([a-z-]+)"(?:\.into\(\)|\.to_string\(\))?\s*(?:,\s*"([a-z-]+)")?/g;
  for (const m of text.matchAll(list)) {
    const [, first, second] = m;
    if (!HERDR_WORDS.includes(first) && first !== "--version") continue;
    commands.add((first === "machine" || first === "server" || first === "file") && second ? `${first} ${second}` : first);
  }
  const flags = new Set([...text.matchAll(/"(--?[a-z][a-z-]*)"/g)].map((m) => m[1]).filter((f) => f.startsWith("--") || f === "-i"));
  return { commands, flags };
}

/** The commands in an argv log (each word ended by \x1f, a command a line): each with the flags it had. */
export function argvSeen(text) {
  const seen = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const words = line.split("\x1f").filter((w, i, all) => i < all.length - 1 || w !== "");
    const head = words[0] === "machine" || words[0] === "server" ? `${words[0]} ${words[1]}` : words[0];
    const until = words.indexOf("--");
    const flags = (until < 0 ? words : words.slice(0, until)).filter((w) => /^--?[a-z]/.test(w)).map((w) => w.split("=")[0]);
    if (!seen.has(head)) seen.set(head, new Set());
    for (const f of flags) seen.get(head).add(f);
  }
  return seen;
}

/** What COMMANDS has that the logs `seen` (argvSeen) don't: commands and flags never given the real one. */
export function unseen(seen) {
  const out = [];
  for (const [cmd, { flags }] of Object.entries(COMMANDS)) {
    if (!seen.has(cmd)) { out.push(cmd); continue; }
    for (const f of flags) if (!seen.get(cmd).has(f)) out.push(`${cmd} ${f}`);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [what, ...logs] = process.argv.slice(2);
  if (what !== "argv" || !logs.length) { console.error("node scripts/herdr-core-interface.mjs argv <log>…"); process.exit(2); }
  const seen = argvSeen(logs.map((l) => readFileSync(l, "utf8")).join("\n"));
  const missing = unseen(seen);
  if (missing.length) {
    console.error(`::error title=herdr-core's interface::never given the real herdr-core by a real test: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`every herdr-core command and flag Sheepy gives was given the real one: ${Object.keys(COMMANDS).length} commands`);
}
