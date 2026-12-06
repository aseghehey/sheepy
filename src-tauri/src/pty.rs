//! A session's own terminal screen in the window: `hc attach <address>` in a
//! pseudo-terminal here, its output sent to the window's terminal view
//! (xterm.js) as "pty" events, what's typed there written back. Closing the
//! view only detaches: the session goes on in its herdr-core terminal.

use crate::hc;
use base64::Engine as _;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

pub struct Pty {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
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
pub fn terminal_open(
    app: AppHandle,
    ptys: State<'_, Ptys>,
    id: String,
    address: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if !valid_address(&address) {
        return Err(format!("not a terminal: {address}"));
    }
    let pair = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;
    let mut cmd = CommandBuilder::new(hc::bin());
    cmd.args(["attach", &address]);
    cmd.env("TERM", "xterm-256color");
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("can't attach to {address}: {e}"))?;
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
                    let _ = app.emit("pty", json!({ "id": tid, "data": data }));
                }
            }
        }
        let _ = app.emit("pty", json!({ "id": tid, "exit": true }));
    });
    let mut all = ptys.0.lock().unwrap();
    if let Some(mut old) = all.remove(&id) {
        let _ = old.child.kill();
    }
    all.insert(
        id,
        Pty {
            writer,
            master: pair.master,
            child,
        },
    );
    Ok(())
}

/// What was typed in a view.
#[tauri::command]
pub fn terminal_input(ptys: State<'_, Ptys>, id: String, data: String) -> Result<(), String> {
    let mut all = ptys.0.lock().unwrap();
    let pty = all.get_mut(&id).ok_or("that terminal view is closed")?;
    pty.writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    pty.writer.flush().map_err(|e| e.to_string())
}

/// A view's new size.
#[tauri::command]
pub fn terminal_resize(
    ptys: State<'_, Ptys>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let all = ptys.0.lock().unwrap();
    let pty = all.get(&id).ok_or("that terminal view is closed")?;
    pty.master
        .resize(size(cols, rows))
        .map_err(|e| e.to_string())
}

/// Closes a view: detaches from the session, which goes on.
#[tauri::command]
pub fn terminal_close(ptys: State<'_, Ptys>, id: String) {
    if let Some(mut pty) = ptys.0.lock().unwrap().remove(&id) {
        let _ = pty.child.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_terminal_addresses() {
        assert!(valid_address("t7"));
        assert!(valid_address("devdesk/t2m"));
        assert!(!valid_address("-rf"));
        assert!(!valid_address("t7; rm -rf /"));
        assert!(!valid_address(""));
    }

    #[test]
    fn sizes_stay_sane() {
        let s = size(0, 0);
        assert_eq!((s.cols, s.rows), (10, 2));
        let s = size(120, 40);
        assert_eq!((s.cols, s.rows), (120, 40));
    }

    /// A program run in a pseudo-terminal the way a view runs hc attach:
    /// its output comes back, what's written reaches it.
    #[test]
    fn a_pty_carries_both_ways() {
        let pair = native_pty_system().openpty(size(80, 24)).unwrap();
        let mut cmd = CommandBuilder::new("sh");
        cmd.args(["-c", "read line; echo got:$line"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        writer.write_all(b"hello\r").unwrap();
        let mut out = String::new();
        let mut buf = [0u8; 1024];
        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !out.contains("got:hello") && std::time::Instant::now() < until {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => out.push_str(&String::from_utf8_lossy(&buf[..n])),
            }
        }
        assert!(out.contains("got:hello"), "{out:?}");
        let _ = child.wait();
    }
}
