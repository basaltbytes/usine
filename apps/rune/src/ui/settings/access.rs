//! Project and Instance Access views (`Route::ProjectAccess`, `Route::ProjectBinding`,
//! `Route::InstanceAccess`, `Route::InstanceBinding`): role bindings, standing grants,
//! allowed supervisor calls, and role binding detail/create editors.

use rune::{Color, Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{
    PermissionRequestView, PermissionScope, RequestAllowanceView, RequestStateView,
    RoleBindingView, StandingGrantView,
};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::conversations::{allowance_label, outcome_label};

use crate::state::{AppState, Route, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EntityEditorConfig, choice_pills, create_entity_panel, dispatch_entity_save,
    entity_editor_shell, fact_row, field_block, field_divider, field_problem, settings_card,
    settings_page, settings_page_header, status_pill, two_step_danger_button,
};
use crate::ui::settings::tabs::{instance_settings_tabs, project_settings_tabs};

const MEMBER_ID_INPUT_KEY: &str = "binding.member_id";

/// Renders `Route::ProjectAccess`.
pub fn project_access_view(
    state: &AppState,
    project: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe_project = sanitize_key_segment(project);
    let is_admin = state.is_admin();
    let creating_binding = is_admin
        && state.entity_editor.creating
        && state.entity_editor.create_kind.as_deref() == Some("binding");

    let new_btn = (is_admin && !creating_binding).then(|| {
        let proj = project.to_owned();
        Button::new("New role binding")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut AppState| {
                s.entity_editor
                    .start_create("binding", Some(proj.clone()), None);
            })
            .build(&theme.kit)
            .key(format!("project-access-new-binding-{safe_project}"))
    });

    let mut content = col()
        .key(format!("project-access-content-{safe_project}"))
        .w_full()
        .gap(20.0)
        .child(settings_page_header(
            "Access",
            Some("Project role bindings and standing supervisor grants."),
            new_btn,
            theme,
        ));

    if creating_binding {
        content = content.child(binding_create_panel(state, Some(project), theme));
    }

    if is_admin {
        content = content.child(bindings_card(state, Some(project), theme));
    }

    content = content.child(standing_grants_card(state, project, theme));

    col()
        .key(format!("project-access-page-{safe_project}"))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(project_settings_tabs(state, project, theme))
        .child(settings_page(
            &format!("project-access-scroll-{safe_project}"),
            1080.0,
            content,
            theme,
        ))
}

/// Renders `Route::ProjectBinding`.
pub fn project_binding_view(
    state: &AppState,
    project: &str,
    binding: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe_project = sanitize_key_segment(project);
    let safe_binding = sanitize_key_segment(binding);
    col()
        .key(format!(
            "project-binding-page-{safe_project}-{safe_binding}"
        ))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(project_settings_tabs(state, project, theme))
        .child(settings_page(
            &format!("project-binding-scroll-{safe_binding}"),
            920.0,
            binding_detail_page(state, Some(project), binding, theme),
            theme,
        ))
}

/// Renders `Route::InstanceAccess`.
pub fn instance_access_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    let is_admin = state.is_admin();
    let creating_binding = is_admin
        && state.entity_editor.creating
        && state.entity_editor.create_kind.as_deref() == Some("binding");

    let new_btn = (is_admin && !creating_binding).then(|| {
        Button::new("New role binding")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                s.entity_editor.start_create("binding", None, None);
            })
            .build(&theme.kit)
            .key("instance-access-new-binding")
    });

    let mut content = col()
        .key("instance-access-content")
        .w_full()
        .gap(20.0)
        .child(settings_page_header(
            "Access",
            Some("Instance role bindings and calls executed by supervisor turns."),
            new_btn,
            theme,
        ));

    if creating_binding {
        content = content.child(binding_create_panel(state, None, theme));
    }

    if is_admin {
        content = content.child(bindings_card(state, None, theme));
    }

    content = content.child(allowed_calls_card(state, theme));

    col()
        .key("instance-access-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(instance_settings_tabs(state, theme))
        .child(settings_page(
            "instance-access-scroll",
            1080.0,
            content,
            theme,
        ))
}

/// Renders `Route::InstanceBinding`.
pub fn instance_binding_view(
    state: &AppState,
    binding: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe_binding = sanitize_key_segment(binding);
    col()
        .key(format!("instance-binding-page-{safe_binding}"))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(instance_settings_tabs(state, theme))
        .child(settings_page(
            &format!("instance-binding-scroll-{safe_binding}"),
            920.0,
            binding_detail_page(state, None, binding, theme),
            theme,
        ))
}

// ---------------------------------------------------------------------------
// Role Binding Strict JSON Codec & State Helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedBindingDraft {
    pub name: String,
    pub member: Option<u64>,
    pub member_raw: String,
    pub scope: PermissionScope,
    pub role: String,
}

fn scope_from_value(value: &Value, default_project: Option<&str>) -> PermissionScope {
    if let Some(scope_obj) = value.get("scope").and_then(Value::as_object) {
        match scope_obj.get("_tag").and_then(Value::as_str) {
            Some("Instance") => return PermissionScope::Instance,
            Some("Project") => {
                if let Some(proj) = scope_obj.get("project").and_then(Value::as_str)
                    && !proj.trim().is_empty()
                {
                    return PermissionScope::Project {
                        project: proj.to_owned(),
                    };
                }
            }
            _ => {}
        }
    }
    match default_project {
        Some(proj) => PermissionScope::Project {
            project: proj.to_owned(),
        },
        None => PermissionScope::Instance,
    }
}

fn resolve_member_id(state: &AppState) -> (Option<u64>, String) {
    if let Some(edit) = state.entity_editor.form_inputs.get(MEMBER_ID_INPUT_KEY) {
        let trimmed = edit.text.trim();
        let parsed = trimmed.parse::<u64>().ok().filter(|id| *id > 0);
        return (parsed, trimmed.to_owned());
    }
    if let Some(id) = state
        .entity_editor
        .form_value
        .get("member")
        .and_then(Value::as_u64)
        .filter(|id| *id > 0)
    {
        return (Some(id), id.to_string());
    }
    if state.entity_editor.creating
        && let Some(prefill_login) = state.entity_editor.create_member_prefill.as_deref()
        && let Some(member) = state
            .members_ui
            .members
            .iter()
            .find(|m| m.login.eq_ignore_ascii_case(prefill_login))
    {
        return (Some(member.id), member.id.to_string());
    }
    (None, String::new())
}

pub(crate) fn resolve_binding_draft(
    state: &AppState,
    identifier: &str,
    default_project: Option<&str>,
) -> ResolvedBindingDraft {
    let effective_default = state
        .entity_editor
        .create_project_scope
        .as_deref()
        .or(default_project);
    let scope = scope_from_value(&state.entity_editor.form_value, effective_default);
    let (member, member_raw) = resolve_member_id(state);
    let stored_role = state
        .entity_editor
        .form_value
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("");
    let role = normalize_role_for_scope(stored_role, &scope);
    ResolvedBindingDraft {
        name: identifier.to_owned(),
        member,
        member_raw,
        scope,
        role,
    }
}

/// Ensures role stays valid when switching scope: `"admin"` for `Instance`, and
/// `"viewer" | "operator" | "maintainer"` for `Project` (defaulting to `"viewer"`).
pub(crate) fn normalize_role_for_scope(role: &str, scope: &PermissionScope) -> String {
    match scope {
        PermissionScope::Instance => "admin".to_owned(),
        PermissionScope::Project { .. } => match role {
            "viewer" | "operator" | "maintainer" => role.to_owned(),
            _ => "viewer".to_owned(),
        },
    }
}

/// Builds a strict `RoleBinding` wire JSON object (`{ name, member, role, scope }`,
/// `onExcessProperty: "error"`).
pub(crate) fn serialize_binding_value(
    state: &AppState,
    identifier: &str,
    default_project: Option<&str>,
) -> Value {
    let draft = resolve_binding_draft(state, identifier, default_project);
    let mut obj = Map::new();
    obj.insert("name".to_owned(), Value::String(draft.name));
    if let Some(member_id) = draft.member {
        obj.insert("member".to_owned(), Value::from(member_id));
    } else if !draft.member_raw.is_empty() {
        obj.insert("member".to_owned(), Value::String(draft.member_raw));
    }
    obj.insert("role".to_owned(), Value::String(draft.role));
    let scope_val = match draft.scope {
        PermissionScope::Instance => json!({ "_tag": "Instance" }),
        PermissionScope::Project { project } => {
            json!({ "_tag": "Project", "project": project })
        }
    };
    obj.insert("scope".to_owned(), scope_val);
    Value::Object(obj)
}

fn write_binding_draft(
    state: &mut AppState,
    identifier: &str,
    member: Option<u64>,
    scope: PermissionScope,
    role: String,
) {
    let mut obj = Map::new();
    obj.insert("name".to_owned(), Value::String(identifier.to_owned()));
    if let Some(id) = member {
        obj.insert("member".to_owned(), Value::from(id));
    }
    obj.insert("role".to_owned(), Value::String(role));
    let scope_val = match scope {
        PermissionScope::Instance => json!({ "_tag": "Instance" }),
        PermissionScope::Project { project } => json!({ "_tag": "Project", "project": project }),
    };
    obj.insert("scope".to_owned(), scope_val);
    state.entity_editor.form_value = Value::Object(obj);
    state.entity_editor.dirty = true;
}

fn role_label(role: &str) -> &'static str {
    match role {
        "admin" => "Admin",
        "viewer" => "Viewer",
        "operator" => "Operator",
        "maintainer" => "Maintainer",
        _ => "Member",
    }
}

fn role_tone(role: &str, theme: &UsineTheme) -> Color {
    match role {
        "admin" => theme.colors.run_succeeded,
        "maintainer" => theme.colors.mauve,
        "operator" => theme.colors.run_active,
        "viewer" => theme.colors.subtext1,
        _ => theme.colors.subtext0,
    }
}

fn resolve_member_login(state: &AppState, member_id: u64) -> (String, bool) {
    if let Some(member) = state.members_ui.members.iter().find(|m| m.id == member_id) {
        (member.login.clone(), true)
    } else {
        (format!("ID {member_id}"), false)
    }
}

fn project_display_name(state: &AppState, project_id: &str) -> String {
    state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project_id))
        .map(|p| p.name.clone())
        .unwrap_or_else(|| project_id.to_owned())
}

// ---------------------------------------------------------------------------
// Role Bindings List Card
// ---------------------------------------------------------------------------

fn bindings_card(state: &AppState, project: Option<&str>, theme: &UsineTheme) -> El {
    let bindings: Vec<&RoleBindingView> = state
        .configuration
        .as_ref()
        .map(|cfg| {
            cfg.bindings
                .iter()
                .filter(|b| match (&b.scope, project) {
                    (PermissionScope::Instance, None) => true,
                    (PermissionScope::Project { project: p }, Some(wanted)) => p == wanted,
                    _ => false,
                })
                .collect()
        })
        .unwrap_or_default();

    let count_pill = status_pill(
        &if bindings.len() == 1 {
            "1 binding".to_owned()
        } else {
            format!("{} bindings", bindings.len())
        },
        theme.colors.subtext1,
        theme,
    );

    let description = match project {
        Some(_) => "Grants members viewer, operator, or maintainer access on this project.",
        None => "Grants members administrator access across the entire instance.",
    };

    let body = if bindings.is_empty() {
        empty_state(
            &icons::SHIELD,
            "No role bindings",
            "Create a role binding to grant an enrolled member access in this scope.",
            None,
            theme,
        )
    } else {
        let mut table = col()
            .key("access-bindings-table")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        col().grow(2.0).shrink().min_w(0.0).child(
                            text("Binding")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.5).shrink().min_w(0.0).child(
                            text("Member")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(120.0).shrink_by(0.0).justify_end().child(
                            text("Role")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    ),
            );

        for (idx, binding) in bindings.iter().enumerate() {
            let (member_text, enrolled) = resolve_member_login(state, binding.member);
            let target_route = match project {
                Some(p) => Route::ProjectBinding {
                    project: p.to_owned(),
                    binding: binding.name.clone(),
                },
                None => Route::InstanceBinding {
                    binding: binding.name.clone(),
                },
            };
            let safe_name = sanitize_key_segment(&binding.name);
            let mut tr = row()
                .key(format!("access-binding-row-{safe_name}"))
                .role("button")
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(12.0)
                .center_y()
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(theme.colors.surface0.alpha(0.45))
                .on_press(move |s: &mut AppState| s.request_navigate(target_route.clone()))
                .child(
                    col().grow(2.0).shrink().min_w(0.0).child(
                        text(binding.name.clone())
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text)
                            .truncate(),
                    ),
                )
                .child(
                    col().grow(1.5).shrink().min_w(0.0).child(
                        text(if enrolled {
                            format!("@{member_text}")
                        } else {
                            member_text
                        })
                        .font(theme.mono_sm())
                        .color(if enrolled {
                            theme.colors.text
                        } else {
                            theme.colors.subtext0
                        })
                        .truncate(),
                    ),
                )
                .child(
                    row()
                        .w(120.0)
                        .shrink_by(0.0)
                        .gap(6.0)
                        .center_y()
                        .justify_end()
                        .child(status_pill(
                            role_label(&binding.role),
                            role_tone(&binding.role, theme),
                            theme,
                        ))
                        .child(icon(&icons::CHEVRON_RIGHT, 13.0).color(theme.colors.overlay0)),
                );
            if idx > 0 {
                tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
            }
            table = table.child(tr);
        }
        table
    };

    settings_card(
        "Role bindings",
        Some(description),
        Some(count_pill),
        body,
        theme,
    )
}

// ---------------------------------------------------------------------------
// Standing Grants Card (Project Access)
// ---------------------------------------------------------------------------

fn standing_grants_card(state: &AppState, project: &str, theme: &UsineTheme) -> El {
    let ui = &state.access_ui;
    let grants: Vec<&StandingGrantView> =
        ui.grants.iter().filter(|g| g.project == project).collect();

    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .disabled(ui.grants_loading)
        .on_press(|s: &mut AppState| {
            s.access_ui.grants_loading = true;
            s.access_ui.grants_error = None;
            s.send(AppCommand::LoadSupervisorGrants);
        })
        .build(&theme.kit)
        .key("access-grants-refresh");

    let body = if ui.grants_loading && grants.is_empty() {
        loading_skeleton_panel(
            "Loading standing grants…",
            "Fetching project supervisor standing permissions.",
            3,
            theme,
        )
    } else if let Some(err) = &ui.grants_error {
        Callout::danger()
            .role("alert")
            .title("Could not load standing grants")
            .description(err.clone())
            .build(&theme.kit)
            .key("access-grants-error")
    } else if grants.is_empty() {
        empty_state(
            &icons::SHIELD,
            "No standing grants",
            "Choose Allow always on a permission request in a conversation to let supervisor turns run that operation in this project without asking again.",
            None,
            theme,
        )
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(760.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        col().grow(2.2).shrink().min_w(180.0).child(
                            text("Operation")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.0).shrink().min_w(96.0).child(
                            text("Allowed by")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(105.0).shrink_by(0.0).child(
                            text("Created")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(105.0).shrink_by(0.0).child(
                            text("Last used")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(row().w(220.0).shrink_by(0.0)),
            );

        for (idx, grant) in grants.iter().enumerate() {
            let safe_id = sanitize_key_segment(&grant.id);
            let confirming = ui.confirm_revoke_grant.as_deref() == Some(grant.id.as_str());
            let busy = ui.revoking_grants.contains(&grant.id);

            let mut op_col = col()
                .grow(2.2)
                .shrink()
                .min_w(180.0)
                .gap(3.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .flex_wrap()
                        .child(
                            text(grant.summary.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .wrap(),
                        )
                        .children((!grant.applies).then(|| {
                            status_pill("Inactive", theme.colors.warning, theme).help(format!(
                                "{} lacks the access that this operation needs",
                                grant.member.login
                            ))
                        })),
                )
                .child(
                    text(grant.operation.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0)
                        .truncate()
                        .help(grant.operation.clone()),
                );

            if !grant.applies {
                op_col = op_col.child(
                    text(format!(
                        "{} lacks the access that this operation needs",
                        grant.member.login
                    ))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.warning)
                    .wrap(),
                );
            }

            let action_slot = if grant.revocable {
                let arm_id = grant.id.clone();
                let confirm_id = grant.id.clone();
                two_step_danger_button(
                    &format!("grant-revoke-{safe_id}"),
                    "Revoke",
                    "Confirm revoke",
                    "Keep",
                    confirming,
                    busy,
                    move |s: &mut AppState| {
                        s.access_ui.confirm_revoke_grant = Some(arm_id.clone());
                    },
                    move |s: &mut AppState| {
                        s.access_ui.revoking_grants.insert(confirm_id.clone());
                        s.send(AppCommand::RevokeStandingGrant {
                            grant_id: confirm_id.clone(),
                        });
                    },
                    |s: &mut AppState| {
                        s.access_ui.confirm_revoke_grant = None;
                    },
                    theme,
                )
            } else {
                row()
            };

            let last_used_el = match &grant.last_used_at {
                Some(iso) => text(day_time_label(iso))
                    .font(theme.tabular_xs())
                    .color(theme.colors.subtext1)
                    .help(full_time_label(iso)),
                None => text("Never")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            };

            let mut tr = row()
                .key(format!("access-grant-row-{safe_id}"))
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(12.0)
                .center_y()
                .child(op_col)
                .child(
                    col().grow(1.0).shrink().min_w(96.0).child(
                        text(grant.member.login.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.text)
                            .truncate(),
                    ),
                )
                .child(
                    row().w(105.0).shrink_by(0.0).child(
                        text(day_time_label(&grant.created_at))
                            .font(theme.tabular_xs())
                            .color(theme.colors.subtext1)
                            .help(full_time_label(&grant.created_at)),
                    ),
                )
                .child(row().w(105.0).shrink_by(0.0).child(last_used_el))
                .child(
                    row()
                        .w(220.0)
                        .shrink_by(0.0)
                        .justify_end()
                        .child(action_slot),
                );

            if idx > 0 {
                tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(tr);
        }
        col()
            .key("access-grants-table")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner))
    };

    settings_card(
        "Standing grants",
        Some("Operations supervisor turns can run in this project without asking."),
        Some(refresh_btn),
        body,
        theme,
    )
}

// ---------------------------------------------------------------------------
// Allowed Calls Card (Instance Access)
// ---------------------------------------------------------------------------

fn allowance_timestamp(allowance: &RequestAllowanceView) -> &str {
    match allowance {
        RequestAllowanceView::AllowedOnce { at, .. }
        | RequestAllowanceView::AllowedAlways { at, .. }
        | RequestAllowanceView::CoveredByGrant { at, .. } => at.as_str(),
        RequestAllowanceView::Unknown(_) => "",
    }
}

fn call_outcome_pill(state: &RequestStateView, theme: &UsineTheme) -> El {
    let label = match state {
        RequestStateView::Interrupted { .. } => "Interrupted",
        _ => outcome_label(state).unwrap_or("Unknown"),
    };
    let tone = match state {
        RequestStateView::Allowed { .. } => theme.colors.run_active,
        RequestStateView::Ran { .. } => theme.colors.run_succeeded,
        RequestStateView::Failed { .. } => theme.colors.run_failed,
        RequestStateView::Interrupted { .. } => theme.colors.warning,
        _ => theme.colors.subtext0,
    };
    status_pill(label, tone, theme)
}

fn allowed_calls_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.access_ui;
    let calls: Vec<(&PermissionRequestView, RequestStateView)> = ui
        .actions
        .iter()
        .filter_map(|req| {
            let parsed = req.parsed_state();
            if matches!(
                parsed,
                RequestStateView::Waiting | RequestStateView::Denied { .. }
            ) {
                None
            } else {
                Some((req, parsed))
            }
        })
        .collect();

    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .disabled(ui.actions_loading)
        .on_press(|s: &mut AppState| {
            s.access_ui.actions_loading = true;
            s.access_ui.actions_error = None;
            s.send(AppCommand::LoadSupervisorActions);
        })
        .build(&theme.kit)
        .key("access-calls-refresh");

    let body = if ui.actions_loading && calls.is_empty() {
        loading_skeleton_panel(
            "Loading allowed calls…",
            "Fetching supervisor operations executed after approval.",
            3,
            theme,
        )
    } else if let Some(err) = &ui.actions_error {
        Callout::danger()
            .role("alert")
            .title("Could not load allowed calls")
            .description(err.clone())
            .build(&theme.kit)
            .key("access-calls-error")
    } else if calls.is_empty() {
        empty_state(
            &icons::CONVERSATIONS,
            "No allowed calls",
            "Supervisor calls that ran after a member allowed them or under a standing grant will appear here.",
            None,
            theme,
        )
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(660.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        col().grow(2.2).shrink().min_w(180.0).child(
                            text("Call")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(0.9).shrink().min_w(84.0).child(
                            text("Project")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.5).shrink().min_w(130.0).child(
                            text("Allowed")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.2).shrink().min_w(108.0).child(
                            text("Outcome")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(row().w(78.0).shrink_by(0.0)),
            );

        for (idx, (call, parsed_state)) in calls.iter().enumerate() {
            let safe_id = sanitize_key_segment(&call.id);
            let project_label = call
                .project
                .as_deref()
                .map(|p| project_display_name(state, p))
                .unwrap_or_else(|| "Instance".to_owned());

            let allowed_col = if let Some(allowance) = parsed_state.allowance() {
                let label = allowance_label(
                    allowance,
                    call.project.as_deref().map(|_| project_label.as_str()),
                );
                let at = allowance_timestamp(allowance);
                let mut c = col().grow(1.5).shrink().min_w(130.0).gap(2.0).child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .wrap(),
                );
                if !at.is_empty() {
                    c = c.child(
                        text(day_time_label(at))
                            .font(theme.tabular_xs())
                            .color(theme.colors.subtext0)
                            .help(full_time_label(at)),
                    );
                }
                c
            } else {
                col().grow(1.5).shrink().min_w(130.0)
            };

            let mut outcome_col = col()
                .grow(1.2)
                .shrink()
                .min_w(108.0)
                .gap(4.0)
                .items_start()
                .child(call_outcome_pill(parsed_state, theme));

            if let RequestStateView::Failed { error, .. } = parsed_state
                && !error.trim().is_empty()
            {
                outcome_col = outcome_col.child(
                    text(error.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.run_failed)
                        .truncate()
                        .help(error.clone()),
                );
            }

            let conv_id = call.conversation.clone();
            let open_btn = Button::new("Open")
                .icon(&icons::ARROW_UP_RIGHT)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.request_navigate(Route::Conversations);
                    s.open_conversation_thread(conv_id.clone(), false);
                })
                .build(&theme.kit)
                .key(format!("access-call-open-{safe_id}"));

            let mut tr = row()
                .key(format!("access-call-row-{safe_id}"))
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(12.0)
                .center_y()
                .child(
                    col()
                        .grow(2.2)
                        .shrink()
                        .min_w(180.0)
                        .gap(2.0)
                        .child(
                            text(call.summary.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .wrap(),
                        )
                        .child(
                            text(call.target.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.subtext0)
                                .truncate(),
                        ),
                )
                .child(
                    col().grow(0.9).shrink().min_w(84.0).child(
                        text(project_label)
                            .font(theme.kit.ty.small)
                            .color(if call.project.is_some() {
                                theme.colors.text
                            } else {
                                theme.colors.subtext0
                            })
                            .truncate(),
                    ),
                )
                .child(allowed_col)
                .child(outcome_col)
                .child(row().w(78.0).shrink_by(0.0).justify_end().child(open_btn));

            if idx > 0 {
                tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(tr);
        }
        col()
            .key("access-calls-table")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner))
    };

    settings_card(
        "Allowed calls",
        Some("Supervisor calls executed after approval or under a standing grant, latest first."),
        Some(refresh_btn),
        body,
        theme,
    )
}

// ---------------------------------------------------------------------------
// Binding Detail & Create Editor
// ---------------------------------------------------------------------------

fn binding_create_panel(state: &AppState, project: Option<&str>, theme: &UsineTheme) -> El {
    let identifier = state.entity_editor.identifier.clone();
    let default_proj = project.map(ToOwned::to_owned);
    let save_proj = default_proj.clone();
    let save_id = identifier.clone();

    let form = binding_form_body(state, &identifier, project, theme);

    let mut wrapper = col().key("binding-create-wrapper").w_full().gap(10.0);
    if let Some(prefill) = &state.entity_editor.create_member_prefill {
        wrapper = wrapper.child(
            row()
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.mauve.alpha(0.10))
                .border(1.0, theme.colors.mauve.alpha(0.32))
                .child(icon(&icons::USER, 14.0).color(theme.colors.mauve))
                .child(
                    text(format!("Creating a role binding for @{prefill}."))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                ),
        );
    }

    wrapper.child(create_entity_panel(
        state,
        "binding",
        "New role binding",
        "Binding name",
        "e.g. ada-maintainer",
        "Unique name identifying this role binding in configuration.",
        form,
        move |s: &mut AppState| {
            let id = if save_id.is_empty() {
                s.entity_editor.identifier.clone()
            } else {
                save_id.clone()
            };
            let value = serialize_binding_value(s, &id, save_proj.as_deref());
            s.entity_editor.form_value = value.clone();
            dispatch_entity_save(s, "binding", &id, Some(value), None);
        },
        |s: &mut AppState| {
            s.entity_editor.reset();
        },
        theme,
    ))
}

fn binding_detail_page(
    state: &AppState,
    project: Option<&str>,
    binding: &str,
    theme: &UsineTheme,
) -> El {
    let is_admin = state.is_admin();
    let history_route = match project {
        Some(p) if is_admin || state.can("maintain", Some(p)) => Some(Route::ProjectHistory {
            project: p.to_owned(),
        }),
        None if is_admin => Some(Route::InstanceHistory),
        _ => None,
    };

    let cfg = EntityEditorConfig {
        title: binding.to_owned(),
        subtitle: Some("Role binding granting an enrolled member access to a scope.".to_owned()),
        file_path: Some(format!("binding:{binding}")),
        kind: "binding".to_owned(),
        identifier: binding.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route,
        references: Vec::new(),
        allow_text_toggle: true,
    };

    let save_binding = binding.to_owned();
    let save_project = project.map(ToOwned::to_owned);

    entity_editor_shell(
        state,
        &cfg,
        Some(binding_readonly_card(state, binding, project, theme)),
        binding_form_body(state, binding, project, theme),
        move |s: &mut AppState| {
            let value = serialize_binding_value(s, &save_binding, save_project.as_deref());
            s.entity_editor.form_value = value.clone();
            dispatch_entity_save(s, "binding", &save_binding, Some(value), None);
        },
        theme,
    )
}

fn binding_readonly_card(
    state: &AppState,
    binding: &str,
    default_project: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let draft = resolve_binding_draft(state, binding, default_project);
    let member_display = draft
        .member
        .map(|id| {
            let (label, enrolled) = resolve_member_login(state, id);
            if enrolled { format!("@{label}") } else { label }
        })
        .unwrap_or_else(|| "Unset".to_owned());
    let scope_display = match &draft.scope {
        PermissionScope::Instance => "Instance".to_owned(),
        PermissionScope::Project { project } => project_display_name(state, project),
    };

    settings_card(
        "Role binding",
        Some("Read-only summary (instance administrator access is required to modify bindings)."),
        None,
        col()
            .w_full()
            .gap(2.0)
            .child(fact_row(
                "Name",
                text(draft.name)
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Member",
                text(member_display)
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Scope",
                text(scope_display)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Role",
                status_pill(
                    role_label(&draft.role),
                    role_tone(&draft.role, theme),
                    theme,
                ),
                theme,
            )),
        theme,
    )
}

fn binding_form_body(
    state: &AppState,
    identifier: &str,
    default_project: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let disabled = state.entity_editor.saving || !state.is_admin();
    let draft = resolve_binding_draft(state, identifier, default_project);

    // 1. Read-only Name field
    let name_display = row()
        .w_full()
        .px(10.0)
        .py(8.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.surface0.alpha(0.35))
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(draft.name.clone())
                .font(theme.mono_md())
                .color(theme.colors.subtext1),
        );

    // 2. Member selector: enrolled member pills + numeric ID fallback
    let mut member_section = col().w_full().gap(10.0);
    if !state.members_ui.members.is_empty() {
        let mut pills = row().w_full().gap(6.0).flex_wrap().center_y();
        for member in &state.members_ui.members {
            let selected = draft.member == Some(member.id);
            let m_id = member.id;
            let b_name = draft.name.clone();
            let b_scope = draft.scope.clone();
            let b_role = draft.role.clone();
            let mut pill = row()
                .key(format!("binding-member-choice-{}", member.id))
                .role("radio")
                .label(member.login.clone())
                .h(28.0)
                .px(10.0)
                .gap(6.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(if selected {
                    theme.colors.mauve.alpha(0.16)
                } else {
                    theme.colors.surface0.alpha(0.45)
                })
                .border(
                    1.0,
                    if selected {
                        theme.colors.mauve.alpha(0.55)
                    } else {
                        theme.colors.border_subtle
                    },
                )
                .child(
                    text(format!("@{}", member.login))
                        .font(if selected {
                            theme.kit.ty.small_medium
                        } else {
                            theme.kit.ty.small
                        })
                        .color(if selected {
                            theme.colors.mauve
                        } else {
                            theme.colors.text
                        }),
                )
                .child(
                    text(format!("#{}", member.id))
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0),
                );
            if disabled {
                pill = pill.opacity(0.5);
            } else {
                pill = pill
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.surface0)
                    .on_press(move |s: &mut AppState| {
                        s.entity_editor.form_inputs.remove(MEMBER_ID_INPUT_KEY);
                        write_binding_draft(
                            s,
                            &b_name,
                            Some(m_id),
                            b_scope.clone(),
                            b_role.clone(),
                        );
                    });
            }
            pills = pills.child(pill);
        }
        member_section = member_section.child(pills);
    } else if state.members_ui.loading {
        member_section = member_section.child(
            text("Loading enrolled members…")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        member_section = member_section.child(
            row()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(
                    text("No enrolled members loaded. You can enter a GitHub user ID below or enroll members first.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(
                    Button::new("Open Members")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.request_navigate(Route::Members))
                        .build(&theme.kit)
                        .key("binding-open-members"),
                ),
        );
    }

    let member_edit = state
        .entity_editor
        .form_inputs
        .get(MEMBER_ID_INPUT_KEY)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(draft.member_raw.clone()));
    let seed_member = draft.member_raw.clone();
    let member_input = TextInput::new(&member_edit)
        .placeholder("GitHub numeric user ID")
        .width(None)
        .invalid(field_problem(state, "member").is_some())
        .read_only(disabled)
        .on_edit(move |s: &mut AppState| {
            s.entity_editor
                .form_inputs
                .entry(MEMBER_ID_INPUT_KEY.to_owned())
                .or_insert_with(|| TextEdit::new(seed_member.clone()))
        })
        .on_change(|s: &mut AppState, _| {
            s.entity_editor.dirty = true;
        })
        .build(&theme.kit)
        .key("binding-member-id-input");

    member_section = member_section.child(member_input);

    // 3. Scope selector: Instance + each project in configuration
    let mut scope_options: Vec<(String, String)> =
        vec![("instance".to_owned(), "Instance".to_owned())];
    if let Some(cfg) = &state.configuration {
        for proj in &cfg.projects {
            scope_options.push((format!("project:{}", proj.id), proj.name.clone()));
        }
    }
    let selected_scope_key = match &draft.scope {
        PermissionScope::Instance => "instance".to_owned(),
        PermissionScope::Project { project } => {
            let key = format!("project:{project}");
            if !scope_options.iter().any(|(k, _)| k == &key) {
                scope_options.push((key.clone(), project.clone()));
            }
            key
        }
    };

    let scope_name = draft.name.clone();
    let scope_member = draft.member;
    let scope_cur_role = draft.role.clone();
    let scope_pills = choice_pills(
        "binding-scope",
        &scope_options,
        &selected_scope_key,
        disabled,
        move |s: &mut AppState, next_key: String| {
            let next_scope = if next_key == "instance" {
                PermissionScope::Instance
            } else {
                let proj_id = next_key
                    .strip_prefix("project:")
                    .unwrap_or(&next_key)
                    .to_owned();
                PermissionScope::Project { project: proj_id }
            };
            let next_role = normalize_role_for_scope(&scope_cur_role, &next_scope);
            write_binding_draft(s, &scope_name, scope_member, next_scope, next_role);
        },
        theme,
    );

    // 4. Role selector: ["admin"] when Instance, else ["viewer", "operator", "maintainer"]
    let role_options: Vec<(String, String)> = match &draft.scope {
        PermissionScope::Instance => vec![("admin".to_owned(), "Admin".to_owned())],
        PermissionScope::Project { .. } => vec![
            ("viewer".to_owned(), "Viewer".to_owned()),
            ("operator".to_owned(), "Operator".to_owned()),
            ("maintainer".to_owned(), "Maintainer".to_owned()),
        ],
    };
    let role_name = draft.name.clone();
    let role_member = draft.member;
    let role_scope = draft.scope.clone();
    let role_pills = choice_pills(
        "binding-role",
        &role_options,
        &draft.role,
        disabled,
        move |s: &mut AppState, next_role: String| {
            write_binding_draft(s, &role_name, role_member, role_scope.clone(), next_role);
        },
        theme,
    );

    let body = col()
        .key("binding-form-fields")
        .w_full()
        .gap(14.0)
        .child(field_block(
            "Name",
            Some("Binding name is set when creating the entity."),
            field_problem(state, "name"),
            name_display,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Member",
            Some("Select an enrolled member or enter their GitHub numeric user ID."),
            field_problem(state, "member"),
            member_section,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Scope",
            Some("Instance scope grants admin access; project scope grants access to one project."),
            field_problem(state, "scope"),
            scope_pills,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Role",
            Some("Switching scope automatically adjusts the allowed role set."),
            field_problem(state, "role"),
            role_pills,
            theme,
        ));

    settings_card(
        "Role binding",
        Some("Link one enrolled GitHub member to an instance or project role."),
        None,
        body,
        theme,
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigProjectView, ConfigurationEntityKey, ConfigurationEntityView, ConfigurationView,
        MemberView, PermissionRequestView, PermissionScope, RequestActorView, RoleBindingView,
        StandingGrantView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{
        instance_access_view, instance_binding_view, normalize_role_for_scope, project_access_view,
        serialize_binding_value,
    };
    use crate::state::{AppState, Route};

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

    fn make_access_state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-access-test"), Some(tx));
        state.configuration = Some(ConfigurationView {
            projects: vec![
                ConfigProjectView {
                    id: "core".to_owned(),
                    name: "Core".to_owned(),
                    ..ConfigProjectView::default()
                },
                ConfigProjectView {
                    id: "docs".to_owned(),
                    name: "Docs".to_owned(),
                    ..ConfigProjectView::default()
                },
            ],
            bindings: vec![
                RoleBindingView {
                    name: "ada-admin".to_owned(),
                    member: 7,
                    role: "admin".to_owned(),
                    scope: PermissionScope::Instance,
                },
                RoleBindingView {
                    name: "grace-core".to_owned(),
                    member: 42,
                    role: "maintainer".to_owned(),
                    scope: PermissionScope::Project {
                        project: "core".to_owned(),
                    },
                },
            ],
            ..ConfigurationView::default()
        });
        state.members_ui.members = vec![
            MemberView {
                id: 7,
                login: "ada".to_owned(),
                added_at: 1_700_000_000_000,
                added_by: "local".to_owned(),
                personal_identity: None,
            },
            MemberView {
                id: 42,
                login: "grace".to_owned(),
                added_at: 1_700_000_000_000,
                added_by: "ada".to_owned(),
                personal_identity: None,
            },
        ];
        state.access_ui.grants = vec![
            StandingGrantView {
                id: "grant-1".to_owned(),
                operation: "operator.retry".to_owned(),
                summary: "Retry failed runs".to_owned(),
                project: "core".to_owned(),
                member: RequestActorView {
                    id: "7".to_owned(),
                    login: "ada".to_owned(),
                },
                request: "req-1".to_owned(),
                created_at: "2026-12-10T10:00:00Z".to_owned(),
                last_used_at: None,
                revoked: None,
                applies: false,
                revocable: true,
            },
            StandingGrantView {
                id: "grant-other".to_owned(),
                operation: "operator.approve".to_owned(),
                summary: "Approve docs runs".to_owned(),
                project: "docs".to_owned(),
                member: RequestActorView {
                    id: "42".to_owned(),
                    login: "grace".to_owned(),
                },
                request: "req-2".to_owned(),
                created_at: "2026-12-10T11:00:00Z".to_owned(),
                last_used_at: None,
                revoked: None,
                applies: true,
                revocable: true,
            },
        ];
        state.access_ui.actions = vec![PermissionRequestView {
            id: "act-1".to_owned(),
            conversation: "conv-99".to_owned(),
            turn: "turn-1".to_owned(),
            tool_call: Some("tc-1".to_owned()),
            operation: "operator.retry".to_owned(),
            summary: "Retry run #42".to_owned(),
            arguments: json!({}),
            target: "run:42".to_owned(),
            project: Some("core".to_owned()),
            permission: "operate".to_owned(),
            grantable: true,
            requested_at: "2026-12-10T10:00:00Z".to_owned(),
            state: json!({
                "_tag": "Failed",
                "allowance": {
                    "_tag": "AllowedOnce",
                    "by": { "id": 7, "login": "ada" },
                    "at": "2026-12-10T10:01:00Z"
                },
                "endedAt": "2026-12-10T10:01:05Z",
                "error": "Conflict on run"
            }),
            reported_in: None,
            answerable: false,
        }];
        (state, rx)
    }

    #[test]
    fn binding_serialization_enforces_scope_role_invariants_and_strict_keys() {
        assert_eq!(
            normalize_role_for_scope("viewer", &PermissionScope::Instance),
            "admin"
        );
        assert_eq!(
            normalize_role_for_scope(
                "admin",
                &PermissionScope::Project {
                    project: "core".to_owned()
                }
            ),
            "viewer"
        );
        assert_eq!(
            normalize_role_for_scope(
                "maintainer",
                &PermissionScope::Project {
                    project: "core".to_owned()
                }
            ),
            "maintainer"
        );

        let (mut state, _rx) = make_access_state();
        state.entity_editor.start_create(
            "binding",
            Some("core".to_owned()),
            Some("grace".to_owned()),
        );
        let proj_json = serialize_binding_value(&state, "grace-core", Some("core"));
        assert_eq!(
            proj_json,
            json!({
                "name": "grace-core",
                "member": 42,
                "role": "viewer",
                "scope": { "_tag": "Project", "project": "core" }
            })
        );

        state
            .entity_editor
            .start_create("binding", None, Some("ada".to_owned()));
        let inst_json = serialize_binding_value(&state, "ada-admin", None);
        assert_eq!(
            inst_json,
            json!({
                "name": "ada-admin",
                "member": 7,
                "role": "admin",
                "scope": { "_tag": "Instance" }
            })
        );
    }

    #[test]
    fn project_access_renders_standing_grants_and_two_step_revokes() {
        let (mut state, mut rx) = make_access_state();
        state.route = Route::ProjectAccess {
            project: "core".to_owned(),
        };

        let view = |s: &AppState, _cx: &mut Cx<AppState>| -> El {
            let mut overlays = Vec::new();
            col()
                .w(1080.0)
                .h(900.0)
                .child(project_access_view(s, "core", &s.theme, &mut overlays))
        };

        let mut rt = Runtime::new(state, view, (1080.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("grace-core")));
        assert!(!texts.iter().any(|t| t.contains("ada-admin")));
        assert!(texts.iter().any(|t| t.contains("Retry failed runs")));
        assert!(texts.iter().any(|t| t.contains("Inactive")));
        assert!(!texts.iter().any(|t| t.contains("Approve docs runs")));

        rt.click("grant-revoke-grant-1-arm");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.access_ui.confirm_revoke_grant.as_deref(),
            Some("grant-1")
        );

        rt.click("grant-revoke-grant-1-confirm");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected RevokeStandingGrant") {
            AppCommand::RevokeStandingGrant { grant_id } => assert_eq!(grant_id, "grant-1"),
            _ => panic!("expected RevokeStandingGrant"),
        }
    }

    #[test]
    fn instance_access_allowed_calls_jump_to_conversation_and_binding_scope_switches_role() {
        let (mut state, mut rx) = make_access_state();
        state.route = Route::InstanceAccess;

        let access_host = |s: &AppState, _cx: &mut Cx<AppState>| -> El {
            let mut overlays = Vec::new();
            col()
                .w(1080.0)
                .h(900.0)
                .child(instance_access_view(s, &s.theme, &mut overlays))
        };

        let mut rt = Runtime::new(state, access_host, (1080.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("ada-admin")));
        assert!(texts.iter().any(|t| t.contains("Retry run #42")));
        assert!(texts.iter().any(|t| t.contains("Conflict on run")));

        rt.click("access-call-open-act-1");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.route, Route::Conversations);
        assert_eq!(
            rt.state.conversation_ui.selected_conversation_id.as_deref(),
            Some("conv-99")
        );
        // Drain emitted navigation + select commands.
        let mut saw_select = false;
        while let Ok(cmd) = rx.try_recv() {
            if matches!(cmd, AppCommand::SelectConversation(ref id) if id == "conv-99") {
                saw_select = true;
            }
        }
        assert!(saw_select, "expected SelectConversation(conv-99)");

        // Test binding detail editor switching from Instance -> Project adjusts role to viewer.
        let (mut bstate, mut brx) = make_access_state();
        bstate.route = Route::InstanceBinding {
            binding: "ada-admin".to_owned(),
        };
        let bval = json!({
            "name": "ada-admin",
            "member": 7,
            "role": "admin",
            "scope": { "_tag": "Instance" }
        });
        bstate.entity_editor.kind = "binding".to_owned();
        bstate.entity_editor.identifier = "ada-admin".to_owned();
        bstate.entity_editor.form_value = bval.clone();
        bstate.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("binding", "ada-admin"),
            value: bval,
            text: "name: ada-admin\n".to_owned(),
            number: 5,
            quarantine: None,
            can: None,
        });

        let binding_host = |s: &AppState, _cx: &mut Cx<AppState>| -> El {
            let mut overlays = Vec::new();
            col().w(960.0).h(900.0).child(instance_binding_view(
                s,
                "ada-admin",
                &s.theme,
                &mut overlays,
            ))
        };

        let mut brt = Runtime::new(bstate, binding_host, (960.0, 900.0), Env::new(true, 1.0));
        brt.frame(0.0);
        brt.settle_all();

        brt.click("binding-scope-project_core");
        brt.frame(1.0 / 60.0);
        assert_eq!(brt.state.entity_editor.form_value["role"], json!("viewer"));
        assert_eq!(
            brt.state.entity_editor.form_value["scope"],
            json!({ "_tag": "Project", "project": "core" })
        );

        brt.click("binding-role-operator");
        brt.frame(1.0 / 60.0);
        brt.click("entity-save-binding-ada-admin");
        brt.frame(1.0 / 60.0);

        match brx.try_recv().expect("expected SaveConfigurationEntity") {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "binding");
                assert_eq!(identifier, "ada-admin");
                assert_eq!(
                    replacement.value,
                    Some(json!({
                        "name": "ada-admin",
                        "member": 7,
                        "role": "operator",
                        "scope": { "_tag": "Project", "project": "core" }
                    }))
                );
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }

    #[test]
    fn non_admin_access_views_hide_bindings_and_keep_grants_and_calls() {
        let (mut state, _rx) = make_access_state();
        state.session_loaded = true;
        state.session_permissions = vec![usine_rune_core::api::types::PermissionGrant {
            permission: "read".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }];
        state.access_ui.grants[0].revocable = false;
        state.route = Route::ProjectAccess {
            project: "core".to_owned(),
        };

        let proj_host = |s: &AppState, _cx: &mut Cx<AppState>| -> El {
            let mut overlays = Vec::new();
            col()
                .w(1080.0)
                .h(900.0)
                .child(project_access_view(s, "core", &s.theme, &mut overlays))
        };

        let mut rt = Runtime::new(state, proj_host, (1080.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        assert!(rt.find("access-bindings-table").is_none());
        assert!(rt.find("project-access-new-binding-core").is_none());
        assert!(rt.find("access-grants-table").is_some());
        assert!(rt.find("grant-revoke-grant-1-arm").is_none());

        let (mut istate, _irx) = make_access_state();
        istate.session_loaded = true;
        istate.session_permissions.clear();
        istate.route = Route::InstanceAccess;

        let inst_host = |s: &AppState, _cx: &mut Cx<AppState>| -> El {
            let mut overlays = Vec::new();
            col()
                .w(1080.0)
                .h(900.0)
                .child(instance_access_view(s, &s.theme, &mut overlays))
        };

        let mut irt = Runtime::new(istate, inst_host, (1080.0, 900.0), Env::new(true, 1.0));
        irt.frame(0.0);
        irt.settle_all();

        assert!(irt.find("access-bindings-table").is_none());
        assert!(irt.find("access-calls-table").is_some());
    }
}
