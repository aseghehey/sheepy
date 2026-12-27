//! A session's own terminal screen in the window: `hc attach <address>` in a
//! pseudo-terminal here, its output sent to the window's terminal view
//! (xterm.js) as "pty" events, what's typed there written back. Closing the
//! view only detaches: the session goes on in its herdr-core terminal.
//!
//! The same pseudo-terminals carry the bottom panel's shells (shell_open): the
//! person's own login shell here, or ssh to a machine herdr-core reaches, for
//! things an agent can't do itself (signing in with a PIN and a security key).
//!
//! While herdr-core is updated where a view's terminal is (decision 28:
//! Sheepy's gate is closed there, hc/hold.rs), what's typed in the view is
//! held, then written once the update is done: a machine's line is down
//! while it's updated, and herdr-core drops what's typed meanwhile.

use crate::hc;
use base64::Engine as _;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Runtime, State};

pub struct Pty {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    /// Where its terminal is, for a view (`hold::target`): what's typed is
    /// held while herdr-core is updated there. None: a shell's.
    place: Option<String>,
    held: Arc<Mutex<Held>>,
}

/// What was typed in a view while herdr-core was updated where its
/// terminal is, in order, and whether it's being waited out.
#[derive(Default)]
struct Held {
    bytes: Vec<u8>,
    waiting: bool,
}

/// How often a view with typing held looks whether the update is done.
const HELD_EVERY: std::time::Duration = std::time::Duration::from_millis(50);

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

/// A terminal's address as herdr-core gives them (`t7`, `devdesk/t7`).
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
    open_view(to_window(app), &ptys, id, &address, cols, rows)
}

/// A view of `address`'s screen as `id`, its output given to `emit`: what's
/// typed is held while herdr-core is updated where the terminal is.
pub(crate) fn open_view(
    emit: impl Fn(serde_json::Value) + Send + 'static,
    ptys: &Ptys,
    id: String,
    address: &str,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let cmd = attach_command(address)?;
    let place = Some(hc::hold::target(&[address]));
    start_at(emit, ptys, id, cmd, cols, rows, place)
        .map_err(|e| format!("can't attach to {address}: {e}"))
}

/// Attaches again when herdr-core's `attach` lost its core (a herdr-core
/// update restarted it, decision 28: it ends with 0 and says "[lost the
/// core; it keeps <address> running: …]" on stderr), and while the new
/// core can't be reached yet (5, `unavailable`), every 0.2 s for at most
/// 30 s: the view carries on. A detach ("[detached from …]"), the
/// terminal's end ("[… finished: …]"), or any other error ends it, as
/// before. What attach says on stderr is shown all the same, once it ends
/// (while it runs, the screen comes on stdout). `$1`: herdr-core; `$2`:
/// the address.
pub const ATTACH_AGAIN: &str = r#"said=$(mktemp) || exit 1
trap 'rm -f "$said"' EXIT
n=0
while :; do
  "$1" attach "$2" 2>"$said"; c=$?
  cat "$said" >&2
  case $c in
    0) grep -q '^\[lost the core; it keeps ' "$said" || exit 0 ;;
    5) ;;
    *) exit "$c" ;;
  esac
  [ "$n" -lt 150 ] || exit "$c"
  n=$((n + 1)); sleep 0.2
done"#;

/// `hc attach <address>`, for a view of that terminal's screen, attached
/// again across a herdr-core update (`ATTACH_AGAIN`).
fn attach_command(address: &str) -> Result<CommandBuilder, String> {
    if !valid_address(address) {
        return Err(format!("not a terminal: {address}"));
    }
    let mut cmd = terminal_command("sh");
    cmd.arg("-c");
    cmd.arg(ATTACH_AGAIN);
    cmd.arg("sh");
    cmd.arg(hc::bin());
    cmd.arg(address);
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
    start(to_window(app), &ptys, id, cmd, cols, rows)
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
/// exit }).
pub(crate) fn start(
    emit: impl Fn(serde_json::Value) + Send + 'static,
    ptys: &Ptys,
    id: String,
    cmd: CommandBuilder,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    start_at(emit, ptys, id, cmd, cols, rows, None)
}

/// `start`, for a view of a terminal at `place` (`hold::target`): what's
/// typed is held while herdr-core is updated there.
pub(crate) fn start_at(
    emit: impl Fn(serde_json::Value) + Send + 'static,
    ptys: &Ptys,
    id: String,
    cmd: CommandBuilder,
    cols: u16,
    rows: u16,
    place: Option<String>,
) -> Result<(), String> {
    let pair = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let tid = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    emit(json!({ "id": tid, "data": data }));
                }
            }
        }
        emit(json!({ "id": tid, "exit": true }));
    });
    let mut all = ptys.0.lock().unwrap();
    if let Some(mut old) = all.remove(&id) {
        let _ = old.child.kill();
    }
    all.insert(
        id,
        Pty {
            writer: Arc::new(Mutex::new(writer)),
            master: pair.master,
            child,
            place,
            held: Arc::default(),
        },
    );
    Ok(())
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

pub(crate) fn input(ptys: &Ptys, id: &str, data: &str) -> Result<(), String> {
    let all = ptys.0.lock().unwrap();
    let pty = all.get(id).ok_or(CLOSED)?;
    let gate = hc::hold::gate();
    let mut held = pty.held.lock().unwrap_or_else(|p| p.into_inner());
    // Held while herdr-core is updated there, and after what's held: in
    // the order it was typed.
    if let Some(place) = &pty.place
        && (gate.holds(place) || !held.bytes.is_empty())
    {
        held.bytes.extend_from_slice(data.as_bytes());
        if !held.waiting {
            held.waiting = true;
            let (place, held, writer) = (place.clone(), pty.held.clone(), pty.writer.clone());
            std::thread::spawn(move || written_after_update(gate, &place, &held, &writer));
        }
        return Ok(());
    }
    drop(held);
    let mut writer = pty.writer.lock().unwrap_or_else(|p| p.into_inner());
    writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    writer.flush().map_err(|e| e.to_string())
}

/// Writes what's `held` once herdr-core's update at `place` is done (the
/// gate open there), or once it has been waited for as long as a call
/// would (`hold::hold_limit`).
fn written_after_update(
    gate: &'static hc::hold::Gate,
    place: &str,
    held: &Mutex<Held>,
    writer: &Mutex<Box<dyn Write + Send>>,
) {
    let until = std::time::Instant::now() + hc::hold::hold_limit();
    while gate.holds(place) && std::time::Instant::now() < until {
        std::thread::sleep(HELD_EVERY);
    }
    let mut held = held.lock().unwrap_or_else(|p| p.into_inner());
    let bytes = std::mem::take(&mut held.bytes);
    held.waiting = false;
    // Still under its lock: what's typed meanwhile comes after.
    let mut writer = writer.lock().unwrap_or_else(|p| p.into_inner());
    if writer
        .write_all(&bytes)
        .and_then(|_| writer.flush())
        .is_err()
    {
        log::info!("a view closed while what was typed in it was held");
    }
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

pub(crate) fn close(ptys: &Ptys, id: &str) {
    if let Some(mut pty) = ptys.0.lock().unwrap().remove(id) {
        let _ = pty.child.kill();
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
        assert!(valid_address("devdesk/t2m"));
        assert!(!valid_address("-rf"));
        assert!(!valid_address("t7; rm -rf /"));
        assert!(!valid_address(""));
    }

    #[test]
    fn a_machines_ssh_target_from_herdr_core() {
        let list = json!({ "machines": [
            { "name": "devdesk", "target": "me@devdesk.example.com" },
            { "name": "odd", "target": "-oProxyCommand=evil" },
            { "name": "spaced", "target": "a b" },
            { "name": "none" },
            { "name": "hosted", "host": "box.example.com" },
        ]});
        assert_eq!(
            target_of(&list, "devdesk").as_deref(),
            Some("me@devdesk.example.com")
        );
        assert_eq!(target_of(&list, "odd"), None);
        assert_eq!(target_of(&list, "spaced"), None);
        assert_eq!(target_of(&list, "none"), None);
        assert_eq!(
            target_of(&list, "hosted").as_deref(),
            Some("box.example.com")
        );
        assert_eq!(target_of(&list, "elsewhere"), None);
        assert_eq!(target_of(&json!({}), "devdesk"), None);
    }

    #[test]
    fn ssh_to_a_machine_and_its_folder() {
        assert_eq!(ssh_args("devdesk", None), ["-t", "--", "devdesk"]);
        assert_eq!(
            ssh_args("me@box:2222", None),
            ["-t", "-p", "2222", "--", "me@box"]
        );
        assert_eq!(ssh_args("me@box:", None), ["-t", "--", "me@box:"]);
        let a = ssh_args("devdesk", Some("/home/me/it's here"));
        assert_eq!(a[..3], ["-t", "--", "devdesk"]);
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

        /// Whether the view shows nothing for `d`.
        fn quiet_for(&self, d: std::time::Duration) -> bool {
            self.0.recv_timeout(d).is_err()
        }

        /// Waits for the view to say its program ended.
        fn ended(&self, id: &str) {
            loop {
                let event = self.next();
                if event.get("exit").is_some() {
                    assert_eq!(event, json!({ "id": id, "exit": true }));
                    return;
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
        let cmd = attach_command("devdesk/t7").unwrap();
        start(emit, &ptys, "v1".into(), cmd, 80, 24).unwrap();
        attached(&events, "v1", "devdesk/t7", &ends);
        assert_eq!(herdr.calls(), calls(&[&["attach", "devdesk/t7"]]));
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

    /// herdr-core's update restarts its core under a view: `attach` ends
    /// (0, saying it lost the core), the next can't reach the new core yet
    /// (5), and the view attaches again, carrying on, what each said shown.
    #[test]
    fn a_view_attaches_again_when_herdr_cores_update_cut_it_off() {
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        // Its first attach loses the core, its second finds none; its
        // third runs as the view's.
        let herdr = hc::fake::Herdr::new(&format!(
            "n=$(ls \"$(dirname \"$0\")/calls\" | wc -l)\n\
             if [ \"$n\" -eq 1 ]; then echo \"[lost the core; it keeps $2 running: hc attach $2]\" >&2; exit 0; fi\n\
             if [ \"$n\" -eq 2 ]; then echo 'no core' >&2; exit 5; fi\n{ATTACH}"
        ));
        let ptys = Ptys::default();
        let (emit, events) = events();
        start(
            emit,
            &ptys,
            "v1".into(),
            attach_command("t7").unwrap(),
            80,
            24,
        )
        .unwrap();
        assert_eq!(
            events.shown_until("v1", "no core\r\n"),
            "[lost the core; it keeps t7 running: hc attach t7]\r\nno core\r\n"
        );
        attached(&events, "v1", "t7", &ends);
        assert_eq!(
            herdr.calls(),
            calls(&[&["attach", "t7"], &["attach", "t7"], &["attach", "t7"]])
        );
        input(&ptys, "v1", "still here\r").unwrap();
        assert!(
            events
                .shown_until("v1", "typed still here\r\n")
                .ends_with("typed still here\r\n")
        );
        close(&ptys, "v1");
    }

    /// While herdr-core is updated where a view's terminal is, what's typed
    /// in it is held, in order, and written once the update is done: a
    /// view elsewhere, and a shell, are typed in as ever.
    #[test]
    fn what_is_typed_in_a_view_waits_out_herdr_cores_update_there() {
        let _home = hc::fake::Home::new();
        let ends = hc::fake::EndsOnPanic::default();
        let _herdr = hc::fake::Herdr::new(ATTACH);
        let ptys = Ptys::default();
        let mut views = vec![];
        // Views as the window opens them, and a shell (no view).
        for (id, at) in [("there", "vps/t7"), ("here", "t8"), ("shell", "t9")] {
            let (emit, events) = events();
            match id {
                "shell" => start(emit, &ptys, id.into(), attach_command(at).unwrap(), 80, 24),
                _ => open_view(emit, &ptys, id.into(), at, 80, 24),
            }
            .unwrap();
            attached(&events, id, at, &ends);
            views.push(events);
        }
        let [there, here, shell] = &views[..] else {
            unreachable!()
        };
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let wait = std::time::Duration::from_millis(400);
        // vps's update: its view's typing waits; this computer's doesn't.
        let closed = rt.block_on(hc::hold::gate().close("vps", wait)).unwrap();
        input(&ptys, "there", "one\r").unwrap();
        input(&ptys, "there", "two\r").unwrap();
        input(&ptys, "here", "near\r").unwrap();
        assert!(
            here.shown_until("here", "typed near\r\n")
                .ends_with("typed near\r\n")
        );
        assert!(there.quiet_for(wait), "held while vps is updated");
        drop(closed);
        let shown = there.shown_until("there", "typed two\r\n");
        let at = |w: &str| shown.find(w).unwrap_or_else(|| panic!("{w}: {shown:?}"));
        assert!(at("typed one") < at("typed two"), "in order: {shown:?}");
        input(&ptys, "there", "three\r").unwrap();
        assert!(
            there
                .shown_until("there", "typed three\r\n")
                .ends_with("typed three\r\n")
        );
        // This computer's update: every view waits, the shell doesn't.
        let closed = rt.block_on(hc::hold::gate().close("", wait)).unwrap();
        input(&ptys, "there", "four\r").unwrap();
        input(&ptys, "here", "five\r").unwrap();
        input(&ptys, "shell", "six\r").unwrap();
        assert!(
            shell
                .shown_until("shell", "typed six\r\n")
                .ends_with("typed six\r\n")
        );
        assert!(there.quiet_for(wait) && here.quiet_for(std::time::Duration::ZERO));
        drop(closed);
        there.shown_until("there", "typed four\r\n");
        here.shown_until("here", "typed five\r\n");
        for id in ["there", "here", "shell"] {
            close(&ptys, id);
        }
    }

    /// An attach that ends any other way ends the view, with its code and
    /// what it said: a detach, the terminal's end, an error. Not attached
    /// again.
    #[test]
    fn a_view_whose_attach_ends_otherwise_isnt_attached_again() {
        for (code, said) in [
            (0, "[detached from t7]"),
            (0, "[t7 finished: exited]"),
            (0, ""),
            (1, "error: no terminal t7"),
            (3, "[lost the core; it keeps t7 running: hc attach t7]"),
        ] {
            let _home = hc::fake::Home::new();
            let herdr = hc::fake::Herdr::new(&format!("echo '{said}' >&2; exit {code}"));
            let out = hc::fake::command("sh")
                .args(["-c", ATTACH_AGAIN, "sh"])
                .arg(hc::bin())
                .arg("t7")
                .output()
                .unwrap();
            assert_eq!(out.status.code(), Some(code), "{said}");
            assert_eq!(String::from_utf8_lossy(&out.stderr), format!("{said}\n"));
            assert_eq!(herdr.calls().len(), 1, "{code} {said}");
        }
    }

    /// A core that doesn't come back: the view stops attaching after 30 s
    /// of tries (150), ending as the last attach did.
    #[test]
    fn a_view_stops_attaching_again_once_its_tries_run_out() {
        let _home = hc::fake::Home::new();
        let herdr = hc::fake::Herdr::new("exit 5");
        let out = hc::fake::command("sh")
            .args(["-c", &ATTACH_AGAIN.replace("sleep 0.2", ":"), "sh"])
            .arg(hc::bin())
            .arg("t7")
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(5));
        assert_eq!(herdr.calls().len(), 151);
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
        let cmd = attach_command("devdesk/t7").unwrap();
        assert_eq!(
            cmd.get_argv(),
            &[
                "sh".into(),
                "-c".into(),
                ATTACH_AGAIN.into(),
                "sh".into(),
                herdr.dir().join("herdr-core").into_os_string(),
                "devdesk/t7".into()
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
            { "name": "devdesk", "target": "me@devdesk.example.com:2222", "id": "m1",
              "host": "devdesk.example.com", "version": "0.1.21", "state": "connected" },
        ]})
    }

    #[tokio::test]
    async fn a_shell_on_a_machine_is_ssh_to_the_target_herdr_core_keeps() {
        let herdr = hc::fake::Herdr::answering(&Answer::ok(&machines_answer()));
        let cmd = shell_command(Some("devdesk"), Some("/srv/my api".into()))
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
                "me@devdesk.example.com",
                r#"cd -- '/srv/my api' 2>/dev/null; exec "${SHELL:-sh}" -l"#
            ]
            .map(std::ffi::OsString::from)
        );
        assert_eq!(cmd.get_env("TERM"), Some("xterm-256color".as_ref()));
        assert_eq!(cmd.get_env("COLORTERM"), Some("truecolor".as_ref()));
        // A folder that isn't an absolute path is left out: its home.
        let home = shell_command(Some("devdesk"), Some("srv".into()))
            .await
            .unwrap();
        assert_eq!(
            home.get_argv(),
            &["ssh", "-t", "-p", "2222", "--", "me@devdesk.example.com"]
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
            let err = shell_command(Some("devdesk"), None).await.err();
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
