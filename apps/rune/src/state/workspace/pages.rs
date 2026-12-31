//! Which tab shows a page, and what happens to a tab when its page changes or closes.

use usine_rune_core::commands::TaskKey;

use super::{ClosedTab, OpenIn, Tab, TabId, TabKind, TabPage};
use crate::state::{AppState, ConversationTarget, Destination, EditorSlot, Route, TabKey};

impl AppState {
    /// The page of a tab.
    pub fn tab_route(&self, id: TabId) -> Option<&Route> {
        self.workspace.tab(id).map(|tab| self.page_of(tab))
    }

    pub(super) fn page_of<'a>(&'a self, tab: &'a Tab) -> &'a Route {
        match &tab.page {
            TabPage::OnScreen => &self.route,
            TabPage::Parked(route) => route,
        }
    }

    /// The tab of the strip that shows the page `key`.
    pub(crate) fn tab_showing(&self, key: &TabKey) -> Option<TabId> {
        let mut tabs = self.workspace.tabs().iter();
        tabs.find(|tab| self.page_of(tab).tab_key() == *key)
            .map(|tab| tab.id)
    }

    /// The tab that shows the page `key`, in the strip or set aside.
    pub(in crate::state) fn tab_with(&self, key: &TabKey) -> Option<TabId> {
        let mut tabs = self.workspace.with_set_aside();
        tabs.find(|tab| self.page_of(tab).tab_key() == *key)
            .map(|tab| tab.id)
    }

    /// The route that the tab of the page `key` shows. The **Loops** and settings tabs show one
    /// of several.
    pub(crate) fn page_in_tab(&self, key: &TabKey) -> Option<&Route> {
        self.tab_with(key).and_then(|id| self.tab_route(id))
    }

    /// The page to select for the issue or pull request `key`: the one that was opened under that
    /// number, or else one whose task has the number or lists it as an item.
    pub(in crate::state) fn task_page(&self, key: &TaskKey) -> Option<&Route> {
        let holds = |page: &TaskKey| {
            let shown = self.shown_task(&page.repository, page.number);
            page.repository.eq_ignore_ascii_case(&key.repository)
                && shown.is_some_and(|task| task.goes_by(key.number))
        };
        self.page_in_tab(&TabKey::of_task(key)).or_else(|| {
            let tabs = self.workspace.with_set_aside();
            let mut pages = tabs.map(|tab| self.page_of(tab));
            pages.find(|page| page.task_key().is_some_and(|page| holds(&page)))
        })
    }

    /// The page to open for `route`: the one of its task when a tab has it.
    pub(in crate::state) fn page_for(&self, route: Route) -> Route {
        let task = route.task_key().and_then(|key| self.task_page(&key));
        task.cloned().unwrap_or(route)
    }

    /// Another tab beside `id` that shows the page `key`.
    fn duplicate_of(&self, id: TabId, key: &TabKey) -> Option<TabId> {
        let aside = self.workspace.is_set_aside(id);
        let mut tabs = self.workspace.with_set_aside();
        tabs.find(|tab| {
            tab.id != id
                && self.workspace.is_set_aside(tab.id) == aside
                && self.page_of(tab).tab_key() == *key
        })
        .map(|tab| tab.id)
    }

    /// Whether the page of a tab has edits that closing it would lose.
    pub fn tab_unsaved(&self, id: TabId) -> bool {
        match self.tab_route(id).map(Route::tab_key) {
            Some(TabKey::Settings) => self.editor(self.editor_slot(id)).is_unsaved(),
            Some(TabKey::Loops) => {
                self.loops_ui.source.dirty || self.loops_ui.has_unsaved_changes()
            }
            _ => false,
        }
    }

    /// Opens a page in a normal tab after the current one, which stays selected. A tab that shows
    /// the page already rings instead, and stays.
    pub(crate) fn open_behind(&mut self, destination: Destination) {
        let Some(route) = destination.route().map(|route| self.page_for(route)) else {
            return;
        };
        if let Some(shown) = self.tab_showing(&route.tab_key()) {
            self.workspace.keep(shown);
            let behind = shown != self.workspace.selected();
            if let Some(tab) = self.workspace.tab_mut(shown).filter(|_| behind) {
                tab.rings = tab.rings.wrapping_add(1);
            }
            return;
        }
        let opens = (!matches!(destination, Destination::Route(_))).then_some(destination);
        self.workspace.insert_behind(route, opens);
    }

    /// Shows `route` in the tab that has the page, or the task of that page. Without one, the page
    /// opens where `open_in` says. Without tabs, and in the only tab of the setup, it takes the
    /// place of the page on screen, so the caller asks about unsaved edits first. A pull request of
    /// the task on screen only closes what floats over the page, and reads nothing.
    pub(in crate::state) fn show_page(&mut self, route: Route, open_in: OpenIn) {
        let asked = route.tab_key();
        let route = self.page_for(route);
        let key = route.tab_key();
        let shown = self.tab_showing(&key);
        let selected = self.workspace.selected();
        if shown == Some(selected) && key != asked {
            tracing::info!(?asked, ?key, "Stayed on the page that shows the task");
            self.close_floating();
        } else if shown == Some(selected) {
            self.show_here(route);
        } else if let Some(id) = shown {
            self.show_tab(id, route);
        } else if !self.can_add_tabs() {
            self.show_here(route);
        } else if open_in == OpenIn::Temporary {
            self.show_in_temporary(route);
        } else {
            let id = self.workspace.insert_next(route.clone(), TabKind::Normal);
            self.show_tab(id, route);
        }
        if open_in == OpenIn::Normal {
            self.workspace.keep(self.workspace.selected());
        }
    }

    /// Shows `route` in the temporary tab, right of the selected one, in place of the page there. A
    /// link on the page of the temporary tab keeps that page, and so does text that the operator
    /// typed on it: `route` then gets a new temporary tab.
    fn show_in_temporary(&mut self, route: Route) {
        let selected = self.workspace.selected();
        self.keep_edited_tab();
        if self.workspace.from_page {
            self.workspace.keep(selected);
        }
        let Some(temporary) = self.workspace.temporary() else {
            let id = self
                .workspace
                .insert_next(route.clone(), TabKind::Temporary);
            self.show_tab(id, route);
            return;
        };
        if temporary == selected {
            self.show_here(route);
            return;
        }
        let slot = self.editor_slot(temporary);
        let left = self.workspace.replace_parked(temporary, route.clone());
        if let Some(left) = left {
            self.forget_editor_of(&left, slot);
        }
        self.workspace.move_after_selected(temporary);
        self.show_tab(temporary, route);
    }

    /// Puts `route` in the place of the page on screen.
    fn show_here(&mut self, route: Route) {
        let route = self.known_route(self.workspace.selected(), route);
        let left = self.route.clone();
        self.enter(route);
        if self.route != left {
            self.workspace.replace_page(&left, &self.route);
            self.forget_editor_of(&left, EditorSlot::Settings);
        }
        self.trim_recent();
    }

    /// Selects a tab, and shows `route` in it.
    pub(super) fn show_tab(&mut self, id: TabId, route: Route) {
        let route = self.known_route(id, route);
        let before = self.tab_route(id).cloned();
        let same = before.as_ref() == Some(&route);
        let left = self.route.clone();
        let reads = self.take_page_reads();
        if let Some(kept) = self.workspace.reads_of(self.workspace.selected()) {
            *kept = reads;
        }
        self.enter(route);
        self.workspace.select(id, left);
        if let Some(tab) = self.workspace.tab_mut(id) {
            tab.opens = None;
        }
        if same {
            self.workspace.restore_positions = true;
            if let Some(kept) = self.workspace.reads_of(id) {
                let reads = std::mem::take(kept);
                self.show_page_reads(reads);
            }
        } else if let Some(before) = before {
            self.workspace.replace_page(&before, &self.route);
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

    /// Selects a tab of the strip. Its page loads as if the operator opened it.
    pub(crate) fn select_tab(&mut self, id: TabId) {
        if id == self.workspace.selected() || self.workspace.is_set_aside(id) {
            return;
        }
        let opens = self.workspace.tab_mut(id).and_then(|tab| tab.opens.take());
        let page = opens.or_else(|| self.tab_route(id).cloned().map(Destination::Route));
        if let Some(page) = page {
            self.open_destination(page, OpenIn::Temporary);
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
        let same = self.lists_history(project.as_deref(), kind.as_deref(), &identifier);
        let route = match &project {
            Some(project) => Route::ProjectHistory {
                project: project.clone(),
            },
            None => Route::InstanceHistory,
        };
        if !same {
            self.workspace.forget_list(&route);
            self.filter_history(project, kind, identifier);
        }
        self.show_page(route, open_in);
    }

    /// Whether the history lists the changes to these entities.
    pub(in crate::state) fn lists_history(
        &self,
        project: Option<&str>,
        kind: Option<&str>,
        identifier: &str,
    ) -> bool {
        let list = &self.history_ui;
        list.project.as_deref() == project
            && list.kind_filter.as_deref() == kind
            && list.identifier_filter.text.trim() == identifier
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

    /// Closes tabs, after a confirmation when one of them has unsaved edits. `next` is then on
    /// screen if the selected tab closes, or else the tab used last before it.
    pub(crate) fn request_close(&mut self, tabs: Vec<TabId>, next: Option<TabId>) {
        let close = Destination::CloseTabs { tabs, next };
        self.request_destination(close, OpenIn::Temporary);
    }

    /// Closes tabs, but never the last one.
    pub(in crate::state) fn close_tabs(&mut self, closing: &[TabId], next: Option<TabId>) {
        let used_last = self.workspace.used_last(|tab| !closing.contains(&tab.id));
        let Some(next) = next.or(used_last) else {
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

    /// Closes the tabs that don't [stay](AppState::stays_without_tabs) without the strip, and
    /// forgets the closed ones.
    pub(in crate::state) fn keep_one_tab(&mut self) {
        let tabs = self.workspace.with_set_aside().map(|tab| tab.id);
        let closing: Vec<_> = tabs.filter(|id| !self.stays_without_tabs(*id)).collect();
        tracing::info!(closed = closing.len(), "Kept the page of one tab");
        for id in closing {
            self.drop_tab(id);
        }
        self.workspace.forget_strip();
        self.trim_recent();
    }

    /// Takes a tab that isn't selected out of the strip, with the editor of its page.
    fn drop_tab(&mut self, id: TabId) -> Option<Tab> {
        let route = self.tab_route(id)?.clone();
        let slot = self.editor_slot(id);
        self.workspace.keep_list(id, &route);
        let mut tab = self.workspace.remove(id)?;
        tab.reads = Default::default();
        self.forget_editor_of(&route, slot);
        Some(tab)
    }

    /// Closes the editor of `route`, a page that left its tab. A settings page used `slot`.
    fn forget_editor_of(&mut self, route: &Route, slot: EditorSlot) {
        match route.tab_key() {
            TabKey::Settings if self.tab_of_editor(slot).is_none() => {
                self.editor_mut(slot).reset();
            }
            TabKey::Loops
                if self.tab_showing(&TabKey::Loops).is_none() && !self.stays_set_aside(route) =>
            {
                self.loops_ui.source.reset();
            }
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
            self.request_destination(page, OpenIn::Temporary);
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
        let other = self.duplicate_of(id, &route.tab_key());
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
        } else {
            let slot = self.editor_slot(id);
            if let Some(left) = self.workspace.replace_parked(id, route)
                && left.tab_key() == TabKey::Settings
            {
                self.editor_mut(slot).reset();
            }
        }
        self.trim_recent();
    }

    /// Closes the other tab of the page on screen, after the page changed without a navigation.
    pub(in crate::state) fn close_duplicate_tab(&mut self) {
        let selected = self.workspace.selected();
        if let Some(id) = self.duplicate_of(selected, &self.route.tab_key()) {
            self.workspace.remove(id);
        }
    }
}
