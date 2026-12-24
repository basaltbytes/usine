//! The tabs while the instance needs its setup, which shows in one tab. The others are set aside
//! with their pages, and return once the setup is complete.

use super::{Tab, TabId, Workspace};
use crate::state::{AppState, EditorSlot, EntityEditorState, Route, TabKey};

pub(super) struct SetAside {
    pub(super) tabs: Vec<Tab>,
    /// The place among them of the tab that stayed.
    at: usize,
}

impl SetAside {
    fn position(&self, id: TabId) -> Option<usize> {
        self.tabs.iter().position(|tab| tab.id == id)
    }

    pub(super) fn remove(&mut self, id: TabId) -> Option<Tab> {
        let at = self.position(id)?;
        if at < self.at {
            self.at -= 1;
        }
        Some(self.tabs.remove(at))
    }
}

fn has_edits(editor: &EntityEditorState) -> bool {
    editor.dirty || editor.is_writing()
}

impl Workspace {
    /// The tabs of the strip, then those that are set aside.
    pub(in crate::state) fn with_set_aside(&self) -> impl Iterator<Item = &Tab> {
        let aside = self.set_aside.iter().flat_map(|aside| &aside.tabs);
        self.tabs.iter().chain(aside)
    }

    pub(in crate::state) fn is_set_aside(&self, id: TabId) -> bool {
        let aside = self.set_aside.as_ref();
        aside.is_some_and(|aside| aside.position(id).is_some())
    }

    pub(super) fn has_set_aside(&self) -> bool {
        self.set_aside.is_some()
    }
}

impl AppState {
    /// Whether a page can open in a tab of its own.
    pub(crate) fn can_add_tabs(&self) -> bool {
        !self.in_setup()
    }

    /// Leaves only the selected tab in the strip.
    pub(in crate::state) fn set_tabs_aside(&mut self) {
        if self.workspace.has_set_aside() || self.workspace.len() == 1 {
            return;
        }
        let selected = self.workspace.selected();
        let settings = self.tab_showing(&TabKey::Settings);
        if settings.is_some_and(|id| id != selected) {
            self.workspace.editor_aside = std::mem::take(&mut self.entity_editor);
        }
        let workspace = &mut self.workspace;
        let at = workspace.selected_position();
        let stays = workspace.tabs.remove(at);
        let tabs = std::mem::replace(&mut workspace.tabs, vec![stays]);
        tracing::info!(tabs = tabs.len(), "Set the tabs aside for the setup");
        workspace.set_aside = Some(SetAside { tabs, at });
        workspace.menu = None;
        workspace.drag = Default::default();
    }

    /// Puts the tabs back around the ones in the strip after the setup. A page that opened since
    /// then keeps its tab, unless unsaved edits wait in the other one: the tabs then return once
    /// that page has left the strip.
    pub(super) fn return_tabs(&mut self) {
        if self.in_setup() || !self.workspace.has_set_aside() {
            return;
        }
        let settings = self.tab_showing(&TabKey::Settings);
        if settings.is_some() && has_edits(&self.workspace.editor_aside) {
            tracing::debug!(
                "The tabs wait: the settings page on screen has the place of their edits"
            );
            return;
        }
        let Some(SetAside { mut tabs, at }) = self.workspace.set_aside.take() else {
            return;
        };
        let editor = std::mem::take(&mut self.workspace.editor_aside);
        if settings.is_none() {
            self.entity_editor = editor;
        }
        let after = tabs.split_off(at.min(tabs.len()));
        let shown = std::mem::take(&mut self.workspace.tabs);
        let keys: Vec<TabKey> = shown
            .iter()
            .map(|tab| self.page_of(tab).tab_key())
            .collect();
        let count = tabs.len() + after.len();
        let returns = |tabs: Vec<Tab>| -> Vec<Tab> {
            let tabs = tabs.into_iter();
            tabs.filter(|tab| !keys.contains(&self.page_of(tab).tab_key()))
                .collect()
        };
        let (before, after) = (returns(tabs), returns(after));
        let closed = count - before.len() - after.len();
        tracing::info!(count, closed, "The tabs are back after the setup");
        self.workspace.tabs = before.into_iter().chain(shown).chain(after).collect();
        self.trim_recent();
    }

    /// Whether a tab that is set aside shows the loops of `route` too, with the same drafts.
    pub(in crate::state) fn stays_set_aside(&self, route: &Route) -> bool {
        let mut tabs = self
            .workspace
            .set_aside
            .iter()
            .flat_map(|aside| &aside.tabs);
        matches!(route, Route::Loops { .. }) && tabs.any(|tab| self.page_of(tab) == route)
    }

    /// The editor of the page in a settings tab.
    pub(in crate::state) fn editor_slot(&self, id: TabId) -> EditorSlot {
        if self.workspace.is_set_aside(id) {
            EditorSlot::SetAside
        } else {
            EditorSlot::Settings
        }
    }

    /// The settings tab whose page uses the editor `slot`.
    pub(in crate::state) fn tab_of_editor(&self, slot: EditorSlot) -> Option<TabId> {
        let mut tabs = self.workspace.with_set_aside();
        tabs.find(|tab| {
            self.page_of(tab).tab_key() == TabKey::Settings && self.editor_slot(tab.id) == slot
        })
        .map(|tab| tab.id)
    }
}
