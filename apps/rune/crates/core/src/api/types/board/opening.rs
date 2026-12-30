use super::super::ItemRef;
use super::{BoardItemLink, UsageSummary};
use serde::{Deserialize, Serialize};

/// A run that opened a task's issue while it worked on an item outside the task.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskOpeningView {
    pub run_id: String,
    pub item: ItemRef,
    /// The part of the task's usage that this run accounts for.
    #[serde(default)]
    pub usage: UsageSummary,
}

/// A run whose item has no card on the board, with the issues that it opened.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UncardedRunView {
    pub run_id: String,
    /// The item of the run, or `None` if its source gives it no name.
    #[serde(default)]
    pub item: Option<ItemRef>,
    #[serde(default)]
    pub issues: Vec<BoardItemLink>,
}
