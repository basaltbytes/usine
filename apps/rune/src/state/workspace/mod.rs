//! The open tabs. [`AppState::route`] stays the page on screen: the selected tab points at it, and
//! every other tab holds the route of its own page.

mod pages;
mod saved;
mod scroll;
mod setup;
mod switcher;
mod titles;
mod typed;

#[cfg(test)]
mod tests;

use std::cell::{Cell, RefCell};
use std::cmp::Reverse;
use std::collections::HashMap;
use std::fmt;

use rune::{PointerPress, Tx};
use rune_kit::shell::TabDragState;
use serde::{Deserialize, Serialize};
use usine_rune_core::config::{SavedWorkspace, WorkspaceMemory};

pub(crate) use scroll::Offsets;
use switcher::Switcher;
use typed::PageEdits;

use super::refresh::PageReads;
use super::{Destination, EntityEditorState, Route};
use crate::ui::shell::tabs::{STRIP, tab_key};

/// How many closed tabs can open again.
const CLOSED: usize = 10;
/// When the page that the app starts with was selected.
const FIRST_SELECTION: u64 = 1;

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
    /// In the temporary tab, which moves after the current one.
    Temporary,
    /// In a normal tab after the current one, which is then selected.
    Normal,
    /// In a normal tab after the current one, which stays selected.
    Behind,
}

/// How long a tab stays.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TabKind {
    /// The next page that a click opens takes its place. There is at most one.
    Temporary,
    #[default]
    Normal,
    /// Comes before every tab that isn't pinned. Only its menu closes it.
    Pinned,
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
    kind: TabKind,
    /// The tab that was on screen when this one opened behind it.
    opener: Option<TabId>,
    /// Orders the tabs by when they were selected. Zero for a tab that never was.
    selected_at: u64,
    page: TabPage,
    offsets: Offsets,
    /// What the page opens on the first time it is selected, when its route doesn't tell.
    opens: Option<Destination>,
    /// The failed reads of the page while another tab is selected.
    reads: PageReads,
    /// How often the tab rang since it was selected last.
    pub rings: u32,
}

impl Tab {
    pub fn is_temporary(&self) -> bool {
        self.kind == TabKind::Temporary
    }

    pub fn is_pinned(&self) -> bool {
        self.kind == TabKind::Pinned
    }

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
    /// Whether the list of all tabs is open.
    pub list_open: bool,
    pub(crate) switcher: Option<Switcher>,
    last_id: u64,
    selections: u64,
    /// How wide the strip was drawn. It changes without a handler.
    strip_width: Cell<f32>,
    /// What the strip was scrolled for: the selected tab, its place, the number of tabs, and the
    /// width.
    revealed: Option<(TabId, usize, usize, f32)>,
    /// Where the command that runs now opens its page, when its caller said so.
    pub(crate) open_in: Option<OpenIn>,
    /// Whether the command that runs now belongs to a link on the page of the selected tab.
    pub(in crate::state) from_page: bool,
    /// The page in the temporary tab, as the operator left its text and settings.
    edits: Option<PageEdits>,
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
    /// The element that the page which this handler opened shows near its top, in place of the
    /// position that the page had.
    open_at: Option<&'static str>,
    /// What was saved last, with every scroll position left out.
    saved_pages: SavedWorkspace,
    /// When to save the positions that changed.
    save_at: Option<f64>,
}

fn unpinned<'a>(tabs: impl Iterator<Item = &'a Tab>) -> Vec<TabId> {
    let tabs = tabs.filter(|tab| !tab.is_pinned());
    tabs.map(|tab| tab.id).collect()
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
                kind: TabKind::Normal,
                opener: None,
                selected_at: FIRST_SELECTION,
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
            list_open: false,
            switcher: None,
            last_id: id.0,
            selections: FIRST_SELECTION,
            strip_width: Cell::new(0.0),
            revealed: None,
            open_in: None,
            from_page: false,
            edits: None,
            page_opened: false,
            overview_read: false,
            restored: false,
            memory,
            lists: HashMap::new(),
            drawn: RefCell::new(None),
            restore_positions: false,
            open_at: None,
            saved_pages: SavedWorkspace::default(),
            save_at: None,
        }
    }

    /// Forgets the tabs of the instance. The saved tabs of every connection stay.
    pub(super) fn reset(&mut self) {
        *self = Self::after(self.last_id, self.memory.take());
    }

    /// Shows the element `key` near the top of the page that this handler opened.
    pub(super) fn open_at(&mut self, key: &'static str) {
        self.open_at = Some(key);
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

    fn new_tab(&mut self, route: Route, opens: Option<Destination>, kind: TabKind) -> Tab {
        self.last_id += 1;
        Tab {
            id: TabId(self.last_id),
            title: String::new(),
            kind,
            opener: None,
            selected_at: 0,
            offsets: self.offsets_of(&route),
            page: TabPage::Parked(route),
            opens,
            reads: PageReads::default(),
            rings: 0,
        }
    }

    /// Puts a tab after the selected one.
    fn insert_next(&mut self, route: Route, kind: TabKind) -> TabId {
        let tab = self.new_tab(route, None, kind);
        let id = tab.id;
        self.insert(tab, self.selected_position() + 1);
        id
    }

    /// Puts a normal tab after the selected one, and after those that opened behind it before.
    fn insert_behind(&mut self, route: Route, opens: Option<Destination>) {
        let opener = Some(self.selected);
        let mut at = self.pinned().max(self.selected_position() + 1);
        while self.tabs.get(at).is_some_and(|tab| tab.opener == opener) {
            at += 1;
        }
        let tab = Tab {
            opener,
            ..self.new_tab(route, opens, TabKind::Normal)
        };
        self.insert(tab, at);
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
            // The strip draws the last ring of a tab again when it is no longer the selected one.
            tab.rings = 0;
            self.selected = id;
        }
    }

    /// Puts a tab at `at`, or after the pinned tabs if it isn't one.
    fn insert(&mut self, tab: Tab, at: usize) {
        let first = if tab.is_pinned() { 0 } else { self.pinned() };
        self.tabs.insert(at.clamp(first, self.tabs.len()), tab);
    }

    /// How many tabs are pinned. They come first.
    fn pinned(&self) -> usize {
        self.tabs.iter().filter(|tab| tab.is_pinned()).count()
    }

    /// The temporary tab of the strip.
    fn temporary(&self) -> Option<TabId> {
        let mut tabs = self.tabs.iter();
        tabs.find(|tab| tab.is_temporary()).map(|tab| tab.id)
    }

    /// Moves the temporary tab `id` right of the selected one.
    fn move_after_selected(&mut self, id: TabId) {
        if let Some(at) = self.position(id) {
            let tab = self.tabs.remove(at);
            self.insert(tab, self.selected_position() + 1);
        }
    }

    /// Makes tab `id` a normal one if it is temporary. Returns whether it was.
    pub(crate) fn keep(&mut self, id: TabId) -> bool {
        let tab = self.tab_mut(id).filter(|tab| tab.is_temporary());
        let Some(tab) = tab else {
            return false;
        };
        tab.kind = TabKind::Normal;
        tracing::info!(tab = %id, "Kept the temporary tab");
        true
    }

    /// Pins a tab after the pinned ones, or puts it first of the others.
    pub(crate) fn set_pinned(&mut self, id: TabId, pinned: bool) -> bool {
        let at = self.position(id);
        let Some(at) = at.filter(|at| self.tabs[*at].is_pinned() != pinned) else {
            return false;
        };
        let mut tab = self.tabs.remove(at);
        tab.kind = if pinned {
            TabKind::Pinned
        } else {
            TabKind::Normal
        };
        self.tabs.insert(self.pinned(), tab);
        true
    }

    /// Closes the Overview that the app started with, once the operator opened another page. No one
    /// chose it, so it has no place beside the saved tabs.
    fn drop_first_page(&mut self) {
        let selected = self.selected;
        self.tabs
            .retain(|tab| tab.selected_at != FIRST_SELECTION || tab.id == selected);
    }

    /// Puts the pinned tabs first, and leaves one temporary tab: the one on screen, or else the
    /// first.
    fn arrange(&mut self) {
        self.tabs.sort_by_key(|tab| !tab.is_pinned());
        let on_screen = self.selected_tab().filter(|tab| tab.is_temporary());
        let stays = on_screen.map(|tab| tab.id).or(self.temporary());
        for tab in &mut self.tabs {
            if tab.is_temporary() && Some(tab.id) != stays {
                tab.kind = TabKind::Normal;
            }
        }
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

    fn remember_closed(&mut self, mut closed: ClosedTab) {
        closed.tab.kind = TabKind::Normal;
        closed.tab.opener = None;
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
        self.list_open = false;
        self.switcher = None;
        self.drag = TabDragState::default();
        for tab in &mut self.tabs {
            tab.kind = TabKind::Normal;
        }
    }

    /// The tab that was selected last among those that `counts` accepts. Among tabs that never were,
    /// the one closest to the selected tab.
    fn used_last(&self, counts: impl Fn(&Tab) -> bool) -> Option<TabId> {
        let from = self.selected_position();
        let tabs = self.tabs.iter().enumerate();
        tabs.filter(|(_, tab)| counts(tab))
            .max_by_key(|(at, tab)| (tab.selected_at, Reverse(at.abs_diff(from))))
            .map(|(_, tab)| tab.id)
    }

    /// The tabs beside `id` that aren't pinned.
    pub(crate) fn others(&self, id: TabId) -> Vec<TabId> {
        unpinned(self.tabs.iter().filter(|tab| tab.id != id))
    }

    /// The tabs to the right of `id` that aren't pinned.
    pub(crate) fn right_of(&self, id: TabId) -> Vec<TabId> {
        unpinned(self.tabs.iter().skip_while(|tab| tab.id != id).skip(1))
    }

    /// The tab that was selected last among those that aren't pinned.
    pub(crate) fn last_unpinned(&self) -> Option<TabId> {
        self.used_last(|tab| !tab.is_pinned())
    }

    /// Moves a tab by one place, which makes it a normal tab. Among the pinned tabs it gets pinned,
    /// and outside them it isn't. Returns whether it had room.
    pub(crate) fn move_tab(&mut self, position: usize, side: Side) -> bool {
        let to = match side {
            Side::Left => position.checked_sub(1),
            Side::Right => position.checked_add(1),
        };
        let Some(to) = to.filter(|to| position.max(*to) < self.tabs.len()) else {
            return false;
        };
        let mut tab = self.tabs.remove(position);
        let pinned = self.pinned();
        let stays_pinned = tab.is_pinned() && to == pinned;
        tab.kind = if to < pinned || stays_pinned {
            TabKind::Pinned
        } else {
            TabKind::Normal
        };
        self.tabs.insert(to, tab);
        true
    }
}
