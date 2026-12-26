//! Navigation can reuse a successful read only across an uninterrupted stream.
//! Stamp requests when they start so a notice during a read wins over its completion.

use super::fetch::ActiveView;
use super::invalidation::{RefreshPlan, invalidates_slot};
use super::refresh::{RefreshSlot, SlotOptions};
use crate::api::types::{ChangeNotice, StatisticsWindow};
use std::collections::HashMap;
use tracing::info;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Resource {
    slot: RefreshSlot,
    full: bool,
    window: Option<StatisticsWindow>,
}

impl Resource {
    fn new(slot: &RefreshSlot, options: &SlotOptions, view: &ActiveView) -> Self {
        Self {
            slot: slot.clone(),
            full: options.project_full || options.overview_full,
            window: match slot {
                RefreshSlot::Statistics => Some(view.statistics_window),
                RefreshSlot::RunStatistics => Some(view.run_statistics_window),
                _ => None,
            },
        }
    }
}

#[derive(Default, Debug)]
pub(super) struct Freshness {
    revision: Option<u64>,
    loaded: HashMap<Resource, u64>,
}

impl Freshness {
    pub fn connected(&mut self, live: bool) {
        self.revision = live.then_some(0);
        self.loaded.clear();
    }

    pub fn notice(&mut self, notice: &ChangeNotice) {
        if self.revision.is_some() {
            self.revision = Some(notice.revision);
        }
        self.loaded.retain(|key, loaded_at| {
            let stale = notice.reset
                || (*loaded_at < notice.revision
                    && notice
                        .changes
                        .iter()
                        .any(|target| invalidates_slot(target, &key.slot)));
            if stale {
                info!(
                    slot = ?key.slot, full = key.full, window = ?key.window,
                    revision = notice.revision, reset = notice.reset,
                    "Invalidated read after stream notice"
                );
            }
            !stale
        });
    }

    pub fn after_write(&mut self, plan: &RefreshPlan) {
        self.loaded.retain(|key, _| {
            let stale = plan.covers(&key.slot);
            if stale {
                info!(
                    slot = ?key.slot, full = key.full, window = ?key.window,
                    "Invalidated read after write"
                );
            }
            !stale
        });
    }

    pub fn fresh(&self, slot: &RefreshSlot, options: &SlotOptions, view: &ActiveView) -> bool {
        self.loaded
            .contains_key(&Resource::new(slot, options, view))
    }

    pub fn start(&mut self, slot: &RefreshSlot, options: &SlotOptions, view: &ActiveView) {
        if matches!(
            slot,
            RefreshSlot::TaskReview(_)
                | RefreshSlot::TaskItem { .. }
                | RefreshSlot::TaskPrItem { .. }
                | RefreshSlot::MergeCheck { .. }
        ) {
            return;
        }
        if let Some(revision) = self.revision {
            let resource = Resource::new(slot, options, view);
            self.loaded.insert(resource, revision);
        }
    }

    pub fn stale(&self, slot: &RefreshSlot, view: &ActiveView) -> bool {
        self.revision.is_some() && !self.fresh(slot, &SlotOptions::default(), view)
    }

    pub fn forget(&mut self, slot: &RefreshSlot) {
        self.loaded.retain(|key, _| match (&key.slot, slot) {
            (RefreshSlot::RunGitHubChanges(id), RefreshSlot::Run(run)) => id != run,
            _ => key.slot != *slot,
        });
    }
}
