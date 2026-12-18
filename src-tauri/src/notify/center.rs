//! Sheepy's own notification center: macOS's (mac.rs), or none (none.rs),
//! where the window falls back to the notification plugin. Both have the
//! same functions; notify.rs's commands call whichever this build has.
//!
//! Only declarations here, no functions: CI's coverage build (Linux) has no
//! lines of this file to measure, and scripts/rust-coverage.mjs counts
//! mac.rs, which that build doesn't compile, as untested.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(not(target_os = "macos"))]
mod none;
#[cfg(not(target_os = "macos"))]
pub use none::*;
