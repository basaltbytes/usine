//! The tabs of a saved connection, kept in `workspace.json` and brought back when the app connects.

use std::collections::BTreeMap;

use rune::{Tx, WakeKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::{SavedPane, SavedWorkspace, WorkspaceMemory};

use super::scroll::Row;
use super::{CLOSED, ClosedTab, Offsets, Tab, TabId, TabKind, TabPage};
use crate::state::{AppState, ConversationTarget, Destination, Route, TabKey};

const SAVE_WAKE: WakeKey = WakeKey::new(0x7461_6273);
/// How long after a scroll the positions are saved, in seconds.
const SCROLL_DELAY: f64 = 5.0;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedTab {
    title: String,
    #[serde(default, skip_serializing_if = "is_normal")]
    kind: TabKind,
    /// The visit on screen.
    #[serde(default)]
    at: usize,
    visits: Vec<Visit>,
    /// The place of a closed tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<usize>,
}

fn is_normal(kind: &TabKind) -> bool {
    *kind == TabKind::Normal
}

/// A page that a tab showed.
#[derive(Serialize, Deserialize)]
#[serde(try_from = "Map<String, Value>")]
struct Visit {
    #[serde(flatten)]
    page: Route,
    #[serde(flatten)]
    left: LeftAs,
}

impl TryFrom<Map<String, Value>> for Visit {
    type Error = serde_json::Error;

    /// Serde ignores fields that a route doesn't have, so the two parts are read one by one.
    fn try_from(mut fields: Map<String, Value>) -> Result<Self, Self::Error> {
        let page = Route::deserialize(&Value::Object(fields.clone()))?;
        if let Value::Object(read) = serde_json::to_value(&page)? {
            fields.retain(|name, _| !read.contains_key(name));
        }
        let left = LeftAs::deserialize(Value::Object(fields))?;
        Ok(Self { page, left })
    }
}

/// What the route of a page doesn't tell: how the operator left it.
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LeftAs {
    #[serde(default)]
    scroll: BTreeMap<String, [f32; 2]>,
    /// The positions of the diffs on **Files**, by the key of the diff.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    rows: BTreeMap<String, Row>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    view: Option<HistoryView>,
    /// The ID of the conversation on the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    conversation: Option<String>,
}

/// The filters of a history page.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryView {
    kind: Option<String>,
    identifier: String,
}

/// Whether the saved tabs have the scroll positions, which change without a handler.
#[derive(Clone, Copy)]
enum Scroll {
    Included,
    LeftOut,
}

impl SavedTab {
    fn of(tab: &Tab, page: Route, opens: Option<Destination>, scroll: Scroll) -> Self {
        let (mut view, mut conversation) = (None, None);
        let (scroll, rows) = match scroll {
            Scroll::Included => (tab.offsets.positions(), tab.offsets.rows()),
            Scroll::LeftOut => (BTreeMap::new(), BTreeMap::new()),
        };
        match opens {
            Some(Destination::History {
                kind, identifier, ..
            }) => view = Some(HistoryView { kind, identifier }),
            Some(Destination::Conversation(ConversationTarget::Existing(id))) => {
                conversation = Some(id);
            }
            _ => {}
        }
        Self {
            title: tab.title.clone(),
            kind: tab.kind,
            at: 0,
            visits: vec![Visit {
                page,
                left: LeftAs {
                    scroll,
                    rows,
                    view,
                    conversation,
                },
            }],
            position: None,
        }
    }

    /// Reads a tab, unless a later version of the app wrote a page that this one doesn't have.
    fn read(value: &Value) -> Option<(Self, Visit)> {
        let mut tab: Self = Self::deserialize(value)
            .inspect_err(|error| tracing::warn!(%error, "Skipped a saved tab"))
            .ok()?;
        let at = tab.at.min(tab.visits.len().checked_sub(1)?);
        let visit = tab.visits.swap_remove(at);
        Some((tab, visit))
    }
}

impl Visit {
    fn opens(&self) -> Option<Destination> {
        match (&self.page, &self.left.view) {
            (Route::ProjectHistory { project }, Some(view)) => Some(Destination::History {
                project: Some(project.clone()),
                kind: view.kind.clone(),
                identifier: view.identifier.clone(),
            }),
            (Route::InstanceHistory, Some(view)) => Some(Destination::History {
                project: None,
                kind: view.kind.clone(),
                identifier: view.identifier.clone(),
            }),
            (Route::Conversations, _) => Some(match &self.left.conversation {
                Some(id) => Destination::conversation(id),
                None => Destination::Conversation(ConversationTarget::New { scope: None }),
            }),
            _ => None,
        }
    }
}

impl AppState {
    /// Finishes a handler that can have changed the tabs or the page on screen: positions, titles,
    /// and the file.
    pub(crate) fn sync_workspace(&mut self, tx: &mut Tx) {
        let returned = self.return_tabs();
        let uncovered = self.move_app_settings_into_shell();
        let restored = self.restore_tabs();
        if restored || returned || uncovered {
            tx.instant();
        }
        self.refresh.schedule(tx);
        self.sync_positions(tx);
        self.keep_titles();
        self.reveal_selected_tab(tx);
        self.save_changed_pages(tx);
    }

    fn save_changed_pages(&mut self, tx: &mut Tx) {
        if self.pages_changed() {
            self.with_positions(tx, |state, _| {
                // Another handler can have saved them by now.
                if state.pages_changed() {
                    state.save_workspace();
                }
            });
        }
    }

    fn reveal_selected_tab(&mut self, tx: &mut Tx) {
        if self.tabs_on() {
            self.workspace.reveal_selected(tx);
        }
    }

    /// Whether the tabs or their pages differ from what was saved last.
    fn pages_changed(&self) -> bool {
        self.saves_tabs() && self.saved_tabs(Scroll::LeftOut) != self.workspace.saved_pages
    }

    pub(in crate::state) fn on_workspace_memory(&mut self, memory: WorkspaceMemory) {
        // The app is the only writer of the file, so what it has is never older.
        self.workspace.memory.get_or_insert(memory);
    }

    pub(in crate::state) fn on_full_overview(&mut self) {
        self.workspace.overview_read = true;
    }

    /// Whether the strip has the tabs of a saved connection. While they are set aside, it shows the
    /// tab of the setup.
    fn saves_tabs(&self) -> bool {
        self.workspace.restored
            && self.connections_loaded
            && self.active_connection().is_some()
            && !self.workspace.has_set_aside()
    }

    /// Saves the tabs, with the position of a diff on screen too.
    pub fn save_workspace_on_screen(&mut self, tx: &mut Tx) {
        self.with_positions(tx, |state, _| state.save_workspace());
    }

    /// Saves the tabs with their positions. A diff on screen has the one that was read last.
    pub fn save_workspace(&mut self) {
        if !self.saves_tabs() {
            return;
        }
        let Some(connection) = self.active_connection().map(|c| c.id.clone()) else {
            return;
        };
        let tabs = self.saved_tabs(Scroll::Included);
        let pages = self.saved_tabs(Scroll::LeftOut);
        let Some(memory) = &mut self.workspace.memory else {
            return;
        };
        memory.remember(connection, tabs, rune::time::system_now().into());
        let memory = memory.clone();
        self.workspace.saved_pages = pages;
        self.workspace.save_at = None;
        for tab in self.workspace.tabs() {
            tab.offsets.saved();
        }
        self.send(AppCommand::SaveWorkspace(memory));
    }

    /// Keeps the temporary tab once the operator typed on its page, shows the list of recent tabs
    /// when it is due, and saves positions some time after they changed. Returns whether the view
    /// must be built again.
    pub(crate) fn poll_workspace(&mut self, now: f64, tx: &mut Tx) -> bool {
        let kept = self.keep_edited_tab();
        if kept {
            self.save_changed_pages(tx);
        }
        self.poll_positions(now, tx);
        self.poll_switcher(now, tx) || kept
    }

    fn poll_positions(&mut self, now: f64, tx: &mut Tx) {
        if self.positions_wait() {
            self.sync_positions(tx);
        }
        self.reveal_selected_tab(tx);
        let mut tabs = self.workspace.tabs().iter();
        if !tabs.any(|tab| tab.offsets.changed()) || !self.saves_tabs() {
            return;
        }
        let due = *self.workspace.save_at.get_or_insert_with(|| {
            tx.wake_at_key(SAVE_WAKE, now + SCROLL_DELAY);
            now + SCROLL_DELAY
        });
        if now >= due {
            self.save_workspace_on_screen(tx);
        }
    }

    fn saved_tabs(&self, scroll: Scroll) -> SavedWorkspace {
        let json = |tab: SavedTab| {
            serde_json::to_value(tab)
                .inspect_err(|error| tracing::warn!(%error, "Left a tab out of the saved tabs"))
                .ok()
        };
        let open = self.workspace.tabs().iter().filter_map(|tab| {
            let page = self.tab_route(tab.id)?.clone();
            json(SavedTab::of(
                tab,
                page,
                self.page_destination(tab.id),
                scroll,
            ))
        });
        let closed = self.workspace.closed.iter().filter_map(|closed| {
            let TabPage::Parked(page) = &closed.tab.page else {
                return None;
            };
            let opens = closed.tab.opens.clone();
            json(SavedTab {
                position: Some(closed.at),
                ..SavedTab::of(&closed.tab, page.clone(), opens, scroll)
            })
        });
        let pane = SavedPane {
            selected: self.workspace.selected_position(),
            tabs: open.collect(),
        };
        SavedWorkspace::new(pane, closed.collect())
    }

    /// Brings the saved tabs back once, as soon as the app knows the connection and what it can
    /// show. Without tabs, only the page that was selected comes back. Returns whether another page
    /// is on screen.
    fn restore_tabs(&mut self) -> bool {
        let workspace = &self.workspace;
        let ready = !workspace.restored
            && workspace.overview_read
            && self.connections_loaded
            && !workspace.has_set_aside();
        let saved = match (&workspace.memory, self.active_connection()) {
            (Some(memory), Some(connection)) if ready => memory.get(&connection.id).cloned(),
            _ => return false,
        };
        self.workspace.restored = true;
        let Some(saved) = saved else {
            return false;
        };
        let tabs_on = self.tabs_on();
        let closed = saved.closed.iter().filter(|_| tabs_on);
        let mut closed: Vec<_> = closed.filter_map(SavedTab::read).collect();
        // Tabs that were closed since the app started are newer.
        let room = CLOSED.saturating_sub(self.workspace.closed.len());
        let trimmed = closed.len().saturating_sub(room);
        closed.drain(..trimmed);
        if trimmed > 0 {
            tracing::info!(trimmed, limit = CLOSED, "Forgot closed tabs over the limit");
        }
        for (place, (saved, visit)) in closed.into_iter().enumerate() {
            let at = saved.position.unwrap_or(usize::MAX);
            let tab = self.saved_tab(saved.title, TabKind::Normal, visit);
            self.workspace.closed.insert(place, ClosedTab { tab, at });
        }
        let pane = saved.panes.get(saved.focused_pane).or(saved.panes.first());
        let Some(pane) = pane else {
            return false;
        };
        let untouched = !self.workspace.page_opened
            && self.workspace.len() == 1
            && self.route == Route::Overview;
        self.workspace.drop_first_page();
        let mut tabs: Vec<Tab> = Vec::new();
        let mut keys: Vec<TabKey> = Vec::new();
        let mut selected = None;
        let mut duplicates = 0;
        for (at, value) in pane.tabs.iter().enumerate() {
            let Some((saved, visit)) = SavedTab::read(value) else {
                continue;
            };
            let key = visit.page.tab_key();
            if keys.contains(&key) || !untouched && self.tab_showing(&key).is_some() {
                duplicates += 1;
                continue;
            }
            keys.push(key);
            let tab = self.saved_tab(saved.title, saved.kind, visit);
            if at <= pane.selected || selected.is_none() {
                selected = Some(tab.id);
            }
            tabs.push(tab);
        }
        if !tabs_on {
            tabs.retain(|tab| untouched && Some(tab.id) == selected);
            for tab in &mut tabs {
                tab.kind = TabKind::Normal;
            }
        }
        tracing::info!(
            tabs = tabs.len(),
            duplicates,
            untouched,
            tabs_on,
            "Restored the saved tabs, without those of a page that has a tab"
        );
        self.workspace.tabs.splice(0..0, tabs);
        let returned = match selected.filter(|_| untouched) {
            Some(id) => self.show_saved(id),
            None => false,
        };
        self.workspace.arrange();
        returned
    }

    /// Selects a saved tab in the place of the Overview that the app started with.
    fn show_saved(&mut self, id: TabId) -> bool {
        let started = self.workspace.selected();
        if self.tab_route(id) == Some(&Route::Overview) {
            // Overview is on screen and loading.
            self.workspace.select(id, Route::Overview);
            self.workspace.restore_positions = true;
        } else {
            self.select_tab(id);
        }
        self.workspace.remove(started);
        true
    }

    fn saved_tab(&mut self, title: String, kind: TabKind, visit: Visit) -> Tab {
        let opens = visit.opens();
        Tab {
            title,
            offsets: Offsets::new(visit.left.scroll, visit.left.rows),
            ..self.workspace.new_tab(visit.page, opens, kind)
        }
    }
}
