//! The window never leaves Sheepy. A link the window's own code doesn't
//! handle (one dragged and dropped on the page, a click with a modifier,
//! a relative link's default) would otherwise load in place of the app:
//! "http://localhost:1420/src/x.java", a blank page with no way back. Every
//! navigation is checked here instead: the app's own page loads, a web
//! address opens in the browser, and anything else stays where it is.

use tauri::{Runtime, Url, plugin::TauriPlugin};

/// What becomes of a navigation.
#[derive(Debug, PartialEq, Eq)]
pub enum Go {
    /// The app's own page (its first load, a reload).
    Load,
    /// A web or mail address: opened in the browser, the window stays.
    Browser,
    /// Anything else (a path in the app's own origin, a file): nothing.
    Stay,
}

/// The app's own page: its origin (the bundled one; the dev server's in a
/// development build) at its root.
fn own_page(url: &Url, dev: bool) -> bool {
    let origin = match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("localhost"), Some(1420)) => dev,
        _ => false,
    };
    origin && matches!(url.path(), "" | "/" | "/index.html")
}

/// Where a navigation to `url` goes.
pub fn decide(url: &Url, dev: bool) -> Go {
    if own_page(url, dev) || url.scheme() == "about" {
        return Go::Load;
    }
    let local = matches!(
        url.host_str(),
        Some("localhost" | "tauri.localhost" | "127.0.0.1")
    );
    match url.scheme() {
        "http" | "https" if !local || url.port().is_some_and(|p| !(dev && p == 1420)) => {
            Go::Browser
        }
        "mailto" => Go::Browser,
        _ => Go::Stay,
    }
}

/// Opens `url` in the person's browser. Reached only from a running app's
/// window (tests can't make one), so the opener's environment is the app's.
#[allow(clippy::disallowed_methods)]
fn open_in_browser(url: &str) -> Result<(), tauri_plugin_opener::Error> {
    tauri_plugin_opener::open_url(url, None::<&str>)
}

/// The plugin that checks every navigation of every window.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("stay")
        .on_navigation(|_, url| allows(url, cfg!(debug_assertions), open_in_browser))
        .build()
}

/// Whether the window goes to `url`; a web or mail address is given to
/// `open` (the browser) instead.
fn allows<E: std::fmt::Display>(
    url: &Url,
    dev: bool,
    open: impl FnOnce(&str) -> Result<(), E>,
) -> bool {
    match decide(url, dev) {
        Go::Load => true,
        Go::Browser => {
            if let Err(e) = open(url.as_str()) {
                log::warn!("couldn't open {url} in the browser: {e}");
            }
            false
        }
        Go::Stay => {
            log::warn!("the window stayed: a navigation to {url} isn't Sheepy's page");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn go(url: &str, dev: bool) -> Go {
        decide(&Url::parse(url).unwrap(), dev)
    }

    #[test]
    fn the_apps_own_page_loads() {
        assert_eq!(go("tauri://localhost", false), Go::Load);
        assert_eq!(go("tauri://localhost/", false), Go::Load);
        assert_eq!(go("tauri://localhost/index.html", false), Go::Load);
        assert_eq!(go("http://tauri.localhost/", false), Go::Load);
        assert_eq!(go("http://localhost:1420/", true), Go::Load);
        assert_eq!(go("http://localhost:1420/?x=1#top", true), Go::Load);
        assert_eq!(go("about:blank", false), Go::Load);
    }

    #[test]
    fn a_path_in_the_apps_origin_never_replaces_it() {
        // The link that took the window away: a relative path an agent wrote.
        assert_eq!(
            go(
                "http://localhost:1420/Shop/src/com/example/cart/CartOperations.java",
                true
            ),
            Go::Stay
        );
        assert_eq!(go("tauri://localhost/src/cart.py", false), Go::Stay);
        assert_eq!(go("http://tauri.localhost/docs/PLAN.md", false), Go::Stay);
        assert_eq!(go("file:///srv/shop/PLAN.md", false), Go::Stay);
        assert_eq!(go("javascript:alert(1)", false), Go::Stay);
        assert_eq!(go("data:text/html,hi", false), Go::Stay);
        // Outside a development build the dev server's address isn't the app's.
        assert_eq!(go("http://localhost:1420/", false), Go::Browser);
    }

    /// Where `url` goes, and what was given to the browser on the way.
    fn navigate(url: &str, dev: bool, browser: Result<(), &str>) -> (bool, Vec<String>) {
        let opened = std::cell::RefCell::new(vec![]);
        let went = allows(&Url::parse(url).unwrap(), dev, |u| {
            opened.borrow_mut().push(u.to_string());
            browser
        });
        (went, opened.into_inner())
    }

    #[test]
    fn only_the_apps_page_is_gone_to_and_web_addresses_go_to_the_browser() {
        assert_eq!(
            navigate("tauri://localhost/", false, Ok(())),
            (true, vec![])
        );
        assert_eq!(
            navigate("https://example.com/docs", false, Ok(())),
            (false, vec!["https://example.com/docs".to_string()])
        );
        assert_eq!(
            navigate("mailto:ana@example.com", false, Err("no mail app")),
            (false, vec!["mailto:ana@example.com".to_string()]),
            "a browser that fails: the window still stays"
        );
        assert_eq!(
            navigate("tauri://localhost/src/cart.py", false, Ok(())),
            (false, vec![])
        );
    }

    #[test]
    fn the_plugin_is_named_for_what_it_does() {
        use tauri::plugin::Plugin as _;
        assert_eq!(init::<tauri::Wry>().name(), "stay");
    }

    #[test]
    fn web_and_mail_addresses_open_in_the_browser() {
        assert_eq!(go("https://example.com/docs", false), Go::Browser);
        assert_eq!(go("http://example.com", true), Go::Browser);
        assert_eq!(
            go("https://code.example.com/packages/Shop/src/cart.py", true),
            Go::Browser
        );
        assert_eq!(go("mailto:ana@example.com", false), Go::Browser);
        // Something else served on this computer (a dev server of the agent's).
        assert_eq!(go("http://localhost:3000/", true), Go::Browser);
        assert_eq!(go("http://127.0.0.1:8080/status", false), Go::Browser);
    }
}
