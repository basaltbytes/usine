use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{Callout, Checkbox, Switch, surface_card};
use crate::ui::markdown::sanitize_key_segment;
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{PermissionGrant, PermissionScope, PluginOperationView};
use usine_rune_core::commands::AppCommand;

pub(super) fn scope_label(grant: &PermissionGrant) -> String {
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

pub(super) fn plugin_operation_display_label(
    name: &str,
    catalog: &[PluginOperationView],
) -> String {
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

// ---------------------------------------------------------------------------
// Interactive Scope Matrix (shared by Create & Edit forms)
// ---------------------------------------------------------------------------

pub(super) fn scope_matrix_el(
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
        let admin_toggle = Switch::new("Instance admin", admin_checked)
            .disabled(disabled)
            .on_toggle(move |s: &mut AppState| {
                let target = if for_edit {
                    &mut s.tokens_ui.edit_scopes
                } else {
                    &mut s.tokens_ui.create_scopes
                };
                toggle_grant_in(target, admin_grant.clone());
            })
            .build(theme)
            .key(format!("{safe_prefix}-scope-admin"));

        let mut matrix = col()
            .key(format!("{safe_prefix}-scope-matrix"))
            .w_full()
            .gap(12.0)
            .child(
                surface_card(row(), theme)
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .justify_between()
                    .center_y()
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
                                    .color(theme.colors.text_muted)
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
                let mut perms_row = row().gap(16.0).center_y().flex_wrap().shrink_by(0.0);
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
                    perms_row = perms_row.child(
                        Checkbox::new(perm_label, checked)
                            .disabled(disabled)
                            .on_toggle(move |s| {
                                let target = if for_edit {
                                    &mut s.tokens_ui.edit_scopes
                                } else {
                                    &mut s.tokens_ui.create_scopes
                                };
                                toggle_grant_in(target, grant.clone());
                            })
                            .build(theme)
                            .key(format!("{safe_prefix}-scope-{safe_proj}-{perm_key}")),
                    );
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
                                    .color(theme.colors.text_muted),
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
            .color(theme.colors.text_muted);
    }

    let mut grants = row()
        .key(format!("{safe_prefix}-own-grants"))
        .w_full()
        .gap(16.0)
        .flex_wrap()
        .center_y();
    for (idx, grant) in own_grants.into_iter().enumerate() {
        let checked = selected.iter().any(|g| g == &grant);
        let checkbox = Checkbox::new(scope_label(&grant), checked)
            .disabled(disabled)
            .on_toggle(move |s| {
                let target = if for_edit {
                    &mut s.tokens_ui.edit_scopes
                } else {
                    &mut s.tokens_ui.create_scopes
                };
                toggle_grant_in(target, grant.clone());
            });
        grants = grants.child(
            checkbox
                .build(theme)
                .key(format!("{safe_prefix}-own-grant-{idx}")),
        );
    }
    grants
}

fn toggle_operation(name: &str, for_edit: bool) -> impl Fn(&mut AppState) + 'static {
    let name = name.to_owned();
    move |s| {
        let target = if for_edit {
            &mut s.tokens_ui.edit_plugin_operations
        } else {
            &mut s.tokens_ui.create_plugin_operations
        };
        toggle_string_in(target, name.clone());
    }
}

/// The error of the last read, with a button that reads the operations again.
fn unread_operations_el(
    state: &AppState,
    safe_prefix: &str,
    error: &str,
    theme: &UsineTheme,
) -> El {
    col()
        .w_full()
        .gap(8.0)
        .child(
            Callout::danger()
                .role("alert")
                .title("The plugins' operations couldn't be read.")
                .description(error)
                .build(&theme.kit)
                .key(format!("{safe_prefix}-plugin-ops-error")),
        )
        .child(
            row().child(
                Button::new("Try again")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .disabled(state.plugin_operations_retrying)
                    .on_press(|s: &mut AppState| {
                        s.plugin_operations_retrying = true;
                        s.send(AppCommand::LoadPluginOperations);
                    })
                    .build(&theme.kit)
                    .key(format!("{safe_prefix}-plugin-ops-retry")),
            ),
        )
}

pub(super) fn plugin_operations_selector_el(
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
    let error = state.plugin_operations_error.as_deref();
    if state.plugin_operations.is_empty() && unloaded.is_empty() && error.is_none() {
        return None;
    }
    let safe_prefix = sanitize_key_segment(key_prefix);
    let mut list = col()
        .key(format!("{safe_prefix}-plugin-ops-list"))
        .w_full()
        .gap(10.0);
    if let Some(error) = error {
        list = list.child(unread_operations_el(state, &safe_prefix, error, theme));
    }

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
        list = list.child(
            Checkbox::new(title, checked)
                .code(op.name.clone())
                .detail(meta_parts.join(" · "))
                .disabled(disabled)
                .on_toggle(toggle_operation(&op.name, for_edit))
                .build(theme)
                .key(format!(
                    "{safe_prefix}-plugin-op-{}",
                    sanitize_key_segment(&op.name)
                )),
        );
    }

    // Without a read that worked, nothing says whether a plugin declares the name.
    let unread = error.is_some() && state.plugin_operations.is_empty();
    for name in unloaded {
        let mut checkbox = Checkbox::new(name.clone(), true);
        if !unread {
            checkbox = checkbox.detail("No loaded plugin declares this operation.");
        }
        list = list.child(
            checkbox
                .disabled(disabled)
                .on_toggle(toggle_operation(name, for_edit))
                .build(theme)
                .key(format!(
                    "{safe_prefix}-plugin-op-{}",
                    sanitize_key_segment(name)
                )),
        );
    }

    Some(list)
}
