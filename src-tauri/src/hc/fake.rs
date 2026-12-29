//! The Rust tests' harness: a fake home folder and a herdr-core stand-in,
//! so no test reaches the developer's home, shell, installers or herdr-core
//! (whose own terminals a test could end).
//!
//! # A fake home: `Home`
//!
//! `let home = fake::Home::new();` makes a fresh home and registers it for
//! this test's thread until `home` is dropped. On that thread, then:
//!
//! - `hc::home()` is it: Rust code that reads the home folder (comments,
//!   pasted images, a new session's folder, files from `~/…`, ssh's config)
//!   reads it.
//! - Every program Sheepy runs on this computer through `hc` (`hc::exec(None,
//!   ..)`, `hc::sh(None, ..)`, anything made with `hc::local_command` (the
//!   installers included), so `find_program`'s login shell,
//!   `setup::status`, agentd's inbox), and every one a test starts itself
//!   with `fake::command`, runs with exactly `HOME=<home>`,
//!   `SHELL=<home>/.harness/login-sh`, `TMPDIR=<home>/.tmp`,
//!   `PATH=<home>/.harness/bin:<home>/bin`, `SHEEPY_TEST_PROCESS=<the
//!   test's pid>` and `SHEEPY_PATIENCE` (see [`patience`]), and nothing
//!   else of the test's environment. Scripts'
//!   `"$HOME"/.sheepy/…` land in the fake home; a program put in
//!   `<home>/bin` is found. (The pty's terminals and the opener need a
//!   running app, which tests can't make.)
//! - `.harness/bin` holds links to the computer's ordinary tools
//!   (`SYSTEM_TOOLS`: `sh`, `cat`, `tar`, `curl`, `python3`…) and nothing
//!   else of `/usr/bin` or `/bin`, so a real `codex` or `claude` there can't
//!   be run by name; a `ps` that lists only the test's own processes (so
//!   nothing can find, or `kill`, any other; Sheepy's STOP, which reads
//!   /proc itself, is built for tests to see only those processes too), and
//!   for the look for another
//!   copy of a conversation just those the test states (`processes`,
//!   `add_process`, `remove_process`), and an `lsof` that answers for those
//!   the files the test states they have open; and an `ssh` that reads only
//!   `<home>/.ssh/config`. `SHELL` reads `<home>/.profile` and never the
//!   system's `/etc/profile`. A program `find_program` finds on this
//!   computer outside a test's folder counts as not found, and so does one
//!   a stand-in machine (`Herdr::machine`, which runs here) finds, whatever
//!   its `.profile` says.
//! - Downloads come from `file://<home>/downloads/<name>`, never the
//!   internet: `herdr-core-install.sh` (herdr-core's installer, run with
//!   `sh`), `encontra/` (a release: `encontra-<target>.tar.gz` and its
//!   `.sha256`), `sheepy-latest.json` (GitHub's latest release) and
//!   `sheepy-install.sh`. Missing, the download fails like a missing page.
//!
//! With no home registered, the home is `/dev/null/no-fake-home-on-this-thread`
//! (`NO_HOME`), which can't exist: reads find nothing and writes fail with
//! "Not a directory".
//!
//! # A herdr-core stand-in: `Herdr`
//!
//! `let herdr = fake::Herdr::new(script);` makes a program that answers as
//! herdr-core for this test's thread until `herdr` is dropped (`hc::bin()`
//! is it). Each call:
//!
//! 1. starts again with only `HOME=<its home>` (`herdr.home()`, empty: like
//!    a machine of its own), `SHELL`, `TMPDIR` and `PATH` as above, and
//!    `HERDR_STAND_IN=<its folder>` (`herdr.dir()`);
//! 2. is recorded, arguments exactly (`herdr.calls()`: one `Vec<String>`
//!    per call, oldest first);
//! 3. for `exec -i` / `exec --stdin`, reads all of its stdin first, at most
//!    8 MB as herdr-core does (more: herdr-core's `invalid_params` error,
//!    exit 6), kept for `herdr.stdin(i)` and given to `script` as its stdin;
//! 4. runs `script` (sh, the call's arguments as `$@`).
//!
//! Answer with the builders in `answer`, not hand-typed JSON:
//! `Herdr::answering(&Exec::exited(0, "hi\n", "").answer())` for
//! `exec --json`, `.raw()` for `exec -i`, `Answer::error(Kind::Unreachable,
//! message, hint)` for herdr-core's errors, `Answer::ok(&json)` for a
//! command's JSON result; `.script()` gives a builder's answer as a script
//! line for a `case "$1" in …` of your own, and `.out()` as an `hc::Out` for
//! a parser's unit test.
//!
//! To test the scripts Sheepy sends to a machine, not only its parsing,
//! `Herdr::machine(others)` plays one: `exec` runs its program here, in the
//! stand-in's home (put the machine's files in `herdr.home()`), and answers
//! in herdr-core's shapes; other calls run the script `others`.
//! `herdr.drop_at(n)` makes the machine unreachable from call `n` on.
//!
//! To test what starts and stops sessions end to end,
//! `Herdr::with_terminals(others)` also keeps terminals: `run` starts its
//! program for real (on a machine in `herdr.home()`, on this computer in
//! the thread's fake home), `get`, `kill`, `rm`, `keep` and `label` answer
//! as herdr-core does, and what each program wrote is `herdr.screen(addr)`.
//! So Sheepy's real helper runs, with stand-in agents a test puts in a
//! home's `bin`.
//!
//! Without a stand-in, `hc::bin()` is `/dev/null/no-herdr-core-stand-in-on-this-thread`
//! (`NO_HERDR`): every call fails with "can't run herdr-core: Not a
//! directory (os error 20)". A stand-in that's dropped before anything ran
//! it or asked for its calls (`let _ = Herdr::new(..)`) fails the test.
//!
//! # Rules
//!
//! - Both are per thread, and either can be replaced or nested: each one,
//!   dropped, unregisters only itself, so the newest one still alive counts.
//!   Work moved to another thread (`tokio::spawn` on a multi-threaded
//!   runtime, `spawn_blocking`, `std::thread::spawn`) has neither. A plain
//!   `#[tokio::test]` runs its tasks on the test's thread.
//! - `Folder::new()` is a fresh private folder (0700, made new, never one
//!   that was there) for anything else a test writes; homes and stand-ins
//!   are made the same way. All three are removed, everything in them,
//!   when dropped, a panic included. Sheepy's own temporary folders
//!   (`hc::PrivateDir::new`) go in the fake home's `.tmp`.
//! - A stand-in's script must not leave processes running when its call
//!   ends (no `&`): nothing stops them. The terminals of
//!   `Herdr::with_terminals` are the exception: each records its program's
//!   pid, and those still running when the stand-in is dropped are killed
//!   with their process group.
//! - `write_program` makes an executable file without the "Text file busy"
//!   race of running a file this process just wrote.
//! - Only the crate's own unit tests (`cargo test` of the library) have the
//!   harness: an integration test (`tests/`), doc test, example or a test
//!   in `main.rs` would link the real `hc::bin()` and home. There are none.
//! - A test starts its own programs with `fake::command`, never
//!   `Command::new`, which would hand them the developer's whole
//!   environment.
//! - Not isolated: what a program finds without `HOME` other than ssh's
//!   config (the account's own `~/.ssh` keys and known hosts, from the
//!   password database), and a program run by absolute path.

use std::cell::{Cell, RefCell};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

/// The home of a thread whose test registered none: under a file, so it
/// can't exist.
pub const NO_HOME: &str = "/dev/null/no-fake-home-on-this-thread";

/// herdr-core for a thread whose test made no stand-in: can't exist either.
pub const NO_HERDR: &str = "/dev/null/no-herdr-core-stand-in-on-this-thread";

/// Where the system tools a test machine has (`SYSTEM_TOOLS`) are looked
/// for. Never on its PATH itself.
const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// The computer's programs a test machine has, by name: linked into the
/// harness's bin from `SYSTEM_PATH` (those this computer has), so these
/// and nothing else of the computer's are on its PATH. No agent (`codex`,
/// `claude`) can be among them. A program that runs others by name
/// (`env`, `xargs`, `python3`) looks on that same PATH.
const SYSTEM_TOOLS: &[&str] = &[
    "sh",
    "bash",
    "dash",
    "zsh",
    "env",
    "true",
    "false",
    "test",
    "[",
    "echo",
    "printf",
    "cat",
    "ls",
    "mkdir",
    "rmdir",
    "mv",
    "rm",
    "cp",
    "ln",
    "chmod",
    "touch",
    "head",
    "tail",
    "wc",
    "tr",
    "sort",
    "uniq",
    "cut",
    "sed",
    "grep",
    "egrep",
    "awk",
    "mawk",
    "gawk",
    "find",
    "xargs",
    "stat",
    "readlink",
    "realpath",
    "dirname",
    "basename",
    "mktemp",
    "sleep",
    "date",
    "id",
    "whoami",
    "hostname",
    "kill",
    "tee",
    "od",
    "dd",
    "cmp",
    "diff",
    "du",
    "df",
    "seq",
    "expr",
    "base64",
    "sha256sum",
    "shasum",
    "md5sum",
    "gzip",
    "gunzip",
    "tar",
    "curl",
    "git",
    "python3",
    "perl",
    "sqlite3",
    "script",
    "timeout",
    "nohup",
    "setsid",
    "tty",
    "stty",
    "which",
    "file",
    "nproc",
    "getconf",
    "locale",
    "iconv",
];

/// The most `exec -i` reads from stdin: `MAX_STDIN` in herdr-core's
/// crates/herdr-core/src/exec.rs (v0.1.21 to v0.1.23).
pub const MAX_STDIN: usize = 8 << 20;

/// The home this thread's test registered, else `NO_HOME`.
pub fn home() -> PathBuf {
    newest(&HOMES).unwrap_or_else(|| PathBuf::from(NO_HOME))
}

/// The stand-in this thread's test made, else `NO_HERDR`.
pub(super) fn bin() -> PathBuf {
    newest(&HERDRS).unwrap_or_else(|| PathBuf::from(NO_HERDR))
}

/// The whole environment of a program run on a test machine whose home is
/// `home`. Its PATH is the harness's bin and the home's `bin`, nothing
/// else; for a home that isn't there (`NO_HOME`), nothing is found on it.
pub fn machine_env(home: &Path) -> [(&'static str, OsString); 6] {
    let mut path = home.join(HARNESS_BIN).into_os_string();
    path.push(":");
    path.push(home.join("bin"));
    [
        ("HOME", home.into()),
        ("SHELL", home.join(LOGIN_SHELL).into()),
        ("TMPDIR", home.join(".tmp").into()),
        ("PATH", path),
        (TEST_PROCESS, std::process::id().to_string().into()),
        (PATIENCE, patience_secs().to_string().into()),
    ]
}

/// How long, at least, Sheepy waits in tests where in real use it would
/// give up sooner: on herdr-core's first answer, on `ssh -G`, on a program
/// it runs here, on herdr-core past a call's own time. Those limits guard
/// against a program that hangs. In tests they'd instead decide whether a
/// test passes, by how busy the computer is: the suite starts hundreds of
/// programs at once, and on a Mac each is scanned before it runs, so one
/// that answers at once can take many seconds. A test of a limit itself
/// asks for the real one with [`impatient`].
pub const PATIENT: std::time::Duration = std::time::Duration::from_secs(120);

/// The environment variable that tells Sheepy's Python helpers the same:
/// the seconds they wait at least (0 when a test is [`impatient`]).
pub const PATIENCE: &str = "SHEEPY_PATIENCE";

thread_local! {
    /// How many [`Impatient`]s this thread's test holds.
    static IMPATIENT: Cell<usize> = const { Cell::new(0) };
}

/// `limit` as Sheepy keeps it in this thread's test: at least [`PATIENT`],
/// or `limit` itself while the test is [`impatient`].
pub fn patience(limit: std::time::Duration) -> std::time::Duration {
    if IMPATIENT.with(Cell::get) > 0 {
        limit
    } else {
        limit.max(PATIENT)
    }
}

fn patience_secs() -> u64 {
    patience(std::time::Duration::ZERO).as_secs()
}

/// Sheepy's real limits for this thread's test, until dropped: for a test
/// of what happens when one runs out. Not `Send`: it can't be dropped on
/// another thread.
pub struct Impatient(std::marker::PhantomData<*const ()>);

pub fn impatient() -> Impatient {
    IMPATIENT.with(|c| c.set(c.get() + 1));
    Impatient(std::marker::PhantomData)
}

impl Drop for Impatient {
    fn drop(&mut self) {
        IMPATIENT.with(|c| c.set(c.get() - 1));
    }
}

/// A program to run on this computer as Sheepy runs one in tests: with only
/// the fake home's environment (`machine_env(home())`). For the programs a
/// test starts itself; `hc::local_command` is this, for tokio.
#[allow(clippy::disallowed_methods)] // The one place a test's programs are made.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    cmd.env_clear().envs(machine_env(&home()));
    cmd
}

/// Where in a test machine's home the harness keeps its own programs,
/// first on its PATH: `ps` and `ssh` that see only the test's own, and
/// links to the [`SYSTEM_TOOLS`].
const HARNESS_BIN: &str = ".harness/bin";

/// A test machine's login shell (its `SHELL`): reads the home's `.profile`
/// and never the computer's own `/etc/profile`, which on macOS puts
/// `/usr/local/bin` (where a real `codex` or `claude` may be) on PATH.
const LOGIN_SHELL: &str = ".harness/login-sh";

/// The variable naming the test process, whose descendants are the only
/// processes a test machine's `ps` lists.
const TEST_PROCESS: &str = "SHEEPY_TEST_PROCESS";

const LOGIN_SH: &str = r#"#!/bin/sh
# The harness's login shell: $HOME/.profile only, never /etc/profile.
c=
while [ $# -gt 0 ]; do
  case $1 in
    --) shift; break ;;
    -*c*) shift; c=${1-}; shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
p=
[ -r "$HOME/.profile" ] && p='. "$HOME/.profile"
'
[ -n "$c" ] || c='exec /bin/sh'
exec /bin/sh -c "$p$c" "$@"
"#;

/// `ps` on a test machine: the system's, for the test process's
/// descendants only (and those of them whose parent has ended since);
/// any other process is as if it weren't there, so no
/// script a test runs can list or signal (`kill $(ps …)`) the developer's.
/// The root is the whole test binary, not the one test: a test can still
/// see the programs other tests running beside it started. But the listing
/// Sheepy's look for another copy of a conversation reads on macOS
/// (`PROCESS_LIST`, lib.rs `RESUMERS`) is the test's own (`processes`), so
/// no test's answer depends on what else runs; nor the age of a process
/// the test states (its etime there, and `ps -o etime= -p <pid>`:
/// `Process::began`), nor its start (`ps -o lstart= -p <pid>`). A process
/// the test started itself and lists has its own age and start, as ps
/// tells them.
const PS: &str = r#"#!/bin/sh
for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done
# The test's own processes, " <pid> " each: those under the test's
# process, and those seen under it before that still run (each one's pid
# and start, noted in ~/.harness/seen): one whose parent ended was given
# to launchd, and is the test's all the same.
ours() {
  "$real" -e -o pid= -o ppid= -o lstart= | awk -v root="$SHEEPY_TEST_PROCESS" -v seen="$HOME/.harness/seen" '
  BEGIN { while ((getline l < seen) > 0) was[l] = 1; close(seen) }
  { up[$1] = $2; pid[NR] = $1; st[$1] = $1 " " $3 " " $4 " " $5 " " $6 " " $7 }
  END {
    for (i = 1; i <= NR; i++) {
      p = pid[i]; q = up[p]; n = 0
      while (q != "" && q != root && q + 0 > 1 && n < 1000) { q = up[q]; n++ }
      if (q == root) {
        printf " %s ", p
        if (!(st[p] in was)) print st[p] >> seen
      } else if (st[p] in was) printf " %s ", p
    }
  }'
}
if [ "$*" = "-ww -A -o pid= -o ppid= -o uid= -o etime= -o args=" ]; then
  [ -f "$HOME/.harness/ps-takes" ] && sleep "$(cat "$HOME/.harness/ps-takes")"
  # Each one's age, [[dd-]hh:]mm:ss, after its uid: as stated, else the
  # system's for one of the test's own, else none (`-`).
  AGES=$("$real" -e -o pid= -o etime=) OURS=$(ours) exec awk -v now="$(date +%s)" -v proc="$HOME/.harness/proc" '
    BEGIN {
      n = split(ENVIRON["AGES"], l, "\n")
      for (i = 1; i <= n; i++) { split(l[i], w, " "); real[w[1]] = w[2] }
    }
    {
      f = proc "/" $1 "/began"; t = ""
      if ((getline t < f) > 0) {
        s = now - t; d = int(s / 86400); s -= d * 86400
        h = int(s / 3600); s -= h * 3600; m = int(s / 60); s -= m * 60
        if (d) e = sprintf("%d-%02d:%02d:%02d", d, h, m, s)
        else if (h) e = sprintf("%02d:%02d:%02d", h, m, s)
        else e = sprintf("%02d:%02d", m, s)
      } else if (index(ENVIRON["OURS"], " " $1 " ") && ($1 in real)) e = real[$1]
      else e = "-"
      close(f)
      rest = $0; sub(/^[^ ]+ [^ ]+ [^ ]+ ?/, "", rest)
      print $1, $2, $3, e, rest
    }' "$HOME/.harness/processes"
fi
# A stated process's start (`lstart`), from when it began.
start_of() {
  t=$(cat "$HOME/.harness/proc/$1/began")
  printf 'Thu Jan  1 %02d:%02d:%02d began %s\n' $((t / 3600 % 24)) $((t / 60 % 60)) $((t % 60)) "$t"
}
# Starts (`-o pid= -o lstart= -p <pid>[,<pid>…]`): a stated process's, one
# of the test's own as the system tells it; else none, and it fails, as
# ps does for a pid it can't find.
if [ "${1-} ${2-} ${3-} ${4-} ${5-}" = "-o pid= -o lstart= -p" ]; then
  ours=$(ours) failed=0
  for p in $(printf '%s' "${6-}" | tr , ' '); do
    if [ -f "$HOME/.harness/proc/$p/began" ]; then printf '%s %s' "$p" "$(start_of "$p")"; echo
    else case $ours in *" $p "*) "$real" -o pid= -o lstart= -p "$p" || failed=1 ;; *) failed=1 ;; esac
    fi
  done
  exit $failed
fi
began=$HOME/.harness/proc/${4-}/began
if [ "${1-} ${2-} ${3-}" = "-o lstart= -p" ] && [ -f "$began" ]; then
  start_of "$4"
  exit 0
fi
if [ "${1-} ${2-} ${3-}" = "-o etime= -p" ] && [ -f "$began" ]; then
  [ -f "$HOME/.harness/ps-takes" ] && sleep "$(cat "$HOME/.harness/ps-takes")"
  # Its age as ps tells it, [[dd-]hh:]mm:ss.
  exec awk -v t="$(cat "$began")" -v now="$(date +%s)" 'BEGIN {
    s = now - t; d = int(s / 86400); s -= d * 86400
    h = int(s / 3600); s -= h * 3600; m = int(s / 60); s -= m * 60
    if (d) printf "%d-%02d:%02d:%02d\n", d, h, m, s
    else if (h) printf "%02d:%02d:%02d\n", h, m, s
    else printf "%02d:%02d\n", m, s }'
fi
ours=$(ours)
prev=
for a in "$@"; do
  if [ "$prev" = -p ]; then
    case $ours in *" $a "*) exec "$real" "$@" ;; *) exit 1 ;; esac
  fi
  prev=$a
done
"$real" -o pid= "$@" | awk -v ours="$ours" 'index(ours, " " $1 " ") { sub(/^ *[0-9]+ /, ""); print }'
"#;

/// `lsof` on a test machine, which answers only what the test states and
/// never asks the system's, so no test reads the computer's processes. Of
/// the processes the test states (`lsof -p <pid>[,<pid>…] -Fn`): the files
/// each has open (`Process::open`), as lsof prints them, `p<pid>`, then
/// `f<fd>` and `n<path>` for each; with `-d cwd` (agents.py, where it
/// works), one's folder (`Process::cwd`). Of any other process, and of a
/// process of another account (as lsof run by an account that isn't root
/// can't read one: Sheepy runs as the person's), nothing, and it fails at
/// the end, as lsof does; anything else fails, saying why. Each call's
/// arguments are noted, a line each (`lsof_calls`).
const LSOF: &str = r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/.harness/lsof-calls"
pids= prev= only=
for a in "$@"; do
  [ "$prev" = -p ] && pids=$a
  [ "$prev" = -d ] && only=$a
  prev=$a
done
no() { echo "lsof (the test harness's): $*" >&2; exit 1; }
[ -n "$pids" ] || no "no process asked"
me=$(id -u)
# Whether stated process folder $1 runs as this account.
ours() { [ "$(sed -n 's/^Uid:[[:space:]]*\([0-9]*\).*/\1/p' "$1/status")" = "$me" ]; }
case $only in
'') unknown=
    for pid in $(printf '%s' "$pids" | tr , ' '); do
      dir=$HOME/.harness/proc/$pid
      [ -d "$dir" ] && ours "$dir" || { unknown="$unknown $pid"; continue; }
      printf 'p%s\n' "$pid"
      for fd in "$dir"/fd/*; do
        [ -L "$fd" ] && printf 'f%s\nn%s\n' "${fd##*/}" "$(readlink "$fd")"
      done
    done
    [ -z "$unknown" ] || no "not processes of this account the test states:$unknown" ;;
cwd) dir=$HOME/.harness/proc/$pids
    [ -d "$dir" ] || no "process $pids isn't one the test states"
    ours "$dir" || no "process $pids is another account's"
    [ -L "$dir/cwd" ] || no "process $pids's folder isn't stated"
    printf 'p%s\nfcwd\nn%s\n' "$pids" "$(readlink "$dir/cwd")" ;;
*) no "-d $only isn't answered" ;;
esac
exit 0
"#;

/// The `ps` arguments of the listing `PS` answers from a test's own list
/// (`processes`).
pub const PROCESS_LIST: &str = "-ww -A -o pid= -o ppid= -o uid= -o etime= -o args=";

/// `uname` on a test machine: the computer's, but for the system's name
/// (`-s`) when the test chose one (`runs_on`).
const UNAME: &str = r#"#!/bin/sh
if [ "$*" = -s ] && [ -f "$HOME/.harness/os" ]; then exec cat "$HOME/.harness/os"; fi
for real in /bin/uname /usr/bin/uname; do [ -x "$real" ] && exec "$real" "$@"; done
exit 127
"#;

/// The calls to `home`'s machine's `lsof` so far, each one's arguments.
pub fn lsof_calls(home: &Path) -> Vec<String> {
    std::fs::read_to_string(home.join(".harness/lsof-calls"))
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

/// From now on, `home`'s machine's `ps` takes `secs` seconds to tell a
/// process's age (`Process::began`).
pub fn ps_takes(home: &Path, secs: u64) {
    std::fs::write(home.join(".harness/ps-takes"), secs.to_string()).unwrap();
}

/// From now on, `home`'s machine says its system is `os` (`uname -s`:
/// "Linux", "Darwin").
pub fn runs_on(home: &Path, os: &str) {
    std::fs::write(home.join(".harness/os"), format!("{os}\n")).unwrap();
}

/// A process in a test machine's own list (`processes`).
pub struct Process<'a> {
    /// Its account's uid: `my_uid()` for this one's.
    pub uid: u32,
    pub pid: u64,
    pub ppid: u64,
    /// Its command line, its arguments split at spaces.
    pub args: &'a str,
    /// When it started, in ticks since boot (Linux's /proc/<pid>/stat
    /// field 22).
    pub start: u64,
    /// It ended, and isn't reaped yet: a zombie, with no command line.
    pub zombie: bool,
    /// The files it has open (Linux's /proc/<pid>/fd, and what `lsof`
    /// answers of it), by path: they needn't be there.
    pub open: &'a [&'a str],
    /// When it started, in seconds since 1970, for its age as `ps -o
    /// etime=` tells it (macOS); else ps tells none.
    pub began: Option<u64>,
    /// The folder it works in (its /proc/<pid>/cwd, and what `lsof -d cwd`
    /// answers of it), if the test states one.
    pub cwd: Option<&'a str>,
}

impl<'a> Process<'a> {
    /// Process `pid` of account `uid`, a child of `ppid`, running `args`,
    /// started at tick 1000 + pid.
    pub fn new(uid: u32, pid: u64, ppid: u64, args: &'a str) -> Process<'a> {
        Process {
            uid,
            pid,
            ppid,
            args,
            start: 1000 + pid,
            zombie: false,
            open: &[],
            began: None,
            cwd: None,
        }
    }
}

/// The uid tests run as, which `id -u` on a test machine prints.
pub fn my_uid() -> u32 {
    // SAFETY: getuid has no preconditions and can't fail (getuid(2)).
    unsafe { libc::getuid() }
}

/// From now on, `home`'s machine runs exactly `list` and its init (pid 1,
/// root's), as the look for another copy of a conversation reads them: in
/// its /proc on Linux (`PROC`: each one's `stat`, `cmdline` and `status`),
/// from `ps` elsewhere (`PROCESS_LIST`).
pub fn processes(home: &Path, list: &[Process]) {
    let init = Process::new(0, 1, 0, "/sbin/init");
    let all: Vec<&Process> = std::iter::once(&init).chain(list).collect();
    let proc = home.join(PROC);
    if proc.exists() {
        std::fs::remove_dir_all(&proc).unwrap();
    }
    let mut lines = String::new();
    for p in all {
        lines.push_str(&write_process(&proc, p));
    }
    std::fs::write(home.join(PROCESSES), lines).unwrap();
}

/// From now on, `home`'s machine also runs `p` (`processes`).
pub fn add_process(home: &Path, p: &Process) {
    let line = write_process(&home.join(PROC), p);
    let mut lines = std::fs::read_to_string(home.join(PROCESSES)).unwrap_or_default();
    lines.push_str(&line);
    std::fs::write(home.join(PROCESSES), lines).unwrap();
}

/// From now on, `home`'s machine no longer runs process `pid`.
pub fn remove_process(home: &Path, pid: u64) {
    let _ = std::fs::remove_dir_all(home.join(PROC).join(pid.to_string()));
    unlist_process(home, pid);
}

/// From now on, `home`'s listing (`processes`) no longer shows process
/// `pid`, as if its command line no longer told what it runs; the process
/// is still there, as it was, to a look at it by its pid.
pub fn unlist_process(home: &Path, pid: u64) {
    let Ok(lines) = std::fs::read_to_string(home.join(PROCESSES)) else {
        return;
    };
    let kept: String = lines
        .lines()
        .filter(|l| l.split(' ').next() != Some(&pid.to_string()))
        .map(|l| format!("{l}\n"))
        .collect();
    std::fs::write(home.join(PROCESSES), kept).unwrap();
}

/// Writes process `p`'s folder in stand-in /proc `proc`: its `ps` line.
fn write_process(proc: &Path, p: &Process) -> String {
    let program = p.args.split(' ').next().unwrap_or("");
    let comm: String = program
        .rsplit('/')
        .next()
        .unwrap_or("")
        .chars()
        .take(15)
        .collect();
    // A zombie's command line is gone: ps shows its name alone.
    let (state, args, shown) = if p.zombie {
        ('Z', "", "<defunct>")
    } else {
        ('S', p.args, p.args)
    };
    let line = format!("{} {} {} {shown}\n", p.pid, p.ppid, p.uid);
    let dir = proc.join(p.pid.to_string());
    std::fs::create_dir_all(&dir).unwrap();
    let stat = format!(
        "{} ({comm}) {state} {} {} {} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 {} 0 0\n",
        p.pid, p.ppid, p.pid, p.pid, p.start
    );
    std::fs::write(dir.join("stat"), stat).unwrap();
    let cmdline: String = args
        .split(' ')
        .filter(|a| !a.is_empty())
        .map(|a| format!("{a}\0"))
        .collect();
    std::fs::write(dir.join("cmdline"), cmdline).unwrap();
    let u = p.uid;
    let status = format!(
        "Name:\t{comm}\nState:\t{state}\nPPid:\t{}\nUid:\t{u}\t{u}\t{u}\t{u}\n",
        p.ppid
    );
    std::fs::write(dir.join("status"), status).unwrap();
    let fd = dir.join("fd");
    std::fs::create_dir_all(&fd).unwrap();
    for (n, path) in p.open.iter().enumerate() {
        std::os::unix::fs::symlink(path, fd.join((n + 3).to_string())).unwrap();
    }
    if let Some(began) = p.began {
        std::fs::write(dir.join("began"), began.to_string()).unwrap();
    }
    if let Some(cwd) = p.cwd {
        std::os::unix::fs::symlink(cwd, dir.join("cwd")).unwrap();
    }
    line
}

/// Where in a test machine's home its own process list is, as `ps` shows
/// it (`processes`).
const PROCESSES: &str = ".harness/processes";

/// Where in a test machine's home its own /proc is (`processes`), which
/// lib.rs `RESUMERS` reads in tests (its `proc_root`).
const PROC: &str = ".harness/proc";

/// `ssh` on a test machine: the home's `~/.ssh/config` only, or none when
/// it has none (ssh finds the account's own through the password database,
/// not `HOME`).
const SSH: &str = r#"#!/bin/sh
config=$HOME/.ssh/config
[ -f "$config" ] || config=none
exec /usr/bin/ssh -F "$config" "$@"
"#;

/// How a test's own folder is named in the temporary folder:
/// `sheepy-test-<random>`.
const TEST_FOLDER: &str = "sheepy-test";

/// Whether `path` is inside a test's own folder (a fake home, a stand-in's,
/// a `Folder`). In tests, a program found anywhere else counts as not
/// found, so no test runs a real `claude` or `codex`. Judged by where the
/// path really leads, `..` and links followed: a link in the harness bin to
/// a system tool isn't one, nor is a path that isn't there.
pub fn is_test_path(path: &str) -> bool {
    let (Ok(path), Ok(temp)) = (
        std::fs::canonicalize(path),
        std::fs::canonicalize(std::env::temp_dir()),
    ) else {
        return false;
    };
    path.strip_prefix(temp)
        .ok()
        .and_then(|rest| rest.components().next())
        .and_then(|first| first.as_os_str().to_str())
        .is_some_and(|name| name.starts_with(&format!("{TEST_FOLDER}-")))
}

/// Where a download named `name` comes from in tests: the fake home's
/// `downloads/` folder.
pub fn download(name: &str) -> String {
    format!("file://{}/downloads/{name}", home().display())
}

/// `text` quoted for sh, whatever it holds.
pub fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Writes an executable file at `path` (mode 0700). Copied into place by
/// another process, so this one never has the program open for writing: a
/// child another test forked meanwhile would keep it open, and running it
/// would fail ("Text file busy"). A link there (a system tool the home
/// links to) is replaced, never written through.
pub fn write_program(path: &Path, text: &str) {
    let mut source = path.as_os_str().to_owned();
    source.push(".text");
    std::fs::write(&source, text).unwrap();
    if path.is_symlink() {
        std::fs::remove_file(path).unwrap();
    }
    // By its path: a home's PATH may not be there yet (this makes it).
    let copied = command("/bin/cp").arg(&source).arg(path).status();
    assert!(
        copied.is_ok_and(|s| s.success()),
        "couldn't make {}",
        path.display()
    );
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}

/// What's registered on a thread, newest last.
struct Registry(RefCell<Vec<Entry>>);

struct Entry {
    id: u64,
    path: PathBuf,
    /// Whether anything asked for it.
    used: Rc<Cell<bool>>,
}

type Slot = &'static std::thread::LocalKey<Registry>;

thread_local! {
    static HOMES: Registry = const { Registry(RefCell::new(Vec::new())) };
    static HERDRS: Registry = const { Registry(RefCell::new(Vec::new())) };
    /// The stand-ins among `HERDRS` that play a machine (`Herdr::machine`).
    static MACHINES: Registry = const { Registry(RefCell::new(Vec::new())) };
}

/// Whether the stand-in answering now plays a machine (`Herdr::machine`),
/// whose programs run on this computer, so its paths are this computer's.
pub fn stand_in_runs_here() -> bool {
    let newest = HERDRS.with(|r| r.0.borrow().last().map(|e| e.path.clone()));
    newest.is_some_and(|herdr| MACHINES.with(|r| r.0.borrow().iter().any(|e| e.path == herdr)))
}

fn newest(slot: Slot) -> Option<PathBuf> {
    slot.with(|r| {
        r.0.borrow().last().map(|e| {
            e.used.set(true);
            e.path.clone()
        })
    })
}

/// A path registered in `slot` on this thread, until dropped. Not `Send`
/// (it holds an `Rc`): it can't be dropped on another thread.
struct Registered {
    slot: Slot,
    id: u64,
    used: Rc<Cell<bool>>,
}

impl Registered {
    fn new(slot: Slot, path: PathBuf) -> Registered {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let used = Rc::new(Cell::new(false));
        slot.with(|r| {
            r.0.borrow_mut().push(Entry {
                id,
                path,
                used: used.clone(),
            })
        });
        Registered { slot, id, used }
    }
}

impl Drop for Registered {
    fn drop(&mut self) {
        let id = self.id;
        // During the thread's own teardown the registry may be gone already.
        let _ = self
            .slot
            .try_with(|r| r.0.borrow_mut().retain(|e| e.id != id));
    }
}

/// Processes a test started and means to see ended, by pid: killed
/// (SIGKILL) if the test fails before they end, so a failed assertion
/// leaves none of them running on the developer's computer. A test that
/// passes has seen them end itself, so nothing is signalled then.
#[derive(Default)]
pub struct EndsOnPanic(RefCell<Vec<libc::pid_t>>);

impl EndsOnPanic {
    /// Adds the process whose pid is `pid` (as text, as a script wrote it).
    pub fn add(&self, pid: &str) {
        self.0
            .borrow_mut()
            .push(pid.trim().parse().expect("a pid is a number"));
    }
}

impl Drop for EndsOnPanic {
    fn drop(&mut self) {
        if std::thread::panicking() {
            for &pid in self.0.borrow().iter() {
                // SAFETY: kill takes two integers and touches no memory.
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
    }
}

/// A fresh folder only this user can enter (0700), made new (never one
/// that was there), and removed with everything in it when dropped, a
/// panic included.
#[must_use = "the folder is removed as soon as this is dropped"]
pub struct Folder {
    dir: crate::hc::PrivateDir,
}

impl Folder {
    /// One in the system's temporary folder (a fake home is one of these).
    pub fn new() -> Folder {
        match crate::hc::PrivateDir::new_in(&std::env::temp_dir(), TEST_FOLDER) {
            Ok(dir) => Folder { dir },
            Err(e) => panic!("can't make a test folder: {e}"),
        }
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// Writes `text` to `rel` inside it, making the folders on the way: its
    /// full path.
    pub fn write(&self, rel: &str, text: &str) -> PathBuf {
        let path = self.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    }
}

impl std::ops::Deref for Folder {
    type Target = Path;
    fn deref(&self) -> &Path {
        self.path()
    }
}

impl AsRef<Path> for Folder {
    fn as_ref(&self) -> &Path {
        self.path()
    }
}

/// A home folder as a machine has one: its temporary files' folder in it.
fn make_home(home: &Path) {
    use std::os::unix::fs::DirBuilderExt;
    let mut dir = std::fs::DirBuilder::new();
    dir.mode(0o700);
    if !home.exists() {
        dir.create(home).unwrap();
    }
    dir.create(home.join(".tmp")).unwrap();
    let bin = home.join(HARNESS_BIN);
    dir.recursive(true).create(&bin).unwrap();
    write_program(&home.join(LOGIN_SHELL), LOGIN_SH);
    for (name, text) in HARNESS_PROGRAMS {
        write_program(&bin.join(name), text);
    }
    processes(home, &[]);
    for name in SYSTEM_TOOLS {
        let real = std::env::split_paths(SYSTEM_PATH)
            .map(|dir| dir.join(name))
            .find(|p| p.is_file());
        if let Some(real) = real {
            std::os::unix::fs::symlink(real, bin.join(name)).unwrap();
        }
    }
}

/// The harness's own programs in a test machine's bin, by name, in place
/// of the system's: none of them is among the `SYSTEM_TOOLS` linked there.
const HARNESS_PROGRAMS: [(&str, &str); 4] =
    [("ps", PS), ("lsof", LSOF), ("ssh", SSH), ("uname", UNAME)];

/// A fake home for this test's thread, until dropped (see the module's
/// docs). Derefs to its path.
#[must_use = "the fake home is gone as soon as this is dropped"]
pub struct Home {
    // Unregistered before its folder goes.
    _registered: Registered,
    folder: Folder,
}

impl Home {
    pub fn new() -> Home {
        let folder = Folder::new();
        make_home(&folder);
        Home {
            _registered: Registered::new(&HOMES, folder.path().to_path_buf()),
            folder,
        }
    }

    pub fn path(&self) -> &Path {
        self.folder.path()
    }

    /// Writes `text` to `rel` in the home, making the folders on the way:
    /// its full path.
    pub fn write(&self, rel: &str, text: &str) -> PathBuf {
        self.folder.write(rel, text)
    }
}

impl std::ops::Deref for Home {
    type Target = Path;
    fn deref(&self) -> &Path {
        self.folder.path()
    }
}

impl AsRef<Path> for Home {
    fn as_ref(&self) -> &Path {
        self.folder.path()
    }
}

/// herdr-core for this test's thread, until dropped (see the module's docs).
#[must_use = "the stand-in is gone as soon as this is dropped"]
pub struct Herdr {
    // Unregistered before its folder goes.
    /// In `MACHINES` too, for one that plays a machine.
    machine: Option<Registered>,
    registered: Registered,
    folder: Folder,
    /// Whether the test asked what it got.
    asked: Cell<bool>,
    /// What starts and waits for the programs of `with_terminals`, a child
    /// of the test process; ended after them.
    holder: Option<std::process::Child>,
}

impl Herdr {
    /// A stand-in that runs `script` (sh, the call's arguments as `$@`).
    pub fn new(script: &str) -> Herdr {
        let folder = Folder::new();
        for part in ["calls", "stdin", "work"] {
            std::fs::create_dir(folder.join(part)).unwrap();
        }
        make_home(&folder.join("home"));
        let program = folder.join("herdr-core");
        write_program(&program, &format!("{}{script}\n", preamble(&folder)));
        Herdr {
            machine: None,
            registered: Registered::new(&HERDRS, program),
            folder,
            asked: Cell::new(false),
            holder: None,
        }
    }

    /// In front of a real herdr-core, `hc` (the real-*.sh scripts' own,
    /// isolated): each command Sheepy gives it is added to the file
    /// SHEEPY_REAL_ARGV_LOG names, when it's set (its words each ended by
    /// \x1f, a command a line), for scripts/herdr-core-interface.mjs to
    /// check that each part of herdr-core Sheepy relies on was given the
    /// real one. With SHEEPY_REAL_BREAK naming a break, each goes through
    /// scripts/herdr-core-break.py instead, which makes the real one
    /// incompatible on purpose, to show the real tests catch it.
    pub fn real(hc: &str) -> Herdr {
        let log = std::env::var("SHEEPY_REAL_ARGV_LOG").unwrap_or_else(|_| "/dev/null".into());
        let q = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
        // The break's own notes go in this stand-in's folder ($d).
        let to = match std::env::var("SHEEPY_REAL_BREAK") {
            Ok(kind) if !kind.is_empty() => format!(
                "/usr/bin/env python3 -I {} {} \"$d\" {}",
                q(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../scripts/herdr-core-break.py"
                )),
                q(&kind),
                q(hc)
            ),
            _ => q(hc),
        };
        Herdr::new(&format!(
            "for a in \"$@\"; do printf '%s\\037' \"$a\"; done >> {log}; echo >> {log}\nexec {to} \"$@\"",
            log = q(&log),
        ))
    }

    /// A stand-in that plays a machine: `exec` (`--json`, or `-i` and raw,
    /// on any `--on`) runs its program here, in the stand-in's own home and
    /// environment (`herdr.home()`, like a machine of its own), and answers
    /// as herdr-core does: the result's JSON (`answer::Exec`), or the raw
    /// output and code; one argument with spaces or shell signs is a shell
    /// line (`sh -c`); a program that isn't there is herdr-core's
    /// `spawn_failed` error. So the scripts Sheepy sends to a machine run
    /// for real against files a test puts in `herdr.home()`. Not played:
    /// `--timeout` (nothing is ended), truncation, and an exit code above
    /// 128 reads as a signal. Any other call runs `others`, a script like
    /// `new`'s; "" answers it with a `usage` error. A machine can drop
    /// (`drop_at`).
    pub fn machine(others: &str) -> Herdr {
        Herdr::machine_script(others, "")
    }

    /// A stand-in that plays herdr-core with terminals, on this computer and
    /// on machines: `exec` as `machine` does, and `run`, `ls`, `get`, `kill`,
    /// `rm`, `keep` and `label` keep terminals as herdr-core does (answers in
    /// its shapes: the terminal's record; `run`'s and `ls`'s summary of
    /// each, without argv, labels or pid; its errors `spawn_failed`,
    /// `not_found`, `live`, `invalid_params`, `usage` and `unavailable`, for
    /// a machine that dropped or a lost reply), and `events --json` gives
    /// its snapshot, then each label change as it comes. What's in front of
    /// a terminal shows only once herdr-core would have looked
    /// (`front_unseen`). As in
    /// herdr-core: a kept terminal (`--keep`) whose program dies by a
    /// signal (not `kill`) gets a shell in its place, its argv the shell's
    /// (`["sh"]`), and stays live; a program that exits with a code, or is
    /// killed, finishes it, kept or not; `keep` refuses a terminal that
    /// isn't live. `ls` (`--all`, `--label k=v`, `--on m`) lists only the
    /// machines that have terminals, by name and state (`unreachable` while
    /// dropped, without their terminals); with `--on`, only that machine's,
    /// or its error. `run` starts its program for real, in its own process
    /// group, with no terminal: on a machine (`--on m`, address `m/t<n>`) in
    /// the stand-in's home (`herdr.home()`), on this computer (address
    /// `t<n>`) in the fake home this thread had when the stand-in was made,
    /// as herdr-core's terminals share this computer's home. Each one's
    /// environment is that home's `machine_env`, its PATH `terminal_path`'s
    /// when given; its output is kept (`screen`). The programs are started
    /// by a holder the stand-in keeps (`terminals.py hold`), a child of the
    /// test process, so they are the test's own: the harness's `ps` lists
    /// them, and Sheepy's scripts can find and stop them. `kill` sends
    /// hangup, then terminate, then kill, as herdr-core does. A missing
    /// program or folder fails as herdr-core says it ("cannot start
    /// \"python3\": No such file or directory (os error 2)"). Terminals
    /// still running when the stand-in is dropped are killed, by their
    /// recorded process group. Not played: a pty (the program's output is a
    /// file; what's in front is the program it started, else `in_front`'s),
    /// a real shell for `--keep` (its stand-in reads nothing) and the
    /// pause before it starts, OSC 7577 resumes, a slow machine (but for its
    /// list, `slow_list`), templates, waits, events but label changes, a
    /// shell's jobs. Any other call runs `others`, as `machine`'s do.
    pub fn with_terminals(others: &str) -> Herdr {
        let mut herdr = Herdr::machine_script(
            others,
            r#"case $1 in run|ls|get|kill|rm|keep|label|events) HERDR_CALL=$n exec python3 -I "$d/terminals.py" "$@" ;; esac
"#,
        );
        let dir = herdr.folder.path().to_path_buf();
        let script = dir.join("terminals.py");
        std::fs::write(&script, TERMINALS).unwrap();
        std::fs::create_dir(dir.join("terminals")).unwrap();
        let env_of = |home: &Path| -> serde_json::Value {
            machine_env(home)
                .iter()
                .map(|(k, v)| {
                    (
                        k.to_string(),
                        v.to_str().expect("a test path is text").into(),
                    )
                })
                .collect::<serde_json::Map<_, _>>()
                .into()
        };
        let machine_home = dir.join("home");
        // The machine's own herdr-core, as Sheepy finds it there
        // (`~/.local/bin/herdr-core`, where its installer puts it): its
        // `ls`. No `hc` beside it, as the installer leaves it on a machine
        // that has another `hc` (install.sh, machines.rs).
        let bin = machine_home.join(".local").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        write_program(&bin.join("herdr-core"), MACHINE_HERDR_CORE);
        let envs = serde_json::json!({"here": env_of(&home()), "machine": env_of(&machine_home)});
        std::fs::write(dir.join("terminal-env.json"), envs.to_string()).unwrap();
        // In the stand-in's own environment, as its calls are.
        let holder = command("python3")
            .arg("-I")
            .arg(&script)
            .arg("hold")
            .envs(machine_env(&machine_home))
            .env("HERDR_STAND_IN", &dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("python3 for the stand-in's terminals");
        herdr.holder = Some(holder);
        herdr
    }

    fn machine_script(others: &str, before: &str) -> Herdr {
        let missing = answer::Answer::error(
            answer::Kind::SpawnFailed,
            "cannot start PROGRAM: No such file or directory (os error 2)",
            "",
        )
        .script()
        .replace("PROGRAM", "'\"$1\"'");
        let others = if others.is_empty() {
            answer::Answer::error(
                answer::Kind::Usage,
                "the stand-in machine only runs exec",
                "",
            )
            .script()
        } else {
            others.to_string()
        };
        let unreachable = unreachable_answer()
            .script()
            .replace("MACHINE", "'\"$on\"'");
        let lost = lost_answer().script().replace("MACHINE", "'\"$on\"'");
        let mut herdr = Herdr::new(&format!(
            r#"if [ -f "$d/drop-on" ] && [ ! -f "$d/drop-at" ]; then read -r drop_cmd drop_after < "$d/drop-on"; [ "$1" = "$drop_cmd" ] && echo $((n + drop_after)) > "$d/drop-at"; fi
if [ -f "$d/drop-on-argument" ] && [ ! -f "$d/drop-at" ]; then drop_text=$(cat "$d/drop-on-argument"); for a in "$@"; do case $a in *"$drop_text"*) echo "$n" > "$d/drop-at"; break ;; esac; done; fi
line="$*"
for f in drop lose delay; do
  [ -f "$d/$f-on-call" ] || continue
  IFS= read -r words < "$d/$f-on-call"
  case $line in "$words"*) mkdir "$d/$f-on-call.came" 2> /dev/null || continue; echo "$n" > "$d/$f-on-call.came/n" ;; *) continue ;; esac
  case $f in drop) echo "$n" > "$d/drop-at" ;; lose) echo "$n" > "$d/lose-at" ;; delay) echo "$n $(sed -n 2p "$d/delay-on-call")" > "$d/delay-at" ;; esac
done
{before}if [ "$1" = exec ]; then
  shift; json=0; on=
  while [ $# -gt 0 ]; do
    case $1 in --) shift; break ;; --json) json=1 ;; --on) on=$2; shift ;; --timeout|--cwd|--env) shift ;; esac
    shift
  done
  export HERDR_STAND_IN_ON="$on"
  if [ -n "$on" ] && [ -f "$d/drop-at" ] && [ "$n" -ge "$(cat "$d/drop-at")" ] && {{ [ ! -f "$d/drop-for" ] || [ "$n" -lt $(( $(cat "$d/drop-at") + $(cat "$d/drop-for") )) ]; }}; then {unreachable}; fi
  # As `lose_reply_at` and `delay_at` say: carried out, then its reply lost, or late.
  lose=; [ -n "$on" ] && [ "$(cat "$d/lose-at" 2>/dev/null)" = "$n" ] && lose=1
  late=; if [ -f "$d/delay-at" ]; then read -r late_n late_s < "$d/delay-at"; [ "$late_n" = "$n" ] && late=$late_s; fi
  cd "$HOME" || exit 1
  if [ $# = 1 ]; then case $1 in *[[:space:]\;\|\&\<\>\$\`\*\?\(\)\{{\}}~\'\"]*) set -- sh -c "$1" ;; esac; fi
  command -v -- "$1" > /dev/null 2>&1 || {{ {missing}; }}
  [ "$reads" = 1 ] || exec < /dev/null
  if [ "$json" != 1 ]; then
    [ -n "$lose$late" ] || {{ "$@"; exit; }}
    ("$@") > "$w/out" 2> "$w/err"; s=$?
    [ -z "$late" ] || sleep "$late"
    [ -z "$lose" ] || {{ {lost}; }}
    cat "$w/out"; cat "$w/err" >&2; exit $s
  fi
  (exec "$@" > "$w/out" 2> "$w/err") 2> /dev/null; s=$?
  code=$s; signal=null
  if [ $s -gt 128 ] && [ $s -le 192 ]; then code=null; signal=$((s - 128)); fi
  [ -z "$late" ] || sleep "$late"
  [ -z "$lose" ] || {{ {lost}; }}
  printf '{{"code":%s,"ms":{ms},"signal":%s,"stderr":"%s","stdout":"%s","timed_out":false,"truncated":false}}\n' "$code" "$signal" "$(base64 < "$w/err" | tr -d '\n')" "$(base64 < "$w/out" | tr -d '\n')"
  exit 0
fi
{others}"#,
            ms = answer::MS,
        ));
        herdr.machine = Some(Registered::new(&MACHINES, herdr.folder.join("herdr-core")));
        herdr
    }

    /// From now on, an `exec -i` call reads none of its input and never
    /// ends, its input left open: herdr-core still reaching the machine,
    /// or stuck.
    pub fn stall_before_reading(&self) {
        std::fs::write(self.dir().join("stalls"), "").unwrap();
    }

    /// From call `call` on (counted from 0, as in `calls`), every call for a
    /// machine (`--on m`, or an address `m/t<n>`) fails as herdr-core says a
    /// machine it can't reach does (`unreachable_answer`): the machine
    /// dropped. Calls for this computer go on.
    pub fn drop_at(&self, call: usize) {
        std::fs::write(self.dir().join("drop-at"), call.to_string()).unwrap();
    }

    /// The machine drops (as `drop_at`) at the first call of `command`
    /// (`run`, `exec`…) from now on, or `after` calls later: whatever came
    /// before it.
    pub fn drop_on(&self, command: &str, after: usize) {
        std::fs::write(self.dir().join("drop-on"), format!("{command} {after}\n")).unwrap();
    }

    /// The machine drops (as `drop_at`) at the first call from now on one of
    /// whose arguments has `text` in it (a script Sheepy sends there), that
    /// call included: it never runs.
    pub fn drop_on_argument(&self, text: &str) {
        std::fs::write(self.dir().join("drop-on-argument"), text).unwrap();
    }

    /// Once it has dropped, the machine is back after `calls` calls (of
    /// anything, this computer's too): a blip.
    pub fn drop_for(&self, calls: usize) {
        std::fs::write(self.dir().join("drop-for"), calls.to_string()).unwrap();
    }

    /// The next `run` on a machine (`with_terminals`) starts its terminal,
    /// then its reply is lost on a dropped line: it answers herdr-core's
    /// `unavailable` "lost the line" (crates/herdr-core/src/remote.rs:165).
    pub fn lose_reply(&self) {
        std::fs::write(self.dir().join("lose-reply"), "").unwrap();
    }

    /// Call `call` (counted from 0, as in `calls`), when it's for a machine
    /// (`--on m`, or an address `m/t<n>`; `exec`, and `with_terminals`'s
    /// own), is carried out there, then its reply is lost on a line that
    /// dropped: herdr-core's `unavailable` "lost the line"
    /// (`lost_answer`). What it did, it did.
    pub fn lose_reply_at(&self, call: usize) {
        std::fs::write(self.dir().join("lose-at"), call.to_string()).unwrap();
    }

    /// Call `call` (as `lose_reply_at` counts them, for this computer too) is
    /// carried out, then answers `secs` late: what it did can be seen
    /// (`events`, `get`) before its reply comes.
    pub fn delay_at(&self, call: usize, secs: f64) {
        std::fs::write(self.dir().join("delay-at"), format!("{call} {secs}\n")).unwrap();
    }

    /// The first call from now on whose words, joined by spaces, start with
    /// `words` is the one `drop_at` drops the machine at (`drop_for` still
    /// says for how long): a call picked by what it is, not when it comes,
    /// for calls Sheepy makes at once. Its number is noted when it comes
    /// (`came`).
    pub fn drop_on_call(&self, words: &str) {
        std::fs::write(self.dir().join("drop-on-call"), format!("{words}\n")).unwrap();
    }

    /// As `drop_on_call`, for `lose_reply_at`.
    pub fn lose_reply_on_call(&self, words: &str) {
        std::fs::write(self.dir().join("lose-on-call"), format!("{words}\n")).unwrap();
    }

    /// As `drop_on_call`, for `delay_at`.
    pub fn delay_on_call(&self, words: &str, secs: f64) {
        std::fs::write(
            self.dir().join("delay-on-call"),
            format!("{words}\n{secs}\n"),
        )
        .unwrap();
    }

    /// The call `drop_on_call`, `lose_reply_on_call` or `delay_on_call`
    /// picked, once it has come: its number.
    pub fn came(&self) -> Option<usize> {
        ["drop", "lose", "delay"].iter().find_map(|f| {
            let n = self.dir().join(format!("{f}-on-call.came")).join("n");
            std::fs::read_to_string(n).ok()?.trim().parse().ok()
        })
    }

    /// The machine answers the list of every machine too slowly from now
    /// on: that list leaves its terminals out and still shows it
    /// `connected`, as herdr-core's does after the 3 s it gives each one
    /// (crates/herdr-core/src/api.rs:359-368). Asked alone (`ls --on`), it
    /// answers.
    pub fn slow_list(&self) {
        std::fs::write(self.dir().join("slow-list"), "").unwrap();
    }

    /// From now on, `ls` takes `--on`, as herdr-core does after 0.1.23
    /// (`ls --on m`: m's list alone, or its error). Without it, as 0.1.23:
    /// clap's usage error "unexpected argument '--on' found", exit 2.
    pub fn ls_on(&self) {
        std::fs::write(self.dir().join("ls-on"), "").unwrap();
    }

    /// From now on, terminal `address`'s record (`get`) answers a second
    /// late: after the others asked at once.
    pub fn slow_get(&self, address: &str) {
        std::fs::write(self.dir().join("slow-get"), address).unwrap();
    }

    /// From now on, terminal `address`'s record (`with_terminals`) has
    /// process `pid`, started as `argv`, in front, as herdr-core reads a
    /// terminal's foreground process group leader (foreground.rs:11-20): a
    /// program the person started in its shell, which the stand-in, with no
    /// pty, can't start itself.
    pub fn in_front(&self, address: &str, pid: u32, argv: &[&str]) {
        self.put_in_front(address, pid, None, argv);
    }

    /// As `in_front`, with the name the system gives it (`comm` on Linux,
    /// `proc_name` on macOS, foreground.rs:22-35, 111-119), which needn't be
    /// its program's file: `node` for a program in JavaScript, say.
    pub fn in_front_as(&self, address: &str, pid: u32, name: &str, argv: &[&str]) {
        self.put_in_front(address, pid, Some(name), argv);
    }

    fn put_in_front(&self, address: &str, pid: u32, name: Option<&str>, argv: &[&str]) {
        let front = serde_json::json!([argv, pid, name]).to_string();
        std::fs::write(self.terminal_dir(address).join("front"), front).unwrap();
    }

    /// What `in_front` put in front of terminal `address` is gone (the
    /// person quit it): its own program is in front again.
    pub fn out_of_front(&self, address: &str) {
        std::fs::remove_file(self.terminal_dir(address).join("front")).unwrap();
    }

    /// The folder of terminal `address`, one the stand-in started.
    fn terminal_dir(&self, address: &str) -> PathBuf {
        let terminals = std::fs::read_dir(self.dir().join("terminals")).unwrap();
        terminals
            .flatten()
            .map(|e| e.path())
            .find(|t| std::fs::read_to_string(t.join("address")).is_ok_and(|a| a == address))
            .expect("a terminal the stand-in started")
    }

    /// From now on, herdr-core doesn't look at what's in front of a program
    /// that starts (`look_later` in TERMINALS), until `front_seen`: their
    /// records have nothing in front, as a terminal has in its first moments
    /// (terminals.rs:321, foreground.rs:225-231) and just after a loss
    /// (terminals.rs:375). Programs it has looked at keep what it saw.
    pub fn front_unseen(&self) {
        std::fs::write(self.dir().join("front-unseen"), "").unwrap();
    }

    /// herdr-core looks at what's in front again (`front_unseen`).
    pub fn front_seen(&self) {
        let _ = std::fs::remove_file(self.dir().join("front-unseen"));
    }

    /// The machine is back, for good: no drop, lost reply or delay is set
    /// any more.
    pub fn reconnect(&self) {
        for name in [
            "drop-at",
            "drop-on",
            "drop-on-argument",
            "drop-for",
            "lose-at",
            "delay-at",
            "drop-on-call",
            "lose-on-call",
            "delay-on-call",
        ] {
            let _ = std::fs::remove_file(self.dir().join(name));
        }
        for came in [
            "drop-on-call.came",
            "lose-on-call.came",
            "delay-on-call.came",
        ] {
            let _ = std::fs::remove_dir_all(self.dir().join(came));
        }
    }

    /// The PATH of the programs `run` starts from now on (`with_terminals`),
    /// in place of a machine's: a machine without python3, say.
    pub fn terminal_path(&self, path: &str) {
        std::fs::write(self.dir().join("terminal-path"), path).unwrap();
    }

    /// What terminal `address`'s program has written so far (its stdout and
    /// stderr), "" when it's none of this stand-in's.
    pub fn screen(&self, address: &str) -> String {
        let Ok(all) = std::fs::read_dir(self.dir().join("terminals")) else {
            return String::new();
        };
        all.filter_map(|e| e.ok().map(|e| e.path()))
            .find(|t| std::fs::read_to_string(t.join("address")).is_ok_and(|a| a == address))
            .and_then(|t| std::fs::read_to_string(t.join("screen")).ok())
            .unwrap_or_default()
    }

    /// A stand-in that gives `answer` to every call.
    pub fn answering(answer: &answer::Answer) -> Herdr {
        Herdr::new(&answer.script())
    }

    /// Its folder: `$HERDR_STAND_IN` in its script, where it can keep files.
    pub fn dir(&self) -> &Path {
        self.asked.set(true);
        self.folder.path()
    }

    /// Its machine's home folder: `$HOME` in its script.
    pub fn home(&self) -> PathBuf {
        self.dir().join("home")
    }

    /// The calls it got, oldest first: each one's arguments exactly.
    pub fn calls(&self) -> Vec<Vec<String>> {
        let mut numbered: Vec<(u64, PathBuf)> = std::fs::read_dir(self.dir().join("calls"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter_map(|p| Some((p.file_name()?.to_str()?.parse().ok()?, p)))
            .collect();
        numbered.sort();
        numbered
            .into_iter()
            .map(|(_, call)| {
                // Each is linked into place whole: never half of one.
                let argv =
                    String::from_utf8(std::fs::read(call).unwrap()).expect("arguments are text");
                argv.split_terminator('\0').map(String::from).collect()
            })
            .collect()
    }

    /// What call `i` (from 0, as in `calls`) read from its stdin, when it was
    /// an `exec -i`.
    pub fn stdin(&self, i: usize) -> Option<Vec<u8>> {
        std::fs::read(self.dir().join(format!("stdin/{i}"))).ok()
    }
}

impl Drop for Herdr {
    fn drop(&mut self) {
        // The holder notes each program's end, so it goes after them.
        end_terminals(self.folder.path());
        if let Some(holder) = &mut self.holder {
            let _ = holder.kill();
            let _ = holder.wait();
        }
        if !std::thread::panicking() && !self.registered.used.get() && !self.asked.get() {
            panic!(
                "a herdr-core stand-in went unused: nothing ran it and the test didn't look at \
                 its calls (was it `let _ = Herdr::new(..)`, dropped at once? name it `_herdr`)"
            );
        }
    }
}

/// Kills the process group of every terminal a stand-in in `dir` started
/// that hasn't ended (each recorded its program's pid, its group's leader),
/// and waits for each to end, so no test leaves a program running. Keep goes
/// off first, so no shell takes a killed program's place.
fn end_terminals(dir: &Path) {
    let Ok(all) = std::fs::read_dir(dir.join("terminals")) else {
        return;
    };
    let running: Vec<PathBuf> = all
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|t| !t.join("exit").exists())
        .collect();
    for t in &running {
        let _ = std::fs::remove_file(t.join("keep"));
    }
    for t in &running {
        if let Some(group) = std::fs::read_to_string(t.join("pid"))
            .ok()
            .and_then(|p| p.trim().parse::<libc::pid_t>().ok())
            .filter(|p| *p > 1)
        {
            // SAFETY: killpg takes two integers and touches no memory.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
    }
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while running.iter().any(|t| !t.join("exit").exists()) && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

/// What herdr-core says of a call for a machine whose line is down, named
/// MACHINE: `unavailable`, with why it last couldn't dial it, here an ssh
/// that was refused (crates/herdr-core/src/remote/route.rs:436-440; the why
/// is the dial's error, remote.rs:468 and machines.rs:285-292).
pub fn unreachable_answer() -> answer::Answer {
    answer::Answer::error(
        answer::Kind::Unavailable,
        "MACHINE is unreachable: cannot reach MACHINE: ssh: connect to host MACHINE port 22: Connection refused",
        "hc machine ls shows when it comes back",
    )
}

/// What herdr-core says of a call for machine MACHINE whose line dropped
/// after the call went through: `unavailable`, and that it may have
/// happened (crates/herdr-core/src/remote.rs:143-147).
pub fn lost_answer() -> answer::Answer {
    answer::Answer::error(
        answer::Kind::Unavailable,
        "lost the line to MACHINE during the call",
        "it may have happened there; check, then retry",
    )
}

/// The terminals of `Herdr::with_terminals`: `run`, `ls`, `get`, `kill`,
/// `rm`, `keep` and `label` as herdr-core answers them
/// (crates/herdr-core/src/api.rs terminal_rm, terminals.rs resolve,
/// api/run.rs, holder.rs; the record is its `Terminal`, the list its
/// `ListResult`, schema/hc.openrpc.json). Python 3.7, standard library.
/// Each terminal is a folder in `terminals/`: its address, argv (the
/// shell's once a shell took its program's place), cwd, env, labels,
/// `keep` while it's kept, `killed` once `kill` ended it, `start` once the
/// holder may start it, the pid of what runs there, its exit (a negative
/// number: the signal that ended it) once it ended, and its screen (what
/// it wrote). `hold` is the holder, which the
/// stand-in starts itself: it starts each program and waits for it.
/// The herdr-core on a stand-in machine of `Herdr::with_terminals`, in its
/// home's `.local/bin`: `ls` answers that machine's own list (the machine
/// the `exec --on` that runs it went to, `HERDR_STAND_IN_ON`), as its
/// herdr-core would; anything else is its usage error.
const MACHINE_HERDR_CORE: &str = r#"#!/bin/sh
[ "$1" = ls ] || { echo '{"error":{"hint":"","kind":"usage","message":"the stand-in machine herdr-core only lists"}}' >&2; exit 2; }
shift
exec python3 -I "$HERDR_STAND_IN/terminals.py" ls --as "$HERDR_STAND_IN_ON" "$@"
"#;

const TERMINALS: &str = r#"
import contextlib, io, json, os, signal, subprocess, sys, threading, time
d = os.environ["HERDR_STAND_IN"]
args = sys.argv[1:]
cmd = args.pop(0)
# What takes the place of a kept terminal's program lost to a signal, as
# herdr-core's --keep gives the person a shell there (kept.rs:63-64, :122):
# it runs until it's killed (or the holder, its parent, is gone). Python,
# so it needs no PATH; its argv shows as SHELL_ARGV.
KEEP_SHELL = [sys.executable, "-I", "-c", "import os, time\np = os.getppid()\nwhile os.getppid() == p: time.sleep(0.2)"]
SHELL_ARGV = ["sh"]
# How long after a program starts the stand-in first looks at what's in
# front (`look_later`): shorter than herdr-core's 500 ms, so tests are quick.
LOOK_SECS = 0.1
# How long a slow terminal's record takes (`slow_get`): the others', asked
# at once, come first.
SLOW_GET_SECS = 1.0

def compact(v):
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

def fail(kind, message, hint, code):
    sys.stderr.write(compact({"error": {"hint": hint, "kind": kind, "message": message}}) + "\n")
    sys.exit(code)

def read(path, default=None):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default

def write(path, text):
    with open(path + ".part", "w") as f:
        f.write(text)
    os.replace(path + ".part", path)

def is_dropped():
    # The machines are away from call drop-at on, for drop-for calls when given.
    start = read(os.path.join(d, "drop-at"))
    if start is None:
        return False
    n, start, span = int(os.environ["HERDR_CALL"]), int(start), read(os.path.join(d, "drop-for"))
    return n >= start and (span is None or n < start + int(span))

def dropped(machine):
    if machine and is_dropped():
        # As `unreachable_answer`: the line is down (remote/route.rs:436-440).
        fail("unavailable", "%s is unreachable: cannot reach %s: ssh: connect to host %s port 22: Connection refused"
             % (machine, machine, machine), "hc machine ls shows when it comes back", 5)

def find(address):
    machine, _, local = address.rpartition("/")
    dropped(machine)
    for name in os.listdir(os.path.join(d, "terminals")):
        t = os.path.join(d, "terminals", name)
        if read(os.path.join(t, "address")) == address and not os.path.exists(os.path.join(t, "removed")):
            return t
    fail("not_found", "no terminal %s" % json.dumps(local), "see `hc ls --all`", 3)

def record(t):
    pid = read(os.path.join(t, "pid"))
    end = read(os.path.join(t, "exit"))
    live = end is None
    code = signal_ = None
    if not live:
        n = int(end)
        code, signal_ = (n, None) if n >= 0 else (None, -n)
    argv = json.loads(read(os.path.join(t, "argv")))
    cwd = read(os.path.join(t, "cwd"))
    reason = None if live else ("killed" if os.path.exists(os.path.join(t, "killed")) else "exited")
    return {"address": read(os.path.join(t, "address")), "argv": argv, "cols": 80, "rows": 24,
            "created_ms": int(read(os.path.join(t, "created_ms"))), "cwd": cwd,
            "exit_code": code, "signal": signal_, "state": "live" if live else "finished", "reason": reason,
            "finished_ms": None if live else int(os.path.getmtime(os.path.join(t, "exit")) * 1000),
            "foreground": front(t, argv, cwd, pid) if live and pid and read(os.path.join(t, "looked")) == pid else None,
            "keep": os.path.exists(os.path.join(t, "keep")), "labels": json.loads(read(os.path.join(t, "labels"))),
            "name": None, "parent": None, "pid": int(pid) if pid else None, "screen": "exact", "turn": 0}

def front(t, argv, cwd, pid):
    # What's in front once herdr-core has looked (foreground.rs:11-20): its
    # own program, named by its program's file, or what the test says the
    # person started in its shell (`in_front`), named as the test says.
    said = read(os.path.join(t, "front"))
    name = None
    if said is not None:
        argv, pid, name = json.loads(said)
    return {"argv": argv, "cwd": cwd, "name": name if name is not None else os.path.basename(argv[0]),
            "pid": int(pid)}

def look_later(t, pid):
    # herdr-core reads what's in front only after a pause (500 ms by
    # default, foreground.rs:225-231): a terminal starts with nothing in
    # front (terminals.rs:321), and a loss clears it (terminals.rs:375), so
    # the shell that takes a program's place has none at first either. The
    # stand-in looks LOOK_SECS after each program starts, and not at all
    # while the test holds it off (`front_unseen`).
    time.sleep(LOOK_SECS)
    while os.path.exists(os.path.join(d, "front-unseen")) and read(os.path.join(t, "pid")) == pid:
        time.sleep(0.01)
    if read(os.path.join(t, "pid")) == pid:
        write(os.path.join(t, "looked"), pid)

def short(r):
    # A terminal as `ls --json` prints it: the facts an agent acts on, no
    # argv, labels or pid (cli/output.rs:147-160, `short`).
    keep = ["address", "name", "template", "parent", "state", "turn", "exit_code", "signal", "reason", "cwd"]
    out = {k: r[k] for k in keep if r.get(k) is not None}
    out["agent"] = os.path.basename(r["argv"][0]) if r["argv"] else ""
    if r["labels"].get("where"):
        out["where"] = r["labels"]["where"]
    return out

def ended(t, pid, secs):
    # The program that had `pid` ended: the terminal finished, or a shell
    # took its place (kept, and lost to a signal).
    def over():
        return os.path.exists(os.path.join(t, "exit")) or read(os.path.join(t, "pid")) != pid
    until = time.time() + secs
    while not over() and time.time() < until:
        time.sleep(0.01)
    return over()

def found(program, path):
    if "/" in program:
        return os.path.isfile(program) and os.access(program, os.X_OK)
    return any(os.path.isfile(os.path.join(p, program)) and os.access(os.path.join(p, program), os.X_OK)
               for p in path.split(":") if p)

def run():
    on, cwd, labels, keep, argv = None, None, {}, False, []
    while args:
        a = args.pop(0)
        if a == "--":
            argv = args[:]
            break
        if a == "--on":
            on = args.pop(0)
        elif a == "--cwd":
            cwd = args.pop(0)
        elif a == "--label":
            k, _, v = args.pop(0).partition("=")
            labels[k] = v
        elif a == "--keep":
            keep = True
        elif a in ("--name", "--parent", "--timeout"):
            args.pop(0)
    dropped(on)
    env = json.loads(read(os.path.join(d, "terminal-env.json")))["machine" if on else "here"]
    env["PATH"] = read(os.path.join(d, "terminal-path")) or env["PATH"]
    cwd = cwd or env["HOME"]
    if not argv:
        fail("usage", "the stand-in starts programs, not a machine's shell", "", 2)
    if not os.path.isdir(cwd) or not found(argv[0], env["PATH"]):
        fail("spawn_failed", "cannot start %s: No such file or directory (os error 2)" % json.dumps(argv[0]),
             "check the program name and cwd", 1)
    n = 1
    while True:
        t = os.path.join(d, "terminals", str(n))
        try:
            os.mkdir(t)
            break
        except FileExistsError:
            n += 1
    address = "%s/t%d" % (on, n) if on else "t%d" % n
    write(os.path.join(t, "argv"), json.dumps(argv))
    write(os.path.join(t, "cwd"), cwd)
    write(os.path.join(t, "env"), json.dumps(env))
    write(os.path.join(t, "labels"), json.dumps(labels))
    write(os.path.join(t, "created_ms"), str(int(time.time() * 1000)))
    if keep:
        write(os.path.join(t, "keep"), "")
    write(os.path.join(t, "address"), address)
    write(os.path.join(t, "start"), "")
    until = time.time() + 5
    while not os.path.exists(os.path.join(t, "pid")) and time.time() < until:
        time.sleep(0.005)
    if on and os.path.exists(os.path.join(d, "lose-reply")):
        # Started there, and the line dropped before the reply came back.
        os.remove(os.path.join(d, "lose-reply"))
        fail("unavailable", "lost the line to %s during the call" % on, "it may have happened there; check, then retry", 5)
    # Summed up, as `ls` does: no pid, argv or labels (cli.rs:449-478).
    print(compact(short(record(t))))

def kill():
    # Killed finishes a terminal, kept or not (runtime.rs:371-372,
    # terminals.rs:351-356): a shell that took its program's place just
    # before is ended too.
    t = find(args[0])
    pid = read(os.path.join(t, "pid"))
    if pid and not os.path.exists(os.path.join(t, "exit")):
        write(os.path.join(t, "killed"), "")
    while pid and not os.path.exists(os.path.join(t, "exit")):
        for sig, wait in ((signal.SIGHUP, 1), (signal.SIGTERM, 2), (signal.SIGKILL, 5)):
            try:
                os.killpg(int(pid), sig)
            except OSError:
                pass
            if ended(t, pid, wait):
                break
        now = read(os.path.join(t, "pid"))
        if now == pid:
            break
        pid = now
    print(compact(record(t)))

def ls():
    # Live terminals (all with --all; only those with every --label), each
    # summed up (`short`): this computer's, then each machine's, a machine
    # that dropped listed as unreachable, without its terminals (api.rs:331-382,
    # cli.rs:480-494). Machines are those with a terminal, by name and state.
    # With --on m: only m's, asked of it alone, or its error, and no
    # machines: herdr-core after 0.1.23 (`ls_on`); 0.1.23's ls has no --on,
    # clap's usage error (exit 2) before anything is asked. With --as m (the
    # stand-in's own, for the herdr-core on a machine, MACHINE_HERDR_CORE):
    # m's own list, as its herdr-core answers it, its addresses without "m/".
    on, own, want = None, None, {}
    for i, a in enumerate(args):
        if a == "--on":
            on = args[i + 1]
        elif a == "--as":
            own = args[i + 1]
        elif a == "--label":
            k, _, v = args[i + 1].partition("=")
            want[k] = v
    if on is not None and not os.path.exists(os.path.join(d, "ls-on")):
        fail("usage", "unexpected argument '--on' found", "see `hc --help`", 2)
    if own is not None:
        on = own
    dropped(None if own is not None else on)
    listed, hidden, machines = [], 0, {}
    for name in sorted(os.listdir(os.path.join(d, "terminals")), key=int):
        t = os.path.join(d, "terminals", name)
        address = read(os.path.join(t, "address"))
        if address is None or os.path.exists(os.path.join(t, "removed")):
            continue
        machine = address.rpartition("/")[0]
        if on is not None and machine != on:
            continue
        if machine and on is None:
            machines[machine] = "unreachable" if is_dropped() else "connected"
            # Too slow for the 3 s each machine gets: left out, still listed
            # by its line's state (api.rs:359-368).
            if is_dropped() or os.path.exists(os.path.join(d, "slow-list")):
                continue
        r = record(t)
        if any(r["labels"].get(k) != v for k, v in want.items()):
            continue
        if r["state"] == "live" or "--all" in args:
            listed.append(short(r))
            if own is not None:
                listed[-1]["address"] = address.rpartition("/")[2]
        else:
            hidden += 1
    listed.sort(key=lambda r: "/" in r["address"])
    out = {"hidden_finished": hidden, "terminals": listed}
    if machines:
        out["machines"] = [{"name": m, "state": s} for m, s in sorted(machines.items())]
    print(compact(out))

def rm():
    t = find(args[0])
    address = read(os.path.join(t, "address"))
    if not os.path.exists(os.path.join(t, "exit")):
        fail("live", "%s is still running" % address, "kill it first: hc kill %s" % address, 1)
    write(os.path.join(t, "removed"), "")
    print(compact({"removed": address}))

def keep():
    t = find(args[0])
    if os.path.exists(os.path.join(t, "exit")):
        fail("invalid_params", "only live terminals can be kept", "see `hc schema`", 6)
    if "--off" in args:
        try:
            os.remove(os.path.join(t, "keep"))
        except OSError:
            pass
    else:
        write(os.path.join(t, "keep"), "")
    print(compact(record(t)))

def label():
    # Sets `key=value` labels, `key=` removing one (cli.rs:59, terminals.rs:
    # 381-395), on a terminal live or finished; at least one, each with its
    # key and "=" (api/types.rs:105-113, 426-434; a usage error, cli.rs:208,
    # its words inferred from clap's). Answers the terminal's record and
    # tells subscribers: a "labels" event with them all (api.rs:444-457).
    pairs = [a for a in args[1:] if not a.startswith("--")]
    if not args or not pairs:
        fail("usage", "the following required arguments were not provided: <K=V>...", "see `hc --help`", 2)
    for pair in pairs:
        k, eq, _ = pair.partition("=")
        if not k or not eq:
            fail("usage", "invalid value %s for '<K=V>...': expected key=value, got %s"
                 % (json.dumps(pair), json.dumps(pair)), "see `hc --help`", 2)
    t = find(args[0])
    labels = json.loads(read(os.path.join(t, "labels")))
    for pair in pairs:
        k, _, v = pair.partition("=")
        if v:
            labels[k] = v
        else:
            labels.pop(k, None)
    write(os.path.join(t, "labels"), json.dumps(labels))
    tell("labels", read(os.path.join(t, "address")), {"labels": labels})
    print(compact(record(t)))

def tell(kind, address, data):
    # One fact change, as herdr-core delivers it to `events` (events.rs:
    # 169-185): numbered in order, from 1.
    line = compact({"terminal": address, "type": kind, "data": data}) + "\n"
    fd = os.open(os.path.join(d, "events.jsonl"), os.O_WRONLY | os.O_APPEND | os.O_CREAT)
    try:
        os.write(fd, line.encode())
    finally:
        os.close(fd)

def events():
    # `events --json`, plain: the snapshot first (every terminal, with the
    # sequence it's current at; SubscribeResult, cli.rs:737-746, events.rs:
    # 134-137), then each change as a JSON-RPC notification as it comes
    # (events.rs:110-112, 196-197), until it's ended. Only label changes
    # are told (`tell`); herdr-core tells others too.
    path = os.path.join(d, "events.jsonl")
    def told():
        text = read(path, "")
        return text[:text.rfind("\n") + 1].splitlines()
    seen = told()
    listed = []
    for name in sorted(os.listdir(os.path.join(d, "terminals")), key=int):
        t = os.path.join(d, "terminals", name)
        if read(os.path.join(t, "address")) is not None and not os.path.exists(os.path.join(t, "removed")):
            listed.append(record(t))
    print(compact({"channel": None, "seq": len(seen), "terminals": listed}), flush=True)
    while os.path.isdir(os.path.join(d, "terminals")):
        now = told()
        for n in range(len(seen), len(now)):
            params = json.loads(now[n])
            params["seq"] = n + 1
            print(compact({"jsonrpc": "2.0", "method": "event", "params": params}), flush=True)
        seen = now
        time.sleep(0.02)

def keep_running(t):
    # One terminal's program, in its own process group, until it ends. A
    # kept one lost to a signal it wasn't killed by stays live with a shell
    # in its place, its argv the shell's, until that ends too (runtime.rs:373,
    # terminals.rs:351-356, kept.rs:122); exiting with a code finishes it.
    code = 127
    try:
        with open(os.path.join(t, "screen"), "wb") as screen:
            def start(argv, recorded=None):
                p = subprocess.Popen(argv, cwd=read(os.path.join(t, "cwd")), env=json.loads(read(os.path.join(t, "env"))),
                                     stdin=subprocess.DEVNULL, stdout=screen, stderr=subprocess.STDOUT,
                                     start_new_session=True)
                write(os.path.join(t, "pid"), str(p.pid))
                # Its argv once its pid is: a record with the new argv has the new pid.
                if recorded is not None:
                    write(os.path.join(t, "argv"), json.dumps(recorded))
                threading.Thread(target=look_later, args=(t, str(p.pid)), daemon=True).start()
                return p.wait()
            code = start(json.loads(read(os.path.join(t, "argv"))))
            if code < 0 and os.path.exists(os.path.join(t, "keep")) and not os.path.exists(os.path.join(t, "killed")):
                code = start(KEEP_SHELL, SHELL_ARGV)
    finally:
        write(os.path.join(t, "exit"), str(code))

def hold():
    # Starts each terminal that `run` made, until the test process (its
    # parent) is gone: the programs stay the test's own processes.
    parent, started = os.getppid(), set()
    while os.getppid() == parent:
        for name in os.listdir(os.path.join(d, "terminals")):
            t = os.path.join(d, "terminals", name)
            if name not in started and os.path.exists(os.path.join(t, "start")):
                started.add(name)
                threading.Thread(target=keep_running, args=(t,), daemon=True).start()
        time.sleep(0.005)

def get():
    # A terminal's record; one the test made slow (`slow_get`) answers last.
    if read(os.path.join(d, "slow-get")) == args[0]:
        time.sleep(SLOW_GET_SECS)
    print(compact(record(find(args[0]))))

def machine_of_call():
    # The machine a call is for: its --on (run, ls), else its address's.
    if cmd in ("run", "ls"):
        head = args[:args.index("--")] if "--" in args else args
        return head[head.index("--on") + 1] if "--on" in head[:-1] else None
    return args[0].rpartition("/")[0] if args and "/" in args[0] else None

def answer(f):
    # Carried out, then answered as `lose_reply_at` and `delay_at` say: a
    # reply that comes late, or one lost on a line that dropped after the
    # call went through (herdr-core's words for it, remote.rs:143-147).
    n = os.environ.get("HERDR_CALL")
    machine = machine_of_call()
    lose = machine and read(os.path.join(d, "lose-at"), "").strip() == n
    late = read(os.path.join(d, "delay-at"), "").split()
    late = float(late[1]) if late and late[0] == n else None
    if not lose and late is None:
        return f()
    out, err, code = io.StringIO(), io.StringIO(), 0
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            f()
        except SystemExit as e:
            code = e.code or 0
    if late is not None:
        time.sleep(late)
    if lose:
        fail("unavailable", "lost the line to %s during the call" % machine, "it may have happened there; check, then retry", 5)
    sys.stdout.write(out.getvalue())
    sys.stderr.write(err.getvalue())
    sys.exit(code)

commands = {"run": run, "ls": ls, "get": get, "kill": kill, "rm": rm, "keep": keep, "label": label}
if cmd in commands:
    answer(commands[cmd])
else:
    {"events": events, "hold": hold}[cmd]()
"#;

/// What every call of a stand-in in `dir` does before its script: start
/// again in its own environment, note the call, take an `exec -i`'s stdin.
fn preamble(dir: &Path) -> String {
    let d = quote(dir.to_str().expect("a test folder's path is text"));
    let env: Vec<String> = machine_env(&dir.join("home"))
        .iter()
        .map(|(k, v)| format!("{k}={}", quote(v.to_str().unwrap())))
        .collect();
    let env = env.join(" ");
    let too_much = answer::Answer::error(
        answer::Kind::InvalidParams,
        &format!("at most {} MB piped in", MAX_STDIN >> 20),
        "",
    )
    .script();
    let most = MAX_STDIN;
    let over = MAX_STDIN + 1;
    format!(
        r#"#!/bin/sh
d={d}
if [ "${{HERDR_STAND_IN:-}}" != "$d" ]; then
  exec /usr/bin/env -i HERDR_STAND_IN="$d" {env} /bin/sh "$0" "$@"
fi
w=$(mktemp -d "$d/work/call.XXXXXX") || {{ echo "herdr-core stand-in: no room in $d" >&2; exit 127; }}
for a in "$@"; do printf '%s\0' "$a"; done > "$w/argv" || exit 127
n=$(ls "$d/calls" | wc -l); n=$((n))
until ln "$w/argv" "$d/calls/$n" 2>/dev/null; do
  [ "$n" -lt 100000 ] || {{ echo "herdr-core stand-in: can't note the call in $d" >&2; exit 127; }}
  n=$((n + 1))
done
reads=0
if [ "${{1:-}}" = exec ]; then
  for a in "$@"; do
    case $a in --) break ;; -i|--stdin) reads=1 ;; esac
  done
fi
if [ "$reads" = 1 ] && [ -e "$d/stalls" ]; then exec sleep 3600; fi
if [ "$reads" = 1 ]; then
  head -c {over} > "$w/stdin"
  mv "$w/stdin" "$d/stdin/$n"
  if [ "$(($(wc -c < "$d/stdin/$n")))" -gt {most} ]; then {too_much}; fi
  exec < "$d/stdin/$n"
fi
"#
    )
}

/// herdr-core's answers, as it prints them. Where each shape comes from is
/// said on it; all are the same in herdr-core v0.1.21 (installed here) and
/// v0.1.23 (github.com/herdrdev/herdr-core). Its JSON is serde_json's
/// compact form with keys in alphabetical order (no `preserve_order`), one
/// line.
pub mod answer {
    use base64::Engine as _;
    use serde_json::{Map, Value};

    /// herdr-core's error kinds, with the exit code each gives
    /// (crates/herdr-core/src/rpc.rs, `RpcError::exit_code`; unreachable,
    /// spawn_failed, internal, live, denied and needs_update are among
    /// "anything else": 1).
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Kind {
        Usage,
        NotFound,
        MachineUnknown,
        Unavailable,
        InvalidParams,
        NeedsTarget,
        Config,
        Blocked,
        StatusMismatch,
        Finished,
        Cancelled,
        Unreachable,
        SpawnFailed,
        Internal,
        /// `rm` of a terminal still running (crates/herdr-core/src/api.rs, terminal_rm).
        Live,
        /// Refused to this caller: a terminal's `kill`, `rm`, `keep` or
        /// `label` can answer it (api.rs:130-140), as a lost stream does
        /// (exec.rs:314).
        Denied,
        /// A machine whose herdr-core speaks another generation of its
        /// protocol (remote/route.rs:430-434).
        NeedsUpdate,
    }

    impl Kind {
        pub fn name(self) -> &'static str {
            match self {
                Kind::Usage => "usage",
                Kind::NotFound => "not_found",
                Kind::MachineUnknown => "machine_unknown",
                Kind::Unavailable => "unavailable",
                Kind::InvalidParams => "invalid_params",
                Kind::NeedsTarget => "needs_target",
                Kind::Config => "config",
                Kind::Blocked => "blocked",
                Kind::StatusMismatch => "status_mismatch",
                Kind::Finished => "finished",
                Kind::Cancelled => "cancelled",
                Kind::Unreachable => "unreachable",
                Kind::SpawnFailed => "spawn_failed",
                Kind::Internal => "internal",
                Kind::Live => "live",
                Kind::Denied => "denied",
                Kind::NeedsUpdate => "needs_update",
            }
        }

        pub fn exit_code(self) -> i32 {
            crate::hc::CoreError::exit_code_of(self.name())
        }
    }

    /// What herdr-core prints, and its exit code.
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct Answer {
        pub stdout: String,
        pub stderr: String,
        pub code: i32,
    }

    impl Answer {
        /// A command's JSON result (`ls`, `get`, `run`, `server status`…):
        /// one line on stdout, exit 0 (crates/herdr-core/src/cli.rs, `print`).
        pub fn ok(result: &Value) -> Answer {
            Answer {
                stdout: format!("{result}\n"),
                stderr: String::new(),
                code: 0,
            }
        }

        /// herdr-core's error: one line of JSON on stderr, nothing on
        /// stdout, the kind's exit code (crates/herdr-core/src/cli.rs,
        /// `fail`; the hint is always there, "" when it has none). A
        /// cancelled prints nothing, whatever its message, in the releases
        /// v0.1.21 to v0.1.23 (`fail`'s `if err.kind == "cancelled"`); main
        /// after v0.1.23 prints one that has a message.
        pub fn error(kind: Kind, message: &str, hint: &str) -> Answer {
            if kind == Kind::Cancelled {
                return Answer {
                    stdout: String::new(),
                    stderr: String::new(),
                    code: kind.exit_code(),
                };
            }
            let mut error = Map::new();
            error.insert("hint".into(), hint.into());
            error.insert("kind".into(), kind.name().into());
            error.insert("message".into(), message.into());
            let mut body = Map::new();
            body.insert("error".into(), Value::Object(error));
            Answer {
                stdout: String::new(),
                stderr: format!("{}\n", Value::Object(body)),
                code: kind.exit_code(),
            }
        }

        /// It as a line of sh that prints it and exits with its code.
        pub fn script(&self) -> String {
            format!(
                "printf '%s' {}; printf '%s' {} >&2; exit {}",
                super::quote(&self.stdout),
                super::quote(&self.stderr),
                self.code
            )
        }

        /// It as `hc::run` gives it, for a parser's unit test.
        pub fn out(&self) -> crate::hc::Out {
            crate::hc::Out {
                code: self.code,
                stdout: self.stdout.clone(),
                stderr: self.stderr.clone(),
            }
        }
    }

    /// The result of `exec`: herdr-core's `ExecResult`
    /// (crates/herdr-core/src/api/types.rs; schema/hc.openrpc.json requires
    /// stdout, stderr, truncated, timed_out and ms, and has code and signal
    /// as integer or null; herdr-core always prints all seven).
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct Exec {
        /// Its exit code; None when a signal ended it.
        pub code: Option<i32>,
        pub signal: Option<i32>,
        pub stdout: String,
        pub stderr: String,
        pub truncated: bool,
        pub timed_out: bool,
        pub ms: u64,
    }

    /// How long a made-up exec ran.
    pub(super) const MS: u64 = 12;

    impl Exec {
        /// It ran and exited with `code`, having written `stdout` and `stderr`.
        pub fn exited(code: i32, stdout: &str, stderr: &str) -> Exec {
            Exec {
                code: Some(code),
                signal: None,
                stdout: stdout.into(),
                stderr: stderr.into(),
                truncated: false,
                timed_out: false,
                ms: MS,
            }
        }

        /// A signal ended it: no exit code.
        pub fn signalled(signal: i32) -> Exec {
            Exec {
                code: None,
                signal: Some(signal),
                ..Exec::exited(0, "", "")
            }
        }

        /// It ran out of time after `ms` and was ended: herdr-core sends the
        /// group SIGTERM first (crates/herdr-core/src/exec.rs `Tree::ender`,
        /// platform/unix.rs `ExecGroup::end`), so a program that doesn't trap
        /// it ends by signal 15.
        pub fn timed_out(ms: u64) -> Exec {
            Exec {
                timed_out: true,
                ms,
                ..Exec::signalled(15)
            }
        }

        /// It wrote more than herdr-core keeps (8 MB of stdout, 1 MB of
        /// stderr): what it gives is the start.
        pub fn truncated(self) -> Exec {
            Exec {
                truncated: true,
                ..self
            }
        }

        /// Its JSON, as `exec --json` prints it: stdout and stderr base64
        /// (standard alphabet, padded: crates/herdr-core/src/put.rs `encode`).
        pub fn json(&self) -> Value {
            let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s.as_bytes());
            let mut v = Map::new();
            v.insert("code".into(), self.code.into());
            v.insert("ms".into(), self.ms.into());
            v.insert("signal".into(), self.signal.into());
            v.insert("stderr".into(), b64(&self.stderr).into());
            v.insert("stdout".into(), b64(&self.stdout).into());
            v.insert("timed_out".into(), self.timed_out.into());
            v.insert("truncated".into(), self.truncated.into());
            Value::Object(v)
        }

        /// `exec --json`'s answer: the result on stdout, exit 0 whatever the
        /// program did (a failed program is a result, not an error).
        pub fn answer(&self) -> Answer {
            Answer::ok(&self.json())
        }

        /// `exec` without `--json` (how Sheepy runs `exec -i`): what the
        /// program wrote, herdr-core's notes on stderr, and the program's
        /// code as its own: 124 on a timeout, 128 + a signal
        /// (crates/herdr-core/src/cli/output.rs, `exec_out`).
        pub fn raw(&self) -> Answer {
            let mut stderr = self.stderr.clone();
            if self.truncated {
                stderr.push_str("[hc] output cut: kept the first 8 MB of stdout, 1 MB of stderr\n");
            }
            let code = match (self.timed_out, self.code, self.signal) {
                (true, _, _) => {
                    stderr.push_str(&format!("[hc] timed out after {} ms: ended\n", self.ms));
                    124
                }
                (_, Some(code), _) => code,
                (_, _, Some(signal)) => 128 + signal,
                _ => 1,
            };
            Answer {
                stdout: self.stdout.clone(),
                stderr,
                code,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::answer::{Answer, Exec, Kind};
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// `env`'s lines, sorted, without what the shell keeps itself (bash, as
    /// macOS's sh, adds SHLVL and _; every shell sets PWD).
    fn set_by_sheepy(env: &str) -> String {
        let mut lines: Vec<&str> = env
            .lines()
            .filter(|l| {
                !["SHLVL=", "_=", "PWD=", "OLDPWD="]
                    .iter()
                    .any(|v| l.starts_with(v))
            })
            .collect();
        lines.sort();
        lines.iter().map(|l| format!("{l}\n")).collect()
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    /// Runs this thread's herdr-core with `args`, `input` piped in: its
    /// code, stdout and stderr.
    fn herdr_core(args: &[&str], input: &[u8]) -> (i32, String, String) {
        use std::io::Write;
        let mut child = command(bin())
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let written = stdin.write_all(input);
        drop(stdin);
        let out = child.wait_with_output().unwrap();
        written.unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    #[test]
    fn a_folder_is_new_private_and_gone_when_dropped_even_by_a_panic() {
        let a = Folder::new();
        let b = Folder::new();
        assert_ne!(a.path(), b.path());
        assert_eq!(a.parent(), Some(std::env::temp_dir().as_path()));
        assert_eq!(mode(&a), 0o700);
        a.write("x/y.txt", "y");
        let kept = a.path().to_path_buf();
        drop(a);
        assert!(!kept.exists());

        let inside = std::panic::catch_unwind(|| {
            let home = Home::new();
            let herdr = Herdr::new("true");
            let paths = (home.path().to_path_buf(), herdr.dir().to_path_buf());
            std::panic::panic_any(paths)
        })
        .unwrap_err();
        let (home, herdr) = inside.downcast_ref::<(PathBuf, PathBuf)>().unwrap();
        assert!(!home.exists() && !herdr.exists());
        assert_eq!(super::home(), PathBuf::from(NO_HOME));
        assert_eq!(bin(), PathBuf::from(NO_HERDR));
    }

    /// A test's own folder is one by where it really is: a path that climbs
    /// out of one (`..`) isn't, nor is one that isn't there.
    #[test]
    fn a_test_path_is_one_where_it_really_is() {
        let dir = Folder::new();
        let program = dir.join("codex");
        write_program(&program, "#!/bin/sh\n");
        assert!(is_test_path(program.to_str().unwrap()));
        let out = dir.join("../../bin/sh");
        assert!(!is_test_path(out.to_str().unwrap()), "{}", out.display());
        assert!(!is_test_path(dir.join("not-there").to_str().unwrap()));
    }

    /// Sheepy's limits are patient in tests, and real in a test that asks
    /// (as long as it holds the guard); Python helpers are told the same.
    #[test]
    fn limits_are_patient_unless_a_test_wants_them_real() {
        let one = std::time::Duration::from_secs(1);
        let long = PATIENT * 2;
        assert_eq!(
            (crate::hc::patience(one), crate::hc::patience(long)),
            (PATIENT, long)
        );
        let told = || {
            machine_env(&home())
                .into_iter()
                .find(|(k, _)| *k == PATIENCE)
                .map(|(_, v)| v)
        };
        assert_eq!(told(), Some(OsString::from("120")));
        {
            let _real = impatient();
            assert_eq!(crate::hc::patience(one), one);
            assert_eq!(told(), Some(OsString::from("0")));
            {
                let _again = impatient();
                assert_eq!(crate::hc::patience(one), one);
            }
            assert_eq!(crate::hc::patience(one), one, "still the outer one's");
        }
        assert_eq!(
            crate::hc::patience(one),
            PATIENT,
            "patient again once it's dropped"
        );
        // Another thread's test isn't this one's.
        let _real = impatient();
        let there = std::thread::spawn(move || crate::hc::patience(one))
            .join()
            .unwrap();
        assert_eq!(there, PATIENT);
    }

    /// A test machine's `uname -s` is the system a test chose (`runs_on`),
    /// else the computer's; anything else asked of `uname` is the
    /// computer's own answer.
    #[tokio::test]
    async fn a_test_machine_says_the_system_it_was_given() {
        let home = Home::new();
        let uname = ["/bin/uname", "/usr/bin/uname"]
            .into_iter()
            .find(|p| Path::new(p).exists())
            .unwrap();
        let real = |args: &str| {
            let out = command(uname).arg(args).output().unwrap();
            String::from_utf8(out.stdout).unwrap()
        };
        let asked = |args: &'static str| async move {
            crate::hc::sh(None, &format!("uname {args}"), &[], 5)
                .await
                .unwrap()
                .stdout
        };
        assert_eq!(asked("-s").await, real("-s"));
        runs_on(&home, "Darwin");
        assert_eq!(asked("-s").await, "Darwin\n");
        assert_eq!(asked("-m").await, real("-m"));
    }

    #[test]
    fn without_a_home_there_is_none_to_reach() {
        assert_eq!(home(), PathBuf::from(NO_HOME));
        let err = std::fs::create_dir_all(home().join(".sheepy")).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(20), "Not a directory: {err}");
        assert_eq!(
            download("sheepy-install.sh"),
            "file:///dev/null/no-fake-home-on-this-thread/downloads/sheepy-install.sh"
        );
    }

    /// Without a home there's no harness `ps` either, so a program Sheepy
    /// runs here finds nothing on PATH: not the system's `ps` (which lists
    /// every process) nor anything else.
    #[tokio::test]
    async fn without_a_home_programs_find_nothing_to_run() {
        let err = crate::hc::sh(None, "true", &[], 5).await.unwrap_err();
        // The PATH entry is under /dev/null: Linux says it's not a
        // directory, macOS that there's no sh in it. Either way, not run.
        assert!(
            [
                "can't run sh: Not a directory (os error 20)",
                "can't run sh: No such file or directory (os error 2)",
            ]
            .contains(&err.as_str()),
            "{err}"
        );
        let argv = ["/bin/sh", "-c", "ps -e -o pid="].map(String::from);
        let out = crate::hc::exec(None, &argv, 5).await.unwrap();
        assert_eq!((out.code, out.stdout.as_str()), (127, ""), "{}", out.stderr);
    }

    /// Only a test's own folders are on a test program's PATH, here and on
    /// a stand-in machine: a real `codex` or `claude` in `/usr/bin` or
    /// `/bin` can't be run by name. The system tools tests need are links
    /// in the harness's bin.
    #[tokio::test]
    async fn only_the_tests_own_folders_are_on_path() {
        let home = Home::new();
        let herdr = Herdr::machine("");
        for h in [home.path().to_path_buf(), herdr.home()] {
            assert!(is_test_path(h.to_str().unwrap()), "{}", h.display());
            let (_, path) = machine_env(&h)
                .into_iter()
                .find(|(k, _)| *k == "PATH")
                .unwrap();
            for dir in std::env::split_paths(&path) {
                assert!(dir.starts_with(&h), "{} on PATH", dir.display());
            }
        }
        let found = crate::hc::sh(None, "command -v sh; command -v ls", &[], 5)
            .await
            .unwrap();
        let bin = home.join(HARNESS_BIN);
        assert_eq!(
            found.stdout,
            format!("{}/sh\n{}/ls\n", bin.display(), bin.display())
        );
        // Not on the list: not there, wherever the computer has it.
        let argv = [
            "sh",
            "-c",
            "command -v codex || command -v claude || echo none",
        ]
        .map(String::from);
        let there = crate::hc::exec(Some("vps"), &argv, 5).await.unwrap();
        assert_eq!(there.stdout, "none\n");
    }

    #[tokio::test]
    async fn programs_run_here_see_the_fake_home_and_nothing_else() {
        let home = Home::new();
        assert_eq!(mode(&home), 0o700);
        assert_eq!(mode(&home.join(".tmp")), 0o700);
        let out = crate::hc::sh(None, "env", &[], 5).await.unwrap();
        let h = home.display();
        assert_eq!(
            set_by_sheepy(&out.stdout),
            format!(
                "HOME={h}\nPATH={h}/.harness/bin:{h}/bin\nSHEEPY_PATIENCE=120\nSHEEPY_TEST_PROCESS={}\nSHELL={h}/.harness/login-sh\nTMPDIR={h}/.tmp\n",
                std::process::id()
            )
        );
        // A login shell reads the fake home's startup file only: not the
        // computer's /etc/profile, which could put more on PATH.
        home.write(".profile", "echo profile read");
        let out = crate::hc::sh(
            None,
            r#""$SHELL" -lic 'echo "$HOME|$PATH|$1"' sh x"#,
            &[],
            5,
        )
        .await
        .unwrap();
        assert_eq!(
            (out.stdout.as_str(), out.stderr.as_str()),
            (
                format!("profile read\n{h}|{h}/.harness/bin:{h}/bin|x\n").as_str(),
                ""
            )
        );
        assert_eq!(
            download("encontra"),
            format!("file://{h}/downloads/encontra")
        );
    }

    /// The harness's own programs stand in for the system's: none is a
    /// system tool linked beside them, which would be the same file name
    /// (every home failed to be made where the computer has `lsof`).
    #[test]
    fn the_harness_programs_are_no_system_tools() {
        for (name, _) in HARNESS_PROGRAMS {
            assert!(!SYSTEM_TOOLS.contains(&name), "{name}");
        }
    }

    /// `lsof` on a test machine answers the files the test states for its
    /// processes, one or a list of them, and where one works (`-d cwd`);
    /// of another account's, nothing, as for an account that isn't root
    /// (pr-79-round12.md, defect 1); anything else fails, saying why, and never reaches the system's
    /// lsof, which reads the computer's processes (pr-79-round9.md, defect
    /// 9). Each call is noted.
    #[test]
    fn lsof_answers_only_what_a_test_states() {
        let home = Home::new();
        let mut p = Process::new(my_uid(), 40, 1, "codex");
        p.open = &["/h/a.jsonl", "/h/b b.md"];
        p.cwd = Some("/h/w");
        let mut q = Process::new(my_uid(), 41, 1, "codex");
        q.open = &["/h/c.lock"];
        let mut theirs = Process::new(my_uid() + 1, 43, 1, "codex");
        theirs.open = &["/h/d.lock"];
        theirs.cwd = Some("/h/t");
        processes(
            &home,
            &[p, q, Process::new(my_uid(), 42, 1, "codex"), theirs],
        );
        let lsof = |args: &[&str]| {
            let out = command(home.join(".harness/bin/lsof"))
                .args(args)
                .output()
                .unwrap();
            (
                String::from_utf8_lossy(&out.stdout).to_string(),
                String::from_utf8_lossy(&out.stderr).to_string(),
                out.status.code(),
            )
        };
        assert_eq!(
            lsof(&["-w", "-p", "40", "-Fn"]),
            (
                "p40\nf3\nn/h/a.jsonl\nf4\nn/h/b b.md\n".into(),
                String::new(),
                Some(0)
            )
        );
        assert_eq!(
            lsof(&["-w", "-p", "41,40,42", "-Fn"]),
            (
                "p41\nf3\nn/h/c.lock\np40\nf3\nn/h/a.jsonl\nf4\nn/h/b b.md\np42\n".into(),
                String::new(),
                Some(0)
            )
        );
        assert_eq!(
            lsof(&["-a", "-d", "cwd", "-p", "40", "-Fn"]),
            ("p40\nfcwd\nn/h/w\n".into(), String::new(), Some(0))
        );
        let refused = |why: &str| {
            (
                String::new(),
                format!("lsof (the test harness's): {why}\n"),
                Some(1),
            )
        };
        let this_one = std::process::id().to_string();
        assert_eq!(
            lsof(&["-p", &this_one, "-Fn"]),
            refused(&format!(
                "not processes of this account the test states: {this_one}"
            ))
        );
        let (out, why, code) = lsof(&["-p", "40,43", "-Fn"]);
        assert_eq!(
            (out.as_str(), code),
            ("p40\nf3\nn/h/a.jsonl\nf4\nn/h/b b.md\n", Some(1)),
            "another account's: {why}"
        );
        assert_eq!(
            lsof(&["-a", "-d", "cwd", "-p", "43", "-Fn"]),
            refused("process 43 is another account's")
        );
        let (out, why, code) = lsof(&["-p", &format!("41,{this_one}"), "-Fn"]);
        assert_eq!(
            (out.as_str(), code),
            ("p41\nf3\nn/h/c.lock\n", Some(1)),
            "{why}"
        );
        assert_eq!(lsof(&["-Fn"]), refused("no process asked"));
        assert_eq!(
            lsof(&["-a", "-d", "cwd", "-p", &this_one, "-Fn"]),
            refused(&format!("process {this_one} isn't one the test states"))
        );
        assert_eq!(
            lsof(&["-a", "-d", "cwd", "-p", "42", "-Fn"]),
            refused("process 42's folder isn't stated")
        );
        assert_eq!(
            lsof(&["-d", "txt", "-p", "40"]),
            refused("-d txt isn't answered")
        );
        let calls = lsof_calls(&home);
        assert_eq!(calls.len(), 11);
        assert_eq!(calls[1], "-w -p 41,40,42 -Fn");
    }

    /// A process this test run didn't start is invisible to what a test
    /// runs: not listed, and so not signalled (`end_outside`'s STOP takes
    /// it for gone); one it started is.
    #[tokio::test]
    async fn processes_outside_the_test_run_are_out_of_reach() {
        let _home = Home::new();
        // Its parent exits at once: the sleep is no longer this run's.
        let out = command("sh")
            .args(["-c", "sleep 3600 > /dev/null 2>&1 & echo $!"])
            .output()
            .unwrap();
        let outside = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let started = EndsOnPanic::default();
        started.add(&outside);
        let mut ours = crate::hc::local_command("sleep")
            .arg("3600")
            .spawn()
            .unwrap();
        let mine = ours.id().unwrap().to_string();
        let listed = crate::hc::sh(None, "ps -e -o pid= -o args=", &[], 5)
            .await
            .unwrap();
        let pids: Vec<&str> = listed
            .stdout
            .lines()
            .filter_map(|l| l.split_whitespace().next())
            .collect();
        assert!(pids.contains(&mine.as_str()), "{}", listed.stdout);
        assert!(!pids.contains(&outside.as_str()), "{}", listed.stdout);
        let one = |pid: &str| {
            let pid = pid.to_string();
            async move {
                let o = crate::hc::sh(None, r#"ps -o args= -p "$1""#, &[&pid], 5)
                    .await
                    .unwrap();
                (o.code, o.stdout)
            }
        };
        assert_eq!(one(&mine).await, (0, "sleep 3600\n".into()));
        assert_eq!(one(&outside).await, (1, String::new()));
        // The real ps still sees it: it's alive, and only the test ends it.
        let real = |pid: &str| {
            command("/bin/sh")
                .args([
                    "-c",
                    r#"for ps in /bin/ps /usr/bin/ps; do [ -x "$ps" ] && exec "$ps" -o pid= -p "$1"; done"#,
                    "sh",
                    pid,
                ])
                .output()
                .unwrap()
                .status
                .success()
        };
        assert!(real(&outside), "it runs");
        // The test ends it itself, by the pid it recorded (sh's own kill).
        command("/bin/sh")
            .args(["-c", r#"kill "$1""#, "sh", &outside])
            .status()
            .unwrap();
        ours.kill().await.unwrap();
    }

    #[tokio::test]
    async fn ssh_reads_the_fake_homes_config_only() {
        let home = Home::new();
        let which = crate::hc::sh(None, "command -v ssh", &[], 5).await.unwrap();
        assert_eq!(
            which.stdout,
            format!("{}/.harness/bin/ssh\n", home.display())
        );
        if !Path::new("/usr/bin/ssh").exists() {
            eprintln!("SKIPPED: no /usr/bin/ssh here, so the fake ssh config isn't checked");
            return;
        }
        // No config in the fake home: ssh's defaults, as with no ~/.ssh/config.
        let none = crate::hc::sh(None, "ssh -G gh | grep '^user '", &[], 5)
            .await
            .unwrap();
        assert_eq!(none.code, 0, "{}", none.stderr);
        home.write(
            ".ssh/config",
            "Host gh\n  User git\nHost box\n  HostName box.example.com\n",
        );
        let out = crate::hc::sh(None, "ssh -G gh | grep '^user '", &[], 5)
            .await
            .unwrap();
        assert_eq!(out.stdout, "user git\n");
    }

    #[test]
    fn homes_and_stand_ins_can_be_replaced_or_nested() {
        let mut outer = Home::new();
        let first = outer.path().to_path_buf();
        assert_eq!(home(), first);
        outer = Home::new();
        assert_eq!(home(), outer.path(), "replaced: the new one, not none");
        assert!(!first.exists());
        {
            let inner = Home::new();
            assert_eq!(home(), inner.path());
        }
        assert_eq!(home(), outer.path(), "the outer one again");
        let inner = Home::new();
        let inner_path = inner.path().to_path_buf();
        drop(outer);
        assert_eq!(
            home(),
            inner_path,
            "dropped out of order: the inner one stays"
        );
        drop(inner);
        assert_eq!(home(), PathBuf::from(NO_HOME));

        let mut herdr = Herdr::new("echo a");
        assert_eq!(herdr_core(&[], b"").1, "a\n");
        assert_eq!(herdr.calls(), [[""; 0]]);
        herdr = Herdr::new("echo b");
        assert_eq!(herdr_core(&[], b"").1, "b\n", "replaced: the new one");
        {
            let _inner = Herdr::new("echo c");
            assert_eq!(herdr_core(&[], b"").1, "c\n");
        }
        assert_eq!(herdr_core(&[], b"").1, "b\n", "the outer one again");
        assert_eq!(herdr.calls().len(), 2);
    }

    #[test]
    fn other_threads_have_neither() {
        let _home = Home::new();
        let herdr = Herdr::new("true");
        let (h, b) = std::thread::spawn(|| (home(), bin())).join().unwrap();
        assert_eq!((h, b), (PathBuf::from(NO_HOME), PathBuf::from(NO_HERDR)));
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new());
    }

    #[test]
    #[should_panic(expected = "a herdr-core stand-in went unused")]
    fn a_stand_in_dropped_unused_fails_the_test() {
        let _ = Herdr::new("true");
    }

    #[test]
    fn the_stand_in_is_a_machine_of_its_own() {
        let _home = Home::new();
        let herdr = Herdr::new(r#"env; echo "0=$0""#);
        let (code, out, err) = herdr_core(&["ls"], b"");
        let d = herdr.dir().display();
        assert_eq!((code, err.as_str()), (0, ""));
        assert_eq!(
            set_by_sheepy(&out),
            format!(
                "0={d}/herdr-core\nHERDR_STAND_IN={d}\nHOME={d}/home\nPATH={d}/home/.harness/bin:{d}/home/bin\nSHEEPY_PATIENCE=120\nSHEEPY_TEST_PROCESS={}\nSHELL={d}/home/.harness/login-sh\nTMPDIR={d}/home/.tmp\n",
                std::process::id()
            )
        );
        assert_eq!(mode(herdr.dir()), 0o700);
        assert_eq!(mode(&herdr.home()), 0o700);
    }

    #[tokio::test]
    async fn every_call_is_kept_with_its_arguments_exactly() {
        let herdr = Herdr::answering(&Exec::exited(0, "", "").answer());
        let one = |argv: &[&str]| argv.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        crate::hc::exec(Some("m"), &one(&["echo hi"]), 5)
            .await
            .unwrap();
        crate::hc::exec(Some("m"), &one(&["echo", "hi"]), 5)
            .await
            .unwrap();
        crate::hc::sh(Some("m"), "echo a\necho b", &["", "x\ny"], 5)
            .await
            .unwrap();
        let head = ["exec", "--json", "--on", "m", "--timeout", "5", "--"];
        let with = |rest: &[&'static str]| [&head[..], rest].concat();
        assert_eq!(
            herdr.calls(),
            [
                with(&["echo hi"]),
                with(&["echo", "hi"]),
                with(&["sh", "-c", "echo a\necho b", "sh", "", "x\ny"]),
            ]
        );
    }

    #[tokio::test]
    async fn long_arguments_survive_calls_at_once() {
        let herdr = Herdr::answering(&Exec::exited(0, "", "").answer());
        let mut set = tokio::task::JoinSet::new();
        let args: Vec<String> = (0..32)
            .map(|i| format!("{i}:{}", "x\ny 'z' ".repeat(50 * 1024 / 8)))
            .collect();
        for a in args.clone() {
            set.spawn(async move { crate::hc::exec(Some("m"), &[a], 5).await });
        }
        for r in set.join_all().await {
            r.unwrap();
        }
        let mut got: Vec<String> = herdr
            .calls()
            .into_iter()
            .map(|c| {
                assert_eq!(c.len(), 8, "one argument after --");
                c[7].clone()
            })
            .collect();
        got.sort_by_key(|a| a.split(':').next().unwrap().parse::<u32>().unwrap());
        assert_eq!(got, args);
    }

    #[test]
    fn exec_i_reads_all_its_input_first_and_at_most_8_mb() {
        let herdr = Herdr::new("exit 1");
        let big = vec![b'x'; 1 << 20];
        let (code, _, _) = herdr_core(&["exec", "-i", "--on", "m", "--", "true"], &big);
        assert_eq!(code, 1, "the script ran after its input was read");
        assert_eq!(herdr.stdin(0).unwrap(), big);
        let most = vec![b'y'; MAX_STDIN];
        assert_eq!(herdr_core(&["exec", "--stdin", "--", "true"], &most).0, 1);
        assert_eq!(herdr.stdin(1).unwrap().len(), MAX_STDIN);
        let over = vec![b'z'; MAX_STDIN + 1];
        let (code, out, err) = herdr_core(&["exec", "-i", "--", "true"], &over);
        let refused = Answer::error(Kind::InvalidParams, "at most 8 MB piped in", "");
        assert_eq!((code, out, err), (6, String::new(), refused.stderr));
        assert_eq!(herdr.stdin(3), None, "no call 3");
        // Only exec's own -i: one after -- is the program's.
        assert_eq!(herdr_core(&["exec", "--", "grep", "-i", "x"], b"").0, 1);
        assert_eq!(herdr.stdin(3), None);
    }

    #[tokio::test]
    async fn a_stand_in_machine_runs_what_its_sent_in_its_own_home() {
        use crate::hc::{exec, exec_with_input, run, sh};
        let herdr = Herdr::machine("");
        let h = herdr.home();
        std::fs::write(h.join("notes.txt"), "kept\n").unwrap();
        let script = r#"printf '%s|%s|' "$HOME" "$1"; cat notes.txt; echo oops >&2; exit 3"#;
        let out = sh(Some("vps"), script, &["it's $(x)"], 9).await.unwrap();
        assert_eq!(
            (out.code, out.stdout, out.stderr),
            (
                3,
                format!("{}|it's $(x)|kept\n", h.display()),
                "oops\n".into()
            )
        );
        let code = exec_with_input("vps", &["sh", "-c", "cat > fed.txt"], b"in", 9)
            .await
            .unwrap();
        assert_eq!(code, 0);
        assert_eq!(std::fs::read_to_string(h.join("fed.txt")).unwrap(), "in");
        let line = exec(Some("vps"), &["echo \"$HOME\"".into()], 9)
            .await
            .unwrap();
        assert_eq!(
            line.stdout,
            format!("{}\n", h.display()),
            "one string: a shell line"
        );
        let killed = run(&[
            "exec",
            "--json",
            "--on",
            "vps",
            "--",
            "sh",
            "-c",
            "kill -TERM $$",
        ])
        .await
        .unwrap();
        assert_eq!(killed.stdout, Exec::signalled(15).answer().stdout);
        let missing = run(&["exec", "--json", "--on", "vps", "--", "no-such-program"])
            .await
            .unwrap();
        let spawn_failed = Answer::error(
            Kind::SpawnFailed,
            "cannot start no-such-program: No such file or directory (os error 2)",
            "",
        );
        assert_eq!(
            (missing.code, missing.stdout, missing.stderr),
            (1, String::new(), spawn_failed.stderr)
        );
        let other = run(&["ls", "--json"]).await.unwrap();
        let usage = Answer::error(Kind::Usage, "the stand-in machine only runs exec", "");
        assert_eq!((other.code, other.stderr), (2, usage.stderr));
        assert_eq!(herdr.calls().len(), 6);
        assert_eq!(herdr.stdin(1).as_deref(), Some(&b"in"[..]));
    }

    /// Whether process `pid` is gone (or only waiting to be reaped), as the
    /// harness's `ps` sees it: a terminal's program is the test's own, so
    /// it's listed while it runs.
    fn gone(pid: u64) -> bool {
        let ps = command("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
        stat.is_empty() || stat.starts_with('Z')
    }

    #[tokio::test]
    async fn terminals_run_their_programs_here_and_on_machines_as_herdr_core_does() {
        use crate::hc::run;
        let local = Home::new();
        let herdr = Herdr::with_terminals("");
        let json = |out: &crate::hc::Out| -> serde_json::Value {
            assert_eq!((out.code, out.stderr.as_str()), (0, ""), "{}", out.stdout);
            serde_json::from_str(out.stdout.trim()).unwrap()
        };
        // On this computer: in the fake home, with its environment (the
        // harness's login shell, `ps` and `ssh`), as the test's own process.
        let script = r#"echo "$HOME|$PWD|$SHELL|$PATH|$1"; exec sleep 30"#;
        let t = json(
            &run(&[
                "run",
                "--bg",
                "--json",
                "--no-parent",
                "--label",
                "a=b",
                "--",
                "sh",
                "-c",
                script,
                "sh",
                "x y",
            ])
            .await
            .unwrap(),
        );
        // A summary, as herdr-core's `run` answers (cli.rs:449-478).
        assert_eq!(
            t,
            serde_json::json!({"address": "t1", "agent": "sh", "cwd": local.to_str().unwrap(),
                               "state": "live", "turn": 0})
        );
        let t = json(&run(&["get", "t1", "--json"]).await.unwrap());
        assert_eq!(t["labels"], serde_json::json!({"a": "b"}));
        let pid = t["pid"].as_u64().unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while herdr.screen("t1").is_empty() && std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let h = local.display();
        assert_eq!(
            herdr.screen("t1"),
            format!("{h}|{h}|{h}/.harness/login-sh|{h}/.harness/bin:{h}/bin|x y\n")
        );
        assert!(!gone(pid), "listed by the harness's ps");
        // What's in front, once herdr-core has looked.
        let mut got = json(&run(&["get", "t1", "--json"]).await.unwrap());
        while got["foreground"].is_null() && std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            got = json(&run(&["get", "t1", "--json"]).await.unwrap());
        }
        assert_eq!(
            (got["state"].as_str(), got["exit_code"].as_i64()),
            (Some("live"), None)
        );
        assert_eq!(got["foreground"]["pid"].as_u64(), Some(pid));
        assert_eq!(got["foreground"]["name"], "sh");
        // A live one can't be removed; killed, it can.
        let rm = run(&["rm", "t1"]).await.unwrap();
        let live = answer::Answer::error(
            Kind::Live,
            "t1 is still running",
            "kill it first: hc kill t1",
        );
        assert_eq!((rm.code, rm.stderr), (1, live.stderr));
        let killed = json(&run(&["kill", "t1"]).await.unwrap());
        assert_eq!(
            (
                killed["state"].as_str(),
                killed["reason"].as_str(),
                killed["signal"].as_i64()
            ),
            (Some("finished"), Some("killed"), Some(1)),
            "ended by its hangup"
        );
        assert!(gone(pid));
        assert_eq!(
            json(&run(&["rm", "t1"]).await.unwrap()),
            serde_json::json!({"removed": "t1"})
        );
        let none = run(&["get", "t1", "--json"]).await.unwrap();
        let not_found = Answer::error(Kind::NotFound, "no terminal \"t1\"", "see `hc ls --all`");
        assert_eq!((none.code, none.stderr), (3, not_found.stderr));

        // On a machine: in the stand-in's home; it exits by itself.
        std::fs::create_dir(herdr.home().join("w")).unwrap();
        let w = herdr.home().join("w");
        let t = json(
            &run(&[
                "run",
                "--bg",
                "--json",
                "--cwd",
                w.to_str().unwrap(),
                "--on",
                "vps",
                "--",
                "sh",
                "-c",
                "pwd; exit 3",
            ])
            .await
            .unwrap(),
        );
        assert_eq!(t["address"], "vps/t2", "never an address used before");
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut got = json(&run(&["get", "vps/t2", "--json"]).await.unwrap());
        while got["state"] == "live" && std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            got = json(&run(&["get", "vps/t2", "--json"]).await.unwrap());
        }
        assert_eq!(
            (
                got["state"].as_str(),
                got["exit_code"].as_i64(),
                got["reason"].as_str()
            ),
            (Some("finished"), Some(3), Some("exited"))
        );
        assert_eq!(herdr.screen("vps/t2"), format!("{}\n", w.display()));

        // A program or folder that isn't there: herdr-core's spawn_failed.
        let spawn_failed = |program: &str| {
            Answer::error(
                Kind::SpawnFailed,
                &format!("cannot start \"{program}\": No such file or directory (os error 2)"),
                "check the program name and cwd",
            )
            .stderr
        };
        let missing = run(&["run", "--bg", "--json", "--on", "vps", "--", "no-such"])
            .await
            .unwrap();
        assert_eq!((missing.code, missing.stderr), (1, spawn_failed("no-such")));
        let no_dir = run(&["run", "--bg", "--json", "--cwd", "/no/such", "--", "sh"])
            .await
            .unwrap();
        assert_eq!((no_dir.code, no_dir.stderr), (1, spawn_failed("sh")));
        herdr.terminal_path("/nowhere");
        let no_path = run(&["run", "--bg", "--json", "--", "sh"]).await.unwrap();
        assert_eq!(no_path.code, 1, "sh isn't on the terminals' PATH now");

        // The machine drops: its calls fail, this computer's go on.
        let n = herdr.calls().len();
        herdr.drop_at(n);
        let away = run(&["get", "vps/t2", "--json"]).await.unwrap();
        assert_eq!(
            (away.code, away.stderr),
            (5, unreachable_answer().stderr.replace("MACHINE", "vps"))
        );
        let ex = crate::hc::exec(Some("vps"), &["true".into()], 5)
            .await
            .unwrap_err();
        assert!(ex.starts_with("vps is unreachable: "), "{ex}");
        assert_eq!(run(&["get", "t1", "--json"]).await.unwrap().code, 3);
        assert_eq!(herdr.calls()[n], ["get", "vps/t2", "--json"]);
    }

    #[tokio::test]
    async fn terminals_still_running_end_with_the_stand_in() {
        let _home = Home::new();
        let herdr = Herdr::with_terminals("");
        let out = crate::hc::run(&[
            "run",
            "--bg",
            "--json",
            "--",
            "sh",
            "-c",
            "trap '' HUP TERM; sleep 30 & wait",
        ])
        .await
        .unwrap();
        let address = serde_json::from_str::<serde_json::Value>(&out.stdout).unwrap()["address"]
            .as_str()
            .unwrap()
            .to_string();
        let got = crate::hc::run(&["get", &address, "--json"]).await.unwrap();
        let pid = serde_json::from_str::<serde_json::Value>(&got.stdout).unwrap()["pid"]
            .as_u64()
            .unwrap();
        assert!(!gone(pid));
        drop(herdr);
        assert!(
            gone(pid),
            "killed with its group, though it ignores hangup and terminate"
        );
    }

    /// Kept terminals end as herdr-core's do (crates/herdr-core/src
    /// terminals.rs:351-356, runtime.rs:371-373, kept.rs:122): a program lost
    /// to a signal gets a shell in its place, its argv the shell's, and the
    /// terminal stays live (rm refused); killed, it finishes all the same;
    /// a program that exits with a code finishes it, and `keep` then
    /// refuses it (api.rs:428). `ls` sums each terminal up (cli/output.rs
    /// `short`), by label, and `--on` asks one machine alone; a lost reply
    /// answers `unavailable` though the terminal started.
    #[tokio::test]
    async fn kept_terminals_and_the_list_are_herdr_cores() {
        use crate::hc::run;
        use serde_json::json;
        let _home = Home::new();
        let herdr = Herdr::with_terminals("");
        let ok = |out: crate::hc::Out| -> serde_json::Value {
            assert_eq!((out.code, out.stderr.as_str()), (0, ""), "{}", out.stdout);
            serde_json::from_str(out.stdout.trim()).unwrap()
        };
        async fn get(address: &str) -> serde_json::Value {
            let out = run(&["get", address, "--json"]).await.unwrap();
            assert_eq!((out.code, out.stderr.as_str()), (0, ""), "{address}");
            serde_json::from_str(out.stdout.trim()).unwrap()
        }
        // Each program runs until the test lets it end (`go` in its folder).
        let lost = "until [ -e go ]; do sleep 0.05; done; kill -TERM $$";
        let exits = "until [ -e go ]; do sleep 0.05; done; exit 3";
        let kept = |script: &'static str| {
            [
                "run", "--bg", "--json", "--keep", "--label", "where=W", "--", "sh", "-c", script,
            ]
        };
        ok(run(&kept(lost)).await.unwrap());
        ok(run(&kept(exits)).await.unwrap());
        let (t1, t2) = (get("t1").await, get("t2").await);
        assert_eq!(t1["argv"], json!(["sh", "-c", lost]));
        assert_eq!(t2["keep"], true);
        let program = t1["pid"].as_u64().unwrap();
        std::fs::write(home().join("go"), "").unwrap();
        let mut ended = (get("t1").await, get("t2").await);
        while ended.0["argv"] != json!(["sh"])
            || ended.0["foreground"].is_null()
            || ended.1["state"] == "live"
        {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            ended = (get("t1").await, get("t2").await);
        }
        let (t1, t2) = ended;
        assert_eq!(
            (&t1["state"], &t1["foreground"]["argv"], &t1["keep"]),
            (&json!("live"), &json!(["sh"]), &json!(true)),
            "lost to a signal: a shell in its place"
        );
        let shell = t1["pid"].as_u64().unwrap();
        assert_ne!(shell, program);
        assert!(!gone(shell), "the shell runs, as the test's own process");
        assert_eq!(
            (&t2["state"], &t2["exit_code"], &t2["reason"]),
            (&json!("finished"), &json!(3), &json!("exited")),
            "kept, but it exited with a code"
        );
        let rm = run(&["rm", "t1"]).await.unwrap();
        let live = Answer::error(
            Kind::Live,
            "t1 is still running",
            "kill it first: hc kill t1",
        );
        assert_eq!((rm.code, rm.stderr), (1, live.stderr));
        let keep = run(&["keep", "t2", "--off"]).await.unwrap();
        let refused = Answer::error(
            Kind::InvalidParams,
            "only live terminals can be kept",
            "see `hc schema`",
        );
        assert_eq!((keep.code, keep.stderr), (6, refused.stderr));

        // The list: a summary of each live one, by label, one machine alone.
        let on_vps = ok(run(&[
            "run", "--bg", "--json", "--on", "vps", "--label", "k=v", "--", "sleep", "30",
        ])
        .await
        .unwrap());
        assert_eq!(on_vps["address"], "vps/t3");
        let cwd = home().to_str().unwrap().to_string();
        let listed = ok(run(&["ls", "--json"]).await.unwrap());
        assert_eq!(
            listed,
            json!({
                "hidden_finished": 1,
                "machines": [{"name": "vps", "state": "connected"}],
                "terminals": [
                    {"address": "t1", "agent": "sh", "cwd": cwd, "state": "live", "turn": 0, "where": "W"},
                    {"address": "vps/t3", "agent": "sleep", "cwd": herdr.home().to_str().unwrap(),
                     "state": "live", "turn": 0},
                ],
            })
        );
        let labelled = ok(run(&["ls", "--json", "--all", "--label", "where=W"])
            .await
            .unwrap());
        let addresses = |list: &serde_json::Value| -> Vec<String> {
            let all = list["terminals"].as_array().unwrap();
            all.iter()
                .map(|t| t["address"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(addresses(&labelled), ["t1", "t2"]);
        // herdr-core 0.1.23's ls has no --on: clap's usage error, exit 2.
        let no_on = run(&["ls", "--json", "--on", "vps"]).await.unwrap();
        assert_eq!(
            (no_on.code, no_on.stdout.as_str(), no_on.stderr.as_str()),
            (
                2,
                "",
                "{\"error\":{\"hint\":\"see `hc --help`\",\"kind\":\"usage\",\"message\":\"unexpected argument '--on' found\"}}\n"
            )
        );
        // The machine's own herdr-core lists its own, without "vps/".
        let own = crate::hc::sh(Some("vps"), crate::OWN_LIST, &[], crate::OWN_LIST_SECS)
            .await
            .unwrap();
        assert_eq!(own.code, 0, "{own:?}");
        let own: serde_json::Value = serde_json::from_str(&own.stdout).unwrap();
        assert_eq!(addresses(&own), ["t3"]);
        assert_eq!(own.get("machines"), None, "it has none of its own");
        // From after 0.1.23, it asks the machine alone.
        herdr.ls_on();
        let there = ok(run(&["ls", "--json", "--on", "vps"]).await.unwrap());
        assert_eq!(addresses(&there), ["vps/t3"]);
        assert_eq!(there.get("machines"), None, "only that machine's");
        herdr.drop_at(herdr.calls().len());
        let away = ok(run(&["ls", "--json"]).await.unwrap());
        assert_eq!(addresses(&away), ["t1"]);
        assert_eq!(
            away["machines"],
            json!([{"name": "vps", "state": "unreachable"}])
        );
        let asked = run(&["ls", "--json", "--on", "vps"]).await.unwrap();
        assert_eq!(
            (asked.code, asked.stderr),
            (5, unreachable_answer().stderr.replace("MACHINE", "vps"))
        );
        herdr.reconnect();
        // Too slow for the list of every machine: left out, still connected;
        // asked alone, it answers.
        herdr.slow_list();
        let slow = ok(run(&["ls", "--json"]).await.unwrap());
        assert_eq!(addresses(&slow), ["t1"]);
        assert_eq!(
            slow["machines"],
            json!([{"name": "vps", "state": "connected"}])
        );
        let alone = ok(run(&["ls", "--json", "--on", "vps"]).await.unwrap());
        assert_eq!(addresses(&alone), ["vps/t3"]);

        // A reply lost on a dropped line: it started all the same.
        herdr.lose_reply();
        let lost_reply = run(&["run", "--bg", "--json", "--on", "vps", "--", "sleep", "30"])
            .await
            .unwrap();
        let unavailable = Answer::error(
            Kind::Unavailable,
            "lost the line to vps during the call",
            "it may have happened there; check, then retry",
        );
        assert_eq!(
            (lost_reply.code, lost_reply.stderr),
            (5, unavailable.stderr)
        );
        assert_eq!(get("vps/t4").await["state"], "live");

        // Killed with keep on: finished all the same, then removed.
        let killed = ok(run(&["kill", "t1"]).await.unwrap());
        assert_eq!(
            (&killed["state"], &killed["reason"]),
            (&json!("finished"), &json!("killed"))
        );
        assert!(gone(shell));
        assert_eq!(
            ok(run(&["rm", "t1"]).await.unwrap()),
            json!({"removed": "t1"})
        );
    }

    /// A call carried out, then answered as a test says: its reply lost on
    /// a line that dropped (`lose_reply_at`: what it did is done, on that
    /// call alone, and only for a machine), or late (`delay_at`: what it
    /// did shows before its reply comes); `exec` too. The call is picked by
    /// its number, or by its words (`lose_reply_on_call`).
    #[tokio::test]
    async fn a_reply_can_be_lost_or_late_after_the_call_went_through() {
        // As herdr-core answers: Sheepy's own reading again aside.
        use crate::hc::run_unheld as run;
        use serde_json::json;
        use std::time::{Duration, Instant};
        let _home = Home::new();
        let herdr = Herdr::with_terminals("");
        let lost = lost_answer().stderr.replace("MACHINE", "vps");
        let start = ["run", "--bg", "--json", "--on", "vps", "--", "sleep", "30"];
        herdr.lose_reply_at(herdr.calls().len());
        let out = run(&start).await.unwrap();
        assert_eq!((out.code, out.stderr.as_str()), (5, lost.as_str()));
        let t = run(&["get", "vps/t1", "--json"]).await.unwrap();
        assert_eq!(t.code, 0, "it started all the same: {t:?}");
        let killed = herdr.calls().len();
        herdr.lose_reply_at(killed);
        let out = run(&["kill", "vps/t1"]).await.unwrap();
        assert_eq!((out.code, out.stderr.as_str()), (5, lost.as_str()));
        let t: serde_json::Value = serde_json::from_str(
            run(&["get", "vps/t1", "--json"])
                .await
                .unwrap()
                .stdout
                .trim(),
        )
        .unwrap();
        assert_eq!(
            (&t["state"], &t["reason"]),
            (&json!("finished"), &json!("killed"))
        );
        // A file written by an exec whose reply was lost.
        herdr.lose_reply_at(herdr.calls().len());
        let wrote = ["exec", "--json", "--on", "vps", "--", "touch", "wrote"];
        let out = run(&wrote).await.unwrap();
        assert_eq!((out.code, out.stderr.as_str()), (5, lost.as_str()));
        assert!(herdr.home().join("wrote").exists());
        // This computer's calls have no line to lose.
        herdr.lose_reply_at(herdr.calls().len());
        let here = run(&["run", "--bg", "--json", "--", "sleep", "30"])
            .await
            .unwrap();
        assert_eq!(here.code, 0, "{here:?}");
        // Late: the terminal runs before its start answers.
        let n = herdr.calls().len();
        herdr.delay_at(n, 1.5);
        let begun = Instant::now();
        let late = tokio::spawn(async move { run(&start).await.unwrap() });
        // Its call first, so it's the late one.
        while herdr.calls().len() == n {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut seen = None;
        while seen.is_none() && !late.is_finished() {
            let t = run(&["get", "vps/t3", "--json"]).await.unwrap();
            if t.code == 0 {
                seen = Some(begun.elapsed());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let out = late.await.unwrap();
        assert_eq!(out.code, 0, "{out:?}");
        assert!(out.stdout.contains("\"vps/t3\""), "{out:?}");
        assert!(begun.elapsed() >= Duration::from_millis(1500));
        assert!(seen.is_some(), "seen running before its reply came");
        herdr.delay_at(herdr.calls().len(), 1.0);
        let begun = Instant::now();
        let out = run(&["exec", "--json", "--on", "vps", "--", "true"])
            .await
            .unwrap();
        assert_eq!(out.code, 0);
        assert!(begun.elapsed() >= Duration::from_secs(1));
        // Picked by its words: the first call that starts with them, from
        // now on, whenever it comes.
        herdr.lose_reply_on_call("get vps/t3");
        assert_eq!(herdr.came(), None);
        let first = herdr.calls().len();
        assert_eq!(run(&["get", "vps/t1", "--json"]).await.unwrap().code, 0);
        let out = run(&["get", "vps/t3", "--json"]).await.unwrap();
        assert_eq!((out.code, out.stderr.as_str()), (5, lost.as_str()));
        assert_eq!(herdr.came(), Some(first + 1));
        assert_eq!(
            run(&["get", "vps/t3", "--json"]).await.unwrap().code,
            0,
            "that one only"
        );
        // Once back, nothing more is lost, late or dropped.
        herdr.lose_reply_at(herdr.calls().len());
        herdr.drop_on_call("kill");
        herdr.reconnect();
        assert_eq!(herdr.came(), None);
        let out = run(&["kill", "vps/t3"]).await.unwrap();
        assert_eq!(out.code, 0, "{out:?}");
    }

    /// What's in front shows only once herdr-core has looked: nothing in a
    /// terminal's first moments (terminals.rs:321, foreground.rs:225-231),
    /// for as long as the test holds it off. `label` sets and removes labels
    /// and answers the record (terminals.rs:381-395, api.rs:444-457), each
    /// change is a "labels" event on `events --json` after its snapshot
    /// (events.rs:110-112, 134-137, 169-197), and its errors are
    /// herdr-core's.
    #[tokio::test]
    async fn the_front_labels_and_events_are_herdr_cores() {
        use crate::hc::run;
        use serde_json::json;
        use tokio::io::AsyncBufReadExt;
        fn ok(out: crate::hc::Out) -> serde_json::Value {
            assert_eq!((out.code, out.stderr.as_str()), (0, ""), "{}", out.stdout);
            serde_json::from_str(out.stdout.trim()).unwrap()
        }
        async fn get() -> serde_json::Value {
            ok(run(&["get", "t1", "--json"]).await.unwrap())
        }
        type Lines = tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>;
        async fn next(lines: &mut Lines) -> serde_json::Value {
            let line = tokio::time::timeout(std::time::Duration::from_secs(10), lines.next_line())
                .await
                .expect("a line from events")
                .unwrap()
                .expect("events goes on");
            serde_json::from_str(&line).unwrap()
        }
        let _home = Home::new();
        let herdr = Herdr::with_terminals("");
        herdr.front_unseen();
        let started = [
            "run", "--bg", "--json", "--label", "a=b", "--label", "c=d", "--", "sleep", "30",
        ];
        ok(run(&started).await.unwrap());
        let t = get().await;
        let pid = t["pid"].as_u64().expect("its program runs");
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(get().await["foreground"], json!(null), "not looked at yet");
        herdr.front_seen();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut t = get().await;
        while t["foreground"].is_null() && std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            t = get().await;
        }
        assert_eq!(
            t["foreground"],
            json!({"argv": ["sleep", "30"], "cwd": home().to_str().unwrap(), "name": "sleep", "pid": pid})
        );
        herdr.in_front_as("t1", 4242, "node", &["/opt/claude/cli.js", "--resume", "x"]);
        assert_eq!(
            (
                &get().await["foreground"]["name"],
                &get().await["foreground"]["pid"]
            ),
            (&json!("node"), &json!(4242))
        );

        let mut events = crate::hc::core_command()
            .args(["events", "--json"])
            .stdout(std::process::Stdio::piped())
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = tokio::io::BufReader::new(events.stdout.take().unwrap()).lines();
        let snapshot = next(&mut lines).await;
        assert_eq!(
            (
                &snapshot["channel"],
                &snapshot["seq"],
                &snapshot["terminals"][0]["labels"]
            ),
            (&json!(null), &json!(0), &json!({"a": "b", "c": "d"}))
        );
        let labelled = ok(run(&["label", "t1", "a=", "c=e"]).await.unwrap());
        assert_eq!(labelled["labels"], json!({"c": "e"}), "a= removes a");
        assert_eq!(labelled, get().await, "its record");
        assert_eq!(
            next(&mut lines).await,
            json!({"jsonrpc": "2.0", "method": "event",
                   "params": {"type": "labels", "terminal": "t1", "data": {"labels": {"c": "e"}}, "seq": 1}})
        );
        let _ = events.kill().await;

        let none = run(&["label", "t9", "a="]).await.unwrap();
        let not_found = Answer::error(Kind::NotFound, "no terminal \"t9\"", "see `hc ls --all`");
        assert_eq!((none.code, none.stderr), (3, not_found.stderr));
        let bare = run(&["label", "t1", "nokey"]).await.unwrap();
        let usage = Answer::error(
            Kind::Usage,
            "invalid value \"nokey\" for '<K=V>...': expected key=value, got \"nokey\"",
            "see `hc --help`",
        );
        assert_eq!((bare.code, bare.stderr), (2, usage.stderr));
        let nothing = run(&["label", "t1"]).await.unwrap();
        assert_eq!(nothing.code, 2, "{}", nothing.stderr);
        ok(
            run(&["run", "--bg", "--json", "--on", "vps", "--", "sleep", "30"])
                .await
                .unwrap(),
        );
        herdr.drop_at(herdr.calls().len());
        let away = run(&["label", "vps/t2", "a="]).await.unwrap();
        assert_eq!(
            (away.code, away.stderr),
            (5, unreachable_answer().stderr.replace("MACHINE", "vps"))
        );
    }

    /// A call cut short (Sheepy gave up on it) is noted whole or not at
    /// all: `calls()` never finds half of one.
    #[tokio::test]
    async fn a_call_cut_short_is_noted_whole_or_not_at_all() {
        let herdr = Herdr::new("true");
        let mut finished = 0;
        for i in 0..300u64 {
            let wait = std::time::Duration::from_micros(500 + (i % 10) * 500);
            if tokio::time::timeout(wait, crate::hc::run(&["ls", "x y"]))
                .await
                .is_ok()
            {
                finished += 1;
            }
        }
        let calls = herdr.calls();
        assert!(calls.len() >= finished, "{} < {finished}", calls.len());
        assert!(calls.iter().all(|c| c == &["ls", "x y"]), "{calls:?}");
    }

    /// Calls are numbered in the order they came, every one of them, past
    /// the first ten (where names sort differently from numbers). No clock:
    /// a slow machine is no failure.
    #[test]
    fn many_calls_are_kept_in_order() {
        let herdr = Herdr::new("true");
        for i in 0..120 {
            assert_eq!(herdr_core(&[&i.to_string()], b"").0, 0);
        }
        let want: Vec<Vec<String>> = (0..120).map(|i| vec![i.to_string()]).collect();
        assert_eq!(herdr.calls(), want);
    }

    #[test]
    fn the_script_reads_what_exec_i_was_given() {
        let herdr = Herdr::new(r#"cat > "$HERDR_STAND_IN/got""#);
        assert_eq!(herdr_core(&["exec", "-i", "--", "x"], b"fed").0, 0);
        assert_eq!(std::fs::read(herdr.dir().join("got")).unwrap(), b"fed");
    }

    /// The builders print exactly what herdr-core does (see `answer`).
    #[test]
    fn answers_are_herdr_cores_own() {
        let e = Answer::error(
            Kind::Blocked,
            "t14 is blocked (question)",
            "typing would answer its dialog; read its screen first (hc read t14), or --force",
        );
        assert_eq!(
            (e.stdout.as_str(), e.stderr.as_str(), e.code),
            (
                "",
                "{\"error\":{\"hint\":\"typing would answer its dialog; read its screen first (hc read t14), or --force\",\"kind\":\"blocked\",\"message\":\"t14 is blocked (question)\"}}\n",
                9
            )
        );
        let out = e.out();
        assert_eq!(
            (out.code, out.stdout, out.stderr),
            (9, String::new(), e.stderr)
        );
        // A cancelled is never printed, only its code: Esc in the picker,
        // or a send the core cancelled (crates/herdr-core/src/server.rs).
        for (message, hint) in [
            ("", ""),
            ("send cancelled before typing", "send again if still needed"),
        ] {
            let cancelled = Answer::error(Kind::Cancelled, message, hint);
            assert_eq!(
                (
                    cancelled.stdout.as_str(),
                    cancelled.stderr.as_str(),
                    cancelled.code
                ),
                ("", "", 130),
                "{message}"
            );
        }
        let codes: Vec<(&str, i32)> = [
            Kind::Usage,
            Kind::NotFound,
            Kind::MachineUnknown,
            Kind::Unavailable,
            Kind::InvalidParams,
            Kind::NeedsTarget,
            Kind::Config,
            Kind::Blocked,
            Kind::StatusMismatch,
            Kind::Finished,
            Kind::Cancelled,
            Kind::Unreachable,
            Kind::SpawnFailed,
            Kind::Internal,
            Kind::Live,
            Kind::Denied,
            Kind::NeedsUpdate,
        ]
        .iter()
        .map(|k| (k.name(), k.exit_code()))
        .collect();
        assert_eq!(
            codes,
            [
                ("usage", 2),
                ("not_found", 3),
                ("machine_unknown", 4),
                ("unavailable", 5),
                ("invalid_params", 6),
                ("needs_target", 7),
                ("config", 8),
                ("blocked", 9),
                ("status_mismatch", 10),
                ("finished", 11),
                ("cancelled", 130),
                ("unreachable", 1),
                ("spawn_failed", 1),
                ("internal", 1),
                ("live", 1),
                ("denied", 1),
                ("needs_update", 1)
            ]
        );
        assert_eq!(
            Exec::exited(3, "hi\n", "e").answer(),
            Answer {
                stdout: "{\"code\":3,\"ms\":12,\"signal\":null,\"stderr\":\"ZQ==\",\"stdout\":\"aGkK\",\"timed_out\":false,\"truncated\":false}\n".into(),
                stderr: String::new(),
                code: 0
            }
        );
        assert_eq!(
            Exec::timed_out(2004).json().to_string(),
            "{\"code\":null,\"ms\":2004,\"signal\":15,\"stderr\":\"\",\"stdout\":\"\",\"timed_out\":true,\"truncated\":false}"
        );
        assert_eq!(Exec::signalled(9).json()["code"], serde_json::Value::Null);
        assert_eq!(
            Exec::exited(0, "", "").truncated().json()["truncated"],
            true
        );
        assert_eq!(
            Exec::exited(5, "out", "err").raw(),
            Answer {
                stdout: "out".into(),
                stderr: "err".into(),
                code: 5
            }
        );
        assert_eq!(
            Exec::timed_out(3000).raw(),
            Answer {
                stdout: String::new(),
                stderr: "[hc] timed out after 3000 ms: ended\n".into(),
                code: 124
            }
        );
        assert_eq!(Exec::signalled(9).raw().code, 137);
        assert_eq!(
            Exec::exited(0, "", "").truncated().raw().stderr,
            "[hc] output cut: kept the first 8 MB of stdout, 1 MB of stderr\n"
        );
        assert_eq!(
            Answer::ok(&serde_json::json!({"b": 1, "a": [true]})).stdout,
            "{\"a\":[true],\"b\":1}\n"
        );
    }

    #[test]
    fn an_answer_is_printed_as_it_is() {
        let odd = Answer {
            stdout: "it's $(x) `y` \"z\"\n".into(),
            stderr: "\\n stays\n".into(),
            code: 3,
        };
        let _herdr = Herdr::answering(&odd);
        let (code, out, err) = herdr_core(&[], b"");
        assert_eq!(
            Answer {
                stdout: out,
                stderr: err,
                code
            },
            odd
        );
    }

    #[test]
    fn a_program_written_is_run_at_once() {
        let dir = Folder::new();
        let p = dir.join("p");
        write_program(&p, "#!/bin/sh\necho ran\n");
        assert_eq!(mode(&p), 0o700);
        let out = command(&p).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "ran\n");
    }
}
