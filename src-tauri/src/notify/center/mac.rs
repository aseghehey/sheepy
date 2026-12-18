//! macOS's own notification center (UNUserNotificationCenter), for an app
//! started from its bundle. Only macOS builds this file (center.rs), so
//! CI's Linux build never measures it, and scripts/rust-coverage.mjs counts
//! its lines as untested. So it only passes on calls whose values notify.rs
//! decided, where the Linux tests reach them.

use crate::notify::{Bundle, Center, Delivered, Request};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, ProtocolObject};
use objc2::{AllocAnyThread, define_class, msg_send};
use objc2_foundation::{NSArray, NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use std::ptr::NonNull;
use std::sync::OnceLock;

pub const PLATFORM: Option<&'static dyn Center> = Some(&Mac);

struct Mac;

/// Who hears of a click (`Center::listen`).
static CLICKED: OnceLock<fn(&str)> = OnceLock::new();

define_class!(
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
            let content = response.notification().request().content();
            if let Some(clicked) = CLICKED.get() {
                clicked(&content.threadIdentifier().to_string());
            }
            handler.call(());
        }
    }
);

fn center() -> Retained<UNUserNotificationCenter> {
    UNUserNotificationCenter::currentNotificationCenter()
}

fn described(error: *mut NSError) -> Option<String> {
    unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string())
}

fn strings(texts: &[String]) -> Retained<NSArray<NSString>> {
    let all: Vec<Retained<NSString>> = texts.iter().map(|t| NSString::from_str(t)).collect();
    NSArray::from_retained_slice(&all)
}

impl Center for Mac {
    fn bundle(&self) -> Bundle {
        let bundle = NSBundle::mainBundle();
        let id = bundle.bundleIdentifier().map(|b| b.to_string());
        Bundle {
            id,
            path: bundle.bundlePath().to_string(),
        }
    }

    fn listen(&self, clicked: fn(&str)) {
        let _ = CLICKED.set(clicked);
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
        center().setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds its delegate weakly; this one lives as long as Sheepy.
        std::mem::forget(delegate);
    }

    fn authorize(&self, done: Box<dyn Fn(bool, Option<String>) + Send>) {
        let block = RcBlock::new(move |allowed: Bool, error: *mut NSError| {
            done(allowed.as_bool(), described(error))
        });
        let options = UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Sound
            | UNAuthorizationOptions::Badge;
        center().requestAuthorizationWithOptions_completionHandler(options, &block);
    }

    fn add(&self, request: &Request, done: Box<dyn Fn(Option<String>) + Send>) {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&request.title));
        content.setBody(&NSString::from_str(&request.body));
        content.setThreadIdentifier(&NSString::from_str(&request.thread));
        if request.sound {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let id = NSString::from_str(&request.id);
        let request =
            UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
        let block = RcBlock::new(move |error: *mut NSError| done(described(error)));
        center().addNotificationRequest_withCompletionHandler(&request, Some(&block));
    }

    fn settings(&self, done: Box<dyn Fn(isize) + Send>) {
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            done(unsafe { settings.as_ref() }.authorizationStatus().0)
        });
        center().getNotificationSettingsWithCompletionHandler(&block);
    }

    fn remove(&self, ids: &[String]) {
        center().removeDeliveredNotificationsWithIdentifiers(&strings(ids));
    }

    fn delivered(&self, done: Box<dyn Fn(Vec<Delivered>) + Send>) {
        let block = RcBlock::new(move |shown: NonNull<NSArray<UNNotification>>| {
            let shown = unsafe { shown.as_ref() }.iter().map(|n| {
                let request = n.request();
                let thread = request.content().threadIdentifier().to_string();
                Delivered {
                    id: request.identifier().to_string(),
                    thread,
                }
            });
            done(shown.collect())
        });
        center().getDeliveredNotificationsWithCompletionHandler(&block);
    }
}
