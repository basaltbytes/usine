//! The agent, model, and effort of a conversation on a computer, and the ones that a new one starts
//! with.

use usine_rune_core::api::types::{BrainSpec, Effort, HarnessReport, ModelCatalog, PlaceChoice};
use usine_rune_core::commands::ComputerCommand;
use usine_rune_core::conversations::computers::{BrainWish, brain_on};

use crate::state::{AppState, Composer};

/// A change to the agent, model, or effort of a message or of the defaults.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrainChange {
    Agent(String),
    Model(String),
    Effort(Effort),
}

impl BrainChange {
    /// Returns `brain` with this change, as far as `harnesses` can run it, and whether its effort is
    /// one that the member set. Until they set one, it's the default one of the model.
    fn apply(
        &self,
        catalog: &ModelCatalog,
        harnesses: &[HarnessReport],
        brain: &BrainSpec,
        effort_set: bool,
    ) -> Option<(BrainSpec, bool)> {
        let mut wish = BrainWish::from(brain);
        if !effort_set {
            wish.effort = None;
        }
        match self {
            Self::Agent(agent) => wish.harness = Some(agent),
            Self::Model(model) => wish.model = Some(model),
            Self::Effort(effort) => wish.effort = Some(effort.clone()),
        }
        let effort_set = wish.effort.is_some();
        Some((brain_on(catalog, harnesses, wish)?, effort_set))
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
        brain_on(&self.model_catalog, self.computers.own_agents(), wish)
    }

    /// Whether the effort that the next message of `composer` has is one that the member set, or
    /// that the conversation has. A default place has the effort of the settings, if any.
    pub(super) fn has_set_effort(&self, composer: &Composer) -> bool {
        let chosen = match composer {
            Composer::Reply(id) => self.computers.places.get(id),
            Composer::New | Composer::Steer(_) => self.computers.new_place.as_ref(),
        };
        match (chosen, composer) {
            (Some(chosen), _) => chosen.effort_set,
            (None, Composer::Reply(_)) => true,
            (None, _) => self.starts_here() && self.computers.this.settings.effort.is_some(),
        }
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
        let effort_set = self.has_set_effort(&composer);
        let changed = change.apply(&self.model_catalog, &agents, &brain, effort_set);
        let Some((brain, effort_set)) = changed else {
            return false;
        };
        let place = PlaceChoice::Computer { computer, brain };
        self.choose_place(&composer, place, effort_set);
        true
    }

    /// Changes the agent, model, or effort that a new conversation starts with here.
    pub fn change_defaults(&mut self, change: &BrainChange) -> bool {
        let Some(brain) = self.default_brain() else {
            return false;
        };
        let agents = self.computers.own_agents();
        let effort_set = self.computers.this.settings.effort.is_some();
        let changed = change.apply(&self.model_catalog, agents, &brain, effort_set);
        let Some((brain, effort_set)) = changed else {
            return false;
        };
        self.send_computer(ComputerCommand::SetDefaults {
            harness: brain.harness,
            model: brain.model,
            effort: effort_set.then_some(brain.effort),
        });
        true
    }
}
