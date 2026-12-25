use rune::{Chord, Cursor, El, Icon, col, icon, row, text};
use rune_kit::headless::{Menu, MenuItem};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Placement, Popover,
};
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::StoredEntity;

use crate::commands::{OpensPage, history_target};
use crate::state::{AppState, Route};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{MENU_MAX_WIDTH, with_menu_shortcut};
use crate::ui::loops::{source, state::DrawerOverlay};

pub(super) fn actions(
    state: &AppState,
    project: &str,
    name: &str,
    stored: &StoredEntity,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let open = state.loops_ui.drawer_overlay == Some(DrawerOverlay::Menu);
    let menu = Menu::new("drawer-actions").label("Loop actions").open(open);
    let trigger = IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Loop actions")
        .help("Loop actions")
        .disabled(state.loops_ui.saving)
        .on_press(|s: &mut AppState| s.loops_ui.drawer_overlay = Some(DrawerOverlay::Menu))
        .build(&theme.kit)
        .key("drawer-actions-btn");

    let trigger = menu.wire_trigger(trigger);
    let can_delete = state.can_edit_entity("loop", Some(project))
        && stored
            .can
            .as_ref()
            .is_none_or(|can| can.delete_configuration_entity.allowed);
    if can_delete && state.loops_ui.drawer_overlay == Some(DrawerOverlay::ConfirmDelete) {
        confirm_delete(project, name, stored, theme, overlays);
    }
    if !open {
        return trigger;
    }

    let history = Route::ProjectHistory {
        project: project.into(),
    };
    let can_view_history =
        state.shows_view(OperatorView::ProjectConfiguration) && state.can_access_route(&history);
    let id = name.to_owned();
    let open_history = history_target(Some(project), "loop", name);
    let history_page = open_history.clone();
    let mut menu = menu
        .container(col().w_full().gap(2.0))
        .item(item(
            "edit",
            "Edit as text",
            &icons::CODE,
            true,
            None,
            theme,
            |row| row,
        ))
        .item(item(
            "history",
            "View history",
            &icons::HISTORY,
            can_view_history,
            state.chord(open_history.clone()),
            theme,
            |row| row.opens_page(history_page),
        ))
        .on_choose_tx(move |s: &mut AppState, _, action, tx| {
            dismiss(s);
            match action {
                "edit" => source::open(s, &id),
                "history" => {
                    s.follow_link(open_history.clone(), tx);
                }
                "delete" => s.loops_ui.drawer_overlay = Some(DrawerOverlay::ConfirmDelete),
                _ => {}
            }
        });
    if can_delete {
        menu = menu.item(item(
            "delete",
            "Delete loop",
            &icons::TRASH,
            true,
            None,
            theme,
            |row| row,
        ));
    }
    Popover::new("drawer-actions-popover")
        .anchor_key("drawer-actions-btn")
        .placement(Placement::BottomEnd)
        .gutter(4.0)
        .min_width(168.0)
        .max_width(MENU_MAX_WIDTH)
        .padding(4.0)
        .open(true)
        .on_close(dismiss)
        .child(menu.build())
        .mount(theme, overlays);
    trigger
}

fn item(
    key: &str,
    label: &str,
    glyph: &'static Icon,
    enabled: bool,
    shortcut: Option<Chord>,
    theme: &UsineTheme,
    wire: impl FnOnce(El) -> El,
) -> MenuItem {
    let ink = if !enabled {
        theme.colors.text_faint
    } else if key == "delete" {
        theme.ink(theme.colors.run_failed)
    } else {
        theme.colors.text
    };
    let mut content = row()
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .child(icon(glyph, 14.0).color(ink))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.ui)
                .color(ink)
                .nowrap()
                .shrink_by(0.0),
        );
    if enabled {
        content = wire(content.hover(theme.colors.surface).cursor(Cursor::Pointer));
    }
    let item = MenuItem::new(key, label)
        .disabled(!enabled)
        .visual(with_menu_shortcut(content, shortcut, theme));
    match shortcut {
        Some(chord) => item.shortcut(chord.label()),
        None => item,
    }
}

fn dismiss(state: &mut AppState) {
    state.loops_ui.drawer_overlay = None;
}

fn confirm_delete(
    project: &str,
    name: &str,
    stored: &StoredEntity,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let project = project.to_owned();
    let name = name.to_owned();
    let expected = stored.number;
    let original = stored.value.clone();
    Dialog::new("drawer-delete-confirm", format!("Delete {name}?"))
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(dismiss)
        .child(
            text("This removes the loop definition from instance configuration.")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        )
        .footer(
            row()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::GhostMuted)
                        .on_press(dismiss)
                        .build(&theme.kit)
                        .key("drawer-delete-cancel"),
                )
                .child(
                    Button::new("Delete loop")
                        .variant(ButtonVariant::Danger)
                        .on_press(move |s: &mut AppState| {
                            dismiss(s);
                            s.send(AppCommand::DeleteLoop {
                                project: project.clone(),
                                name: name.clone(),
                                expected,
                                original_value: Some(original.clone()),
                                message: None,
                            });
                        })
                        .build(&theme.kit)
                        .key("drawer-delete-confirm-btn"),
                ),
        )
        .mount(theme, overlays);
}
