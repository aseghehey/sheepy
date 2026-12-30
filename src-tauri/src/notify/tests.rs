//! notify.rs's tests: notes grouped and cut as macOS allows, sent or only
//! logged, taken back when stale, and a click bringing up its session.

use super::*;

#[test]
fn threads_group_by_session() {
    assert_eq!(thread_of(Some("devhost/t7q")), "session:devhost/t7q");
    assert_eq!(thread_of(Some("")), "sheepy");
    assert_eq!(thread_of(None), "sheepy");
}

#[test]
fn a_click_finds_its_session() {
    assert_eq!(address_of_thread("session:t3n").as_deref(), Some("t3n"));
    assert_eq!(
        address_of_thread("session:devhost/t7q").as_deref(),
        Some("devhost/t7q")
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
    let s: Vec<Sent> = serde_json::from_str(r#"[{"address":"t3n","id":"q1"},{"id":"x"}]"#).unwrap();
    assert_eq!(s[1].address, None);
    // Ids are text: the window makes a Codex question's number part of
    // one ("t3n:0", src/lib/notify.js), as a number is refused here.
    let n: Note = serde_json::from_str(r#"{"id":"t3n:0","title":"t","address":"t3n"}"#).unwrap();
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
                id: request_id(Some("devhost/t1"), "devhost/t1:ask:0"),
                thread: thread_of(Some("devhost/t1")),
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
                address: Some("devhost/t1".into()),
                id: "devhost/t1:ask:0".into()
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
