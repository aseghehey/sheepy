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
    // Sheepy Shadow tells nothing on the Mac: the person's own Sheepy does.
    // Taken as sent, so the window doesn't send it another way.
    if crate::hc::shadow() {
        return true;
    }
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
mod tests {
    use super::*;

    #[test]
    fn threads_group_by_session() {
        assert_eq!(thread_of(Some("devdesk/t7q")), "session:devdesk/t7q");
        assert_eq!(thread_of(Some("")), "sheepy");
        assert_eq!(thread_of(None), "sheepy");
    }

    #[test]
    fn a_click_finds_its_session() {
        assert_eq!(address_of_thread("session:t3n").as_deref(), Some("t3n"));
        assert_eq!(
            address_of_thread("session:devdesk/t7q").as_deref(),
            Some("devdesk/t7q")
        );
        // Several sessions, a release, or someone else's thread: no session.
        assert_eq!(address_of_thread("sheepy"), None);
        assert_eq!(address_of_thread("session:"), None);
        assert_eq!(address_of_thread(""), None);
        assert_eq!(
            address_of_thread(&thread_of(Some("a/b"))).as_deref(),
            Some("a/b")
        );
    }

    #[test]
    fn ids_are_per_session_and_stable() {
        assert_eq!(request_id(Some("t3n"), "q1"), "session:t3n|q1");
        assert_ne!(request_id(Some("t3n"), "q1"), request_id(Some("t3p"), "q1"));
        assert_eq!(request_id(None, "release:v1"), "sheepy|release:v1");
        assert_eq!(request_id(Some("t3n"), "q1"), request_id(Some("t3n"), "q1"));
    }

    #[test]
    fn clip_cuts_long_text_on_characters() {
        assert_eq!(clip("  short  ", 10), "short");
        assert_eq!(clip("abcdef", 6), "abcdef");
        assert_eq!(clip("abcdefg", 6), "abcde…");
        assert_eq!(clip("ab cdefg", 4), "ab…");
        // Not on bytes: no panic in the middle of a character.
        assert_eq!(clip("ééééé", 3), "éé…");
        assert_eq!(clip("", 5), "");
        assert_eq!(clip("abc", 0), "…");
    }

    #[test]
    fn what_macos_allows_in_words() {
        assert_eq!(status_name(0), "unasked");
        assert_eq!(status_name(1), "off");
        // Authorized, provisional (quietly), ephemeral: all may send.
        assert_eq!(status_name(2), "allowed");
        assert_eq!(status_name(3), "allowed");
        assert_eq!(status_name(4), "allowed");
        assert_eq!(status_name(5), "unknown");
        assert_eq!(status_name(-1), "unknown");
    }

    #[test]
    fn settings_open_at_this_app() {
        assert_eq!(
            settings_url("dev.sheepy.chat"),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=dev.sheepy.chat"
        );
    }

    #[test]
    fn only_an_app_bundle_has_a_notification_center() {
        assert!(is_app_bundle("/Applications/Sheepy.app"));
        assert!(is_app_bundle(
            "/Volumes/x/target/debug/bundle/macos/Sheepy Dev.app/"
        ));
        assert!(!is_app_bundle("/Volumes/x/target/debug"));
        assert!(!is_app_bundle(""));
    }

    #[test]
    fn notes_from_the_window_parse() {
        let n: Note = serde_json::from_str(
            r#"{"id":"q1","title":"shop needs you","body":"Tea?","sound":true,"address":"t3n"}"#,
        )
        .unwrap();
        assert_eq!(
            (n.id.as_str(), n.sound, n.address.as_deref()),
            ("q1", true, Some("t3n"))
        );
        let n: Note =
            serde_json::from_str(r#"{"id":"done:1","title":"2 sessions are done","address":null}"#)
                .unwrap();
        assert_eq!((n.body.as_str(), n.sound, n.address), ("", false, None));
        let s: Vec<Sent> =
            serde_json::from_str(r#"[{"address":"t3n","id":"q1"},{"id":"x"}]"#).unwrap();
        assert_eq!(s[1].address, None);
        // Ids are text: the window makes a Codex question's number part of
        // one ("t3n:0", src/lib/notify.js), as a number is refused here.
        let n: Note =
            serde_json::from_str(r#"{"id":"t3n:0","title":"t","address":"t3n"}"#).unwrap();
        assert_eq!(n.id, "t3n:0");
        assert!(serde_json::from_str::<Note>(r#"{"id":0,"title":"t"}"#).is_err());
    }

    #[test]
    fn without_a_center_the_window_uses_the_plugin() {
        // CI builds on Linux, without macOS's notification center.
        if cfg!(target_os = "macos") {
            return;
        }
        assert!(!notify_send(note("t3n:ask:0", Some("t3n"))));
        notify_withdraw(vec![], Some("t3n".into()));
        let rt = runtime();
        assert_eq!(rt.block_on(notify_status()), UNSUPPORTED);
        assert_eq!(rt.block_on(notify_request()), UNSUPPORTED);
        assert_eq!(
            rt.block_on(notify_open_settings()),
            Err("only on macOS".to_string())
        );
    }

    // ---- What Sheepy asks of a center, on a fake one ----

    /// A notification center that answers at once, as told, and keeps what it was asked.
    #[derive(Default)]
    struct Fake {
        bundle: Bundle,
        /// Authorization: refused, with macOS's reason, when set.
        refused: Option<Option<String>>,
        /// Adding a notification: this error, when set.
        error: Option<String>,
        /// What's allowed, as macOS numbers it; never answered when None.
        status: Option<isize>,
        shown: Vec<Delivered>,
        asked: Mutex<Vec<String>>,
        added: Mutex<Vec<Request>>,
    }

    use std::sync::Mutex;

    impl Fake {
        fn asked(&self, what: impl Into<String>) {
            self.asked.lock().unwrap().push(what.into());
        }
        fn calls(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl Center for Fake {
        fn bundle(&self) -> Bundle {
            self.bundle.clone()
        }
        fn listen(&self, _clicked: fn(&str)) {
            self.asked("listen");
        }
        fn authorize(&self, done: Box<dyn Fn(bool, Option<String>) + Send>) {
            self.asked("authorize");
            match &self.refused {
                Some(why) => done(false, why.clone()),
                None => done(true, None),
            }
        }
        fn add(&self, request: &Request, done: Box<dyn Fn(Option<String>) + Send>) {
            self.asked("add");
            self.added.lock().unwrap().push(request.clone());
            done(self.error.clone());
        }
        fn settings(&self, done: Box<dyn Fn(isize) + Send>) {
            self.asked("settings");
            if let Some(code) = self.status {
                done(code);
            }
        }
        fn remove(&self, ids: &[String]) {
            self.asked(format!("remove {}", ids.join(" ")));
        }
        fn delivered(&self, done: Box<dyn Fn(Vec<Delivered>) + Send>) {
            self.asked("delivered");
            done(self.shown.clone());
        }
    }

    /// Sheepy as an app started from its bundle.
    fn app_bundle() -> Bundle {
        Bundle {
            id: Some("dev.sheepy.chat".into()),
            path: "/Applications/Sheepy.app".into(),
        }
    }

    /// `fake` as this build's center (it lives as long as the tests).
    fn platform(fake: Fake) -> (&'static Fake, Platform) {
        let fake: &'static Fake = Box::leak(Box::new(fake));
        (fake, Some(fake))
    }

    fn native_fake(more: Fake) -> (&'static Fake, Platform) {
        platform(Fake {
            bundle: app_bundle(),
            ..more
        })
    }

    fn note(id: &str, address: Option<&str>) -> Note {
        Note {
            id: id.into(),
            title: "shop needs you".into(),
            body: "Tea or coffee?".into(),
            sound: true,
            address: address.map(str::to_string),
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn only_an_app_started_from_its_bundle_sends_its_own() {
        let bare = Bundle {
            id: None,
            path: "/Applications/Sheepy.app".into(),
        };
        let unbundled = Bundle {
            id: Some("dev.sheepy.chat".into()),
            path: "/x/target/debug".into(),
        };
        for bundle in [bare, unbundled] {
            let (fake, center) = platform(Fake {
                bundle,
                ..Fake::default()
            });
            assert!(!send(center, &note("q1", Some("t3n"))));
            withdraw(
                center,
                &[Sent {
                    address: None,
                    id: "q1".into(),
                }],
                Some("t3n"),
            );
            listen(center);
            assert_eq!(runtime().block_on(answer(center, status_now)), UNSUPPORTED);
            assert_eq!(
                fake.calls(),
                Vec::<String>::new(),
                "nothing asked of its center"
            );
        }
        assert!(native(native_fake(Fake::default()).1).is_some());
    }

    #[test]
    fn a_note_is_shown_once_allowed_with_its_words_cut_and_grouped_by_session() {
        let (fake, center) = native_fake(Fake::default());
        let long = Note {
            title: "t".repeat(130),
            body: "b".repeat(250),
            ..note("t3n:ask:0", Some("t3n"))
        };
        assert!(send(center, &long));
        assert_eq!(fake.calls(), ["authorize", "add"]);
        let added = fake.added.lock().unwrap();
        assert_eq!(
            added[0],
            Request {
                id: "session:t3n|t3n:ask:0".into(),
                title: format!("{}…", "t".repeat(119)),
                body: format!("{}…", "b".repeat(239)),
                thread: "session:t3n".into(),
                sound: true,
            }
        );
    }

    #[test]
    fn a_note_not_allowed_or_refused_is_only_logged() {
        for refused in [Some("Notifications are not allowed".to_string()), None] {
            let (fake, center) = native_fake(Fake {
                refused: Some(refused),
                ..Fake::default()
            });
            assert!(
                send(center, &note("q1", None)),
                "sent: whether it shows comes later"
            );
            assert_eq!(fake.calls(), ["authorize"], "not added");
        }
        let (fake, center) = native_fake(Fake {
            error: Some("too many".into()),
            ..Fake::default()
        });
        assert!(send(center, &note("q1", None)));
        assert_eq!(fake.calls(), ["authorize", "add"]);
    }

    #[test]
    fn what_macos_allows_and_asking_for_it() {
        let rt = runtime();
        let (fake, center) = native_fake(Fake {
            status: Some(2),
            ..Fake::default()
        });
        assert_eq!(rt.block_on(answer(center, status_now)), "allowed");
        assert_eq!(fake.calls(), ["settings"]);
        let (fake, center) = native_fake(Fake {
            status: Some(1),
            refused: Some(None),
            ..Fake::default()
        });
        assert_eq!(
            rt.block_on(answer(center, ask)),
            "off",
            "asked, then where that left it"
        );
        assert_eq!(fake.calls(), ["authorize", "settings"]);
        // No answer from macOS: unknown.
        let (_, center) = native_fake(Fake::default());
        assert_eq!(status_now(center.unwrap()), "unknown");
    }

    #[test]
    fn stale_notifications_and_a_sessions_are_taken_back() {
        let shown = [
            ("session:t3n|q1", "session:t3n"),
            ("session:t3n|done:5", "session:t3n"),
            ("session:t9|q1", "session:t9"),
        ]
        .map(|(id, thread)| Delivered {
            id: id.into(),
            thread: thread.into(),
        })
        .to_vec();
        let (fake, center) = native_fake(Fake {
            shown,
            ..Fake::default()
        });
        let sent = [
            Sent {
                address: Some("t9".into()),
                id: "q1".into(),
            },
            Sent {
                address: None,
                id: "release:v2".into(),
            },
        ];
        withdraw(center, &sent, Some("t3n"));
        assert_eq!(
            fake.calls(),
            [
                "remove session:t9|q1 sheepy|release:v2",
                "delivered",
                "remove session:t3n|q1 session:t3n|done:5"
            ]
        );
        // Nothing sent and nothing shown about the session: nothing removed.
        let (fake, center) = native_fake(Fake::default());
        withdraw(center, &[], Some("t3n"));
        withdraw(center, &[], None);
        assert_eq!(fake.calls(), ["delivered"]);
    }

    #[test]
    fn system_settings_open_at_this_apps_page() {
        let home = crate::hc::fake::Home::new();
        let open = home.write("open", "#!/bin/sh\necho \"$1\" > \"$0.url\"\n");
        let fails = home.write("fails", "#!/bin/sh\necho 'no such app' >&2\nexit 1\n");
        for program in [&open, &fails] {
            std::fs::set_permissions(program, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
        }
        let rt = runtime();
        let (_, center) = native_fake(Fake::default());
        assert_eq!(
            rt.block_on(open_settings(center, open.to_str().unwrap())),
            Ok(())
        );
        assert_eq!(
            std::fs::read_to_string(home.join("open.url"))
                .unwrap()
                .trim(),
            settings_url("dev.sheepy.chat")
        );
        assert_eq!(
            rt.block_on(open_settings(center, fails.to_str().unwrap())),
            Err("no such app".into())
        );
        assert_eq!(
            rt.block_on(open_settings(None, OPEN)),
            Err("only on macOS".into())
        );
    }

    /// A window that keeps what was asked of it, in order.
    #[derive(Default)]
    struct Window(std::cell::RefCell<Vec<&'static str>>);

    impl Front for Window {
        fn unminimize(&self) -> tauri::Result<()> {
            self.0.borrow_mut().push("unminimize");
            Ok(())
        }
        fn show(&self) -> tauri::Result<()> {
            self.0.borrow_mut().push("show");
            Ok(())
        }
        fn set_focus(&self) -> tauri::Result<()> {
            self.0.borrow_mut().push("set_focus");
            Ok(())
        }
    }

    #[test]
    fn a_click_brings_the_window_up_then_opens_its_session() {
        let window = Window::default();
        let mut told = vec![];
        open_at(Some(&window), "session:t3n", |address| told.push(address));
        assert_eq!(*window.0.borrow(), ["unminimize", "show", "set_focus"]);
        assert_eq!(told, [Some("t3n".to_string())]);
    }

    #[test]
    fn what_the_center_still_shows_comes_back_as_the_window_sent_it() {
        let rt = runtime();
        let (_, center) = native_fake(Fake {
            shown: vec![
                Delivered {
                    id: request_id(Some("devdesk/t1"), "devdesk/t1:ask:0"),
                    thread: thread_of(Some("devdesk/t1")),
                },
                Delivered {
                    id: request_id(None, "a:done:1,b:done:2"),
                    thread: OWN.into(),
                },
                Delivered {
                    id: "not one of Sheepy's".into(),
                    thread: "x".into(),
                },
            ],
            ..Fake::default()
        });
        assert_eq!(
            rt.block_on(shown(center)),
            [
                Shown {
                    address: Some("devdesk/t1".into()),
                    id: "devdesk/t1:ask:0".into()
                },
                Shown {
                    address: None,
                    id: "a:done:1,b:done:2".into()
                },
            ]
        );
        // Without a center of Sheepy's own (`tauri dev`, Linux): nothing.
        assert_eq!(rt.block_on(shown(None)), []);
        let (_, bare) = platform(Fake::default());
        assert_eq!(rt.block_on(shown(bare)), []);
    }

    #[test]
    fn a_click_brings_the_window_out_of_the_dock_shown_and_in_front() {
        let window = Window::default();
        bring_up(Some(&window));
        assert_eq!(*window.0.borrow(), ["unminimize", "show", "set_focus"]);
        bring_up(None::<&Window>); // no window yet: nothing to bring up
    }

    #[test]
    fn a_click_brings_sheepy_up_at_its_session() {
        use tauri::Listener;
        let app = tauri::test::mock_app();
        // The window it brings up.
        tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (tx, rx) = mpsc::channel();
        app.listen_any(OPENED, move |e| {
            let _ = tx.send(e.payload().to_string());
        });
        // Before Sheepy has started, a click reaches nothing.
        clicked("session:t9");
        init(app.handle());
        clicked("session:t3n");
        clicked("sheepy");
        assert_eq!(
            rx.recv_timeout(crate::hc::fake::PATIENT).unwrap(),
            "\"t3n\""
        );
        assert_eq!(
            rx.recv_timeout(crate::hc::fake::PATIENT).unwrap(),
            "null",
            "about several sessions: none"
        );
        // A center of Sheepy's own is told whom to tell of clicks.
        let (fake, center) = native_fake(Fake::default());
        listen(center);
        assert_eq!(fake.calls(), ["listen"]);
    }
}
