use rune::{Cursor, El, Key, TextEdit, Tx, col, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Callout, ControlSize, Dialog, IconButton,
    IconButtonVariant, TextInput,
};
use usine_rune_core::api::client::validate_remote_base_url;
use usine_rune_core::commands::{AppCommand, TokenView};
use usine_rune_core::config::SavedConnection;

use crate::state::{AppState, PendingConnectionSwitch};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::field_block;

use super::{
    base_row, format_token_expiry, is_remote_connection, keychain_notice_callout,
    pick_instance_folder,
};

/// Mounts the Connections manager modal dialog whenever `state.connections_modal_open` is `true`.
pub fn mount_connections_modal(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.connections_modal_open {
        return;
    }

    let mut body = col().w_full().gap(16.0);
    if let Some(notice) = keychain_notice_callout("connections-no-keychain-notice", state, theme) {
        body = body.child(notice);
    }
    if is_remote_connection(state)
        && !state.signed_out
        && let Some(tok) = &state.current_device_token
    {
        let sign_out_btn = Button::new("Sign out")
            .icon(&icons::SIGN_OUT)
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| {
                s.connections_modal_open = false;
                s.renaming_connection_id = None;
                s.sign_out_confirm_open = true;
            })
            .build(&theme.kit)
            .key("connections-active-token-sign-out");
        body = body.child(
            device_token_card(
                tok,
                state,
                Some("Device token · "),
                Some(sign_out_btn),
                theme,
            )
            .key("connections-active-token"),
        );
    }

    body = body
        .child(saved_connections_section(state, theme))
        .child(add_remote_section(state, theme));

    Dialog::new("connections-modal", "Connections")
        .open(true)
        .description("Switch between local folders and remote usine instances.")
        .width(540.0)
        .fit()
        .body_padded(true)
        .body_scrollable(true)
        .on_close(|s: &mut AppState| {
            s.connections_modal_open = false;
            s.add_remote_error = None;
            s.renaming_connection_id = None;
        })
        .child(body)
        .build(&theme.kit, overlays);
}

pub(super) fn device_token_card(
    tok: &TokenView,
    state: &AppState,
    prefix: Option<&str>,
    trailing: Option<El>,
    theme: &UsineTheme,
) -> El {
    let deterministic = state.deterministic_now_ms.is_some() || state.is_scene_fixture;
    let expiry_text = match tok.expires_at {
        Some(_) => format!(
            "Expires {}",
            format_token_expiry(tok.expires_at, deterministic)
        ),
        None => "No expiry".to_owned(),
    };
    let title = prefix.map_or_else(|| tok.name.clone(), |p| format!("{p}{}", tok.name));
    let info = row()
        .gap(10.0)
        .center_y()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(
            icon(&icons::KEY, 14.0)
                .color(theme.colors.accent)
                .a11y_hidden(),
        )
        .child(
            col()
                .gap(2.0)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text(title)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text)
                        .truncate(),
                )
                .child(
                    text(expiry_text)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .truncate(),
                ),
        );
    let mut card = base_row(theme)
        .px(12.0)
        .py(9.0)
        .gap(10.0)
        .justify_between()
        .child(info);
    if let Some(btn) = trailing {
        card = card.child(btn);
    }
    card
}

fn saved_connections_section(state: &AppState, theme: &UsineTheme) -> El {
    let add_local_btn = Button::new("Add local folder…")
        .icon(&icons::FOLDER)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .on_press_tx(|state: &mut AppState, tx: &mut Tx| {
            pick_instance_folder(state, tx, |s, path| {
                s.connections_modal_open = false;
                s.add_remote_error = None;
                s.renaming_connection_id = None;
                s.request_connection_switch(PendingConnectionSwitch::AddLocalConnection {
                    instance_dir: path,
                    name: None,
                });
            });
        })
        .build(&theme.kit)
        .key("connections-add-local-btn");

    let mut list = col().key("connections-list").w_full().gap(6.0);
    if state.connections.is_empty() {
        list = list.child(
            base_row(theme).padding(12.0).child(
                text("No saved connections yet. Add a local folder or remote instance below.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .wrap(),
            ),
        );
    } else {
        let can_remove = state.connections.len() > 1;
        let running_id = state.effective_connection_id();
        for conn in &state.connections {
            let is_active = running_id == Some(conn.id.as_str());
            list = list.child(saved_connection_row(
                state, conn, is_active, can_remove, theme,
            ));
        }
    }

    col()
        .w_full()
        .gap(8.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(8.0)
                .child(
                    text("Saved connections")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
                )
                .child(add_local_btn),
        )
        .child(list)
}

fn saved_connection_row(
    state: &AppState,
    conn: &SavedConnection,
    is_active: bool,
    can_remove: bool,
    theme: &UsineTheme,
) -> El {
    let glyph = if conn.is_remote() {
        &icons::SERVER
    } else {
        &icons::FOLDER
    };
    let icon_color = if is_active {
        theme.colors.accent
    } else if conn.is_remote() {
        theme.colors.info
    } else {
        theme.colors.text_muted
    };
    let subtitle = conn
        .origin()
        .map(ToOwned::to_owned)
        .or_else(|| conn.instance_dir().map(|d| d.display().to_string()))
        .unwrap_or_default();
    let (fill, border) = if is_active {
        (
            theme.colors.accent.alpha(0.09),
            theme.colors.accent.alpha(0.32),
        )
    } else {
        (theme.colors.canvas, theme.colors.border_subtle)
    };

    if state.renaming_connection_id.as_deref() == Some(conn.id.as_str()) {
        let submit_id = conn.id.clone();
        let save_id = conn.id.clone();
        let rename_input = TextInput::new(&state.rename_connection_input)
            .placeholder("Connection name")
            .label(format!("New name for {}", conn.name))
            .width(None)
            .on_edit(|s: &mut AppState| &mut s.rename_connection_input)
            .on_submit(move |s: &mut AppState, _| submit_rename_connection(s, &submit_id))
            .on_key(|s: &mut AppState, ev, _| {
                if ev.key == Key::Escape {
                    s.renaming_connection_id = None;
                    true
                } else {
                    false
                }
            })
            .build(&theme.kit)
            .key(format!("connection-rename-input-{}", conn.id));

        let save_btn = Button::new("Save")
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .disabled(state.rename_connection_input.text.trim().is_empty())
            .on_press(move |s: &mut AppState| submit_rename_connection(s, &save_id))
            .build(&theme.kit)
            .key(format!("connection-rename-save-{}", conn.id));

        let cancel_btn = Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| s.renaming_connection_id = None)
            .build(&theme.kit)
            .key(format!("connection-rename-cancel-{}", conn.id));

        return row()
            .key(format!("connection-row-{}", conn.id))
            .w_full()
            .px(10.0)
            .py(8.0)
            .gap(10.0)
            .center_y()
            .radius(theme.kit.radius.md)
            .fill(fill)
            .border(1.0, border)
            .child(icon(glyph, 15.0).color(icon_color).a11y_hidden())
            .child(
                col()
                    .gap(4.0)
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(
                        row()
                            .w_full()
                            .gap(6.0)
                            .center_y()
                            .child(col().grow(1.0).shrink().min_w(0.0).child(rename_input))
                            .child(save_btn)
                            .child(cancel_btn),
                    )
                    .child(
                        text(subtitle)
                            .font(theme.kit.ty.mono)
                            .color(theme.colors.text_muted)
                            .truncate(),
                    ),
            );
    }

    let mut title_row = row().gap(6.0).center_y().min_w(0.0).child(
        text(conn.name.clone())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .truncate()
            .shrink(),
    );
    if is_active {
        title_row = title_row.child(
            Badge::new("Active")
                .variant(BadgeVariant::Accent)
                .build(&theme.kit),
        );
    }

    let mut select_area = row()
        .key(format!("connection-select-{}", conn.id))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .px(10.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .child(icon(glyph, 15.0).color(icon_color).a11y_hidden())
        .child(
            col()
                .gap(2.0)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(title_row)
                .child(
                    text(subtitle)
                        .font(theme.kit.ty.mono)
                        .color(theme.colors.text_muted)
                        .truncate(),
                ),
        );
    if !is_active {
        let id = conn.id.clone();
        select_area = select_area
            .role("button")
            .label(format!("Switch to connection {}", conn.name))
            .cursor(Cursor::Pointer)
            .hover(theme.colors.surface)
            .on_press(move |s: &mut AppState| {
                s.connections_modal_open = false;
                s.add_remote_error = None;
                s.renaming_connection_id = None;
                s.request_connection_switch(PendingConnectionSwitch::SelectConnection {
                    id: id.clone(),
                });
            });
    }

    let rename_id = conn.id.clone();
    let current_name = conn.name.clone();
    let rename_btn = IconButton::new(&icons::EDIT)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Rename connection {}", conn.name))
        .help("Rename connection")
        .on_press(move |s: &mut AppState| {
            s.renaming_connection_id = Some(rename_id.clone());
            s.rename_connection_input.replace_text(&current_name);
            s.rename_connection_input.focused = true;
        })
        .build(&theme.kit)
        .key(format!("connection-rename-{}", conn.id));

    let remove_id = conn.id.clone();
    let mut remove_btn = IconButton::new(&icons::TRASH)
        .variant(IconButtonVariant::GhostDanger)
        .control_size(ControlSize::Small)
        .label(format!("Remove connection {}", conn.name))
        .help(if can_remove {
            "Remove connection"
        } else {
            "At least one connection is required"
        })
        .disabled(!can_remove);
    if can_remove {
        remove_btn = remove_btn.on_press(move |s: &mut AppState| {
            if s.is_active_or_running_connection(&remove_id) {
                s.request_connection_switch(PendingConnectionSwitch::RemoveConnection {
                    id: remove_id.clone(),
                });
            } else {
                if s.renaming_connection_id.as_deref() == Some(remove_id.as_str()) {
                    s.renaming_connection_id = None;
                }
                s.send(AppCommand::RemoveConnection {
                    id: remove_id.clone(),
                });
            }
        });
    }

    row()
        .key(format!("connection-row-{}", conn.id))
        .w_full()
        .pr(8.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.md)
        .fill(fill)
        .border(1.0, border)
        .child(select_area)
        .child(rename_btn)
        .child(
            remove_btn
                .build(&theme.kit)
                .key(format!("connection-remove-{}", conn.id)),
        )
}

fn submit_rename_connection(state: &mut AppState, id: &str) {
    let name = state.rename_connection_input.text.trim().to_owned();
    if name.is_empty() {
        return;
    }
    state.renaming_connection_id = None;
    state.send(AppCommand::RenameConnection {
        id: id.to_owned(),
        name,
    });
}

fn add_remote_section(state: &AppState, theme: &UsineTheme) -> El {
    let origin_input = TextInput::new(&state.add_remote_origin)
        .placeholder("https://usine.example.com")
        .label("Remote instance origin")
        .width(None)
        .invalid(state.add_remote_error.is_some())
        .on_edit(|s: &mut AppState| &mut s.add_remote_origin)
        .on_change(|s: &mut AppState, _| s.add_remote_error = None)
        .on_submit(|s: &mut AppState, _| submit_add_remote(s))
        .build(&theme.kit)
        .key("connections-remote-origin-input");

    let name_input = TextInput::new(&state.add_remote_name)
        .placeholder("e.g. Production")
        .label("Connection display name")
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.add_remote_name)
        .on_submit(|s: &mut AppState, _| submit_add_remote(s))
        .build(&theme.kit)
        .key("connections-remote-name-input");

    let submit_btn = Button::new("Add & connect")
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(submit_add_remote)
        .build(&theme.kit)
        .key("connections-add-remote-btn");

    let mut form = col()
        .key("connections-add-remote-form")
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.canvas)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text("Add remote instance")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        )
        .child(field_block("Origin URL", None, None, origin_input, theme))
        .child(field_block(
            "Display name (optional)",
            None,
            None,
            name_input,
            theme,
        ));

    if let Some(err) = &state.add_remote_error {
        form = form.child(
            Callout::danger()
                .role("alert")
                .description(err.clone())
                .build(&theme.kit)
                .key("connections-add-remote-error"),
        );
    }
    form.child(row().w_full().justify_end().pt(2.0).child(submit_btn))
}

pub(crate) fn submit_add_remote(state: &mut AppState) {
    let raw_origin = state.add_remote_origin.text.trim().to_owned();
    if raw_origin.is_empty() {
        state.add_remote_error = Some("Enter a remote instance origin URL.".to_owned());
        return;
    }
    let origin = match validate_remote_base_url(&raw_origin) {
        Ok(valid) => valid,
        Err(err) => {
            state.add_remote_error = Some(err.to_string());
            return;
        }
    };
    let raw_name = state.add_remote_name.text.trim();
    let name = (!raw_name.is_empty()).then(|| raw_name.to_owned());

    state.add_remote_error = None;
    state.add_remote_origin = TextEdit::default();
    state.add_remote_name = TextEdit::default();
    state.renaming_connection_id = None;
    state.connections_modal_open = false;
    state.request_connection_switch(PendingConnectionSwitch::AddRemoteConnection { origin, name });
}
