//! The places where a script draws with `ui` nodes, what a handler learns about the page on screen,
//! and the pages that scripts add.

use rune::Icon;
use rune_psychoscript::Data;

use super::register::AddedCard;
use super::{PluginHost, draw};
use crate::state::{AppState, Route};
use crate::theme::icons;
use crate::ui::shell::status_bar;

/// A page that a script adds.
pub(crate) struct AddedPage {
    /// The full ID.
    pub id: String,
    pub title: String,
    pub icon: &'static Icon,
    /// What the app calls the script.
    pub script: String,
}

/// A slot whose entries have the shape `view` in the contract, or the page of a script.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
pub(crate) enum CardSlot {
    #[serde(rename = "inspector.agent")]
    AgentInspector,
    #[serde(rename = "inspector.worker")]
    WorkerInspector,
    #[serde(rename = "overview")]
    Overview,
    /// Not a slot of the window: the card is a whole page.
    #[serde(rename = "page")]
    Page,
}

impl CardSlot {
    pub const ALL: [Self; 4] = [
        Self::AgentInspector,
        Self::WorkerInspector,
        Self::Overview,
        Self::Page,
    ];

    /// The slot, as the contract calls it, or the name that `host.js` has for the pages.
    pub fn name(self) -> &'static str {
        match self {
            Self::AgentInspector => "inspector.agent",
            Self::WorkerInspector => "inspector.worker",
            Self::Overview => "overview",
            Self::Page => "page",
        }
    }

    /// Begins the keys of its cards, because cards in two slots can have the same ID.
    pub fn key(self) -> &'static str {
        match self {
            Self::AgentInspector => "plugin-agent-section",
            Self::WorkerInspector => "plugin-worker-section",
            Self::Overview => "plugin-card",
            Self::Page => "plugin-page",
        }
    }

    /// Whether the slot has the entry `id` and the operator didn't leave it out.
    pub fn lists(self, id: &str, state: &AppState) -> bool {
        let slots = &state.slots;
        match self {
            Self::AgentInspector => slots.agent_inspector.lists(id),
            Self::WorkerInspector => slots.worker_inspector.lists(id),
            Self::Overview => slots.overview.lists(id),
            Self::Page => true,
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
    /// The page `page` of the script `script`.
    Plugin {
        script: String,
        page: String,
    },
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
            Route::PluginPage { plugin, page } => Some(Self::Plugin {
                script: plugin.clone(),
                page: page.clone(),
            }),
            _ => None,
        }
    }

    /// Whether the page has a place for `card` of the script `id`.
    pub fn takes(&self, id: &str, card: &AddedCard) -> bool {
        card.slot == self.slot()
            && match self {
                Self::Agent(_) | Self::Worker(_) | Self::Overview => true,
                Self::Plugin { script, page } => script == id && *page == card.id,
            }
    }

    fn slot(&self) -> CardSlot {
        match self {
            Self::Agent(_) => CardSlot::AgentInspector,
            Self::Worker(_) => CardSlot::WorkerInspector,
            Self::Overview => CardSlot::Overview,
            Self::Plugin { .. } => CardSlot::Page,
        }
    }

    /// What a handler gets, such as `{ agent: { id } }`.
    pub fn shown(&self) -> Data {
        let (kind, id) = match self {
            Self::Agent(id) => ("agent", id),
            Self::Worker(id) => ("worker", id),
            Self::Overview | Self::Plugin { .. } => return Data::Nil,
        };
        let id = Data::Map([("id".to_owned(), Data::from(id.as_str()))].into());
        Data::Map([(kind.to_owned(), id)].into())
    }
}

impl PluginHost {
    /// The pages of a script, also while it is off.
    pub(crate) fn pages_of(&self, id: &str) -> Vec<AddedPage> {
        let Some(script) = self.get(id) else {
            return Vec::new();
        };
        let mut cards = self.cards_of(id);
        cards.retain(|(card, _)| card.slot == CardSlot::Page);
        let pages = cards.into_iter().map(|(card, full)| AddedPage {
            id: full,
            title: card.title,
            // The app has checked the name.
            icon: card
                .icon
                .as_deref()
                .and_then(draw::icon)
                .unwrap_or(&icons::PLUG),
            script: script.name().to_owned(),
        });
        pages.collect()
    }

    /// The pages that can open: those of the scripts that are on.
    pub(crate) fn pages(&self) -> Vec<AddedPage> {
        let scripts = self.scripts.iter().filter(|script| script.adds());
        scripts
            .flat_map(|script| self.pages_of(script.id()))
            .collect()
    }

    /// The page `page` of the script `id`.
    pub(crate) fn page(&self, id: &str, page: &str) -> Option<AddedPage> {
        let full = full_id(id, page);
        self.pages_of(id).into_iter().find(|page| page.id == full)
    }
}

/// The target that `page.open` has for a page.
pub(crate) fn full_id(script: &str, page: &str) -> String {
    format!("{script}.{page}")
}
