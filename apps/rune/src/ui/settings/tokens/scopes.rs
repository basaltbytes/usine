use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::toggle_switch;
use rune::{Cursor, El, col, icon, row, text};
use usine_rune_core::api::types::{PermissionGrant, PermissionScope, PluginOperationView};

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
                tone_border(theme.colors.mauve)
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
                tone_border(theme.colors.mauve)
            } else {
                theme.colors.border_subtle
            },
        );

    let indicator = row()
        .size(16.0, 16.0)
        .shrink_by(0.0)
        .center()
        .radius(theme.kit.radius.xs)
        .fill(if checked {
            theme.colors.mauve
        } else {
            theme.colors.surface0
        })
        .border(
            1.0,
            if checked {
                tone_border(theme.colors.mauve)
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

    let mut info = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(label_row);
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
                key: format!("{safe_prefix}-plugin-op-{}", sanitize_key_segment(&op.name)),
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
