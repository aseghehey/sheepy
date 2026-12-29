// scripts/soak.sh's own functions, run in sh against a stand-in /proc and
// ps: which processes it may kill, and that a round that killed none counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const soak = readFileSync(new URL("../scripts/soak.sh", import.meta.url), "utf8");

/** The lines of soak.sh from `from` up to (not with) the line starting `to`. */
function part(from, to) {
  const at = soak.indexOf(from);
  assert.ok(at >= 0, `soak.sh has ${from}`);
  const end = soak.indexOf(`\n${to}`, at);
  assert.ok(end > at, `soak.sh has ${to} after ${from}`);
  return soak.slice(at, end + 1);
}

// args_of and ours, as the script has them.
const functions = part("proc=/proc\n", "kill_helper()");

/** Whether `ours <pid>` holds, given what /proc and ps say of it. */
function ours({ cmdline, ps }) {
  const dir = mkdtempSync(join(tmpdir(), "soak-"));
  try {
    const top = join(dir, "sheepy-soak.x");
    mkdirSync(join(dir, "proc/4242"), { recursive: true });
    mkdirSync(join(dir, "bin"));
    if (cmdline) writeFileSync(join(dir, "proc/4242/cmdline"), cmdline(top).join("\0") + "\0");
    else rmSync(join(dir, "proc/4242"), { recursive: true });
    writeFileSync(join(dir, "ps.out"), ps(top) + "\n");
    writeFileSync(join(dir, "bin/ps"), `#!/bin/sh\ncat '${dir}/ps.out'\n`);
    chmodSync(join(dir, "bin/ps"), 0o755);
    const script = `top='${top}'\n${functions}proc='${dir}/proc'\nif ours 4242; then echo yes; else echo no; fi\n`;
    return execFileSync("sh", ["-c", script], { env: { PATH: `${dir}/bin:/usr/bin:/bin` }, encoding: "utf8" }).trim() === "yes";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A helper's command line: its joined source (more than ps shows), then
// its folder.
const source = "#".repeat(140_000);
const helper = (top) => ["python3", "-c", source, `${top}/A/.sheepy-soak/chats/one`];
// What ps shows of it on Linux: the first 131071 bytes, the folder cut off.
const cut = (top) => helper(top).join(" ").slice(0, 131_071);

test("a helper whose command line runs past what ps shows is still told as this setup's", () => {
  assert.equal(ours({ cmdline: helper, ps: cut }), true);
});

test("without /proc (macOS), ps tells it, and one not naming the folder isn't ours", () => {
  assert.equal(ours({ ps: (top) => `python3 x.py ${top}/A/w` }), true);
  assert.equal(ours({ ps: () => "python3 x.py /home/someone/else" }), false);
  assert.equal(ours({ cmdline: () => ["python3", "-c", source, "/home/someone/else"], ps: (top) => `${top}/` }), false, "/proc, where it's there, is what counts");
});

test("a round meant to kill a helper that killed none counts as bad", () => {
  const loop = part("  missed=\n", "  kill -0 \"$runner\"");
  for (const at of ["here", "vps"]) assert.ok(loop.includes(`kill_helper ${at} || missed=1 ;;`), at);
  assert.doesNotMatch(loop, /kill_helper \w+ \|\| true/);
  // Missed, the round is bad whatever the check says.
  assert.match(loop, /if \[ -z "\$missed" \] && .*; then\n\s+say "round \$rounds \(\$what\): check empty, no violation"\n\s+else\n\s+bad=\$\(\(bad \+ 1\)\)/);
  assert.match(part("kill_helper()", "cut_line()"), /kill -KILL "\$pid" \|\| \{ say [^}]*; return 1; \}/);
});
