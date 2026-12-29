//! The tabs in the order of their last use, to choose from while Control is held.

use std::cmp::Reverse;

use rune::{Tx, WakeKey};

use super::{Side, TabId, Workspace};
use crate::state::AppState;
use crate::ui::shell::tab_switcher::{LIST, row_key};

const WAKE: WakeKey = WakeKey::new(0x7265_6365);
/// How long Control is held before the list shows, in seconds. A quick press shows no list.
const DELAY: f64 = 0.15;

pub(crate) struct Switcher {
    /// The tab on screen is the first.
    tabs: Vec<TabId>,
    /// The place of the chosen tab among them.
    at: usize,
    /// When the list shows, or `None` once it does.
    shows_at: Option<f64>,
}

impl Switcher {
    pub(crate) fn tabs(&self) -> &[TabId] {
        &self.tabs
    }

    pub(crate) fn chosen(&self) -> Option<TabId> {
        self.tabs.get(self.at).copied()
    }

    pub(crate) fn is_shown(&self) -> bool {
        self.shows_at.is_none()
    }

    /// Scrolls the list to the chosen tab.
    fn reveal_chosen(&self, tx: &mut Tx) {
        if let Some(tab) = self.chosen().filter(|_| self.is_shown()) {
            tx.scroll_into_view_in(LIST, row_key(tab));
        }
    }
}

impl Workspace {
    /// The tabs of the strip, the one used last first.
    fn recent(&self) -> Vec<TabId> {
        let mut tabs: Vec<_> = self.tabs.iter().collect();
        tabs.sort_by_key(|tab| Reverse(tab.selected_at));
        tabs.into_iter().map(|tab| tab.id).collect()
    }
}

impl AppState {
    /// Shows the list on the tab used before, for a scene.
    pub(crate) fn show_recent_tabs(&mut self) {
        self.workspace.switcher = Some(Switcher {
            tabs: self.workspace.recent(),
            at: 1,
            shows_at: None,
        });
    }

    /// Chooses the next tab in the order of the last use, or the one before it. The tab is selected
    /// once Control comes up, or at once when nothing holds it, as in the command palette.
    pub(crate) fn choose_recent_tab(&mut self, side: Side, tx: &mut Tx) {
        let open = self.workspace.switcher.take();
        let mut switcher = open.unwrap_or_else(|| Switcher {
            tabs: self.workspace.recent(),
            at: 0,
            shows_at: Some(tx.clock() + DELAY),
        });
        let count = switcher.tabs.len();
        let step = match side {
            Side::Left => count - 1,
            Side::Right => 1,
        };
        // A second press shows the list at once.
        switcher.shows_at = switcher.shows_at.filter(|_| switcher.at == 0);
        switcher.at = (switcher.at + step) % count;
        if let Some(due) = switcher.shows_at {
            tx.wake_at_key(WAKE, due);
        }
        switcher.reveal_chosen(tx);
        self.workspace.switcher = Some(switcher);
        if !tx.mods().ctrl {
            self.select_chosen_tab(tx);
        }
    }

    /// Selects the chosen tab, because Control came up.
    pub(crate) fn select_chosen_tab(&mut self, tx: &mut Tx) {
        let switcher = self.workspace.switcher.take();
        if let Some(tab) = switcher.and_then(|switcher| switcher.chosen()) {
            self.select_tab(tab);
            tx.instant();
            self.sync_workspace(tx);
        }
    }

    /// Shows the list when it is due. Returns whether it did.
    pub(super) fn poll_switcher(&mut self, now: f64, tx: &mut Tx) -> bool {
        let switcher = self.workspace.switcher.as_mut();
        let due = switcher.filter(|open| open.shows_at.is_some_and(|due| now >= due));
        let Some(switcher) = due else {
            return false;
        };
        switcher.shows_at = None;
        switcher.reveal_chosen(tx);
        true
    }
}
