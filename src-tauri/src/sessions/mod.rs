//! Sessions on herdr-core's terms (docs/design/sessions-plan.md): a session
//! with a terminal is that terminal and its labels (`view`); Sheepy keeps
//! only what herdr-core can't (`record`: the archive, forks, a journal of
//! actions, history). The reconciler decides from what herdr-core says
//! (`decide`), acts on it (`act`, with `SHEEPY_RECONCILE=1`), checks
//! what's off (`check`), a loop per machine (`watch`).

pub(crate) mod act;
pub(crate) mod budget;
pub(crate) mod check;
pub mod cli;
pub(crate) mod decide;
pub(crate) mod migrate;
#[cfg(test)]
mod real_crash;
#[cfg(test)]
mod real_update;
pub(crate) mod record;
#[cfg(test)]
mod scenarios;
pub(crate) mod view;
pub(crate) mod watch;
