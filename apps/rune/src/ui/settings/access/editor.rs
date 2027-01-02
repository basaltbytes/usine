use super::{
    MEMBER_ID_INPUT_KEY, normalize_role_for_scope, project_display_name, resolve_binding_draft,
    resolve_member_login, role_label, role_tone, serialize_binding_value, write_binding_draft,
};
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, EditorSlot, Route};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{SegmentedControl, compact_empty_state, surface_card};
use crate::ui::settings::editor::{
    EditorLayout, EntityEditorConfig, create_entity_panel, dispatch_entity_save,
    entity_editor_shell, fact_row, field_block, field_divider, field_problem, settings_card,
    status_pill,
};
use crate::ui::settings::tabs::{instance_settings_tabs, project_settings_tabs};
use rune::{El, TextEdit, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use usine_rune_core::api::types::PermissionScope;

// ---------------------------------------------------------------------------
// Binding Detail & Create Editor
// ---------------------------------------------------------------------------

pub(super) fn binding_create_panel(
    state: &AppState,
    project: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let identifier = state.entity_editor.identifier.clone();
    let default_proj = project.map(ToOwned::to_owned);
    let save_proj = default_proj.clone();

    let form = binding_form_body(state, &identifier, project, theme);

    let mut wrapper = col().key("binding-create-wrapper").w_full().gap(12.0);
    if let Some(prefill) = &state.entity_editor.create_member_prefill {
        wrapper = wrapper.child(
            row()
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.accent.alpha(0.10))
                .border(1.0, tone_border(theme.colors.accent))
                .child(icon(&icons::USER, 14.0).color(theme.colors.accent))
                .child(
                    text(format!("Creating a role binding for @{prefill}."))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                ),
        );
    }

    wrapper.child(create_entity_panel(
        state,
        EditorLayout::Embedded(vec![]),
        "binding",
        "New role binding",
        "Binding name",
        "e.g. ada-maintainer",
        "",
        form,
        move |s: &mut AppState| {
            let id = s.entity_editor.identifier.clone();
            let value = serialize_binding_value(s, &id, save_proj.as_deref());
            s.entity_editor.form_value = value.clone();
            dispatch_entity_save(s, value);
        },
        |s: &mut AppState, _| s.entity_editor.reset(),
        None,
        theme,
    ))
}

pub(super) fn binding_detail_page(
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
        slot: EditorSlot::Settings,
        title: binding.to_owned(),
        subtitle: None,
        file_path: Some(format!("binding:{binding}")),
        kind: "binding".to_owned(),
        identifier: binding.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route,
        references: Vec::new(),
        allow_text_toggle: true,
        hidden_draft_paths: Vec::new(),
    };

    let save_binding = binding.to_owned();
    let save_project = project.map(ToOwned::to_owned);

    entity_editor_shell(
        state,
        &cfg,
        EditorLayout::Page(vec![match project {
            Some(project) => project_settings_tabs(state, project, theme),
            None => instance_settings_tabs(state, theme),
        }]),
        Some(binding_readonly_card(state, binding, project, theme)),
        binding_form_body(state, binding, project, theme),
        move |s: &mut AppState| {
            let value = serialize_binding_value(s, &save_binding, save_project.as_deref());
            s.entity_editor.form_value = value.clone();
            dispatch_entity_save(s, value);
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
        None,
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
    let disabled = state.entity_editor.is_writing() || !state.is_admin();
    let draft = resolve_binding_draft(state, identifier, default_project);

    // 1. Read-only Name field
    let name_display = surface_card(row(), theme).w_full().px(8.0).py(8.0).child(
        text(draft.name.clone())
            .font(theme.mono_md())
            .color(theme.colors.text_secondary),
    );

    // 2. Member selector: enrolled member pills + numeric ID fallback
    let mut member_section = col().w_full().gap(12.0);
    if !state.members_ui.members.is_empty() {
        let members = &state.members_ui.members;
        let options = members
            .iter()
            .map(|member| (Some(member.id), format!("@{} #{}", member.login, member.id)));
        let (name, scope, role) = (draft.name.clone(), draft.scope.clone(), draft.role.clone());
        let picker = SegmentedControl::new("binding-member", "Member", options, draft.member)
            .disabled(disabled)
            .on_pick(move |s, member, _| {
                s.entity_editor.form_inputs.remove(MEMBER_ID_INPUT_KEY);
                write_binding_draft(s, &name, member, scope.clone(), role.clone());
            })
            .build(theme);
        member_section = member_section.child(picker);
    } else if state.members_ui.loading {
        member_section = member_section.child(
            text("Loading enrolled members…")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    } else {
        member_section = member_section.child(
            row()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(
                    compact_empty_state("No enrolled members loaded. Enter a GitHub user ID below or add members first.", theme),
                )
                .child(
                    Button::new("Open Members")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState, tx: &mut Tx| {
                            s.follow_link(ids::NAV_MEMBERS, tx);
                        })
                        .build(&theme.kit).opens_page(ids::NAV_MEMBERS)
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
            s.entity_editor.changed();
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
    let scope_pills =
        SegmentedControl::new("binding-scope", "Scope", scope_options, selected_scope_key)
            .disabled(disabled)
            .on_pick(move |s, next_key, _| {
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
            })
            .build(theme);

    // 4. Role selector: ["admin"] when Instance, else ["viewer", "operator", "maintainer"]
    let role_options = match &draft.scope {
        PermissionScope::Instance => vec![("admin", "Admin")],
        PermissionScope::Project { .. } => vec![
            ("viewer", "Viewer"),
            ("operator", "Operator"),
            ("maintainer", "Maintainer"),
        ],
    };
    let role_name = draft.name.clone();
    let role_member = draft.member;
    let role_scope = draft.scope.clone();
    let role_pills = SegmentedControl::new("binding-role", "Role", role_options, draft.role)
        .disabled(disabled)
        .on_pick(move |s, next_role, _| {
            let next_role = next_role.to_owned();
            write_binding_draft(s, &role_name, role_member, role_scope.clone(), next_role);
        })
        .build(theme);

    let body = col()
        .key("binding-form-fields")
        .w_full()
        .gap(12.0)
        .child(field_block(
            "Name",
            None,
            field_problem(state, "name"),
            name_display,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Member",
            Some("Member or GitHub ID"),
            field_problem(state, "member"),
            member_section,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Scope",
            None,
            field_problem(state, "scope"),
            scope_pills,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Role",
            None,
            field_problem(state, "role"),
            role_pills,
            theme,
        ));

    settings_card("Role binding", None, None, body, theme)
}
