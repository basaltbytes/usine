//! New Project wizard (`Route::NewProject`) and Project Settings (`Route::ProjectSettings`).

use std::collections::{HashMap, HashSet};

use rune::{Color, Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextInput};
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{ConfigProjectView, RepositoryConfigView, RepositoryLabelView};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    github_label_chip, item_state_icon, repository_mark_with_pixels,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EntityEditorConfig, create_entity_panel, dispatch_entity_save, entity_editor_shell, fact_row,
    field_block, field_divider, field_problem, settings_card, settings_page, status_pill,
};
use crate::ui::settings::tabs::project_settings_tabs;

/// Valid `LaneItemState` values matching `packages/config/src/board.ts`.
const LANE_ITEM_STATES: &[&str] = &[
    "issue-open",
    "pr-open",
    "pr-merged",
    "issue-closed",
    "pr-closed",
];

// ---------------------------------------------------------------------------
// Form-value helpers & strict JSON serialization
// ---------------------------------------------------------------------------

fn ensure_project_object<'a>(
    state: &'a mut AppState,
    id: &str,
) -> &'a mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value = json!({
            "id": id,
            "name": "",
            "repositories": [],
            "lanes": [],
        });
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized to a JSON object"),
    }
}

fn form_project_name(form: &Value) -> String {
    form.get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn form_project_repositories(form: &Value) -> Vec<String> {
    form.get("repositories")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum LaneSourceDraft {
    Label(String),
    State(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LaneDraft {
    name: String,
    sources: Vec<LaneSourceDraft>,
}

fn form_project_lanes(form: &Value) -> Vec<LaneDraft> {
    let Some(arr) = form.get("lanes").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .map(|lane| {
            let name = lane
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let sources = lane
                .get("sources")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|src| {
                            if let Some(lbl) = src.get("label").and_then(Value::as_str) {
                                Some(LaneSourceDraft::Label(lbl.to_owned()))
                            } else {
                                src.get("state")
                                    .and_then(Value::as_str)
                                    .map(|st| LaneSourceDraft::State(st.to_owned()))
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            LaneDraft { name, sources }
        })
        .collect()
}

fn lane_drafts_to_value(lanes: &[LaneDraft]) -> Value {
    Value::Array(
        lanes
            .iter()
            .map(|lane| {
                let sources: Vec<Value> = lane
                    .sources
                    .iter()
                    .filter_map(|src| match src {
                        LaneSourceDraft::Label(l) => {
                            let trimmed = l.trim();
                            (!trimmed.is_empty()).then(|| json!({ "label": trimmed }))
                        }
                        LaneSourceDraft::State(st) => {
                            LANE_ITEM_STATES.contains(&st.as_str()).then(|| json!({ "state": st }))
                        }
                    })
                    .collect();
                json!({
                    "name": lane.name,
                    "sources": sources,
                })
            })
            .collect(),
    )
}

fn clear_lane_inputs(state: &mut AppState) {
    state
        .entity_editor
        .form_inputs
        .retain(|k, _| !k.starts_with("project.lane."));
}

/// Builds the strict `ProjectEntity` JSON payload for `PUT /api/configuration/entities/project/:id`.
///
/// Only emits keys accepted by `ProjectEntity` (`onExcessProperty: "error"`): `id`, `name`,
/// `repositories`, `lanes`, and optional `release_branches`. Project labels are stored as separate
/// `label` entities and are intentionally excluded from `project` entity payloads.
pub(crate) fn build_project_json(form: &Value, id: &str) -> Value {
    let mut out = Map::new();
    out.insert("id".to_owned(), Value::String(id.trim().to_owned()));
    out.insert(
        "name".to_owned(),
        Value::String(form_project_name(form).trim().to_owned()),
    );

    let mut seen_repos: HashSet<String> = HashSet::new();
    let repos: Vec<Value> = form_project_repositories(form)
        .into_iter()
        .filter_map(|r| {
            let trimmed = r.trim().to_owned();
            if trimmed.is_empty() {
                return None;
            }
            let canon = trimmed.to_ascii_lowercase();
            seen_repos.insert(canon).then_some(Value::String(trimmed))
        })
        .collect();
    out.insert("repositories".to_owned(), Value::Array(repos));

    let lanes: Vec<Value> = form_project_lanes(form)
        .into_iter()
        .map(|lane| {
            let mut seen_sources: HashSet<String> = HashSet::new();
            let sources: Vec<Value> = lane
                .sources
                .into_iter()
                .filter_map(|src| match src {
                    LaneSourceDraft::Label(label) => {
                        let trimmed = label.trim().to_owned();
                        if trimmed.is_empty() {
                            return None;
                        }
                        let key = format!("label:{}", trimmed.to_ascii_lowercase());
                        seen_sources
                            .insert(key)
                            .then(|| json!({ "label": trimmed }))
                    }
                    LaneSourceDraft::State(st) => {
                        if !LANE_ITEM_STATES.contains(&st.as_str()) {
                            return None;
                        }
                        let key = format!("state:{st}");
                        seen_sources.insert(key).then(|| json!({ "state": st }))
                    }
                })
                .collect();
            json!({
                "name": lane.name.trim(),
                "sources": sources,
            })
        })
        .collect();
    out.insert("lanes".to_owned(), Value::Array(lanes));

    if let Some(branches) = form.get("release_branches").and_then(Value::as_array) {
        let cleaned: Vec<Value> = branches
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Value::String(s.to_owned()))
            .collect();
        if !cleaned.is_empty() {
            out.insert("release_branches".to_owned(), Value::Array(cleaned));
        }
    }

    Value::Object(out)
}

// ---------------------------------------------------------------------------
// Catalog & label lookup helpers
// ---------------------------------------------------------------------------

fn unassigned_registered_repos(
    state: &AppState,
    current_project_id: &str,
    selected_repos: &[String],
) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    let mut assigned_elsewhere: HashSet<String> = HashSet::new();
    for proj in &cfg.projects {
        if proj.id != current_project_id {
            for r in &proj.repositories {
                assigned_elsewhere.insert(r.to_ascii_lowercase());
            }
        }
    }
    let selected_set: HashSet<String> = selected_repos
        .iter()
        .map(|r| r.to_ascii_lowercase())
        .collect();

    cfg.repositories
        .iter()
        .filter(|repo| {
            let canon = repo.name.to_ascii_lowercase();
            !assigned_elsewhere.contains(&canon) && !selected_set.contains(&canon)
        })
        .map(|repo| repo.name.clone())
        .collect()
}

fn project_label_suggestions(
    state: &AppState,
    project_id: &str,
    repositories: &[String],
) -> (Vec<RepositoryLabelView>, HashMap<String, String>) {
    let mut by_lower: HashMap<String, RepositoryLabelView> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    let mut insert_label = |name: &str, color: Option<&str>, description: Option<&str>| {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return;
        }
        let key = trimmed.to_ascii_lowercase();
        if let Some(existing) = by_lower.get_mut(&key) {
            if existing.color.is_empty()
                && let Some(c) = color
            {
                existing.color = c.to_owned();
            }
        } else {
            order.push(key.clone());
            by_lower.insert(
                key,
                RepositoryLabelView {
                    name: trimmed.to_owned(),
                    color: color.unwrap_or("").to_owned(),
                    description: description.map(ToOwned::to_owned),
                },
            );
        }
    };

    // 1. Live GitHub labels fetched via `LoadRepositoryLabels`.
    for repo in repositories {
        if let Some(labels) = state.config_catalog.repo_labels.get(repo) {
            for lbl in labels {
                insert_label(&lbl.name, Some(&lbl.color), lbl.description.as_deref());
            }
        }
    }

    // 2. Declared labels from configuration repositories matching this project.
    if let Some(cfg) = state.configuration.as_ref() {
        for repo in repositories {
            if let Some(repo_cfg) = cfg
                .repositories
                .iter()
                .find(|r| r.name.eq_ignore_ascii_case(repo))
            {
                for lbl in &repo_cfg.declared_labels {
                    insert_label(
                        &lbl.name,
                        lbl.color.as_deref(),
                        lbl.description.as_deref(),
                    );
                }
            }
        }
    }

    // 3. Cached board project labels if already loaded.
    if let Some(proj) = state.project_by_id(project_id)
        && let Some(labels) = &proj.labels
    {
        for lbl in labels {
            insert_label(&lbl.name, lbl.color.as_deref(), lbl.description.as_deref());
        }
    }

    let mut color_map = HashMap::new();
    let mut list = Vec::with_capacity(order.len());
    for key in order {
        if let Some(item) = by_lower.remove(&key) {
            if !item.color.is_empty() {
                color_map.insert(key, item.color.clone());
            }
            list.push(item);
        }
    }
    (list, color_map)
}

fn project_loop_references(state: &AppState, project_id: &str) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    let prefix = format!("{project_id}/");
    let mut refs: Vec<String> = cfg
        .loops
        .iter()
        .filter(|lp| lp.project_prefix() == project_id)
        .map(|lp| lp.name.clone())
        .collect();
    for q in &cfg.quarantined_loops {
        if q.name.starts_with(&prefix) && !refs.contains(&q.name) {
            refs.push(q.name.clone());
        }
    }
    refs
}

fn project_repositories_from_config<'a>(
    state: &'a AppState,
    project_id: &str,
) -> Vec<&'a RepositoryConfigView> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    let Some(proj) = cfg.projects.iter().find(|p| p.id == project_id) else {
        return Vec::new();
    };
    proj.repositories
        .iter()
        .filter_map(|name| {
            cfg.repositories
                .iter()
                .find(|repo| repo.name.eq_ignore_ascii_case(name))
        })
        .collect()
}

fn request_missing_repo_labels(state: &mut AppState, repositories: &[String]) {
    for repo in repositories {
        if !state.config_catalog.repo_labels.contains_key(repo)
            && state.config_catalog.repo_labels_loading.insert(repo.clone())
        {
            state.send(AppCommand::LoadRepositoryLabels {
                repository: repo.clone(),
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Shared Project Form Body (used by New Project wizard & Project Settings)
// ---------------------------------------------------------------------------

fn state_source_chip(
    key: String,
    state_name: &str,
    removable: bool,
    on_remove: Option<impl Fn(&mut AppState) + 'static>,
    theme: &UsineTheme,
) -> El {
    let tone = theme.colors.item_state_tone(state_name);
    let glyph = item_state_icon("", state_name);

    let mut chip = row()
        .key(key.clone())
        .h(22.0)
        .px(8.0)
        .gap(5.0)
        .center_y()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(tone.alpha(0.13))
        .border(1.0, tone.alpha(0.32))
        .child(icon(glyph, 12.0).color(tone).a11y_hidden())
        .child(
            text(state_name.to_owned())
                .font(theme.mono_sm())
                .color(tone)
                .single_line(),
        );

    if removable
        && let Some(cb) = on_remove
    {
        chip = chip.child(
            row()
                .key(format!("{key}-rm"))
                .role("button")
                .label(format!("Remove {state_name}"))
                .size(14.0, 14.0)
                .center()
                .radius(7.0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(Color::WHITE.alpha(0.12))
                .on_press(cb)
                .child(icon(&icons::CLOSE, 10.0).color(tone).a11y_hidden()),
        );
    }
    chip
}

fn removable_label_chip(
    key: String,
    label_name: &str,
    hex_color: Option<&str>,
    disabled: bool,
    on_remove: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let mut wrap = row()
        .key(key.clone())
        .gap(4.0)
        .center_y()
        .shrink_by(0.0)
        .pr(4.0)
        .radius(999.0)
        .fill(theme.colors.surface0.alpha(0.45))
        .border(1.0, theme.colors.border_subtle)
        .child(github_label_chip(label_name, hex_color, theme));

    if !disabled {
        wrap = wrap.child(
            row()
                .key(format!("{key}-rm"))
                .role("button")
                .label(format!("Remove {label_name}"))
                .size(16.0, 16.0)
                .center()
                .radius(8.0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(theme.colors.run_failed.alpha(0.18))
                .on_press(on_remove)
                .child(
                    icon(&icons::CLOSE, 10.0)
                        .color(theme.colors.subtext0)
                        .a11y_hidden(),
                ),
        );
    }
    wrap
}

fn identity_and_repos_card(
    state: &AppState,
    project_id: &str,
    can_edit_identity: bool,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let safe_id = sanitize_key_segment(project_id);
    let busy = ed.saving;
    let identity_locked = !can_edit_identity || busy;

    let name_key = "project.name".to_owned();
    let current_name = form_project_name(&ed.form_value);
    let name_edit = ed
        .form_inputs
        .get(&name_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(current_name.clone()));

    let name_key_edit = name_key.clone();
    let name_key_change = name_key.clone();
    let seed_name = current_name;
    let id_for_name = project_id.to_owned();

    let name_input = TextInput::new(&name_edit)
        .placeholder("Project display name")
        .width(None)
        .invalid(field_problem(state, "name").is_some())
        .read_only(identity_locked)
        .on_edit(move |s: &mut AppState| {
            let initial = form_project_name(&s.entity_editor.form_value);
            let fallback = if initial.is_empty() {
                seed_name.clone()
            } else {
                initial
            };
            s.entity_editor
                .form_inputs
                .entry(name_key_edit.clone())
                .or_insert_with(|| TextEdit::new(fallback))
        })
        .on_change(move |s: &mut AppState, _| {
            let val = s.entity_editor.form_input(&name_key_change).text.clone();
            let obj = ensure_project_object(s, &id_for_name);
            obj.insert("name".to_owned(), Value::String(val));
            s.entity_editor.dirty = true;
        })
        .build(&theme.kit)
        .key(format!("project-name-input-{safe_id}"));

    let mut body = col().w_full().gap(14.0);

    if !can_edit_identity {
        body = body.child(
            row()
                .key(format!("project-admin-only-note-{safe_id}"))
                .w_full()
                .px(12.0)
                .py(9.0)
                .gap(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0.alpha(0.35))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    icon(&icons::INFO, 14.0)
                        .color(theme.colors.subtext0)
                        .a11y_hidden(),
                )
                .child(
                    text("Only instance administrators can rename projects or change repositories.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap(),
                ),
        );
    }

    body = body
        .child(fact_row(
            "Project ID",
            row()
                .h(22.0)
                .px(8.0)
                .center_y()
                .radius(4.0)
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(project_id.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.text),
                ),
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Display name",
            Some("Shown in the sidebar, board header, and navigation breadcrumbs."),
            field_problem(state, "name"),
            name_input,
            theme,
        ))
        .child(field_divider(theme));

    // Ordered repositories list
    let selected_repos = form_project_repositories(&ed.form_value);
    let mut repos_col = col().w_full().gap(8.0);

    if selected_repos.is_empty() {
        repos_col = repos_col.child(
            row()
                .w_full()
                .px(12.0)
                .py(10.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust.alpha(0.45))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text("No repositories selected yet. Add at least one registered repository below.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap(),
                ),
        );
    } else {
        let count = selected_repos.len();
        for (idx, repo) in selected_repos.iter().enumerate() {
            let safe_repo = sanitize_key_segment(repo);
            let id_up = project_id.to_owned();
            let id_down = project_id.to_owned();
            let id_rm = project_id.to_owned();

            let mut item_row = row()
                .key(format!("project-repo-row-{safe_id}-{safe_repo}"))
                .w_full()
                .px(10.0)
                .py(7.0)
                .gap(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0.alpha(0.32))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(format!("{}", idx + 1))
                        .font(theme.tabular_xs())
                        .color(theme.colors.overlay0)
                        .w(16.0),
                )
                .child(repository_mark_with_pixels(
                    repo,
                    18.0,
                    state.owner_avatar_pixels(repo),
                    theme,
                ))
                .child(
                    text(repo.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .truncate(),
                );

            if can_edit_identity {
                item_row = item_row
                    .child(
                        IconButton::new(&icons::ARROW_UP)
                            .label(format!("Move {repo} up"))
                            .variant(IconButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .disabled(identity_locked || idx == 0)
                            .on_press(move |s: &mut AppState| {
                                let mut list = form_project_repositories(&s.entity_editor.form_value);
                                if idx > 0 && idx < list.len() {
                                    list.swap(idx, idx - 1);
                                    let obj = ensure_project_object(s, &id_up);
                                    obj.insert(
                                        "repositories".to_owned(),
                                        Value::Array(list.into_iter().map(Value::String).collect()),
                                    );
                                    s.entity_editor.dirty = true;
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("project-repo-up-{safe_id}-{idx}")),
                    )
                    .child(
                        IconButton::new(&icons::ARROW_DOWN)
                            .label(format!("Move {repo} down"))
                            .variant(IconButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .disabled(identity_locked || idx + 1 >= count)
                            .on_press(move |s: &mut AppState| {
                                let mut list = form_project_repositories(&s.entity_editor.form_value);
                                if idx + 1 < list.len() {
                                    list.swap(idx, idx + 1);
                                    let obj = ensure_project_object(s, &id_down);
                                    obj.insert(
                                        "repositories".to_owned(),
                                        Value::Array(list.into_iter().map(Value::String).collect()),
                                    );
                                    s.entity_editor.dirty = true;
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("project-repo-down-{safe_id}-{idx}")),
                    )
                    .child(
                        IconButton::new(&icons::CLOSE)
                            .label(format!("Remove {repo}"))
                            .variant(IconButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .disabled(identity_locked)
                            .on_press(move |s: &mut AppState| {
                                let mut list = form_project_repositories(&s.entity_editor.form_value);
                                if idx < list.len() {
                                    list.remove(idx);
                                    let obj = ensure_project_object(s, &id_rm);
                                    obj.insert(
                                        "repositories".to_owned(),
                                        Value::Array(list.into_iter().map(Value::String).collect()),
                                    );
                                    s.entity_editor.dirty = true;
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("project-repo-rm-{safe_id}-{idx}")),
                    );
            }
            repos_col = repos_col.child(item_row);
        }
    }

    // Add repository picker (admin only)
    if can_edit_identity {
        let unassigned = unassigned_registered_repos(state, project_id, &selected_repos);
        let mut picker = col().w_full().gap(6.0).pt(4.0).child(
            text("Add repository")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext1),
        );

        if unassigned.is_empty() {
            picker = picker.child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .flex_wrap()
                    .child(
                        text("No unassigned registered repositories.")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0),
                    )
                    .child(
                        Button::new("Register repositories in Instance Settings")
                            .icon(&icons::GEAR)
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut AppState| {
                                s.request_navigate(Route::InstanceSettings);
                            })
                            .build(&theme.kit)
                            .key(format!("project-register-repos-link-{safe_id}")),
                    ),
            );
        } else {
            let mut chips = row().w_full().gap(6.0).flex_wrap().center_y();
            for candidate in unassigned {
                let safe_cand = sanitize_key_segment(&candidate);
                let repo_add = candidate.clone();
                let id_add = project_id.to_owned();
                chips = chips.child(
                    row()
                        .key(format!("project-add-repo-{safe_id}-{safe_cand}"))
                        .role("button")
                        .label(format!("Add {candidate}"))
                        .h(28.0)
                        .px(8.0)
                        .gap(6.0)
                        .center_y()
                        .radius(theme.kit.radius.sm)
                        .fill(theme.colors.surface0.alpha(0.55))
                        .border(1.0, theme.colors.border_input)
                        .cursor(Cursor::Pointer)
                        .focusable(true)
                        .hover_fill(theme.colors.mauve.alpha(0.14))
                        .on_press(move |s: &mut AppState| {
                            if s.entity_editor.saving {
                                return;
                            }
                            let mut list = form_project_repositories(&s.entity_editor.form_value);
                            if !list.iter().any(|r| r.eq_ignore_ascii_case(&repo_add)) {
                                list.push(repo_add.clone());
                                let obj = ensure_project_object(s, &id_add);
                                obj.insert(
                                    "repositories".to_owned(),
                                    Value::Array(list.into_iter().map(Value::String).collect()),
                                );
                                s.entity_editor.dirty = true;
                            }
                            request_missing_repo_labels(s, std::slice::from_ref(&repo_add));
                        })
                        .child(
                            icon(&icons::PLUS, 12.0)
                                .color(theme.colors.mauve)
                                .a11y_hidden(),
                        )
                        .child(repository_mark_with_pixels(
                            &candidate,
                            14.0,
                            state.owner_avatar_pixels(&candidate),
                            theme,
                        ))
                        .child(
                            text(candidate)
                                .font(theme.mono_sm())
                                .color(theme.colors.text),
                        ),
                );
            }
            picker = picker.child(chips);
        }
        repos_col = repos_col.child(picker);
    }

    body = body.child(field_block(
        "Repositories",
        Some("Each registered repository can belong to at most one project."),
        field_problem(state, "repositories"),
        repos_col,
        theme,
    ));

    settings_card(
        "Identity & repositories",
        Some("Project slug, display name, and ordered repository membership."),
        None,
        body,
        theme,
    )
}

fn board_lanes_card(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let safe_id = sanitize_key_segment(project_id);
    let busy = ed.saving;
    let lanes = form_project_lanes(&ed.form_value);
    let selected_repos = form_project_repositories(&ed.form_value);
    let (label_suggestions, color_map) =
        project_label_suggestions(state, project_id, &selected_repos);

    let missing_label_repos: Vec<String> = selected_repos
        .iter()
        .filter(|r| !state.config_catalog.repo_labels.contains_key(*r))
        .cloned()
        .collect();
    let loading_labels = selected_repos
        .iter()
        .any(|r| state.config_catalog.repo_labels_loading.contains(r));

    let mut header_actions = row().gap(6.0).center_y();
    if !missing_label_repos.is_empty() {
        let repos_to_load = missing_label_repos.clone();
        header_actions = header_actions.child(
            Button::new(if loading_labels {
                "Loading labels…"
            } else {
                "Load GitHub labels"
            })
            .icon(&icons::REFRESH)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .disabled(loading_labels)
            .on_press(move |s: &mut AppState| {
                request_missing_repo_labels(s, &repos_to_load);
            })
            .build(&theme.kit)
            .key(format!("project-load-labels-{safe_id}")),
        );
    }
    let id_add_top = project_id.to_owned();
    let repos_on_add = selected_repos.clone();
    header_actions = header_actions.child(
        Button::new("Add lane")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .disabled(busy)
            .on_press(move |s: &mut AppState| {
                let mut next = form_project_lanes(&s.entity_editor.form_value);
                next.push(LaneDraft {
                    name: String::new(),
                    sources: Vec::new(),
                });
                let obj = ensure_project_object(s, &id_add_top);
                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                s.entity_editor.dirty = true;
                request_missing_repo_labels(s, &repos_on_add);
            })
            .build(&theme.kit)
            .key(format!("project-add-lane-top-{safe_id}")),
    );

    let mut body = col().w_full().gap(12.0);
    if let Some(err) = field_problem(state, "lanes") {
        body = body.child(
            text(err.to_owned())
                .role("alert")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.run_failed)
                .wrap(),
        );
    }

    if lanes.is_empty() {
        body = body.child(
            row()
                .w_full()
                .px(12.0)
                .py(12.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust.alpha(0.45))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text("No board lanes configured. Add lanes to group issues and pull requests by label or GitHub state.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap(),
                ),
        );
    } else {
        let count = lanes.len();
        for (idx, lane) in lanes.iter().enumerate() {
            let name_key = format!("project.lane.{idx}.name");
            let name_edit = ed
                .form_inputs
                .get(&name_key)
                .cloned()
                .unwrap_or_else(|| TextEdit::new(lane.name.clone()));
            let name_key_edit = name_key.clone();
            let name_key_change = name_key.clone();
            let seed_lane_name = lane.name.clone();
            let id_lane_name = project_id.to_owned();

            let lane_name_err = field_problem(state, &format!("lanes.{idx}.name"));
            let lane_name_input = TextInput::new(&name_edit)
                .placeholder("Lane name (e.g. Ready, In progress, Done)")
                .width(None)
                .invalid(lane_name_err.is_some())
                .read_only(busy)
                .on_edit(move |s: &mut AppState| {
                    let current = form_project_lanes(&s.entity_editor.form_value)
                        .get(idx)
                        .map(|l| l.name.clone())
                        .unwrap_or_else(|| seed_lane_name.clone());
                    s.entity_editor
                        .form_inputs
                        .entry(name_key_edit.clone())
                        .or_insert_with(|| TextEdit::new(current))
                })
                .on_change(move |s: &mut AppState, _| {
                    let val = s.entity_editor.form_input(&name_key_change).text.clone();
                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                    if let Some(slot) = next.get_mut(idx) {
                        slot.name = val;
                    }
                    let obj = ensure_project_object(s, &id_lane_name);
                    obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                    s.entity_editor.dirty = true;
                })
                .build(&theme.kit)
                .key(format!("project-lane-name-{safe_id}-{idx}"));

            let id_up = project_id.to_owned();
            let id_down = project_id.to_owned();
            let id_rm = project_id.to_owned();

            let top_row = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    row()
                        .h(22.0)
                        .px(7.0)
                        .center()
                        .radius(4.0)
                        .fill(theme.colors.surface1.alpha(0.65))
                        .child(
                            text(format!("#{}", idx + 1))
                                .font(theme.tabular_sm())
                                .color(theme.colors.subtext1),
                        ),
                )
                .child(col().grow(1.0).shrink().min_w(140.0).child(lane_name_input))
                .child(
                    IconButton::new(&icons::ARROW_UP)
                        .label(format!("Move lane {} up", idx + 1))
                        .variant(IconButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .disabled(busy || idx == 0)
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if idx > 0 && idx < next.len() {
                                next.swap(idx, idx - 1);
                                let obj = ensure_project_object(s, &id_up);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.dirty = true;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-up-{safe_id}-{idx}")),
                )
                .child(
                    IconButton::new(&icons::ARROW_DOWN)
                        .label(format!("Move lane {} down", idx + 1))
                        .variant(IconButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .disabled(busy || idx + 1 >= count)
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if idx + 1 < next.len() {
                                next.swap(idx, idx + 1);
                                let obj = ensure_project_object(s, &id_down);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.dirty = true;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-down-{safe_id}-{idx}")),
                )
                .child(
                    IconButton::new(&icons::TRASH)
                        .label(format!("Remove lane {}", idx + 1))
                        .variant(IconButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if idx < next.len() {
                                next.remove(idx);
                                let obj = ensure_project_object(s, &id_rm);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                clear_lane_inputs(s);
                                s.entity_editor.dirty = true;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-rm-{safe_id}-{idx}")),
                );

            // Active source chips
            let mut active_sources = row().w_full().gap(6.0).flex_wrap().center_y();
            if lane.sources.is_empty() {
                active_sources = active_sources.child(
                    text("No sources yet — add a label or item state below.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                );
            } else {
                for (s_idx, src) in lane.sources.iter().enumerate() {
                    let id_rm_src = project_id.to_owned();
                    match src {
                        LaneSourceDraft::Label(lbl) => {
                            let hex = color_map.get(&lbl.to_ascii_lowercase()).map(String::as_str);
                            active_sources = active_sources.child(removable_label_chip(
                                format!("project-lane-{safe_id}-{idx}-lbl-{s_idx}"),
                                lbl,
                                hex,
                                busy,
                                move |s: &mut AppState| {
                                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                                    if let Some(l) = next.get_mut(idx)
                                        && s_idx < l.sources.len()
                                    {
                                        l.sources.remove(s_idx);
                                        let obj = ensure_project_object(s, &id_rm_src);
                                        obj.insert(
                                            "lanes".to_owned(),
                                            lane_drafts_to_value(&next),
                                        );
                                        s.entity_editor.dirty = true;
                                    }
                                },
                                theme,
                            ));
                        }
                        LaneSourceDraft::State(st) => {
                            active_sources = active_sources.child(state_source_chip(
                                format!("project-lane-{safe_id}-{idx}-st-{s_idx}"),
                                st,
                                !busy,
                                Some(move |s: &mut AppState| {
                                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                                    if let Some(l) = next.get_mut(idx)
                                        && s_idx < l.sources.len()
                                    {
                                        l.sources.remove(s_idx);
                                        let obj = ensure_project_object(s, &id_rm_src);
                                        obj.insert(
                                            "lanes".to_owned(),
                                            lane_drafts_to_value(&next),
                                        );
                                        s.entity_editor.dirty = true;
                                    }
                                }),
                                theme,
                            ));
                        }
                    }
                }
            }

            // Quick state selector pills
            let mut state_pills = row().w_full().gap(5.0).flex_wrap().center_y().child(
                text("States:")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            );
            for &st in LANE_ITEM_STATES {
                let active = lane
                    .sources
                    .iter()
                    .any(|s| matches!(s, LaneSourceDraft::State(cur) if cur == st));
                let id_toggle_st = project_id.to_owned();
                let st_owned = st.to_owned();
                let mut pill = row()
                    .key(format!("project-lane-state-{safe_id}-{idx}-{st}"))
                    .role("checkbox")
                    .label(st.to_owned())
                    .h(22.0)
                    .px(8.0)
                    .gap(4.0)
                    .center_y()
                    .radius(theme.kit.radius.xs)
                    .border(
                        1.0,
                        if active {
                            theme.colors.mauve.alpha(0.55)
                        } else {
                            theme.colors.border_subtle
                        },
                    )
                    .fill(if active {
                        theme.colors.mauve.alpha(0.16)
                    } else {
                        theme.colors.crust.alpha(0.45)
                    })
                    .child(
                        text(st.to_owned())
                            .font(theme.mono_sm())
                            .color(if active {
                                theme.colors.mauve
                            } else {
                                theme.colors.subtext0
                            }),
                    );
                if busy {
                    pill = pill.opacity(0.5);
                } else {
                    pill = pill
                        .cursor(Cursor::Pointer)
                        .focusable(true)
                        .hover_fill(theme.colors.mauve.alpha(0.12))
                        .on_press(move |s: &mut AppState| {
                            let mut next = form_project_lanes(&s.entity_editor.form_value);
                            if let Some(l) = next.get_mut(idx) {
                                if let Some(pos) = l
                                    .sources
                                    .iter()
                                    .position(|src| matches!(src, LaneSourceDraft::State(cur) if cur == &st_owned))
                                {
                                    l.sources.remove(pos);
                                } else {
                                    l.sources.push(LaneSourceDraft::State(st_owned.clone()));
                                }
                                let obj = ensure_project_object(s, &id_toggle_st);
                                obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                                s.entity_editor.dirty = true;
                            }
                        });
                }
                state_pills = state_pills.child(pill);
            }

            // Inline label input + Add button
            let new_lbl_key = format!("project.lane.{idx}.new_label");
            let new_lbl_edit = ed.form_input(&new_lbl_key);
            let new_lbl_key_edit = new_lbl_key.clone();
            let new_lbl_key_submit = new_lbl_key.clone();
            let new_lbl_key_btn = new_lbl_key.clone();
            let id_lbl_submit = project_id.to_owned();
            let id_lbl_btn = project_id.to_owned();

            let add_label_action = move |s: &mut AppState, key: &str, pid: &str| {
                let raw = s.entity_editor.form_input(key).text.clone();
                let trimmed = raw.trim().to_owned();
                if trimmed.is_empty() {
                    return;
                }
                let mut next = form_project_lanes(&s.entity_editor.form_value);
                if let Some(l) = next.get_mut(idx) {
                    let exists = l.sources.iter().any(|src| {
                        matches!(src, LaneSourceDraft::Label(cur) if cur.eq_ignore_ascii_case(&trimmed))
                    });
                    if !exists {
                        l.sources.push(LaneSourceDraft::Label(trimmed));
                        let obj = ensure_project_object(s, pid);
                        obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                        s.entity_editor.dirty = true;
                    }
                }
                s.entity_editor
                    .form_inputs
                    .insert(key.to_owned(), TextEdit::default());
            };

            let label_input_row = row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(
                    col().grow(1.0).shrink().min_w(160.0).child(
                        TextInput::new(&new_lbl_edit)
                            .placeholder("Add GitHub label name…")
                            .width(None)
                            .read_only(busy)
                            .on_edit(move |s: &mut AppState| {
                                s.entity_editor.form_input_mut(new_lbl_key_edit.clone())
                            })
                            .on_submit(move |s: &mut AppState, _| {
                                add_label_action(s, &new_lbl_key_submit, &id_lbl_submit);
                            })
                            .build(&theme.kit)
                            .key(format!("project-lane-lbl-input-{safe_id}-{idx}")),
                    ),
                )
                .child(
                    Button::new("Add label")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(busy || new_lbl_edit.text.trim().is_empty())
                        .on_press(move |s: &mut AppState| {
                            add_label_action(s, &new_lbl_key_btn, &id_lbl_btn);
                        })
                        .build(&theme.kit)
                        .key(format!("project-lane-lbl-add-{safe_id}-{idx}")),
                );

            let mut lane_card = col()
                .key(format!("project-lane-card-{safe_id}-{idx}"))
                .w_full()
                .padding(12.0)
                .gap(10.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0.alpha(0.28))
                .border(1.0, theme.colors.border_subtle)
                .child(top_row);

            if let Some(err) = lane_name_err {
                lane_card = lane_card.child(
                    text(err.to_owned())
                        .role("alert")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed)
                        .wrap(),
                );
            }

            lane_card = lane_card.child(active_sources);

            if let Some(err) = field_problem(state, &format!("lanes.{idx}.sources")) {
                lane_card = lane_card.child(
                    text(err.to_owned())
                        .role("alert")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed)
                        .wrap(),
                );
            }

            lane_card = lane_card
                .child(field_divider(theme))
                .child(state_pills)
                .child(label_input_row);

            // Clickable label suggestions from `config_catalog.repo_labels` & declared labels
            let available_suggestions: Vec<&RepositoryLabelView> = label_suggestions
                .iter()
                .filter(|lbl| {
                    !lane.sources.iter().any(|src| {
                        matches!(src, LaneSourceDraft::Label(cur) if cur.eq_ignore_ascii_case(&lbl.name))
                    })
                })
                .collect();
            if !available_suggestions.is_empty() {
                let mut sug_row = row().w_full().gap(5.0).flex_wrap().center_y().child(
                    text("Suggestions:")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                );
                for (sug_idx, lbl) in available_suggestions.into_iter().take(16).enumerate() {
                    let lbl_name = lbl.name.clone();
                    let id_sug = project_id.to_owned();
                    let color_opt = (!lbl.color.is_empty()).then_some(lbl.color.as_str());
                    let mut sug_btn = row()
                        .key(format!("project-lane-sug-{safe_id}-{idx}-{sug_idx}"))
                        .role("button")
                        .label(format!("Add label {}", lbl.name))
                        .radius(999.0)
                        .child(github_label_chip(&lbl.name, color_opt, theme));
                    if busy {
                        sug_btn = sug_btn.opacity(0.5);
                    } else {
                        sug_btn = sug_btn
                            .cursor(Cursor::Pointer)
                            .focusable(true)
                            .hover_fill(Color::WHITE.alpha(0.08))
                            .on_press(move |s: &mut AppState| {
                                let mut next = form_project_lanes(&s.entity_editor.form_value);
                                if let Some(l) = next.get_mut(idx) {
                                    let exists = l.sources.iter().any(|src| {
                                        matches!(src, LaneSourceDraft::Label(cur) if cur.eq_ignore_ascii_case(&lbl_name))
                                    });
                                    if !exists {
                                        l.sources.push(LaneSourceDraft::Label(lbl_name.clone()));
                                        let obj = ensure_project_object(s, &id_sug);
                                        obj.insert(
                                            "lanes".to_owned(),
                                            lane_drafts_to_value(&next),
                                        );
                                        s.entity_editor.dirty = true;
                                    }
                                }
                            });
                    }
                    sug_row = sug_row.child(sug_btn);
                }
                lane_card = lane_card.child(sug_row);
            }

            body = body.child(lane_card);
        }
    }

    let id_add_bottom = project_id.to_owned();
    let repos_bottom = selected_repos;
    body = body.child(
        row().child(
            Button::new("+ Add lane")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Regular)
                .disabled(busy)
                .on_press(move |s: &mut AppState| {
                    let mut next = form_project_lanes(&s.entity_editor.form_value);
                    next.push(LaneDraft {
                        name: String::new(),
                        sources: Vec::new(),
                    });
                    let obj = ensure_project_object(s, &id_add_bottom);
                    obj.insert("lanes".to_owned(), lane_drafts_to_value(&next));
                    s.entity_editor.dirty = true;
                    request_missing_repo_labels(s, &repos_bottom);
                })
                .build(&theme.kit)
                .key(format!("project-add-lane-bottom-{safe_id}")),
        ),
    );

    settings_card(
        "Board lanes",
        Some("Lane labels apply to every repository in the project. Order determines column order on the Board."),
        Some(header_actions),
        body,
        theme,
    )
}

fn project_form_body(
    state: &AppState,
    project_id: &str,
    can_edit_identity: bool,
    theme: &UsineTheme,
) -> El {
    col()
        .key(format!(
            "project-form-body-{}",
            sanitize_key_segment(project_id)
        ))
        .w_full()
        .gap(16.0)
        .child(identity_and_repos_card(
            state,
            project_id,
            can_edit_identity,
            theme,
        ))
        .child(board_lanes_card(state, project_id, theme))
}

fn project_read_body(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let cfg_proj: Option<&ConfigProjectView> = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project_id));
    let display_name = cfg_proj
        .map(|p| p.name.as_str())
        .or_else(|| state.project_by_id(project_id).map(|p| p.display_name()))
        .unwrap_or(project_id);
    let repos = cfg_proj
        .map(|p| p.repositories.clone())
        .unwrap_or_else(|| form_project_repositories(&state.entity_editor.form_value));
    let (_, color_map) = project_label_suggestions(state, project_id, &repos);

    let facts_card = settings_card(
        "Project details",
        None,
        None,
        col()
            .w_full()
            .gap(4.0)
            .child(fact_row(
                "Display name",
                text(display_name.to_owned())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Project ID",
                text(project_id.to_owned())
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
                theme,
            )),
        theme,
    );

    let lanes = cfg_proj
        .map(|p| {
            p.lanes
                .iter()
                .map(|l| LaneDraft {
                    name: l.name.clone(),
                    sources: l
                        .sources
                        .iter()
                        .map(|s| match s {
                            usine_rune_core::api::types::ConfigLaneSourceView::Label { label } => {
                                LaneSourceDraft::Label(label.clone())
                            }
                            usine_rune_core::api::types::ConfigLaneSourceView::State { state } => {
                                LaneSourceDraft::State(state.clone())
                            }
                        })
                        .collect(),
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| form_project_lanes(&state.entity_editor.form_value));

    let mut lanes_list = col().w_full().gap(8.0);
    if lanes.is_empty() {
        lanes_list = lanes_list.child(
            text("No board lanes configured.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        for (idx, lane) in lanes.iter().enumerate() {
            let mut chips = row().gap(6.0).flex_wrap().center_y();
            for (s_idx, src) in lane.sources.iter().enumerate() {
                match src {
                    LaneSourceDraft::Label(lbl) => {
                        let hex = color_map.get(&lbl.to_ascii_lowercase()).map(String::as_str);
                        chips = chips.child(github_label_chip(lbl, hex, theme));
                    }
                    LaneSourceDraft::State(st) => {
                        chips = chips.child(state_source_chip(
                            format!("ro-lane-{idx}-st-{s_idx}"),
                            st,
                            false,
                            None::<fn(&mut AppState)>,
                            theme,
                        ));
                    }
                }
            }
            lanes_list = lanes_list.child(
                row()
                    .w_full()
                    .py(6.0)
                    .gap(12.0)
                    .center_y()
                    .flex_wrap()
                    .child(
                        text(format!("{}. {}", idx + 1, lane.name))
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text),
                    )
                    .child(chips),
            );
            if idx + 1 < lanes.len() {
                lanes_list = lanes_list.child(field_divider(theme));
            }
        }
    }

    col()
        .w_full()
        .gap(16.0)
        .child(facts_card)
        .child(settings_card("Board lanes", None, None, lanes_list, theme))
}

fn project_repositories_card(state: &AppState, project: &str, theme: &UsineTheme) -> El {
    let repos = project_repositories_from_config(state, project);
    let safe_project = sanitize_key_segment(project);
    let count_badge = status_pill(
        &if repos.len() == 1 {
            "1 repository".to_owned()
        } else {
            format!("{} repositories", repos.len())
        },
        theme.colors.subtext0,
        theme,
    );

    let mut body = col().w_full().gap(6.0);
    if repos.is_empty() {
        body = body.child(
            text("No repositories belong to this project yet.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        for (idx, repo) in repos.iter().enumerate() {
            let safe_repo = sanitize_key_segment(&repo.name);
            let target_project = project.to_owned();
            let target_repo = repo.name.clone();

            let mut tags_row = row().gap(5.0).flex_wrap().center_y();
            if repo.tags.is_empty() {
                tags_row = tags_row.child(
                    text("No tags")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                );
            } else {
                for tag in &repo.tags {
                    tags_row = tags_row.child(status_pill(tag, theme.colors.sapphire, theme));
                }
            }

            let row_el = row()
                .key(format!("project-repo-summary-{safe_project}-{safe_repo}"))
                .w_full()
                .py(8.0)
                .px(8.0)
                .gap(12.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .hover_fill(Color::WHITE.alpha(0.04))
                .child(repository_mark_with_pixels(
                    &repo.name,
                    20.0,
                    state.owner_avatar_pixels(&repo.name),
                    theme,
                ))
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .gap(3.0)
                        .child(
                            text(repo.name.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .truncate(),
                        )
                        .child(tags_row),
                )
                .child(
                    Button::new(if state.is_admin() {
                        "Configure →"
                    } else {
                        "View →"
                    })
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.request_navigate(Route::ProjectRepository {
                                project: target_project.clone(),
                                repository: target_repo.clone(),
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("project-repo-configure-{safe_project}-{safe_repo}")),
                );
            body = body.child(row_el);
            if idx + 1 < repos.len() {
                body = body.child(field_divider(theme));
            }
        }
    }

    settings_card(
        "Project repositories",
        Some("Configure selector tags, merge methods, and managed GitHub labels per repository."),
        Some(count_badge),
        body,
        theme,
    )
}

// ---------------------------------------------------------------------------
// Public Entrypoints
// ---------------------------------------------------------------------------

/// Renders `Route::NewProject`.
pub fn new_project_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    let id = state.entity_editor.identifier.clone();
    let form_body = project_form_body(state, &id, true, theme);

    let content = create_entity_panel(
        state,
        "project",
        "New project",
        "Project ID",
        "my-project",
        "Use lowercase letters, numbers, and hyphens (kebab-case). This slug qualifies loop names and URLs.",
        form_body,
        move |s: &mut AppState| {
            let proj_id = s.entity_editor.identifier.clone();
            let payload = build_project_json(&s.entity_editor.form_value, &proj_id);
            dispatch_entity_save(s, "project", &proj_id, Some(payload), None);
        },
        |s: &mut AppState| {
            s.entity_editor.reset();
            s.request_navigate(Route::Overview);
        },
        theme,
    );

    settings_page("new-project-scroll", 920.0, content, theme)
}

/// Renders `Route::ProjectSettings`.
pub fn settings_view(
    state: &AppState,
    project: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let is_admin = state.is_admin();
    let can_edit = state.can_edit_entity("project", Some(project));
    let can_history = is_admin || state.can("maintain", Some(project));

    let display_title = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project))
        .map(|p| p.name.clone())
        .or_else(|| state.project_by_id(project).map(|p| p.display_name().to_owned()))
        .unwrap_or_else(|| project.to_owned());

    let cfg = EntityEditorConfig {
        title: display_title,
        subtitle: Some("Project settings, repositories, and board lanes".to_owned()),
        file_path: None,
        kind: "project".to_owned(),
        identifier: project.to_owned(),
        can_edit,
        can_delete: is_admin,
        direct_edit: true,
        history_route: can_history.then(|| Route::ProjectHistory {
            project: project.to_owned(),
        }),
        references: project_loop_references(state, project),
        allow_text_toggle: true,
    };

    let form_body = project_form_body(state, project, is_admin, theme);
    let read_body = project_read_body(state, project, theme);
    let project_for_save = project.to_owned();

    let editor = entity_editor_shell(
        state,
        &cfg,
        Some(read_body),
        form_body,
        move |s: &mut AppState| {
            let payload = build_project_json(&s.entity_editor.form_value, &project_for_save);
            dispatch_entity_save(s, "project", &project_for_save, Some(payload), None);
        },
        theme,
    );

    let page_content = col()
        .key(format!(
            "project-settings-content-{}",
            sanitize_key_segment(project)
        ))
        .w_full()
        .gap(20.0)
        .child(editor)
        .child(project_repositories_card(state, project, theme));

    col()
        .key(format!(
            "project-settings-page-{}",
            sanitize_key_segment(project)
        ))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(project_settings_tabs(state, project, theme))
        .child(settings_page(
            &format!("project-settings-scroll-{project}"),
            920.0,
            page_content,
            theme,
        ))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigLaneSourceView, ConfigLaneView, ConfigProjectView, ConfigurationEntityKey,
        ConfigurationEntityView, ConfigurationView, PermissionGrant, PermissionScope,
        RepositoryConfigView, RepositoryLabelView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{build_project_json, settings_view};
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

    #[test]
    fn build_project_json_emits_only_strict_schema_fields() {
        let raw = json!({
            "id": "wrong-id",
            "name": "  Core App  ",
            "repositories": ["acme/web", "ACME/WEB", "acme/api", "  "],
            "lanes": [
                {
                    "name": " Ready ",
                    "sources": [
                        { "label": " ready " },
                        { "label": "READY" },
                        { "state": "issue-open" },
                        { "state": "invalid-state" }
                    ]
                }
            ],
            "release_branches": ["changeset-release/*"],
            "labels": [{ "name": "should-not-be-emitted" }],
            "extra_unknown": 42
        });

        let built = build_project_json(&raw, "core");
        let obj = built.as_object().expect("project JSON object");
        assert_eq!(obj.len(), 5);
        assert!(obj.get("labels").is_none());
        assert!(obj.get("extra_unknown").is_none());
        assert_eq!(obj["id"], json!("core"));
        assert_eq!(obj["name"], json!("Core App"));
        assert_eq!(obj["repositories"], json!(["acme/web", "acme/api"]));
        assert_eq!(
            obj["lanes"],
            json!([{
                "name": "Ready",
                "sources": [{ "label": "ready" }, { "state": "issue-open" }]
            }])
        );
        assert_eq!(obj["release_branches"], json!(["changeset-release/*"]));

        // Omitting empty release_branches
        let minimal = build_project_json(
            &json!({
                "name": "Minimal",
                "repositories": ["acme/web"],
                "lanes": [],
                "release_branches": []
            }),
            "min",
        );
        let min_obj = minimal.as_object().expect("minimal object");
        assert!(min_obj.get("release_branches").is_none());
    }

    #[test]
    fn project_settings_maintainer_sees_read_only_identity_and_editable_lanes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-proj-test"), Some(tx));
        state.route = Route::ProjectSettings {
            project: "core".to_owned(),
        };
        state.session_loaded = true;
        state.session_permissions = vec![PermissionGrant {
            permission: "maintain".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }];
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core Platform".to_owned(),
                repositories: vec!["acme/core".to_owned()],
                lanes: vec![ConfigLaneView {
                    name: "Ready".to_owned(),
                    sources: vec![ConfigLaneSourceView::Label {
                        label: "ready".to_owned(),
                    }],
                }],
                labels: Vec::new(),
                release_branches: Vec::new(),
            }],
            repositories: vec![
                RepositoryConfigView {
                    name: "acme/core".to_owned(),
                    tags: vec!["backend".to_owned()],
                    lanes: Vec::new(),
                    declared_labels: Vec::new(),
                    loops: Vec::new(),
                },
                RepositoryConfigView {
                    name: "acme/unassigned".to_owned(),
                    tags: Vec::new(),
                    lanes: Vec::new(),
                    declared_labels: Vec::new(),
                    loops: Vec::new(),
                },
            ],
            ..ConfigurationView::default()
        });
        state.config_catalog.repo_labels.insert(
            "acme/core".to_owned(),
            vec![RepositoryLabelView {
                name: "in-progress".to_owned(),
                color: "0e8a16".to_owned(),
                description: None,
            }],
        );
        state.entity_editor.kind = "project".to_owned();
        state.entity_editor.identifier = "core".to_owned();
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("project", "core"),
            value: json!({
                "id": "core",
                "name": "Core Platform",
                "repositories": ["acme/core"],
                "lanes": [{ "name": "Ready", "sources": [{ "label": "ready" }] }]
            }),
            text: "id: core\nname: Core Platform\n".to_owned(),
            number: 3,
            quarantine: None,
            can: None,
        });
        state.entity_editor.form_value = state
            .entity_editor
            .entity
            .as_ref()
            .expect("entity")
            .value
            .clone();

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col().w(1024.0).h(1300.0).child(settings_view(
                state,
                "core",
                &state.theme,
                &mut overlays,
            ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 1300.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts
            .iter()
            .any(|t| t.contains("Only instance administrators can rename projects")));
        assert!(texts.iter().any(|t| t.contains("Core Platform")));
        assert!(texts.iter().any(|t| t.contains("acme/core")));
        assert!(texts.iter().any(|t| t.contains("in-progress")));
        // Non-admin cannot add repositories, so unassigned picker is absent
        assert!(rt.find("project-add-repo-core-acme_unassigned").is_none());
        // Non-admin maintainer CAN add lanes and toggle states
        assert!(rt.find("project-add-lane-top-core").is_some());

        rt.click("project-lane-state-core-0-pr-open");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.dirty);

        rt.click("entity-save-project-core");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected SaveConfigurationEntity");
        match cmd {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "project");
                assert_eq!(identifier, "core");
                let val = replacement.value.expect("json value");
                assert_eq!(
                    val["lanes"][0]["sources"],
                    json!([{ "label": "ready" }, { "state": "pr-open" }])
                );
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }

    #[test]
    fn new_project_wizard_adds_unassigned_repo_and_dispatches_strict_create_save() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-new-proj-test"), Some(tx));
        state.route = Route::NewProject;
        state.configuration = Some(ConfigurationView {
            repositories: vec![RepositoryConfigView {
                name: "acme/fresh".to_owned(),
                tags: Vec::new(),
                lanes: Vec::new(),
                declared_labels: Vec::new(),
                loops: Vec::new(),
            }],
            ..ConfigurationView::default()
        });
        state.entity_editor.start_create("project", None, None);
        state.entity_editor.identifier = "mobile".to_owned();
        state.entity_editor.create_head = Some(5);
        state.entity_editor.create_step = crate::state::CreateEntityStep::Form;
        state.entity_editor.form_value = json!({ "id": "mobile", "name": "Mobile", "repositories": [], "lanes": [] });

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col().w(1024.0).h(1200.0).child(super::new_project_view(
                state,
                &state.theme,
                &mut overlays,
            ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        rt.click("project-add-repo-mobile-acme_fresh");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.entity_editor.form_value["repositories"],
            json!(["acme/fresh"])
        );
        // Adding repo also triggers lazy LoadRepositoryLabels for the added repository.
        match rx.try_recv().expect("expected LoadRepositoryLabels") {
            AppCommand::LoadRepositoryLabels { repository } => {
                assert_eq!(repository, "acme/fresh");
            }
            _ => panic!("expected LoadRepositoryLabels"),
        }

        rt.click("entity-save-project-mobile");
        rt.frame(1.0 / 60.0);
        match rx.try_recv().expect("expected SaveConfigurationEntity") {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "project");
                assert_eq!(identifier, "mobile");
                assert_eq!(replacement.expected, 5);
                let val = replacement.value.expect("project create payload");
                assert_eq!(
                    val,
                    json!({
                        "id": "mobile",
                        "name": "Mobile",
                        "repositories": ["acme/fresh"],
                        "lanes": []
                    })
                );
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }
}
