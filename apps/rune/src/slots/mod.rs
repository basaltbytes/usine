//! Slots: the named places of the window that show a list of registered entries.
//!
//! The app registers its own entries with [`Slot::register`] when it starts. Another source of
//! entries uses the same call at any time. The operator orders and hides entries by ID in the
//! `layout` object of `config.json`.

mod content;
mod layout;
#[cfg(test)]
mod tests;

pub use content::{InspectorSection, Mark, StatusItem, Tone};
pub use layout::SkippedEntry;

use std::borrow::Cow;

use rune::El;
use serde_json::Value;

use crate::state::AppState;
use crate::ui::{overview, settings, shell};

type Read<T> = Box<dyn Fn(&AppState) -> T>;

/// One piece of a slot, under an ID that is unique within the slot.
///
/// Operators write these IDs in `config.json`, so a rename breaks their layout.
pub struct Entry<T> {
    id: Cow<'static, str>,
    position: u16,
    visible: Read<bool>,
    content: Read<T>,
}

impl<T> Entry<T> {
    /// An entry after the positioned ones. `content` builds what the slot draws, on each render.
    pub fn new(
        id: impl Into<Cow<'static, str>>,
        content: impl Fn(&AppState) -> T + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            position: u16::MAX,
            visible: Box::new(|_| true),
            content: Box::new(content),
        }
    }

    /// Where the entry shows unless the operator arranges the slot, lowest first. The app's own
    /// entries are at least 10 apart.
    pub fn at(mut self, position: u16) -> Self {
        self.position = position;
        self
    }

    /// Limits when the entry shows. The operator's layout can't show it at other times.
    pub fn visible(mut self, visible: impl Fn(&AppState) -> bool + 'static) -> Self {
        self.visible = Box::new(visible);
        self
    }
}

/// The entries of one place, and how the operator arranged them.
pub struct Slot<T> {
    /// In default order.
    entries: Vec<Entry<T>>,
    /// Kept whole, so that an entry takes its place when it is registered.
    layout: Option<Vec<String>>,
}

impl<T> Slot<T> {
    fn with(entries: Vec<Entry<T>>) -> Self {
        let mut slot = Self {
            entries: Vec::new(),
            layout: None,
        };
        for entry in entries {
            slot.register(entry);
        }
        slot
    }

    /// Adds an entry, or replaces the one with the same ID. Of two entries at the same position,
    /// the one registered first shows first.
    pub fn register(&mut self, entry: Entry<T>) {
        match self.entries.iter_mut().find(|e| e.id == entry.id) {
            Some(existing) => *existing = entry,
            None => self.entries.push(entry),
        }
        self.entries.sort_by_key(|entry| entry.position);
    }

    /// Removes an entry. It takes its place in the operator's layout again once it is back.
    pub fn unregister(&mut self, id: &str) {
        self.entries.retain(|entry| entry.id != id);
    }

    /// The ID and content of each entry to draw, in order.
    pub(crate) fn contents<'a>(
        &'a self,
        state: &'a AppState,
    ) -> impl Iterator<Item = (&'a str, T)> + 'a {
        let arranged: Vec<&Entry<T>> = match &self.layout {
            Some(ids) => ids.iter().filter_map(|id| self.get(id)).collect(),
            None => self.entries.iter().collect(),
        };
        arranged
            .into_iter()
            .filter(|entry| (entry.visible)(state))
            .map(|entry| (entry.id.as_ref(), (entry.content)(state)))
    }

    /// Whether the slot has an entry `id` that the operator did not leave out. The entry can
    /// still be hidden for now.
    pub(crate) fn lists(&self, id: &str) -> bool {
        let listed = |ids: &Vec<String>| ids.iter().any(|listed| listed == id);
        self.get(id).is_some() && self.layout.as_ref().is_none_or(listed)
    }

    fn get(&self, id: &str) -> Option<&Entry<T>> {
        self.entries.iter().find(|entry| entry.id == id)
    }
}

/// Every slot of the window.
pub struct Slots {
    /// The tree between the sidebar's brand row and its account row. An entry is a row or a
    /// section with its rows.
    pub sidebar: Slot<El>,
    pub status_bar: Slot<StatusItem>,
    /// The inspector of an agent's page. An entry adds any number of sections.
    pub agent_inspector: Slot<Vec<InspectorSection>>,
    /// The inspector of a worker's page. An entry adds any number of sections.
    pub worker_inspector: Slot<Vec<InspectorSection>>,
    /// The page under the Overview header. An entry is a section with its own heading.
    pub overview: Slot<El>,
}

impl Default for Slots {
    /// The app's own entries in their default order.
    fn default() -> Self {
        Self {
            sidebar: Slot::with(shell::sidebar::entries()),
            status_bar: Slot::with(shell::status_bar::entries()),
            agent_inspector: Slot::with(settings::agents::inspector_entries()),
            worker_inspector: Slot::with(settings::workers::inspector_entries()),
            overview: Slot::with(overview::entries()),
        }
    }
}

impl Slots {
    /// Applies the `layout` object of `config.json`. Returns the parts that it left out.
    pub fn set_layout(&mut self, config: &Value) -> Vec<SkippedEntry> {
        layout::apply(
            config,
            [
                ("sidebar", &mut self.sidebar),
                ("status_bar", &mut self.status_bar),
                ("inspector.agent", &mut self.agent_inspector),
                ("inspector.worker", &mut self.worker_inspector),
                ("overview", &mut self.overview),
            ],
        )
    }
}
