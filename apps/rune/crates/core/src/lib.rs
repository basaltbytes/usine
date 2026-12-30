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
#[cfg(test)]
mod test_clock;
pub mod transcript;
pub mod updater;
pub mod version_gate;
pub mod walkthrough;

/// How long a test waits for background work, below the time after which the test runner stops it.
#[cfg(test)]
pub(crate) const EVENT_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
