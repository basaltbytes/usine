//! Slots: the named places of the app that show a list of registered entries.
//!
//! The app registers its own entries with [`Slot::register`] when it starts. A script uses
//! [`Slot::register_for`] at any time, and [`AppState::remove_owner`] takes back all it
//! registered. The operator orders and hides entries by ID in the `layout` object of
//! `config.json`.

mod content;
mod layout;
#[cfg(test)]
mod tests;

pub(crate) use content::InNarrowBar;
pub use content::{InspectorSection, Mark, SettingRow, SettingSection, StatusItem, Tone};
use layout::AnySlot;
pub use layout::SkippedEntry;

use std::borrow::Cow;

use rune::El;
use serde_json::Value;

use crate::menu_bar::{self, MenuLine};
use crate::registry::{Owner, Registered, Registry};
use crate::state::AppState;
use crate::ui::{app_settings, overview, settings, shell};

type Read<T> = Box<dyn Fn(&AppState) -> T>;

/// One piece of a slot, under an ID that is unique within the slot.
///
/// Operators write these IDs in `config.json`, so a rename breaks their layout. A script starts
/// its IDs with its own name, as in `acme.builds`.
pub struct Entry<T> {
    id: Cow<'static, str>,
    position: u16,
    visible: Read<bool>,
    /// `None` leaves the entry out of the slot.
    content: Read<Option<T>>,
}

impl<T> Entry<T> {
    /// An entry after the positioned ones. `content` builds what the slot draws, on each render.
    pub fn new(
        id: impl Into<Cow<'static, str>>,
        content: impl Fn(&AppState) -> T + 'static,
    ) -> Self {
        Self::optional(id, move |state| Some(content(state)))
    }

    /// An entry whose content can also be nothing. The slot then leaves the entry out.
    pub fn optional(
        id: impl Into<Cow<'static, str>>,
        content: impl Fn(&AppState) -> Option<T> + 'static,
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

impl<T> Registered for Entry<T> {
    fn id(&self) -> &str {
        &self.id
    }
}

/// Stands in the operator's list for every entry that the list doesn't name.
const REST: &str = "...";

/// The entries of one place, and how the operator arranged them.
pub struct Slot<T> {
    entries: Registry<Entry<T>>,
    /// Kept whole, so that an entry takes its place when it is registered.
    layout: Option<Vec<String>>,
}

impl<T> Slot<T> {
    fn with(entries: Vec<Entry<T>>) -> Self {
        let mut slot = Self {
            entries: Registry::default(),
            layout: None,
        };
        for entry in entries {
            slot.register(entry);
        }
        slot
    }

    /// Adds an entry of the app. See [`Self::register_for`].
    pub fn register(&mut self, entry: Entry<T>) {
        self.register_for(Owner::App, entry);
    }

    /// Adds an entry of `owner`. It covers another owner's entry with the same ID until its own
    /// owner removes it. Of two entries at the same position, the one registered first shows
    /// first.
    pub fn register_for(&mut self, owner: Owner, entry: Entry<T>) {
        self.entries.register(owner, entry);
    }

    /// Removes an entry of `owner`, and puts back the one it covered. An entry takes its place in
    /// the operator's layout again once it is back.
    pub fn unregister(&mut self, owner: &Owner, id: &str) {
        self.entries.unregister(owner, id);
    }

    /// The ID and content of each entry to draw, in order.
    pub(crate) fn contents<'a>(
        &'a self,
        state: &'a AppState,
    ) -> impl Iterator<Item = (&'a str, T)> + 'a {
        self.shown(state)
            .filter_map(|entry| Some((entry.id.as_ref(), (entry.content)(state)?)))
    }

    /// Whether the slot has an entry to draw.
    pub(crate) fn shows_any(&self, state: &AppState) -> bool {
        self.shown(state).next().is_some()
    }

    /// Whether the slot draws the entry `id` now.
    pub(crate) fn shows(&self, id: &str, state: &AppState) -> bool {
        self.shown(state).any(|entry| entry.id == id)
    }

    fn shown<'a>(&'a self, state: &'a AppState) -> impl Iterator<Item = &'a Entry<T>> + 'a {
        let entries = self.arranged().into_iter();
        entries.filter(|entry| (entry.visible)(state))
    }

    fn arranged(&self) -> Vec<&Entry<T>> {
        let mut entries: Vec<&Entry<T>> = self.entries.iter().collect();
        entries.sort_by_key(|entry| entry.position);
        let Some(ids) = &self.layout else {
            return entries;
        };
        let mut arranged = Vec::new();
        for id in ids {
            if id == REST {
                let rest = entries.iter().filter(|e| !ids.iter().any(|id| *id == e.id));
                arranged.extend(rest);
            } else {
                arranged.extend(self.entries.get(id));
            }
        }
        arranged
    }

    /// Whether the slot has an entry `id` that the operator did not leave out. The entry can
    /// still be hidden for now.
    pub(crate) fn lists(&self, id: &str) -> bool {
        self.entries.get(id).is_some() && self.has_place_for(id)
    }

    /// Whether the operator's layout would show an entry `id`, registered or not.
    pub(crate) fn has_place_for(&self, id: &str) -> bool {
        let listed = |ids: &Vec<String>| ids.iter().any(|listed| listed == id || listed == REST);
        self.layout.as_ref().is_none_or(listed)
    }
}

/// Every slot of the window, and the one of the menu bar.
pub struct Slots {
    /// The list under the sidebar's brand row, which scrolls. An entry is a row or a section with
    /// its rows.
    pub sidebar: Slot<El>,
    /// What stays between that list and the account row. An entry is a section with its rows.
    pub sidebar_bottom: Slot<El>,
    pub status_bar: Slot<StatusItem>,
    /// The inspector of an agent's page. An entry adds any number of sections.
    pub agent_inspector: Slot<Vec<InspectorSection>>,
    /// The inspector of a worker's page. An entry adds any number of sections.
    pub worker_inspector: Slot<Vec<InspectorSection>>,
    /// The page under the Overview header. An entry is a section with its own heading.
    pub overview: Slot<El>,
    /// The page with the preferences of the app on this computer. An entry is one row.
    pub app_settings: Slot<SettingRow>,
    /// The menu of the icon in the menu bar or system tray, above the items that are always last.
    /// An entry adds a group of lines.
    pub menu_bar: Slot<Vec<MenuLine>>,
}

impl Default for Slots {
    /// The app's own entries in their default order.
    fn default() -> Self {
        Self {
            sidebar: Slot::with(shell::sidebar::entries()),
            sidebar_bottom: Slot::with(shell::sidebar::bottom_entries()),
            status_bar: Slot::with(shell::status_bar::entries()),
            agent_inspector: Slot::with(settings::agents::inspector_entries()),
            worker_inspector: Slot::with(settings::workers::inspector_entries()),
            overview: Slot::with(overview::entries()),
            app_settings: Slot::with(app_settings::entries()),
            menu_bar: Slot::with(menu_bar::entries()),
        }
    }
}

impl Slots {
    /// Each slot under its name in `config.json`.
    pub(crate) fn named(&mut self) -> [(&'static str, &mut dyn AnySlot); 8] {
        [
            ("sidebar", &mut self.sidebar),
            ("sidebar.bottom", &mut self.sidebar_bottom),
            ("status_bar", &mut self.status_bar),
            ("inspector.agent", &mut self.agent_inspector),
            ("inspector.worker", &mut self.worker_inspector),
            ("overview", &mut self.overview),
            ("app_settings", &mut self.app_settings),
            ("menu_bar", &mut self.menu_bar),
        ]
    }

    /// Applies the `layout` object of `config.json`. Returns the parts that no entry could make
    /// valid. [`Self::unresolved`] names the others that have no effect.
    pub fn set_layout(&mut self, config: &Value) -> Vec<SkippedEntry> {
        layout::apply(config, self.named())
    }

    /// The entries of the operator's layout that aren't registered now. Each takes its place once
    /// it is.
    pub fn unresolved(&mut self) -> Vec<SkippedEntry> {
        layout::unresolved(self.named())
    }

    /// Removes the entries of `owner`. See [`AppState::remove_owner`].
    pub(crate) fn remove_owner(&mut self, owner: &Owner) {
        for (_, slot) in self.named() {
            slot.remove_owner(owner);
        }
    }
}
