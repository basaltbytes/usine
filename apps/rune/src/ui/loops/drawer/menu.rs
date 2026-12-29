use rune::{El, Tx, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Menu, MenuItem,
    Placement,
};
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::StoredEntity;

use crate::commands::history_target;
use crate::state::{AppState, Route};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{MenuItemExt, mount_with_pages};
use crate::ui::loops::{LoopsViewMode, source, state::DrawerOverlay};

const MENU: &str = "drawer-actions";
const HISTORY: &str = "drawer-actions-menu-item-history";

pub(super) fn actions(
    state: &AppState,
    project: &str,
    name: &str,
    stored: &StoredEntity,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let open = state.loops_ui.drawer_overlay == Some(DrawerOverlay::Menu);
    let button = IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Loop actions")
        .help("Loop actions")
        .expanded(open)
        .disabled(state.loops_ui.saving.is_some())
        .on_press(|s: &mut AppState| s.loops_ui.drawer_overlay = Some(DrawerOverlay::Menu))
        .build(&theme.kit)
        .key("drawer-actions-btn");
    let trigger = Menu::new(MENU)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0);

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
    let pages = can_view_history.then(|| (HISTORY.to_owned(), open_history.clone()));
    let mut menu = Menu::new(MENU)
        .label("Loop actions")
        .placement(Placement::BottomEnd)
        .gutter(4.0)
        .open(true)
        .on_close(dismiss)
        .item(
            MenuItem::new("Edit as text")
                .key("drawer-actions-menu-item-edit")
                .icon(&icons::CODE)
                .on_select(move |s: &mut AppState| {
                    dismiss(s);
                    source::open(s, &id, LoopsViewMode::Flow);
                }),
        )
        .item(
            MenuItem::new("View history")
                .key(HISTORY)
                .icon(&icons::HISTORY)
                .chord(state.chord(open_history.clone()))
                .disabled(!can_view_history)
                .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                    dismiss(s);
                    s.follow_link(open_history.clone(), tx);
                }),
        );
    if can_delete {
        menu = menu.item(
            MenuItem::new("Delete loop")
                .key("drawer-actions-menu-item-delete")
                .icon(&icons::TRASH)
                .danger(true)
                .on_select(|s: &mut AppState| {
                    s.loops_ui.drawer_overlay = Some(DrawerOverlay::ConfirmDelete);
                }),
        );
    }
    mount_with_pages(menu, pages, dismiss, theme, overlays);
    trigger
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
