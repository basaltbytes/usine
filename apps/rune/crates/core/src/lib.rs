#![forbid(unsafe_code)]

pub mod api;
pub mod auth_flow;
pub mod bootstrap;
pub mod commands;
pub mod config;
pub mod conversations;
pub mod env;
pub mod flow;
pub mod keychain;
pub mod plugins;
pub mod references;
pub mod runtime;
pub mod server;
pub mod shell_env;
pub mod transcript;
pub mod updater;
pub mod version_gate;
pub mod walkthrough;

/// How long a test waits for background work, below the time after which the test runner stops it.
#[cfg(test)]
pub(crate) const EVENT_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Keeps the paused clock of a test still until the returned value drops, so that only `advance`
/// moves it.
///
/// Tokio moves a paused clock to the next timer when only the network has work left, except while
/// a blocking task runs. Without the hold, a test that waits for a loopback reply can skip seconds,
/// as on macOS, where the reply isn't ready at once. After `EVENT_WAIT`, the clock may move, so
/// that a stuck wait ends.
#[cfg(test)]
#[must_use]
pub(crate) fn hold_clock() -> std::sync::mpsc::Sender<()> {
    let (clock, held) = std::sync::mpsc::channel();
    tokio::task::spawn_blocking(move || held.recv_timeout(EVENT_WAIT));
    clock
}
