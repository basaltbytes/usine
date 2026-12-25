//! The account row at the foot of the sidebar and the menu it opens.

use rune::{Chord, Cursor, El, Icon, Span, Tx, icon, row, text};
use rune_kit::headless::{Menu, MenuItem};
use rune_kit::{Placement, Popover};
use usine_rune_core::api::types::OperatorView;

use crate::commands::{CommandId, OpensPage, ids};
use crate::state::{AppState, Route};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{MENU_MAX_WIDTH, keycaps};
use crate::ui::shell::{instance_name, shows_shell};
use crate::ui::{app_settings, connections, updates};

const ROW: &str = "sidebar-account";

pub(super) fn account_row(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let instance = instance_name(state);
    let login = state.server.member_login.as_deref();
    let name = login.unwrap_or(&instance);
    let initial: String = name
        .chars()
        .find(|c| c.is_alphanumeric())
        .into_iter()
        .flat_map(char::to_uppercase)
        .collect();
    let mut label = text(match login {
        Some(login) => format!("{login} · {instance}"),
        None => instance.clone(),
    });
    if let Some(login) = login {
        let end = login.len() + " · ".len() + instance.len();
        label = label.spans([Span::new(login.len(), end).color(theme.colors.text_muted)]);
    }
    let tile = row()
        .size(22.0, 22.0)
        .center()
        .shrink_by(0.0)
        .radius(k.radius.sm)
        .fill(theme.colors.brand_tile_bg)
        .child(text(initial).font(k.ty.small_medium).color(if k.dark {
            theme.colors.sunken
        } else {
            theme.colors.text
        }));
    let account = row()
        .key(ROW)
        .label("Account")
        .description(format!("{name}, {instance}"))
        .w_full()
        .grow(1.0)
        .px(16.0)
        .gap(8.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .focusable(true)
        // The row fills the pane's width, which would clip a ring around it.
        .focus_ring(2.0, -2.0, k.c.border_focus)
        .press_on_return()
        .child(tile.a11y_hidden())
        .child(
            label
                .font(k.ty.ui)
                .color(theme.colors.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .a11y_hidden(),
        )
        .children(updates::menu_entry(state, theme).notice)
        .child(
            icon(&icons::CHEVRON_UP_DOWN, 16.0)
                .color(theme.colors.text_faint)
                .shrink_by(0.0)
                .a11y_hidden(),
        )
        .on_press(|s: &mut AppState| {
            s.sidebar_ui.account_menu_open = !s.sidebar_ui.account_menu_open;
        });
    let account = k.interactive(account);
    let account = if state.route == Route::Tokens || state.sidebar_ui.account_menu_open {
        account.fill(k.c.pressed)
    } else {
        account
    };
    menu(state).wire_trigger(account)
}

fn menu(state: &AppState) -> Menu {
    Menu::new(ROW)
        .label("Account")
        .open(state.sidebar_ui.account_menu_open)
}

pub(crate) fn lists_tokens(state: &AppState) -> bool {
    !state.in_setup() && state.shows_view(OperatorView::Tokens)
}

fn lists_sign_out(state: &AppState) -> bool {
    !state.in_setup()
        && (lists_tokens(state)
            || state.server.remote_origin.is_some()
            || state.server.member_login.is_some())
}

/// Whether the account menu or the Connections dialog offers to sign out.
pub(crate) fn can_sign_out(state: &AppState) -> bool {
    let menu = shows_shell(state) && state.can_read_overview() && lists_sign_out(state);
    menu || connections::signs_out(state)
}

/// Mounts the account menu while it is open.
pub(super) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.sidebar_ui.account_menu_open || !state.can_read_overview() {
        return;
    }
    let update = updates::menu_entry(state, theme);
    let item = |key: &str, label: &str, glyph: &'static Icon, trailing, command: CommandId| {
        let chord = state.chord(command.clone());
        let wire = |row: El| {
            if state.commands.opens_page(&command.clone().into()) {
                row.opens_page(command.clone())
            } else {
                row
            }
        };
        let item = item(key, label, glyph, trailing, chord, theme, wire);
        (item, command)
    };
    let mut entries = Vec::new();
    if lists_tokens(state) {
        entries.push(item("tokens", "Tokens", &icons::KEY, None, ids::NAV_TOKENS));
    }
    entries.push(item(
        "connections",
        "Connections…",
        &icons::SERVER,
        None,
        ids::CONNECTIONS_OPEN,
    ));
    if app_settings::has_rows(state) {
        entries.push(item(
            "settings",
            "Settings…",
            &icons::GEAR,
            None,
            ids::SETTINGS_OPEN,
        ));
    }
    entries.push(item(
        "updates",
        update.label,
        update.glyph,
        update.notice.or(update.version),
        ids::UPDATES_OPEN,
    ));
    if lists_sign_out(state) {
        entries.push(item(
            "sign-out",
            "Sign out",
            &icons::SIGN_OUT,
            None,
            ids::ACCOUNT_SIGN_OUT,
        ));
    }
    let (items, commands): (Vec<_>, Vec<_>) = entries.into_iter().unzip();
    let menu = menu(state)
        .container(rune::col().w_full().gap(2.0))
        .items(items)
        .on_choose_tx(move |s: &mut AppState, index, _, tx: &mut Tx| {
            dismiss(s);
            if let Some(command) = commands.get(index) {
                s.run_command(command.clone(), tx);
            }
        });
    Popover::new("sidebar-account-popover")
        .label("Account")
        .anchor_key(ROW)
        .placement(Placement::TopStart)
        .gutter(4.0)
        .min_width(state.sidebar.width() - 16.0)
        .max_width(MENU_MAX_WIDTH)
        .padding(4.0)
        .open(true)
        .child(menu.build())
        .mount(theme, overlays);
    // A modal surface takes the keyboard as it opens, and gives it back to the row.
    if let Some(surface) = overlays.pop() {
        overlays.push(surface.modal(true, dismiss));
    }
}

fn item(
    key: &str,
    label: &str,
    glyph: &'static Icon,
    trailing: Option<El>,
    shortcut: Option<Chord>,
    theme: &UsineTheme,
    wire: impl FnOnce(El) -> El,
) -> MenuItem {
    let content = row()
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .focus_highlight(theme.colors.surface)
        .cursor(Cursor::Pointer)
        .justify_between()
        .child(
            row()
                .gap(8.0)
                .center_y()
                .shrink_by(0.0)
                .child(icon(glyph, 14.0).color(theme.colors.text_muted))
                .child(
                    text(label.to_owned())
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text)
                        .nowrap(),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .children(trailing)
                .children(shortcut.map(|chord| keycaps(chord, theme))),
        );
    let item = MenuItem::new(key, label).visual(wire(content));
    match shortcut {
        Some(chord) => item.shortcut(chord.label()),
        None => item,
    }
}

fn dismiss(state: &mut AppState) {
    state.sidebar_ui.account_menu_open = false;
}

#[cfg(test)]
mod tests {
    use rune::render::KIND_RECT;
    use rune::{Key, KeyEvent, Runtime};
    use serde_json::json;
    use usine_rune_core::commands::BackendEvent;
    use usine_rune_core::config::OperatorConfig;

    use super::ROW;
    use crate::state::{AppState, Route};
    use crate::ui::tests_layout::mount_scene;

    fn press(rt: &mut Runtime<AppState>, key: Key) {
        rt.key(KeyEvent::from(key));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    fn focused(rt: &Runtime<AppState>) -> Option<String> {
        rt.elements().into_iter().find(|e| e.focused)?.key
    }

    fn open_by_keyboard() -> Runtime<AppState> {
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |_| {});
        for _ in 0..200 {
            press(&mut rt, Key::Tab);
            if focused(&rt).as_deref() == Some(ROW) {
                break;
            }
        }
        press(&mut rt, Key::Text(" ".to_owned()));
        rt
    }

    #[test]
    fn escape_in_the_menu_returns_focus_to_the_account_row() {
        let mut rt = open_by_keyboard();
        assert!(rt.find("sidebar-account-menu-item-tokens").is_some());
        press(&mut rt, Key::Escape);
        assert!(rt.find("sidebar-account-menu-item-tokens").is_none());
        assert_eq!(focused(&rt).as_deref(), Some(ROW));
    }

    #[test]
    fn the_keyboard_moves_a_visible_highlight_through_the_menu() {
        let mut rt = open_by_keyboard();
        let highlighted = |rt: &mut Runtime<AppState>| {
            let items = rt.elements().into_iter().filter(|e| e.role == "menuitem");
            let filled = items.filter(|item| {
                let paint = rt.paint_subtree_at_scale(&item.path, 1.0);
                let mut rects = paint.expect("painted").instances.into_iter();
                rects.any(|i| {
                    i.params[1] == KIND_RECT && i.fill[3] > 0.0 && i.rect[2] == item.rect[2]
                })
            });
            filled.filter_map(|item| item.label).collect::<Vec<_>>()
        };
        assert_eq!(highlighted(&mut rt), ["Tokens"]);
        press(&mut rt, Key::Down);
        assert_eq!(highlighted(&mut rt), ["Connections…"]);
        press(&mut rt, Key::Up);
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.route, Route::Tokens);
        assert!(highlighted(&mut rt).is_empty());
    }

    /// Catches keycaps that push the label out of its row in a narrow sidebar, or that run past
    /// the edge of the menu.
    #[test]
    fn long_shortcuts_fit_beside_whole_labels_in_a_narrow_sidebar() {
        let (mut rt, _rx) = mount_scene("sidebar-account-menu", (1360.0, 860.0), |s| {
            s.sidebar.set_width(188.0);
        });
        let surface = |rt: &Runtime<AppState>| {
            let key = "sidebar-account-popover-content";
            let mut elements = rt.elements().into_iter();
            let surface = elements.find(|e| e.key.as_deref() == Some(key));
            surface.expect("the menu is open").rect
        };
        assert_eq!(surface(&rt)[2], 172.0, "without shortcuts");

        let config = OperatorConfig {
            keymap: json!({
                "mod+shift+u": "updates.open",
                "mod+alt+shift+backspace": "account.sign-out",
            }),
            ..Default::default()
        };
        rt.update(|s, tx| {
            s.apply_backend_event(BackendEvent::OperatorConfigLoaded(Ok(config)), tx)
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let [left, _, width, _] = surface(&rt);
        let elements = rt.elements();
        for (item, label) in [("updates", "Updates…"), ("sign-out", "Sign out")] {
            let item = format!("sidebar-account-menu-item-{item}");
            let texts = elements.iter().filter(|e| e.path.contains(&item));
            let texts: Vec<_> = texts.filter(|e| e.text.is_some()).collect();
            let shown = texts.iter().find(|e| e.text.as_deref() == Some(label));
            let shown = shown.unwrap_or_else(|| panic!("no text {label}"));
            let font = rt.state.theme.kit.ty.ui;
            let (needed, _) = rune::text::measure(label, &[], font, None);
            assert!(
                shown.visible[2] >= needed - 0.5,
                "{label}: {:?} of {needed}",
                shown.visible
            );
            for text in texts {
                let end = text.rect[0] + text.rect[2];
                assert!(end <= left + width, "{:?} ends at {end}", text.text);
            }
        }
    }
}
