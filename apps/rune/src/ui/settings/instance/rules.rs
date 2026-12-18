//! Supervisor event subscriptions in Instance Settings.

use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, TextArea, TextInput};
use serde_json::{Value, json};
use usine_rune_core::api::types::PermissionScope;
use usine_rune_core::flow::{field_value, with_field};

use crate::state::{AppState, CreateEntityStep, HistoryUiState, Route};
use crate::theme::UsineTheme;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EntityEditorConfig, choice_pills, create_entity_panel, dispatch_entity_save,
    entity_editor_shell, field_block, field_divider, field_problem, field_row, settings_card,
    settings_page, status_pill, toggle_switch,
};
use crate::ui::settings::tabs::instance_settings_tabs;

pub(super) fn rules_card(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let config = state.configuration.as_ref()?;
    let busy = state.entity_editor.dirty || state.entity_editor.saving;
    let can_create = state.is_admin()
        && state
            .session_can
            .as_ref()
            .is_none_or(|can| can.create_entity.rule.allowed);
    let create = can_create.then(|| {
        Button::new("New rule")
            .variant(ButtonVariant::Outline)
            .disabled(busy)
            .on_press(|s: &mut AppState| s.request_navigate(Route::NewInstanceRule))
            .build(&theme.kit)
            .key("new-supervisor-rule")
    });
    let mut body = col().w_full().gap(10.0).child(
        text(format!(
            "Event turns queued today (UTC) · {}",
            config.supervisor_event_turns_today
        ))
        .font(theme.kit.ty.ui_medium)
        .color(theme.colors.text),
    );
    for rule in &config.rules {
        let scope = match &rule.scope {
            PermissionScope::Instance => "Instance",
            PermissionScope::Project { project } => project,
        };
        let (status, tone) = if rule.paused {
            ("Paused", theme.colors.subtext0)
        } else if rule.active {
            ("Active", theme.colors.run_succeeded)
        } else {
            ("Inactive", theme.colors.warning)
        };
        let key = sanitize_key_segment(&rule.name);
        let mut line = row()
            .w_full()
            .gap(10.0)
            .center_y()
            .flex_wrap()
            .child(
                col()
                    .grow(1.0)
                    .min_w(180.0)
                    .gap(4.0)
                    .child(
                        text(rule.name.clone())
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text)
                            .wrap(),
                    )
                    .child(
                        text(format!("{scope} · {}", rule.stream))
                            .font(theme.mono_sm())
                            .color(theme.colors.subtext0)
                            .wrap(),
                    ),
            )
            .child(status_pill(status, tone, theme));
        if state.is_admin() {
            let history_id = rule.name.clone();
            let id = rule.name.clone();
            line = line
                .child(
                    Button::new("View history")
                        .variant(ButtonVariant::GhostMuted)
                        .disabled(busy)
                        .on_press(move |s: &mut AppState| {
                            s.history_ui = HistoryUiState {
                                kind_filter: Some("rule".to_owned()),
                                identifier_filter: TextEdit::new(history_id.clone()),
                                ..HistoryUiState::default()
                            };
                            s.request_navigate(Route::InstanceHistory);
                        })
                        .build(&theme.kit)
                        .key(format!("rule-history-{key}")),
                )
                .child(
                    Button::new("Edit")
                        .variant(ButtonVariant::Outline)
                        .disabled(busy)
                        .on_press(move |s: &mut AppState| {
                            s.request_navigate(Route::InstanceRule { rule: id.clone() });
                        })
                        .build(&theme.kit)
                        .key(format!("rule-edit-{key}")),
                );
        }
        body = body.child(field_divider(theme)).child(line);
    }
    let hint = if busy {
        "Save or discard your settings changes before opening a rule."
    } else {
        "New rules start paused. Clear Paused and save to start a rule with your current access."
    };
    Some(settings_card(
        "Supervisor rules",
        Some(hint),
        create,
        body,
        theme,
    ))
}

pub(crate) fn seed_rule(name: &str, draft: &mut Value) {
    if !draft.is_object() {
        *draft = json!({
            "paused": true,
            "scope": {"_tag": "Instance"},
            "trigger": {"on": "usine.need", "if": "kind == \"RunFailureNeed\""},
            "instruction": "Explain why the run failed and suggest a next step."
        });
    }
    draft["name"] = json!(name);
}

pub(crate) fn rule_view(state: &AppState, theme: &UsineTheme) -> El {
    col()
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(instance_settings_tabs(state, theme))
        .child(settings_page(
            "rule-editor-scroll",
            980.0,
            editor(state, theme),
            theme,
        ))
}

fn editor(state: &AppState, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let can_edit = ed
        .entity
        .as_ref()
        .and_then(|e| e.can.as_ref())
        .is_none_or(|can| can.replace_configuration_entity.allowed);
    let form = rule_form(state, ed.saving || !can_edit, theme);
    let mut page = col().w_full().gap(12.0);
    if !ed.creating || ed.create_step == CreateEntityStep::Form {
        page = page.child(
            row().child(
                Button::new("Back to instance settings")
                    .variant(ButtonVariant::GhostMuted)
                    .disabled(ed.saving)
                    .on_press(back)
                    .build(&theme.kit)
                    .key("rule-back"),
            ),
        );
    }
    if ed.creating {
        return page.child(create_entity_panel(
            state,
            "rule",
            "New supervisor rule",
            "Rule name",
            "review-failures",
            "Choose a unique name for this rule.",
            form,
            save,
            back,
            theme,
        ));
    }
    let cfg = EntityEditorConfig {
        title: format!("Supervisor rule · {}", ed.identifier),
        subtitle: None,
        file_path: None,
        kind: "rule".to_owned(),
        identifier: ed.identifier.clone(),
        can_edit,
        can_delete: false,
        direct_edit: true,
        history_route: None,
        references: Vec::new(),
        allow_text_toggle: true,
    };
    page.child(entity_editor_shell(state, &cfg, None, form, save, theme))
}

fn back(state: &mut AppState) {
    state.request_navigate(Route::InstanceSettings);
}

fn save(state: &mut AppState) {
    let id = state.entity_editor.identifier.clone();
    let value = state.entity_editor.form_value.clone();
    dispatch_entity_save(state, "rule", &id, Some(value), None);
}

fn rule_form(state: &AppState, disabled: bool, theme: &UsineTheme) -> El {
    let value = &state.entity_editor.form_value;
    let paused = value["paused"].as_bool().unwrap_or(true);
    let selected = value["scope"]["project"].as_str().unwrap_or_default();
    let mut scopes = vec![(String::new(), "Instance".to_owned())];
    if let Some(config) = &state.configuration {
        scopes.extend(
            config
                .projects
                .iter()
                .map(|p| (p.id.clone(), p.name.clone())),
        );
    }
    if !scopes.iter().any(|(id, _)| id == selected) {
        scopes.push((selected.to_owned(), selected.to_owned()));
    }
    let mut body = col()
        .w_full()
        .gap(14.0)
        .child(field_row(
            "Paused",
            None,
            toggle_switch(
                "rule-paused",
                paused,
                disabled,
                move |s| update(s, "paused", Some(json!(!paused))),
                theme,
            ),
            theme,
        ))
        .child(field_block(
            "Scope",
            None,
            field_problem(state, "scope"),
            choice_pills(
                "rule-scope",
                &scopes,
                selected,
                disabled,
                |s, project| {
                    let scope = if project.is_empty() {
                        json!({"_tag": "Instance"})
                    } else {
                        json!({"_tag": "Project", "project": project})
                    };
                    update(s, "scope", Some(scope));
                },
                theme,
            ),
            theme,
        ));
    for (path, label, hint) in [
        ("trigger.on", "Stream", None),
        ("trigger.if", "CEL condition", None),
        ("instruction", "Instruction", None),
        (
            "max_cycles",
            "Maximum turns per item",
            Some("Leave blank for the default of 3."),
        ),
        (
            "selector.repos",
            "Repository names",
            Some("Optional, separated by commas."),
        ),
        (
            "selector.tags",
            "Repository tags",
            Some("Optional, separated by commas."),
        ),
    ] {
        body = body.child(field_block(
            label,
            hint,
            field_problem(state, path),
            input(state, path, label, disabled, theme),
            theme,
        ));
    }
    settings_card("Event rule", None, None, body, theme)
}

fn update(state: &mut AppState, path: &str, value: Option<Value>) {
    let ed = &mut state.entity_editor;
    ed.form_value = with_field(&ed.form_value, path, value);
    if ed.form_value["selector"]
        .as_object()
        .is_some_and(|s| s.is_empty())
    {
        ed.form_value = with_field(&ed.form_value, "selector", None);
    }
    ed.dirty = true;
}

fn input(
    state: &AppState,
    path: &'static str,
    label: &str,
    disabled: bool,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let seed = match field_value(&ed.form_value, path) {
        Some(Value::Array(entries)) => entries
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(", "),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let edit = ed
        .form_inputs
        .get(path)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(seed.clone()));
    let invalid = field_problem(state, path).is_some();
    let on_change = move |s: &mut AppState, _: &mut rune::Tx| {
        let Some(input) = s.entity_editor.form_inputs.get(path) else {
            return;
        };
        let raw = &input.text;
        let next = match path {
            "selector.repos" | "selector.tags" => {
                let items: Vec<_> = raw
                    .split(',')
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .collect();
                (!items.is_empty()).then(|| json!(items))
            }
            "max_cycles" => super::serialize::parse_optional_int_value(raw),
            _ => Some(Value::String(raw.clone())),
        };
        update(s, path, next);
    };
    let control = if path == "instruction" {
        TextArea::new(&edit)
            .label(label)
            .width(None)
            .rows(4)
            .return_inserts_newline(true)
            .scroll_bar(true)
            .invalid(invalid)
            .read_only(disabled)
            .on_edit(move |s: &mut AppState| {
                s.entity_editor
                    .form_inputs
                    .entry(path.to_owned())
                    .or_insert_with(|| TextEdit::new(seed.clone()))
            })
            .on_change(on_change)
            .build(&theme.kit)
    } else {
        TextInput::new(&edit)
            .label(label)
            .width(None)
            .invalid(invalid)
            .read_only(disabled)
            .on_edit(move |s: &mut AppState| {
                s.entity_editor
                    .form_inputs
                    .entry(path.to_owned())
                    .or_insert_with(|| TextEdit::new(seed.clone()))
            })
            .on_change(on_change)
            .build(&theme.kit)
    };
    control.key(format!("rule-field-{path}"))
}
