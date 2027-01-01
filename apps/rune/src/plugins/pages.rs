//! The places where a script draws with `ui` nodes, and what a handler learns about the page on
//! screen.

use rune_psychoscript::Data;

use crate::state::{AppState, Route};
use crate::ui::shell::status_bar;

/// A slot whose entries have the shape `view` in the contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
pub(crate) enum CardSlot {
    #[serde(rename = "inspector.agent")]
    AgentInspector,
    #[serde(rename = "inspector.worker")]
    WorkerInspector,
    #[serde(rename = "overview")]
    Overview,
}

impl CardSlot {
    pub const ALL: [Self; 3] = [Self::AgentInspector, Self::WorkerInspector, Self::Overview];

    /// The slot, as the contract calls it.
    pub fn name(self) -> &'static str {
        match self {
            Self::AgentInspector => "inspector.agent",
            Self::WorkerInspector => "inspector.worker",
            Self::Overview => "overview",
        }
    }

    /// Begins the keys of its cards, because cards in two slots can have the same ID.
    pub fn key(self) -> &'static str {
        match self {
            Self::AgentInspector => "plugin-agent-section",
            Self::WorkerInspector => "plugin-worker-section",
            Self::Overview => "plugin-card",
        }
    }

    /// Whether the slot has the entry `id` and the operator didn't leave it out.
    pub fn lists(self, id: &str, state: &AppState) -> bool {
        let slots = &state.slots;
        match self {
            Self::AgentInspector => slots.agent_inspector.lists(id),
            Self::WorkerInspector => slots.worker_inspector.lists(id),
            Self::Overview => slots.overview.lists(id),
        }
    }
}

/// The page on screen, if scripts can draw on it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Page {
    /// The page of the agent with this name.
    Agent(String),
    /// The page of the worker with this name.
    Worker(String),
    Overview,
}

impl Page {
    /// `None` also while the shell shows another view in place of the page, such as "Page not shown".
    pub fn on_screen(state: &AppState) -> Option<Self> {
        if !status_bar::can_open(state, &state.route) {
            return None;
        }
        match &state.route {
            Route::AgentDetail { agent } => Some(Self::Agent(agent.clone())),
            Route::WorkerDetail { worker } => Some(Self::Worker(worker.clone())),
            Route::Overview => Some(Self::Overview),
            _ => None,
        }
    }

    pub fn slot(&self) -> CardSlot {
        match self {
            Self::Agent(_) => CardSlot::AgentInspector,
            Self::Worker(_) => CardSlot::WorkerInspector,
            Self::Overview => CardSlot::Overview,
        }
    }

    /// What a handler gets, such as `{ agent: { id } }`.
    pub fn shown(&self) -> Data {
        let (kind, id) = match self {
            Self::Agent(id) => ("agent", id),
            Self::Worker(id) => ("worker", id),
            Self::Overview => return Data::Nil,
        };
        let id = Data::Map([("id".to_owned(), Data::from(id.as_str()))].into());
        Data::Map([(kind.to_owned(), id)].into())
    }
}
