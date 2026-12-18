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

mod center;

// The notes, and the words and ids below them, are read by center/mac.rs,
// which only macOS builds: elsewhere only the tests use them.

/// A notification for the Mac, as the window decided it (src/lib/notify.js).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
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
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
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

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn thread_of(address: Option<&str>) -> String {
    match address {
        Some(a) if !a.is_empty() => format!("{PREFIX}{a}"),
        _ => OWN.to_string(),
    }
}

/// The session a clicked notification was about, from its thread.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn address_of_thread(thread: &str) -> Option<String> {
    thread
        .strip_prefix(PREFIX)
        .filter(|a| !a.is_empty())
        .map(str::to_string)
}

/// The notification's identifier: one per session and id, so the same news
/// sent again replaces itself rather than stacking up.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn request_id(address: Option<&str>, id: &str) -> String {
    format!("{}|{id}", thread_of(address))
}

/// At most `n` characters, with an ellipsis when cut.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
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
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn status_name(code: isize) -> &'static str {
    match code {
        0 => "unasked",
        1 => "off",
        2..=4 => "allowed",
        _ => "unknown",
    }
}

/// System Settings, at this app's notifications.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn settings_url(bundle: &str) -> String {
    format!("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={bundle}")
}

/// Whether a path is an app bundle's (what the notification center needs).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn is_app_bundle(path: &str) -> bool {
    path.trim_end_matches('/').ends_with(".app")
}

/// What the commands say when Sheepy has no notification center of its own.
pub const UNSUPPORTED: &str = "unsupported";

pub fn init(app: &tauri::AppHandle) {
    center::init(app);
}

/// Whether Sheepy sends its own notifications (an app on macOS started from
/// its bundle); if not, the window uses the notification plugin.
#[tauri::command]
pub fn notify_native() -> bool {
    center::native()
}

/// Sends a notification; false when Sheepy can't (the window then uses the
/// plugin). Whether macOS showed it comes later, in Sheepy's log.
#[tauri::command]
pub fn notify_send(note: Note) -> bool {
    center::send(&note)
}

/// What macOS allows Sheepy: "allowed", "off", "unasked", "unknown", or
/// "unsupported" when Sheepy can't send its own (the plugin's, then).
#[tauri::command]
pub async fn notify_status() -> String {
    center::status().await
}

/// Asks to send notifications (macOS prompts the first time), and says where that left it.
#[tauri::command]
pub async fn notify_request() -> String {
    center::request().await
}

/// Opens System Settings at Sheepy's notifications, to turn them on.
#[tauri::command]
pub async fn notify_open_settings() -> Result<(), String> {
    center::open_settings().await
}

/// Takes back notifications that are stale: questions answered, and
/// (`session`) every one about a session the person has just opened.
#[tauri::command]
pub fn notify_withdraw(sent: Vec<Sent>, session: Option<String>) {
    center::withdraw(&sent, session.as_deref());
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
    fn without_a_bundle_the_window_uses_the_plugin() {
        // Tests run as a bare binary, not from an app bundle (and on Linux,
        // without macOS's notification center at all).
        assert!(!notify_native());
        assert!(!notify_send(Note {
            id: "t3n:0".into(),
            title: "t".into(),
            body: String::new(),
            sound: false,
            address: None
        }));
        notify_withdraw(vec![], Some("t3n".into()));
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert_eq!(rt.block_on(notify_status()), UNSUPPORTED);
        assert_eq!(rt.block_on(notify_request()), UNSUPPORTED);
        if !cfg!(target_os = "macos") {
            assert_eq!(
                rt.block_on(notify_open_settings()),
                Err("only on macOS".to_string())
            );
        }
    }
}
