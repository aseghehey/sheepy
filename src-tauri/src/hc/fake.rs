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
//!   nothing can find, or `kill`, any other); and an `ssh` that reads only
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
//!   ends (no `&`): nothing stops them.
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
    "uname",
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
    "lsof",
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
/// descendants only; any other process is as if it weren't there, so no
/// script a test runs can list or signal (`kill $(ps …)`) the developer's.
/// The root is the whole test binary, not the one test: a test can still
/// see the programs other tests running beside it started.
const PS: &str = r#"#!/bin/sh
for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done
ours=$("$real" -e -o pid= -o ppid= | awk -v root="$SHEEPY_TEST_PROCESS" '
  { up[$1] = $2; pid[NR] = $1 }
  END {
    for (i = 1; i <= NR; i++) {
      q = up[pid[i]]; n = 0
      while (q != "" && q != root && q + 0 > 1 && n < 1000) { q = up[q]; n++ }
      if (q == root) printf " %s ", pid[i]
    }
  }')
prev=
for a in "$@"; do
  if [ "$prev" = -p ]; then
    case $ours in *" $a "*) exec "$real" "$@" ;; *) exit 1 ;; esac
  fi
  prev=$a
done
"$real" -o pid= "$@" | awk -v ours="$ours" 'index(ours, " " $1 " ") { sub(/^ *[0-9]+ /, ""); print }'
"#;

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
/// would fail ("Text file busy").
pub fn write_program(path: &Path, text: &str) {
    let mut source = path.as_os_str().to_owned();
    source.push(".text");
    std::fs::write(&source, text).unwrap();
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
    write_program(&bin.join("ps"), PS);
    write_program(&bin.join("ssh"), SSH);
    for name in SYSTEM_TOOLS {
        let real = std::env::split_paths(SYSTEM_PATH)
            .map(|dir| dir.join(name))
            .find(|p| p.is_file());
        if let Some(real) = real {
            std::os::unix::fs::symlink(real, bin.join(name)).unwrap();
        }
    }
}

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
        }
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
    /// `new`'s; "" answers it with a `usage` error.
    pub fn machine(others: &str) -> Herdr {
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
        let mut herdr = Herdr::new(&format!(
            r#"if [ "$1" = exec ]; then
  shift; json=0
  while [ $# -gt 0 ]; do
    case $1 in --) shift; break ;; --json) json=1 ;; --on|--timeout|--cwd|--env) shift ;; esac
    shift
  done
  cd "$HOME" || exit 1
  if [ $# = 1 ]; then case $1 in *[[:space:]\;\|\&\<\>\$\`\*\?\(\)\{{\}}~\'\"]*) set -- sh -c "$1" ;; esac; fi
  command -v -- "$1" > /dev/null 2>&1 || {{ {missing}; }}
  [ "$reads" = 1 ] || exec < /dev/null
  [ "$json" = 1 ] || {{ "$@"; exit; }}
  (exec "$@" > "$w/out" 2> "$w/err") 2> /dev/null; s=$?
  code=$s; signal=null
  if [ $s -gt 128 ] && [ $s -le 192 ]; then code=null; signal=$((s - 128)); fi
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
        if !std::thread::panicking() && !self.registered.used.get() && !self.asked.get() {
            panic!(
                "a herdr-core stand-in went unused: nothing ran it and the test didn't look at \
                 its calls (was it `let _ = Herdr::new(..)`, dropped at once? name it `_herdr`)"
            );
        }
    }
}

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
    /// spawn_failed and internal are among "anything else": 1).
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
                ("internal", 1)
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
