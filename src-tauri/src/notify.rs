//! Notifications through macOS's own notification center
//! (UNUserNotificationCenter), so they show as Sheepy's, group by session,
//! and can be taken back once they're stale (docs/design/notifications.md).
//!
//! The notification plugin's older macOS API (NSUserNotification) never
//! registers the app with Notification Center, so its banners don't show.
//! The notification center only works for an app started from its bundle;
//! anywhere else (`tauri dev`, tests) `notify_native` says no and the window
//! falls back to the plugin.

use serde::Deserialize;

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

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, ProtocolObject};
    use objc2::{AllocAnyThread, define_class, msg_send};
    use objc2_foundation::{NSArray, NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::ptr::NonNull;
    use std::sync::OnceLock;
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::{AppHandle, Emitter, Manager};

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static NATIVE: OnceLock<bool> = OnceLock::new();

    pub fn native() -> bool {
        *NATIVE.get_or_init(|| {
            let bundle = NSBundle::mainBundle();
            bundle.bundleIdentifier().is_some() && is_app_bundle(&bundle.bundlePath().to_string())
        })
    }

    define_class!(
        // Shows Sheepy's notifications even while it's in front (it only
        // sends them when the person is elsewhere), and opens the session
        // one was about when it's clicked.
        #[unsafe(super(NSObject))]
        #[name = "SheepyNotificationDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                handler.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                handler: &block2::DynBlock<dyn Fn()>,
            ) {
                let thread = response
                    .notification()
                    .request()
                    .content()
                    .threadIdentifier()
                    .to_string();
                if let Some(app) = APP.get() {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.unminimize();
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                    let _ = app.emit("sheepy:notification-open", address_of_thread(&thread));
                }
                handler.call(());
            }
        }
    );

    /// At launch, so a click that starts Sheepy still reaches it.
    pub fn init(app: &AppHandle) {
        let _ = APP.set(app.clone());
        if !native() {
            return;
        }
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
        UNUserNotificationCenter::currentNotificationCenter()
            .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds its delegate weakly; this one lives as long as Sheepy.
        std::mem::forget(delegate);
    }

    pub fn send(note: &Note) {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&clip(&note.title, 120)));
        content.setBody(&NSString::from_str(&clip(&note.body, 240)));
        content.setThreadIdentifier(&NSString::from_str(&thread_of(note.address.as_deref())));
        if note.sound {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let id = request_id(note.address.as_deref(), &note.id);
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&id),
            &content,
            None,
        );
        // The first time, macOS asks the person; after that it answers at once.
        let ask = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            if !granted.as_bool() {
                let why = unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string());
                log::warn!(
                    "notify: {id} not shown: notifications aren't allowed{}",
                    why.map(|w| format!(" ({w})")).unwrap_or_default()
                );
                return;
            }
            let id = id.clone();
            let done = RcBlock::new(move |error: *mut NSError| {
                if let Some(e) = unsafe { error.as_ref() } {
                    log::warn!("notify: {id} not shown: {}", e.localizedDescription());
                }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .addNotificationRequest_withCompletionHandler(&request, Some(&done));
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert
                    | UNAuthorizationOptions::Sound
                    | UNAuthorizationOptions::Badge,
                &ask,
            );
    }

    /// What macOS allows Sheepy now (it answers on another thread).
    pub fn status() -> String {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(
            move |settings: NonNull<objc2_user_notifications::UNNotificationSettings>| {
                let _ = tx.send(unsafe { settings.as_ref() }.authorizationStatus().0);
            },
        );
        UNUserNotificationCenter::currentNotificationCenter()
            .getNotificationSettingsWithCompletionHandler(&block);
        rx.recv_timeout(Duration::from_secs(3))
            .map(status_name)
            .unwrap_or("unknown")
            .to_string()
    }

    /// Asks the person (macOS's own prompt, the first time), then says where that left it.
    pub fn request() -> String {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |_granted: Bool, _error: *mut NSError| {
            let _ = tx.send(());
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert
                    | UNAuthorizationOptions::Sound
                    | UNAuthorizationOptions::Badge,
                &block,
            );
        // The prompt waits on the person: as long as they take, within reason.
        let _ = rx.recv_timeout(Duration::from_secs(120));
        status()
    }

    pub fn bundle_id() -> Option<String> {
        NSBundle::mainBundle()
            .bundleIdentifier()
            .map(|b| b.to_string())
    }

    pub fn withdraw(sent: &[Sent], session: Option<&str>) {
        let center = UNUserNotificationCenter::currentNotificationCenter();
        if !sent.is_empty() {
            let ids: Vec<Retained<NSString>> = sent
                .iter()
                .map(|s| NSString::from_str(&request_id(s.address.as_deref(), &s.id)))
                .collect();
            center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&ids));
        }
        let Some(session) = session else { return };
        let thread = thread_of(Some(session));
        let block = RcBlock::new(move |list: NonNull<NSArray<UNNotification>>| {
            let list = unsafe { list.as_ref() };
            let ids: Vec<Retained<NSString>> = list
                .iter()
                .filter(|n| n.request().content().threadIdentifier().to_string() == thread)
                .map(|n| n.request().identifier())
                .collect();
            if !ids.is_empty() {
                UNUserNotificationCenter::currentNotificationCenter()
                    .removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(
                        &ids,
                    ));
            }
        });
        center.getDeliveredNotificationsWithCompletionHandler(&block);
    }
}

#[cfg(target_os = "macos")]
pub fn init(app: &tauri::AppHandle) {
    mac::init(app);
}
#[cfg(not(target_os = "macos"))]
pub fn init(_app: &tauri::AppHandle) {}

/// Whether Sheepy sends its own notifications (an app on macOS started from
/// its bundle); if not, the window uses the notification plugin.
#[tauri::command]
pub fn notify_native() -> bool {
    #[cfg(target_os = "macos")]
    return mac::native();
    #[cfg(not(target_os = "macos"))]
    false
}

/// Sends a notification; false when Sheepy can't (the window then uses the
/// plugin). Whether macOS showed it comes later, in Sheepy's log.
#[tauri::command]
pub fn notify_send(note: Note) -> bool {
    #[cfg(target_os = "macos")]
    if mac::native() {
        mac::send(&note);
        return true;
    }
    let _ = note;
    false
}

/// What macOS allows Sheepy: "allowed", "off", "unasked", "unknown", or
/// "unsupported" when Sheepy can't send its own (the plugin's, then).
#[tauri::command]
pub async fn notify_status() -> String {
    #[cfg(target_os = "macos")]
    if mac::native() {
        return tauri::async_runtime::spawn_blocking(mac::status)
            .await
            .unwrap_or_else(|_| "unknown".into());
    }
    "unsupported".into()
}

/// Asks to send notifications (macOS prompts the first time), and says where that left it.
#[tauri::command]
pub async fn notify_request() -> String {
    #[cfg(target_os = "macos")]
    if mac::native() {
        return tauri::async_runtime::spawn_blocking(mac::request)
            .await
            .unwrap_or_else(|_| "unknown".into());
    }
    "unsupported".into()
}

/// Opens System Settings at Sheepy's notifications, to turn them on.
#[tauri::command]
pub async fn notify_open_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let url = settings_url(&mac::bundle_id().unwrap_or_default());
        let out = crate::hc::output_local(
            crate::hc::local_command("/usr/bin/open")
                .arg(url)
                .stdin(std::process::Stdio::null()),
        )
        .await
        .map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }
    #[cfg(not(target_os = "macos"))]
    Err("only on macOS".into())
}

/// Takes back notifications that are stale: questions answered, and
/// (`session`) every one about a session the person has just opened.
#[tauri::command]
pub fn notify_withdraw(sent: Vec<Sent>, session: Option<String>) {
    #[cfg(target_os = "macos")]
    if mac::native() {
        mac::withdraw(&sent, session.as_deref());
    }
    let _ = (sent, session);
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
    }

    #[test]
    fn without_a_bundle_the_window_uses_the_plugin() {
        // Tests run as a bare binary, not from an app bundle.
        assert!(!notify_native());
        assert!(!notify_send(Note {
            id: "q".into(),
            title: "t".into(),
            body: String::new(),
            sound: false,
            address: None
        }));
        notify_withdraw(vec![], Some("t3n".into()));
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert_eq!(rt.block_on(notify_status()), "unsupported");
        assert_eq!(rt.block_on(notify_request()), "unsupported");
    }
}
