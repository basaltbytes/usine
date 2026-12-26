use std::rc::Rc;

use rune::{Chord, El, Tx};
use rune_kit::{Menu, MenuItem};

use crate::commands::{CommandCall, ids};
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme};

/// Mounts an open menu, and lets a middle press on an entry in `pages` open the entry's page, in a
/// tab behind the current one while tabs are on, as `OpensPage` does for other controls. `pages` has the key of each
/// entry and the command that opens its page. `close` closes the menu.
///
/// The entries of a menu of Rune Kit take no middle press, so the surfaces of the menu and of its
/// submenus do.
pub fn mount_with_pages(
    menu: Menu,
    pages: impl IntoIterator<Item = (String, CommandCall)>,
    close: fn(&mut AppState),
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let pages: Rc<[_]> = pages.into_iter().collect();
    let mut layers = Vec::new();
    menu.mount(theme, &mut layers);
    overlays.extend(layers.into_iter().map(|layer| {
        if !layer.key_ref().is_some_and(|key| key.ends_with("-menu")) {
            return layer;
        }
        let pages = pages.clone();
        layer.on_middle_press(move |s: &mut AppState, tx: &mut Tx| {
            let pressed = pages.iter().find(|(key, _)| tx.is_hovered(key));
            let Some((_, page)) = pressed else {
                return;
            };
            let open = if s.tabs_on() {
                ids::TAB_OPEN_BEHIND.on(page.to_string())
            } else {
                page.clone()
            };
            if s.run_command(open, tx) {
                close(s);
            }
        })
    }));
}

/// What the app adds to an item of the kit's `Menu`.
pub trait MenuItemExt {
    /// Shows `chord`, the key that runs the item's command, and tells assistive technology about
    /// it.
    fn chord(self, chord: Option<Chord>) -> Self;

    /// [`Self::chord`] in the item and at the end of its tooltip `help`.
    fn tip(self, help: String, chord: Option<Chord>) -> Self;
}

impl MenuItemExt for MenuItem {
    fn chord(self, chord: Option<Chord>) -> Self {
        match chord {
            Some(chord) => self.shortcut(chord.label()),
            None => self,
        }
    }

    fn tip(self, help: String, chord: Option<Chord>) -> Self {
        self.chord(chord).help(match chord {
            Some(chord) => format!("{help} ({})", chord.label()),
            None => help,
        })
    }
}
