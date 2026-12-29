//! The tabs while the instance needs its setup. The setup gets a tab of its own. Every tab of the
//! operator is set aside with its page, and returns once the setup is complete.

use super::{Tab, TabId, TabKind, Workspace};
use crate::state::{AppState, EditorSlot, EntityEditorState, Route, TabKey};

pub(super) struct SetAside {
    pub(super) tabs: Vec<Tab>,
    /// What the tabs wait for although the setup is complete, as it was logged.
    waits_for: Option<&'static str>,
}

impl SetAside {
    pub(super) fn remove(&mut self, id: TabId) -> Option<Tab> {
        let at = self.tabs.iter().position(|tab| tab.id == id)?;
        Some(self.tabs.remove(at))
    }

    /// The tab that was selected when the setup began.
    fn used_last(&self) -> Option<TabId> {
        let last = self.tabs.iter().max_by_key(|tab| tab.selected_at);
        last.map(|tab| tab.id)
    }
}

fn has_edits(editor: &EntityEditorState) -> bool {
    editor.is_unsaved() || editor.is_writing()
}

impl Workspace {
    /// The tabs of the strip, then those that are set aside.
    pub(in crate::state) fn with_set_aside(&self) -> impl Iterator<Item = &Tab> {
        let aside = self.set_aside.iter().flat_map(|aside| &aside.tabs);
        self.tabs.iter().chain(aside)
    }

    pub(in crate::state) fn is_set_aside(&self, id: TabId) -> bool {
        let mut aside = self.set_aside.iter().flat_map(|aside| &aside.tabs);
        aside.any(|tab| tab.id == id)
    }

    pub(super) fn has_set_aside(&self) -> bool {
        self.set_aside.is_some()
    }
}

impl AppState {
    /// Whether a page can open in a tab of its own.
    pub(crate) fn can_add_tabs(&self) -> bool {
        self.tabs_on() && !self.workspace.has_set_aside()
    }

    /// Shows the setup in the only tab of the strip.
    pub(crate) fn set_tabs_aside(&mut self) {
        if self.workspace.has_set_aside() {
            return;
        }
        let mut editor = std::mem::take(&mut self.entity_editor);
        editor.confirm_delete = false;
        self.workspace.editor_aside = editor;
        let setup = self.workspace.insert_next(Route::Setup, TabKind::Normal);
        self.show_tab(setup, Route::Setup);
        let workspace = &mut self.workspace;
        let strip = std::mem::take(&mut workspace.tabs).into_iter();
        let (shown, tabs): (Vec<_>, Vec<_>) = strip.partition(|tab| tab.id == setup);
        tracing::info!(tabs = tabs.len(), "Set the tabs aside for the setup");
        workspace.tabs = shown;
        workspace.set_aside = Some(SetAside {
            tabs,
            waits_for: None,
        });
        workspace.menu = None;
        workspace.list_open = false;
        workspace.switcher = None;
        workspace.drag = Default::default();
    }

    /// Why the tabs can't return yet although the setup is complete.
    fn tabs_wait_for(&self) -> Option<&'static str> {
        if self.route == Route::Setup {
            return has_edits(&self.entity_editor).then_some("the edits of the setup page");
        }
        let key = self.route.tab_key();
        if key == TabKey::Settings && has_edits(&self.workspace.editor_aside) {
            return Some("the settings page in the place of their edits");
        }
        let mut aside = self.workspace.set_aside.iter().flat_map(|a| &a.tabs);
        let one_loses = !self.tabs_on()
            && self.tab_unsaved(self.workspace.selected())
            && aside.any(|tab| self.page_of(tab).tab_key() != key && self.tab_unsaved(tab.id));
        one_loses.then_some("the edits of the page on screen, which has no room beside theirs")
    }

    /// Puts the tabs back once the setup is complete, and closes its page. Another page that the
    /// operator opened since then stays on screen. Returns whether the page on screen changed.
    ///
    /// The tabs wait while the setup page has unsaved edits, or while a settings page has the
    /// place of theirs. Without tabs, one page stays: the one on screen, unless only the page from
    /// before the setup has unsaved edits. That one waits while both have some.
    pub(super) fn return_tabs(&mut self) -> bool {
        let waits_for = self.tabs_wait_for();
        let ready = !self.in_setup();
        let Some(aside) = &mut self.workspace.set_aside else {
            return false;
        };
        if !ready || waits_for.is_some() {
            let waits_for = waits_for.filter(|_| ready);
            if aside.waits_for != waits_for
                && let Some(reason) = waits_for
            {
                tracing::info!(
                    reason,
                    tabs = aside.tabs.len(),
                    "The setup is complete, but the tabs stay aside and aren't saved"
                );
            }
            aside.waits_for = waits_for;
            return false;
        }
        let last = aside.used_last();
        let mut tabs = std::mem::take(&mut aside.tabs);
        self.workspace.set_aside = None;
        let editor = std::mem::take(&mut self.workspace.editor_aside);
        let shown = std::mem::take(&mut self.workspace.tabs);
        tracing::info!(tabs = tabs.len(), "The tabs are back after the setup");
        let key = self.route.tab_key();
        let closes_setup = self.route == Route::Setup;
        if closes_setup || key != TabKey::Settings {
            self.entity_editor = editor;
        }
        if closes_setup {
            let setup = self.workspace.selected();
            tabs.extend(shown);
            self.workspace.tabs = tabs;
            if let Some(last) = last {
                self.select_tab(last);
                self.workspace.remove(setup);
            }
        } else {
            let at = match tabs
                .iter()
                .position(|tab| self.page_of(tab).tab_key() == key)
            {
                Some(at) => {
                    tabs.remove(at);
                    at
                }
                None => tabs
                    .iter()
                    .position(|tab| Some(tab.id) == last)
                    .map_or(tabs.len(), |at| at + 1),
            };
            tabs.splice(at..at, shown);
            self.workspace.tabs = tabs;
        }
        self.workspace.arrange();
        if self.tabs_on() {
            self.trim_recent();
            return closes_setup;
        }
        let before = self.workspace.selected();
        let mut tabs = self.workspace.tabs.iter().map(|tab| tab.id);
        if !closes_setup
            && let Some(unsaved) = tabs.find(|id| *id != before && self.tab_unsaved(*id))
        {
            self.select_tab(unsaved);
        }
        self.keep_one_tab();
        closes_setup || self.workspace.selected() != before
    }

    /// Whether the page of a tab stays when tabs are off: the one on screen, or during the setup
    /// also the one that was selected before it.
    pub(in crate::state) fn stays_without_tabs(&self, id: TabId) -> bool {
        let aside = self.workspace.set_aside.as_ref();
        id == self.workspace.selected() || aside.and_then(SetAside::used_last) == Some(id)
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
