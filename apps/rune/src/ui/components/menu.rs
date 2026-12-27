use std::rc::Rc;

use rune::{Chord, El, Tx, row, spacer, text};
use rune_kit::{Menu, MenuItem, headless};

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
    menu_surface(&mut layers, |surface| {
        let pages = pages.clone();
        surface.on_middle_press(move |s: &mut AppState, tx: &mut Tx| {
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
    });
    overlays.extend(layers);
}

/// Changes the surface of a menu, and those of its open submenus, among the `layers` that it
/// mounted.
pub(crate) fn menu_surface(layers: &mut [El], change: impl Fn(El) -> El) {
    for layer in layers {
        if layer.key_ref().is_some_and(|key| key.ends_with("-menu")) {
            *layer = change(std::mem::replace(layer, row()));
        }
    }
}

/// An entry of a kit `Menu` that the kit's `MenuItem` can't show: with an icon or an ID at its end,
/// or lit while it asks a question. Add it with `Menu::custom`.
pub struct MenuRow {
    key: String,
    label: String,
    trailing: Option<El>,
    chord: Option<Chord>,
    danger: bool,
    disabled: bool,
}

impl MenuRow {
    pub fn new(key: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
            trailing: None,
            chord: None,
            danger: false,
            disabled: false,
        }
    }

    pub fn trailing(mut self, trailing: El) -> Self {
        self.trailing = Some(trailing);
        self
    }

    /// Shows the key that runs the command of the entry.
    pub fn chord(mut self, chord: Option<Chord>) -> Self {
        self.chord = chord;
        self
    }

    /// Lights the entry in red, also while the pointer is elsewhere. The menu opens on it.
    pub fn danger(mut self) -> Self {
        self.danger = true;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    /// `on_select` closes the menu, if it should.
    pub fn build(
        self,
        theme: &UsineTheme,
        on_select: impl Fn(&mut AppState, &mut Tx) + 'static,
    ) -> El {
        // The metrics of `MenuItem`.
        const HEIGHT: f32 = 28.0;
        const LEAD: f32 = 12.0;
        const TRAIL: f32 = 6.0;
        let k = &theme.kit;
        let (font, ink) = if self.danger {
            (k.ty.ui_medium, theme.ink(theme.colors.run_failed))
        } else {
            (k.ty.ui_compact, k.c.text_base)
        };
        let frame = row().radius(k.radius.sm).gap(8.0).center_y();
        let keys = self.chord.map(|chord| chord.label());
        let mut item = headless::MenuItem::new(self.key.clone(), self.label.clone())
            .disabled(self.disabled)
            .shortcut(keys.clone().unwrap_or_default())
            .visual(frame)
            .build_menu_item(self.key, self.danger)
            .h(HEIGHT)
            .pl(LEAD)
            .pr(TRAIL);
        if self.danger {
            let fill = theme.colors.run_failed.alpha(0.10);
            item = item.fill(fill).focus_highlight(fill);
        } else if !self.disabled {
            item = item.focus_highlight(k.c.hover);
        }
        item = item.child(
            text(self.label)
                .font(font)
                .color(ink)
                .nowrap()
                .a11y_hidden(),
        );
        let keys = keys.map(|keys| {
            text(keys)
                .font(k.ty.small_medium)
                .color(theme.row_detail_ink(true))
        });
        if let Some(trailing) = self.trailing.or(keys) {
            item = item.child(spacer().a11y_hidden()).child(
                row()
                    .shrink_by(0.0)
                    .pr(LEAD - TRAIL)
                    .child(trailing)
                    .a11y_hidden(),
            );
        }
        let item = k.disabled_dim(item, self.disabled);
        if self.disabled {
            item
        } else {
            item.on_press_tx(on_select)
        }
    }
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
