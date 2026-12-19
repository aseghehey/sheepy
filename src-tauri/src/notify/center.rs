//! This build's notification center (`PLATFORM`): macOS's (mac.rs), or none
//! (none.rs), where the window falls back to the notification plugin.
//! notify.rs decides every call and value; mac.rs only passes them on.
//!
//! Only declarations here, no functions: CI's coverage build (Linux) has no
//! lines of this file to measure, and scripts/rust-coverage.mjs counts
//! mac.rs, which that build doesn't compile, as untested.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
pub use mac::PLATFORM;

#[cfg(not(target_os = "macos"))]
mod none;
#[cfg(not(target_os = "macos"))]
pub use none::PLATFORM;
