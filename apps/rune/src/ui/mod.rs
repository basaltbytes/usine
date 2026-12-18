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
#[path = "run/detail.rs"]
pub mod run_detail;
#[path = "run/drawer/mod.rs"]
pub mod run_drawer;
#[path = "run/outline/mod.rs"]
pub mod run_outline;
#[path = "run/parts/mod.rs"]
pub mod run_parts;
pub mod scenes;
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
