//! Project and Instance Access views (`Route::ProjectAccess`, `Route::ProjectBinding`,
//! `Route::InstanceAccess`, `Route::InstanceBinding`): role bindings, standing grants,
//! allowed supervisor calls, and role binding detail/create editors.

mod editor;
mod grants;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, inset_header_corners};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    PageKind, set_optional, settings_card, settings_page, settings_page_header, status_pill,
};
use crate::ui::settings::tabs::{instance_settings_tabs, project_settings_tabs};
use editor::{binding_create_panel, binding_detail_page};
use grants::{allowed_calls_card, standing_grants_card};
use rune::{Color, Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use serde_json::Value;
use usine_rune_core::api::types::{PermissionScope, RoleBindingView};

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
            state,
            "Access",
            Some("Project role bindings and standing supervisor grants."),
            new_btn,
            theme,
        ))
        .child(project_settings_tabs(state, project, theme));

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
        .child(settings_page(
            &format!("project-access-scroll-{safe_project}"),
            PageKind::List,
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
        .child(settings_page(
            &format!("project-binding-scroll-{safe_binding}"),
            PageKind::Form,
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
            state,
            "Access",
            Some("Instance role bindings and calls executed by supervisor turns."),
            new_btn,
            theme,
        ))
        .child(instance_settings_tabs(state, theme));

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
        .child(settings_page(
            "instance-access-scroll",
            PageKind::List,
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
        .child(settings_page(
            &format!("instance-binding-scroll-{safe_binding}"),
            PageKind::Form,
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

pub(super) fn scope_value(base: &Value, scope: PermissionScope) -> Value {
    let Ok(Value::Object(fields)) = serde_json::to_value(scope) else {
        unreachable!("PermissionScope serializes as a tagged object");
    };
    let mut target = base.as_object().cloned().unwrap_or_default();
    target.remove("project");
    target.extend(fields);
    Value::Object(target)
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

pub(crate) fn serialize_binding_value(
    state: &AppState,
    identifier: &str,
    default_project: Option<&str>,
) -> Value {
    let draft = resolve_binding_draft(state, identifier, default_project);
    let member = draft
        .member
        .map(Value::from)
        .or_else(|| (!draft.member_raw.is_empty()).then_some(Value::String(draft.member_raw)));
    binding_value(
        &state.entity_editor.form_value,
        identifier,
        member,
        draft.scope,
        draft.role,
    )
}

fn binding_value(
    form: &Value,
    identifier: &str,
    member: Option<Value>,
    scope: PermissionScope,
    role: String,
) -> Value {
    let mut obj = form.as_object().cloned().unwrap_or_default();
    obj.insert("name".into(), Value::from(identifier));
    set_optional(&mut obj, "member", member);
    obj.insert("role".into(), Value::String(role));
    obj.insert("scope".into(), scope_value(&form["scope"], scope));
    Value::Object(obj)
}

fn write_binding_draft(
    state: &mut AppState,
    identifier: &str,
    member: Option<u64>,
    scope: PermissionScope,
    role: String,
) {
    state.entity_editor.form_value = binding_value(
        &state.entity_editor.form_value,
        identifier,
        member.map(Value::from),
        scope,
        role,
    );
    state.entity_editor.changed();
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
            .border_layout()
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .corners(inset_header_corners(theme.kit.radius.sm))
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

#[cfg(test)]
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
            "expires": 500,
            "scope": { "_tag": "Instance", "region": "eu" }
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
            json!({ "_tag": "Project", "project": "core", "region": "eu" })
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
                        "expires": 500,
                        "scope": { "_tag": "Project", "project": "core", "region": "eu" }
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
