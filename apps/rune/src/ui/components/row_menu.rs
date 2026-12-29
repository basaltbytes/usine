//! The menu of an item: a right click on its row opens it at the pointer, and so does the item's
//! `⋯` button, if it has one.
//!
//! [`entries`] is the one list of what an item offers now. The menu leaves out what it doesn't
//! offer, and dims nothing.

mod pages;
mod run;
mod task;

use std::rc::Rc;

use rune::{Chord, ChordKey, ChordMod, El, Icon, Key, KeyEvent, Mods, PointerPress, Tx, el, row};
use rune_kit::{
    ControlSize, IconButton, IconButtonVariant, Menu, MenuEntry, MenuItem, Placement, context_menu,
};
use tracing::info;

use super::{in_app_link, mount_with_pages};
use crate::commands::{CommandCall, ids, is_plain};
use crate::state::{AppState, MenuAnchor, RowItem, RowSubmenu};
use crate::theme::{UsineTheme, icons, top_dialog};
use crate::ui::markdown::sanitize_key_segment;

pub(crate) use run::{item_subject, run_actions, supplies_page_commands};

/// The width of the menu of a row, and of the other menus at the pointer.
pub(crate) const MENU_WIDTH: f32 = 208.0;

/// An element with the menu of an item.
pub(crate) trait HasRowMenu {
    /// Opens the menu of `of` on a right click, and on the menu key while the focus is in the
    /// element. The focus returns to the element, so give it its key first.
    fn row_menu(self, of: RowItem) -> El;
}

impl HasRowMenu for El {
    fn row_menu(self, of: RowItem) -> El {
        let row = self.key_ref().map(str::to_owned);
        self.on_secondary_press(move |s: &mut AppState, at: PointerPress, _: &mut Tx| {
            let row = row.clone();
            s.open_row_menu(of.clone(), MenuAnchor::Row { at, row });
        })
    }
}

/// The item of the Markdown link `url`, for its menu.
pub(crate) fn link_item(state: &AppState, url: &str) -> RowItem {
    match in_app_link(state, url) {
        Some(page) => page_link(page),
        None => RowItem::Address(url.to_owned()),
    }
}

/// The item of a link in text that runs `page`.
pub(crate) fn page_link(page: CommandCall) -> RowItem {
    RowItem::Link { chip: None, page }
}

/// The start of a row of a list. While `lit`, it looks as under the pointer: its menu is open.
pub(crate) fn lit_row(lit: bool, theme: &UsineTheme) -> El {
    if lit {
        row().fill(theme.colors.hover_subtle)
    } else {
        row()
    }
}

/// The `⋯` button of `of`, which has the key `key`.
pub(crate) fn menu_button(
    state: &AppState,
    of: RowItem,
    key: String,
    label: String,
    help: Option<&str>,
) -> El {
    let theme = &state.theme;
    let menu = state.row_menu.as_ref();
    let open = menu.is_some_and(|menu| menu.of == of && menu.at == MenuAnchor::Button);
    let menu_key = menu_key(&of);
    let button = IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(label)
        .expanded(open)
        .on_press(move |s: &mut AppState| s.open_row_menu(of.clone(), MenuAnchor::Button));
    let button = match help {
        Some(help) => button.help(help),
        None => button,
    };
    Menu::new(menu_key)
        .trigger(button.build(&theme.kit).key(key))
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
}

fn menu_key(of: &RowItem) -> String {
    match of {
        RowItem::Conversation(id) => format!("conversation-menu-{}", sanitize_key_segment(id)),
        RowItem::Task { item_key, .. } => format!("task-menu-{item_key}"),
        RowItem::Run { id, .. } => format!("run-menu-{id}"),
        RowItem::Page { .. } | RowItem::Link { .. } | RowItem::Address(_) => "page-menu".to_owned(),
        RowItem::Project(id) => format!("project-menu-{id}"),
        RowItem::Group { fold_key, .. } => format!("group-menu-{fold_key}"),
    }
}

/// How an entry runs a command, as the row of the item does.
type RunCommand = fn(&mut AppState, CommandCall, &mut Tx) -> bool;
type Act = Rc<dyn Fn(&mut AppState, &mut Tx)>;

enum Does {
    Command(CommandCall, RunCommand),
    /// Runs the code of another control. `command` is what the page calls it, for its shortcut.
    Act {
        act: Act,
        command: Option<CommandCall>,
    },
    Submenu {
        submenu: RowSubmenu,
        entries: Vec<MenuEntry>,
        /// What opens a page inside it, by the key of the entry.
        pages: Vec<(String, CommandCall)>,
        opened: Rc<dyn Fn(&mut AppState)>,
    },
}

enum Mark {
    Glyph(&'static Icon),
    Lead(El),
}

/// One entry of a menu.
struct Entry {
    key: String,
    label: String,
    mark: Mark,
    does: Does,
    /// Picks the entry while the menu is open.
    access: Option<char>,
    help: Option<String>,
    badge: Option<String>,
    danger: bool,
}

/// The entries of an item, in groups between separators.
type Groups = Vec<Vec<Entry>>;

impl Entry {
    fn new(label: impl Into<String>, glyph: &'static Icon, does: Does) -> Self {
        let label = label.into();
        Self {
            key: label.trim_end_matches('…').to_lowercase().replace(' ', "-"),
            label,
            mark: Mark::Glyph(glyph),
            does,
            access: None,
            help: None,
            badge: None,
            danger: false,
        }
    }

    fn command(label: &str, glyph: &'static Icon, call: impl Into<CommandCall>) -> Self {
        let run: RunCommand = |s, call, tx| s.run_command(call, tx);
        Self::new(label, glyph, Does::Command(call.into(), run))
    }

    fn act(
        label: impl Into<String>,
        glyph: &'static Icon,
        act: impl Fn(&mut AppState, &mut Tx) + 'static,
    ) -> Self {
        let act = Rc::new(act);
        Self::new(label, glyph, Does::Act { act, command: None })
    }

    fn access(mut self, letter: char) -> Self {
        self.access = Some(letter);
        self
    }

    fn run_with(mut self, run: RunCommand) -> Self {
        if let Does::Command(_, how) = &mut self.does {
            *how = run;
        }
        self
    }

    /// Whether the entry does something now.
    fn runs(&self, state: &AppState) -> bool {
        match &self.does {
            Does::Command(call, _) => state.commands.can_run(call, state),
            Does::Act { .. } | Does::Submenu { .. } => true,
        }
    }

    /// The pages that a middle press in the entry can open in a tab, by key.
    fn pages(&self, state: &AppState) -> Vec<(String, CommandCall)> {
        match &self.does {
            Does::Command(call, _) if state.commands.opens_page(call) => {
                vec![(self.key.clone(), call.clone())]
            }
            Does::Command(call, _) if call.id == ids::TAB_OPEN => {
                let page = call.target.as_deref().map(CommandCall::from);
                page.map(|page| (self.key.clone(), page))
                    .into_iter()
                    .collect()
            }
            Does::Submenu { pages, .. } => pages.clone(),
            _ => Vec::new(),
        }
    }

    /// The shortcut that does the same while the menu is open, unless the menu
    /// [takes](menu_takes) its key.
    fn chord(&self, state: &AppState, letters: &[char]) -> Option<String> {
        let call = match &self.does {
            Does::Command(call, _) => Some(call),
            Does::Act { command, .. } => command.as_ref(),
            Does::Submenu { .. } => None,
        };
        let usable = |chord: &Chord| !menu_takes(chord, letters);
        let chord = call.and_then(|call| state.chords(call).find(usable));
        chord.map(|chord| chord.label())
    }

    fn item(self, state: &AppState, letters: &[char]) -> MenuItem {
        let chord = self.chord(state, letters);
        let letter = self.access.map(|letter| letter.to_ascii_uppercase());
        let shortcut = match (&chord, letter) {
            (Some(chord), Some(letter)) => Some(format!("{chord} or {letter}")),
            (chord, letter) => chord.clone().or_else(|| letter.map(String::from)),
        };
        let mut item = MenuItem::new(self.label).key(self.key).danger(self.danger);
        item = match self.mark {
            Mark::Glyph(glyph) => item.icon(glyph),
            Mark::Lead(mark) => item.lead(mark),
        };
        if let Some(letter) = self.access {
            item = item.access_key(letter);
        }
        if let Some(shortcut) = shortcut {
            item = item.shortcut(shortcut);
        }
        if let Some(help) = self.help {
            item = item.help(match chord {
                Some(chord) => format!("{help} ({chord})"),
                None => help,
            });
        }
        if let Some(badge) = self.badge {
            item = item.badge(badge);
        }
        match self.does {
            Does::Command(call, run) => item.on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                close(s);
                run(s, call.clone(), tx);
            }),
            Does::Act { act, .. } => item.on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                close(s);
                act(s, tx);
            }),
            Does::Submenu {
                submenu,
                entries,
                opened,
                ..
            } => {
                let open = state.row_submenu_open(submenu);
                let set = Rc::new(move |s: &mut AppState, open: bool| {
                    s.set_row_submenu(open.then_some(submenu));
                    if open {
                        opened(s);
                    }
                });
                // A click opens it at once: the kit's menu waits for the pointer to rest on it.
                let click = set.clone();
                item.submenu(entries, open)
                    .on_submenu(move |s: &mut AppState, open| set(s, open))
                    .on_select(move |s: &mut AppState| click(s, true))
            }
        }
    }
}

/// **Copy link** to the page that `call` opens, if the web UI has it.
fn copy_link(state: &AppState, call: &CommandCall) -> Option<Entry> {
    state.page_link(call)?;
    let copy = ids::LINK_COPY.on(call.to_string());
    Some(Entry::command("Copy link", &icons::LINK, copy).access('c'))
}

/// **Open in new tab** for the page that `call` opens.
fn open_in_new_tab(call: &CommandCall) -> Entry {
    let open = ids::TAB_OPEN.on(call.to_string());
    Entry::command("Open in new tab", &icons::EXTERNAL_SQUARE, open).access('t')
}

/// **Open in drawer** for the page of a run that `call` opens. Without tabs, **Open** does it.
fn open_in_drawer(state: &AppState, call: &CommandCall) -> Option<Entry> {
    let opens_run = [ids::RUN_OPEN, ids::RUN_OPEN_PAGE].contains(&call.id);
    let run = call
        .target
        .as_deref()
        .filter(|_| opens_run && state.can_add_tabs())?;
    let open = ids::RUN_OPEN_DRAWER.on(run);
    Some(Entry::command("Open in drawer", &icons::INSPECTOR, open).access('d'))
}

/// How an entry opens a page as the row of its item does. The sidebar is outside the page.
fn follow(from_sidebar: bool) -> RunCommand {
    if from_sidebar {
        |s, call, tx| s.follow_link_beside(call, tx)
    } else {
        |s, call, tx| s.follow_link(call, tx)
    }
}

/// An entry that puts `text` on the clipboard and says so with `done`.
fn copy_text(label: &str, letter: char, text: String, done: &'static str) -> Entry {
    Entry::act(label, &icons::COPY, move |s, tx| {
        tx.copy(text.clone());
        s.push_toast_tx(done, false, tx);
    })
    .access(letter)
}

/// What the item offers now, and `None` once its row has left the list.
fn entries(state: &AppState, of: &RowItem) -> Option<Groups> {
    let mut groups = match of {
        RowItem::Conversation(id) => pages::conversation(state, id)?,
        RowItem::Task {
            project,
            item_key,
            list,
        } => task::entries(state, project, item_key, *list)?,
        RowItem::Run { id, list } => run::entries(state, id, list)?,
        RowItem::Page { list, page } => pages::page(state, page, *list)?,
        RowItem::Link { page, .. } => pages::link(state, page),
        RowItem::Address(url) => pages::address(url),
        RowItem::Project(id) => pages::project(state, id)?,
        RowItem::Group { fold_key, page } => pages::group(state, fold_key, page)?,
    };
    for group in &mut groups {
        group.retain(|entry| entry.runs(state));
    }
    groups.retain(|group| !group.is_empty());
    (!groups.is_empty()).then_some(groups)
}

/// Names the menu for assistive technology.
fn label(state: &AppState, of: &RowItem) -> String {
    match of {
        RowItem::Conversation(id) => {
            let mut entries = state.conversations.iter();
            let entry = entries.find(|entry| entry.conversation.id == *id);
            entry.map_or_else(String::new, |entry| entry.conversation.title.clone())
        }
        RowItem::Task { item_key, .. } => format!("Actions for {item_key}"),
        RowItem::Run { .. } => "Run actions".to_owned(),
        RowItem::Page { .. } | RowItem::Link { .. } | RowItem::Address(_) => {
            "Link actions".to_owned()
        }
        RowItem::Project(id) => {
            let name = state.project_by_id(id).map(|p| p.display_name());
            format!("Actions for {}", name.unwrap_or(id))
        }
        RowItem::Group { fold_key, .. } => format!("Actions for {fold_key}"),
    }
}

/// Whether the menu of an item is on screen. It has the keyboard: a key that it leaves goes to the
/// commands, not to the list under it.
pub(crate) fn has_keyboard(state: &AppState) -> bool {
    let menu = state.row_menu.as_ref();
    menu.is_some_and(|menu| entries(state, &menu.of).is_some())
}

/// Closes the menu of a row that has left its list, so that it doesn't come back with the row.
pub(crate) fn close_without_row(state: &mut AppState) {
    if state.row_menu.is_some() && !has_keyboard(state) {
        close(state);
    }
}

/// Closes the question of **Cancel run…** once its run can't be canceled. The list whose menu asks
/// tells that while it has the run, and then the reads that every page keeps.
pub(crate) fn close_refused_cancel(state: &mut AppState) {
    let Some(confirm) = &state.cancel_run_confirm else {
        return;
    };
    let id = &confirm.run_id;
    let listed = match &confirm.of {
        RowItem::Task {
            project,
            item_key,
            list,
        } => task::listed_run(state, project, item_key, *list, id),
        RowItem::Run { list, .. } => run::listed_run(state, id, list),
        _ => None,
    };
    let run = listed.as_ref().or_else(|| state.current_run(id));
    if run.is_some_and(|run| state.can_cancel(run)) {
        return;
    }
    info!(run = %id, "Closed the question: the run can't be canceled any more");
    state.cancel_run_confirm = None;
}

fn close(state: &mut AppState) {
    state.row_menu = None;
}

/// Mounts the open menu of an item.
pub(crate) fn mount(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some(open) = &state.row_menu else {
        return;
    };
    let Some(groups) = entries(state, &open.of) else {
        return;
    };
    let key = menu_key(&open.of);
    let menu = match &open.at {
        MenuAnchor::Row { at, .. } => context_menu(key.clone(), el(), Some(*at)),
        MenuAnchor::Button => Menu::new(key.clone())
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .open(true),
    };
    let mut menu = menu
        .label(label(state, &open.of))
        .min_width(MENU_WIDTH)
        .on_close(close);
    let shown = || groups.iter().flatten();
    let letters: Vec<char> = shown().filter_map(|entry| entry.access).collect();
    let pages: Vec<_> = shown().flat_map(|entry| entry.pages(state)).collect();
    for (index, group) in groups.into_iter().enumerate() {
        if index > 0 {
            menu = menu.separator();
        }
        let items = group.into_iter().map(|entry| entry.item(state, &letters));
        menu = items.fold(menu, Menu::item);
    }

    let mut layers = Vec::new();
    mount_with_pages(menu, pages, close, theme, &mut layers);
    let surface = format!("{key}-menu");
    let over_dialog = top_dialog(overlays).is_some();
    overlays.extend(layers.into_iter().map(|layer| {
        let layer = if over_dialog { layer.raise() } else { layer };
        if layer.key_ref() != Some(surface.as_str()) {
            return layer;
        }
        let layer = layer.chain_on_key(close_submenu);
        // At the pointer the menu has no button to give the focus back to.
        match &open.at {
            MenuAnchor::Row { row: Some(row), .. } => layer.focus_return(row.clone()),
            _ => layer,
        }
    }));
}

/// Closes the open submenu with Left while the focus is still on the menu. The kit's own Left needs
/// the focus inside the submenu, and a submenu that loads has no entry to take it.
fn close_submenu(state: &mut AppState, event: &KeyEvent, tx: &mut Tx) -> bool {
    if event.key != Key::Left || event.mods != Mods::default() {
        return false;
    }
    let open = state.row_menu.as_mut();
    let Some(submenu) = open.and_then(|menu| menu.submenu.take()) else {
        return false;
    };
    // A click opens a submenu, or tries again in it, without moving the focus to its item.
    let item = match submenu {
        RowSubmenu::MoveTo => task::MOVE_TO,
        RowSubmenu::RunHistory => task::RUN_HISTORY,
    };
    tx.focus(item, true);
    true
}

/// Whether an open menu whose entries have the access keys `letters` uses `chord` itself, so that
/// the chord runs no command. Rune leaves every other key to the commands.
pub(crate) fn menu_takes(chord: &Chord, letters: &[char]) -> bool {
    let shift = chord.has(ChordMod::Shift);
    is_plain(chord)
        && match chord.key() {
            // These move the highlight or pick its entry, but not with Shift.
            ChordKey::Up
            | ChordKey::Down
            | ChordKey::Home
            | ChordKey::End
            | ChordKey::PageUp
            | ChordKey::PageDown
            | ChordKey::Enter
            | ChordKey::Char(' ') => !shift,
            ChordKey::Tab | ChordKey::Escape => true,
            // Shift doesn't change an access key.
            ChordKey::Char(c) => letters.contains(&c),
            _ => false,
        }
}
