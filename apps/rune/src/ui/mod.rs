//! Native Rune UI views for `usine-rune`.

pub mod board;
pub mod boot;
pub mod components;
pub mod connections;
pub mod conversations;
pub mod first_launch;
pub mod live_clock;
pub mod loops;
pub mod markdown;
pub mod notification_tray;
pub mod overview;
pub mod overview_needs;
pub mod palette;
pub mod run_detail;
pub mod run_drawer;
pub mod run_outline;
pub mod run_parts;
pub mod scenes;
pub mod scenes_detail;
pub mod scenes_full;
pub mod settings;
pub mod setup;
pub mod shell;
pub mod stall;
pub mod statistics;
pub mod task_detail;
pub mod tasks;
pub mod transcript;
pub mod updates;

#[cfg(test)]
mod loops_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_invariants;
#[cfg(test)]
mod tests_layout;

pub use shell::{on_key, on_key_up, view};
