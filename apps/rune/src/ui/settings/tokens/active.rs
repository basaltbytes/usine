use super::scopes::{
    plugin_operation_display_label, plugin_operations_selector_el, scope_label, scope_matrix_el,
};
use super::{
    build_set_token_scopes_request, format_epoch_date, format_epoch_datetime, is_forbidden_error,
};
use crate::state::{AppState, TokenOperationsEditMode};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{empty_state, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, field_block, field_divider, settings_card, status_pill, two_step_danger_button,
};
use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::api::types::{InstanceTokenView, PermissionGrant, PermissionScope, permits};
use usine_rune_core::commands::AppCommand;

// ---------------------------------------------------------------------------
// Active Tokens & Sessions Card + Inline 3-State Scope Editor
// ---------------------------------------------------------------------------

fn token_inline_editor(state: &AppState, token: &InstanceTokenView, theme: &UsineTheme) -> El {
    let ui = &state.tokens_ui;
    let safe_id = sanitize_key_segment(&token.id);
    let initial_ops = token
        .operations
        .as_deref()
        .map(|ops| ops.join(", "))
        .unwrap_or_default();
    let ops_mode = match ui.edit_operations_mode {
        TokenOperationsEditMode::Keep => "keep",
        TokenOperationsEditMode::Clear => "clear",
        TokenOperationsEditMode::Replace => "replace",
    };

    let initial_for_mode = initial_ops.clone();
    let mode_pills = choice_pills(
        &format!("token-edit-ops-mode-{safe_id}"),
        &[
            ("keep".to_owned(), "Keep existing ceiling".to_owned()),
            ("clear".to_owned(), "Remove ceiling".to_owned()),
            ("replace".to_owned(), "Replace operations".to_owned()),
        ],
        ops_mode,
        ui.updating,
        move |s: &mut AppState, next: String| {
            match next.as_str() {
                "clear" => {
                    s.tokens_ui.edit_operations_mode = TokenOperationsEditMode::Clear;
                    s.tokens_ui.edit_operations.focused = false;
                }
                "replace" => {
                    s.tokens_ui.edit_operations_mode = TokenOperationsEditMode::Replace;
                    s.tokens_ui.edit_operations.focused = true;
                }
                _ => {
                    s.tokens_ui.edit_operations_mode = TokenOperationsEditMode::Keep;
                    s.tokens_ui.edit_operations = TextEdit::new(initial_for_mode.clone());
                }
            }
            s.tokens_ui.update_error = None;
        },
        theme,
    );

    let mut editor = col()
        .key(format!("token-inline-editor-{safe_id}"))
        .w_full()
        .padding(14.0)
        .gap(12.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, tone_border(theme.colors.mauve))
        .child(
            text(format!("Edit scopes for {}", token.name))
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .child(scope_matrix_el(
            state,
            &format!("edit-{safe_id}"),
            &ui.edit_scopes,
            ui.updating,
            true,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Operations ceiling",
            Some(
                "Choose whether to preserve, remove, or replace this token's operation allowlist.",
            ),
            None,
            mode_pills,
            theme,
        ));

    if ui.edit_operations_mode == TokenOperationsEditMode::Replace {
        editor = editor.child(field_block(
            "Allowed operations",
            Some("Comma- or space-separated operation IDs (empty removes the ceiling)."),
            None,
            TextInput::new(&ui.edit_operations)
                .placeholder("operator.overview, operator.approve")
                .width(None)
                .read_only(ui.updating)
                .on_edit(|s: &mut AppState| &mut s.tokens_ui.edit_operations)
                .on_change(|s: &mut AppState, _| {
                    s.tokens_ui.edit_operations_mode = TokenOperationsEditMode::Replace;
                    s.tokens_ui.update_error = None;
                })
                .build(&theme.kit)
                .key(format!("token-edit-ops-input-{safe_id}")),
            theme,
        ));
    }

    if let Some(plugin_ops_el) = plugin_operations_selector_el(
        state,
        &format!("edit-{safe_id}"),
        &ui.edit_plugin_operations,
        ui.updating,
        true,
        theme,
    ) {
        editor = editor
            .child(field_divider(theme))
            .child(field_block(
                "Plugin operations",
                Some("Operations of loaded plugins that this token may call. Unchanged selections are preserved."),
                None,
                plugin_ops_el,
                theme,
            ));
    }

    if let Some(err) = &ui.update_error {
        editor = editor.child(
            Callout::danger()
                .role("alert")
                .title("Could not update token scopes")
                .description(err.clone())
                .build(&theme.kit)
                .key(format!("token-edit-error-{safe_id}")),
        );
    }

    let token_id = token.id.clone();
    editor.child(
        row()
            .gap(8.0)
            .center_y()
            .child(
                Button::new(if ui.updating {
                    "Saving…"
                } else {
                    "Save scopes"
                })
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .disabled(ui.updating)
                .on_press(move |s: &mut AppState| {
                    let req = build_set_token_scopes_request(
                        &s.tokens_ui.edit_scopes,
                        &s.tokens_ui.edit_operations.text,
                        s.tokens_ui.edit_operations_mode,
                        &s.tokens_ui.edit_plugin_operations,
                        &s.tokens_ui.edit_initial_plugin_operations,
                    );
                    s.tokens_ui.updating = true;
                    s.tokens_ui.update_error = None;
                    s.send(AppCommand::UpdateTokenScopes {
                        id: token_id.clone(),
                        request: req,
                    });
                })
                .build(&theme.kit)
                .key(format!("token-edit-save-{safe_id}")),
            )
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Regular)
                    .disabled(ui.updating)
                    .on_press(|s: &mut AppState| {
                        s.tokens_ui.editing_id = None;
                        s.tokens_ui.update_error = None;
                    })
                    .build(&theme.kit)
                    .key(format!("token-edit-cancel-{safe_id}")),
            ),
    )
}

fn token_row(state: &AppState, token: &InstanceTokenView, idx: usize, theme: &UsineTheme) -> El {
    let ui = &state.tokens_ui;
    let safe_id = sanitize_key_segment(&token.id);
    let deterministic = state.deterministic_now_ms.is_some();
    let is_device = token.kind == "device";
    let is_editing = ui.editing_id.as_deref() == Some(token.id.as_str());
    let confirming = ui.confirm_revoke.as_deref() == Some(token.id.as_str());
    let revoking = ui.revoking.contains(&token.id);

    let (kind_label, kind_tone) = if is_device {
        ("Device token", theme.colors.mauve)
    } else {
        ("Browser session", theme.colors.sapphire)
    };

    let created_str = format_epoch_date(token.created_at, deterministic);
    let last_used_str = token
        .last_used_at
        .map(|ms| format_epoch_datetime(ms, deterministic))
        .unwrap_or_else(|| "Never".to_owned());
    let mut meta = format!("Created {created_str} · Last used {last_used_str}");
    if is_device && let Some(exp) = token.expires_at {
        meta.push_str(&format!(
            " · Expires {}",
            format_epoch_datetime(exp, deterministic)
        ));
    }

    let mut actions = row().gap(6.0).center_y().shrink_by(0.0).flex_wrap();
    if is_device {
        let tid = token.id.clone();
        let initial_scopes = token.scopes.clone();
        let initial_ops = token
            .operations
            .as_deref()
            .map(|ops| ops.join(", "))
            .unwrap_or_default();
        let initial_plugin_ops = token.plugin_operations.clone();
        actions = actions.child(
            Button::new(if is_editing { "Close" } else { "Edit scopes" })
                .icon(&icons::EDIT)
                .variant(if is_editing {
                    ButtonVariant::Ghost
                } else {
                    ButtonVariant::Outline
                })
                .control_size(ControlSize::Regular)
                .disabled(revoking || ui.updating)
                .on_press(move |s: &mut AppState| {
                    if s.tokens_ui.editing_id.as_deref() == Some(tid.as_str()) {
                        s.tokens_ui.editing_id = None;
                        s.tokens_ui.update_error = None;
                    } else {
                        let filtered_scopes: Vec<PermissionGrant> = if s.is_admin() {
                            initial_scopes.clone()
                        } else {
                            initial_scopes
                                .iter()
                                .filter(|grant| {
                                    let proj = match &grant.scope {
                                        PermissionScope::Instance => None,
                                        PermissionScope::Project { project } => {
                                            Some(project.as_str())
                                        }
                                    };
                                    permits(&s.session_permissions, &grant.permission, proj)
                                })
                                .cloned()
                                .collect()
                        };
                        s.tokens_ui.editing_id = Some(tid.clone());
                        s.tokens_ui.edit_scopes = filtered_scopes;
                        s.tokens_ui.edit_operations = TextEdit::new(initial_ops.clone());
                        s.tokens_ui.edit_operations_mode = TokenOperationsEditMode::Keep;
                        s.tokens_ui.edit_plugin_operations = initial_plugin_ops.clone();
                        s.tokens_ui.edit_initial_plugin_operations = initial_plugin_ops.clone();
                        s.tokens_ui.update_error = None;
                    }
                })
                .build(&theme.kit)
                .key(format!("token-edit-btn-{safe_id}")),
        );
    }

    let arm_id = token.id.clone();
    let confirm_id = token.id.clone();
    actions = actions.child(two_step_danger_button(
        &format!("token-revoke-{safe_id}"),
        "Revoke",
        "Confirm revocation",
        "Keep token",
        confirming,
        revoking,
        move |s: &mut AppState| {
            s.tokens_ui.confirm_revoke = Some(arm_id.clone());
        },
        move |s: &mut AppState| {
            s.tokens_ui.revoking.insert(confirm_id.clone());
            s.send(AppCommand::RevokeToken {
                id: confirm_id.clone(),
            });
        },
        |s: &mut AppState| {
            s.tokens_ui.confirm_revoke = None;
        },
        theme,
    ));

    let scopes_row = if token.kind == "session" {
        text("Access follows your role bindings")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext1)
    } else if token.scopes.is_empty() {
        text("No permissions")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
    } else {
        let mut pills = row().w_full().gap(6.0).flex_wrap().center_y();
        for grant in &token.scopes {
            let tone = if grant.permission == "admin" {
                theme.colors.mauve
            } else {
                theme.colors.subtext1
            };
            pills = pills.child(status_pill(&scope_label(grant), tone, theme));
        }
        pills
    };

    let mut card = col()
        .key(format!("token-row-{safe_id}"))
        .w_full()
        .px(14.0)
        .py(12.0)
        .gap(8.0)
        .child(
            row()
                .w_full()
                .justify_between()
                .center_y()
                .flex_wrap()
                .gap(10.0)
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .gap(3.0)
                        .child(
                            row()
                                .gap(8.0)
                                .center_y()
                                .flex_wrap()
                                .child(
                                    text(token.name.clone())
                                        .font(theme.kit.ty.ui_medium)
                                        .color(theme.colors.text),
                                )
                                .child(status_pill(kind_label, kind_tone, theme)),
                        )
                        .child(
                            text(meta)
                                .font(theme.tabular_xs())
                                .color(theme.colors.subtext0)
                                .wrap(),
                        ),
                )
                .child(actions),
        )
        .child(scopes_row);

    if let Some(ops) = &token.operations {
        let ops_display = if ops.is_empty() {
            "No operations".to_owned()
        } else {
            ops.join(", ")
        };
        card = card.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .child(
                    text("Operations:")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0),
                )
                .child(
                    text(ops_display)
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1)
                        .wrap(),
                ),
        );
    }

    if !token.plugin_operations.is_empty() {
        let mut op_pills = row().w_full().gap(6.0).center_y().flex_wrap().child(
            text("Plugin operations:")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0),
        );
        for op_name in &token.plugin_operations {
            let label = plugin_operation_display_label(op_name, &state.plugin_operations);
            op_pills = op_pills.child(status_pill(&label, theme.colors.sapphire, theme));
        }
        card = card.child(op_pills);
    }

    if let Some(unknown) = &token.unknown_operations
        && !unknown.is_empty()
    {
        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(status_pill(
                    "Unknown operations",
                    theme.colors.run_failed,
                    theme,
                ))
                .child(
                    text(format!(
                        "{}. These IDs match no operation; edit scopes to replace them.",
                        unknown.join(", ")
                    ))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed)
                    .wrap(),
                ),
        );
    }

    if is_editing && is_device {
        card = card.child(token_inline_editor(state, token, theme));
    }

    if idx > 0 {
        card = card.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }
    card
}

pub(super) fn active_tokens_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.tokens_ui;
    let count_pill = status_pill(
        &if ui.tokens.len() == 1 {
            "1 active".to_owned()
        } else {
            format!("{} active", ui.tokens.len())
        },
        theme.colors.subtext1,
        theme,
    );

    let body = if ui.loading && ui.tokens.is_empty() {
        loading_skeleton_panel(
            "Loading tokens…",
            "Fetching device tokens and active browser sessions.",
            3,
            theme,
        )
    } else if let Some(err) = &ui.error {
        let mut box_col = col().w_full().gap(10.0);
        if is_forbidden_error(err) {
            box_col = box_col.child(
                Callout::warning()
                    .role("alert")
                    .title("Token management unavailable for this credential")
                    .description(format!(
                        "Your current device token does not hold administrator access to manage instance tokens ({err}). Sign in via browser or use an admin token."
                    ))
                    .build(&theme.kit)
                    .key("tokens-forbidden-error"),
            );
        } else {
            box_col = box_col.child(
                Callout::danger()
                    .role("alert")
                    .title("Could not load tokens")
                    .description(err.clone())
                    .build(&theme.kit)
                    .key("tokens-load-error"),
            );
        }
        box_col.child(
            row().child(
                Button::new("Retry")
                    .icon(&icons::REFRESH)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .on_press(|s: &mut AppState| {
                        s.tokens_ui.loading = true;
                        s.tokens_ui.error = None;
                        s.send(AppCommand::LoadTokens);
                        s.send(AppCommand::LoadPluginOperations);
                    })
                    .build(&theme.kit)
                    .key("tokens-load-retry"),
            ),
        )
    } else if ui.tokens.is_empty() {
        empty_state(
            &icons::KEY,
            "No active tokens",
            "Create a device token above or sign in from a browser to see active credentials here.",
            None,
            theme,
        )
    } else {
        let mut list = col()
            .key("tokens-list")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0);
        for (idx, token) in ui.tokens.iter().enumerate() {
            list = list.child(token_row(state, token, idx, theme));
        }
        list
    };

    settings_card(
        "Active tokens & sessions",
        Some("Revoke any token or browser session to immediately end access from that device."),
        Some(count_pill),
        body,
        theme,
    )
}
