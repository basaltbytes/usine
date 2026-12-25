//! Which tab shows a page, and what happens to a tab when its page changes or closes.

use usine_rune_core::commands::TaskKey;

use super::{ClosedTab, OpenIn, Tab, TabId, TabPage};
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

    /// The page that a tab has for the task of `key`, whose number can be the one of an item of that
    /// task. A tab that loaded a task of that number comes first.
    pub(in crate::state) fn task_page(&self, key: &TaskKey) -> Option<&Route> {
        let tabs = self.workspace.with_set_aside();
        let pages = tabs.filter_map(|tab| {
            let page = self.page_of(tab);
            Some((page, page.task_key()?))
        });
        let holding = pages.filter(|(_, task)| {
            let shown = self.shown_task(&task.repository, task.number);
            task.repository.eq_ignore_ascii_case(&key.repository)
                && shown.is_some_and(|shown| shown.goes_by(key.number))
        });
        holding
            .min_by_key(|(_, task)| task.number != key.number)
            .map(|(page, _)| page)
    }

    /// The page to open for `route`: the one of its task when a tab has it.
    fn page_for(&self, route: Route) -> Route {
        let task = route.task_key().and_then(|key| self.task_page(&key));
        task.cloned().unwrap_or(route)
    }

    /// Gives each tab under the number of an item the page of its task, once another tab knows that
    /// task. Returns whether another page is on screen.
    pub(super) fn join_tasks(&mut self) -> bool {
        let before = self.page_on_screen();
        let tabs = self.workspace.with_set_aside();
        let joined: Vec<_> = tabs
            .filter_map(|tab| {
                let number = self.page_of(tab).task_key()?;
                let task = self.task_page(&number)?.task_key()?;
                Some((number, task))
            })
            .filter(|(number, task)| number != task)
            .collect();
        for (number, task) in joined {
            self.on_task_renamed(&number, &task);
        }
        self.page_on_screen() != before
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
            Some(TabKey::Settings) => self.editor(self.editor_slot(id)).dirty,
            Some(TabKey::Loops) => {
                self.loops_ui.source.dirty || self.loops_ui.has_unsaved_changes()
            }
            _ => false,
        }
    }

    /// Opens a page in a tab after the current one, which stays selected. A tab that shows the
    /// page already rings instead.
    pub(crate) fn open_behind(&mut self, destination: Destination) {
        let Some(route) = destination.route().map(|route| self.page_for(route)) else {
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

    /// Shows `route` in the tab that has the page, or the task of that page. Without one, the page
    /// takes the place of the page on screen, or gets a tab after it when that page has unsaved
    /// edits. The only tab of the setup shows every page.
    pub(in crate::state) fn show_page(&mut self, route: Route, open_in: OpenIn) {
        let route = self.page_for(route);
        let shown = self.tab_showing(&route.tab_key());
        let selected = self.workspace.selected();
        if shown == Some(selected) || !self.can_add_tabs() {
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
            self.forget_editor_of(&left, EditorSlot::Settings);
        }
        self.trim_recent();
    }

    /// Selects a tab, and shows `route` in it.
    pub(super) fn show_tab(&mut self, id: TabId, route: Route) {
        let route = self.known_route(id, route);
        let same = self.tab_route(id) == Some(&route);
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

    /// Selects a tab of the strip. Its page loads as if the operator opened it.
    pub(crate) fn select_tab(&mut self, id: TabId) {
        if id == self.workspace.selected() || self.workspace.is_set_aside(id) {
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
    fn drop_tab(&mut self, id: TabId) -> Option<Tab> {
        let route = self.tab_route(id)?.clone();
        let slot = self.editor_slot(id);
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

    /// Gives the page in tab `id` the route that the server uses for it. When another tab shows
    /// that route, `id` closes.
    pub(in crate::state) fn rename_page(&mut self, id: TabId, route: Route) {
        if self.duplicate_of(id, &route.tab_key()).is_some() {
            self.replace_page_in(id, route);
        } else if id == self.workspace.selected() {
            self.route = route;
        } else if let Some(tab) = self.workspace.tab_mut(id) {
            tab.page = TabPage::Parked(route);
        }
    }

    /// Closes the other tab of the page on screen, after the page changed without a navigation.
    pub(in crate::state) fn close_duplicate_tab(&mut self) {
        let selected = self.workspace.selected();
        if let Some(id) = self.duplicate_of(selected, &self.route.tab_key()) {
            self.workspace.remove(id);
        }
    }
}
