//! The account row at the foot of the sidebar and the menu it opens.

use rune::{Cursor, El, Icon, Span, Tx, icon, row, text};
use rune_kit::headless::{Menu, MenuItem};
use rune_kit::{Placement, Popover};
use usine_rune_core::api::types::OperatorView;

use crate::commands::{OpensPage, ids};
use crate::state::{AppState, Route};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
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
    let mut items = Vec::new();
    if lists_tokens(state) {
        let tokens = |row: El| row.opens_page(ids::NAV_TOKENS);
        items.push(item_with(
            "tokens",
            "Tokens",
            &icons::KEY,
            None,
            theme,
            tokens,
        ));
    }
    items.push(item(
        "connections",
        "Connections…",
        &icons::SERVER,
        None,
        theme,
    ));
    if app_settings::has_rows(state) {
        items.push(item("settings", "Settings…", &icons::GEAR, None, theme));
    }
    items.push(item(
        "updates",
        update.label,
        update.glyph,
        update.notice.or(update.version),
        theme,
    ));
    if lists_sign_out(state) {
        items.push(item("sign-out", "Sign out", &icons::SIGN_OUT, None, theme));
    }
    let menu = menu(state)
        .container(rune::col().w_full().gap(2.0))
        .items(items)
        .on_choose_tx(|s: &mut AppState, _, action, tx: &mut Tx| {
            dismiss(s);
            let command = match action {
                "tokens" => ids::NAV_TOKENS,
                "connections" => ids::CONNECTIONS_OPEN,
                "settings" => ids::SETTINGS_OPEN,
                "updates" => ids::UPDATES_OPEN,
                "sign-out" => ids::ACCOUNT_SIGN_OUT,
                _ => return,
            };
            s.run_command(command, tx);
        });
    Popover::new("sidebar-account-popover")
        .label("Account")
        .anchor_key(ROW)
        .placement(Placement::TopStart)
        .gutter(4.0)
        .width(state.sidebar.width() - 16.0)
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
    theme: &UsineTheme,
) -> MenuItem {
    item_with(key, label, glyph, trailing, theme, |row| row)
}

/// Like [`item`], with `wire` for what its row does besides being chosen.
fn item_with(
    key: &str,
    label: &str,
    glyph: &'static Icon,
    trailing: Option<El>,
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
        .child(icon(glyph, 14.0).color(theme.colors.text_muted))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .children(trailing);
    MenuItem::new(key, label).visual(wire(content))
}

fn dismiss(state: &mut AppState) {
    state.sidebar_ui.account_menu_open = false;
}

#[cfg(test)]
mod tests {
    use rune::render::KIND_RECT;
    use rune::{Key, KeyEvent, Runtime};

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
}
