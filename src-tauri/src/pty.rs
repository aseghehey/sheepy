//! A session's own terminal screen in the window: `hc attach <address>` in a
//! pseudo-terminal here, its output sent to the window's terminal view
//! (xterm.js) as "pty" events, what's typed there written back. Closing the
//! view only detaches: the session goes on in its herdr-core terminal.
//!
//! Each view's attach is logged as it starts and as it ends: how it ended
//! (its exit code, or the signal that ended it), how long it ran, and
//! herdr-core's last note. herdr-core's attach writes its errors and its
//! own notes ("[lost the core; it keeps t7 running: hc attach t7]",
//! "[detached from t7]") on the terminal: its stderr and its stdout are the
//! one pseudo-terminal. Only those notes are kept (`core_note`), never
//! another line of the agent's screen. An end the window didn't ask for is
//! told to it with them (`{ id, exit, code, signal, said }`): the window
//! then asks herdr-core whether the terminal still runs, and attaches again
//! (TerminalView.tsx, src/lib/attach.js).
//!
//! Ctrl+\ is attach's key to detach. In a view it's never sent: leaving the
//! view (Chat, another session) is how a person detaches there, and a view
//! detached by a key would only show a terminal that's still running as
//! ended. The program behind it never gets the key anyway: attach takes it.
//!
//! The same pseudo-terminals carry the bottom panel's shells (shell_open): the
//! person's own login shell here, or ssh to a machine herdr-core reaches, for
//! things an agent can't do itself (signing in with a PIN and a security key).

use crate::hc;
use base64::Engine as _;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Runtime, State};

pub struct Pty {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    /// Its program, shared with its reader, which learns how it ended
    /// (`ended`) once it has shown everything. Ending it and learning how it
    /// ended are each done holding it, so a pid is signalled only while it
    /// is still this program's (`end`).
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    /// The terminal a view attaches to; None for a shell.
    attach: Option<String>,
    /// Set once Sheepy ends it (the window closed it, or opened another
    /// under its id): its end is Sheepy's own then.
    closed: Arc<AtomicBool>,
}

impl Pty {
    /// Ends its program, its end Sheepy's own: SIGHUP, then SIGKILL if it's
    /// still there about 250 ms later (portable-pty's `Child::kill`), so a
    /// program that ignores SIGHUP ends too. Nothing is sent once its end
    /// has been seen: its pid is free by then and may be another
    /// program's. Whether it sent anything.
    fn end(&mut self) -> bool {
        self.closed.store(true, Ordering::SeqCst);
        let mut child = self.child.lock().unwrap();
        if matches!(child.try_wait(), Ok(Some(_))) {
            return false;
        }
        let _ = child.kill();
        true
    }
}

/// How often a reader whose program has closed its side of the terminal
/// looks for its end (portable-pty's own `kill` looks as often). Looking,
/// not waiting, leaves the program free to be ended meanwhile (`end`).
const END_LOOK: std::time::Duration = std::time::Duration::from_millis(50);

/// How `child` ended, once it has: looked for every `END_LOOK`, holding it
/// only to look.
fn ended(child: &Mutex<Box<dyn Child + Send + Sync>>) -> std::io::Result<portable_pty::ExitStatus> {
    loop {
        if let Some(status) = child.lock().unwrap().try_wait()? {
            return Ok(status);
        }
        std::thread::sleep(END_LOOK);
    }
}

/// Attach's key to detach (ctrl+\\), never typed into a view.
const DETACH_KEY: char = '\x1c';

/// A program to run in a pseudo-terminal here, with the environment Sheepy
/// has. In tests, with only the fake home's (`hc::fake::machine_env`), as
/// `hc::local_command` does.
#[allow(clippy::disallowed_methods)] // The one place a terminal's program is made.
fn terminal_command(program: impl AsRef<std::ffi::OsStr>) -> CommandBuilder {
    #[cfg_attr(not(test), allow(unused_mut))]
    let mut cmd = CommandBuilder::new(program);
    #[cfg(test)]
    {
        cmd.env_clear();
        for (k, v) in hc::fake::machine_env(&hc::fake::home()) {
            cmd.env(k, v);
        }
    }
    cmd
}

/// The open terminal views, by the window's id for each.
#[derive(Default)]
pub struct Ptys(pub Mutex<HashMap<String, Pty>>);

/// A terminal's address as herdr-core gives them (`t7`, `devhost/t7`).
pub fn valid_address(a: &str) -> bool {
    !a.is_empty()
        && a.len() <= 80
        && !a.starts_with('-')
        && a.chars()
            .all(|c| c.is_ascii_alphanumeric() || "/_-.".contains(c))
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.clamp(2, 500),
        cols: cols.clamp(10, 1000),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Opens a view of `address`'s screen, `cols` by `rows`, as `id`.
#[tauri::command]
pub fn terminal_open<R: Runtime>(
    app: AppHandle<R>,
    ptys: State<'_, Ptys>,
    id: String,
    address: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let cmd = attach_command(&address)?;
    log::info!("view {id}: attaching to {address}");
    start(
        to_window(app),
        &ptys,
        id,
        cmd,
        Some(address.clone()),
        cols,
        rows,
    )
    .map_err(|e| format!("can't attach to {address}: {e}"))
}

/// `hc attach <address>`, for a view of that terminal's screen.
fn attach_command(address: &str) -> Result<CommandBuilder, String> {
    if !valid_address(address) {
        return Err(format!("not a terminal: {address}"));
    }
    let mut cmd = terminal_command(hc::bin());
    cmd.args(["attach", address]);
    cmd.env("TERM", "xterm-256color");
    Ok(cmd)
}

/// Opens a shell in the bottom panel as `id`, `cols` by `rows`: on this
/// computer (`machine` None) the login shell, in `cwd` when that's a folder
/// here; on another machine `ssh -t` to it, by the ssh target herdr-core keeps
/// for it (the window names the machine, never the target), then `cd` to
/// `cwd` there.
#[tauri::command]
pub async fn shell_open<R: Runtime>(
    app: AppHandle<R>,
    ptys: State<'_, Ptys>,
    id: String,
    machine: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let cmd = shell_command(machine.as_deref(), cwd).await?;
    let at = machine.as_deref().unwrap_or("this computer");
    start(to_window(app), &ptys, id, cmd, None, cols, rows)
        .map_err(|e| format!("can't open a shell on {at}: {e}"))
}

/// What shell_open runs: the login shell here, or ssh to `machine`.
async fn shell_command(
    machine: Option<&str>,
    cwd: Option<String>,
) -> Result<CommandBuilder, String> {
    let cwd = cwd.filter(|c| valid_cwd(c));
    let mut cmd = match machine {
        None => login_shell(std::env::var("SHELL").ok(), hc::home(), cwd.as_deref()),
        Some(name) => {
            let out = hc::run(&["machine", "ls", "--json"]).await?;
            let list: serde_json::Value = serde_json::from_str(out.stdout.trim())
                .map_err(|_| format!("can't list the machines: {}", out.stderr.trim()))?;
            let target = target_of(&list, name).ok_or(format!("no ssh target for {name}"))?;
            let mut cmd = terminal_command("ssh");
            cmd.args(ssh_args(&target, cwd.as_deref()));
            cmd
        }
    };
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    Ok(cmd)
}

/// The person's login shell (`shell`, their $SHELL, when it's a path; else
/// zsh, macOS's own), in `cwd` when that's a folder here, else in `home`.
fn login_shell(
    shell: Option<String>,
    home: Option<std::path::PathBuf>,
    cwd: Option<&str>,
) -> CommandBuilder {
    let shell = shell
        .filter(|s| s.starts_with('/'))
        .unwrap_or_else(|| "/bin/zsh".into());
    let mut cmd = terminal_command(shell);
    cmd.arg("-l");
    if let Some(dir) = cwd
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
        .or(home)
    {
        cmd.cwd(dir);
    }
    cmd
}

/// Sends a view's events to the window, as "pty".
fn to_window<R: Runtime>(app: AppHandle<R>) -> impl Fn(serde_json::Value) + Send + 'static {
    move |event| {
        let _ = app.emit("pty", event);
    }
}

/// Runs `cmd` in a new pseudo-terminal kept as `id` (replacing one there),
/// its output given to `emit` ({ id, data }, base64) until it ends ({ id,
/// exit, code, signal, said, closed }: its exit code, the signal that ended
/// it or null, herdr-core's last note (`core_note`), and whether Sheepy
/// ended it). `attach`: the
/// terminal a view attaches to, whose end is logged.
fn start(
    emit: impl Fn(serde_json::Value) + Send + 'static,
    ptys: &Ptys,
    id: String,
    cmd: CommandBuilder,
    attach: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let pair = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let pid = child.process_id();
    let child = Arc::new(Mutex::new(child));
    let closed = Arc::new(AtomicBool::new(false));
    let (tid, ended_by_sheepy, what, own) =
        (id.clone(), closed.clone(), attach.clone(), child.clone());
    std::thread::spawn(move || {
        let began = std::time::Instant::now();
        let mut bytes = 0usize;
        let tail = pump(&mut reader, |data| {
            bytes += data.len();
            let data = base64::engine::general_purpose::STANDARD.encode(data);
            emit(json!({ "id": tid, "data": data }));
        });
        let status = ended(&own);
        let closed = ended_by_sheepy.load(Ordering::SeqCst);
        let said = if what.is_some() {
            core_note(&tail)
        } else {
            String::new()
        };
        if let Some(address) = &what {
            let how = status
                .as_ref()
                .map(ToString::to_string)
                .unwrap_or_else(|e| format!("not known: {e}"));
            let secs = began.elapsed().as_secs_f64();
            if closed {
                log::info!("view {tid}: detached from {address} (closed), after {secs:.1} s");
            } else {
                log::warn!(
                    "view {tid}: its attach to {address} (pid {}) ended by itself: {how}, after {secs:.1} s and {bytes} bytes; it said: {}",
                    pid.map_or("?".into(), |p| p.to_string()),
                    if said.is_empty() { "nothing" } else { &said }
                );
            }
        }
        let (code, signal) = match &status {
            Ok(s) => (json!(s.exit_code()), signal_of(s)),
            Err(_) => (serde_json::Value::Null, serde_json::Value::Null),
        };
        emit(
            json!({ "id": tid, "exit": true, "code": code, "signal": signal, "said": said, "closed": closed }),
        );
    });
    let old = ptys.0.lock().unwrap().remove(&id);
    if let Some(mut old) = old {
        old.end();
    }
    let mut all = ptys.0.lock().unwrap();
    all.insert(
        id,
        Pty {
            writer,
            master: pair.master,
            child,
            attach,
            closed,
        },
    );
    Ok(())
}

/// How much of what a program showed last is kept to find herdr-core's
/// last note in.
const TAIL: usize = 4096;

/// Reads `reader` to its end, giving each read to `got`. A read a signal
/// interrupted is tried again: it's no end (Sheepy's own children ending
/// send it signals all the time). The last `TAIL` bytes read.
fn pump(reader: &mut dyn Read, mut got: impl FnMut(&[u8])) -> Vec<u8> {
    let mut buf = [0u8; 16 * 1024];
    let mut tail: Vec<u8> = Vec::new();
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                got(&buf[..n]);
                tail.extend_from_slice(&buf[..n]);
                if tail.len() > TAIL {
                    tail.drain(..tail.len() - TAIL);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // EIO, once the program has closed its side: the end.
            Err(_) => break,
        }
    }
    tail
}

/// The last of herdr-core's own notes that `shown` has (`is_core_note`), as
/// words: without the terminal's control sequences (colours, titles,
/// modes), at most 300 characters; "" when there's none. Only those: any
/// other line is the agent's screen, which may show a token or private
/// code, and this goes into logs people share.
fn core_note(shown: &[u8]) -> String {
    let text = String::from_utf8_lossy(shown);
    let mut plain = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                // CSI: up to its final byte.
                Some('[') => {
                    for n in chars.by_ref() {
                        if ('\x40'..='\x7e').contains(&n) {
                            break;
                        }
                    }
                }
                // OSC, DCS, APC, PM, SOS: up to BEL or ST.
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    while let Some(n) = chars.next() {
                        if n == '\x07' || (n == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                // Two-byte ones (ESC 7, ESC =, ESC ( B): the next one too.
                Some('(' | ')' | '*' | '+' | '#' | '%') => {
                    chars.next();
                }
                _ => {}
            },
            '\r' | '\n' => plain.push('\n'),
            c if c.is_control() => {}
            c => plain.push(c),
        }
    }
    let line = plain
        .lines()
        .map(str::trim)
        .rfind(|l| is_core_note(l))
        .unwrap_or("");
    line.chars().take(300).collect()
}

/// Whether `line` is one of the notes herdr-core's attach writes as it ends
/// (herdr-core 0.1.23, seen): "[lost the core; it keeps t1 running: hc
/// attach t1]", "[detached from t1]", "[t2 finished: killed]", and its
/// errors ("error: no terminal \"t9\"").
fn is_core_note(line: &str) -> bool {
    let bracketed = |inner: &str| {
        line.strip_prefix('[')
            .and_then(|l| l.strip_suffix(']'))
            .is_some_and(|l| l.starts_with(inner))
    };
    bracketed("lost the core")
        || bracketed("detached from ")
        || line
            .strip_prefix('[')
            .and_then(|l| l.split_once(' '))
            .is_some_and(|(address, rest)| {
                valid_address(address) && rest.starts_with("finished") && line.ends_with(']')
            })
        || line.starts_with("error: ")
}

/// The signal that ended a program, by its name, or null.
fn signal_of(status: &portable_pty::ExitStatus) -> serde_json::Value {
    let shown = status.to_string();
    match shown.strip_prefix("Terminated by ") {
        Some(name) => json!(name),
        None => serde_json::Value::Null,
    }
}

/// A folder path to start a shell in: absolute, one line, not absurdly long.
fn valid_cwd(c: &str) -> bool {
    c.starts_with('/') && c.len() <= 4096 && !c.chars().any(char::is_control)
}

/// How ssh reaches a machine, as herdr-core keeps it (`machine ls --json`:
/// `{"machines":[{"name","target","host"}]}`, its target, else its host):
/// only one that can't be read as an option.
fn target_of(list: &serde_json::Value, name: &str) -> Option<String> {
    let m = list
        .get("machines")?
        .as_array()?
        .iter()
        .find(|m| m.get("name").and_then(|n| n.as_str()) == Some(name))?;
    let t = ["target", "host"]
        .iter()
        .find_map(|k| {
            m.get(*k)
                .and_then(|t| t.as_str())
                .filter(|t| !t.trim().is_empty())
        })?
        .trim();
    let ok = !t.is_empty()
        && t.len() <= 255
        && !t.starts_with('-')
        && !t.chars().any(|c| c.is_whitespace() || c.is_control());
    ok.then(|| t.to_string())
}

/// ssh's arguments for an interactive shell on `target` (a Host, `user@host`
/// or `user@host:port`), in `cwd` there when given (else the home folder).
fn ssh_args(target: &str, cwd: Option<&str>) -> Vec<String> {
    let mut args = vec!["-t".to_string()];
    let (dest, port) = match target.rsplit_once(':') {
        Some((d, p))
            if !d.contains(':') && !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) =>
        {
            (d, Some(p))
        }
        _ => (target, None),
    };
    if let Some(p) = port {
        args.extend(["-p".to_string(), p.to_string()]);
    }
    args.extend(["--".to_string(), dest.to_string()]);
    if let Some(dir) = cwd {
        args.push(format!(
            "cd -- {} 2>/dev/null; exec \"${{SHELL:-sh}}\" -l",
            shell_quote(dir)
        ));
    }
    args
}

/// `s` as one word for a POSIX shell.
pub(crate) fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// What was typed in a view.
#[tauri::command]
pub fn terminal_input(ptys: State<'_, Ptys>, id: String, data: String) -> Result<(), String> {
    input(&ptys, &id, &data)
}

fn input(ptys: &Ptys, id: &str, data: &str) -> Result<(), String> {
    let mut all = ptys.0.lock().unwrap();
    let pty = all.get_mut(id).ok_or(CLOSED)?;
    let data: std::borrow::Cow<str> = if pty.attach.is_some() && data.contains(DETACH_KEY) {
        data.replace(DETACH_KEY, "").into()
    } else {
        data.into()
    };
    pty.writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    pty.writer.flush().map_err(|e| e.to_string())
}

/// What's said of a view that isn't open (any more).
const CLOSED: &str = "that terminal view is closed";

/// A view's new size.
#[tauri::command]
pub fn terminal_resize(
    ptys: State<'_, Ptys>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    resize(&ptys, &id, cols, rows)
}

fn resize(ptys: &Ptys, id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let all = ptys.0.lock().unwrap();
    let pty = all.get(id).ok_or(CLOSED)?;
    pty.master
        .resize(size(cols, rows))
        .map_err(|e| e.to_string())
}

/// Closes a view: detaches from the session, which goes on.
#[tauri::command]
pub fn terminal_close(ptys: State<'_, Ptys>, id: String) {
    close(&ptys, &id);
}

fn close(ptys: &Ptys, id: &str) {
    // Ended without holding the others: ending may take 250 ms.
    let pty = ptys.0.lock().unwrap().remove(id);
    if let Some(mut pty) = pty {
        pty.end();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::answers::calls;
    use crate::hc::fake::answer::{Answer, Kind};

    #[test]
    fn only_terminal_addresses() {
        assert!(valid_address("t7"));
        assert!(valid_address("devhost/t2m"));
        assert!(!valid_address("-rf"));
        assert!(!valid_address("t7; rm -rf /"));
        assert!(!valid_address(""));
    }

    #[test]
    fn a_machines_ssh_target_from_herdr_core() {
        let list = json!({ "machines": [
            { "name": "devhost", "target": "me@devhost.example.com" },
            { "name": "odd", "target": "-oProxyCommand=evil" },
            { "name": "spaced", "target": "a b" },
            { "name": "none" },
            { "name": "hosted", "host": "box.example.com" },
        ]});
        assert_eq!(
            target_of(&list, "devhost").as_deref(),
            Some("me@devhost.example.com")
        );
        assert_eq!(target_of(&list, "odd"), None);
        assert_eq!(target_of(&list, "spaced"), None);
        assert_eq!(target_of(&list, "none"), None);
        assert_eq!(
            target_of(&list, "hosted").as_deref(),
            Some("box.example.com")
        );
        assert_eq!(target_of(&list, "elsewhere"), None);
        assert_eq!(target_of(&json!({}), "devhost"), None);
    }

    #[test]
    fn ssh_to_a_machine_and_its_folder() {
        assert_eq!(ssh_args("devhost", None), ["-t", "--", "devhost"]);
        assert_eq!(
            ssh_args("me@box:2222", None),
            ["-t", "-p", "2222", "--", "me@box"]
        );
        assert_eq!(ssh_args("me@box:", None), ["-t", "--", "me@box:"]);
        let a = ssh_args("devhost", Some("/home/me/it's here"));
        assert_eq!(a[..3], ["-t", "--", "devhost"]);
        assert_eq!(
            a[3],
            r#"cd -- '/home/me/it'\''s here' 2>/dev/null; exec "${SHELL:-sh}" -l"#
        );
    }

    #[test]
    fn a_shell_quoted_word_stays_one_word() {
        let _home = crate::hc::fake::Home::new();
        let out = crate::hc::fake::command("sh")
            .args([
                "-c",
                &format!("printf %s {}", shell_quote("a 'b' $HOME; `x`")),
            ])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "a 'b' $HOME; `x`");
    }

    #[test]
    fn only_absolute_one_line_folders() {
        assert!(valid_cwd("/srv/api"));
        assert!(!valid_cwd("srv"));
        assert!(!valid_cwd("/a\nb"));
        assert!(!valid_cwd(""));
    }

    #[test]
    fn sizes_stay_sane() {
        let s = size(0, 0);
        assert_eq!((s.cols, s.rows), (10, 2));
        let s = size(120, 40);
        assert_eq!((s.cols, s.rows), (120, 40));
    }

    /// The events a view sends, as they come.
    struct Events(std::sync::mpsc::Receiver<serde_json::Value>);

    fn events() -> (impl Fn(serde_json::Value) + Send + 'static, Events) {
        let (tx, rx) = std::sync::mpsc::channel();
        (
            move |event| {
                let _ = tx.send(event);
            },
            Events(rx),
        )
    }

    impl Events {
        /// The next event, waiting for it (up to `hc::fake::PATIENT`, then the test fails).
        fn next(&self) -> serde_json::Value {
            self.0
                .recv_timeout(hc::fake::PATIENT)
                .expect("the view sent nothing more")
        }

        /// What the view shows, decoded, from now until it has shown `text`.
        fn shown_until(&self, id: &str, text: &str) -> String {
            let mut shown = String::new();
            while !shown.contains(text) {
                let event = self.next();
                assert_eq!(event["id"], id);
                assert_eq!(event.get("exit"), None, "ended before {text:?}: {shown:?}");
                let data = event["data"].as_str().unwrap();
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .unwrap();
                shown.push_str(&String::from_utf8_lossy(&bytes));
            }
            shown
        }

        /// Waits for the view to say its program ended, Sheepy having ended it.
        fn ended(&self, id: &str) {
            let event = self.end(id);
            assert_eq!(event["closed"], true, "{event}");
        }

        /// The view's end event, once it comes.
        fn end(&self, id: &str) -> serde_json::Value {
            loop {
                let event = self.next();
                if event.get("exit").is_some() {
                    assert_eq!((&event["id"], &event["exit"]), (&json!(id), &json!(true)));
                    return event;
                }
            }
        }
    }

    fn size_of(ptys: &Ptys, id: &str) -> (u16, u16) {
        let s = ptys.0.lock().unwrap()[id].master.get_size().unwrap();
        (s.cols, s.rows)
    }

    /// `hc attach` as the stand-in: it says what it attached to and its
    /// pid, then prints back each line typed, until it's ended. Like the
    /// real one, which puts its terminal in raw mode (herdr-core
    /// crates/herdr-core/src/attach.rs:174, `RawMode::enter`, `cfmakeraw`),
    /// it takes end-of-input for a byte, not an end: so only ending its
    /// program ends a view (portable-pty's writer, dropped, types "\n" and
    /// ^D, which would end a plain `read`).
    const ATTACH: &str = r#"stty eof undef
printf 'attached to %s as %s\n' "$2" "$$"
while IFS= read -r line; do printf 'typed %s\n' "$line"; done"#;

    /// Waits for the stand-in's first line on view `id`: the pid it
    /// said, added to `ends` (so a failed test leaves it ended).
    fn attached(events: &Events, id: &str, address: &str, ends: &hc::fake::EndsOnPanic) {
        let said = format!("attached to {address} as ");
        let shown = events.shown_until(id, "\r\n");
        let pid = shown
            .strip_prefix(&said)
            .and_then(|rest| rest.strip_suffix("\r\n"))
            .unwrap_or_else(|| panic!("not {said:?}: {shown:?}"));
        ends.add(pid);
    }

    #[test]
    fn a_view_shows_its_terminal_takes_what_is_typed_and_resizes_until_closed() {
        // A view starts in the home folder: a fake one.
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let herdr = hc::fake::Herdr::new(ATTACH);
        let ptys = Ptys::default();
        let (emit, events) = events();
        let cmd = attach_command("devhost/t7").unwrap();
        start(
            emit,
            &ptys,
            "v1".into(),
            cmd,
            Some("devhost/t7".into()),
            80,
            24,
        )
        .unwrap();
        attached(&events, "v1", "devhost/t7", &ends);
        assert_eq!(herdr.calls(), calls(&[&["attach", "devhost/t7"]]));
        input(&ptys, "v1", "hello\r").unwrap();
        // The terminal echoes what's typed, then the program answers.
        assert_eq!(
            events.shown_until("v1", "typed hello\r\n"),
            "hello\r\ntyped hello\r\n"
        );
        assert_eq!(size_of(&ptys, "v1"), (80, 24));
        resize(&ptys, "v1", 120, 40).unwrap();
        assert_eq!(size_of(&ptys, "v1"), (120, 40));
        resize(&ptys, "v1", 0, 0).unwrap();
        assert_eq!(size_of(&ptys, "v1"), (10, 2), "kept sane");
        // Closing ends the program (it wouldn't end by itself).
        close(&ptys, "v1");
        events.ended("v1");
        assert!(ptys.0.lock().unwrap().is_empty());
        assert_eq!(input(&ptys, "v1", "x").unwrap_err(), CLOSED);
        assert_eq!(resize(&ptys, "v1", 80, 24).unwrap_err(), CLOSED);
        close(&ptys, "v1");
    }

    #[test]
    fn a_view_opened_again_under_its_id_replaces_the_one_there() {
        // A view starts in the home folder: a fake one.
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let herdr = hc::fake::Herdr::new(ATTACH);
        let ptys = Ptys::default();
        let (emit_old, old) = events();
        start(
            emit_old,
            &ptys,
            "v1".into(),
            attach_command("t1").unwrap(),
            Some("t1".into()),
            80,
            24,
        )
        .unwrap();
        attached(&old, "v1", "t1", &ends);
        let (emit_new, new) = events();
        start(
            emit_new,
            &ptys,
            "v1".into(),
            attach_command("t2").unwrap(),
            Some("t2".into()),
            80,
            24,
        )
        .unwrap();
        // The first one's program is ended (it wouldn't end by itself);
        // the second goes on.
        old.ended("v1");
        attached(&new, "v1", "t2", &ends);
        input(&ptys, "v1", "x\r").unwrap();
        assert_eq!(new.shown_until("v1", "typed x\r\n"), "x\r\ntyped x\r\n");
        assert_eq!(ptys.0.lock().unwrap().len(), 1, "one view under the id");
        close(&ptys, "v1");
        new.ended("v1");
        assert_eq!(
            herdr.calls(),
            calls(&[&["attach", "t1"], &["attach", "t2"]])
        );
    }

    /// The stand-in's attach, which ends by itself on "lose": as the real
    /// one does when it loses herdr-core (measured with herdr-core 0.1.23,
    /// `hc server restart` while attached: it resets the terminal's modes,
    /// says so, and exits 0), and with code 3 on "fail".
    const ATTACH_LOSES: &str = r#"stty eof undef
printf 'attached to %s as %s\n' "$2" "$$"
while IFS= read -r line; do
  case "$line" in
    lose) printf '\033[=0;1u\033[>4;0m\0337\0338\033[0 q\033]104\033\\\033]22;\033\\\r\n[lost the core; it keeps %s running: hc attach %s]\r\n' "$2" "$2"; exit 0 ;;
    fail) printf 'error: no terminal "%s"\nhint: see `hc ls --all`\n' "$2"; exit 3 ;;
    quiet) printf 'export TOKEN=sk-private-1234\n'; exit 1 ;;
    *) printf 'typed %s\n' "$line" ;;
  esac
done"#;

    #[test]
    fn a_view_whose_attach_ends_by_itself_says_how_and_herdr_cores_note() {
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let herdr = hc::fake::Herdr::new(ATTACH_LOSES);
        for (typed, code, said) in [
            (
                "lose",
                0,
                "[lost the core; it keeps t7 running: hc attach t7]",
            ),
            ("fail", 3, "error: no terminal \"t7\""),
            // Ended without a note: the screen's last line isn't kept.
            ("quiet", 1, ""),
        ] {
            let ptys = Ptys::default();
            let (emit, events) = events();
            start(
                emit,
                &ptys,
                "v1".into(),
                attach_command("t7").unwrap(),
                Some("t7".into()),
                80,
                24,
            )
            .unwrap();
            attached(&events, "v1", "t7", &ends);
            input(&ptys, "v1", &format!("{typed}\r")).unwrap();
            let end = events.end("v1");
            assert_eq!(
                end,
                json!({ "id": "v1", "exit": true, "code": code, "signal": null, "said": said, "closed": false }),
                "{typed}"
            );
            close(&ptys, "v1");
        }
        assert_eq!(herdr.calls().len(), 3);
    }

    /// Ctrl+\ detaches herdr-core's attach: a view never types it. A
    /// shell takes it (its terminal's quit key).
    #[test]
    fn a_view_never_types_attachs_detach_key_and_a_shell_does() {
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let herdr = hc::fake::Herdr::new(ATTACH);
        let ptys = Ptys::default();
        let (emit, view) = events();
        start(
            emit,
            &ptys,
            "v1".into(),
            attach_command("t7").unwrap(),
            Some("t7".into()),
            80,
            24,
        )
        .unwrap();
        attached(&view, "v1", "t7", &ends);
        input(&ptys, "v1", "a\x1cb\r").unwrap();
        assert_eq!(view.shown_until("v1", "typed ab\r\n"), "ab\r\ntyped ab\r\n");
        close(&ptys, "v1");
        view.ended("v1");
        // The same program as a shell: the key reaches its terminal, which
        // quits the program in front.
        let (emit, shell) = events();
        start(
            emit,
            &ptys,
            "s1".into(),
            attach_command("t7").unwrap(),
            None,
            80,
            24,
        )
        .unwrap();
        attached(&shell, "s1", "t7", &ends);
        input(&ptys, "s1", "\x1c").unwrap();
        let end = shell.end("s1");
        assert_eq!(end["closed"], false);
        assert!(
            end["signal"]
                .as_str()
                .is_some_and(|s| s.starts_with("Quit")),
            "{end}"
        );
        assert_eq!(herdr.calls().len(), 2);
    }

    /// herdr-core's last note, without the terminal's control sequences;
    /// nothing else shown.
    #[test]
    fn only_herdr_cores_own_last_note_is_kept_in_plain_text() {
        // herdr-core 0.1.23's attach, as it lost its core (measured).
        let shown = b"Tue Dec 29 10:08:27 2026\r\n\x1b[=0;1u\x1b[=0;1u\x1b[>4;0m\x1b7\x1b8\x1b[0 q\x1b]104\x1b\\\x1b]110\x1b\\\x1b]22;\x1b\\\r\n[lost the core; it keeps t1 running: hc attach t1]\r\n";
        assert_eq!(
            core_note(shown),
            "[lost the core; it keeps t1 running: hc attach t1]"
        );
        for note in [
            "[detached from t1]",
            "[t2 finished: killed]",
            "[vps/t9 finished: exited 0]",
            "error: no terminal \"t9\"",
        ] {
            assert_eq!(
                core_note(
                    format!("\x1b[1m{note}\x1b[0m\r\nhint: see `hc ls --all`\r\n").as_bytes()
                ),
                note
            );
        }
        // The agent's screen: none of it.
        assert_eq!(
            core_note(b"\x1b]0;title\x07\x1b(Bexport TOKEN=sk-private\r\n\r\n  "),
            ""
        );
        for line in [
            "[ ] a task",
            "[lost",
            "[t2 finished",
            "[detached]",
            "the error: x",
            "[x] finished: y]",
        ] {
            assert_eq!(core_note(line.as_bytes()), "", "{line}");
        }
        assert_eq!(core_note(b""), "");
        let long = format!("error: {}", "é".repeat(400));
        assert_eq!(core_note(long.as_bytes()).chars().count(), 300);
    }

    /// A program that ignores SIGHUP: in front, the pid it said.
    const DEAF: &str = "trap '' HUP; echo \"deaf $$\"; exec sleep 600";

    /// A program run as a shell is (`None`: no attach).
    fn run_sh(ptys: &Ptys, id: &str, script: &str) -> Events {
        let mut cmd = terminal_command("/bin/sh");
        cmd.args(["-c", script]);
        let (emit, events) = events();
        start(emit, ptys, id.into(), cmd, None, 80, 24).unwrap();
        events
    }

    #[test]
    fn a_program_that_ignores_sighup_is_ended_all_the_same() {
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let ptys = Ptys::default();
        let shell = run_sh(&ptys, "s1", DEAF);
        let shown = shell.shown_until("s1", "\r\n");
        ends.add(shown.trim().strip_prefix("deaf ").expect("its pid"));
        close(&ptys, "s1");
        let end = shell.end("s1");
        assert_eq!(end["closed"], true);
        assert!(
            end["signal"]
                .as_str()
                .is_some_and(|s| s.starts_with("Killed")),
            "{end}"
        );
    }

    #[test]
    fn a_program_seen_to_end_is_sent_nothing_when_its_view_closes() {
        let _home = hc::fake::Home::new();
        let ptys = Ptys::default();
        let shell = run_sh(&ptys, "s1", "echo bye");
        let end = shell.end("s1");
        assert_eq!((&end["code"], &end["closed"]), (&json!(0), &json!(false)));
        // Its pid is free now: the view closing sends it nothing.
        let mut pty = ptys.0.lock().unwrap().remove("s1").unwrap();
        assert!(!pty.end(), "it signalled a pid that's free");
        // One still running is ended.
        let shell = run_sh(&ptys, "s2", "echo up; exec sleep 600");
        shell.shown_until("s2", "up\r\n");
        let mut pty = ptys.0.lock().unwrap().remove("s2").unwrap();
        assert!(pty.end());
        assert_eq!(shell.end("s2")["closed"], true);
    }

    /// A reader that says "interrupted" (a signal came) before each part.
    struct Interrupted(Vec<&'static [u8]>, bool);

    impl Read for Interrupted {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.1 = !self.1;
            if self.1 {
                return Err(std::io::ErrorKind::Interrupted.into());
            }
            if self.0.is_empty() {
                return Ok(0);
            }
            let part = self.0.remove(0);
            buf[..part.len()].copy_from_slice(part);
            Ok(part.len())
        }
    }

    /// A read a signal interrupted isn't the end of what a view shows.
    #[test]
    fn a_read_interrupted_by_a_signal_is_tried_again() {
        let mut got = Vec::new();
        let tail = pump(&mut Interrupted(vec![b"one ", b"two"], false), |d| {
            got.extend_from_slice(d)
        });
        assert_eq!(got, b"one two");
        assert_eq!(tail, b"one two");
        // Only the last TAIL bytes are kept.
        let big = vec![b'x'; TAIL + 10];
        let big: &'static [u8] = Box::leak(big.into_boxed_slice());
        let tail = pump(&mut Interrupted(vec![big, b"end"], false), |_| {});
        assert_eq!(tail.len(), TAIL);
        assert!(tail.ends_with(b"xend"));
    }

    /// Tauri's mock app with the views kept, and what it sends the window
    /// as "pty" events.
    fn app_with_views() -> (tauri::App<tauri::test::MockRuntime>, Events) {
        use tauri::{Listener, Manager};
        let app = tauri::test::mock_app();
        app.manage(Ptys::default());
        let (tx, rx) = std::sync::mpsc::channel();
        app.listen_any("pty", move |event| {
            let _ = tx.send(serde_json::from_str(event.payload()).unwrap());
        });
        (app, Events(rx))
    }

    #[test]
    fn the_window_opens_a_view_types_into_it_resizes_and_closes_it() {
        use tauri::Manager;
        // A view starts in the home folder: a fake one.
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let herdr = hc::fake::Herdr::new(ATTACH);
        let (app, events) = app_with_views();
        let ptys = || app.state::<Ptys>();
        terminal_open(
            app.handle().clone(),
            ptys(),
            "v1".into(),
            "vps/t2".into(),
            100,
            30,
        )
        .unwrap();
        attached(&events, "v1", "vps/t2", &ends);
        terminal_input(ptys(), "v1".into(), "hi\r".into()).unwrap();
        assert_eq!(
            events.shown_until("v1", "typed hi\r\n"),
            "hi\r\ntyped hi\r\n"
        );
        assert_eq!(size_of(&ptys(), "v1"), (100, 30));
        terminal_resize(ptys(), "v1".into(), 132, 50).unwrap();
        assert_eq!(size_of(&ptys(), "v1"), (132, 50));
        terminal_close(ptys(), "v1".into());
        events.ended("v1");
        assert_eq!(
            terminal_input(ptys(), "v1".into(), "x".into()),
            Err(CLOSED.to_string())
        );
        assert_eq!(herdr.calls(), calls(&[&["attach", "vps/t2"]]));
        assert_eq!(
            terminal_open(
                app.handle().clone(),
                ptys(),
                "v2".into(),
                "-rf".into(),
                80,
                24
            ),
            Err("not a terminal: -rf".to_string())
        );
    }

    #[tokio::test]
    async fn the_window_gets_no_shell_on_a_machine_without_an_ssh_target() {
        use tauri::Manager;
        // (Opening one would run ssh here: not in a test.)
        let herdr = hc::fake::Herdr::answering(&Answer::ok(&machines_answer()));
        let (app, _events) = app_with_views();
        assert_eq!(
            shell_open(
                app.handle().clone(),
                app.state::<Ptys>(),
                "s2".into(),
                Some("elsewhere".into()),
                None,
                80,
                24
            )
            .await,
            Err("no ssh target for elsewhere".to_string())
        );
        assert!(
            app.state::<Ptys>().0.lock().unwrap().is_empty(),
            "no view kept"
        );
        assert_eq!(herdr.calls(), calls(&[&["machine", "ls", "--json"]]));
    }

    #[test]
    fn a_view_attaches_only_to_a_terminal_address() {
        let herdr = hc::fake::Herdr::new("");
        let cmd = attach_command("devhost/t7").unwrap();
        assert_eq!(
            cmd.get_argv(),
            &[
                herdr.dir().join("herdr-core").into_os_string(),
                "attach".into(),
                "devhost/t7".into()
            ]
        );
        assert_eq!(cmd.get_env("TERM"), Some("xterm-256color".as_ref()));
        for bad in ["t7; rm -rf /", "--help", ""] {
            assert_eq!(
                attach_command(bad).err(),
                Some(format!("not a terminal: {bad}"))
            );
        }
        assert_eq!(herdr.calls(), Vec::<Vec<String>>::new(), "nothing run");
    }

    /// `machine ls --json` as herdr-core answers it (its schema's MachineView).
    fn machines_answer() -> serde_json::Value {
        json!({ "machines": [
            { "name": "devhost", "target": "me@devhost.example.com:2222", "id": "m1",
              "host": "devhost.example.com", "version": "0.1.21", "state": "connected" },
        ]})
    }

    #[tokio::test]
    async fn a_shell_on_a_machine_is_ssh_to_the_target_herdr_core_keeps() {
        let herdr = hc::fake::Herdr::answering(&Answer::ok(&machines_answer()));
        let cmd = shell_command(Some("devhost"), Some("/srv/my api".into()))
            .await
            .unwrap();
        assert_eq!(
            cmd.get_argv(),
            &[
                "ssh",
                "-t",
                "-p",
                "2222",
                "--",
                "me@devhost.example.com",
                r#"cd -- '/srv/my api' 2>/dev/null; exec "${SHELL:-sh}" -l"#
            ]
            .map(std::ffi::OsString::from)
        );
        assert_eq!(cmd.get_env("TERM"), Some("xterm-256color".as_ref()));
        assert_eq!(cmd.get_env("COLORTERM"), Some("truecolor".as_ref()));
        // A folder that isn't an absolute path is left out: its home.
        let home = shell_command(Some("devhost"), Some("srv".into()))
            .await
            .unwrap();
        assert_eq!(
            home.get_argv(),
            &["ssh", "-t", "-p", "2222", "--", "me@devhost.example.com"]
                .map(std::ffi::OsString::from)
        );
        assert_eq!(
            herdr.calls(),
            calls(&[&["machine", "ls", "--json"], &["machine", "ls", "--json"]])
        );
    }

    #[tokio::test]
    async fn a_shell_on_a_machine_herdr_core_doesnt_know_says_so() {
        {
            let _herdr = hc::fake::Herdr::answering(&Answer::ok(&machines_answer()));
            let err = shell_command(Some("elsewhere"), None).await.err();
            assert_eq!(err.as_deref(), Some("no ssh target for elsewhere"));
        }
        {
            // herdr-core that can't start its core (client.rs:68-69, 133-134, 267).
            let _herdr = hc::fake::Herdr::answering(&Answer::error(
                Kind::Unavailable,
                "core did not stop or start within 15 s",
                "check the core log in the state directory",
            ));
            let err = shell_command(Some("devhost"), None).await.err();
            assert_eq!(
                err.as_deref(),
                Some(
                    r#"can't list the machines: {"error":{"hint":"check the core log in the state directory","kind":"unavailable","message":"core did not stop or start within 15 s"}}"#
                )
            );
        }
    }

    #[test]
    fn a_shell_here_is_the_login_shell_in_the_folder_else_home() {
        let dir = hc::fake::Folder::new();
        let home = std::path::PathBuf::from("/home/me");
        let cmd = login_shell(Some("/bin/bash".into()), Some(home.clone()), dir.to_str());
        assert_eq!(
            cmd.get_argv(),
            &["/bin/bash", "-l"].map(std::ffi::OsString::from)
        );
        assert_eq!(cmd.get_cwd(), Some(&dir.as_os_str().to_owned()));
        let missing = dir.join("gone");
        let cmd = login_shell(
            Some("/bin/bash".into()),
            Some(home.clone()),
            missing.to_str(),
        );
        assert_eq!(
            cmd.get_cwd(),
            Some(&home.clone().into_os_string()),
            "not there: home"
        );
        let cmd = login_shell(Some("bash".into()), None, None);
        assert_eq!(
            cmd.get_argv(),
            &["/bin/zsh", "-l"].map(std::ffi::OsString::from),
            "not a path: zsh"
        );
        assert_eq!(cmd.get_cwd(), None);
        assert_eq!(
            login_shell(None, Some(home), None).get_argv()[0],
            std::ffi::OsString::from("/bin/zsh")
        );
    }

    /// The bottom panel's shell here starts in the (fake) home when it's
    /// given no folder, or one that isn't there, with only that home's
    /// environment and the terminal's own variables.
    #[tokio::test]
    async fn a_shell_here_starts_in_the_home_folder() {
        let home = hc::fake::Home::new();
        let herdr = hc::fake::Herdr::new("");
        for cwd in [None, Some("/no/such/folder".to_string())] {
            let cmd = shell_command(None, cwd).await.unwrap();
            assert_eq!(cmd.get_argv()[1], std::ffi::OsString::from("-l"));
            assert_eq!(cmd.get_cwd(), Some(&home.as_os_str().to_owned()));
            assert_eq!(cmd.get_env("HOME"), Some(home.as_os_str()));
            assert_eq!(cmd.get_env("TERM"), Some("xterm-256color".as_ref()));
            assert_eq!(cmd.get_env("COLORTERM"), Some("truecolor".as_ref()));
        }
        let folder = hc::fake::Folder::new();
        let cmd = shell_command(None, folder.to_str().map(String::from))
            .await
            .unwrap();
        assert_eq!(cmd.get_cwd(), Some(&folder.as_os_str().to_owned()));
        assert_eq!(
            herdr.calls(),
            Vec::<Vec<String>>::new(),
            "herdr-core isn't asked"
        );
    }

    /// A program run in a pseudo-terminal the way a view runs hc attach:
    /// its output comes back, what's written reaches it.
    #[test]
    fn a_pty_carries_both_ways() {
        let home = crate::hc::fake::Home::new();
        let pair = native_pty_system().openpty(size(80, 24)).unwrap();
        let mut cmd = terminal_command("sh");
        cmd.args(["-c", "read line; echo got:$line; echo home:$HOME"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        writer.write_all(b"hello\r").unwrap();
        let mut out = String::new();
        let mut buf = [0u8; 1024];
        let until = std::time::Instant::now() + hc::fake::PATIENT;
        // Its environment is the fake home's.
        let in_home = format!("home:{}", home.display());
        while !out.contains(&in_home) && std::time::Instant::now() < until {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => out.push_str(&String::from_utf8_lossy(&buf[..n])),
            }
        }
        assert!(out.contains("got:hello"), "{out:?}");
        assert!(out.contains(&in_home), "{out:?}");
        let _ = child.wait();
    }
}
