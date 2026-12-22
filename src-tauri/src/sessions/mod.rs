//! One record of every session, whatever runs it (docs/design/sessions.md).
//! Phase 1, "Watching": the record is kept from today's files and from what
//! runs; what the reconciler would do, and what isn't as it should be, is
//! written down. Phase 2, "Acting" (`act`, with `SHEEPY_RECONCILE=1`):
//! the reconciler carries it out.

pub(crate) mod act;
pub(crate) mod check;
pub mod cli;
pub(crate) mod decide;
pub(crate) mod migrate;
pub(crate) mod observe;
pub(crate) mod record;
#[cfg(test)]
mod scenarios;
pub(crate) mod uuid7;
pub(crate) mod view;
pub(crate) mod watch;
