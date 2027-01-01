//! The agent, model, and effort of a conversation on a computer, and the ones that a new one starts
//! with.

use usine_rune_core::api::types::{BrainSpec, Effort, HarnessReport, PlaceChoice};
use usine_rune_core::commands::ComputerCommand;
use usine_rune_core::conversations::computers::{BrainWish, brain_on};

use crate::state::AppState;

/// A change to the agent, model, or effort of a message or of the defaults.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrainChange {
    Agent(String),
    Model(String),
    /// `None` is the default effort of the agent.
    Effort(Option<Effort>),
}

impl BrainChange {
    /// Returns `brain` with this change, as far as `harnesses` can run it. A model stays only with
    /// its agent, and the effort with both.
    fn apply(&self, harnesses: &[HarnessReport], brain: &BrainSpec) -> Option<BrainSpec> {
        let mut wish = BrainWish::from(brain);
        match self {
            Self::Agent(agent) => {
                if *agent != brain.harness {
                    wish.model = None;
                }
                wish.harness = Some(agent);
            }
            Self::Model(model) => {
                let model = model.trim();
                if model.is_empty() {
                    return None;
                }
                wish.model = Some(model);
            }
            Self::Effort(effort) => wish.effort.clone_from(effort),
        }
        brain_on(harnesses, wish)
    }
}

impl AppState {
    /// Returns the member's defaults on this computer, as far as an agent here has them.
    pub(crate) fn default_brain(&self) -> Option<BrainSpec> {
        let settings = &self.computers.this.settings;
        let wish = BrainWish {
            harness: settings.agent.as_deref(),
            model: settings.model.as_deref(),
            effort: settings.effort.clone(),
        };
        brain_on(self.computers.own_agents(), wish)
    }

    /// Changes the agent, model, or effort of the conversation on screen.
    pub fn change_brain(&mut self, change: &BrainChange) -> bool {
        let Some(composer) = self.open_composer() else {
            return false;
        };
        let Some(PlaceChoice::Computer { computer, brain }) = self.place_for(&composer) else {
            return false;
        };
        let agents = self.computer(&computer).map(|computer| computer.harnesses);
        let agents = agents.unwrap_or_default();
        let Some(brain) = change.apply(&agents, &brain) else {
            return false;
        };
        let place = PlaceChoice::Computer { computer, brain };
        self.choose_place(&composer, place);
        true
    }

    /// Changes the agent, model, or effort that a new conversation starts with here.
    pub fn change_defaults(&mut self, change: &BrainChange) -> bool {
        let Some(brain) = self.default_brain() else {
            return false;
        };
        let Some(brain) = change.apply(self.computers.own_agents(), &brain) else {
            return false;
        };
        self.send_computer(ComputerCommand::SetDefaults {
            harness: brain.harness,
            model: brain.model,
            effort: brain.effort,
        });
        true
    }
}
