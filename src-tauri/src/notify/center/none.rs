//! No notification center of Sheepy's own (not macOS): every notification
//! goes through the window's plugin, and there's nothing to ask or take back.

use crate::notify::{Note, Sent, UNSUPPORTED};
use tauri::AppHandle;

pub fn init(_app: &AppHandle) {}

pub fn native() -> bool {
    false
}

pub fn send(_note: &Note) -> bool {
    false
}

pub async fn status() -> String {
    UNSUPPORTED.into()
}

pub async fn request() -> String {
    UNSUPPORTED.into()
}

pub async fn open_settings() -> Result<(), String> {
    Err("only on macOS".into())
}

pub fn withdraw(_sent: &[Sent], _session: Option<&str>) {}
