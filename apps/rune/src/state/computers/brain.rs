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

/// Who decides the effort of a brain when its agent or model changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EffortMode {
    /// Nobody set the effort, so it's the default one of the model.
    Automatic,
    /// The member set the effort, or a conversation has it, so it stays.
    Explicit,
}

impl EffortMode {
    pub(super) const fn of(effort: Option<&Effort>) -> Self {
        match effort {
            Some(_) => Self::Explicit,
            None => Self::Automatic,
        }
    }

    /// Returns what the member chose of `brain`.
    pub(super) fn wish(self, brain: &BrainSpec) -> BrainWish<'_> {
        let mut wish = BrainWish::from(brain);
        if self == Self::Automatic {
            wish.effort = None;
        }
        wish
    }
}

impl BrainChange {
    /// Returns `brain`, whose effort is as `mode` says, with this change, as far as `harnesses` can
    /// run it. A model stays only with its agent.
    fn apply(
        &self,
        catalog: &ModelCatalog,
        harnesses: &[HarnessReport],
        brain: &BrainSpec,
        mode: EffortMode,
    ) -> Option<(BrainSpec, EffortMode)> {
        let mut wish = mode.wish(brain);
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
            Self::Effort(effort) => wish.effort = Some(effort.clone()),
        }
        let mode = EffortMode::of(wish.effort.as_ref());
        Some((brain_on(catalog, harnesses, wish)?, mode))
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

    /// Returns who decides the effort of the next message of `composer`. A default place has the
    /// effort of the settings, if any.
    pub(super) fn effort_mode(&self, composer: &Composer) -> EffortMode {
        let chosen = match composer {
            Composer::Reply(id) => self.computers.places.get(id),
            Composer::New | Composer::Steer(_) => self.computers.new_place.as_ref(),
        };
        match (chosen, composer) {
            (Some(chosen), _) => chosen.effort_mode,
            (None, Composer::Reply(_)) => EffortMode::Explicit,
            (None, _) if self.starts_here() => self.default_effort_mode(),
            (None, _) => EffortMode::Automatic,
        }
    }

    /// Returns who decides the effort that a new conversation starts with here.
    pub(super) const fn default_effort_mode(&self) -> EffortMode {
        EffortMode::of(self.computers.this.settings.effort.as_ref())
    }

    /// Gives the messages whose effort nobody set the default one of the catalog that loaded.
    pub(crate) fn refresh_chosen_efforts(&mut self) {
        let computers = &mut self.computers;
        for chosen in computers
            .places
            .values_mut()
            .chain(&mut computers.new_place)
        {
            if let PlaceChoice::Computer { brain, .. } = &mut chosen.place
                && chosen.effort_mode == EffortMode::Automatic
            {
                let catalog = &self.model_catalog;
                brain.effort = catalog.default_effort(&brain.harness, &brain.model);
            }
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
        let mode = self.effort_mode(&composer);
        let changed = change.apply(&self.model_catalog, &agents, &brain, mode);
        let Some((brain, mode)) = changed else {
            return false;
        };
        let place = PlaceChoice::Computer { computer, brain };
        self.choose_place(&composer, place, mode);
        true
    }

    /// Changes the agent, model, or effort that a new conversation starts with here.
    pub fn change_defaults(&mut self, change: &BrainChange) -> bool {
        let Some(brain) = self.default_brain() else {
            return false;
        };
        let agents = self.computers.own_agents();
        let mode = self.default_effort_mode();
        let changed = change.apply(&self.model_catalog, agents, &brain, mode);
        let Some((brain, mode)) = changed else {
            return false;
        };
        self.send_computer(ComputerCommand::SetDefaults {
            harness: brain.harness,
            model: brain.model,
            effort: (mode == EffortMode::Explicit).then_some(brain.effort),
        });
        true
    }
}
