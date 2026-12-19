//! Navigation can reuse a successful read only across an uninterrupted stream.
//! Stamp requests when they start so a notice during a read wins over its completion.

use super::fetch::ActiveView;
use super::invalidation::{RefreshPlan, plan_invalidation};
use super::refresh::{RefreshSlot, SlotOptions};
use crate::api::types::{ChangeNotice, StatisticsWindow};
use crate::commands::ConfigSection;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Resource {
    slot: RefreshSlot,
    full: bool,
    window: Option<StatisticsWindow>,
}

impl Resource {
    fn new(slot: &RefreshSlot, options: SlotOptions, view: &ActiveView) -> Self {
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

    fn affected(&self, plan: &RefreshPlan) -> bool {
        match self.slot {
            RefreshSlot::Desk => plan.desk,
            RefreshSlot::Attention => plan.attention || plan.overview,
            RefreshSlot::Overview => plan.overview || plan.overview_shell,
            RefreshSlot::Project(_) => plan.project,
            RefreshSlot::UnfoldedLane(..) => plan.unfolded_lanes,
            RefreshSlot::Statistics => plan.statistics,
            RefreshSlot::RunStatistics => plan.run_statistics,
            RefreshSlot::Configuration => plan.configuration || plan.flow_project,
            RefreshSlot::Capabilities => plan.capabilities,
            RefreshSlot::Conversations | RefreshSlot::UnreadConversations => plan.conversations,
            RefreshSlot::ConversationStatus => plan.conversation_status,
            RefreshSlot::Setup => plan.setup,
            _ => false,
        }
    }

    fn invalidated(&self, notice: &ChangeNotice) -> bool {
        let mut view = ActiveView {
            statistics_active: true,
            run_statistics_active: true,
            ..Default::default()
        };
        match &self.slot {
            RefreshSlot::Project(project) => view.enter_project(project.clone(), self.full),
            RefreshSlot::UnfoldedLane(project, lane) => {
                view.enter_project(project.clone(), false);
                view.unfolded_lanes.insert((project.clone(), lane.clone()));
            }
            RefreshSlot::Configuration => view.enter_config_section(ConfigSection::Configuration),
            RefreshSlot::Setup => view.enter_setup(),
            _ => {}
        }
        self.affected(&plan_invalidation(notice, &view))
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
        self.loaded
            .retain(|key, _| !notice.reset && !key.invalidated(notice));
    }

    pub fn after_write(&mut self, plan: &RefreshPlan) {
        self.loaded.retain(|key, _| !key.affected(plan));
    }

    pub fn fresh(&self, slot: &RefreshSlot, options: SlotOptions, view: &ActiveView) -> bool {
        self.loaded
            .contains_key(&Resource::new(slot, options, view))
    }

    pub fn start(&mut self, slot: &RefreshSlot, options: SlotOptions, view: &ActiveView) {
        if let Some(revision) = self.revision {
            let resource = Resource::new(slot, options, view);
            if matches!(
                slot,
                RefreshSlot::Desk
                    | RefreshSlot::Attention
                    | RefreshSlot::Project(_)
                    | RefreshSlot::UnfoldedLane(..)
                    | RefreshSlot::Statistics
                    | RefreshSlot::RunStatistics
                    | RefreshSlot::Configuration
                    | RefreshSlot::Capabilities
                    | RefreshSlot::Conversations
                    | RefreshSlot::ConversationStatus
                    | RefreshSlot::UnreadConversations
                    | RefreshSlot::Overview
            ) {
                self.loaded.insert(resource, revision);
            }
        }
    }

    pub fn failed(&mut self, slot: &RefreshSlot) {
        self.loaded.retain(|key, _| key.slot != *slot);
    }
}
