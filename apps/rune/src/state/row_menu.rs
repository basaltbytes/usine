//! The open menu of one item, such as a task or a run, and the question that its **Cancel run…**
//! asks.

use rune::PointerPress;

use super::AppState;
use crate::commands::CommandCall;

/// The list that has the row of a task.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskList {
    Board,
    Tasks,
    /// The Running section of the sidebar.
    Sidebar,
}

/// The list that has the row of a run. One run can have a row in several of them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RunList {
    /// The Running section of the sidebar.
    Sidebar,
    Running,
    Recent,
    /// The history of the task on screen.
    History,
    /// The runs without a card, under a board.
    Uncarded,
    /// The attempts on the page of this worker.
    Attempts(String),
    /// The machines on the page of this worker.
    Machines(String),
}

/// The place that has the row of a page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageList {
    Sidebar,
    Breadcrumbs,
}

/// An item with a menu.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RowItem {
    Conversation(String),
    Task {
        project: String,
        item_key: String,
        list: TaskList,
    },
    Run {
        id: String,
        list: RunList,
    },
    /// A row or a crumb that opens a page.
    Page {
        list: PageList,
        page: CommandCall,
    },
    /// A chip or a link in text to a page of the app. The text can be in a panel over the page.
    /// `chip` is the key of a chip.
    Link {
        chip: Option<String>,
        page: CommandCall,
    },
    /// A link in text that leaves the app.
    Address(String),
    /// A project in the sidebar.
    Project(String),
    /// A foldable group of the sidebar that opens a page.
    Group {
        fold_key: &'static str,
        page: CommandCall,
    },
}

/// What opened a menu.
#[derive(Clone, Debug, PartialEq)]
pub enum MenuAnchor {
    /// A right click, or the menu key, on the element with the key `row`.
    Row {
        at: PointerPress,
        row: Option<String>,
    },
    /// The `⋯` button of the item.
    Button,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RowSubmenu {
    MoveTo,
    RunHistory,
}

/// The open menu of an item.
#[derive(Clone, Debug, PartialEq)]
pub struct RowMenu {
    pub of: RowItem,
    pub at: MenuAnchor,
    pub submenu: Option<RowSubmenu>,
}

/// The run that the operator is asked about before it is canceled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CancelRunConfirm {
    /// The item whose menu asks. Its list tells whether the run can still be canceled.
    pub of: RowItem,
    pub run_id: String,
    pub loop_name: String,
    /// The issue or pull request of the run, as in `issue #142`.
    pub subject: Option<String>,
}

impl AppState {
    /// Opens the menu of `of` in place of any other menu, and of the card beside the row.
    pub fn open_row_menu(&mut self, of: RowItem, at: MenuAnchor) {
        self.close_menus();
        self.hover_cards.close();
        self.row_menu = Some(RowMenu {
            of,
            at,
            submenu: None,
        });
    }

    /// Whether the menu of this item is open. Its row stays lit under it.
    pub fn row_menu_open(&self, of: &RowItem) -> bool {
        self.row_menu.as_ref().is_some_and(|menu| menu.of == *of)
    }

    pub(crate) fn row_submenu_open(&self, submenu: RowSubmenu) -> bool {
        self.row_menu
            .as_ref()
            .is_some_and(|menu| menu.submenu == Some(submenu))
    }

    pub(crate) fn set_row_submenu(&mut self, submenu: Option<RowSubmenu>) {
        if let Some(menu) = &mut self.row_menu {
            menu.submenu = submenu;
        }
    }
}
