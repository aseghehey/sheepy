//! Notifications through macOS's own notification center
//! (UNUserNotificationCenter), for an app started from its bundle. Only
//! macOS builds this file (center.rs), so CI's Linux build never measures
//! it, and scripts/rust-coverage.mjs counts its lines as untested. The words
//! and ids it uses are in notify.rs, where the Linux tests reach them.

use crate::notify::{
    Note, Sent, UNSUPPORTED, address_of_thread, clip, is_app_bundle, request_id, settings_url,
    status_name, thread_of,
};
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

fn post(note: &Note) {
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
fn status_now() -> String {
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
fn ask() -> String {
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
    status_now()
}

fn bundle_id() -> Option<String> {
    NSBundle::mainBundle()
        .bundleIdentifier()
        .map(|b| b.to_string())
}

fn take_back(sent: &[Sent], session: Option<&str>) {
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
                .removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&ids));
        }
    });
    center.getDeliveredNotificationsWithCompletionHandler(&block);
}

/// Sends `note` from Sheepy's own center; false when Sheepy can't (not
/// started from its bundle), and the window then uses the plugin.
pub fn send(note: &Note) -> bool {
    if !native() {
        return false;
    }
    post(note);
    true
}

/// What macOS allows Sheepy, or "unsupported" when Sheepy can't send its own.
pub async fn status() -> String {
    if !native() {
        return UNSUPPORTED.into();
    }
    tauri::async_runtime::spawn_blocking(status_now)
        .await
        .unwrap_or_else(|_| "unknown".into())
}

/// Asks to send notifications (macOS prompts the first time), and says where that left it.
pub async fn request() -> String {
    if !native() {
        return UNSUPPORTED.into();
    }
    tauri::async_runtime::spawn_blocking(ask)
        .await
        .unwrap_or_else(|_| "unknown".into())
}

/// Opens System Settings at Sheepy's notifications.
pub async fn open_settings() -> Result<(), String> {
    let url = settings_url(&bundle_id().unwrap_or_default());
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

/// Takes back delivered notifications: `sent`, and every one about `session`.
pub fn withdraw(sent: &[Sent], session: Option<&str>) {
    if native() {
        take_back(sent, session);
    }
}
