//! Notifications through macOS's own notification center
//! (UNUserNotificationCenter), so they show as Sheepy's, group by session,
//! and can be taken back once they're stale (docs/design/notifications.md).
//!
//! The notification plugin's older macOS API (NSUserNotification) never
//! registers the app with Notification Center, so its banners don't show.
//! The notification center only works for an app started from its bundle;
//! anywhere else (`tauri dev`, tests) `notify_send` says no and the window
//! falls back to the plugin.

use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::sync::OnceLock;
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};

mod center;

/// A notification for the Mac, as the window decided it (src/lib/notify.js).
#[derive(Debug, Clone, Deserialize)]
pub struct Note {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub sound: bool,
    /// The session it's about; none for one about several, or a release.
    #[serde(default)]
    pub address: Option<String>,
}

/// A notification the center still shows, as the window sent it: the
/// session it's about (none for one about several) and its id.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Shown {
    pub address: Option<String>,
    pub id: String,
}

/// One notification to take back: the session it was about, and its id.
#[derive(Debug, Clone, Deserialize)]
pub struct Sent {
    #[serde(default)]
    pub address: Option<String>,
    pub id: String,
}

/// The thread a session's notifications are grouped under; the ones about
/// several sessions, or a release, are Sheepy's own.
const OWN: &str = "sheepy";
const PREFIX: &str = "session:";

pub fn thread_of(address: Option<&str>) -> String {
    match address {
        Some(a) if !a.is_empty() => format!("{PREFIX}{a}"),
        _ => OWN.to_string(),
    }
}

/// The session a clicked notification was about, from its thread.
pub fn address_of_thread(thread: &str) -> Option<String> {
    thread
        .strip_prefix(PREFIX)
        .filter(|a| !a.is_empty())
        .map(str::to_string)
}

/// The notification's identifier: one per session and id, so the same news
/// sent again replaces itself rather than stacking up.
pub fn request_id(address: Option<&str>, id: &str) -> String {
    format!("{}|{id}", thread_of(address))
}

/// At most `n` characters, with an ellipsis when cut.
pub fn clip(s: &str, n: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= n {
        return s.to_string();
    }
    let mut out: String = s.chars().take(n.saturating_sub(1)).collect();
    out = out.trim_end().to_string();
    out.push('…');
    out
}

/// What macOS allows Sheepy, in the window's words: "allowed", "off" (the
/// person turned them off, or said no), "unasked", or "unknown".
pub fn status_name(code: isize) -> &'static str {
    match code {
        0 => "unasked",
        1 => "off",
        2..=4 => "allowed",
        _ => "unknown",
    }
}

/// System Settings, at this app's notifications.
pub fn settings_url(bundle: &str) -> String {
    format!("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={bundle}")
}

/// Whether a path is an app bundle's (what the notification center needs).
pub fn is_app_bundle(path: &str) -> bool {
    path.trim_end_matches('/').ends_with(".app")
}

/// What the commands say when Sheepy has no notification center of its own.
pub const UNSUPPORTED: &str = "unsupported";

/// An app's bundle, as macOS says it: its identifier (none for a bare
/// binary) and its folder.
#[derive(Debug, Clone, Default)]
pub struct Bundle {
    pub id: Option<String>,
    pub path: String,
}

/// A notification for the center, with every word and id decided here.
#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub id: String,
    pub title: String,
    pub body: String,
    pub thread: String,
    pub sound: bool,
}

/// A notification the center still shows.
#[derive(Debug, Clone)]
pub struct Delivered {
    pub id: String,
    pub thread: String,
}

/// The calls Sheepy makes on a notification center, with values decided
/// here: macOS's UNUserNotificationCenter takes them in center/mac.rs, and
/// the tests use a fake. Answers come later, on another thread.
pub trait Center: Send + Sync {
    fn bundle(&self) -> Bundle;
    /// Has `clicked` hear of a click, with the notification's thread; shows
    /// notifications while Sheepy is in front too (it only sends them when
    /// the person is elsewhere).
    fn listen(&self, clicked: fn(&str));
    /// Asks to alert, play sounds and badge (macOS prompts the first time);
    /// `done` gets whether that's allowed, and why not if macOS says.
    fn authorize(&self, done: Box<dyn Fn(bool, Option<String>) + Send>);
    /// Shows `request`; `done` gets the error if it couldn't.
    fn add(&self, request: &Request, done: Box<dyn Fn(Option<String>) + Send>);
    /// What's allowed, as macOS numbers it (`status_name`).
    fn settings(&self, done: Box<dyn Fn(isize) + Send>);
    fn remove(&self, ids: &[String]);
    fn delivered(&self, done: Box<dyn Fn(Vec<Delivered>) + Send>);
}

/// This build's notification center: macOS's, or none (center.rs).
type Platform = Option<&'static dyn Center>;

/// How long macOS may take to say what's allowed.
const STATUS_WAIT: Duration = Duration::from_secs(3);
/// macOS's prompt waits on the person: as long as they take, within reason.
const PROMPT_WAIT: Duration = Duration::from_secs(120);
/// What opens System Settings at a URL, on macOS.
const OPEN: &str = "/usr/bin/open";
/// What the window hears when a notification is clicked: the session's address, or null.
const OPENED: &str = "sheepy:notification-open";

/// What a click does with its notification's thread, once Sheepy has started (`init`).
type OpenSession = Box<dyn Fn(&str) + Send + Sync>;
static OPEN_SESSION: OnceLock<OpenSession> = OnceLock::new();

/// The center, if Sheepy may send its own: only an app started from its
/// bundle can (`tauri dev` and tests run a bare binary).
fn native(center: Platform) -> Platform {
    center.filter(|c| {
        let bundle = c.bundle();
        bundle.id.is_some() && is_app_bundle(&bundle.path)
    })
}

/// What the center shows for `note`: its words cut to fit, grouped by session.
fn request_of(note: &Note) -> Request {
    let address = note.address.as_deref();
    Request {
        id: request_id(address, &note.id),
        title: clip(&note.title, 120),
        body: clip(&note.body, 240),
        thread: thread_of(address),
        sound: note.sound,
    }
}

/// Shows `note` once it's allowed (the first time, macOS asks the person
/// first). Whether it was shown is only logged.
fn post(center: &'static dyn Center, note: &Note) {
    let request = request_of(note);
    center.authorize(Box::new(move |allowed, why| {
        if !allowed {
            let why = why.map(|w| format!(" ({w})")).unwrap_or_default();
            log::warn!(
                "notify: {} not shown: notifications aren't allowed{why}",
                request.id
            );
            return;
        }
        let id = request.id.clone();
        center.add(
            &request,
            Box::new(move |error| {
                if let Some(e) = error {
                    log::warn!("notify: {id} not shown: {e}");
                }
            }),
        );
    }));
}

/// What macOS allows Sheepy now, in the window's words.
fn status_now(center: &'static dyn Center) -> String {
    let (tx, rx) = mpsc::channel();
    center.settings(Box::new(move |code| {
        let _ = tx.send(code);
    }));
    let code = rx.recv_timeout(STATUS_WAIT);
    code.map(status_name).unwrap_or("unknown").to_string()
}

/// Asks the person (macOS's own prompt, the first time), then says where that left it.
fn ask(center: &'static dyn Center) -> String {
    let (tx, rx) = mpsc::channel();
    center.authorize(Box::new(move |_, _| {
        let _ = tx.send(());
    }));
    let _ = rx.recv_timeout(PROMPT_WAIT);
    status_now(center)
}

/// Takes back `sent`, and every notification still shown about `session`.
fn take_back(center: &'static dyn Center, sent: &[Sent], session: Option<&str>) {
    let ids: Vec<String> = sent
        .iter()
        .map(|s| request_id(s.address.as_deref(), &s.id))
        .collect();
    if !ids.is_empty() {
        center.remove(&ids);
    }
    let Some(session) = session else { return };
    let thread = thread_of(Some(session));
    center.delivered(Box::new(move |shown| {
        let ids: Vec<String> = shown
            .into_iter()
            .filter(|n| n.thread == thread)
            .map(|n| n.id)
            .collect();
        if !ids.is_empty() {
            center.remove(&ids);
        }
    }));
}

/// At launch, so a click that starts Sheepy still reaches it.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    let _ = OPEN_SESSION.set(Box::new(move |thread| open_from(&app, thread)));
    listen(center::PLATFORM);
}

fn listen(center: Platform) {
    if let Some(center) = native(center) {
        center.listen(clicked);
    }
}

/// A notification clicked: Sheepy comes to the front, and the window opens
/// the session its thread is about.
fn clicked(thread: &str) {
    if let Some(open) = OPEN_SESSION.get() {
        open(thread);
    }
}

fn open_from<R: Runtime>(app: &AppHandle<R>, thread: &str) {
    open_at(app.get_webview_window("main").as_ref(), thread, |address| {
        let _ = app.emit(OPENED, address);
    });
}

/// A click on a notification about `thread`: Sheepy's window brought up,
/// then the window told which session to open (`tell`, none for several).
fn open_at(window: Option<&impl Front>, thread: &str, tell: impl FnOnce(Option<String>)) {
    bring_up(window);
    tell(address_of_thread(thread));
}

/// What a click asks of Sheepy's window (a trait, so a test can see it asked).
trait Front {
    fn unminimize(&self) -> tauri::Result<()>;
    fn show(&self) -> tauri::Result<()>;
    fn set_focus(&self) -> tauri::Result<()>;
}

impl<R: Runtime> Front for tauri::WebviewWindow<R> {
    fn unminimize(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::unminimize(self)
    }
    fn show(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::show(self)
    }
    fn set_focus(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::set_focus(self)
    }
}

/// Sheepy's window, if it has one yet: out of the Dock, shown, and in front.
fn bring_up(window: Option<&impl Front>) {
    if let Some(window) = window {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Sends a notification; false when Sheepy can't (the window then uses the
/// plugin). Whether macOS showed it comes later, in Sheepy's log.
#[tauri::command]
pub fn notify_send(note: Note) -> bool {
    send(center::PLATFORM, &note)
}

fn send(center: Platform, note: &Note) -> bool {
    let Some(center) = native(center) else {
        return false;
    };
    post(center, note);
    true
}

/// What macOS allows Sheepy: "allowed", "off", "unasked", "unknown", or
/// "unsupported" when Sheepy can't send its own (the plugin's, then).
#[tauri::command]
pub async fn notify_status() -> String {
    answer(center::PLATFORM, status_now).await
}

/// Asks to send notifications (macOS prompts the first time), and says where that left it.
#[tauri::command]
pub async fn notify_request() -> String {
    answer(center::PLATFORM, ask).await
}

/// What `question` gets from the center, waited for off the async threads;
/// "unsupported" when Sheepy can't send its own.
async fn answer(center: Platform, question: fn(&'static dyn Center) -> String) -> String {
    let Some(center) = native(center) else {
        return UNSUPPORTED.into();
    };
    let answered = tauri::async_runtime::spawn_blocking(move || question(center)).await;
    answered.unwrap_or_else(|_| "unknown".into())
}

/// Opens System Settings at Sheepy's notifications, to turn them on.
#[tauri::command]
pub async fn notify_open_settings() -> Result<(), String> {
    open_settings(center::PLATFORM, OPEN).await
}

/// Runs `open` on the settings URL for this app's bundle.
async fn open_settings(center: Platform, open: &str) -> Result<(), String> {
    let Some(center) = center else {
        return Err("only on macOS".into());
    };
    let url = settings_url(&center.bundle().id.unwrap_or_default());
    let mut command = crate::hc::local_command(open);
    command.arg(url).stdin(Stdio::null());
    let out = crate::hc::output_local(&mut command)
        .await
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

/// What the center still shows of Sheepy's, so the window can take back
/// what went stale while Sheepy wasn't running; none when Sheepy can't send
/// its own.
#[tauri::command]
pub async fn notify_delivered() -> Vec<Shown> {
    shown(center::PLATFORM).await
}

async fn shown(center: Platform) -> Vec<Shown> {
    let Some(center) = native(center) else {
        return vec![];
    };
    let listed = tauri::async_runtime::spawn_blocking(move || shown_now(center)).await;
    listed.unwrap_or_default()
}

/// The center's list, as the window's ids (`request_id` undone); nothing if
/// it doesn't answer within STATUS_WAIT. Ones not made by request_id are left out.
fn shown_now(center: &'static dyn Center) -> Vec<Shown> {
    let (tx, rx) = mpsc::channel();
    center.delivered(Box::new(move |all| {
        let _ = tx.send(all);
    }));
    let all = rx.recv_timeout(STATUS_WAIT).unwrap_or_default();
    all.iter()
        .filter_map(|d| {
            let (thread, id) = d.id.split_once('|')?;
            (thread == OWN || thread.starts_with(PREFIX)).then(|| Shown {
                address: address_of_thread(thread),
                id: id.to_string(),
            })
        })
        .collect()
}

/// Takes back notifications that are stale: questions answered, and
/// (`session`) every one about a session the person has just opened.
#[tauri::command]
pub fn notify_withdraw(sent: Vec<Sent>, session: Option<String>) {
    withdraw(center::PLATFORM, &sent, session.as_deref());
}

fn withdraw(center: Platform, sent: &[Sent], session: Option<&str>) {
    if let Some(center) = native(center) {
        take_back(center, sent, session);
    }
}

#[cfg(test)]
mod tests;
