//! Bringing a session into Sheepy, end to end, on this computer and on a
//! machine: the Rust commands driven against herdr-core's stand-in with
//! terminals (`fake::Herdr::with_terminals`), Sheepy's real scripts and
//! helper, and stand-ins for Claude Code and Codex that speak their
//! protocols as the helper drives them (shapes from the recordings of
//! Claude Code 2.1.351 and Codex 0.178 in test/helper-signals.test.js).
//! Each failure is asserted as the person sees it: the error's words, what
//! herdr-core was asked, the helper's state, and why a chat was given up on
//! (`gave_up`), not how long it took, which load stretches.

use super::*;
use crate::hc::fake::{self, Herdr, Home};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Kiro's: how its running sessions are found, and moved.
mod kiro;

/// The conversations the stand-ins have: Claude Code's, and Codex's thread.
pub(crate) const SID: &str = "0412402d-2239-43de-b2a4-2e360538da88";
const TID: &str = "01a23391-ddb5-7183-a25d-c6052d8c7d86";

/// Why Sheepy gave up on each chat it waited for in this test since the
/// last call, in order. The wait is 120 s here (`ready_watch::SECS`), so a
/// chat given up on "at once" has its own reason, never the wait's end,
/// however loaded the computer is.
fn gave_up() -> Vec<String> {
    ready_watch::GAVE_UP.with(|g| std::mem::take(&mut *g.borrow_mut()))
}

/// How long a test waits for something it then checks (a start noted, a
/// screen's words): only as long as it takes, so generous.
const WAIT: Duration = Duration::from_secs(15);

/// What a stand-in agent does, from the words in `~/agent-does` on its
/// machine: `quit` (it quits as it starts in Sheepy's chat, with its reason
/// on stderr), `ignore-term` (in a terminal, SIGTERM doesn't end it),
/// `uninstall-on-term` (in a terminal, SIGTERM ends it and its program is
/// gone, as when an update moved it), `term-waits` (in a terminal, it runs
/// a tool that ignores SIGTERM, its pid in `~/tool`, and on SIGTERM waits
/// for it to end before it ends: as Claude Code waits on what it ends
/// itself), `quits-late` (in a terminal, on SIGTERM it quits once the test
/// writes `~/may-quit`, and it notes when in `~/quit`), `signed-out` (it isn't signed in, as
/// its sign-in check says), `broken` (its `--version` fails: an install
/// half gone), `turns-busy` (a held chat's checks mark its records busy),
/// `copy-appears` (they list the processes staged in `~/later` on its
/// machine). Without a conversation's log it can't resume it, and says so
/// as the agent does. Every start is noted in `~/agent-runs` (its
/// arguments); the checks a held chat makes before it begins
/// (`--version`, the sign-in's) in `~/agent-checks` instead.
const AGENT_COMMON: &str = r#"
import glob, json, os, shutil, signal, sys, time
args = sys.argv[1:]
home = os.environ["HOME"]
name = os.path.basename(sys.argv[0])
try:
    does = open(os.path.join(home, "agent-does")).read().split()
except OSError:
    does = []
if args in (["--version"], ["auth", "status"], ["login", "status"], ["whoami", "--format", "json"]):
    with open(os.path.join(home, "agent-checks"), "a") as f:
        f.write(json.dumps([name] + args) + "\n")
    # The person typed in the copy a move readies a chat for: its record
    # says it's working from now on.
    if "turns-busy" in does:
        for path in glob.glob(os.path.join(home, ".claude/sessions/*.json")):
            with open(path) as f:
                record = json.load(f)
            record["status"] = "busy"
            with open(path, "w") as f:
                json.dump(record, f)
    # The person started the conversation again elsewhere meanwhile: what
    # ~/later lists (fake::add_process into it) joins the machine's
    # processes, once (the first check to claim it).
    if "copy-appears" in does:
        claimed = os.path.join(home, "later-%d" % os.getpid())
        try:
            os.rename(os.path.join(home, "later"), claimed)
        except OSError:
            claimed = None
        if claimed:
            staged = os.path.join(claimed, ".harness")
            for pid in os.listdir(os.path.join(staged, "proc")):
                os.rename(os.path.join(staged, "proc", pid), os.path.join(home, ".harness/proc", pid))
            with open(os.path.join(staged, "processes")) as f:
                lines = f.read()
            with open(os.path.join(home, ".harness/processes"), "a") as f:
                f.write(lines)
            shutil.rmtree(claimed)
    if args == ["--version"]:
        if "broken" in does:
            sys.stderr.write("Error: Cannot find module '../lib/cli.js'\n")
            sys.exit(1)
        print("2.1.351 (Claude Code)" if name == "claude" else "codex-cli 0.178.0")
        sys.exit(0)
    signed_in = "signed-out" not in does
    if args[0] == "auth":
        print(json.dumps({"loggedIn": signed_in, "authMethod": "claude.ai" if signed_in else "none"}))
    elif args[0] == "whoami":
        print(json.dumps({"account": "me" if signed_in else None}))
    else:
        print("Logged in using ChatGPT" if signed_in else "Not logged in")
    sys.exit(0 if signed_in else 1)
with open(os.path.join(home, "agent-runs"), "a") as f:
    f.write(json.dumps([name] + args) + "\n")
def out(o):
    sys.stdout.write(json.dumps(o) + "\n")
    sys.stdout.flush()
def gone(*_):
    # A process that ends leaves its machine's list of processes, as it
    # leaves /proc: the stand-in's (fake::remove_process).
    pid = str(os.getpid())
    shutil.rmtree(os.path.join(home, ".harness/proc", pid), ignore_errors=True)
    listed = os.path.join(home, ".harness/processes")
    try:
        with open(listed) as f:
            lines = f.read().splitlines(True)
        with open(listed, "w") as f:
            f.write("".join(l for l in lines if l.split(" ")[0] != pid))
    except OSError:
        pass
    sys.exit(0)
def terminal(said):
    # In a terminal: its own screen, until it's ended.
    signal.signal(signal.SIGTERM, gone)
    if "ignore-term" in does:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if "uninstall-on-term" in does:
        def uninstalled(*_):
            os.remove(sys.argv[0])
            gone()
        signal.signal(signal.SIGTERM, uninstalled)
    if "term-waits" in does:
        import subprocess
        tool = subprocess.Popen(["sh", "-c", "trap '' TERM; while :; do sleep 1; done"])
        with open(os.path.join(home, "tool"), "w") as f:
            f.write(str(tool.pid))
        def waits(*_):
            tool.wait()
            gone()
        signal.signal(signal.SIGTERM, waits)
    if "quits-late" in does:
        def late(*_):
            while not os.path.exists(os.path.join(home, "may-quit")):
                time.sleep(0.05)
            with open(os.path.join(home, "quit"), "w") as f:
                f.write(str(time.time()))
            gone()
        signal.signal(signal.SIGTERM, late)
    print(said, flush=True)
    while True:
        time.sleep(1)
"#;

/// Claude Code: `-p` with stream-json is Sheepy's chat (initialize answered
/// with its commands, then system/init, a reply and the result for each
/// message); without it, a terminal. `--resume <id>` needs the id's log in
/// ~/.claude/projects; with `--fork-session`, the conversation it goes on
/// with is a new one, its id Claude Code's own.
const CLAUDE: &str = r#"
import uuid
sid = args[args.index("--resume") + 1] if "--resume" in args else None
if sid and not glob.glob(os.path.join(home, ".claude/projects/*/%s.jsonl" % sid)):
    sys.stderr.write("No conversation found with session ID: %s\n" % sid)
    sys.exit(1)
if "--fork-session" in args:
    sid = str(uuid.uuid4())
if "-p" not in args:
    terminal("Claude Code (stand-in)" + (" resumed %s" % sid if sid else ""))
if args[args.index("--output-format") + 1] == "text":
    print("Rate limits for the API")  # a title, asked for with the first message
    sys.exit(0)
if "quit" in does:
    sys.stderr.write("Invalid API key · Please run /login\n")
    sys.exit(1)
for line in sys.stdin:
    m = json.loads(line)
    if m.get("type") == "control_request":
        sub = m["request"].get("subtype")
        resp = {"commands": [], "pid": os.getpid()} if sub == "initialize" else {"mcpServers": []} if sub == "mcp_status" else {}
        out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": resp}})
    elif m.get("type") == "user":
        out({"type": "system", "subtype": "init", "session_id": sid, "model": "claude-sonnet", "permissionMode": "bypassPermissions"})
        out({"type": "assistant", "message": {"content": [{"type": "text", "text": "hi"}]}})
        out({"type": "result", "subtype": "success", "is_error": False})
"#;

/// Codex: `app-server` is Sheepy's chat (JSON-RPC: initialize,
/// thread/resume of a thread whose rollout is under ~/.codex/sessions,
/// else its "no rollout found" error); `resume <id>` or nothing, a terminal.
const CODEX: &str = r#"
def rollout(tid):
    hits = glob.glob(os.path.join(home, ".codex/sessions/*/*/*/rollout-*%s.jsonl" % tid))
    return hits[0] if hits else None
if args[:1] != ["app-server"]:
    tid = args[1] if args[:1] == ["resume"] and len(args) > 1 else None
    if tid and not rollout(tid):
        sys.stderr.write("Error: no rollout found for thread id %s\n" % tid)
        sys.exit(1)
    terminal("Codex (stand-in)" + (" resumed %s" % tid if tid else ""))
if "quit" in does:
    sys.stderr.write("Error: failed to load config: ~/.codex/config.toml: invalid type\n")
    sys.exit(1)
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m or "method" not in m:
        continue
    method, params = m["method"], m.get("params") or {}
    if method == "initialize":
        out({"id": m["id"], "result": {"userAgent": "codex/0.178.0", "codexHome": home + "/.codex", "platformFamily": "unix", "platformOs": "linux"}})
    elif method == "thread/resume":
        path = rollout(params.get("threadId"))
        if path:
            out({"id": m["id"], "result": {"thread": {"id": params["threadId"], "path": path, "name": None}, "model": "gpt-5", "reasoningEffort": "medium", "approvalPolicy": "on-request"}})
        else:
            out({"id": m["id"], "error": {"code": -32600, "message": "no rollout found for thread id %s" % params.get("threadId")}})
    elif method == "mcpServerStatus/list":
        out({"id": m["id"], "result": {"data": []}})
    else:
        out({"id": m["id"], "result": {}})
"#;

/// The python3 this test runs with: the stand-ins' own, by its full path,
/// so a `python3` a test puts first on a machine's PATH isn't theirs.
pub(crate) fn python3() -> PathBuf {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .map(|d| d.join("python3"))
        .find(|p| p.is_file())
        .expect("python3 for the stand-in agents")
}

/// A machine (or this computer) with Claude Code, Codex and Kiro in `home`'s
/// `bin`, a project folder `w`, Claude Code's log of SID and Codex's
/// rollout of TID.
pub(crate) fn agents_in(home: &Path) {
    std::fs::create_dir_all(home.join("bin")).unwrap();
    for (name, body) in [
        ("claude", CLAUDE),
        ("codex", CODEX),
        ("kiro-cli", kiro::KIRO),
    ] {
        fake::write_program(
            &home.join("bin").join(name),
            &format!("#!{} -I\n{AGENT_COMMON}{body}", python3().display()),
        );
    }
    std::fs::create_dir_all(home.join("w")).unwrap();
    let log = home.join(format!(".claude/projects/-w/{SID}.jsonl"));
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(
        &log,
        "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"Add rate limits\"}}\n",
    )
    .unwrap();
    let rollout = rollout_of(home, TID);
    std::fs::create_dir_all(rollout.parent().unwrap()).unwrap();
    std::fs::write(
        &rollout,
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{TID}\",\"cwd\":\"{}\"}}}}\n",
            home.join("w").display()
        ),
    )
    .unwrap();
}

/// Codex's writer lock of conversation `id` in `home`, which a Codex that
/// has it loaded holds open.
fn lock_of(home: &Path, id: &str) -> PathBuf {
    home.join(format!(".codex/thread-writer-locks/{id}.lock"))
}

/// Where Codex keeps the log of conversation `id` in `home`.
fn rollout_of(home: &Path, id: &str) -> PathBuf {
    home.join(format!(
        ".codex/sessions/2026/12/01/rollout-2026-12-01T15-45-27-{id}.jsonl"
    ))
}

/// A session running outside Sheepy (a terminal app's): the agent at
/// `program` with `args`, in a machine's environment. Ended when dropped,
/// if nothing ended it, and no longer listed on its machine
/// (`fake::processes`) from then.
pub(crate) struct Outside(std::process::Child, PathBuf);

impl Outside {
    pub(crate) fn start(home: &Path, program: &Path, args: &[&str]) -> Outside {
        Outside::holding(home, program, args, &[])
    }

    /// Codex running conversation `id` itself, with its writer lock and
    /// log open, as Codex keeps them (lib.rs `RESUMERS`).
    fn codex(home: &Path, args: &[&str], id: &str) -> Outside {
        let (lock, log) = (lock_of(home, id), rollout_of(home, id));
        Outside::holding(
            home,
            &home.join("bin/codex"),
            args,
            &[lock.to_str().unwrap(), log.to_str().unwrap()],
        )
    }

    /// The same, listed on its machine with the files `open` open.
    fn holding(home: &Path, program: &Path, args: &[&str], open: &[&str]) -> Outside {
        // In `home`'s environment, which may be a machine's, not this thread's.
        let child = fake::command(program)
            .args(args)
            .current_dir(home.join("w"))
            .envs(fake::machine_env(home))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let outside = Outside(child, home.to_path_buf());
        // Started for real (its arguments noted) before a test ends it.
        let until = Instant::now() + WAIT;
        while !runs(home).iter().any(|r| r[1..] == *args) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        let line = format!("{} {}", program.display(), args.join(" "));
        list_running(home, outside.pid(), &line, open);
        outside
    }

    pub(crate) fn pid(&self) -> u64 {
        self.0.id().into()
    }

    /// Whether it's still running (not ended, not waiting to be reaped).
    pub(crate) fn running(&mut self) -> bool {
        self.0.try_wait().unwrap().is_none()
    }
}

impl Drop for Outside {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        fake::remove_process(&self.1, self.0.id().into());
    }
}

/// Process `pid`, which this test started and which runs, listed on
/// `home`'s machine (`fake::add_process`) as this account's, running
/// `line`, with the files `open` open: what the look for copies reads of
/// it. On Linux with its real start time, which STOP checks it against;
/// on macOS neither reads one.
fn list_running(home: &Path, pid: u64, line: &str, open: &[&str]) {
    let mut listed = fake::Process::new(fake::my_uid(), pid, 1, line);
    listed.open = open;
    // Where `Outside` starts it.
    let cwd = home.join("w");
    listed.cwd = cwd.to_str();
    if cfg!(target_os = "linux") {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        let start = stat.rsplit(") ").next().unwrap().split(' ').nth(19);
        listed.start = start.unwrap().parse().unwrap();
    }
    fake::add_process(home, &listed);
}

/// The agents started on a machine, each one's program and arguments.
fn runs(home: &Path) -> Vec<Vec<String>> {
    std::fs::read_to_string(home.join("agent-runs"))
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// A python3 that can't run (macOS's own before its developer tools are
/// in), first on the PATH of the programs herdr-core starts on `home`'s
/// computer: it says `why` and exits 1. Its path.
fn python3_that_fails(herdr: &Herdr, home: &Path, why: &str) -> PathBuf {
    let python3 = home.join("first/python3");
    std::fs::create_dir_all(python3.parent().unwrap()).unwrap();
    fake::write_program(&python3, &format!("#!/bin/sh\necho '{why}' >&2\nexit 1\n"));
    let path = fake::machine_env(home)
        .into_iter()
        .find(|(k, _)| *k == "PATH")
        .unwrap()
        .1;
    herdr.terminal_path(&format!(
        "{}:{}",
        home.join("first").display(),
        path.to_str().unwrap()
    ));
    python3
}

/// The helper's key in a `run` that started one (its `sheepy.helper` label).
pub(crate) fn key_of(call: &[String]) -> String {
    call.iter()
        .find_map(|a| a.strip_prefix("sheepy.helper="))
        .expect("a helper's run")
        .to_string()
}

/// The `run` that starts Sheepy's helper for `agent` at `program`, resuming
/// `session` in `cwd`, on `machine`, as herdr-core is asked it.
fn helper_run(
    key: &str,
    machine: Option<&str>,
    cwd: &str,
    agent: &str,
    program: &str,
    session: &str,
) -> Vec<String> {
    let mut call: Vec<String> = [
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--cwd",
        cwd,
    ]
    .map(String::from)
    .to_vec();
    if let Some(m) = machine {
        call.extend(["--on".into(), m.into()]);
    }
    call.extend([
        "--label".into(),
        format!("sheepy.helper={key}"),
        "--label".into(),
        format!("sheepy.agent={agent}"),
        "--label".into(),
        format!("sheepy.agent_session_id={session}"),
        "--".into(),
    ]);
    call.extend(agentd::helper_argv(
        key,
        agent,
        program,
        Some(session),
        None,
        None,
        None,
        None,
    ));
    call
}

/// The `run` that starts Sheepy's helper held for a move to the chat
/// (`Start::Held`): as `helper_run`'s, but not labelled with the
/// conversation (that comes as it begins), and held (`agentd::HOLD`).
fn held_run(
    key: &str,
    machine: Option<&str>,
    cwd: &str,
    agent: &str,
    program: &str,
    session: &str,
) -> Vec<String> {
    let mut call = helper_run(key, machine, cwd, agent, program, session);
    let label = format!("sheepy.agent_session_id={session}");
    let at = call.iter().position(|a| *a == label).unwrap();
    call.drain(at - 1..=at);
    call.extend(agentd::HOLD.map(String::from));
    call
}

/// The label that makes a held chat the conversation's, as it begins.
fn begun(address: &str, session: &str) -> Vec<String> {
    vec![
        "label".into(),
        address.into(),
        format!("sheepy.agent_session_id={session}"),
    ]
}

/// The checks the stand-in agents on a machine were asked (`agent-checks`):
/// a held chat's, before it begins.
fn checks(home: &Path) -> Vec<Vec<String>> {
    std::fs::read_to_string(home.join("agent-checks"))
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// A helper's state on a machine, once it's written.
pub(crate) fn state_of(home: &Path, key: &str) -> Value {
    let text = std::fs::read_to_string(home.join(format!(".sheepy/agents/{key}/state")))
        .unwrap_or_else(|_| "null".into());
    serde_json::from_str(&text).unwrap()
}

/// The calls to herdr-core other than `get`s of `address` (how often a
/// wait looks at a terminal depends on how fast things go).
fn without_gets(calls: Vec<Vec<String>>, address: &str) -> Vec<Vec<String>> {
    calls
        .into_iter()
        .filter(|c| *c != ["get", address, "--json"])
        .collect()
}

/// Takes over the session of `outside` (`agent`, `session`, in `cwd`).
async fn take_over_of(
    machine: Option<&str>,
    outside: &Outside,
    agent: &str,
    session: &str,
    cwd: &Path,
) -> Result<String, String> {
    take_over_timed(
        &mut timing::Clock::new(),
        machine.map(String::from),
        outside.pid(),
        agent.into(),
        session.into(),
        cwd.to_str().unwrap().into(),
        Some("API work".into()),
    )
    .await
}

/// Waits (at most `WAIT`) for terminal `address`'s screen to say `text`.
async fn screen_says(herdr: &Herdr, address: &str, text: &str) -> String {
    let until = Instant::now() + WAIT;
    while !herdr.screen(address).contains(text) && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    herdr.screen(address)
}

/// herdr-core's list of terminals, which Sheepy asks for before it starts a
/// conversation, to see whether it's open already.
const LS: [&str; 2] = ["ls", "--json"];

/// That list for machine `vps` alone, which is how a machine's is asked.
const LS_VPS: [&str; 4] = ["ls", "--json", "--on", "vps"];

/// The `run`s herdr-core was asked: every start.
pub(crate) fn starts(herdr: &Herdr) -> Vec<Vec<String>> {
    herdr
        .calls()
        .into_iter()
        .filter(|c| c[0] == "run")
        .collect()
}

/// Whether process `pid` runs (not ended, not waiting to be reaped), as the
/// harness's `ps` sees the test's own processes.
fn alive(pid: u64) -> bool {
    let ps = fake::command("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
    !stat.is_empty() && !stat.starts_with('Z')
}

/// What runs conversation `session` now, on `home`'s machine: the keys of
/// the helpers there whose state has it and whose process runs, and the
/// live terminals (all machines', each one's record) whose program in front
/// has it, helpers' aside. Two in all is two agents on it.
pub(crate) async fn agents_on(home: &Path, session: &str) -> (Vec<String>, Vec<String>) {
    let mut helpers = vec![];
    if let Ok(all) = std::fs::read_dir(home.join(".sheepy/agents")) {
        for e in all.flatten() {
            let state: Value = std::fs::read_to_string(e.path().join("state"))
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or(Value::Null);
            if state["session"] == session
                && state["state"] != "exited"
                && state["pid"].as_u64().is_some_and(alive)
            {
                helpers.push(e.file_name().to_string_lossy().into_owned());
            }
        }
    }
    let list = hc::run(&LS).await.unwrap();
    let list: Value = serde_json::from_str(list.stdout.trim()).unwrap();
    let mut terminals = vec![];
    for t in list["terminals"].as_array().unwrap() {
        let address = t["address"].as_str().unwrap();
        let got = hc::run(&["get", address, "--json"]).await.unwrap();
        let t: Value = serde_json::from_str(got.stdout.trim()).unwrap();
        // What herdr-core started there, or what it saw in front since.
        let has_it = [&t["argv"], &t["foreground"]["argv"]].iter().any(|argv| {
            argv.as_array()
                .is_some_and(|a| a.iter().any(|x| x == session))
        });
        if t["state"] == "live" && t["labels"].get(agentd::KEY_LABEL).is_none() && has_it {
            terminals.push(address.to_string());
        }
    }
    (helpers, terminals)
}

// ------------------------------------------------------------ taking over

#[tokio::test]
async fn a_claude_code_session_here_is_continued_in_sheepys_chat() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let claude = home.join("bin/claude");
    let mut outside = Outside::start(&home, &claude, &["--resume", SID]);
    let address = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(address.as_deref(), Ok("t1"));
    assert_eq!(gave_up(), Vec::<String>::new());
    assert!(!outside.running(), "the outside session ended");
    let calls = without_gets(herdr.calls(), "t1");
    let key = key_of(&calls[1]);
    let w = home.join("w");
    // Its chat readied, held, while the session there ran; then begun.
    assert_eq!(
        calls,
        [
            LS.map(String::from).to_vec(),
            held_run(
                &key,
                None,
                w.to_str().unwrap(),
                "claude",
                claude.to_str().unwrap(),
                SID
            ),
            begun("t1", SID),
        ]
    );
    assert_eq!(
        checks(&home),
        [
            vec!["claude", "--version"],
            vec!["claude", "auth", "status"]
        ],
        "the program runs there, and is signed in"
    );
    assert_eq!(agents_on(&home, SID).await, (vec![key.clone()], vec![]));
    let state = state_of(&home, &key);
    assert_eq!(
        (
            state["state"].as_str(),
            state["session"].as_str(),
            state["agent"].as_str()
        ),
        (Some("idle"), Some(SID), Some("claude"))
    );
    let chat = runs(&home)
        .into_iter()
        .find(|r| r.iter().any(|a| a == "stream-json"))
        .unwrap();
    assert_eq!(
        chat[1..6],
        [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json"
        ]
    );
}

#[tokio::test]
async fn a_codex_session_on_a_machine_is_continued_in_sheepys_chat() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let codex = m.join("bin/codex");
    let mut outside = Outside::codex(&m, &["resume", TID], TID);
    let address = take_over_of(Some("vps"), &outside, "codex", TID, &m.join("w")).await;
    assert_eq!(address.as_deref(), Ok("vps/t1"));
    assert_eq!(gave_up(), Vec::<String>::new());
    assert!(!outside.running());
    let calls = without_gets(herdr.calls(), "vps/t1");
    let run = calls.iter().find(|c| c[0] == "run").unwrap();
    let key = key_of(run);
    let w = m.join("w");
    assert_eq!(
        *run,
        held_run(
            &key,
            Some("vps"),
            w.to_str().unwrap(),
            "codex",
            codex.to_str().unwrap(),
            TID
        )
    );
    assert!(
        calls
            .iter()
            .all(|c| c[0] == "run" || c[0] == "exec" || *c == LS_VPS || *c == begun("vps/t1", TID)),
        "only scripts run there, its list, the one start and its label: {calls:?}"
    );
    assert!(calls.contains(&begun("vps/t1", TID)), "{calls:?}");
    assert_eq!(
        checks(&m),
        [vec!["codex", "--version"], vec!["codex", "login", "status"]]
    );
    let state = state_of(&m, &key);
    assert_eq!(
        (state["state"].as_str(), state["session"].as_str()),
        (Some("idle"), Some(TID))
    );
}

/// The agent's program isn't on the machine's PATH, nor its login shell's
/// (it runs from a folder of its own): Sheepy can't start it, so the
/// session it would end is left running, and says so.
#[tokio::test]
async fn an_agent_sheepy_cant_find_is_left_running() {
    let home = Home::new();
    agents_in(&home);
    std::fs::create_dir_all(home.join("opt")).unwrap();
    std::fs::rename(home.join("bin/claude"), home.join("opt/claude")).unwrap();
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("opt/claude"), &["--resume", SID]);
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(
        r,
        Err("Claude Code isn't installed on this computer (claude wasn't found), so it was left running there.".into())
    );
    assert_eq!(gave_up(), Vec::<String>::new(), "no chat was waited for");
    assert!(outside.running(), "the session outside Sheepy goes on");
    assert_eq!(herdr.calls(), [LS], "nothing started");
}

/// The agent's program was found once (when Sheepy started, say) and has
/// moved since (an update through a version manager): Sheepy looks it up
/// again before it ends anything, so the session is left running, and the
/// reason is the program, not its folder.
#[tokio::test]
async fn a_program_that_moved_since_it_was_found_is_looked_up_again() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let found = agent_argv(None, Agent::Claude).await;
    assert_eq!(found[0], home.join("bin/claude").to_str().unwrap());
    std::fs::create_dir_all(home.join("opt")).unwrap();
    std::fs::rename(home.join("bin/claude"), home.join("opt/claude")).unwrap();
    let mut outside = Outside::start(&home, &home.join("opt/claude"), &["--resume", SID]);
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(
        r,
        Err("Claude Code isn't installed on this computer (claude wasn't found), so it was left running there.".into())
    );
    assert!(outside.running(), "the session outside Sheepy goes on");
    assert_eq!(herdr.calls(), [LS], "nothing started");
}

/// The session's folder is gone (moved, deleted): Claude Code finds a
/// conversation only from its folder, so it can't be resumed here, and the
/// session outside is left running.
#[tokio::test]
async fn a_folder_thats_gone_leaves_the_session_running() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    let gone = m.join("gone");
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &gone).await;
    assert_eq!(
        r,
        Err(format!(
            "There's no folder {} on vps, so it was left running there.",
            gone.display()
        ))
    );
    assert!(outside.running());
    assert!(
        herdr.calls().iter().all(|c| c[0] == "exec" || *c == LS_VPS),
        "nothing started: {:?}",
        herdr.calls()
    );
}

/// A Claude Code that ignores SIGTERM (a wrapper that traps it): nothing is
/// moved, its chat is called off, and it's said as it is. Linux tells that
/// it ignores the request (its SigIgn), at once; macOS can't, so there it's
/// waited for as long as a move waits (here 3 s), then said to run still,
/// maybe quitting. Before, either way: "it didn't stop: quit it where it
/// runs", after 10 s.
#[tokio::test]
async fn a_session_that_ignores_sigterm_is_left_running_and_said() {
    stop_watch::SECS.with(|s| s.set(Some(3)));
    let home = Home::new();
    agents_in(&home);
    std::fs::write(home.join("agent-does"), "ignore-term").unwrap();
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let w = home.join("w");
    let began = Instant::now();
    let r = take_over_of(None, &outside, "claude", SID, &w).await;
    let took = began.elapsed();
    if cfg!(target_os = "linux") {
        assert_eq!(
            r,
            Err(
                "It ignores Sheepy's request to quit on this computer, so nothing of it was \
                 signalled and nothing was moved: quit it there, then move it to the chat again."
                    .into()
            )
        );
        assert!(!ended_there(&r));
    } else {
        assert_eq!(
            r,
            Err(format!(
                "It hasn't quit on this computer yet, 3 s after Sheepy asked it to, so its chat \
                 here was called off. It may still be quitting: once it has, resume it from \
                 Archived (⌘⇧F), or run `{}` on this computer; if it doesn't quit, quit it there \
                 first.",
                resume_command(w.to_str().unwrap(), Agent::Claude, SID)
            ))
        );
        // At least its 3 s; how much more depends on the computer's load.
        assert!(took >= Duration::from_secs(3), "its 3 s: {took:?}");
    }
    assert!(outside.running());
    called_off(&herdr, "t1").await;
    assert_eq!(runs(&home).len(), 1, "the agent never started here");
}

/// What happened on a machine: asked to quit, the copy there waited for a
/// tool of its own that ignores SIGTERM, and was still running at the end
/// of the move's 10 s, so the move was called off, said to quit it where it
/// runs, and the copy quit by itself a moment later: the conversation ran
/// nowhere. Now the tool is ended outright once the copy has had the time
/// Claude Code takes to end such a tool itself (STOP's GRACE, 3 s), the
/// copy then quits, and the move goes on: the conversation goes on in the
/// chat, and nothing of the copy runs.
#[tokio::test]
async fn a_copy_waiting_on_a_tool_that_ignores_sigterm_as_it_quits_is_moved() {
    let home = Home::new();
    agents_in(&home);
    home.write("agent-does", "term-waits");
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let until = Instant::now() + WAIT;
    let tool = loop {
        match std::fs::read_to_string(home.join("tool")).map(|t| t.parse::<u64>()) {
            Ok(Ok(pid)) => break pid,
            _ if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
            _ => panic!("no tool started"),
        }
    };
    assert!(alive(tool));
    let address = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(address.as_deref(), Ok("t1"));
    assert_eq!(gave_up(), Vec::<String>::new());
    assert!(!outside.running(), "the copy there quit");
    assert!(!alive(tool), "and its tool was ended");
    assert_eq!(starts(&herdr).len(), 1, "one chat, begun");
    let (keys, _) = agents_on(&home, SID).await;
    assert_eq!(keys.len(), 1);
    let state = state_of(&home, &keys[0]);
    assert_eq!(
        (state["state"].as_str(), state["session"].as_str()),
        (Some("idle"), Some(SID)),
        "the conversation goes on in the chat"
    );
}

/// A copy that quits, but only after the move's wait for it (here 2 s; it
/// quits when the test lets it, so however slow a loaded computer is, it
/// still runs at each look until then): the move is called off, saying as it is that it
/// hasn't quit yet and may still be quitting, and how to go on once it
/// has. That's the person's to do: it isn't noted as ended there, so the
/// reconciler doesn't go on with it too. A resume meanwhile starts nothing,
/// saying it's that copy, quitting: on macOS though the look can't find it
/// (as it quits it dropped its record; the stand-in's listing no longer
/// shows it), as that process itself is still there; on Linux, where the
/// look reads the stand-in /proc, as the look finds that process. Once it has quit, a resume goes on with
/// it, once. Before, the move was noted as ended there, and a resume went
/// on by what the look found alone, so two copies could run.
#[tokio::test]
async fn a_copy_that_quits_after_the_wait_is_said_to_be_quitting_still() {
    stop_watch::SECS.with(|s| s.set(Some(2)));
    let home = Home::new();
    agents_in(&home);
    home.write("agent-does", "quits-late");
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let w = home.join("w");
    let r = take_over_of(None, &outside, "claude", SID, &w).await;
    assert_eq!(
        r,
        Err(format!(
            "It hasn't quit on this computer yet, 2 s after Sheepy asked it to, so its chat here \
             was called off. It may still be quitting: once it has, resume it from Archived \
             (⌘⇧F), or run `{}` on this computer; if it doesn't quit, quit it there first.",
            resume_command(w.to_str().unwrap(), Agent::Claude, SID)
        ))
    );
    assert!(!ended_there(&r), "nothing goes on with it unasked");
    called_off(&herdr, "t1").await;
    assert_eq!(runs(&home).len(), 1, "nothing started here");
    fake::unlist_process(&home, outside.pid());
    assert_eq!(
        resume_sid(None, &w).await,
        Err(format!(
            "The copy of it Sheepy asked to quit on this computer (process {}) hasn't quit yet, \
             so nothing was started: once it has, resume it again; if it doesn't, quit it there \
             first.",
            outside.pid()
        ))
    );
    assert!(outside.running(), "still quitting");
    assert_eq!(runs(&home).len(), 1, "nothing started here");
    home.write("may-quit", "");
    let until = Instant::now() + WAIT;
    while outside.running() && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(home.join("quit").exists(), "it quit by itself");
    assert!(!outside.running());
    let address = resume_sid(None, &w).await;
    assert!(address.is_ok(), "{address:?}");
    let chats = runs(&home)
        .into_iter()
        .filter(|r| r.iter().any(|a| a == "stream-json"))
        .count();
    assert_eq!(chats, 1, "it goes on here, once");
}

/// A move ends the copy by its pid, checked first to be the process it
/// looked at: by its start time (Linux), or by its start as ps tells it
/// (macOS, the look's `B`). Where ps can't tell that, the copy is left
/// running and nothing starts: by the time it's ended, the pid may be
/// another program's. Before, it was ended by its pid alone. Once ps tells
/// it again, it moves.
#[tokio::test]
async fn a_macos_copy_whose_start_ps_cant_tell_is_left_running() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    fake::runs_on(&home, "Darwin");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let pid = outside.pid();
    home.write(
        &format!(".claude/sessions/{pid}.json"),
        &serde_json::json!({ "pid": pid, "sessionId": SID, "kind": "interactive", "status": "idle" })
            .to_string(),
    );
    let ps = home.join(".harness/bin/ps");
    let real = home.join(".harness/ps-that-tells");
    std::fs::rename(&ps, &real).unwrap();
    fake::write_program(
        &ps,
        &format!(
            "#!/bin/sh\ncase \" $* \" in *lstart*) exit 1 ;; esac\nexec '{}' \"$@\"\n",
            real.display()
        ),
    );
    let w = home.join("w");
    let r = take_over_of(None, &outside, "claude", SID, &w).await;
    assert_eq!(
        r,
        Err("Sheepy can't tell when the copy on this computer started, so it can't make sure it ends that process and no other, and it was left running there.".into())
    );
    assert!(outside.running());
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new(), "nothing started");
    std::fs::rename(&real, &ps).unwrap();
    let r = take_over_of(None, &outside, "claude", SID, &w).await;
    assert_eq!(r.as_deref(), Ok("t1"));
    assert!(!outside.running());
}

/// Claude Code's own record says what it's doing: moved only while it's
/// idle (decision 7). Working, or waiting for the person to answer it
/// there, it's left running, nothing started; idle, it moves.
#[tokio::test]
async fn a_session_thats_working_or_waiting_is_left_running() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let pid = outside.pid();
    let record = |status: &str| {
        home.write(
            &format!(".claude/sessions/{pid}.json"),
            &serde_json::json!({ "pid": pid, "sessionId": SID, "kind": "interactive", "status": status })
                .to_string(),
        );
    };
    let w = home.join("w");
    for (status, said) in [
        (
            "busy",
            "It's working on this computer now, so it was left running there: move it to the chat once it's idle.",
        ),
        (
            "waiting",
            "It's waiting for an answer on this computer, so it was left running there: answer it there, then move it to the chat.",
        ),
    ] {
        record(status);
        let r = take_over_of(None, &outside, "claude", SID, &w).await;
        assert_eq!(r, Err(said.into()), "{status}");
        assert!(outside.running(), "{status}");
        assert_eq!(
            starts(&herdr),
            Vec::<Vec<String>>::new(),
            "{status}: nothing started"
        );
    }
    record("idle");
    let r = take_over_of(None, &outside, "claude", SID, &w).await;
    assert_eq!(r.as_deref(), Ok("t1"));
    assert!(!outside.running());
}

/// Readying the chat takes seconds, and the person may type in the copy
/// meanwhile: just before a move ends it, it looks again (decision 10). One
/// that's working by then is left running, and the readied chat is called
/// off. Before, it was ended mid-turn, its tools with it.
#[tokio::test]
async fn a_session_that_starts_working_while_its_chat_readies_is_left_running() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let pid = outside.pid();
    home.write(
        &format!(".claude/sessions/{pid}.json"),
        &serde_json::json!({ "pid": pid, "sessionId": SID, "kind": "interactive", "status": "idle" })
            .to_string(),
    );
    home.write("agent-does", "turns-busy");
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(
        r,
        Err("It's working on this computer now, so it was left running there: move it to the chat once it's idle.".into())
    );
    assert!(outside.running(), "not ended mid-turn");
    assert!(!checks(&home).is_empty(), "its chat was readied first");
    assert!(
        herdr.calls().iter().any(|c| c[0] == "rm"),
        "and called off: {:?}",
        herdr.calls()
    );
}

/// The person may also start the conversation again elsewhere while the
/// chat readies (another terminal's `claude --resume`): the look just
/// before the move ends the copy sees it too. Ending one copy then would
/// leave the other writing the conversation beside the chat, so neither is
/// ended, and the readied chat is called off. Before, only the copy taken
/// over was looked at again, and the move went ahead.
#[tokio::test]
async fn a_copy_started_elsewhere_while_its_chat_readies_stops_the_move() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let pid = outside.pid();
    home.write(
        &format!(".claude/sessions/{pid}.json"),
        &serde_json::json!({ "pid": pid, "sessionId": SID, "kind": "interactive", "status": "idle" })
            .to_string(),
    );
    // The other copy: a process of this test's, listed once the chat's
    // checks run.
    let mut other = fake::command("sleep")
        .arg("600")
        .stdin(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let line = format!("{} --resume {SID}", home.join("bin/claude").display());
    let mut listed = fake::Process::new(fake::my_uid(), other.id().into(), 1, &line);
    let cwd = home.join("w");
    listed.cwd = cwd.to_str();
    fake::add_process(&home.join("later"), &listed);
    home.write("agent-does", "copy-appears");
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    let _ = other.kill();
    let _ = other.wait();
    fake::remove_process(&home, other.id().into());
    assert_eq!(
        r,
        Err("Another copy of it runs on this computer already, outside Sheepy, so it was left running there: quit that copy, then take it over again.".into())
    );
    assert!(!home.join("later").exists(), "the copy was listed");
    assert!(outside.running(), "neither copy was ended");
    assert!(!checks(&home).is_empty(), "its chat was readied first");
    assert!(
        herdr.calls().iter().any(|c| c[0] == "rm"),
        "and called off: {:?}",
        herdr.calls()
    );
}

/// Codex keeps no record of what it's doing: its log's last turn says. One
/// started and not complete is running, so the session is left running;
/// once it's complete, it moves.
#[tokio::test]
async fn a_codex_session_mid_turn_is_left_running() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let rollout = rollout_of(&m, TID);
    let turn = |event: &str| {
        let line = format!(
            "{{\"timestamp\":\"2026-12-01T15:46:00Z\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"{event}\",\"turn_id\":\"1\"}}}}\n"
        );
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&rollout)
            .unwrap();
        std::io::Write::write_all(&mut f, line.as_bytes()).unwrap();
    };
    turn("task_started");
    let mut outside = Outside::codex(&m, &["resume", TID], TID);
    let w = m.join("w");
    let r = take_over_of(Some("vps"), &outside, "codex", TID, &w).await;
    assert_eq!(
        r,
        Err("It's working on vps now, so it was left running there: move it to the chat once it's idle.".into())
    );
    assert!(outside.running());
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new(), "nothing started");
    turn("task_complete");
    let r = take_over_of(Some("vps"), &outside, "codex", TID, &w).await;
    assert_eq!(r.as_deref(), Ok("vps/t1"));
    assert!(!outside.running());
}

/// The agent isn't signed in where it would go on, or its program doesn't
/// run there: the chat's checks say so before anything ends (decision 7),
/// and the session there goes on. The agent never started here.
#[tokio::test]
async fn a_chat_whose_agent_cant_go_on_leaves_it_running() {
    for (does, why) in [
        ("signed-out", "isn't signed in"),
        ("broken", "Cannot find module"),
    ] {
        let home = Home::new();
        agents_in(&home);
        std::fs::write(home.join("agent-does"), does).unwrap();
        let herdr = Herdr::with_terminals("");
        let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
        let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
        let e = r.unwrap_err();
        assert!(
            e.starts_with(
                "Its chat couldn't get ready on this computer (the chat stopped as it started: "
            ) && e.contains(why)
                && e.ends_with("), so it was left running there."),
            "{does}: {e}"
        );
        assert!(outside.running(), "{does}");
        called_off(&herdr, "t1").await;
        assert_eq!(runs(&home).len(), 1, "{does}: the agent never started here");
    }
}

/// STOP's answer is lost on a line that dropped: whether it ended is read
/// again. Ended, the move goes on; the person isn't told it may have.
#[tokio::test]
async fn a_lost_answer_as_it_ends_is_looked_at_again() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    let stop = STOP.lines().next().unwrap();
    herdr.lose_reply_on_call(&format!(
        "exec --json --on vps --timeout 140 -- sh -c {stop}"
    ));
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert!(herdr.came().is_some(), "the end's answer was lost");
    assert_eq!(r.as_deref(), Ok("vps/t1"));
    assert!(!outside.running());
    assert_eq!(agents_on(&m, SID).await.0.len(), 1);
}

/// STOP's answer is lost on a line that dropped after it asked the copy to
/// quit, and the copy, quitting, still runs when it's looked at again: as
/// at the end of the wait, it may still be quitting, so it's said so, and
/// noted, so a resume starts nothing until that process is gone. Before,
/// it said it "still runs there: nothing was moved", and the copy quit a
/// moment later.
#[tokio::test]
async fn a_lost_answer_while_it_quits_says_it_may_still_be_quitting() {
    stop_watch::SECS.with(|s| s.set(Some(2)));
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    std::fs::write(m.join("agent-does"), "quits-late").unwrap();
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    let stop = STOP.lines().next().unwrap();
    herdr.lose_reply_on_call(&format!(
        "exec --json --on vps --timeout 22 -- sh -c {stop}"
    ));
    let w = m.join("w");
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &w).await;
    assert!(herdr.came().is_some(), "the end's answer was lost");
    let e = r.unwrap_err();
    assert!(
        e.starts_with("It hasn't quit on vps yet: Sheepy lost touch with vps while ending it (")
            && e.ends_with(&format!(
                "and it still runs there, so its chat here was called off. It may still be \
                 quitting: once it has, resume it from Archived (⌘⇧F), or run `{}` on vps; if it \
                 doesn't quit, quit it there first.",
                resume_command(w.to_str().unwrap(), Agent::Claude, SID)
            )),
        "{e}"
    );
    assert!(outside.running(), "still quitting");
    assert_eq!(
        quitting::of(Some("vps"), SID).map(|q| q.pid),
        Some(outside.pid())
    );
}

/// A chat readied for a move that was called off (`call_off`): never
/// labelled with the conversation, ended and removed.
async fn called_off(herdr: &Herdr, address: &str) {
    let calls = herdr.calls();
    assert!(
        calls.iter().all(|c| c[0] != "label"),
        "never the conversation's: {calls:?}"
    );
    assert!(
        calls.contains(&vec!["rm".to_string(), address.into()]),
        "removed: {calls:?}"
    );
    let got = hc::run(&["get", address, "--json"]).await.unwrap();
    assert_eq!((got.code, got.stdout.as_str()), (3, ""), "gone");
}

/// "Continue in Sheepy" twice at once (a double click, two windows): one
/// session in Sheepy, not two agents writing to the same conversation.
#[tokio::test]
async fn a_second_take_over_at_once_starts_no_second_session() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let w = home.join("w");
    let (a, b) = tokio::join!(
        take_over_of(None, &outside, "claude", SID, &w),
        take_over_of(None, &outside, "claude", SID, &w)
    );
    let mut got = [a, b];
    got.sort();
    assert_eq!(
        got,
        [
            Ok("t1".to_string()),
            Err("Sheepy is already continuing this conversation".to_string())
        ]
    );
    let runs: Vec<_> = herdr
        .calls()
        .into_iter()
        .filter(|c| c[0] == "run")
        .collect();
    assert_eq!(runs.len(), 1, "one start: {runs:?}");
}

/// A retry once the first take-over is done (its process is gone): the
/// conversation is open in Sheepy already, so nothing else starts.
#[tokio::test]
async fn a_retry_after_it_was_continued_starts_no_second_session() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let w = home.join("w");
    assert_eq!(
        take_over_of(None, &outside, "claude", SID, &w)
            .await
            .as_deref(),
        Ok("t1")
    );
    let again = take_over_of(None, &outside, "claude", SID, &w).await;
    shown_in_sidebar(&again, "this computer", "so it was left running there");
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "{runs:?}");
    let (helpers, terminals) = agents_on(&home, SID).await;
    assert_eq!((helpers, terminals), (vec![key_of(&runs[0])], vec![]));
}

/// Its chat can't get ready (a python3 that can't run): nothing ends, the
/// session goes on where it runs, and nothing of it is left here. Once the
/// chat can run, the move goes through, once.
#[tokio::test]
async fn a_chat_that_cant_get_ready_leaves_it_running_till_it_can() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let python3 = python3_that_fails(&herdr, &home, "xcrun: error: invalid active developer path");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let w = home.join("w");
    let first = take_over_of(None, &outside, "claude", SID, &w).await;
    assert_eq!(
        first,
        Err("Its chat couldn't get ready on this computer (the chat's helper ended before it started (exit code 1)), so it was left running there.".into())
    );
    assert!(outside.running(), "the session there goes on");
    called_off(&herdr, "t1").await;
    std::fs::remove_file(python3).unwrap();
    let again = take_over_of(None, &outside, "claude", SID, &w).await;
    assert_eq!(again.as_deref(), Ok("t2"));
    assert!(!outside.running());
    let runs = starts(&herdr);
    assert_eq!(
        runs.len(),
        2,
        "the chat that couldn't, then the one that did"
    );
    assert_eq!(
        agents_on(&home, SID).await,
        (vec![key_of(&runs[1])], vec![])
    );
}

// ------------------------------------------------- a chat that can't start

/// python3 isn't on the machine: the chat's helper can't start, so nothing
/// ends there, and the person reads why at once.
#[tokio::test]
async fn without_python3_on_the_machine_nothing_is_moved() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    herdr.terminal_path(m.join("bin").to_str().unwrap());
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    let w = m.join("w");
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &w).await;
    // herdr-core can't start the helper's python3 (spawn_failed), which it
    // can't tell from a missing folder: so both are named.
    assert_eq!(
        r,
        Err(format!(
            "Its chat couldn't get ready on vps (There's no folder {} on vps (or python3 isn't installed there).), so it was left running there.",
            w.display()
        ))
    );
    assert!(outside.running());
    assert_eq!(gave_up(), Vec::<String>::new(), "it never reached the wait");
    assert_eq!(
        starts(&herdr).len(),
        1,
        "its chat alone, which couldn't start"
    );
    assert!(labels_asked(&herdr).is_empty(), "nothing labelled");
    assert!(
        herdr
            .calls()
            .iter()
            .all(|c| !c.iter().any(|a| a.contains(STOP))),
        "nothing ended there"
    );
}

/// A python3 that's there but can't run (macOS's own before its developer
/// tools are installed: it prints why and exits): the helper ends before it
/// writes anything, which Sheepy sees from its terminal, not 20 s later,
/// and the session there is left running.
#[tokio::test]
async fn a_helper_that_ends_before_its_first_word_is_seen_at_once() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    python3_that_fails(
        &herdr,
        &home,
        "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)",
    );
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(
        r,
        Err("Its chat couldn't get ready on this computer (the chat's helper ended before it started (exit code 1)), so it was left running there.".into())
    );
    assert_eq!(
        gave_up(),
        ["the chat's helper ended before it started (exit code 1)"],
        "seen from its terminal, not the wait's end"
    );
    assert!(outside.running());
    assert_eq!(starts(&herdr).len(), 1);
    // It finished as its helper ended: the kill finds it finished
    // (herdr-core kills only a live one, api.rs terminal_kill), and it's
    // removed.
    called_off(&herdr, "t1").await;
}

/// The agent quits as it starts in the chat, once the session there has
/// ended (a login that expired since its check, a bad config): its reason
/// is in the helper's state at once, the chat is tried once more, and the
/// conversation goes on in a terminal, where the agent's own screen says it.
#[tokio::test]
async fn an_agent_that_quits_as_the_chat_starts_goes_on_in_a_terminal_at_once() {
    for agent in ["claude", "codex"] {
        let _home = Home::new();
        let herdr = Herdr::with_terminals("");
        let m = herdr.home();
        agents_in(&m);
        std::fs::write(m.join("agent-does"), "quit").unwrap();
        let (session, args) = match agent {
            "claude" => (SID, ["--resume", SID]),
            _ => (TID, ["resume", TID]),
        };
        let outside = match agent {
            "claude" => Outside::start(&m, &m.join("bin/claude"), &args),
            _ => Outside::codex(&m, &args, TID),
        };
        let r = take_over_of(Some("vps"), &outside, agent, session, &m.join("w")).await;
        assert_eq!(
            r.as_deref(),
            Ok("vps/t3"),
            "{agent}: the held chat, the chat again, then a terminal"
        );
        let run = herdr.calls().into_iter().find(|c| c[0] == "run").unwrap();
        let state = state_of(&m, &key_of(&run));
        let why = match agent {
            "claude" => "Invalid API key · Please run /login",
            _ => "Error: failed to load config: ~/.codex/config.toml: invalid type",
        };
        let said = format!("the chat stopped as it started: {why}");
        assert_eq!(
            gave_up(),
            [said.clone(), said],
            "{agent}: its own reason, not the wait's end"
        );
        assert_eq!(
            (state["state"].as_str(), state["error"].as_str()),
            (Some("exited"), Some(why)),
            "{agent}"
        );
    }
}

/// A conversation the agent can't resume (its log gone): the chat stops
/// with the agent's words at once, and the terminal it falls back to shows
/// the same words. The person sees the agent's own error, in a terminal.
#[tokio::test]
async fn a_conversation_the_agent_cant_resume_shows_its_words_at_once() {
    for agent in ["claude", "codex"] {
        let home = Home::new();
        agents_in(&home);
        let herdr = Herdr::with_terminals("");
        let (session, why) = match agent {
            "claude" => (
                "5d7a0c1e-0000-4000-8000-000000000000",
                "No conversation found with session ID: 5d7a0c1e-0000-4000-8000-000000000000",
            ),
            _ => (
                "01a2ffff-0000-7000-8000-000000000000",
                "no rollout found for thread id 01a2ffff-0000-7000-8000-000000000000",
            ),
        };
        // It ran before its log went: a process to take over. Claude Code
        // keeps a record of the session it runs; Codex none, but the log
        // open, gone since.
        let outside = match agent {
            "claude" => Outside::start(&home, &home.join("bin/claude"), &[]),
            _ => Outside::codex(&home, &[], session),
        };
        if agent == "claude" {
            let pid = outside.pid();
            home.write(
                &format!(".claude/sessions/{pid}.json"),
                &serde_json::json!({ "pid": pid, "sessionId": session }).to_string(),
            );
        }
        let r = take_over_of(None, &outside, agent, session, &home.join("w")).await;
        assert_eq!(
            r.as_deref(),
            Ok("t3"),
            "{agent}: the held chat, the chat again, then a terminal"
        );
        let said = format!("the chat stopped as it started: {why}");
        assert_eq!(
            gave_up(),
            [said.clone(), said],
            "{agent}: its own reason, not the wait's end"
        );
        let run = herdr.calls().into_iter().find(|c| c[0] == "run").unwrap();
        let state = state_of(&home, &key_of(&run));
        assert_eq!(state["state"], "exited", "{agent}");
        assert!(
            state["error"].as_str().unwrap_or("").ends_with(why),
            "{agent}: {}",
            state["error"]
        );
        assert!(
            screen_says(&herdr, "t3", why).await.contains(why),
            "{agent}: the terminal says why"
        );
    }
}

// ------------------------------------------------------ a machine that drops

/// The machine can't be reached at all: nothing is ended, and the person
/// reads why.
#[tokio::test]
async fn a_machine_that_cant_be_reached_ends_nothing() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.drop_at(0);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(
        r,
        Err("Sheepy can't tell whether it's open on vps already (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so it was left running there: take it over again once vps answers.".into())
    );
    assert!(outside.running());
    assert!(herdr.calls().iter().all(|c| c[0] == "exec" || *c == LS_VPS));
}

/// The machine drops as the chat is readied there, before anything ends:
/// the session there goes on, and the person reads why.
#[tokio::test]
async fn a_machine_that_drops_as_its_chat_gets_ready_leaves_it_running() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.drop_on("run", 0);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(gave_up(), Vec::<String>::new(), "no chat was waited for");
    assert!(outside.running());
    assert_eq!(
        r,
        Err("Its chat couldn't get ready on vps (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so it was left running there.".into())
    );
    assert_eq!(starts(&herdr).len(), 1, "the chat's only");
}

/// The machine drops once the session there has ended, as its chat is
/// labelled to begin: the chat can't be begun or removed, and the person
/// reads that it ended there, and how to go on with it once the machine
/// answers. Resuming it then starts it here, once: the chat that held,
/// never labelled, holds nothing of it.
#[tokio::test]
async fn a_machine_that_drops_after_the_end_says_so() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.drop_on("label", 0);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &w).await;
    assert!(!outside.running());
    assert_eq!(
        r,
        Err(format!(
            "It ended there. Its chat here couldn't begin (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused). Once vps answers, resume it from Archived (⌘⇧F), or run `cd {} && claude --resume {SID}` on vps.",
            w.display()
        ))
    );
    assert_eq!(starts(&herdr).len(), 1, "the chat's only");
    herdr.reconnect();
    assert_eq!(resume_sid(Some("vps"), &w).await.as_deref(), Ok("vps/t2"));
    let runs = starts(&herdr);
    assert_eq!(
        runs.len(),
        2,
        "the chat that held, then the one resumed: {runs:?}"
    );
    assert_eq!(agents_on(&m, SID).await, (vec![key_of(&runs[1])], vec![]));
}

/// The machine drops once the chat is labelled with the conversation, as
/// it's told to begin: it's in the sidebar, holding. Resuming it once the
/// machine answers begins that chat, rather than starting another.
#[tokio::test]
async fn a_chat_whose_begin_didnt_come_is_begun_by_a_resume() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.drop_on("label", 1);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &w).await;
    assert!(!outside.running());
    let e = r.unwrap_err();
    assert!(
        e.starts_with("It ended there. Its chat here couldn't begin (vps is unreachable")
            && e.ends_with(&format!(
                "Once vps answers, resume it from Archived (⌘⇧F), or run `cd {} && claude --resume {SID}` on vps.",
                w.display()
            )),
        "{e}"
    );
    herdr.reconnect();
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "the chat's only: {runs:?}");
    let key = key_of(&runs[0]);
    assert_eq!(state_of(&m, &key)["state"], "held", "labelled, not begun");
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![], vec![]),
        "nothing runs it"
    );
    assert_eq!(resume_sid(Some("vps"), &w).await.as_deref(), Ok("vps/t1"));
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![key], vec![]),
        "it runs, once"
    );
    shown_in_sidebar(&resume_sid(Some("vps"), &w).await, "vps", "");
}

/// A conversation that a chat's helper holds, by its state, its process
/// running and its own, with no terminal that carries its key (nothing in
/// the sidebar holds it): a resume isn't a dead end. It says exactly what
/// holds it (that helper's key, its machine, how long it's run), as an
/// error the window reads and offers the way through for; then a resume
/// that clears that helper asks it to stop, ends it when it doesn't, marks
/// its state exited, and goes on in a new chat. A clear never ends a
/// holder the sidebar shows: that's refused, pointing at it.
#[tokio::test]
async fn a_conversation_held_by_a_helper_nothing_shows_can_be_had_back() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let key = "abcd1234abcd";
    // A helper's process, by its command line (`helper_argv`), that takes
    // no commands: as a helper stuck, or one whose terminal went. It
    // sleeps 300 s, past this test's end on a loaded computer (where 60 s
    // ran out before the clear); the clear ends it.
    let folder = home.join(format!(".sheepy/agents/{key}"));
    let mut stuck = fake::command("sh")
        .args(["-c", "sleep 300; :", "sh", folder.to_str().unwrap()])
        .spawn()
        .unwrap();
    let since = sessions::record::now_ms() - 2 * 24 * 3600 * 1000 - 60_000;
    std::fs::create_dir_all(folder.join("inbox")).unwrap();
    std::fs::write(
        folder.join("state"),
        format!(
            "{{\"state\": \"idle\", \"session\": \"{SID}\", \"pid\": {}, \"started\": {since}}}",
            stuck.id()
        ),
    )
    .unwrap();
    let e = resume_sid(None, &w).await.unwrap_err();
    let said: Value = serde_json::from_str(&e).unwrap_or_else(|_| panic!("{e}"));
    assert_eq!(
        said["error"]["message"],
        "It's open in Sheepy already, but in nothing Sheepy shows: chat helper abcd1234abcd on \
         this computer has it, running for 2 days, with no terminal of its own. End that helper \
         to go on with it here",
    );
    assert_eq!(
        said["error"]["holder"],
        serde_json::json!({"machine": null, "key": key, "since": since, "sure": true, "busy": null})
    );
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new(), "nothing started");
    // Another key than the one that holds it ends nothing.
    let other = reopen_clearing(
        &mut timing::Clock::new(),
        None,
        w.to_str().unwrap().into(),
        SID.into(),
        None,
        Some("claude".into()),
        Some("ffff0000ffff".into()),
    )
    .await;
    assert_eq!(other, Err(e.clone()));
    assert!(alive(stuck.id().into()));
    let address = reopen_clearing(
        &mut timing::Clock::new(),
        None,
        w.to_str().unwrap().into(),
        SID.into(),
        None,
        Some("claude".into()),
        Some(key.into()),
    )
    .await;
    assert_eq!(address.as_deref(), Ok("t1"));
    assert_eq!(
        stuck.try_wait().unwrap().map(|s| s.success()),
        Some(false),
        "that helper was ended"
    );
    let cleared = state_of(&home, key);
    assert_eq!(
        (cleared["state"].as_str(), cleared["cleared"].as_bool()),
        (Some("exited"), Some(true))
    );
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "{runs:?}");
    let new = key_of(&runs[0]);
    assert_eq!(agents_on(&home, SID).await, (vec![new.clone()], vec![]));
    // Now its chat holds it, in the sidebar: a clear of that one is refused,
    // and names where it's open.
    let shown = reopen_clearing(
        &mut timing::Clock::new(),
        None,
        w.to_str().unwrap().into(),
        SID.into(),
        None,
        Some("claude".into()),
        Some(new.clone()),
    )
    .await
    .unwrap_err();
    assert_eq!(
        shown,
        "It's open in Sheepy already: “w” on this computer, in the sidebar."
    );
    assert_eq!(
        agents_on(&home, SID).await,
        (vec![new], vec![]),
        "still running"
    );
}

/// Move to chat of a conversation that a helper nothing shows holds: the
/// refusal says that helper (for the window's way through), as a resume's
/// does, and a move that clears it ends that helper, then moves it: its
/// copy outside Sheepy is ended and it goes on in a new chat.
#[tokio::test]
async fn a_move_to_chat_held_by_a_helper_nothing_shows_can_end_that_helper() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let key = "abcd5678abcd";
    let folder = home.join(format!(".sheepy/agents/{key}"));
    // A stuck helper's process (no commands taken); 300 s outlasts a
    // loaded run, and the clear ends it.
    let mut stuck = fake::command("sh")
        .args(["-c", "sleep 300; :", "sh", folder.to_str().unwrap()])
        .spawn()
        .unwrap();
    std::fs::create_dir_all(folder.join("inbox")).unwrap();
    std::fs::write(
        folder.join("state"),
        format!(
            "{{\"state\": \"idle\", \"session\": \"{SID}\", \"pid\": {}, \"started\": {}}}",
            stuck.id(),
            sessions::record::now_ms() - 3_600_000
        ),
    )
    .unwrap();
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let e = take_over_of(None, &outside, "claude", SID, &w)
        .await
        .unwrap_err();
    let said: Value = serde_json::from_str(&e).unwrap_or_else(|_| panic!("{e}"));
    assert_eq!(said["error"]["holder"]["key"], key, "{e}");
    assert!(
        said["error"]["message"]
            .as_str()
            .unwrap()
            .contains("so it was left running there"),
        "{e}"
    );
    assert!(outside.running(), "left running there");
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new(), "nothing started");
    let moved = crate::take_over_through(
        &mut timing::Clock::new(),
        None,
        outside.pid(),
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        Some("API work".into()),
        Some(key),
    )
    .await;
    assert_eq!(moved.as_deref(), Ok("t1"));
    assert!(stuck.try_wait().unwrap().is_some(), "that helper was ended");
    let cleared = state_of(&home, key);
    assert_eq!(
        (cleared["state"].as_str(), cleared["cleared"].as_bool()),
        (Some("exited"), Some(true))
    );
    assert_eq!(starts(&herdr).len(), 1, "moved once");
}

/// The agent's program goes as the session there ends (an update replaced
/// it): neither the chat nor a terminal can start it, and the person reads
/// that the program is missing, not its folder, in whole sentences, with
/// the command that goes on with it (decision 7).
#[tokio::test]
async fn a_program_gone_once_it_ended_there_is_said_to_be_missing() {
    let home = Home::new();
    agents_in(&home);
    std::fs::write(home.join("agent-does"), "uninstall-on-term").unwrap();
    let herdr = Herdr::with_terminals("");
    let claude = home.join("bin/claude");
    let mut outside = Outside::start(&home, &claude, &["--resume", SID]);
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert!(!outside.running());
    assert!(!claude.exists(), "it went as it ended");
    assert_eq!(
        r,
        Err(format!(
            "It ended there, but couldn't start here. Claude Code isn't installed on this computer ({} wasn't found). To go on with it, resume it from Archived (⌘⇧F), or run `cd {} && claude --resume {SID}` on this computer.",
            claude.display(),
            home.join("w").display()
        ))
    );
    assert_eq!(
        starts(&herdr).len(),
        3,
        "the held chat, the chat again, then a terminal"
    );
    assert_eq!(agents_on(&home, SID).await, (vec![], vec![]));
}

/// The machine drops as the session there is to be ended, before the call
/// reaches it: it runs on there, its chat here is called off, and the
/// person reads that nothing ended.
#[tokio::test]
async fn a_machine_that_drops_before_it_ends_leaves_it_running() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.drop_on_argument(STOP);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(
        r,
        Err("Sheepy couldn't reach vps to end it (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused; hc machine ls shows when it comes back), so it was left running there.".into())
    );
    assert!(outside.running(), "the stand-in dropped before it ran");
    assert_eq!(starts(&herdr).len(), 1, "its held chat alone");
    assert!(herdr.calls().iter().all(|c| c[0] != "label"), "never begun");
}

/// The machine is away for a moment (Wi-Fi roaming, a VPN reconnecting)
/// as the chat starts there: Sheepy keeps waiting for it rather than give
/// up and start the conversation again beside the chat that's running.
#[tokio::test]
async fn a_blip_as_the_chat_starts_is_waited_out() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    // Away for the 5 calls after the chat's start: more than Sheepy used to
    // give up after, and the kill and rm it then sent.
    herdr.drop_on("run", 1);
    herdr.drop_for(5);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(r.as_deref(), Ok("vps/t1"), "the chat");
    assert_eq!(gave_up(), Vec::<String>::new());
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "one start: {runs:?}");
    assert_eq!(state_of(&m, &key_of(&runs[0]))["state"], "idle");
    assert_eq!(agents_on(&m, SID).await, (vec![key_of(&runs[0])], vec![]));
}

/// The machine drops once the chat started there, held, and stays away:
/// Sheepy waits its while (2 s here) for the chat to be ready, then leaves
/// the session running there, as nothing was ended. The chat can't be
/// removed while the machine is away, and it holds nothing of the
/// conversation: never begun, it ends on its own. Once the machine is
/// back, the move goes on.
#[tokio::test]
async fn a_machine_that_drops_once_its_chat_started_leaves_it_running() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.drop_on("run", 1);
    ready_watch::SECS.with(|s| s.set(2));
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    let waited = "the chat didn't get ready in 2 s: vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused; hc machine ls shows when it comes back";
    assert_eq!(
        r,
        Err(format!(
            "Its chat couldn't get ready on vps ({waited}), so it was left running there."
        ))
    );
    assert_eq!(
        gave_up(),
        [waited],
        "the wait's end, as nothing could be read"
    );
    assert!(outside.running(), "left running");
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "the chat only: {runs:?}");
    let held = key_of(&runs[0]);
    herdr.reconnect();
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![], vec![]),
        "nothing of Sheepy's runs it"
    );
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(r.as_deref(), Ok("vps/t2"));
    assert!(!outside.running(), "ended there");
    let runs = starts(&herdr);
    assert_eq!(
        runs.len(),
        2,
        "the chat held, then the one moved to: {runs:?}"
    );
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![key_of(&runs[1])], vec![]),
        "one agent on it"
    );
    assert_eq!(
        state_of(&m, &held)["state"],
        "held",
        "the first never began"
    );
}

// ------------------------------------------------------------ resuming

/// Reopening a session after a restart whose folder is gone: it says the
/// folder isn't there, not that the agent isn't installed.
#[tokio::test]
async fn a_resume_whose_folder_is_gone_says_so() {
    let home = Home::new();
    agents_in(&home);
    let _herdr = Herdr::with_terminals("");
    let gone = home.join("gone");
    let r = resume_timed(
        &mut timing::Clock::new(),
        None,
        gone.to_str().unwrap().into(),
        SID.into(),
        Some("API work".into()),
        Some("claude".into()),
    )
    .await;
    assert_eq!(
        r,
        Err(format!(
            "There's no folder {} on this computer (or Claude Code isn't installed there).",
            gone.display()
        ))
    );
}

// ---------------------------------- a terminal's agent, and restarts

/// A Claude Code in a terminal of Sheepy's, resuming SID, as Sheepy starts
/// one: its address and its program's pid.
async fn claude_in_a_terminal(home: &Path) -> (String, u64) {
    let claude = home.join("bin/claude");
    let w = home.join("w");
    let out = hc::run(&[
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--cwd",
        w.to_str().unwrap(),
        "--",
        claude.to_str().unwrap(),
        "--resume",
        SID,
    ])
    .await
    .unwrap();
    // `run` answers a summary, without the pid: the record has it.
    let address = serde_json::from_str::<Value>(&out.stdout).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    (address.clone(), seen_in_front(&address).await)
}

/// The pid of terminal `address`'s program, once herdr-core has looked at
/// what's in front there and seen it (the window acts on what it saw).
async fn seen_in_front(address: &str) -> u64 {
    let t = record_until(address, |t| !t["foreground"].is_null()).await;
    assert_eq!(
        t["foreground"]["pid"], t["pid"],
        "its own program, in front"
    );
    t["pid"].as_u64().unwrap()
}

/// "Back to Sheepy's chat" from a terminal: the agent there ends, its
/// terminal goes, and the conversation goes on in the chat, in its group.
#[tokio::test]
async fn an_agent_in_a_terminal_goes_on_in_the_chat() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let (t, pid) = claude_in_a_terminal(&home).await;
    let w = home.join("w");
    let new = agent_from_terminal(
        t.clone(),
        pid,
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        Some("API work".into()),
        Some("Shop".into()),
    )
    .await;
    assert_eq!(new.as_deref(), Ok("t2"));
    let calls = herdr.calls();
    assert_eq!(
        calls[2],
        ["get", "t1", "--json"],
        "that it still runs {pid}"
    );
    // The terminal it was in goes, as closing it does: killed (final, kept
    // or not), finished, removed.
    let rest: Vec<_> = calls[3..].iter().filter(|c| c[0] != "get").collect();
    assert_eq!(rest.len(), 3, "{rest:?}");
    assert_eq!(*rest[0], ["kill", "t1"]);
    assert_eq!(*rest[1], ["rm", "t1"]);
    let run = rest[2];
    for label in ["sheepy.group=Shop", "sheepy.title=API work"] {
        assert!(run.iter().any(|a| a == label), "{label}: {run:?}");
    }
    assert_eq!(state_of(&home, &key_of(run))["state"], "idle");
    // Gone, which herdr-core's rm refuses while anything runs there, the
    // shell --keep gives included: the agent there was stopped.
    let t1 = hc::run(&["get", "t1", "--json"]).await.unwrap();
    assert_eq!((t1.code, t1.stdout.as_str()), (3, ""));
    assert_eq!(agents_on(&home, SID).await, (vec![key_of(run)], vec![]));
}

/// "Back to Sheepy's chat" with a pid that isn't the terminal's agent any
/// more (the person quit it there and started it again): nothing is
/// stopped or started, and the agent there goes on.
#[tokio::test]
async fn an_agent_in_a_terminal_that_changed_is_left_as_it_is() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let (t, pid) = claude_in_a_terminal(&home).await;
    let mut ended = fake::command("true").spawn().unwrap();
    ended.wait().unwrap();
    let stale = u64::from(ended.id());
    let before = herdr.calls().len();
    let new = agent_from_terminal(
        t.clone(),
        stale,
        "claude".into(),
        SID.into(),
        home.join("w").to_str().unwrap().into(),
        None,
        None,
    )
    .await;
    assert_eq!(
        new,
        Err("Its terminal doesn't run that agent any more, so nothing was moved: try again".into())
    );
    // Only the check of what runs there.
    assert_eq!(herdr.calls()[before..], [["get", "t1", "--json"]]);
    assert!(alive(pid), "its agent goes on");
    assert_eq!(agents_on(&home, SID).await, (vec![], vec!["t1".into()]));
}

/// Its terminal can't be closed once the agent there stopped (the machine
/// dropped): nothing else is started, and the person is told it ended
/// there and how to go on with it. Then the same for a chat moved to a terminal and a chat
/// restarted: each one's terminal is confirmed gone before anything starts.
#[tokio::test]
async fn a_terminal_that_cant_be_closed_starts_nothing_else() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let out = hc::run(&[
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--cwd",
        w.to_str().unwrap(),
        "--on",
        "vps",
        "--",
        m.join("bin/claude").to_str().unwrap(),
        "--resume",
        SID,
    ])
    .await
    .unwrap();
    let address = serde_json::from_str::<Value>(&out.stdout).unwrap()["address"].clone();
    assert_eq!(address, "vps/t1");
    let pid = seen_in_front("vps/t1").await;
    herdr.drop_on("rm", 0);
    herdr.drop_for(1);
    let new = agent_from_terminal(
        "vps/t1".into(),
        pid,
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        None,
        None,
    )
    .await;
    let unreachable = "vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused";
    assert_eq!(
        new,
        Err(format!(
            "It ended, but Sheepy couldn't close its terminal ({unreachable}), so nothing else was started: resume it from Archived (⌘⇧F) to go on."
        ))
    );
    assert_eq!(starts(&herdr).len(), 1, "only the terminal's own");
    // What it says works once the machine is back.
    herdr.reconnect();
    assert_eq!(resume_sid(Some("vps"), &w).await.as_deref(), Ok("vps/t2"));
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![key_of(&starts(&herdr)[1])], vec![])
    );
    let _ = close_session("vps/t2".into()).await;

    for moved in ["to a terminal", "restarted"] {
        let (chat, key) = start_helper(
            Some("vps"),
            w.to_str().unwrap(),
            None,
            Agent::Claude,
            SID,
            None,
            Start::Resume,
            None,
            &RunsWith::default(),
        )
        .await
        .unwrap();
        ready(&mut timing::Clock::new(), Some("vps"), &key, &chat)
            .await
            .unwrap();
        let before = starts(&herdr).len();
        herdr.drop_on("rm", 0);
        herdr.drop_for(1);
        let new = match moved {
            "to a terminal" => {
                agent_to_terminal(
                    chat.clone(),
                    key,
                    "claude".into(),
                    SID.into(),
                    w.to_str().unwrap().into(),
                    None,
                    None,
                )
                .await
            }
            _ => {
                agent_restart(
                    chat.clone(),
                    key,
                    "claude".into(),
                    SID.into(),
                    w.to_str().unwrap().into(),
                    None,
                    None,
                )
                .await
            }
        };
        assert_eq!(
            new,
            Err(format!(
                "It ended, but Sheepy couldn't close its terminal ({unreachable}), so nothing else was started: resume it from Archived (⌘⇧F) to go on."
            )),
            "{moved}"
        );
        assert_eq!(starts(&herdr).len(), before, "{moved}: nothing started");
        herdr.reconnect();
    }
}

/// The chat can't start (the agent quits as it starts there): the
/// conversation goes on in a terminal again, in its group, rather than in
/// a chat that's already over.
#[tokio::test]
async fn an_agent_in_a_terminal_that_cant_go_on_in_the_chat_stays_in_a_terminal() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let (t, pid) = claude_in_a_terminal(&home).await;
    std::fs::write(home.join("agent-does"), "quit").unwrap();
    let w = home.join("w");
    let new = agent_from_terminal(
        t,
        pid,
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        Some("API work".into()),
        Some("Shop".into()),
    )
    .await;
    assert_eq!(
        gave_up(),
        ["the chat stopped as it started: Invalid API key · Please run /login"],
        "its own reason, not the wait's end"
    );
    assert_eq!(
        new.as_deref(),
        Ok("t3"),
        "a terminal, not the chat that ended (t2)"
    );
    let calls = herdr.calls();
    assert!(calls.contains(&vec![
        "label".into(),
        "t3".into(),
        "sheepy.group=Shop".into()
    ]));
    assert!(
        screen_says(&herdr, "t3", "resumed")
            .await
            .contains(&format!("resumed {SID}")),
        "the conversation, in its agent's own screen"
    );
    assert_eq!(agents_on(&home, SID).await, (vec![], vec!["t3".into()]));
}

/// A helper restarted on a newer Sheepy's (after an update) whose agent
/// won't start in the chat now: the conversation goes on in a terminal.
#[tokio::test]
async fn a_helper_restarted_whose_chat_cant_start_goes_on_in_a_terminal() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (old, key) = start_helper(
        Some("vps"),
        w.to_str().unwrap(),
        None,
        Agent::Claude,
        SID,
        None,
        Start::Resume,
        None,
        &RunsWith::default(),
    )
    .await
    .unwrap();
    ready(&mut timing::Clock::new(), Some("vps"), &key, &old)
        .await
        .unwrap();
    std::fs::write(m.join("agent-does"), "quit").unwrap();
    let new = agent_restart(
        old.clone(),
        key,
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        Some("API work".into()),
        None,
    )
    .await;
    assert_eq!(
        gave_up(),
        ["the chat stopped as it started: Invalid API key · Please run /login"],
        "its own reason, not the wait's end"
    );
    assert_eq!(
        new.as_deref(),
        Ok("vps/t3"),
        "a terminal, not the chat that ended (vps/t2)"
    );
    assert!(
        screen_says(&herdr, "vps/t3", "resumed")
            .await
            .contains(&format!("resumed {SID}"))
    );
}

// ------------------------------------------ as herdr-core keeps terminals

/// Terminal `address`'s record, as herdr-core gives it.
async fn record_of(address: &str) -> Value {
    let got = hc::run(&["get", address, "--json"]).await.unwrap();
    serde_json::from_str(got.stdout.trim()).unwrap_or(Value::Null)
}

/// Waits (at most `WAIT`) until terminal `address`'s record has `done`.
async fn record_until(address: &str, done: impl Fn(&Value) -> bool) -> Value {
    let until = Instant::now() + WAIT;
    let mut t = record_of(address).await;
    while !done(&t) && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(10)).await;
        t = record_of(address).await;
    }
    t
}

/// Closing a kept terminal whose program has ended: herdr-core refuses to
/// change `keep` on it ("only live terminals can be kept", api.rs:427-429),
/// which means there's nothing left to keep, so it's removed.
#[tokio::test]
async fn closing_a_terminal_whose_program_ended_removes_it() {
    let _home = Home::new();
    let _herdr = Herdr::with_terminals("");
    let out = hc::run(&[
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--keep",
        "--",
        "sh",
        "-c",
        "exit 3",
    ])
    .await
    .unwrap();
    let address = serde_json::from_str::<Value>(&out.stdout).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    let ended = record_until(&address, |t| t["state"] != "live").await;
    assert_eq!(
        (&ended["state"], &ended["exit_code"]),
        (&Value::from("finished"), &Value::from(3)),
        "kept, but it exited with a code"
    );
    assert_eq!(close_session(address.clone()).await, Ok(()));
    let gone = hc::run(&["get", &address, "--json"]).await.unwrap();
    assert_eq!((gone.code, gone.stdout.as_str()), (3, ""), "removed");
}

/// A chat moved to a terminal goes on once there (`moved_once`).
#[tokio::test]
async fn a_chat_moved_to_a_terminal_goes_on_once() {
    moved_once("to a terminal").await;
}

/// A chat restarted goes on once, in a new chat (`moved_once`).
#[tokio::test]
async fn a_chat_restarted_goes_on_once() {
    moved_once("restarted").await;
}

/// A chat `moved` (to a terminal, or restarted): its helper stops, which
/// finishes its terminal, and the conversation goes on once, in the new
/// place, with the old terminal gone.
async fn moved_once(moved: &str) {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (chat, key) = start_helper(
        Some("vps"),
        w.to_str().unwrap(),
        None,
        Agent::Claude,
        SID,
        None,
        Start::Resume,
        None,
        &RunsWith::default(),
    )
    .await
    .unwrap();
    ready(&mut timing::Clock::new(), Some("vps"), &key, &chat)
        .await
        .unwrap();
    let args = (
        chat.clone(),
        key,
        "claude".to_string(),
        SID.to_string(),
        w.to_str().unwrap().to_string(),
        None,
        None,
    );
    let new = match moved {
        "to a terminal" => {
            agent_to_terminal(args.0, args.1, args.2, args.3, args.4, args.5, args.6).await
        }
        _ => agent_restart(args.0, args.1, args.2, args.3, args.4, args.5, args.6).await,
    };
    assert_eq!(new.as_deref(), Ok("vps/t2"), "{moved}");
    assert_eq!(gave_up(), Vec::<String>::new(), "{moved}");
    let old = hc::run(&["get", &chat, "--json"]).await.unwrap();
    assert_eq!((old.code, old.stdout.as_str()), (3, ""), "{moved}: removed");
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 2, "{moved}: {runs:?}");
    let expected = match moved {
        "to a terminal" => {
            assert!(
                screen_says(&herdr, "vps/t2", "resumed")
                    .await
                    .contains(&format!("resumed {SID}")),
                "{moved}"
            );
            (vec![], vec!["vps/t2".to_string()])
        }
        _ => (vec![key_of(&runs[1])], vec![]),
    };
    assert_eq!(agents_on(&m, SID).await, expected, "{moved}");
}

/// The line to the machine drops after the chat's start went out, before
/// its reply: herdr-core says "lost the line" (remote.rs:165-170), and the
/// chat may have started (remote/run.rs:9). It did here, held: nothing
/// ended there, and that chat, never begun, holds nothing of the
/// conversation (it ends on its own, as nothing comes to begin it). So a
/// move again goes on as if it never was.
#[tokio::test]
async fn a_lost_reply_to_the_chats_start_starts_nothing_else() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    herdr.lose_reply();
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(
        r,
        Err("Its chat couldn't get ready on vps (lost the line to vps during the call), so it was left running there.".into())
    );
    assert!(outside.running(), "left running");
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "the chat only: {runs:?}");
    let held = key_of(&runs[0]);
    let until = Instant::now() + WAIT;
    while state_of(&m, &held)["state"] != "held" && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(state_of(&m, &held)["state"], "held", "it started, held");
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![], vec![]),
        "nothing of Sheepy's runs it"
    );
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &m.join("w")).await;
    assert_eq!(r.as_deref(), Ok("vps/t2"));
    assert!(!outside.running(), "ended there");
    let runs = starts(&herdr);
    assert_eq!(
        runs.len(),
        2,
        "the chat held, then the one moved to: {runs:?}"
    );
    assert_eq!(
        agents_on(&m, SID).await,
        (vec![key_of(&runs[1])], vec![]),
        "one agent on it"
    );
    assert_eq!(
        state_of(&m, &held)["state"],
        "held",
        "the first never began"
    );
}

/// The same lost reply on "Back to Sheepy's chat": the agent in the
/// terminal ended, and the person reads that first.
#[tokio::test]
async fn a_lost_reply_going_back_to_the_chat_says_it_ended_there() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (t, pid) = resume_in_terminal_of(&herdr, Some("vps"), &w).await;
    herdr.lose_reply();
    let new = agent_from_terminal(
        t,
        pid,
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        None,
        None,
    )
    .await;
    assert_eq!(
        new,
        Err("It ended there. Its chat may still be starting on vps, so nothing else was started: look for it in the sidebar.".into())
    );
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 2, "the terminal's, then the chat: {runs:?}");
    let key = key_of(&runs[1]);
    let until = Instant::now() + WAIT;
    while state_of(&m, &key)["state"] != "idle" && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(agents_on(&m, SID).await, (vec![key], vec![]));
}

/// SID resumed in a terminal of Sheepy's on `machine`, in folder `w`, once
/// its agent says so: the terminal's address and its agent's pid.
async fn resume_in_terminal_of(herdr: &Herdr, machine: Option<&str>, w: &Path) -> (String, u64) {
    let address = resume_in_terminal(
        machine.map(String::from),
        w.to_str().unwrap().into(),
        SID.into(),
        None,
        Some("claude".into()),
    )
    .await
    .unwrap();
    assert!(
        screen_says(herdr, &address, "resumed")
            .await
            .contains(&format!("resumed {SID}"))
    );
    let pid = seen_in_front(&address).await;
    (address, pid)
}

/// A machine too slow for herdr-core's list of every machine (3 s each,
/// api.rs terminal_list) has its terminals left out of it: Sheepy asks that
/// machine alone, so a conversation running there is still found. And a
/// machine that can't answer is "can't tell", never "nothing runs". With
/// herdr-core 0.1.23, whose `ls` has no `--on`, the machine's own herdr-core
/// is asked, through `exec`.
#[tokio::test]
async fn a_machine_slow_to_list_still_has_the_conversation_open() {
    slow_to_list(false).await;
}

/// The same with a herdr-core whose `ls` takes `--on` (after 0.1.23).
#[tokio::test]
async fn a_machine_slow_to_list_is_asked_alone_when_ls_takes_on() {
    slow_to_list(true).await;
}

async fn slow_to_list(ls_on: bool) {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    if ls_on {
        herdr.ls_on();
    }
    let m = herdr.home();
    agents_in(&m);
    let (t, _) = resume_in_terminal_of(&herdr, Some("vps"), &m.join("w")).await;
    assert_eq!(t, "vps/t1");
    herdr.slow_list();
    let w = m.join("w").to_str().unwrap().to_string();
    let resume = || {
        let w = w.clone();
        async move {
            resume_timed(
                &mut timing::Clock::new(),
                Some("vps".into()),
                w,
                SID.into(),
                None,
                Some("claude".into()),
            )
            .await
        }
    };
    shown_in_sidebar(&resume().await, "vps", "");
    assert!(herdr.calls().contains(&LS_VPS.map(String::from).to_vec()));
    let asked_there = herdr
        .calls()
        .iter()
        .any(|c| c[0] == "exec" && c.iter().any(|a| a == crate::OWN_LIST));
    assert_eq!(
        asked_there, !ls_on,
        "its own herdr-core asked only without ls --on"
    );
    herdr.drop_at(herdr.calls().len());
    assert_eq!(
        resume().await,
        Err("Sheepy can't tell whether it's open on vps already (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so nothing was started: resume it again once vps answers.".into())
    );
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
}

/// A machine whose herdr-core's `ls` has no `--on` (0.1.23) is listed by
/// its own herdr-core, found by that name: herdr-core's installer adds
/// `hc` beside it only where no other `hc` is on the PATH (install.sh), so
/// the stand-in machine has none. The list has its live terminals alone:
/// not one that finished there, nor this computer's.
#[tokio::test]
async fn a_machine_listed_by_its_own_herdr_core_gives_its_live_terminals_only() {
    let _home = Home::new();
    let _herdr = Herdr::with_terminals("");
    async fn start(on: &[&str], program: &[&str]) -> String {
        let mut args = vec!["run", "--bg", "--json"];
        args.extend(on);
        args.push("--");
        args.extend(program);
        let out = hc::run(&args).await.unwrap();
        let started: Value = serde_json::from_str(&out.stdout).unwrap();
        started["address"].as_str().unwrap().to_string()
    }
    let ended = start(&["--on", "vps"], &["sh", "-c", "exit 0"]).await;
    let live = start(&["--on", "vps"], &["sleep", "30"]).await;
    let here = start(&[], &["sleep", "30"]).await;
    assert_eq!(
        record_until(&ended, |t| t["state"] != "live").await["state"],
        "finished"
    );
    assert_eq!(record_of(&here).await["state"], "live");
    let listed = list_alone(Some("vps")).await.map(|out| out.stdout);
    let listed: Value = serde_json::from_str(listed.as_deref().unwrap_or("null")).unwrap();
    let addresses: Vec<&str> = listed["terminals"]
        .as_array()
        .map(|all| all.iter().filter_map(|t| t["address"].as_str()).collect())
        .unwrap_or_default();
    assert_eq!(addresses, [live.as_str()], "{listed}");
}

/// Kills (SIGKILL) the agent of Sheepy's terminal `t` (a crash, or as a
/// restart of its machine or herdr-core leaves it): herdr-core keeps the
/// terminal, live, with a shell in the agent's place, its argv the shell's
/// and its labels as they were (terminals.rs:349-377, kept.rs:116-123).
/// That record, once herdr-core has seen the shell in front.
async fn lose_the_agent_of(t: &str, pid: u64) -> Value {
    let labels = record_of(t).await["labels"].clone();
    assert!(
        labels[CONVERSATION_LABEL].is_string() || labels[OLD_CONVERSATION_LABEL].is_string(),
        "a terminal of Sheepy's on a conversation: {labels}"
    );
    let killed = fake::command("kill")
        .args(["-KILL", &pid.to_string()])
        .status()
        .unwrap();
    assert!(killed.success());
    let shell = record_until(t, |r| {
        r["argv"] == serde_json::json!(["sh"]) && !r["foreground"].is_null()
    })
    .await;
    assert_eq!(
        (
            &shell["state"],
            &shell["foreground"]["argv"],
            &shell["foreground"]["name"],
            &shell["labels"],
            shell["foreground"]["pid"] == shell["pid"]
        ),
        (
            &Value::from("live"),
            &serde_json::json!(["sh"]),
            &Value::from("sh"),
            &labels,
            true
        ),
        "only its shell is left, in front"
    );
    shell
}

/// SID resumed in a terminal of Sheepy's on `machine`, in `w`, then its
/// agent lost (`lose_the_agent_of`): the terminal's address and record.
async fn a_shell_left(herdr: &Herdr, machine: Option<&str>, w: &Path) -> (String, Value) {
    let (t, pid) = resume_in_terminal_of(herdr, machine, w).await;
    let shell = lose_the_agent_of(&t, pid).await;
    (t, shell)
}

/// The `label` calls herdr-core was asked.
fn labels_asked(herdr: &Herdr) -> Vec<Vec<String>> {
    herdr
        .calls()
        .into_iter()
        .filter(|c| c[0] == "label")
        .collect()
}

/// That nothing ended or let go of what runs in a terminal: no `keep`,
/// `kill` or `rm` was asked.
fn nothing_ended(herdr: &Herdr) {
    let ended: Vec<_> = herdr
        .calls()
        .into_iter()
        .filter(|c| matches!(c[0].as_str(), "keep" | "kill" | "rm"))
        .collect();
    assert_eq!(ended, Vec::<Vec<String>>::new());
}

/// That terminal `t`, as `before` was, still runs as it did (the same
/// process, kept, live) with the labels `labels`.
async fn left_running(t: &str, before: &Value, labels: Value) {
    let now = record_of(t).await;
    assert_eq!(
        (
            &now["state"],
            &now["pid"],
            &now["keep"],
            &now["argv"],
            &now["labels"]
        ),
        (
            &Value::from("live"),
            &before["pid"],
            &Value::from(true),
            &before["argv"],
            &labels
        ),
        "{t}"
    );
    assert!(alive(before["pid"].as_u64().unwrap()), "{t}'s shell runs");
}

/// `labels` without this conversation's tie, marked as left on it
/// (`untie`).
fn untied(labels: &Value) -> Value {
    let mut labels = labels.clone();
    let all = labels.as_object_mut().unwrap();
    let new = all.remove(CONVERSATION_LABEL);
    let old = all.remove(OLD_CONVERSATION_LABEL);
    all.insert(LEFT_LABEL.into(), new.or(old).unwrap());
    labels
}

/// The `label` call that unties terminal `t` from SID (`untie`).
fn untying(t: &str) -> Vec<String> {
    [
        "label",
        t,
        "sheepy.agent_session_id=",
        "sheepy.session=",
        &format!("sheepy.left={SID}"),
    ]
    .map(String::from)
    .to_vec()
}

/// That `r` is a refusal because a terminal the sidebar shows on `place`
/// holds the conversation already, by its name there (`open_already`),
/// with what it left as it was (`so`).
#[track_caller]
fn shown_in_sidebar(r: &Result<String, String>, place: &str, so: &str) {
    let e = r.as_ref().expect_err("refused");
    let so = if so.is_empty() {
        String::new()
    } else {
        format!(", {so}")
    };
    assert!(
        e.starts_with("It's open in Sheepy already: “")
            && e.ends_with(&format!("” on {place}, in the sidebar{so}.")),
        "{e}"
    );
}

/// Resumes SID on `machine` from `w`, as Archived and the reopen after a
/// restart do.
async fn resume_sid(machine: Option<&str>, w: &Path) -> Result<String, String> {
    resume_timed(
        &mut timing::Clock::new(),
        machine.map(String::from),
        w.to_str().unwrap().into(),
        SID.into(),
        None,
        Some("claude".into()),
    )
    .await
}

/// A terminal of Sheepy's whose agent is gone, with only its shell left at
/// its prompt: the window doesn't show it, and nothing runs the conversation
/// there. But the shell may run the person's work (jobs stopped or in the
/// background), which ending it would end (runtime.rs:484-522). So it's
/// only untied from the conversation, its conversation's labels removed
/// (`label t1 sheepy.agent_session_id= sheepy.session=`, cli.rs:59) and
/// marked as left on it
/// (`sheepy.left`, for the window to list it), and left running as it is,
/// kept, named and placed as it was; then the conversation goes on.
#[tokio::test]
async fn a_terminal_left_with_only_a_shell_is_untied_and_the_conversation_resumed() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let (t, shell) = a_shell_left(&herdr, None, &w).await;
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t2"));
    left_running(
        &t,
        &shell,
        serde_json::json!({"where": "Resumed / w", "sheepy.left": SID}),
    )
    .await;
    nothing_ended(&herdr);
    let calls = herdr.calls();
    let label = untying("t1");
    let untie = calls.iter().position(|c| *c == label);
    let chat = calls.iter().rposition(|c| c[0] == "run");
    assert!(
        untie.is_some() && untie < chat,
        "untied before the chat started: {calls:?}"
    );
    assert_eq!(labels_asked(&herdr), [label], "only that one");
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 2, "its terminal, then the chat: {runs:?}");
    assert_eq!(
        agents_on(&home, SID).await,
        (vec![key_of(&runs[1])], vec![])
    );
    // It's no terminal of the conversation now: resuming it again finds
    // the chat's open, and asks nothing of the shell.
    shown_in_sidebar(&resume_sid(None, &w).await, "this computer", "");
    assert_eq!(labels_asked(&herdr).len(), 1);
}

/// The same leftover beside a copy of the conversation running outside
/// Sheepy, on a machine: the take-over goes on, the shell untied before
/// the copy is ended (STOP, run there), and left running.
#[tokio::test]
async fn a_take_over_beside_a_terminal_left_with_only_a_shell_goes_on() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (t, shell) = a_shell_left(&herdr, Some("vps"), &w).await;
    let mut outside = Outside::start(&m, &m.join("bin/claude"), &["--resume", SID]);
    // First the machine drops as Sheepy unties it: nothing is ended or
    // started, and what it says works once the machine is back.
    herdr.drop_on("label", 0);
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &w).await;
    assert_eq!(
        r,
        Err("vps/t1 is a terminal of Sheepy's on this conversation that only a shell runs now, and Sheepy couldn't untie it from the conversation (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so it was left running there: take it over again once vps answers.".into())
    );
    assert!(outside.running(), "left running");
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    herdr.reconnect();
    left_running(&t, &shell, shell["labels"].clone()).await;
    let r = take_over_of(Some("vps"), &outside, "claude", SID, &w).await;
    assert_eq!(r.as_deref(), Ok("vps/t2"));
    assert!(!outside.running(), "the outside copy ended");
    left_running(&t, &shell, untied(&shell["labels"])).await;
    nothing_ended(&herdr);
    let calls = herdr.calls();
    let label = untying("vps/t1");
    let untie = calls.iter().rposition(|c| *c == label);
    let stop = calls
        .iter()
        .position(|c| c.iter().any(|a| a.contains(STOP)));
    assert!(
        untie.is_some() && stop.is_some() && untie < stop,
        "untied before the copy outside was ended, which was once: {:?}",
        calls.iter().map(|c| &c[0]).collect::<Vec<_>>()
    );
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.iter().any(|a| a.contains(STOP)))
            .count(),
        1
    );
    assert_eq!(
        labels_asked(&herdr),
        [label.clone(), label, begun("vps/t2", SID)],
        "each try's untying, then the chat's as it began"
    );
    let runs = starts(&herdr);
    assert_eq!(agents_on(&m, SID).await, (vec![key_of(&runs[1])], vec![]));
}

/// What's in front of a terminal of Sheepy's left with a shell isn't the
/// shell at its prompt: a job the person started there (herdr-core's test,
/// foreground.rs:246-247, needs the shell's own pid in front), or the
/// shell's own pid running a program it `exec`'d or a command line
/// (foreground.rs:168-183). herdr-core doesn't call that terminal at its
/// shell, and nor does Sheepy: the terminal is left tied as it is, nothing
/// asked of it, the job running; the conversation, which nothing there
/// resumes, goes on.
#[tokio::test]
async fn a_terminal_running_anything_but_its_shell_is_left_as_it_is() {
    let job_in_front: &[&[&str]] = &[&["make", "-j8"], &["bash"]];
    let shell_runs: &[&[&str]] = &[
        &["node", "/w/node_modules/.bin/vite", "--port", "5173"],
        &["sh", "-c", "npm run dev"],
        &["bash", "--command=make"],
        &["zsh", "./serve.zsh"],
    ];
    let cases = job_in_front
        .iter()
        .map(|argv| (true, *argv))
        .chain(shell_runs.iter().map(|argv| (false, *argv)));
    for (a_job, argv) in cases {
        let home = Home::new();
        agents_in(&home);
        // Its Claude Code is the new home's.
        forget_program(None, Agent::Claude);
        let herdr = Herdr::with_terminals("");
        let w = home.join("w");
        let (t, shell) = a_shell_left(&herdr, None, &w).await;
        let mut job = fake::command("sleep").arg("30").spawn().unwrap();
        let pid = match a_job {
            true => job.id(),
            false => u32::try_from(shell["pid"].as_u64().unwrap()).unwrap(),
        };
        herdr.in_front(&t, pid, argv);
        assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t2"), "{argv:?}");
        left_running(&t, &shell, shell["labels"].clone()).await;
        assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new(), "{argv:?}");
        nothing_ended(&herdr);
        assert!(alive(job.id().into()), "{argv:?}: the job runs");
        let _ = job.kill();
        let _ = job.wait();
    }
}

/// A shell Sheepy left on another conversation is nothing of this one's:
/// resuming this one asks nothing of it, and it stays tied to its own.
#[tokio::test]
async fn a_shell_left_on_another_conversation_is_left_tied_to_it() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let t = resume_in_terminal(
        None,
        w.to_str().unwrap().into(),
        TID.into(),
        None,
        Some("codex".into()),
    )
    .await
    .unwrap();
    assert!(screen_says(&herdr, &t, "resumed").await.contains(TID));
    let pid = seen_in_front(&t).await;
    let shell = lose_the_agent_of(&t, pid).await;
    assert_eq!(shell["labels"][CONVERSATION_LABEL], TID);
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t2"));
    left_running(&t, &shell, shell["labels"].clone()).await;
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
    nothing_ended(&herdr);
}

/// An agent in front of a terminal Sheepy didn't start on the conversation
/// (no label of it), resuming nothing it can tell: a Claude Code of
/// anything. It doesn't hold this conversation. Nor is a shell at its
/// prompt there Sheepy's to untie.
#[tokio::test]
async fn an_agent_in_a_terminal_of_no_conversation_doesnt_hold_this_one() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    // And the person's own shell at its prompt: nothing of Sheepy's to untie.
    for (t, name, argv) in [("t1", "claude", ["claude"]), ("t2", "bash", ["-bash"])] {
        let out = hc::run(&["run", "--bg", "--json", "--keep", "--", "sleep", "30"])
            .await
            .unwrap();
        assert!(out.ok(), "{}", out.stderr);
        let pid = seen_in_front(t).await;
        herdr.in_front_as(t, u32::try_from(pid).unwrap(), name, &argv);
    }
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t3"));
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
}

/// The person resumed the conversation by hand in a terminal of their own
/// (not Sheepy's, its program a shell): the agent in front, resuming it,
/// has it open there, so nothing else starts.
#[tokio::test]
async fn a_conversation_resumed_by_hand_in_a_terminal_is_open_there() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let out = hc::run(&["run", "--bg", "--json", "--keep", "--", "sleep", "30"])
        .await
        .unwrap();
    assert!(out.ok(), "{}", out.stderr);
    seen_in_front("t1").await;
    let mut by_hand = fake::command("sleep").arg("30").spawn().unwrap();
    herdr.in_front("t1", by_hand.id(), &["claude", "--resume", SID]);
    shown_in_sidebar(
        &resume_sid(None, &home.join("w")).await,
        "this computer",
        "",
    );
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    let _ = by_hand.kill();
    let _ = by_hand.wait();
}

/// A terminal whose program herdr-core started resuming the conversation
/// (its record's `argv`) holds it for as long as it's live, whatever's in
/// front: what's in front may be a child of it, named otherwise (a
/// wrapper's), or the agent's own front, which needn't carry its
/// arguments. So nothing else starts beside it.
#[tokio::test]
async fn a_terminal_started_resuming_it_holds_it_whatever_is_in_front() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let claude = home.join("bin/claude");
    let out = hc::run(&[
        "run",
        "--bg",
        "--json",
        "--keep",
        "--",
        claude.to_str().unwrap(),
        "--resume",
        SID,
    ])
    .await
    .unwrap();
    assert!(out.ok(), "{}", out.stderr);
    let pid = seen_in_front("t1").await;
    let mut child = fake::command("sleep").arg("30").spawn().unwrap();
    for (pid, argv) in [
        (pid, &["claude"][..]),
        (child.id().into(), &["node", "/opt/cli.js"][..]),
    ] {
        herdr.in_front("t1", u32::try_from(pid).unwrap(), argv);
        shown_in_sidebar(
            &resume_sid(None, &home.join("w")).await,
            "this computer",
            "",
        );
    }
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    let _ = child.kill();
    let _ = child.wait();
}

/// The person started the agent again in that shell: it's in front, so the
/// conversation is open there, and nothing else starts. Known by its
/// program's file, or by its name where that's another's: Claude Code as
/// `node` runs it, or named `claude-code` (as the window tells them,
/// src/lib/sessions.js `agentOf`).
#[tokio::test]
async fn an_agent_started_again_in_a_terminals_shell_has_it_open() {
    let fronts: [(Option<&str>, &[&str]); 3] = [
        (None, &["claude", "--continue"]),
        (Some("node"), &["/home/me/.local/bin/claude"]),
        (Some("claude-code"), &["node", "/opt/claude/cli.js"]),
    ];
    for (name, argv) in fronts {
        let home = Home::new();
        agents_in(&home);
        // Its Claude Code is the new home's.
        forget_program(None, Agent::Claude);
        let herdr = Herdr::with_terminals("");
        let w = home.join("w");
        let (t, shell) = a_shell_left(&herdr, None, &w).await;
        let mut again = fake::command("sleep").arg("30").spawn().unwrap();
        match name {
            Some(name) => herdr.in_front_as(&t, again.id(), name, argv),
            None => herdr.in_front(&t, again.id(), argv),
        }
        shown_in_sidebar(&resume_sid(None, &w).await, "this computer", "");
        assert_eq!(starts(&herdr).len(), 1, "nothing else started");
        left_running(&t, &shell, shell["labels"].clone()).await;
        assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
        let _ = again.kill();
        let _ = again.wait();
    }
}

/// A take-over of an agent running in a terminal of herdr-core's (not on a
/// conversation of Sheepy's): its own terminal, which resumes the
/// conversation, doesn't count as open, so it goes on in the chat.
#[tokio::test]
async fn an_agent_in_a_terminal_of_its_own_is_taken_over() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let (t, pid) = claude_in_a_terminal(&home).await;
    let claude = home.join("bin/claude");
    list_running(
        &home,
        pid,
        &format!("{} --resume {SID}", claude.display()),
        &[],
    );
    let r = take_over_timed(
        &mut timing::Clock::new(),
        None,
        pid,
        "claude".into(),
        SID.into(),
        home.join("w").to_str().unwrap().into(),
        Some("API work".into()),
    )
    .await;
    assert_eq!(r.as_deref(), Ok("t2"));
    assert!(!alive(pid), "the agent in {t} ended");
    let runs = starts(&herdr);
    assert_eq!(
        agents_on(&home, SID).await,
        (vec![key_of(&runs[1])], vec![])
    );
}

/// The leftover can't be untied (its machine dropped as Sheepy tried):
/// nothing starts, and the person reads what to do. Doing it works.
#[tokio::test]
async fn a_terminal_left_with_a_shell_that_cant_be_untied_says_what_to_do() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (t, shell) = a_shell_left(&herdr, Some("vps"), &w).await;
    herdr.drop_on("label", 0);
    assert_eq!(
        resume_sid(Some("vps"), &w).await,
        Err("vps/t1 is a terminal of Sheepy's on this conversation that only a shell runs now, and Sheepy couldn't untie it from the conversation (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so nothing was started: resume it again once vps answers.".into())
    );
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    herdr.reconnect();
    left_running(&t, &shell, shell["labels"].clone()).await;
    assert_eq!(resume_sid(Some("vps"), &w).await.as_deref(), Ok("vps/t2"));
    left_running(&t, &shell, untied(&shell["labels"])).await;
    nothing_ended(&herdr);
    let runs = starts(&herdr);
    assert_eq!(agents_on(&m, SID).await, (vec![key_of(&runs[1])], vec![]));
}

/// A leftover beside where the conversation is open: the resume, and a
/// take-over of a copy outside, are refused, and the leftover is left tied
/// and asked nothing (only a move that goes ahead unties). The same for a
/// take-over refused for its folder.
#[tokio::test]
async fn a_leftover_is_untouched_by_a_move_that_doesnt_go_ahead() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let (t, shell) = a_shell_left(&herdr, None, &w).await;
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let r = take_over_of(None, &outside, "claude", SID, &home.join("gone")).await;
    assert_eq!(
        r,
        Err(format!(
            "There's no folder {} on this computer, so it was left running there.",
            home.join("gone").display()
        ))
    );
    assert!(outside.running(), "left running");
    left_running(&t, &shell, shell["labels"].clone()).await;
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
    // Open in a terminal of its own, beside the leftover.
    let _ = resume_in_terminal_of(&herdr, None, &w).await;
    shown_in_sidebar(&resume_sid(None, &w).await, "this computer", "");
    let r = take_over_of(None, &outside, "claude", SID, &w).await;
    shown_in_sidebar(&r, "this computer", "so it was left running there");
    assert!(outside.running(), "left running");
    left_running(&t, &shell, shell["labels"].clone()).await;
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
    nothing_ended(&herdr);
}

/// A record or list from herdr-core that can't be read (not JSON, or JSON
/// of another shape) says nothing of what runs: that's "can't tell", never
/// "not open", so nothing starts, and the person reads what to do.
#[tokio::test]
async fn a_record_that_cant_be_read_is_cant_tell() {
    use crate::hc::fake::answer::Answer;
    let home = Home::new();
    agents_in(&home);
    let live = Answer::ok(&serde_json::json!({
        "hidden_finished": 0,
        "terminals": [{"address": "t1", "agent": "claude", "state": "live", "turn": 0}]
    }));
    let record = "herdr-core's record of a terminal there couldn't be read";
    let list = "herdr-core's list of terminals couldn't be read";
    for (ls, get, why) in [
        (live.script(), "echo 'not a record'", record),
        (live.script(), "echo '[]'", record),
        (live.script(), "echo '\"t1\"'", record),
        (
            Answer::ok(&serde_json::json!({"hidden_finished": 0})).script(),
            "exit 1",
            list,
        ),
    ] {
        let herdr = Herdr::new(&format!(
            "case $1 in ls) {ls} ;; get) {get}; exit 0 ;; esac\nexit 1"
        ));
        assert_eq!(
            resume_sid(None, &home.join("w")).await,
            Err(format!(
                "Sheepy can't tell whether it's open on this computer already ({why}), so nothing \
                 was started: check that herdr-core on this computer is up to date for this \
                 Sheepy, then resume it again."
            )),
            "{get}"
        );
        assert!(
            herdr.calls().iter().all(|c| c[0] != "run"),
            "nothing started"
        );
    }
}

/// herdr-core looks at what's in front of a terminal only after a pause
/// (foreground.rs:225-231), so a terminal starts with nothing in front
/// (terminals.rs:321). A terminal of Sheepy's resuming the conversation, in
/// those first moments: what herdr-core started there (its argv) says it's
/// open, so it's never untied, and no second agent starts.
#[tokio::test]
async fn a_terminal_just_started_with_nothing_in_front_yet_has_it_open() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    herdr.front_unseen();
    let t = resume_in_terminal(
        None,
        w.to_str().unwrap().into(),
        SID.into(),
        None,
        Some("claude".into()),
    )
    .await
    .unwrap();
    assert!(screen_says(&herdr, &t, "resumed").await.contains(SID));
    let before = record_of(&t).await;
    assert_eq!(
        (&before["foreground"], &before["labels"][CONVERSATION_LABEL]),
        (&Value::Null, &Value::from(SID)),
        "nothing in front yet"
    );
    shown_in_sidebar(&resume_sid(None, &w).await, "this computer", "");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    shown_in_sidebar(
        &take_over_of(None, &outside, "claude", SID, &w).await,
        "this computer",
        "so it was left running there",
    );
    assert!(outside.running());
    assert_eq!(record_of(&t).await["foreground"], Value::Null, "still");
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
    nothing_ended(&herdr);
    assert_eq!(starts(&herdr).len(), 1, "no second agent");
    herdr.front_seen();
    seen_in_front(&t).await;
    assert_eq!(agents_on(&home, SID).await, (vec![], vec![t]));
}

/// A shell Sheepy left, in the moments after its agent was lost, before
/// herdr-core has looked at it (terminals.rs:375): nothing says it's at its
/// prompt yet, so it's neither open nor untied; the conversation goes on,
/// and a later move unties it once it's seen.
#[tokio::test]
async fn a_shell_not_seen_yet_is_left_tied_until_it_is() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let (t, pid) = resume_in_terminal_of(&herdr, None, &w).await;
    herdr.front_unseen();
    let killed = fake::command("kill")
        .args(["-KILL", &pid.to_string()])
        .status()
        .unwrap();
    assert!(killed.success());
    let shell = record_until(&t, |r| r["argv"] == serde_json::json!(["sh"])).await;
    assert_eq!(shell["foreground"], Value::Null, "not seen yet");
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t2"));
    left_running(&t, &shell, shell["labels"].clone()).await;
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
    herdr.front_seen();
    seen_in_front(&t).await;
    // The chat closed, the conversation resumed again: the shell is seen
    // at its prompt now, so it's untied, and still left running.
    assert_eq!(close_session("t2".into()).await, Ok(()));
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t3"));
    left_running(&t, &shell, untied(&shell["labels"])).await;
    let ended: Vec<_> = herdr
        .calls()
        .into_iter()
        .filter(|c| matches!(c[0].as_str(), "keep" | "kill" | "rm") && c[1] != "t2")
        .collect();
    assert_eq!(ended, Vec::<Vec<String>>::new(), "only the chat closed");
}

/// An unlabelled terminal herdr-core started resuming the conversation,
/// with an agent in front that doesn't say which conversation it has (its
/// argv in front is `claude` alone): what herdr-core started there says
/// it's this one's, so nothing else starts beside it.
#[tokio::test]
async fn an_agent_started_resuming_it_has_it_open_whatever_it_shows_in_front() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let (t, pid) = claude_in_a_terminal(&home).await;
    herdr.in_front(&t, u32::try_from(pid).unwrap(), &["claude"]);
    assert_eq!(
        record_of(&t).await["foreground"]["argv"],
        serde_json::json!(["claude"])
    );
    shown_in_sidebar(
        &resume_sid(None, &home.join("w")).await,
        "this computer",
        "",
    );
    assert_eq!(starts(&herdr).len(), 1, "no second agent");
}

/// A chat restarted whose agent won't start in the chat, beside a shell
/// Sheepy left on the conversation that can't be untied (its machine
/// dropped): the chat ended there, and nothing else was started, with one
/// way on that works.
#[tokio::test]
async fn a_restart_whose_fallback_cant_untie_a_leftover_says_what_to_do() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (t, shell) = a_shell_left(&herdr, Some("vps"), &w).await;
    let (old, key) = start_helper(
        Some("vps"),
        w.to_str().unwrap(),
        None,
        Agent::Claude,
        SID,
        None,
        Start::Resume,
        None,
        &RunsWith::default(),
    )
    .await
    .unwrap();
    ready(&mut timing::Clock::new(), Some("vps"), &key, &old)
        .await
        .unwrap();
    std::fs::write(m.join("agent-does"), "quit").unwrap();
    herdr.drop_on("label", 0);
    let new = agent_restart(
        old.clone(),
        key,
        "claude".into(),
        SID.into(),
        w.to_str().unwrap().into(),
        Some("API work".into()),
        None,
    )
    .await;
    assert_eq!(
        gave_up(),
        ["the chat stopped as it started: Invalid API key · Please run /login"]
    );
    assert_eq!(
        new,
        Err("It ended there. vps/t1 is a terminal of Sheepy's on this conversation that only a shell runs now, and Sheepy couldn't untie it from the conversation (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so nothing else was started: resume it from Archived (⌘⇧F) once vps answers.".into())
    );
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 3, "t1's, the chat's, its restart's: {runs:?}");
    herdr.reconnect();
    left_running(&t, &shell, shell["labels"].clone()).await;
    std::fs::remove_file(m.join("agent-does")).unwrap();
    assert_eq!(resume_sid(Some("vps"), &w).await.as_deref(), Ok("vps/t4"));
    left_running(&t, &shell, untied(&shell["labels"])).await;
    let runs = starts(&herdr);
    assert_eq!(agents_on(&m, SID).await, (vec![key_of(&runs[3])], vec![]));
}

/// Claude Code the person started again in the shell of a terminal Sheepy
/// left, beside a job of theirs: the terminal's own program is that shell
/// (kept.rs:116-123), so ending the terminal, as a restart or "Back to
/// Sheepy's chat" would, ends the shell and its jobs with the agent
/// (runtime.rs:484-522). Neither ends, keeps off or removes anything, nor
/// starts anything: the person reads how to quit it there. Once they have,
/// the shell is at its prompt, and resuming it unties the shell and goes
/// on, the job still running.
#[tokio::test]
async fn an_agent_in_a_shell_sheepy_left_is_quit_there_first() {
    for restart in [true, false] {
        let home = Home::new();
        agents_in(&home);
        // Its Claude Code is the new home's.
        forget_program(None, Agent::Claude);
        let herdr = Herdr::with_terminals("");
        let w = home.join("w");
        let (t, shell) = a_shell_left(&herdr, None, &w).await;
        let mut job = fake::command("sleep").arg("30").spawn().unwrap();
        let mut agent = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
        let pid = u32::try_from(agent.pid()).unwrap();
        herdr.in_front(&t, pid, &["claude", "--resume", SID]);
        let r = match restart {
            true => {
                let log = home.join(format!(".claude/projects/-w/{SID}.jsonl"));
                restart_timed(
                    &mut timing::Clock::new(),
                    t.clone(),
                    log.to_str().unwrap().into(),
                    None,
                    None,
                )
                .await
            }
            false => {
                agent_from_terminal(
                    t.clone(),
                    agent.pid(),
                    "claude".into(),
                    SID.into(),
                    w.to_str().unwrap().into(),
                    None,
                    None,
                )
                .await
            }
        };
        assert_eq!(
            r,
            Err("Claude Code runs in a shell in its terminal: quit it there (/exit), then resume it from Archived (⌘⇧F).".into()),
            "restart: {restart}"
        );
        nothing_ended(&herdr);
        left_running(&t, &shell, shell["labels"].clone()).await;
        assert!(agent.running() && alive(job.id().into()));
        assert_eq!(starts(&herdr).len(), 1, "nothing else started");
        // The person quits it there: the shell is at its prompt again.
        drop(agent);
        herdr.out_of_front(&t);
        assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t2"));
        left_running(&t, &shell, untied(&shell["labels"])).await;
        assert_eq!(labels_asked(&herdr), [untying(&t)]);
        nothing_ended(&herdr);
        assert!(alive(job.id().into()), "the job runs");
        let runs = starts(&herdr);
        assert_eq!(
            agents_on(&home, SID).await,
            (vec![key_of(&runs[1])], vec![])
        );
        let _ = job.kill();
        let _ = job.wait();
    }
}

/// The person's own terminal, whose program isn't the agent (a program
/// that started it, say): a restart or "Back to Sheepy's chat" would end
/// that program with it, so neither ends or starts anything, and the
/// person reads how to quit it there.
#[tokio::test]
async fn an_agent_under_a_program_of_the_persons_is_left_running() {
    for restart in [true, false] {
        let home = Home::new();
        agents_in(&home);
        // Its Claude Code is the new home's.
        forget_program(None, Agent::Claude);
        let herdr = Herdr::with_terminals("");
        let out = hc::run(&["run", "--bg", "--json", "--keep", "--", "sleep", "30"])
            .await
            .unwrap();
        assert!(out.ok(), "{}", out.stderr);
        let program = seen_in_front("t1").await;
        let mut agent = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
        let pid = u32::try_from(agent.pid()).unwrap();
        herdr.in_front("t1", pid, &["claude", "--resume", SID]);
        let r = match restart {
            true => {
                let log = home.join(format!(".claude/projects/-w/{SID}.jsonl"));
                restart_timed(
                    &mut timing::Clock::new(),
                    "t1".into(),
                    log.to_str().unwrap().into(),
                    None,
                    None,
                )
                .await
            }
            false => {
                agent_from_terminal(
                    "t1".into(),
                    agent.pid(),
                    "claude".into(),
                    SID.into(),
                    home.join("w").to_str().unwrap().into(),
                    None,
                    None,
                )
                .await
            }
        };
        assert_eq!(
            r,
            Err("Claude Code runs under sleep in its terminal: quit it there (/exit), then resume it from Archived (⌘⇧F).".into()),
            "restart: {restart}"
        );
        nothing_ended(&herdr);
        assert!(alive(program) && agent.running(), "restart: {restart}");
        assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    }
}

/// A copy of the conversation that nothing of Sheepy's shows, which a
/// terminal's front can't tell: stopped (suspended, ^Z) under the shell
/// Sheepy left, which is at its prompt, or running anywhere else on the
/// machine. A resume of it starts nothing, and leaves the shell tied, as
/// it is; once that copy is quit, it goes on. Another account's copy
/// doesn't count: it can't write this one's logs. The machine runs just
/// the processes listed (`fake::processes`).
#[tokio::test]
async fn a_copy_nothing_shows_stops_a_resume() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let (t, shell) = a_shell_left(&herdr, None, &w).await;
    let me = fake::my_uid();
    let theirs = copy(&home, me + 1, 4100, 1);
    let stopped = copy(&home, me, 4200, shell["pid"].as_u64().unwrap());
    fake::processes(&home, &[stopped.as_process(), theirs.as_process()]);
    assert_eq!(
        resume_sid(None, &w).await,
        Err("Another copy of it runs on this computer already, outside Sheepy, so nothing was started: quit that copy, then resume it again.".into())
    );
    assert_eq!(starts(&herdr).len(), 1, "nothing else started");
    assert_eq!(labels_asked(&herdr), Vec::<Vec<String>>::new());
    left_running(&t, &shell, shell["labels"].clone()).await;
    // That copy quit.
    fake::processes(&home, &[theirs.as_process()]);
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t2"));
    left_running(&t, &shell, untied(&shell["labels"])).await;
}

/// A wrapper whose command line still names the conversation once its
/// agent quit isn't a copy (pr-79-round6.md, defect 2): a tmux server
/// started as `tmux new 'claude --resume SID'`, keeping the person's other
/// windows, and a `bash -c 'claude --resume SID; bash'`. A resume goes on,
/// and asks nobody to quit them.
#[tokio::test]
async fn a_wrapper_that_names_the_conversation_isnt_a_copy() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let me = fake::my_uid();
    let claude = home.join("bin/claude").display().to_string();
    let tmux = format!("tmux new {claude} --resume {SID}");
    let bash = format!("bash -c {claude} --resume {SID}; bash");
    fake::processes(
        &home,
        &[
            fake::Process::new(me, 4100, 1, &tmux),
            fake::Process::new(me, 4200, 1, &bash),
        ],
    );
    assert_eq!(resume_sid(None, &home.join("w")).await.as_deref(), Ok("t1"));
    assert_eq!(starts(&herdr).len(), 1);
}

/// A Linux machine whose `ps` can't do what Sheepy once asked of it
/// (BusyBox's has no `-w` or `-p`), or that has none (a slim image): the
/// look for copies and the stop read /proc, so a restart starts the agent
/// again and never leaves the conversation with nothing (probe R6-P2), and
/// a take-over ends the copy it takes over and goes on.
#[tokio::test]
async fn a_linux_machine_without_a_full_ps_still_moves() {
    let home = Home::new();
    agents_in(&home);
    let _herdr = Herdr::with_terminals("");
    let ps = home.join(".harness/bin/ps");
    let harness_ps = std::fs::read_to_string(&ps).unwrap();
    let busybox = "#!/bin/sh\nfor a in \"$@\"; do case $a in -w*|-p|-e) \
                   echo \"ps: unrecognized option: ${a#-}\" >&2; exit 1 ;; esac; done\n\
                   echo 'ps: no such listing here' >&2; exit 1\n";

    let (t, _) = claude_in_a_terminal(&home).await;
    let log = home.join(format!(".claude/projects/-w/{SID}.jsonl"));
    fake::write_program(&ps, busybox);
    let restarted = restart_timed(
        &mut timing::Clock::new(),
        t.clone(),
        log.to_str().unwrap().into(),
        None,
        None,
    )
    .await;
    assert_eq!(restarted.as_deref(), Ok("t2"));
    fake::write_program(&ps, &harness_ps);
    assert_eq!(
        agents_on(&home, SID).await,
        (vec![], vec!["t2".to_string()]),
        "the restarted agent runs"
    );
}

/// A take-over on a Linux machine with no `ps` at all: the stop reads
/// /proc, so the copy taken over ends and it goes on (pr-79-round6.md, take
/// note: STOP read a ps that can't run as "already gone").
#[tokio::test]
async fn a_take_over_on_a_linux_machine_without_ps_ends_its_copy() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    fake::write_program(&home.join(".harness/bin/ps"), NO_PS);
    let r = take_over_of(None, &outside, "claude", SID, &home.join("w")).await;
    assert_eq!(r.as_deref(), Ok("t1"));
    assert!(!outside.running(), "taken over");
    assert_eq!(starts(&herdr).len(), 1);
}

/// A slim image's `ps`: there is none.
const NO_PS: &str = "#!/bin/sh\necho 'sh: 1: ps: not found' >&2\nexit 127\n";

/// A process in a test machine's list (`fake::processes`): Claude Code in
/// `home`'s bin, resuming SID.
struct Copy {
    uid: u32,
    pid: u64,
    ppid: u64,
    args: String,
}

impl Copy {
    fn as_process(&self) -> fake::Process<'_> {
        fake::Process::new(self.uid, self.pid, self.ppid, &self.args)
    }
}

/// A copy of SID on `home`'s machine, run by account `uid` as `pid`, a
/// child of `ppid`.
fn copy(home: &Path, uid: u32, pid: u64, ppid: u64) -> Copy {
    let args = format!("{} --resume {SID}", home.join("bin/claude").display());
    Copy {
        uid,
        pid,
        ppid,
        args,
    }
}

/// Claude Code's record of a session it runs (~/.claude/sessions/<pid>.json,
/// as discovery reads it, agents.py) counts while Claude Code runs as its
/// pid, though its command line doesn't say which conversation (`claude
/// -c`), and is the process that wrote it (its `procStart`, where Linux
/// tells). One left by a process that ended doesn't, nor one whose pid
/// another Claude Code has since.
#[tokio::test]
async fn a_record_of_a_running_session_stops_a_resume() {
    let home = Home::new();
    agents_in(&home);
    let _herdr = Herdr::with_terminals("");
    home.write(
        ".claude/sessions/4300.json",
        &format!(r#"{{"pid":4300,"sessionId":"{SID}","cwd":"/w","procStart":"77"}}"#),
    );
    let args = format!("{} -c", home.join("bin/claude").display());
    let mut running = fake::Process::new(fake::my_uid(), 4300, 1, &args);
    running.start = 77;
    fake::processes(&home, &[running]);
    let w = home.join("w");
    let refused = "Another copy of it runs on this computer already, outside Sheepy, so nothing was started: quit that copy, then resume it again.";
    assert_eq!(resume_sid(None, &w).await, Err(refused.into()));
    // On macOS, where its start isn't read, it counts the same.
    fake::runs_on(&home, "Darwin");
    assert_eq!(resume_sid(None, &w).await, Err(refused.into()));
    fake::runs_on(&home, "Linux");
    // Its pid used again, by another Claude Code that started later.
    fake::processes(&home, &[fake::Process::new(fake::my_uid(), 4300, 1, &args)]);
    assert_eq!(resume_sid(None, &w).await.as_deref(), Ok("t1"));
}

/// A Claude Code record whose process ended (its record left, as after a
/// SIGKILL) stops nothing.
#[tokio::test]
async fn a_record_left_by_a_process_that_ended_stops_nothing() {
    let home = Home::new();
    agents_in(&home);
    let _herdr = Herdr::with_terminals("");
    home.write(
        ".claude/sessions/4300.json",
        &format!(r#"{{"pid":4300,"sessionId":"{SID}"}}"#),
    );
    let args = format!("{} -c", home.join("bin/claude").display());
    let mut ended = fake::Process::new(fake::my_uid(), 4300, 1, &args);
    ended.zombie = true;
    fake::processes(&home, &[ended]);
    assert_eq!(resume_sid(None, &home.join("w")).await.as_deref(), Ok("t1"));
}

/// A take-over of a pid the window saw, now another program's whose
/// command line merely says "claude" (an editor on a file in ~/.claude):
/// nothing is ended or started (pr-79-round7.md, defect 2).
#[tokio::test]
async fn a_take_over_of_a_pid_another_program_has_now_ends_nothing() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let notes = home.join(".claude/notes.md");
    let mut editor = fake::command("sh")
        .args(["-c", "sleep 30", "editor"])
        .arg(&notes)
        .spawn()
        .unwrap();
    let pid = u64::from(editor.id());
    list_running(
        &home,
        pid,
        &format!("sh -c sleep editor {}", notes.display()),
        &[],
    );
    let r = take_over_timed(
        &mut timing::Clock::new(),
        None,
        pid,
        "claude".into(),
        SID.into(),
        home.join("w").to_str().unwrap().into(),
        None,
    )
    .await;
    assert_eq!(
        r,
        Err(
            "Sheepy can't confirm that the copy on this computer still runs it, so it was \
             left running there: quit it where it runs, then resume it from Archived (⌘⇧F)."
                .into()
        )
    );
    assert!(editor.try_wait().unwrap().is_none(), "left running");
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new());
    let _ = editor.kill();
    let _ = editor.wait();
}

/// A Codex that hasn't the conversation's log open isn't confirmed to run
/// it, whatever its command line names: /new inside it goes on with
/// another (pr-79-round8.md, defect 1). Nothing is ended or started, and
/// the person reads how to go on.
#[tokio::test]
async fn a_take_over_of_a_codex_without_its_log_open_ends_nothing() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/codex"), &["resume", TID]);
    let r = take_over_of(None, &outside, "codex", TID, &home.join("w")).await;
    assert_eq!(
        r,
        Err(
            "Sheepy can't confirm that the copy on this computer still runs it, so it was \
             left running there: quit it where it runs, then resume it from Archived (⌘⇧F)."
                .into()
        )
    );
    assert!(outside.running(), "left running");
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new());
}

/// Codex's shared background server, of this account, with conversation
/// `id` loaded (its writer lock open), as Codex starts it
/// (app-server-daemon/src/backend/pid.rs:401-413 at rust-v0.179.0): only
/// listed, as Sheepy never ends it.
fn shared_server_with(home: &Path, id: &str) {
    let lock = lock_of(home, id);
    let open = [lock.to_str().unwrap()];
    let codex = format!(
        "{} app-server --listen unix:// --analytics-default-enabled",
        home.join("bin/codex").display()
    );
    let mut server = fake::Process::new(fake::my_uid(), 4900, 1, &codex);
    server.open = &open;
    fake::add_process(home, &server);
}

/// A Codex in its terminal whose conversation Codex's shared background
/// server runs (Codex's default: the terminal's `codex` only shows it)
/// isn't ended, nor is the server; the person reads why, and what works
/// (pr-79-round9.md, defect 1).
#[tokio::test]
async fn a_take_over_of_a_codex_its_shared_server_runs_ends_nothing() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut outside = Outside::start(&home, &home.join("bin/codex"), &["resume", TID]);
    shared_server_with(&home, TID);
    let r = take_over_of(None, &outside, "codex", TID, &home.join("w")).await;
    assert_eq!(
        r,
        Err(
            "It runs in Codex's shared background server on this computer, which runs all of \
             Codex's conversations there, so Sheepy can't end just this one, and it was left \
             running there: quit it in its terminal (/quit), wait until about a minute after its answer finishes, and a minute at least after it's quit, then resume \
             it from Archived (⌘⇧F)."
                .to_string()
        )
    );
    assert!(outside.running(), "left running");
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new());
}

/// A Codex that runs another conversation besides this one (/new or
/// /resume Y in it, this one still loaded) isn't ended for it: that would
/// end the other (pr-79-round9.md, defect 2). One that runs only this
/// conversation's sub-agents besides is taken over.
#[tokio::test]
async fn a_take_over_of_a_codex_that_runs_another_conversation_too_ends_nothing() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let other = "019b0000-0000-7000-8000-00000000000b";
    let (own_lock, own_log) = (lock_of(&home, TID), rollout_of(&home, TID));
    let (other_lock, other_log) = (lock_of(&home, other), rollout_of(&home, other));
    std::fs::write(&other_log, "{\"type\":\"session_meta\",\"payload\":{}}\n").unwrap();
    let open = [&own_lock, &own_log, &other_lock, &other_log].map(|p| p.to_str().unwrap());
    let codex = home.join("bin/codex");
    let mut outside = Outside::holding(&home, &codex, &["resume", TID], &open);
    let r = take_over_of(None, &outside, "codex", TID, &home.join("w")).await;
    assert_eq!(
        r,
        Err(
            "The copy on this computer runs other Codex conversations besides this one \
             (after /new or /resume in it), so Sheepy can't end just this one, and it was left \
             running there: quit it where it runs, then resume it from Archived (⌘⇧F)."
                .into()
        )
    );
    assert!(outside.running(), "left running");
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new());
    drop(outside);
    // The other its sub-agent.
    let spawned = format!(
        "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{other}\",\"parent_thread_id\":\"{TID}\"}}}}\n"
    );
    std::fs::write(&other_log, spawned).unwrap();
    let mut outside = Outside::holding(&home, &codex, &["resume", TID], &open);
    let r = take_over_of(None, &outside, "codex", TID, &home.join("w")).await;
    assert!(r.is_ok(), "{r:?}");
    assert!(!outside.running(), "taken over");
}

/// Taking over one copy of the conversation while another copy runs: the
/// one taken over and the processes it runs under or runs don't count,
/// the other does, so nothing is ended or started.
#[tokio::test]
async fn a_take_over_beside_another_copy_ends_nothing() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let mut first = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    // Each is listed on the machine as it starts (`list_running`).
    let mut second = Outside::start(&home, &home.join("bin/claude"), &["--resume", SID]);
    let r = take_over_of(None, &first, "claude", SID, &home.join("w")).await;
    assert_eq!(
        r,
        Err("Another copy of it runs on this computer already, outside Sheepy, so it was left running there: quit that copy, then take it over again.".into())
    );
    assert!(first.running() && second.running(), "both left running");
    assert_eq!(starts(&herdr), Vec::<Vec<String>>::new());
    // Ended, and no longer listed.
    drop(second);
    assert_eq!(
        take_over_of(None, &first, "claude", SID, &home.join("w"))
            .await
            .as_deref(),
        Ok("t1")
    );
    assert!(!first.running(), "taken over");
}

/// SID in a terminal of Sheepy's on `machine`, in `w`, started as Sheepy
/// starts one (labelled with it), then its agent lost: another shell left
/// on it, beside any there already. Its address and record.
async fn another_shell_left(home: &Path, machine: Option<&str>) -> (String, Value) {
    let claude = home.join("bin/claude");
    let label = format!("{CONVERSATION_LABEL}={SID}");
    let mut run = vec!["run", "--bg", "--json", "--keep", "--label", &label];
    if let Some(m) = machine {
        run.extend(["--on", m]);
    }
    run.extend(["--", claude.to_str().unwrap(), "--resume", SID]);
    let out = hc::run(&run).await.unwrap();
    assert!(out.ok(), "{}", out.stderr);
    let address = serde_json::from_str::<Value>(&out.stdout).unwrap()["address"]
        .as_str()
        .unwrap()
        .to_string();
    let pid = seen_in_front(&address).await;
    let shell = lose_the_agent_of(&address, pid).await;
    (address, shell)
}

/// Two shells Sheepy left on the conversation: each is untied, in the
/// list's order whichever's record came first (t1's comes last here). When
/// the second can't be (its machine dropped), the first stays untied, the
/// second tied, and the person reads which, and what to do; doing it works.
#[tokio::test]
async fn two_shells_left_are_each_untied_in_order() {
    let _home = Home::new();
    let herdr = Herdr::with_terminals("");
    let m = herdr.home();
    agents_in(&m);
    let w = m.join("w");
    let (t1, shell1) = a_shell_left(&herdr, Some("vps"), &w).await;
    let (t2, shell2) = another_shell_left(&m, Some("vps")).await;
    assert_eq!((t1.as_str(), t2.as_str()), ("vps/t1", "vps/t2"));
    herdr.slow_get("vps/t1");
    herdr.drop_on("label", 1);
    assert_eq!(
        resume_sid(Some("vps"), &w).await,
        Err("vps/t2 is a terminal of Sheepy's on this conversation that only a shell runs now, and Sheepy couldn't untie it from the conversation (vps is unreachable: cannot reach vps: ssh: connect to host vps port 22: Connection refused), so nothing was started: resume it again once vps answers.".into())
    );
    assert_eq!(labels_asked(&herdr), [untying("vps/t1"), untying("vps/t2")]);
    herdr.reconnect();
    left_running(&t1, &shell1, untied(&shell1["labels"])).await;
    left_running(&t2, &shell2, shell2["labels"].clone()).await;
    assert_eq!(starts(&herdr).len(), 2, "nothing else started");
    assert_eq!(resume_sid(Some("vps"), &w).await.as_deref(), Ok("vps/t3"));
    left_running(&t2, &shell2, untied(&shell2["labels"])).await;
    assert_eq!(
        labels_asked(&herdr),
        [untying("vps/t1"), untying("vps/t2"), untying("vps/t2")],
        "only the one still tied, the second time"
    );
    nothing_ended(&herdr);
}

/// Restart (of a terminal session) and "Back to Sheepy's chat" of the same
/// conversation at once, in either order: one goes on, the other is
/// refused, so one agent runs it.
async fn restart_beside_back_to_the_chat(restart_first: bool) {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let (t, pid) = claude_in_a_terminal(&home).await;
    let w = home.join("w").to_str().unwrap().to_string();
    let log = home.join(format!(".claude/projects/-w/{SID}.jsonl"));
    let mut clock = timing::Clock::new();
    let restart = restart_timed(
        &mut clock,
        t.clone(),
        log.to_str().unwrap().into(),
        None,
        None,
    );
    let back = agent_from_terminal(t.clone(), pid, "claude".into(), SID.into(), w, None, None);
    let (restarted, moved) = if restart_first {
        tokio::join!(restart, back)
    } else {
        let (moved, restarted) = tokio::join!(back, restart);
        (restarted, moved)
    };
    let refused = Err("Sheepy is already continuing this conversation".to_string());
    let (winner, loser) = if restart_first {
        (restarted, moved)
    } else {
        (moved, restarted)
    };
    assert_eq!(
        winner.as_deref(),
        Ok("t2"),
        "restart first: {restart_first}"
    );
    assert_eq!(loser, refused, "restart first: {restart_first}");
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 2, "its terminal, then one start: {runs:?}");
    let expected = if restart_first {
        (vec![], vec!["t2".to_string()])
    } else {
        (vec![key_of(&runs[1])], vec![])
    };
    assert_eq!(agents_on(&home, SID).await, expected);
}

#[tokio::test]
async fn a_restart_then_back_to_the_chat_runs_one_agent() {
    restart_beside_back_to_the_chat(true).await;
}

#[tokio::test]
async fn back_to_the_chat_then_a_restart_runs_one_agent() {
    restart_beside_back_to_the_chat(false).await;
}

/// Two resumes of one conversation at once (a reopen after a restart and a
/// click, two windows): one goes on, the other is refused.
#[tokio::test]
async fn two_resumes_at_once_start_one_session() {
    let home = Home::new();
    agents_in(&home);
    let herdr = Herdr::with_terminals("");
    let w = home.join("w");
    let resume = || {
        let w = w.to_str().unwrap().to_string();
        async move {
            resume_timed(
                &mut timing::Clock::new(),
                None,
                w,
                SID.into(),
                None,
                Some("claude".into()),
            )
            .await
        }
    };
    let (a, b) = tokio::join!(resume(), resume());
    let mut got = [a, b];
    got.sort();
    assert_eq!(
        got,
        [
            Ok("t1".to_string()),
            Err("Sheepy is already continuing this conversation".to_string())
        ]
    );
    let runs = starts(&herdr);
    assert_eq!(runs.len(), 1, "one start: {runs:?}");
    assert_eq!(agents_on(&home, SID).await.0, [key_of(&runs[0])]);
}
