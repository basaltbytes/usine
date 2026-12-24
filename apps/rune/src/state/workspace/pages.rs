//! Which tab shows a page, and what happens to a tab when its page changes or closes.

use super::{ClosedTab, OpenIn, TabId, TabPage};
use crate::state::{AppState, ConversationTarget, Destination, Route, TabKey};

impl AppState {
    /// The page of a tab.
    pub fn tab_route(&self, id: TabId) -> Option<&Route> {
        self.workspace.tab(id).map(|tab| match &tab.page {
            TabPage::OnScreen => &self.route,
            TabPage::Parked(route) => route,
        })
    }

    /// The tab that shows the page `key`.
    pub(crate) fn tab_showing(&self, key: &TabKey) -> Option<TabId> {
        let mut tabs = self.workspace.tabs().iter().map(|tab| tab.id);
        tabs.find(|id| self.tab_route(*id).is_some_and(|r| r.tab_key() == *key))
    }

    /// The route that the tab of the page `key` shows. The **Loops** and settings tabs show one
    /// of several.
    pub(crate) fn page_in_tab(&self, key: &TabKey) -> Option<&Route> {
        self.tab_showing(key).and_then(|id| self.tab_route(id))
    }

    /// Whether the page of a tab has edits that closing it would lose.
    pub fn tab_unsaved(&self, id: TabId) -> bool {
        match self.tab_route(id).map(Route::tab_key) {
            Some(TabKey::Settings) => self.entity_editor.dirty,
            Some(TabKey::Loops) => {
                self.loops_ui.source.dirty || self.loops_ui.has_unsaved_changes()
            }
            _ => false,
        }
    }

    /// Opens a page in a tab after the current one, which stays selected. A tab that shows the
    /// page already rings instead.
    pub(crate) fn open_behind(&mut self, destination: Destination) {
        let Some(route) = destination.route() else {
            return;
        };
        if let Some(shown) = self.tab_showing(&route.tab_key()) {
            if let Some(tab) = self.workspace.tab_mut(shown) {
                tab.rings = tab.rings.wrapping_add(1);
            }
            return;
        }
        let opens = (!matches!(destination, Destination::Route(_))).then_some(destination);
        self.workspace.insert_next(route, opens);
    }

    /// Shows `route` in the tab that has the page. Without one, the page takes the place of the
    /// page on screen, or gets a tab after it when that page has unsaved edits.
    pub(in crate::state) fn show_page(&mut self, route: Route, open_in: OpenIn) {
        let shown = self.tab_showing(&route.tab_key());
        let selected = self.workspace.selected();
        if shown == Some(selected) {
            self.show_here(route);
        } else if let Some(id) = shown {
            self.show_tab(id, route);
        } else if open_in == OpenIn::Current && !self.tab_unsaved(selected) {
            self.show_here(route);
        } else {
            let id = self.workspace.insert_next(route.clone(), None);
            self.show_tab(id, route);
        }
    }

    /// Puts `route` in the place of the page on screen.
    fn show_here(&mut self, route: Route) {
        let route = self.known_route(self.workspace.selected(), route);
        let left = self.route.clone();
        self.enter(route);
        if self.route != left {
            self.workspace.replace_page();
            self.forget_editor_of(&left);
        }
        self.trim_recent();
    }

    /// Selects a tab, and shows `route` in it.
    fn show_tab(&mut self, id: TabId, route: Route) {
        let route = self.known_route(id, route);
        let same = self.tab_route(id) == Some(&route);
        self.workspace.left.get_or_insert(self.page_positions());
        let left = self.route.clone();
        self.enter(route);
        self.workspace.select(id, left);
        if let Some(tab) = self.workspace.tab_mut(id) {
            tab.opens = None;
        }
        if same {
            self.workspace.restore_positions = true;
        } else {
            self.workspace.replace_page();
        }
        self.trim_recent();
    }

    /// The route that a tab shows already when `route` is the same task or run. The two can differ
    /// in the project, and in the case of the repository.
    fn known_route(&self, id: TabId, route: Route) -> Route {
        match self.tab_route(id) {
            Some(shown @ Route::TaskDetail { .. }) if shown.tab_key() == route.tab_key() => {
                shown.clone()
            }
            Some(
                shown @ Route::RunDetail {
                    project: Some(_), ..
                },
            ) if shown.tab_key() == route.tab_key() => shown.clone(),
            _ => route,
        }
    }

    /// Selects a tab. Its page loads as if the operator opened it.
    pub(crate) fn select_tab(&mut self, id: TabId) {
        if id == self.workspace.selected() {
            return;
        }
        let opens = self.workspace.tab_mut(id).and_then(|tab| tab.opens.take());
        let page = opens.or_else(|| self.tab_route(id).cloned().map(Destination::Route));
        if let Some(page) = page {
            self.open_destination(page, OpenIn::Current);
        }
    }

    /// Lists the changes to one kind of entity, or to one entity. The list starts again when its
    /// filters change.
    pub(in crate::state) fn show_history(
        &mut self,
        project: Option<String>,
        kind: Option<String>,
        identifier: String,
        open_in: OpenIn,
    ) {
        let list = &self.history_ui;
        let same = list.project == project
            && list.kind_filter == kind
            && list.identifier_filter.text.trim() == identifier;
        let route = match &project {
            Some(project) => Route::ProjectHistory {
                project: project.clone(),
            },
            None => Route::InstanceHistory,
        };
        if !same {
            self.filter_history(project, kind, identifier);
        }
        self.show_page(route, open_in);
    }

    /// How to open the page of a tab again. The route of a history or of the conversations doesn't
    /// tell what the page shows.
    pub(super) fn page_destination(&self, id: TabId) -> Option<Destination> {
        let tab = self.workspace.tab(id)?;
        if let Some(opens) = &tab.opens {
            return Some(opens.clone());
        }
        let route = self.tab_route(id)?;
        let project = match route {
            Route::ProjectHistory { project } => Some(project),
            Route::InstanceHistory => None,
            Route::Conversations => {
                let shown = &self.conversation_ui;
                let id = if self.route == Route::Conversations {
                    self.page_conversation()
                } else if self.creating_conversation {
                    None
                } else {
                    shown.page_conversation.as_deref()
                };
                return Some(id.map_or(
                    Destination::Conversation(ConversationTarget::New { scope: None }),
                    Destination::conversation,
                ));
            }
            _ => return Some(Destination::Route(route.clone())),
        };
        let list = &self.history_ui;
        Some(if list.project.as_ref() == project {
            Destination::History {
                project: project.cloned(),
                kind: list.kind_filter.clone(),
                identifier: list.identifier_filter.text.trim().to_owned(),
            }
        } else {
            Destination::Route(route.clone())
        })
    }

    /// Closes tabs, after a confirmation when one of them has unsaved edits.
    pub(crate) fn request_close(&mut self, tabs: Vec<TabId>) {
        self.request_destination(Destination::CloseTabs(tabs), OpenIn::Current);
    }

    /// Closes tabs, but never the last one. The tab used last before them is then on screen.
    pub(in crate::state) fn close_tabs(&mut self, closing: &[TabId]) {
        let Some(next) = self.workspace.used_before(closing) else {
            return;
        };
        let pages: Vec<_> = closing
            .iter()
            .map(|id| self.page_destination(*id))
            .collect();
        if closing.contains(&self.workspace.selected()) {
            self.select_tab(next);
        }
        for (id, page) in closing.iter().zip(pages) {
            let at = self.workspace.position(*id).unwrap_or_default();
            if let Some(mut tab) = self.drop_tab(*id) {
                tab.opens = page.filter(|page| !matches!(page, Destination::Route(_)));
                self.workspace.remember_closed(ClosedTab { tab, at });
            }
        }
        self.trim_recent();
    }

    /// Takes a tab that isn't selected out of the strip, with the editor of its page.
    fn drop_tab(&mut self, id: TabId) -> Option<super::Tab> {
        let route = self.tab_route(id)?.clone();
        let tab = self.workspace.remove(id)?;
        self.forget_editor_of(&route);
        Some(tab)
    }

    /// Closes the editor of `route`, a page that left its tab.
    fn forget_editor_of(&mut self, route: &Route) {
        let key = route.tab_key();
        if self.tab_showing(&key).is_some() {
            return;
        }
        match key {
            TabKey::Settings => self.entity_editor.reset(),
            TabKey::Loops => self.loops_ui.source.reset(),
            _ => {}
        }
    }

    /// Opens the tab closed last, at its former place. Selects the tab that shows its page if the
    /// operator opened the page again since then.
    pub(crate) fn reopen_tab(&mut self) {
        let Some(ClosedTab { tab, at }) = self.workspace.closed.pop() else {
            return;
        };
        let TabPage::Parked(route) = &tab.page else {
            return;
        };
        if self.tab_showing(&route.tab_key()).is_some() {
            let page = tab.opens.unwrap_or(Destination::Route(route.clone()));
            self.request_destination(page, OpenIn::Current);
            return;
        }
        let id = tab.id;
        self.workspace.page_opened = true;
        self.workspace.insert(tab, at);
        self.select_tab(id);
    }

    /// Puts `route` in the place of the page in tab `id`, after the server changed that page. A
    /// page that has a tab already keeps that one, and `id` closes.
    pub(in crate::state) fn replace_page_in(&mut self, id: TabId, route: Route) {
        let other = self.tab_showing(&route.tab_key()).filter(|tab| *tab != id);
        if id == self.workspace.selected() {
            match other {
                Some(other) => {
                    self.show_tab(other, route);
                    self.drop_tab(id);
                }
                None => {
                    self.show_here(route);
                    if self.route == Route::Conversations {
                        self.resume_conversation();
                    }
                }
            }
        } else if other.is_some() {
            self.drop_tab(id);
        } else if self
            .workspace
            .replace_parked(id, route)
            .is_some_and(|left| left.tab_key() == TabKey::Settings)
        {
            self.entity_editor.reset();
        }
        self.trim_recent();
    }

    /// Gives the page in tab `id` the route that the server uses for it. When another tab shows
    /// that route, `id` closes.
    pub(in crate::state) fn rename_page(&mut self, id: TabId, route: Route) {
        let other = self.tab_showing(&route.tab_key()).filter(|tab| *tab != id);
        if other.is_some() {
            self.replace_page_in(id, route);
        } else if id == self.workspace.selected() {
            self.route = route;
        } else if let Some(tab) = self.workspace.tab_mut(id) {
            tab.page = TabPage::Parked(route);
        }
    }

    /// Closes the other tab of the page on screen, after the page changed without a navigation.
    pub(in crate::state) fn close_duplicate_tab(&mut self) {
        let key = self.route.tab_key();
        let selected = self.workspace.selected();
        let tabs = self.workspace.tabs().iter().map(|tab| tab.id);
        let duplicate = tabs
            .filter(|id| *id != selected)
            .find(|id| self.tab_route(*id).is_some_and(|r| r.tab_key() == key));
        if let Some(id) = duplicate {
            self.workspace.remove(id);
        }
    }
}
