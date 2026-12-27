//! The open tabs. [`AppState::route`] stays the page on screen: the selected tab points at it, and
//! every other tab holds the route of its own page.

mod pages;
mod saved;
mod scroll;
mod setup;
mod titles;

#[cfg(test)]
mod tests;

use std::cell::{Cell, RefCell};
use std::cmp::Reverse;
use std::collections::HashMap;
use std::fmt;

use rune::{PointerPress, Tx};
use rune_kit::shell::TabDragState;
use usine_rune_core::config::{SavedWorkspace, WorkspaceMemory};

pub(crate) use scroll::Offsets;

use super::refresh::PageReads;
use super::{Destination, EntityEditorState, Route};
use crate::ui::shell::tabs::{STRIP, tab_key};

/// How many closed tabs can open again.
const CLOSED: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TabId(u64);

impl fmt::Display for TabId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Where a page opens that no tab shows yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenIn {
    /// In the place of the page on screen.
    Current,
    /// In a tab after the current one, which is then selected.
    NewTab,
    /// In a tab after the current one, which stays selected.
    Behind,
}

/// A side of a tab in the strip.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
}

#[derive(Clone, Debug)]
pub enum TabPage {
    /// The page is [`AppState::route`](super::AppState::route).
    OnScreen,
    Parked(Route),
}

#[derive(Debug)]
pub struct Tab {
    pub id: TabId,
    /// The last title that the data of the app gave this page. Empty until there is one.
    pub title: String,
    /// Orders the tabs by when they were selected. Zero for a tab that never was.
    selected_at: u64,
    page: TabPage,
    offsets: Offsets,
    /// What the page opens on the first time it is selected, when its route doesn't tell.
    opens: Option<Destination>,
    /// The failed reads of the page while another tab is selected.
    reads: PageReads,
    /// How often the tab rang.
    pub rings: u32,
}

impl Tab {
    fn replace_page(&mut self, offsets: Offsets) {
        self.title.clear();
        self.offsets = offsets;
        self.opens = None;
        self.reads = PageReads::default();
    }
}

struct ClosedTab {
    tab: Tab,
    /// Its place among the tabs.
    at: usize,
}

pub struct Workspace {
    tabs: Vec<Tab>,
    set_aside: Option<setup::SetAside>,
    /// The editor of the settings tab that is set aside. The tab of the setup uses the one of the
    /// app.
    pub(super) editor_aside: EntityEditorState,
    selected: TabId,
    /// The tab closed last is at the end.
    closed: Vec<ClosedTab>,
    pub drag: TabDragState,
    /// The tab whose context menu is open, and where.
    pub menu: Option<(TabId, PointerPress)>,
    last_id: u64,
    selections: u64,
    /// How wide the strip was drawn. It changes without a handler.
    strip_width: Cell<f32>,
    /// What the strip was scrolled for: the selected tab, its place, the number of tabs, and the
    /// width.
    revealed: Option<(TabId, usize, usize, f32)>,
    /// Where the command that runs now opens its page, when its caller said so.
    pub(crate) open_in: Option<OpenIn>,
    /// Whether the open palette puts the page that is chosen in a new tab.
    pub(crate) palette_opens_tab: bool,
    /// Whether the user opened a page. Before the saved tabs come back, that page stays selected.
    pub(super) page_opened: bool,
    /// Whether a full Overview read arrived. A shell without the attention list doesn't count.
    overview_read: bool,
    /// Whether the saved tabs are back, so that saving can't lose them.
    restored: bool,
    memory: Option<WorkspaceMemory>,
    /// The positions of the [list pages](Route::is_list) that no tab shows, until the app closes or
    /// connects to another instance.
    lists: HashMap<Route, Offsets>,
    /// The page in the last frame. It changes without a handler.
    drawn: RefCell<Option<scroll::DrawnPage>>,
    /// Whether this handler selected a tab whose page goes back to its positions.
    restore_positions: bool,
    /// What was saved last, with every scroll position left out.
    saved_pages: SavedWorkspace,
    /// When to save the positions that changed.
    save_at: Option<f64>,
}

impl Default for Workspace {
    fn default() -> Self {
        Self::after(0, None)
    }
}

impl Workspace {
    /// One tab, with an ID that no earlier tab had.
    fn after(last_id: u64, memory: Option<WorkspaceMemory>) -> Self {
        let id = TabId(last_id + 1);
        Self {
            tabs: vec![Tab {
                id,
                title: String::new(),
                selected_at: 1,
                page: TabPage::OnScreen,
                offsets: Offsets::default(),
                opens: None,
                reads: PageReads::default(),
                rings: 0,
            }],
            set_aside: None,
            editor_aside: EntityEditorState::default(),
            selected: id,
            closed: Vec::new(),
            drag: TabDragState::default(),
            menu: None,
            last_id: id.0,
            selections: 1,
            strip_width: Cell::new(0.0),
            revealed: None,
            open_in: None,
            palette_opens_tab: false,
            page_opened: false,
            overview_read: false,
            restored: false,
            memory,
            lists: HashMap::new(),
            drawn: RefCell::new(None),
            restore_positions: false,
            saved_pages: SavedWorkspace::default(),
            save_at: None,
        }
    }

    /// Forgets the tabs of the instance. The saved tabs of every connection stay.
    pub(super) fn reset(&mut self) {
        *self = Self::after(self.last_id, self.memory.take());
    }

    pub(crate) fn set_strip_width(&self, width: f32) {
        self.strip_width.set(width);
    }

    /// Scrolls the strip to the selected tab when the tab, its place, or the strip changed.
    fn reveal_selected(&mut self, tx: &mut Tx) {
        let shown = (
            self.selected,
            self.selected_position(),
            self.tabs.len(),
            self.strip_width.get(),
        );
        if self.revealed != Some(shown) {
            self.revealed = Some(shown);
            tx.scroll_into_view_in(format!("{STRIP}-scroll"), tab_key(self.selected));
        }
    }

    pub fn tabs(&self) -> &[Tab] {
        &self.tabs
    }

    pub fn selected(&self) -> TabId {
        self.selected
    }

    pub(crate) fn len(&self) -> usize {
        self.tabs.len()
    }

    pub fn has_closed(&self) -> bool {
        !self.closed.is_empty()
    }

    pub fn position(&self, id: TabId) -> Option<usize> {
        self.tabs.iter().position(|tab| tab.id == id)
    }

    /// The place of the selected tab.
    pub fn selected_position(&self) -> usize {
        self.position(self.selected).unwrap_or_default()
    }

    pub fn tab_at(&self, position: usize) -> Option<TabId> {
        self.tabs.get(position).map(|tab| tab.id)
    }

    fn tab(&self, id: TabId) -> Option<&Tab> {
        self.with_set_aside().find(|tab| tab.id == id)
    }

    fn tab_mut(&mut self, id: TabId) -> Option<&mut Tab> {
        let aside = self.set_aside.iter_mut().flat_map(|aside| &mut aside.tabs);
        self.tabs.iter_mut().chain(aside).find(|tab| tab.id == id)
    }

    /// The pages of the tabs that aren't selected.
    pub(super) fn parked_pages(&self) -> impl Iterator<Item = (TabId, Route)> {
        self.with_set_aside().filter_map(|tab| match &tab.page {
            TabPage::Parked(route) => Some((tab.id, route.clone())),
            TabPage::OnScreen => None,
        })
    }

    pub(super) fn reads_of(&mut self, id: TabId) -> Option<&mut PageReads> {
        self.tab_mut(id).map(|tab| &mut tab.reads)
    }

    pub(super) fn parked_reads(&mut self) -> impl Iterator<Item = &mut PageReads> {
        let aside = self.set_aside.iter_mut().flat_map(|aside| &mut aside.tabs);
        let tabs = self.tabs.iter_mut().chain(aside);
        tabs.map(|tab| &mut tab.reads)
    }

    fn selected_tab(&self) -> Option<&Tab> {
        self.tab(self.selected)
    }

    fn new_tab(&mut self, route: Route, opens: Option<Destination>) -> Tab {
        self.last_id += 1;
        Tab {
            id: TabId(self.last_id),
            title: String::new(),
            selected_at: 0,
            offsets: self.offsets_of(&route),
            page: TabPage::Parked(route),
            opens,
            reads: PageReads::default(),
            rings: 0,
        }
    }

    /// Puts a tab after the selected one.
    fn insert_next(&mut self, route: Route, opens: Option<Destination>) -> TabId {
        let tab = self.new_tab(route, opens);
        let id = tab.id;
        self.tabs.insert(self.selected_position() + 1, tab);
        id
    }

    /// Selects `id`: the tab that was selected keeps `left`, the route it showed.
    fn select(&mut self, id: TabId, left: Route) {
        if id == self.selected {
            return;
        }
        let before = self.selected;
        if let Some(tab) = self.tab_mut(before) {
            tab.page = TabPage::Parked(left);
        }
        self.selections += 1;
        let now = self.selections;
        if let Some(tab) = self.tab_mut(id) {
            tab.page = TabPage::OnScreen;
            tab.selected_at = now;
            self.selected = id;
        }
    }

    fn insert(&mut self, tab: Tab, at: usize) {
        self.tabs.insert(at.min(self.tabs.len()), tab);
    }

    /// Forgets what the selected tab kept of `left`, the page before `route`.
    fn replace_page(&mut self, left: &Route, route: &Route) {
        let selected = self.selected;
        self.keep_list(selected, left);
        let offsets = self.offsets_of(route);
        self.restore_positions = route.is_list();
        if let Some(tab) = self.tab_mut(selected) {
            tab.replace_page(offsets);
        }
    }

    /// Keeps the positions of `route`, a page that leaves tab `id`, if it is a list.
    fn keep_list(&mut self, id: TabId, route: &Route) {
        if route.is_list()
            && let Some(tab) = self.tab(id)
        {
            let offsets = tab.offsets.clone();
            self.lists.insert(route.clone(), offsets);
        }
    }

    /// The positions that `route` opens with: those of the last time if it is a list.
    fn offsets_of(&mut self, route: &Route) -> Offsets {
        self.lists.remove(route).unwrap_or_default()
    }

    /// Lets the list page `route` open at its top, to show something else than the last time.
    pub(in crate::state) fn forget_list(&mut self, route: &Route) {
        self.lists.remove(route);
    }

    /// Changes the page of a tab that isn't selected. Returns the page before.
    fn replace_parked(&mut self, id: TabId, route: Route) -> Option<Route> {
        let TabPage::Parked(left) = self.tab(id)?.page.clone() else {
            return None;
        };
        self.keep_list(id, &left);
        let offsets = self.offsets_of(&route);
        let tab = self.tab_mut(id)?;
        tab.page = TabPage::Parked(route);
        tab.replace_page(offsets);
        Some(left)
    }

    /// Takes a tab that isn't selected out of the strip.
    fn remove(&mut self, id: TabId) -> Option<Tab> {
        if id == self.selected {
            return None;
        }
        match self.position(id) {
            Some(at) => Some(self.tabs.remove(at)),
            None => self.set_aside.as_mut()?.remove(id),
        }
    }

    fn remember_closed(&mut self, closed: ClosedTab) {
        self.closed.push(closed);
        if self.closed.len() > CLOSED {
            self.closed.remove(0);
            tracing::info!(limit = CLOSED, "Forgot the tab that was closed longest ago");
        }
    }

    /// Forgets what only the strip offers.
    fn forget_strip(&mut self) {
        self.closed.clear();
        self.menu = None;
        self.drag = TabDragState::default();
        self.palette_opens_tab = false;
    }

    /// The tab that was selected last, leaving out `closing`. Among tabs that never were, the one
    /// closest to the selected tab.
    fn used_before(&self, closing: &[TabId]) -> Option<TabId> {
        let from = self.selected_position();
        let kept = self.tabs.iter().enumerate();
        kept.filter(|(_, tab)| !closing.contains(&tab.id))
            .max_by_key(|(at, tab)| (tab.selected_at, Reverse(at.abs_diff(from))))
            .map(|(_, tab)| tab.id)
    }

    /// Moves a tab by one place. Returns whether it had room.
    pub(crate) fn move_tab(&mut self, position: usize, side: Side) -> bool {
        let to = match side {
            Side::Left => position.checked_sub(1),
            Side::Right => position.checked_add(1),
        };
        match to.filter(|to| position.max(*to) < self.tabs.len()) {
            Some(to) => {
                self.tabs.swap(position, to);
                true
            }
            None => false,
        }
    }
}
