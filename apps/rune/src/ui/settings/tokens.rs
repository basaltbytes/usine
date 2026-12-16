//! Instance API Tokens management view (`Route::Tokens`): one-time created secret banner,
//! interactive device-token creation with scope matrix and expiry parsing, and active tokens /
//! browser sessions management with inline 3-state scope editing and two-step revocation.

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use rune::{Cursor, El, TextEdit, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::api::types::{
    CreateTokenRequest, InstanceTokenView, PermissionGrant, PermissionScope, PluginOperationView,
    SetTokenScopesRequest, TokenOperationsUpdate, permits,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, TokenOperationsEditMode};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, field_block, field_divider, settings_card, settings_page, settings_page_header,
    status_pill, toggle_switch, two_step_danger_button,
};

// ---------------------------------------------------------------------------
// Pure Helpers: Operations List, Expiry Parsing, Strict Request Builders
// ---------------------------------------------------------------------------

/// Splits comma- or whitespace-separated operation IDs (e.g. `operator.overview, operator.approve`).
pub(crate) fn parse_operations_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split(|c: char| c == ',' || c.is_whitespace()) {
        let trimmed = part.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

/// Parses an optional ISO date (`YYYY-MM-DD`) or RFC-3339 / ISO date-time string into epoch
/// milliseconds (`UTC` when no offset is supplied). Blank input returns `Ok(None)`.
pub(crate) fn parse_expiry_millis(raw: &str) -> Result<Option<i64>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(Some(dt.timestamp_millis()));
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Ok(Some(ndt.and_utc().timestamp_millis()));
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
        && let Some(ndt) = date.and_hms_opt(0, 0, 0)
    {
        return Ok(Some(ndt.and_utc().timestamp_millis()));
    }
    Err("Enter an ISO date (YYYY-MM-DD) or timestamp (YYYY-MM-DDTHH:MMZ).".to_owned())
}

/// Builds a strict `CreateTokenRequest`, omitting empty `operations`, `plugin_operations`, and `expires_at`.
pub(crate) fn build_create_token_request(
    name: &str,
    scopes: &[PermissionGrant],
    operations_raw: &str,
    plugin_operations: &[String],
    expires_raw: &str,
) -> Result<CreateTokenRequest, String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err("Token name is required.".to_owned());
    }
    if trimmed_name.chars().count() > 100 {
        return Err("Token name must be at most 100 characters.".to_owned());
    }
    let expires_at = parse_expiry_millis(expires_raw)?;
    let ops = parse_operations_list(operations_raw);
    let operations = (!ops.is_empty()).then_some(ops);
    let plugin_ops = (!plugin_operations.is_empty()).then(|| plugin_operations.to_vec());
    Ok(CreateTokenRequest {
        name: trimmed_name.to_owned(),
        scopes: scopes.to_vec(),
        operations,
        plugin_operations: plugin_ops,
        expires_at,
    })
}

/// Builds a strict 3-state `SetTokenScopesRequest` (`Keep` | `Clear` | `Replace`) and includes
/// `plugin_operations` only when the selection differs from `initial_plugin_operations`.
pub(crate) fn build_set_token_scopes_request(
    scopes: &[PermissionGrant],
    operations_text: &str,
    mode: TokenOperationsEditMode,
    plugin_operations: &[String],
    initial_plugin_operations: &[String],
) -> SetTokenScopesRequest {
    let operations = match mode {
        TokenOperationsEditMode::Keep => TokenOperationsUpdate::Keep,
        TokenOperationsEditMode::Clear => TokenOperationsUpdate::Clear,
        TokenOperationsEditMode::Replace => {
            let parsed = parse_operations_list(operations_text);
            if parsed.is_empty() {
                TokenOperationsUpdate::Clear
            } else {
                TokenOperationsUpdate::Replace(parsed)
            }
        }
    };
    let plugin_ops =
        (plugin_operations != initial_plugin_operations).then(|| plugin_operations.to_vec());
    SetTokenScopesRequest {
        scopes: scopes.to_vec(),
        operations,
        plugin_operations: plugin_ops,
    }
}

fn format_epoch_date(epoch_ms: i64, deterministic: bool) -> String {
    let Some(utc) = Utc.timestamp_millis_opt(epoch_ms).single() else {
        return "—".to_owned();
    };
    if deterministic {
        utc.format("%Y-%m-%d").to_string()
    } else {
        utc.with_timezone(&Local).format("%Y-%m-%d").to_string()
    }
}

fn format_epoch_datetime(epoch_ms: i64, deterministic: bool) -> String {
    let Some(utc) = Utc.timestamp_millis_opt(epoch_ms).single() else {
        return "—".to_owned();
    };
    if deterministic {
        utc.format("%Y-%m-%d %H:%M UTC").to_string()
    } else {
        utc.with_timezone(&Local)
            .format("%Y-%m-%d %H:%M")
            .to_string()
    }
}

fn scope_label(grant: &PermissionGrant) -> String {
    if grant.permission == "admin" {
        return "Instance admin".to_owned();
    }
    let perm = match grant.permission.as_str() {
        "read" => "Read",
        "operate" => "Operate",
        "maintain" => "Maintain",
        other => other,
    };
    let scope = match &grant.scope {
        PermissionScope::Instance => "Instance",
        PermissionScope::Project { project } => project.as_str(),
    };
    format!("{perm} · {scope}")
}

fn available_scope_projects(state: &AppState) -> Vec<(String, String)> {
    let mut projects = Vec::new();
    if let Some(cfg) = &state.configuration {
        for p in &cfg.projects {
            if !projects.iter().any(|(id, _)| id == &p.id) {
                projects.push((p.id.clone(), p.name.clone()));
            }
        }
    }
    if projects.is_empty() {
        for p in state.ordered_projects() {
            let id = p.project_id().into_owned();
            if !projects.iter().any(|(existing, _)| existing == &id) {
                projects.push((id, p.display_name().to_owned()));
            }
        }
    }
    projects
}

fn toggle_grant_in(list: &mut Vec<PermissionGrant>, grant: PermissionGrant) {
    if let Some(pos) = list.iter().position(|existing| existing == &grant) {
        list.remove(pos);
    } else {
        list.push(grant);
    }
}

fn toggle_string_in(list: &mut Vec<String>, value: String) {
    if let Some(pos) = list.iter().position(|existing| existing == &value) {
        list.remove(pos);
    } else {
        list.push(value);
    }
}

fn plugin_operation_display_label(name: &str, catalog: &[PluginOperationView]) -> String {
    if catalog.is_empty() {
        return name.to_owned();
    }
    match catalog.iter().find(|op| op.name == name) {
        Some(op) if !op.label.trim().is_empty() => format!("{} ({})", op.label, op.name),
        Some(op) => op.name.clone(),
        None => format!("{name} (unloaded)"),
    }
}

fn permission_short_label(permission: &str) -> &str {
    match permission {
        "read" => "Read",
        "operate" => "Operate",
        "maintain" => "Maintain",
        "admin" => "Admin",
        other => other,
    }
}

fn is_forbidden_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("403") || lower.contains("forbidden") || lower.contains("access denied")
}

// ---------------------------------------------------------------------------
// Entrypoint View
// ---------------------------------------------------------------------------

/// Renders `Route::Tokens`.
pub fn view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    let ui = &state.tokens_ui;

    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .disabled(ui.loading)
        .on_press(|s: &mut AppState| {
            s.tokens_ui.loading = true;
            s.tokens_ui.error = None;
            s.send(AppCommand::LoadTokens);
            s.send(AppCommand::LoadPluginOperations);
        })
        .build(&theme.kit)
        .key("tokens-refresh");

    let mut body = col()
        .key("tokens-content")
        .w_full()
        .gap(20.0)
        .child(settings_page_header(
            "API tokens",
            Some("Personal device tokens and active browser sessions."),
            Some(refresh_btn),
            theme,
        ));

    if let Some(secret) = &ui.created_secret {
        body = body.child(created_secret_banner(secret, theme));
    }

    body = body
        .child(create_token_card(state, theme))
        .child(active_tokens_card(state, theme));

    settings_page("tokens-scroll", 1040.0, body, theme)
}

// ---------------------------------------------------------------------------
// One-time Created Secret Banner
// ---------------------------------------------------------------------------

fn created_secret_banner(secret: &str, theme: &UsineTheme) -> El {
    let copy_secret = secret.to_owned();
    col()
        .key("tokens-created-secret-banner")
        .role("status")
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_succeeded.alpha(0.08))
        .border(1.0, theme.colors.run_succeeded.alpha(0.45))
        .child(
            row()
                .w_full()
                .justify_between()
                .center_y()
                .flex_wrap()
                .gap(8.0)
                .child(
                    row()
                        .grow(1.0)
                        .shrink()
                        .min_w(200.0)
                        .gap(8.0)
                        .center_y()
                        .child(
                            icon(&icons::GREEN_CHECK, 16.0)
                                .color(theme.colors.run_succeeded)
                                .shrink_by(0.0),
                        )
                        .child(
                            text("Copy this token now — you will not be able to read it again.")
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.run_succeeded)
                                .wrap()
                                .grow(1.0)
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .shrink_by(0.0)
                        .flex_wrap()
                        .child(
                            Button::new("Copy token")
                                .icon(&icons::COPY)
                                .variant(ButtonVariant::Contrast)
                                .control_size(ControlSize::Regular)
                                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                                    tx.copy(copy_secret.clone());
                                    s.push_toast("Copied API token to clipboard", false);
                                })
                                .build(&theme.kit)
                                .key("tokens-created-secret-copy"),
                        )
                        .child(
                            Button::new("Dismiss")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Regular)
                                .on_press(|s: &mut AppState| {
                                    s.tokens_ui.created_secret = None;
                                })
                                .build(&theme.kit)
                                .key("tokens-created-secret-dismiss"),
                        ),
                ),
        )
        .child(
            col()
                .w_full()
                .px(12.0)
                .py(10.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust)
                .border(1.0, theme.colors.run_succeeded.alpha(0.28))
                .child(
                    text(secret.to_owned())
                        .font(theme.mono_table())
                        .color(theme.colors.text)
                        .wrap(),
                ),
        )
}

// ---------------------------------------------------------------------------
// Interactive Scope Matrix (shared by Create & Edit forms)
// ---------------------------------------------------------------------------

fn scope_toggle_pill(
    key: String,
    label: &str,
    checked: bool,
    disabled: bool,
    on_toggle: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let mut pill = row()
        .key(key)
        .role("checkbox")
        .label(label.to_owned())
        .h(26.0)
        .px(10.0)
        .gap(5.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(if checked {
            theme.colors.mauve.alpha(0.16)
        } else {
            theme.colors.crust.alpha(0.65)
        })
        .border(
            1.0,
            if checked {
                theme.colors.mauve.alpha(0.55)
            } else {
                theme.colors.border_subtle
            },
        );

    if checked {
        pill = pill.child(icon(&icons::CHECK, 12.0).color(theme.colors.mauve));
    }
    pill = pill.child(
        text(label.to_owned())
            .font(if checked {
                theme.kit.ty.small_medium
            } else {
                theme.kit.ty.small
            })
            .color(if checked {
                theme.colors.mauve
            } else {
                theme.colors.subtext0
            })
            .single_line(),
    );

    if disabled {
        pill = pill.opacity(0.50);
    } else {
        pill = pill
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(theme.colors.surface0)
            .on_press(on_toggle);
    }
    pill
}

fn scope_matrix_el(
    state: &AppState,
    key_prefix: &str,
    selected: &[PermissionGrant],
    disabled: bool,
    for_edit: bool,
    theme: &UsineTheme,
) -> El {
    let safe_prefix = sanitize_key_segment(key_prefix);

    if state.is_admin() {
        let admin_grant = PermissionGrant {
            permission: "admin".to_owned(),
            scope: PermissionScope::Instance,
        };
        let admin_checked = selected.iter().any(|g| g == &admin_grant);
        let admin_toggle = toggle_switch(
            &format!("{safe_prefix}-scope-admin"),
            admin_checked,
            disabled,
            move |s: &mut AppState| {
                let target = if for_edit {
                    &mut s.tokens_ui.edit_scopes
                } else {
                    &mut s.tokens_ui.create_scopes
                };
                toggle_grant_in(target, admin_grant.clone());
            },
            theme,
        );

        let mut matrix = col()
            .key(format!("{safe_prefix}-scope-matrix"))
            .w_full()
            .gap(10.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(10.0)
                    .gap(12.0)
                    .justify_between()
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.surface0.alpha(0.35))
                    .border(1.0, theme.colors.border_subtle)
                    .child(
                        col()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0)
                            .gap(2.0)
                            .child(
                                text("Instance admin")
                                    .font(theme.kit.ty.ui_medium)
                                    .color(theme.colors.text),
                            )
                            .child(
                                text("Full administrative access across the instance and all projects.")
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.subtext0)
                                    .wrap(),
                            ),
                    )
                    .child(admin_toggle),
            );

        let projects = available_scope_projects(state);
        if !projects.is_empty() {
            let mut proj_table = col()
                .w_full()
                .radius(theme.kit.radius.sm)
                .border(1.0, theme.colors.border_subtle)
                .clip_soft(0.0);

            for (idx, (proj_id, proj_name)) in projects.iter().enumerate() {
                let safe_proj = sanitize_key_segment(proj_id);
                let mut perms_row = row().gap(6.0).center_y().flex_wrap().shrink_by(0.0);
                for (perm_key, perm_label) in [
                    ("read", "Read"),
                    ("operate", "Operate"),
                    ("maintain", "Maintain"),
                ] {
                    let grant = PermissionGrant {
                        permission: perm_key.to_owned(),
                        scope: PermissionScope::Project {
                            project: proj_id.clone(),
                        },
                    };
                    let checked = selected.iter().any(|g| g == &grant);
                    perms_row = perms_row.child(scope_toggle_pill(
                        format!("{safe_prefix}-scope-{safe_proj}-{perm_key}"),
                        perm_label,
                        checked,
                        disabled,
                        move |s: &mut AppState| {
                            let target = if for_edit {
                                &mut s.tokens_ui.edit_scopes
                            } else {
                                &mut s.tokens_ui.create_scopes
                            };
                            toggle_grant_in(target, grant.clone());
                        },
                        theme,
                    ));
                }

                let mut prow = row()
                    .key(format!("{safe_prefix}-scope-row-{safe_proj}"))
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .justify_between()
                    .center_y()
                    .flex_wrap()
                    .child(
                        row()
                            .gap(8.0)
                            .center_y()
                            .shrink()
                            .min_w(0.0)
                            .child(
                                text(proj_name.clone())
                                    .font(theme.kit.ty.ui_medium)
                                    .color(theme.colors.text)
                                    .truncate(),
                            )
                            .child(
                                text(proj_id.clone())
                                    .font(theme.mono_sm())
                                    .color(theme.colors.subtext0),
                            ),
                    )
                    .child(perms_row);

                if idx > 0 {
                    prow = prow.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
                }
                proj_table = proj_table.child(prow);
            }
            matrix = matrix.child(proj_table);
        }

        return matrix;
    }

    // Non-admin caller: toggle from their own session permission grants.
    let mut own_grants: Vec<PermissionGrant> = Vec::new();
    for grant in &state.session_permissions {
        if !own_grants.contains(grant) {
            own_grants.push(grant.clone());
        }
    }

    if own_grants.is_empty() {
        return text("Your current session has no transferable permission grants.")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0);
    }

    let mut pills = row()
        .key(format!("{safe_prefix}-own-grants"))
        .w_full()
        .gap(8.0)
        .flex_wrap()
        .center_y();
    for (idx, grant) in own_grants.into_iter().enumerate() {
        let checked = selected.iter().any(|g| g == &grant);
        let label = scope_label(&grant);
        pills = pills.child(scope_toggle_pill(
            format!("{safe_prefix}-own-grant-{idx}"),
            &label,
            checked,
            disabled,
            move |s: &mut AppState| {
                let target = if for_edit {
                    &mut s.tokens_ui.edit_scopes
                } else {
                    &mut s.tokens_ui.create_scopes
                };
                toggle_grant_in(target, grant.clone());
            },
            theme,
        ));
    }
    pills
}

struct PluginOpCheckbox<'a> {
    key: String,
    a11y_label: String,
    title: String,
    code_name: String,
    meta: String,
    checked: bool,
    disabled: bool,
    theme: &'a UsineTheme,
}

fn plugin_operation_checkbox(
    spec: PluginOpCheckbox<'_>,
    on_toggle: impl Fn(&mut AppState) + 'static,
) -> El {
    let theme = spec.theme;
    let checked = spec.checked;
    let mut box_row = row()
        .key(spec.key)
        .role("checkbox")
        .label(spec.a11y_label)
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(if checked {
            theme.colors.mauve.alpha(0.14)
        } else {
            theme.colors.crust.alpha(0.55)
        })
        .border(
            1.0,
            if checked {
                theme.colors.mauve.alpha(0.50)
            } else {
                theme.colors.border_subtle
            },
        );

    let indicator = row()
        .size(16.0, 16.0)
        .shrink_by(0.0)
        .center()
        .radius(4.0)
        .fill(if checked {
            theme.colors.mauve
        } else {
            theme.colors.surface0
        })
        .border(
            1.0,
            if checked {
                theme.colors.mauve
            } else {
                theme.colors.border_input
            },
        )
        .a11y_hidden()
        .children(checked.then(|| icon(&icons::CHECK, 11.0).color(theme.colors.crust)));

    let mut label_row = row().gap(8.0).center_y().flex_wrap().child(
        text(spec.title)
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text),
    );
    if !spec.code_name.is_empty() {
        label_row = label_row.child(
            text(spec.code_name)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }

    let mut info = col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(label_row);
    if !spec.meta.is_empty() {
        info = info.child(
            text(spec.meta)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    box_row = box_row.child(indicator).child(info);
    if spec.disabled {
        box_row = box_row.opacity(0.50);
    } else {
        box_row = box_row
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(theme.colors.surface0)
            .on_press(on_toggle);
    }
    box_row
}

fn plugin_operations_selector_el(
    state: &AppState,
    key_prefix: &str,
    selected: &[String],
    disabled: bool,
    for_edit: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let unloaded: Vec<&String> = selected
        .iter()
        .filter(|name| !state.plugin_operations.iter().any(|op| &op.name == *name))
        .collect();
    if state.plugin_operations.is_empty() && unloaded.is_empty() {
        return None;
    }
    let safe_prefix = sanitize_key_segment(key_prefix);
    let mut list = col()
        .key(format!("{safe_prefix}-plugin-ops-list"))
        .w_full()
        .gap(6.0);

    for op in &state.plugin_operations {
        let checked = selected.iter().any(|entry| entry == &op.name);
        let title = if op.label.trim().is_empty() {
            op.name.clone()
        } else {
            op.label.clone()
        };
        let mut meta_parts = Vec::new();
        if !op.plugin.trim().is_empty() {
            meta_parts.push(op.plugin.clone());
        }
        if !op.permission.trim().is_empty() {
            meta_parts.push(permission_short_label(&op.permission).to_owned());
        }
        let meta = meta_parts.join(" · ");
        let a11y_label = if meta.is_empty() {
            format!("{title} ({})", op.name)
        } else {
            format!("{title} ({}, {meta})", op.name)
        };
        let op_name = op.name.clone();
        list = list.child(plugin_operation_checkbox(
            PluginOpCheckbox {
                key: format!(
                    "{safe_prefix}-plugin-op-{}",
                    sanitize_key_segment(&op.name)
                ),
                a11y_label,
                title,
                code_name: op.name.clone(),
                meta,
                checked,
                disabled,
                theme,
            },
            move |s: &mut AppState| {
                let target = if for_edit {
                    &mut s.tokens_ui.edit_plugin_operations
                } else {
                    &mut s.tokens_ui.create_plugin_operations
                };
                toggle_string_in(target, op_name.clone());
            },
        ));
    }

    for name in unloaded {
        let op_name = name.clone();
        list = list.child(plugin_operation_checkbox(
            PluginOpCheckbox {
                key: format!("{safe_prefix}-plugin-op-{}", sanitize_key_segment(name)),
                a11y_label: format!("{name} (no loaded plugin declares it)"),
                title: name.clone(),
                code_name: String::new(),
                meta: "No loaded plugin declares this operation.".to_owned(),
                checked: true,
                disabled,
                theme,
            },
            move |s: &mut AppState| {
                let target = if for_edit {
                    &mut s.tokens_ui.edit_plugin_operations
                } else {
                    &mut s.tokens_ui.create_plugin_operations
                };
                toggle_string_in(target, op_name.clone());
            },
        ));
    }

    Some(list)
}

// ---------------------------------------------------------------------------
// Create Token Card
// ---------------------------------------------------------------------------

fn dispatch_create_token(state: &mut AppState) {
    if state.tokens_ui.creating {
        return;
    }
    match build_create_token_request(
        &state.tokens_ui.create_name.text,
        &state.tokens_ui.create_scopes,
        &state.tokens_ui.create_operations.text,
        &state.tokens_ui.create_plugin_operations,
        &state.tokens_ui.create_expires.text,
    ) {
        Ok(request) => {
            state.tokens_ui.creating = true;
            state.tokens_ui.create_error = None;
            state.send(AppCommand::CreateToken(request));
        }
        Err(msg) => {
            state.tokens_ui.create_error = Some(msg);
        }
    }
}

fn create_token_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.tokens_ui;
    let name_trimmed = ui.create_name.text.trim();
    let name_too_long = name_trimmed.chars().count() > 100;
    let expiry_parse = parse_expiry_millis(&ui.create_expires.text);
    let expiry_err = expiry_parse.as_ref().err().map(String::as_str);
    let can_create =
        !ui.creating && !name_trimmed.is_empty() && !name_too_long && expiry_err.is_none();

    let name_input = TextInput::new(&ui.create_name)
        .placeholder("e.g. workstation-cli")
        .width(None)
        .invalid(name_too_long)
        .read_only(ui.creating)
        .on_edit(|s: &mut AppState| &mut s.tokens_ui.create_name)
        .on_change(|s: &mut AppState, _| {
            s.tokens_ui.create_error = None;
        })
        .build(&theme.kit)
        .key("tokens-create-name-input");

    let ops_input = TextInput::new(&ui.create_operations)
        .placeholder("operator.overview, operator.approve")
        .width(None)
        .read_only(ui.creating)
        .on_edit(|s: &mut AppState| &mut s.tokens_ui.create_operations)
        .on_change(|s: &mut AppState, _| {
            s.tokens_ui.create_error = None;
        })
        .build(&theme.kit)
        .key("tokens-create-operations-input");

    let expires_input = TextInput::new(&ui.create_expires)
        .placeholder("2027-01-01 or 2027-01-01T00:00Z")
        .width(None)
        .invalid(expiry_err.is_some())
        .read_only(ui.creating)
        .on_edit(|s: &mut AppState| &mut s.tokens_ui.create_expires)
        .on_change(|s: &mut AppState, _| {
            s.tokens_ui.create_error = None;
        })
        .build(&theme.kit)
        .key("tokens-create-expires-input");

    let mut form_body = col()
        .key("tokens-create-form")
        .w_full()
        .gap(14.0)
        .child(field_block(
            "Token name",
            Some("Human-readable label identifying where this token is used (max 100 characters)."),
            name_too_long.then_some("Token name must be at most 100 characters."),
            name_input,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Scopes",
            Some("Choose the maximum permissions this device token can exercise."),
            None,
            scope_matrix_el(state, "create", &ui.create_scopes, ui.creating, false, theme),
            theme,
        ))
        .child(field_divider(theme))
        .child(
            row()
                .w_full()
                .gap(14.0)
                .flex_wrap()
                .child(col().grow(1.4).shrink().min_w(260.0).child(field_block(
                    "Operations ceiling (optional)",
                    Some("Comma- or space-separated operation IDs. Leave blank for no extra restriction."),
                    None,
                    ops_input,
                    theme,
                )))
                .child(col().grow(1.0).shrink().min_w(220.0).child(field_block(
                    "Expires (optional)",
                    Some("ISO date or RFC-3339 timestamp. Leave blank so the token never expires."),
                    expiry_err,
                    expires_input,
                    theme,
                ))),
        );

    if let Some(plugin_ops_el) = plugin_operations_selector_el(
        state,
        "create",
        &ui.create_plugin_operations,
        ui.creating,
        false,
        theme,
    ) {
        form_body = form_body
            .child(field_divider(theme))
            .child(field_block(
                "Plugin operations",
                Some("Operations of loaded plugins that this token may call. Each call also needs the operation's permission."),
                None,
                plugin_ops_el,
                theme,
            ));
    }

    if let Some(err) = &ui.create_error {
        form_body = form_body.child(
            Callout::danger()
                .role("alert")
                .title("Could not create token")
                .description(err.clone())
                .build(&theme.kit)
                .key("tokens-create-error"),
        );
    }

    form_body = form_body.child(
        row().w_full().child(
            Button::new(if ui.creating {
                "Creating…"
            } else {
                "Create token"
            })
            .icon(&icons::KEY)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .disabled(!can_create)
            .on_press(dispatch_create_token)
            .build(&theme.kit)
            .key("tokens-create-submit"),
        ),
    );

    settings_card(
        "Create token",
        Some("Issue a device token with explicit permission scopes."),
        None,
        form_body,
        theme,
    )
}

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
        .border(1.0, theme.colors.mauve.alpha(0.35))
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

fn active_tokens_card(state: &AppState, theme: &UsineTheme) -> El {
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigProjectView, ConfigurationView, InstanceTokenView, PermissionGrant, PermissionScope,
        TokenOperationsUpdate,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{
        build_create_token_request, build_set_token_scopes_request, parse_expiry_millis,
        parse_operations_list, view,
    };
    use crate::state::{AppState, Route, TokenOperationsEditMode};

    fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    fn host_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col()
            .w(1040.0)
            .h(1400.0)
            .child(view(state, &state.theme, &mut overlays))
    }

    #[test]
    fn token_request_and_three_state_scope_updates_serialize_strictly() {
        assert_eq!(parse_expiry_millis("  ").expect("empty"), None);
        assert!(
            parse_expiry_millis("2027-01-01")
                .expect("iso date")
                .is_some()
        );
        assert!(
            parse_expiry_millis("2027-01-01T12:30:00Z")
                .expect("rfc3339")
                .is_some()
        );
        assert!(parse_expiry_millis("not-a-date").is_err());

        assert_eq!(
            parse_operations_list("operator.overview, operator.approve  operator.overview"),
            vec![
                "operator.overview".to_owned(),
                "operator.approve".to_owned()
            ]
        );

        let grant = PermissionGrant {
            permission: "operate".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        };

        let minimal = build_create_token_request("cli", std::slice::from_ref(&grant), "", &[], "")
            .expect("minimal create");
        assert_eq!(
            serde_json::to_value(&minimal).expect("json"),
            json!({
                "name": "cli",
                "scopes": [{
                    "permission": "operate",
                    "scope": { "_tag": "Project", "project": "core" }
                }]
            })
        );

        // 3-state SetTokenScopesRequest: Keep, Clear, Replace.
        let keep = build_set_token_scopes_request(
            std::slice::from_ref(&grant),
            "operator.overview",
            TokenOperationsEditMode::Keep,
            &[],
            &[],
        );
        assert_eq!(keep.operations, TokenOperationsUpdate::Keep);
        assert!(
            !serde_json::to_string(&keep)
                .expect("keep")
                .contains("operations")
        );

        let clear = build_set_token_scopes_request(
            std::slice::from_ref(&grant),
            "operator.overview",
            TokenOperationsEditMode::Clear,
            &[],
            &[],
        );
        assert_eq!(clear.operations, TokenOperationsUpdate::Clear);
        assert_eq!(
            serde_json::to_value(&clear)
                .expect("clear")
                .get("operations"),
            Some(&serde_json::Value::Null)
        );

        let replace = build_set_token_scopes_request(
            std::slice::from_ref(&grant),
            "operator.approve, operator.retry",
            TokenOperationsEditMode::Replace,
            &[],
            &[],
        );
        assert_eq!(
            replace.operations,
            TokenOperationsUpdate::Replace(vec![
                "operator.approve".to_owned(),
                "operator.retry".to_owned(),
            ])
        );
    }

    #[test]
    fn tokens_view_renders_secret_banner_edits_scopes_and_revokes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-test"), Some(tx));
        state.route = Route::Tokens;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core".to_owned(),
                ..ConfigProjectView::default()
            }],
            ..ConfigurationView::default()
        });
        state.tokens_ui.created_secret = Some("usine_tok_secret_once_999".to_owned());
        state.tokens_ui.tokens = vec![
            InstanceTokenView {
                id: "tok-1".to_owned(),
                name: "workstation".to_owned(),
                created_at: 1_700_000_000_000,
                last_used_at: Some(1_765_000_000_000),
                kind: "device".to_owned(),
                scopes: vec![PermissionGrant {
                    permission: "read".to_owned(),
                    scope: PermissionScope::Project {
                        project: "core".to_owned(),
                    },
                }],
                operations: Some(vec!["operator.overview".to_owned()]),
                plugin_operations: Vec::new(),
                unknown_operations: Some(vec!["legacy.op".to_owned()]),
                expires_at: Some(1_900_000_000_000),
            },
            InstanceTokenView {
                id: "sess-1".to_owned(),
                name: "Firefox on macOS".to_owned(),
                created_at: 1_700_000_000_000,
                last_used_at: None,
                kind: "session".to_owned(),
                scopes: Vec::new(),
                operations: None,
                plugin_operations: Vec::new(),
                unknown_operations: None,
                expires_at: None,
            },
        ];

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("usine_tok_secret_once_999"))
        );
        assert!(texts.iter().any(|t| t.contains("Device token")));
        assert!(texts.iter().any(|t| t.contains("Browser session")));
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Access follows your role bindings"))
        );
        assert!(texts.iter().any(|t| t.contains("Unknown operations")));
        assert!(texts.iter().any(|t| t.contains("legacy.op")));
        assert!(rt.find("token-edit-btn-tok-1").is_some());
        assert!(rt.find("token-edit-btn-sess-1").is_none());

        // Dismiss created secret banner.
        rt.click("tokens-created-secret-dismiss");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tokens_ui.created_secret, None);

        // Open inline editor for device token, toggle Remove ceiling, and save.
        rt.click("token-edit-btn-tok-1");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tokens_ui.editing_id.as_deref(), Some("tok-1"));

        rt.click("token-edit-ops-mode-tok-1-clear");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Clear
        );

        rt.click("token-edit-save-tok-1");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-1");
                assert_eq!(request.operations, TokenOperationsUpdate::Clear);
            }
            _ => panic!("expected UpdateTokenScopes"),
        }

        // Two-step revoke browser session.
        rt.click("token-revoke-sess-1-arm");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tokens_ui.confirm_revoke.as_deref(), Some("sess-1"));

        rt.click("token-revoke-sess-1-confirm");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected RevokeToken") {
            AppCommand::RevokeToken { id } => assert_eq!(id, "sess-1"),
            _ => panic!("expected RevokeToken"),
        }

        // Create a new token via scope matrix + Create button.
        rt.state.tokens_ui.create_name = TextEdit::new("deploy-bot");
        rt.state.tokens_ui.create_operations = TextEdit::new("operator.approve");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("create-scope-core-operate");
        rt.frame(1.0 / 60.0);
        rt.click("tokens-create-submit");
        rt.frame(1.0 / 60.0);

        match rx.try_recv().expect("expected CreateToken") {
            AppCommand::CreateToken(req) => {
                assert_eq!(req.name, "deploy-bot");
                assert_eq!(req.operations, Some(vec!["operator.approve".to_owned()]));
                assert_eq!(req.expires_at, None);
                assert_eq!(req.scopes.len(), 1);
            }
            _ => panic!("expected CreateToken"),
        }
    }

    #[test]
    fn tokens_non_admin_uses_own_grants_and_renders_403_callout() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-non-admin"), Some(tx));
        state.route = Route::Tokens;
        state.session_loaded = true;
        state.session_permissions = vec![PermissionGrant {
            permission: "operate".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }];
        state.tokens_ui.error = Some("HTTP 403 Forbidden".to_owned());
        state.tokens_ui.create_expires = TextEdit::new("not-valid-iso");

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(rt.find("create-own-grants").is_some());
        assert!(rt.find("create-scope-admin").is_none());
        assert!(rt.find("tokens-forbidden-error").is_some());
        assert!(texts.iter().any(|t| t.contains("Operate · core")));
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Enter an ISO date (YYYY-MM-DD)"))
        );
    }

    #[test]
    fn tokens_replace_operations_mode_persists_across_blur_and_scope_toggles() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-replace-test"), Some(tx));
        state.route = Route::Tokens;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core".to_owned(),
                ..ConfigProjectView::default()
            }],
            ..ConfigurationView::default()
        });
        state.tokens_ui.tokens = vec![InstanceTokenView {
            id: "tok-1".to_owned(),
            name: "CI runner".to_owned(),
            created_at: 1_795_000_000_000,
            last_used_at: None,
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "operate".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            }],
            operations: Some(vec!["operator.approve".to_owned()]),
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        }];

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        rt.click("token-edit-btn-tok-1");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Keep
        );

        // Select explicit Replace mode -> stays active even after losing focus and clicking a scope checkbox.
        rt.click("token-edit-ops-mode-tok-1-replace");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Replace
        );
        rt.state.tokens_ui.edit_operations.focused = false;
        rt.state.tokens_ui.edit_operations = TextEdit::new("operator.retry, operator.cancel");
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        rt.click("edit-tok-1-scope-core-read");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.tokens_ui.edit_operations_mode,
            TokenOperationsEditMode::Replace
        );
        assert!(
            rt.find("token-edit-ops-input-tok-1").is_some(),
            "Replace operations input must stay visible after blur and scope clicks"
        );

        rt.click("token-edit-save-tok-1");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-1");
                assert_eq!(
                    request.operations,
                    TokenOperationsUpdate::Replace(vec![
                        "operator.retry".to_owned(),
                        "operator.cancel".to_owned(),
                    ])
                );
            }
            _ => panic!("expected UpdateTokenScopes"),
        }
    }

    #[test]
    fn tokens_plugin_operations_display_create_and_edit_serialize_strictly() {
        use usine_rune_core::api::types::PluginOperationView;

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-plugin-ops"), Some(tx));
        state.route = Route::Tokens;
        state.deterministic_now_ms = Some(1_765_360_800_000);
        state.plugin_operations = vec![
            PluginOperationView {
                name: "source.poll".to_owned(),
                plugin: "source-sync".to_owned(),
                label: "Poll source now".to_owned(),
                permission: "operate".to_owned(),
                scope: "repository".to_owned(),
                confirm: false,
                parameters: serde_json::Map::new(),
            },
            PluginOperationView {
                name: "tracker.sync".to_owned(),
                plugin: "issue-tracker".to_owned(),
                label: "Sync tracker".to_owned(),
                permission: "maintain".to_owned(),
                scope: "instance".to_owned(),
                confirm: true,
                parameters: serde_json::Map::new(),
            },
        ];
        state.tokens_ui.tokens = vec![InstanceTokenView {
            id: "tok-ops".to_owned(),
            name: "automation-bot".to_owned(),
            created_at: 1_795_000_000_000,
            last_used_at: None,
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "admin".to_owned(),
                scope: PermissionScope::Instance,
            }],
            operations: None,
            plugin_operations: vec!["source.poll".to_owned(), "legacy.unloaded".to_owned()],
            unknown_operations: None,
            expires_at: None,
        }];

        let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        // Token row displays plugin operation badges for loaded & unloaded ops.
        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t == "Poll source now (source.poll)"));
        assert!(texts.iter().any(|t| t == "legacy.unloaded (unloaded)"));

        // Create token with selected plugin operation serializes pluginOperations.
        rt.state.tokens_ui.create_name = TextEdit::new("agent-helper");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("create-plugin-op-source.poll");
        rt.frame(1.0 / 60.0);
        rt.click("tokens-create-submit");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected CreateToken") {
            AppCommand::CreateToken(req) => {
                assert_eq!(req.name, "agent-helper");
                assert_eq!(req.plugin_operations, Some(vec!["source.poll".to_owned()]));
                let wire = serde_json::to_value(&req).expect("serialize");
                assert_eq!(wire["pluginOperations"], json!(["source.poll"]));
            }
            other => panic!("expected CreateToken, got {other:?}"),
        }

        // Open Edit scopes: saving without changing pluginOperations omits pluginOperations (None).
        rt.click("token-edit-btn-tok-ops");
        rt.frame(1.0 / 60.0);
        rt.click("token-edit-save-tok-ops");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-ops");
                assert_eq!(request.plugin_operations, None);
                let wire = serde_json::to_string(&request).expect("serialize");
                assert!(!wire.contains("pluginOperations"));
            }
            other => panic!("expected UpdateTokenScopes, got {other:?}"),
        }

        // Simulate save completion, toggle a loaded op on and unloaded op off -> sends updated list.
        rt.state.tokens_ui.updating = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-tracker.sync");
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-legacy.unloaded");
        rt.frame(1.0 / 60.0);
        rt.click("token-edit-save-tok-ops");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-ops");
                assert_eq!(
                    request.plugin_operations,
                    Some(vec!["source.poll".to_owned(), "tracker.sync".to_owned()])
                );
                let wire = serde_json::to_value(&request).expect("serialize");
                assert_eq!(
                    wire["pluginOperations"],
                    json!(["source.poll", "tracker.sync"])
                );
            }
            other => panic!("expected UpdateTokenScopes, got {other:?}"),
        }

        // Uncheck every plugin operation -> serializes explicit empty array to clear stored ops.
        rt.state.tokens_ui.updating = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-source.poll");
        rt.frame(1.0 / 60.0);
        rt.click("edit-tok-ops-plugin-op-tracker.sync");
        rt.frame(1.0 / 60.0);
        rt.click("token-edit-save-tok-ops");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected UpdateTokenScopes") {
            AppCommand::UpdateTokenScopes { id, request } => {
                assert_eq!(id, "tok-ops");
                assert_eq!(request.plugin_operations, Some(Vec::new()));
                let wire = serde_json::to_value(&request).expect("serialize");
                assert_eq!(wire["pluginOperations"], json!([]));
            }
            other => panic!("expected UpdateTokenScopes, got {other:?}"),
        }
    }
}
