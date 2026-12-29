//! herdr-core, the program that keeps terminals (and the agents in them) alive
//! here and on other machines. Sheepy drives it through its CLI, as Herdr's
//! mods do: `ls`, `send`, `keys`, `interrupt`, `exec --on <machine>`, `events`.

use base64::Engine as _;
use serde::Serialize;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::process::Command;

/// Where herdr-core is: SHEEPY_HC when given (the test setup's own
/// herdr-core), else on PATH, else where its installer puts it. In tests,
/// the stand-in the test made (`fake::Herdr`), never the real one.
pub fn bin() -> PathBuf {
    #[cfg(test)]
    return fake::bin();
    #[cfg(not(test))]
    {
        if let Some(chosen) = std::env::var_os("SHEEPY_HC").filter(|v| !v.is_empty()) {
            return PathBuf::from(chosen);
        }
        if let Some(home) = home() {
            let local = home.join(".local/bin/herdr-core");
            if local.exists() {
                return local;
            }
        }
        PathBuf::from("herdr-core")
    }
}

/// The name of the folder Sheepy keeps its own files in, in a home (here
/// and on every machine): `.sheepy`, or SHEEPY_DIR when it names another
/// one beginning so (the test setup's `.sheepy-test`). In tests, `.sheepy`.
pub fn dir_name() -> String {
    #[cfg(test)]
    return DIR.to_string();
    #[cfg(not(test))]
    dir_name_from(std::env::var("SHEEPY_DIR").ok().as_deref())
}

/// Sheepy's own folder's usual name.
pub const DIR: &str = ".sheepy";

/// Whether this is a test setup (SHEEPY_DIR names another folder): it
/// never updates itself.
pub fn test_setup() -> bool {
    dir_name() != DIR
}

/// The folder's name SHEEPY_DIR asks for (`given`): `.sheepy` followed by
/// letters, digits, `-` or `_`, else `.sheepy`. Never a path.
pub fn dir_name_from(given: Option<&str>) -> String {
    match given {
        Some(d)
            if d.starts_with(DIR)
                && d.len() <= 40
                && d[DIR.len()..]
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') =>
        {
            d.to_string()
        }
        _ => DIR.to_string(),
    }
}

/// Whether this Sheepy has a herdr-core of its own (HC_SESSION names one:
/// the test setup's), so it offers only that core's sessions, never ones
/// running elsewhere on the machine. Whether a conversation runs anywhere
/// is still looked for on the whole machine before one is resumed.
pub fn own_core_only() -> bool {
    #[cfg(test)]
    return false;
    #[cfg(not(test))]
    own_core_from(std::env::var("HC_SESSION").ok().as_deref())
}

/// `own_core_only` for HC_SESSION `given`.
pub fn own_core_from(given: Option<&str>) -> bool {
    given.is_some_and(|s| !s.trim().is_empty() && s.trim() != "default")
}

/// Sheepy's own folder in this computer's home (`dir_name`).
pub fn sheepy_dir() -> Option<PathBuf> {
    home().map(|h| h.join(dir_name()))
}

/// `text` (a command's argument: a script, a path, a helper's folder) with
/// Sheepy's folder `.sheepy/` as `name/`: the same text when that's its
/// name. So every script and path sent to a machine, or run here, uses the
/// folder this Sheepy keeps.
pub fn in_dir_named<'a>(text: &'a str, name: &str) -> std::borrow::Cow<'a, str> {
    let from = concat!(".sheepy", "/");
    if name == DIR || !text.contains(from) {
        return std::borrow::Cow::Borrowed(text);
    }
    std::borrow::Cow::Owned(text.replace(from, &format!("{name}/")))
}

/// `in_dir_named` with this Sheepy's folder.
pub fn in_dir(text: &str) -> std::borrow::Cow<'_, str> {
    in_dir_named(text, &dir_name())
}

/// Each of `args` `in_dir`.
pub(crate) fn all_in_dir<'a>(args: &'a [&'a str]) -> Vec<std::borrow::Cow<'a, str>> {
    args.iter().map(|a| in_dir(a)).collect()
}

/// The home folder of this computer's user ($HOME). In tests, the test's
/// fake home (`fake::Home`), never the real one.
pub fn home() -> Option<PathBuf> {
    #[cfg(test)]
    return Some(fake::home());
    #[cfg(not(test))]
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Whether Sheepy may use a program it found at `path` on `on` (None: this
/// computer): always. In tests, one on this computer only inside a test's
/// own folder, so no test runs a real agent. That includes a stand-in
/// machine (`fake::Herdr::machine`), which runs its programs here; another
/// machine's paths are its own, as in production.
pub fn program_allowed(on: Option<&str>, path: &str) -> bool {
    #[cfg(test)]
    return (on.is_some() && !fake::stand_in_runs_here()) || fake::is_test_path(path);
    #[cfg(not(test))]
    {
        let _ = (on, path);
        true
    }
}

/// A program to run on this computer, with the environment Sheepy has. In
/// tests, with only the fake home's (`fake::machine_env`), so nothing a test
/// runs reaches the real home, shell or PATH. Run it with `spawn_local` or
/// `output_local` (ended, with all it started, if Sheepy stops waiting), or,
/// for an installer, `installer_output` (never ended). Started any other
/// way, it is still ended (alone) when dropped unwaited.
#[allow(clippy::disallowed_methods)] // The one place programs are made.
pub fn local_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg(test)]
    let mut cmd = Command::from(fake::command(program));
    #[cfg(not(test))]
    let mut cmd = Command::new(program);
    cmd.kill_on_drop(true);
    cmd
}

/// A program started on this computer in a process group of its own. If
/// this is dropped before the program ended (Sheepy stopped waiting: a
/// timeout, a call given up), the whole group is ended: the program and
/// everything it started, a pipeline's programs and ones it left running
/// included (unless they made a session of their own).
pub struct LocalChild {
    child: tokio::process::Child,
    /// Its process group (the program's pid), until the program is reaped.
    group: Option<libc::pid_t>,
}

/// Starts `cmd` (made with `local_command`) as a `LocalChild`.
pub fn spawn_local(cmd: &mut Command) -> std::io::Result<LocalChild> {
    let child = cmd.process_group(0).kill_on_drop(true).spawn()?;
    Ok(LocalChild {
        group: child.id().and_then(|id| libc::pid_t::try_from(id).ok()),
        child,
    })
}

/// All of `pipe`, to its end (nothing if there's none).
async fn read_all(pipe: Option<impl tokio::io::AsyncRead + Unpin>) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut all = Vec::new();
    if let Some(mut pipe) = pipe {
        pipe.read_to_end(&mut all).await?;
    }
    Ok(all)
}

/// Starts `cmd` (made with `local_command`) now, as tokio's `output` does,
/// and waits for its end: what it printed. If the wait is dropped first,
/// the program is ended with all it started (`LocalChild`).
pub fn output_local(
    cmd: &mut Command,
) -> impl std::future::Future<Output = std::io::Result<std::process::Output>> + use<> {
    let child = spawn_local(cmd.stdout(Stdio::piped()).stderr(Stdio::piped()));
    async move { child?.output().await }
}

impl LocalChild {
    /// Its stdin, when it was made piped.
    pub fn stdin(&mut self) -> Option<tokio::process::ChildStdin> {
        self.child.stdin.take()
    }

    /// Its stdout, when it was made piped (for tests that read it as it
    /// comes).
    #[cfg(test)]
    pub fn stdout(&mut self) -> Option<tokio::process::ChildStdout> {
        self.child.stdout.take()
    }

    /// Its pid (and its group's id), until it's reaped (for tests).
    #[cfg(test)]
    pub fn id(&self) -> Option<u32> {
        self.child.id()
    }

    /// Waits for it to end: what it printed (its stdout and stderr piped).
    /// Both are read to their end before the program is reaped, so until
    /// then its group's id can't be another's.
    pub async fn output(mut self) -> std::io::Result<std::process::Output> {
        let (stdout, stderr) = (self.child.stdout.take(), self.child.stderr.take());
        let (stdout, stderr) = tokio::try_join!(read_all(stdout), read_all(stderr))?;
        let status = self.reap().await?;
        Ok(std::process::Output {
            status,
            stdout,
            stderr,
        })
    }

    /// Waits for it to end.
    pub async fn wait(mut self) -> std::io::Result<std::process::ExitStatus> {
        self.reap().await
    }

    async fn reap(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let status = self.child.wait().await?;
        self.group = None;
        Ok(status)
    }
}

impl Drop for LocalChild {
    fn drop(&mut self) {
        if let Some(group) = self.group {
            // Not reaped yet (that clears `group`), so the program, a zombie
            // at most, still holds its pid and with it the group's id: the
            // signal can reach no one else's. Its Child, dropped after this,
            // reaps it.
            // SAFETY: killpg takes two integers and touches no memory.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
    }
}

/// How an installer's run went: what it printed, or why it couldn't be run
/// or read.
type InstallerResult = Result<std::process::Output, String>;

/// An installer's run, as it goes: None until it ends.
type InstallerRun = tokio::sync::watch::Receiver<Option<InstallerResult>>;

/// The installers running, by name and home, and those that ended with no
/// one yet told how.
static INSTALLERS: std::sync::Mutex<std::collections::BTreeMap<(String, PathBuf), InstallerRun>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

/// Runs the installer `name` (`cmd`, made with `local_command`), waiting at
/// most `limit`: what it printed, or None when the time ran out. Either way
/// it runs to its end: ended halfway, an installer can leave an app
/// removed and not yet replaced. So it's never ended, it writes to files,
/// not to pipes that would close (and end it at its next line) once Sheepy
/// stops reading, and only one runs at a time: asked again while one Sheepy
/// stopped waiting for still runs, or ended with no one told, this waits
/// for that one and gives its result instead of running `cmd` beside it.
pub async fn installer_output(
    name: &str,
    cmd: &mut Command,
    limit: std::time::Duration,
) -> Result<Option<std::process::Output>, String> {
    let installers = || {
        INSTALLERS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    };
    let key = (name.to_string(), home().unwrap_or_default());
    let mut run = {
        let mut running = installers();
        match running.get(&key) {
            Some(run) => run.clone(),
            None => {
                let run = start_installer(name, cmd).map_err(|e| e.to_string())?;
                running.insert(key.clone(), run.clone());
                run
            }
        }
    };
    let Ok(ended) = tokio::time::timeout(patience(limit), run.wait_for(Option::is_some)).await
    else {
        return Ok(None);
    };
    let result = ended.map(|r| (*r).clone().expect("it ended"));
    // Told now: the next call runs it again.
    let mut running = installers();
    if running.get(&key).is_some_and(|r| r.same_channel(&run)) {
        running.remove(&key);
    }
    result
        .map_err(|_| format!("Sheepy lost track of the {name}"))?
        .map(Some)
}

/// Starts the installer `name` with its output going to files of its own,
/// kept until it ends.
fn start_installer(name: &str, cmd: &mut Command) -> std::io::Result<InstallerRun> {
    let dir = PrivateDir::new("sheepy-installer")?;
    let (out, err) = (dir.join("out"), dir.join("err"));
    let mut child = cmd
        .stdout(std::fs::File::create(&out)?)
        .stderr(std::fs::File::create(&err)?)
        .kill_on_drop(false)
        .spawn()?;
    let (tell, run) = tokio::sync::watch::channel(None);
    let name = name.to_string();
    tokio::spawn(async move {
        let read = |status| -> std::io::Result<std::process::Output> {
            Ok(std::process::Output {
                status,
                stdout: std::fs::read(&out)?,
                stderr: std::fs::read(&err)?,
            })
        };
        let result = child.wait().await.and_then(read).map_err(|e| e.to_string());
        match &result {
            Ok(out) => log::info!("the {name} ended: {}", out.status),
            Err(e) => log::warn!("the {name}: {e}"),
        }
        drop(dir);
        let _ = tell.send(Some(result));
    });
    Ok(run)
}

/// herdr-core (`bin()`), to run. Its stand-in in tests makes its own
/// environment (see `fake`).
#[allow(clippy::disallowed_methods)]
pub fn core_command() -> Command {
    Command::new(bin())
}

/// The temporary folder for Sheepy's own files: the system's. In tests,
/// the fake home's `.tmp`, as for the programs a test runs.
pub fn temp_folder() -> PathBuf {
    #[cfg(test)]
    return fake::home().join(".tmp");
    #[cfg(not(test))]
    std::env::temp_dir()
}

/// A new folder, `<prefix>-<random>`, that only this user can enter
/// (0700): made new, never one that was there, as `mkdtemp` does, so no
/// other call or program shares it. Removed, with everything in it, when
/// dropped.
#[must_use = "the folder is removed as soon as this is dropped"]
pub struct PrivateDir {
    path: PathBuf,
}

impl PrivateDir {
    /// One in `temp_folder()`.
    pub fn new(prefix: &str) -> std::io::Result<PrivateDir> {
        PrivateDir::new_in(&temp_folder(), prefix)
    }

    /// One in `base`.
    pub fn new_in(base: &std::path::Path, prefix: &str) -> std::io::Result<PrivateDir> {
        use std::hash::BuildHasher;
        use std::os::unix::fs::DirBuilderExt;
        use std::sync::atomic::{AtomicU64, Ordering};
        const TRIES: usize = 100;
        static MADE: AtomicU64 = AtomicU64::new(0);
        for _ in 0..TRIES {
            // RandomState's keys are random, and differ for each one made.
            let name = std::collections::hash_map::RandomState::new()
                .hash_one((std::process::id(), MADE.fetch_add(1, Ordering::Relaxed)));
            let path = base.join(format!("{prefix}-{name:016x}"));
            match std::fs::DirBuilder::new().mode(0o700).create(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                made => return made.map(|()| PrivateDir { path }),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            format!("no new folder name in {}", base.display()),
        ))
    }
}

impl std::ops::Deref for PrivateDir {
    type Target = std::path::Path;
    fn deref(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// The test harness: a fake home and a herdr-core stand-in (see its docs).
#[cfg(test)]
pub mod fake;

/// Sheepy's calls, held across a herdr-core update (decision 28).
pub mod hold;

/// The machine an address is on (`vps/t1f`), or None for this computer.
pub fn machine_of(address: &str) -> Option<&str> {
    address.split_once('/').map(|(m, _)| m)
}

#[derive(Debug, Clone, Serialize)]
pub struct Out {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Out {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
}

/// An error herdr-core printed: one line of JSON on stderr,
/// `{"error": {"kind", "message", "hint"}}` (its cli.rs, `fail`).
#[derive(Debug, PartialEq, Eq)]
pub struct CoreError {
    pub kind: String,
    pub message: String,
    pub hint: String,
}

impl CoreError {
    /// The error in `text` (herdr-core's stderr), if it is one: the whole of
    /// it, else its last line.
    pub fn parse(text: &str) -> Option<CoreError> {
        let text = text.trim();
        let last = text.lines().last().unwrap_or("");
        [text, last].into_iter().find_map(|t| {
            let v: serde_json::Value = serde_json::from_str(t).ok()?;
            let e = v.get("error")?;
            let field = |k: &str| e.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
            Some(CoreError {
                kind: field("kind"),
                message: field("message"),
                hint: field("hint"),
            })
            .filter(|e| !e.message.is_empty())
        })
    }

    /// The exit code herdr-core gives with an error of `kind`
    /// (crates/herdr-core/src/rpc.rs, `RpcError::exit_code`; any other
    /// kind, unreachable, spawn_failed, internal and live (`rm` of a
    /// terminal still running, api.rs `terminal_rm`) among them: 1).
    pub fn exit_code_of(kind: &str) -> i32 {
        match kind {
            "usage" => 2,
            "not_found" => 3,
            "machine_unknown" => 4,
            "unavailable" => 5,
            "invalid_params" => 6,
            "needs_target" => 7,
            "config" => 8,
            "blocked" => 9,
            "status_mismatch" => 10,
            "finished" => 11,
            "cancelled" => 130,
            _ => 1,
        }
    }

    /// Whether herdr-core, exiting with `code`, printed it: the code is
    /// the one it gives for the error's kind. A program that `exec` ran
    /// may print the same shape, with its own code. Kinds herdr-core
    /// exits 1 for stay ambiguous: a program that printed one and exited 1
    /// is taken for herdr-core.
    pub fn is_herdr_cores(&self, code: i32) -> bool {
        CoreError::exit_code_of(&self.kind) == code
    }

    /// In plain words for the person: what happened, then what to do.
    pub fn words(&self) -> String {
        if self.hint.is_empty() {
            self.message.clone()
        } else {
            format!("{}; {}", self.message, self.hint)
        }
    }
}

/// Runs herdr-core with `args`; what it printed. Held while herdr-core is
/// updated where it goes (`hold`), and a read herdr-core cut off as it
/// restarted is asked again (`reread`).
pub async fn run(args: &[&str]) -> Result<Out, String> {
    let (_under_way, _) = hold::gate().enter(&hold::target(args)).await;
    asked(args).await
}

/// `run` for a write to one terminal (`send`, `keys`, `interrupt`: its
/// address `args[1]`) that Sheepy knew to have started at `created_ms`
/// when it was made: one that waited for an update goes only if that
/// terminal is still there. An update keeps every terminal, but one may
/// end meanwhile and its address be another's: that one gets nothing,
/// and the person is told.
pub async fn run_to(args: &[&str], created_ms: Option<i64>) -> Result<Out, String> {
    let (_under_way, waited) = hold::gate().enter(&hold::target(args)).await;
    if !waited.is_zero()
        && let (Some(c), Some(address)) = (created_ms, args.get(1))
    {
        let got = asked(&["get", address, "--json"]).await?;
        let started = serde_json::from_str::<serde_json::Value>(got.stdout.trim())
            .ok()
            .and_then(|t| t["created_ms"].as_i64());
        let gone = || {
            format!("{address} ended while herdr-core was being updated: nothing was sent to it")
        };
        match CoreError::parse(&got.stderr) {
            _ if got.ok() && started == Some(c) => {}
            _ if got.ok() => return Err(gone()),
            Some(e) if e.kind == "not_found" => return Err(gone()),
            Some(e) => return Err(e.words()),
            None => return Err(format!("herdr-core exited with {}", got.code)),
        }
    }
    let out = asked(args).await?;
    // Cut off as herdr-core restarted (one under way as a Sheepy started
    // while another's update ran, say): it may have been typed, or not.
    // Never sent again on a guess: it could arrive twice.
    if restarted(&out) {
        return Err(MAYBE_NOT.into());
    }
    Ok(out)
}

/// What a write herdr-core cut off as it restarted is said as: not a
/// failure (it may have gone through), and never sent again by itself.
/// `unsure: ` tells the window so (errors.js `plainError` drops it).
pub const MAYBE_NOT: &str = "unsure: It may not have gone through: herdr-core restarted as it was sent (it was being updated). Look before sending it again.";

/// Runs herdr-core with `args`, past the gate: a read herdr-core cut off
/// as it restarted is asked again (`reread`).
async fn asked(args: &[&str]) -> Result<Out, String> {
    let until = tokio::time::Instant::now() + REREAD_LIMIT;
    loop {
        let out = run_unheld(args).await?;
        if !(rereadable(args) && restarted(&out)) || tokio::time::Instant::now() >= until {
            return Ok(out);
        }
        tokio::time::sleep(REREAD_EVERY).await;
    }
}

/// How soon a read herdr-core cut off is asked again, and for how long: a
/// new core answers within herdr-core's own wait for one (15 s), and a
/// machine's line is back within seconds.
const REREAD_EVERY: std::time::Duration = std::time::Duration::from_millis(250);
const REREAD_LIMIT: std::time::Duration = std::time::Duration::from_secs(15);

/// Whether `args` only read, so asking again can't do anything twice:
/// `get`, `ls`, `read`, `machine ls`, `server status`, `--version`.
pub fn rereadable(args: &[&str]) -> bool {
    matches!(
        args,
        ["get" | "ls" | "read" | "--version", ..]
            | ["machine", "ls", ..]
            | ["server", "status", ..]
    )
}

/// Whether herdr-core said it couldn't answer `out` because its core, or
/// the machine's, restarted under the call (an update): its words in
/// client.rs (`explain_closed`) and remote.rs (`call`). Not a machine
/// still connecting or out of reach: that's said as it is.
pub fn restarted(out: &Out) -> bool {
    if out.ok() {
        return false;
    }
    let Some(e) = CoreError::parse(&out.stderr) else {
        return false;
    };
    e.kind == "unavailable"
        && (e.message.starts_with("the core restarted while this ran")
            || e.message.starts_with("lost the line to "))
}

/// Runs herdr-core with `args` at once, held by nothing: for the update
/// itself (core_update.rs), which holds the others.
pub async fn run_unheld(args: &[&str]) -> Result<Out, String> {
    let args = all_in_dir(args);
    let out = core_command()
        .args(args.iter().map(|a| a.as_ref()))
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| format!("can't run herdr-core: {e}"))?;
    Ok(Out {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// `limit` as Sheepy keeps it: as it is, except in tests, where it is at
/// least `fake::PATIENT` (unless the test is `fake::impatient`), so how
/// busy the computer is doesn't decide whether a test passes. For every
/// limit on a program Sheepy waits for.
pub fn patience(limit: std::time::Duration) -> std::time::Duration {
    #[cfg(test)]
    return fake::patience(limit);
    #[cfg(not(test))]
    limit
}

/// Runs `argv` on `on` (None: this computer, directly), at most `timeout` seconds.
pub async fn exec(on: Option<&str>, argv: &[String], timeout: u64) -> Result<Out, String> {
    match on {
        None => {
            let (prog, rest) = argv.split_first().ok_or("nothing to run")?;
            let rest: Vec<String> = rest.iter().map(|a| in_dir(a).into_owned()).collect();
            let child = output_local(local_command(prog).args(&rest).stdin(Stdio::null()));
            let out =
                tokio::time::timeout(patience(std::time::Duration::from_secs(timeout)), child)
                    .await
                    .map_err(|_| format!("{prog} took longer than {timeout}s"))?
                    .map_err(|e| format!("can't run {prog}: {e}"))?;
            Ok(Out {
                code: out.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            })
        }
        Some(machine) => {
            let out = exec_raw(machine, argv, timeout).await?;
            exec_answer(machine, timeout, &out)
        }
    }
}

/// herdr-core's own answer to running `argv` on `machine` (`exec --json`),
/// at most `timeout` seconds, as it printed it: for a caller that needs
/// herdr-core's error kind, before `exec_answer` reads the program's
/// answer from it.
pub async fn exec_raw(machine: &str, argv: &[String], timeout: u64) -> Result<Out, String> {
    let t = timeout.to_string();
    let mut args = vec![
        "exec",
        "--json",
        "--on",
        machine,
        "--timeout",
        t.as_str(),
        "--",
    ];
    args.extend(argv.iter().map(String::as_str));
    run(&args).await
}

/// What the program `exec --json --on machine` ran printed and its code,
/// from herdr-core's answer `out`; herdr-core's own failure (the machine
/// unreachable, the time up) as an error.
pub fn exec_answer(machine: &str, timeout: u64, out: &Out) -> Result<Out, String> {
    if !out.ok() && out.stdout.trim().is_empty() {
        return Err(CoreError::parse(&out.stderr)
            .map(|e| e.words())
            .unwrap_or_else(|| out.stderr.trim().to_string()));
    }
    let v: serde_json::Value = serde_json::from_str(out.stdout.trim())
        .map_err(|e| format!("herdr-core exec answered something unexpected: {e}"))?;
    let b64 = |k: &str| {
        let s = v.get(k).and_then(|x| x.as_str()).unwrap_or("");
        base64::engine::general_purpose::STANDARD
            .decode(s)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    };
    if v.get("timed_out").and_then(|x| x.as_bool()) == Some(true) {
        return Err(format!("took longer than {timeout}s on {machine}"));
    }
    Ok(Out {
        code: v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1) as i32,
        stdout: b64("stdout"),
        stderr: b64("stderr"),
    })
}

/// Runs `argv` on `machine` with `input` fed to its stdin (herdr-core
/// exec -i), at most `timeout` seconds; its exit code. herdr-core's own
/// failures (the machine unreachable, too much input, the time up) are
/// errors, not exit codes.
pub async fn exec_with_input(
    machine: &str,
    argv: &[&str],
    input: &[u8],
    timeout: u64,
) -> Result<i32, String> {
    use tokio::io::AsyncWriteExt;
    let t = timeout.to_string();
    let mut args = vec!["exec", "-i", "--on", machine, "--timeout", t.as_str(), "--"];
    args.extend(argv);
    let (_under_way, _) = hold::gate().enter(machine).await;
    let args = all_in_dir(&args);
    let mut child = core_command()
        .args(args.iter().map(|a| a.as_ref()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("can't run herdr-core: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    // herdr-core stops reading when it has had enough (or ends early): what
    // it says then is the answer, not the broken pipe.
    let write = async move {
        let written = stdin.write_all(input).await;
        drop(stdin);
        match written {
            Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe => Err(e.to_string()),
            _ => Ok(()),
        }
    };
    // Written while its output is read, all within the time: herdr-core
    // that stops reading without closing its input, or that answers before
    // it has read it all, can't hold Sheepy past it.
    let talk = async {
        let (written, out) = tokio::join!(write, child.wait_with_output());
        written?;
        out.map_err(|e| e.to_string())
    };
    let out = tokio::time::timeout(patience(std::time::Duration::from_secs(timeout + 10)), talk)
        .await
        .map_err(|_| format!("took longer than {timeout}s on {machine}"))??;
    let code = out.status.code().unwrap_or(-1);
    if code != 0 {
        let stderr = String::from_utf8_lossy(&out.stderr);
        if let Some(e) = CoreError::parse(&stderr).filter(|e| e.is_herdr_cores(code)) {
            return Err(e.words());
        }
        // herdr-core's note when it ended the program (its cli/output.rs).
        let timed_out = stderr
            .lines()
            .last()
            .is_some_and(|l| l.starts_with("[hc] timed out after "));
        if code == 124 && timed_out {
            return Err(format!("took longer than {timeout}s on {machine}"));
        }
    }
    Ok(code)
}

/// `sh -c script` with `args` as $1.., on `on`.
pub async fn sh(
    on: Option<&str>,
    script: &str,
    args: &[&str],
    timeout: u64,
) -> Result<Out, String> {
    exec(on, &sh_argv(script, args), timeout).await
}

/// The command line of `sh -c script` with `args` as $1.. (`sh`).
pub fn sh_argv(script: &str, args: &[&str]) -> Vec<String> {
    let mut argv = vec![
        "sh".to_string(),
        "-c".to_string(),
        script.to_string(),
        "sh".to_string(),
    ];
    argv.extend(args.iter().map(|s| s.to_string()));
    argv
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sheepys_folder_is_dot_sheepy_unless_another_sheepy_name_is_asked_for() {
        assert_eq!(dir_name_from(None), ".sheepy");
        assert_eq!(dir_name_from(Some(".sheepy-test")), ".sheepy-test");
        assert_eq!(dir_name_from(Some(".sheepy_2")), ".sheepy_2");
        for bad in [
            "",
            "sheepy",
            ".sheepy/x",
            "../.sheepy",
            ".sheepy-a b",
            ".sheepy-$x",
            ".other",
        ] {
            assert_eq!(dir_name_from(Some(bad)), ".sheepy", "{bad}");
        }
        assert_eq!(
            dir_name_from(Some(&format!(".sheepy-{}", "x".repeat(40)))),
            ".sheepy"
        );
        assert_eq!(dir_name(), ".sheepy", "tests keep the usual name");
    }

    #[test]
    fn only_a_named_herdr_core_session_is_sheepys_own() {
        assert!(!own_core_from(None));
        assert!(!own_core_from(Some("")));
        assert!(!own_core_from(Some("default")));
        assert!(own_core_from(Some("sheepy-test")));
    }

    #[test]
    fn scripts_and_paths_use_sheepys_folder() {
        let script =
            r#"d="$HOME/.sheepy/agents/$1"; ls "$HOME"/.sheepy/agents/*/state ~/.sheepy/images"#;
        assert_eq!(in_dir_named(script, ".sheepy"), script);
        assert!(matches!(
            in_dir_named(script, ".sheepy"),
            std::borrow::Cow::Borrowed(_)
        ));
        assert_eq!(
            in_dir_named(script, ".sheepy-test"),
            r#"d="$HOME/.sheepy-test/agents/$1"; ls "$HOME"/.sheepy-test/agents/*/state ~/.sheepy-test/images"#
        );
        // A settings backup's name isn't the folder.
        assert_eq!(
            in_dir_named("x.sheepy-backup", ".sheepy-test"),
            "x.sheepy-backup"
        );
    }
    use fake::answer::{Answer, Exec, Kind};

    #[tokio::test]
    async fn herdr_core_is_the_tests_stand_in_and_never_the_real_one() {
        assert_eq!(bin(), PathBuf::from(fake::NO_HERDR));
        let none = run(&["ls"]).await.unwrap_err();
        assert_eq!(none, "can't run herdr-core: Not a directory (os error 20)");
        let herdr = fake::Herdr::new("echo listed");
        let out = run(&["ls", "--json"]).await.unwrap();
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (0, "listed\n", "")
        );
        assert_eq!(herdr.calls(), [["ls", "--json"]]);
        drop(herdr);
        assert_eq!(
            run(&["ls"]).await.unwrap_err(),
            none,
            "gone with the stand-in"
        );
    }

    #[tokio::test]
    async fn exec_on_a_machine_goes_through_herdr_core_and_decodes_its_answer() {
        let herdr = fake::Herdr::answering(&Exec::exited(3, "hi\n", "e").answer());
        let out = exec(Some("vps"), &["echo".into(), "hi".into()], 7)
            .await
            .unwrap();
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (3, "hi\n", "e")
        );
        assert_eq!(
            herdr.calls(),
            [[
                "exec",
                "--json",
                "--on",
                "vps",
                "--timeout",
                "7",
                "--",
                "echo",
                "hi"
            ]]
        );
    }

    /// A stand-in that says `error` (herdr-core's JSON, exit 5) to the
    /// first `n` calls, then answers `{"ok":true}`.
    fn cut_off(n: u32, message: &str) -> fake::Herdr {
        let e = serde_json::json!({"error": {"kind": "unavailable", "message": message, "hint": "run the command again"}});
        fake::Herdr::new(&format!(
            "n=$(ls \"$(dirname \"$0\")/calls\" | wc -l); [ \"$n\" -gt {n} ] || {{ echo {} >&2; exit 5; }}; echo '{{\"ok\":true}}'",
            fake::quote(&e.to_string())
        ))
    }

    #[tokio::test]
    async fn a_read_cut_off_by_a_restart_is_asked_again() {
        for message in [
            "the core restarted while this ran (an update?)",
            "lost the line to vps during the call",
        ] {
            let herdr = cut_off(2, message);
            let out = run(&["get", "vps/t1", "--json"]).await.unwrap();
            assert!(out.ok(), "{message}: {out:?}");
            assert_eq!(out.stdout.trim(), r#"{"ok":true}"#);
            assert_eq!(herdr.calls().len(), 3, "{message}");
        }
        for args in [
            &["ls", "--json"][..],
            &["machine", "ls", "--json"],
            &["server", "status", "--json"],
            &["read", "t1", "--lines", "30"],
            &["--version"],
        ] {
            let herdr = cut_off(1, "the core restarted while this ran (an update?)");
            assert!(run(args).await.unwrap().ok(), "{args:?}");
            assert_eq!(herdr.calls().len(), 2, "{args:?}");
        }
    }

    #[tokio::test]
    async fn a_change_cut_off_by_a_restart_is_never_made_twice() {
        // It may have been done: the caller reads what herdr-core has now.
        for args in [
            &["send", "t1", "hello"][..],
            &["keys", "t1", "enter"],
            &["interrupt", "t1"],
            &["run", "--bg", "--json", "--", "sh"],
            &["kill", "t1"],
            &["rm", "t1"],
            &["label", "t1", "sheepy.group=a"],
            &["exec", "--json", "--on", "vps", "--", "true"],
            &["machine", "update", "vps", "--json"],
            &["update", "--version", "0.1.23", "--json"],
        ] {
            let herdr = cut_off(1, "the core restarted while this ran (an update?)");
            let out = run(args).await.unwrap();
            assert!(!out.ok() && restarted(&out), "{args:?}: {out:?}");
            assert_eq!(herdr.calls().len(), 1, "{args:?}");
        }
        // Nor any other error, for a read: a machine still connecting, or
        // out of reach, is said as it is.
        for (kind, message) in [
            (Kind::NotFound, "no terminal t9"),
            (Kind::Unavailable, "still connecting to vps"),
            (
                Kind::Unavailable,
                "vps is unreachable: ssh: connection refused",
            ),
        ] {
            let herdr = fake::Herdr::answering(&Answer::error(kind, message, ""));
            let out = run(&["get", "vps/t9", "--json"]).await.unwrap();
            assert!(!out.ok() && !restarted(&out), "{message}");
            assert_eq!(herdr.calls().len(), 1, "{message}");
        }
    }

    #[tokio::test]
    async fn a_call_waits_while_herdr_core_is_updated_where_it_goes() {
        let herdr = fake::Herdr::new("echo '{}'");
        let closed = hold::gate()
            .close("vps", std::time::Duration::from_secs(1), hold::LONG)
            .await
            .unwrap();
        let held = tokio::spawn(async { run(&["get", "vps/t1", "--json"]).await.unwrap() });
        // Elsewhere: at once.
        assert!(run(&["get", "t1", "--json"]).await.unwrap().ok());
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert_eq!(herdr.calls().len(), 1, "vps's call waits");
        drop(closed);
        assert!(held.await.unwrap().ok());
        assert_eq!(herdr.calls().len(), 2);
        // Held, and the update's own calls go at once.
        let _closed = hold::gate()
            .close("", std::time::Duration::from_secs(1), hold::LONG)
            .await
            .unwrap();
        assert!(run_unheld(&["--version"]).await.unwrap().ok());
        assert_eq!(herdr.calls().len(), 3);
    }

    /// Sends held by an update go once it's done in the order they came,
    /// each after the one before it ended: herdr-core gets them as the
    /// person sent them, whichever takes longer.
    #[tokio::test]
    async fn held_calls_go_in_the_order_they_came() {
        // The first sent takes longest: let go together, it'd land last.
        let herdr = fake::Herdr::new(
            r#"case "$3" in m*) sleep "0.$(( 8 - ${3#m} ))" ;; esac; echo "$3" >> "$HERDR_STAND_IN/got"; echo '{}'"#,
        );
        let closed = hold::gate()
            .close("vps", std::time::Duration::from_secs(1), hold::LONG)
            .await
            .unwrap();
        let mut sends = vec![];
        for i in 0..6 {
            sends.push(tokio::spawn(async move {
                run(&["send", "vps/t1", &format!("m{i}"), "--json"])
                    .await
                    .unwrap()
            }));
            // Each held before the next comes.
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
        assert!(herdr.calls().is_empty(), "held");
        drop(closed);
        for s in sends {
            assert!(s.await.unwrap().ok());
        }
        let got = std::fs::read_to_string(herdr.dir().join("got")).unwrap();
        assert_eq!(got, "m0\nm1\nm2\nm3\nm4\nm5\n");
    }

    /// A send, keys or interrupt that waited for an update goes only to
    /// the terminal Sheepy meant when it was made: one that ended
    /// meanwhile, its address now another's, gets nothing.
    #[tokio::test]
    async fn a_held_write_goes_only_to_the_terminal_it_meant() {
        // vps/t1 started at 200 now; Sheepy knew it at 100.
        let herdr = fake::Herdr::new(
            r#"case "$1" in get) echo '{"address":"vps/t1","state":"live","created_ms":200}' ;; *) echo '{}' ;; esac"#,
        );
        for args in [
            &["send", "vps/t1", "hello"][..],
            &["keys", "vps/t1", "enter"],
            &["interrupt", "vps/t1"],
        ] {
            let closed = hold::gate()
                .close("vps", std::time::Duration::from_secs(1), hold::LONG)
                .await
                .unwrap();
            let held = tokio::spawn(async move { run_to(args, Some(100)).await });
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            drop(closed);
            let e = held.await.unwrap().unwrap_err();
            assert!(
                e.contains("ended while herdr-core was being updated"),
                "{e}"
            );
            assert!(
                herdr.calls().iter().all(|c| c[0] == "get"),
                "{args:?}: {:?}",
                herdr.calls()
            );
        }
        // The same one still there: it goes. Not held: as asked.
        let closed = hold::gate()
            .close("vps", std::time::Duration::from_secs(1), hold::LONG)
            .await
            .unwrap();
        let held = tokio::spawn(async { run_to(&["send", "vps/t1", "hi"], Some(200)).await });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        drop(closed);
        assert!(held.await.unwrap().unwrap().ok());
        assert!(
            run_to(&["send", "vps/t1", "hi"], Some(100))
                .await
                .unwrap()
                .ok()
        );
        let sent: Vec<_> = herdr
            .calls()
            .into_iter()
            .filter(|c| c[0] == "send")
            .collect();
        assert_eq!(sent.len(), 2);
    }

    /// A write herdr-core cut off as it restarted is said as maybe not
    /// gone through, and isn't sent again; a read is asked again.
    #[tokio::test]
    async fn a_write_cut_off_by_a_restart_may_not_have_gone_through() {
        let cut = Answer::error(
            Kind::Unavailable,
            "the core restarted while this ran (an update?)",
            "",
        );
        for args in [
            &["send", "t1", "hello"][..],
            &["keys", "vps/t1", "enter"],
            &["interrupt", "t1"],
        ] {
            let herdr = fake::Herdr::answering(&cut);
            let e = run_to(args, Some(100)).await.unwrap_err();
            assert_eq!(e, MAYBE_NOT, "{args:?}");
            assert_eq!(herdr.calls().len(), 1, "{args:?}: sent once");
        }
        // Lost on a machine's line, the same.
        let herdr = fake::Herdr::answering(&Answer::error(
            Kind::Unavailable,
            "lost the line to vps during the call",
            "",
        ));
        assert_eq!(
            run_to(&["send", "vps/t1", "hi"], None).await.unwrap_err(),
            MAYBE_NOT
        );
        assert_eq!(herdr.calls().len(), 1);
        // Another error is as herdr-core said it.
        let _herdr = fake::Herdr::answering(&Answer::error(Kind::NotFound, "no terminal t9", ""));
        let out = run_to(&["send", "t9", "hi"], None).await.unwrap();
        assert!(!out.ok());
    }

    #[tokio::test]
    async fn exec_on_a_machine_says_why_it_failed() {
        let argv = ["true".to_string()];
        let call = [
            "exec",
            "--json",
            "--on",
            "vps",
            "--timeout",
            "2",
            "--",
            "true",
        ];
        {
            let herdr = fake::Herdr::answering(&Exec::timed_out(2004).answer());
            let err = exec(Some("vps"), &argv, 2).await.unwrap_err();
            assert_eq!(err, "took longer than 2s on vps");
            assert_eq!(herdr.calls(), [call]);
        }
        {
            let herdr = fake::Herdr::answering(&Answer::error(
                Kind::Unreachable,
                "cannot reach vps: ssh: connect to host vps port 22: Connection refused",
                "check that `ssh vps` logs in without a password prompt (keys or an agent)",
            ));
            assert_eq!(
                exec(Some("vps"), &argv, 2).await.unwrap_err(),
                "cannot reach vps: ssh: connect to host vps port 22: Connection refused; \
                 check that `ssh vps` logs in without a password prompt (keys or an agent)"
            );
            assert_eq!(herdr.calls(), [call]);
        }
        {
            let _herdr = fake::Herdr::answering(&Answer::error(
                Kind::MachineUnknown,
                "unknown machine \"vps\"",
                "no machines yet: hc machine add <ssh-target>",
            ));
            assert_eq!(
                exec(Some("vps"), &argv, 2).await.unwrap_err(),
                "unknown machine \"vps\"; no machines yet: hc machine add <ssh-target>"
            );
        }
        {
            let _herdr = fake::Herdr::new("echo 'not herdr-core JSON' >&2; exit 1");
            assert_eq!(
                exec(Some("vps"), &argv, 2).await.unwrap_err(),
                "not herdr-core JSON",
                "anything else: its words"
            );
        }
        {
            let herdr = fake::Herdr::new("echo not json");
            let err = exec(Some("vps"), &argv, 2).await.unwrap_err();
            assert_eq!(
                err,
                "herdr-core exec answered something unexpected: expected ident at line 1 column 2"
            );
            assert_eq!(herdr.calls(), [call]);
        }
    }

    #[tokio::test]
    async fn exec_with_input_feeds_it_and_gives_the_exit_code() {
        let herdr = fake::Herdr::answering(&Exec::exited(5, "", "").raw());
        let code = exec_with_input("vps", &["tee", "f"], b"some input", 3)
            .await
            .unwrap();
        assert_eq!(code, 5);
        assert_eq!(
            herdr.calls(),
            [[
                "exec",
                "-i",
                "--on",
                "vps",
                "--timeout",
                "3",
                "--",
                "tee",
                "f"
            ]]
        );
        assert_eq!(herdr.stdin(0).as_deref(), Some(&b"some input"[..]));
    }

    /// herdr-core that never reads the input (more than a pipe holds) nor
    /// closes it doesn't hold Sheepy past the time it gave the call.
    #[tokio::test]
    async fn input_herdr_core_never_reads_is_given_up_on_in_time() {
        let _real_limits = fake::impatient();
        let herdr = fake::Herdr::new("");
        herdr.stall_before_reading();
        let input = vec![b'x'; 1 << 20];
        let err = exec_with_input("vps", &["cat"], &input, 0)
            .await
            .unwrap_err();
        assert_eq!(err, "took longer than 0s on vps");
    }

    /// herdr-core's own failures are errors; the program's exit code,
    /// whatever it is, is the answer.
    #[tokio::test]
    async fn exec_with_input_tells_herdr_cores_errors_from_the_programs() {
        {
            let _herdr = fake::Herdr::answering(&Answer::error(
                Kind::Unreachable,
                "cannot reach vps: Connection refused",
                "check that `ssh vps` logs in without a password prompt (keys or an agent)",
            ));
            assert_eq!(
                exec_with_input("vps", &["true"], b"x", 3).await,
                Err("cannot reach vps: Connection refused; \
                     check that `ssh vps` logs in without a password prompt (keys or an agent)"
                    .into())
            );
        }
        {
            let _herdr = fake::Herdr::answering(&Exec::timed_out(3000).raw());
            assert_eq!(
                exec_with_input("vps", &["sleep", "9"], b"x", 3).await,
                Err("took longer than 3s on vps".into())
            );
        }
        {
            // More than herdr-core takes: it stops reading and says so.
            let herdr = fake::Herdr::new("true");
            let big = vec![b'x'; fake::MAX_STDIN + (1 << 20)];
            assert_eq!(
                exec_with_input("vps", &["true"], &big, 3).await,
                Err("at most 8 MB piped in".into())
            );
            assert_eq!(herdr.calls().len(), 1);
        }
        {
            let _herdr = fake::Herdr::answering(&Exec::exited(124, "", "its own words\n").raw());
            assert_eq!(
                exec_with_input("vps", &["timeout", "1", "x"], b"x", 3).await,
                Ok(124),
                "the program's own 124"
            );
        }
        {
            // A program's own error in herdr-core's shape, with an exit code
            // herdr-core wouldn't give for it (unavailable is 5): the
            // program's.
            let said = Answer::error(Kind::Unavailable, "the program said this", "").stderr;
            let _herdr = fake::Herdr::answering(&Exec::exited(3, "", &said).raw());
            assert_eq!(exec_with_input("vps", &["x"], b"x", 3).await, Ok(3));
        }
    }

    #[test]
    fn machine_of_reads_the_address() {
        assert_eq!(machine_of("vps/t1f"), Some("vps"));
        assert_eq!(machine_of("t3"), None);
    }

    #[tokio::test]
    async fn local_exec_runs_directly() {
        let _home = fake::Home::new();
        let out = sh(None, "echo \"$1\"; echo e >&2; exit 4", &["hi there"], 5)
            .await
            .unwrap();
        assert_eq!(out.code, 4);
        assert_eq!(out.stdout, "hi there\n");
        assert_eq!(out.stderr, "e\n");
    }

    #[tokio::test]
    async fn local_exec_times_out() {
        let _real_limits = fake::impatient();
        let _home = fake::Home::new();
        let err = sh(None, "sleep 3", &[], 1).await.unwrap_err();
        assert_eq!(err, "sh took longer than 1s");
    }

    /// Whether process `pid` (one this test started) has ended: gone, or
    /// only waiting to be reaped, within 30 s (a busy computer can take a
    /// while to end a process group; it's at once otherwise). Asks the system's own `ps`,
    /// which also sees a process that has left the test's process tree.
    async fn ends(pid: &str) -> bool {
        for _ in 0..300 {
            let ps = fake::command("/bin/sh")
                .args([
                    "-c",
                    r#"for ps in /bin/ps /usr/bin/ps; do [ -x "$ps" ] && exec "$ps" -o stat= -p "$1"; done"#,
                    "sh",
                    pid,
                ])
                .output()
                .unwrap();
            let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
            if stat.is_empty() || stat.starts_with('Z') {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        false
    }

    /// Reads the pid a script left in `file`, once it's there (within 60 s,
    /// else the test fails rather than waiting forever).
    async fn pid_in(file: &std::path::Path) -> String {
        for _ in 0..3000 {
            if let Ok(pid) = std::fs::read_to_string(file) {
                return pid.trim().to_string();
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("no pid in {} after 60 s", file.display())
    }

    /// Runs `script` with `sh`, given up on after a timeout, until a run
    /// gets as far as leaving a pid in each of `files`: 1 s, then 2, 4, 8
    /// and 16. On a busy computer a run can be given up on before it starts,
    /// and so leave none, and then there's nothing to look for. The pids,
    /// once each is there; every pid left is ended if the test fails.
    async fn given_up(
        home: &fake::Home,
        started: &fake::EndsOnPanic,
        script: &str,
        files: &[&str],
    ) -> Vec<String> {
        for secs in [1, 2, 4, 8, 16] {
            for f in files {
                let _ = std::fs::remove_file(home.join(f));
            }
            let err = sh(None, script, &[], secs).await.unwrap_err();
            assert_eq!(err, format!("sh took longer than {secs}s"));
            // Given up on, its group is ended: nothing more is written.
            let pids: Vec<String> = files
                .iter()
                .filter_map(|f| std::fs::read_to_string(home.join(f)).ok())
                .map(|p| p.trim().to_string())
                .collect();
            for pid in &pids {
                started.add(pid);
            }
            if pids.len() == files.len() {
                return pids;
            }
        }
        panic!("no run of the script got as far as its pids in 16 s")
    }

    /// A program made with `local_command` but started some other way is
    /// ended all the same when dropped before it ends.
    #[tokio::test]
    async fn a_local_program_dropped_unwaited_is_ended() {
        let home = fake::Home::new();
        let started = fake::EndsOnPanic::default();
        let child = local_command("sh")
            .args([
                "-c",
                r#"echo $$ > "$HOME/pid.part"; mv "$HOME/pid.part" "$HOME/pid"; exec sleep 3600"#,
            ])
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let pid = pid_in(&home.join("pid")).await;
        started.add(&pid);
        drop(child);
        assert!(ends(&pid).await);
    }

    /// A call Sheepy stops waiting for ends its process, here or through
    /// herdr-core, rather than leaving it running.
    #[tokio::test]
    async fn a_call_given_up_on_ends_its_process() {
        let _real_limits = fake::impatient();
        let home = fake::Home::new();
        let started = fake::EndsOnPanic::default();
        let pid = given_up(
            &home,
            &started,
            r#"echo $$ > "$HOME/pid.part"; mv "$HOME/pid.part" "$HOME/pid"; exec sleep 3600"#,
            &["pid"],
        )
        .await
        .remove(0);
        assert!(ends(&pid).await, "the local one");
        // And what it started: a pipeline's programs (as in `curl … | sh`)
        // and one it left running.
        let pids = given_up(
            &home,
            &started,
            r#"sleep 3600 & echo $! > "$HOME/left.part"; mv "$HOME/left.part" "$HOME/left"
sh -c 'echo $$ > "$HOME/piped.part"; mv "$HOME/piped.part" "$HOME/piped"; exec sleep 3600' | cat"#,
            &["piped", "left"],
        )
        .await;
        assert!(ends(&pids[0]).await, "a program in its pipeline");
        assert!(ends(&pids[1]).await, "a program it left running");

        let herdr = fake::Herdr::new(
            r#"echo $$ > "$HERDR_STAND_IN/pid.part"; mv "$HERDR_STAND_IN/pid.part" "$HERDR_STAND_IN/pid"; exec sleep 3600"#,
        );
        let file = herdr.dir().join("pid");
        let pid = tokio::select! {
            _ = run(&["events", "--json"]) => panic!("it ended by itself"),
            pid = pid_in(&file) => pid,
        };
        started.add(&pid);
        assert!(ends(&pid).await, "herdr-core's");
    }

    /// An installer Sheepy stops waiting for runs to its end all the same:
    /// ended halfway, it could leave an app removed and not yet replaced.
    /// Its output after that goes nowhere, not into a closed pipe.
    #[tokio::test]
    async fn an_installer_given_up_on_runs_to_its_end() {
        let home = fake::Home::new();
        home.write(
            "downloads/install.sh",
            r#"sleep 2; echo "installing"; echo "still installing" >&2; echo done > "$HOME/finished""#,
        );
        let script = format!("curl -fsSL {} | sh", fake::download("install.sh"));
        // Given up on after its real 1 s; the script takes 2 at least.
        let late = {
            let _real_limits = fake::impatient();
            installer_output(
                "test installer",
                local_command("sh")
                    .args(["-c", &script])
                    .stdin(Stdio::null()),
                std::time::Duration::from_secs(1),
            )
            .await
            .unwrap()
        };
        assert!(late.is_none(), "{late:?}");
        let finished = home.join("finished");
        let until = std::time::Instant::now() + fake::PATIENT;
        while !finished.exists() && std::time::Instant::now() < until {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&finished).ok().as_deref(),
            Some("done\n")
        );
        // In time, what it said comes back.
        let said = installer_output(
            "another test installer",
            local_command("sh")
                .args(["-c", "echo out; echo err >&2; exit 3"])
                .stdin(Stdio::null()),
            std::time::Duration::from_secs(20),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            (
                said.status.code(),
                said.stdout.as_slice(),
                said.stderr.as_slice()
            ),
            (Some(3), &b"out\n"[..], &b"err\n"[..])
        );
    }

    /// Asked for again while one it gave up on still runs, Sheepy waits for
    /// that one and gives its result, running no second one beside it (two
    /// at once could each remove the app the other put in place). Once
    /// that result is given, the next ask runs it again.
    #[tokio::test]
    async fn an_installer_still_running_is_waited_for_not_run_again() {
        let home = fake::Home::new();
        home.write(
            "downloads/install.sh",
            r#"n=$(($(cat "$HOME/runs" 2>/dev/null || echo 0) + 1)); echo $n > "$HOME/runs"
until [ -e "$HOME/go" ]; do sleep 0.05; done
echo "run $n installed""#,
        );
        let script = format!("curl -fsSL {} | sh", fake::download("install.sh"));
        let install = || {
            let mut cmd = local_command("sh");
            cmd.args(["-c", &script]).stdin(Stdio::null());
            cmd
        };
        let ask = |limit| {
            let mut cmd = install();
            async move { installer_output("test installer", &mut cmd, limit).await }
        };
        // It waits for "go", so it can't end in its real 100 ms.
        let given_up = {
            let _real_limits = fake::impatient();
            ask(std::time::Duration::from_millis(100)).await.unwrap()
        };
        assert!(given_up.is_none(), "{given_up:?}");
        std::fs::write(home.join("go"), "").unwrap();
        let said = |out: Option<std::process::Output>| {
            String::from_utf8(out.expect("in time").stdout).unwrap()
        };
        let long = std::time::Duration::from_secs(600);
        assert_eq!(said(ask(long).await.unwrap()), "run 1 installed\n");
        assert_eq!(said(ask(long).await.unwrap()), "run 2 installed\n");
        assert_eq!(std::fs::read_to_string(home.join("runs")).unwrap(), "2\n");
    }

    #[test]
    fn the_home_is_the_tests_own() {
        assert_eq!(home(), Some(PathBuf::from(fake::NO_HOME)));
        let fake = fake::Home::new();
        assert_eq!(home().as_deref(), Some(fake.path()));
        assert_ne!(home(), std::env::var_os("HOME").map(PathBuf::from));
    }
}
