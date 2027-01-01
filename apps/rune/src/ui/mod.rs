//! Native Rune UI views for `usine-rune`.

pub mod app_settings;
pub mod board;
pub mod boot;
pub mod components;
pub mod connections;
pub mod conversations;
pub mod desktop_plugins;
pub mod first_launch;
pub mod live_clock;
pub mod loops;
pub mod markdown;
pub mod notification_tray;
pub mod overview;
pub mod overview_needs;
pub mod palette;
mod plugin_page;
pub mod run;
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
pub(crate) mod tests;
#[cfg(test)]
pub(crate) mod tests_design;
#[cfg(test)]
mod tests_invariants;
#[cfg(test)]
pub(crate) mod tests_layout;
#[cfg(test)]
mod tests_reads;

pub use shell::{on_frame_drawn, on_key, on_key_up, view};
