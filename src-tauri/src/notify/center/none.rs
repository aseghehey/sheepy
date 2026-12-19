//! No notification center of Sheepy's own (not macOS): every notification
//! goes through the window's plugin, and there's nothing to ask or take back.

use crate::notify::Center;

pub const PLATFORM: Option<&'static dyn Center> = None;
