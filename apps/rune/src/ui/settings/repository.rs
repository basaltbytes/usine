//! Project and Instance Repository configuration views (`Route::ProjectRepository`,
//! `Route::InstanceRepository`).

use std::collections::HashSet;

use rune::{Color, Cursor, El, TextEdit, col, el, row, text};
use rune_kit::TextInput;
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{ConfigProjectView, LabelStateView, RepositoryConfigView};
use usine_rune_core::flow::parse_hex_rgb;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, rgb};
use crate::ui::components::{github_label_chip, repository_mark_with_pixels};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EntityEditorConfig, choice_pills, dispatch_entity_save, entity_editor_shell, fact_row,
    field_block, field_divider, field_problem, settings_card, settings_page, status_pill,
};
use crate::ui::settings::tabs::{instance_settings_tabs, project_settings_tabs};

const VALID_MERGE_METHODS: &[&str] = &["merge", "squash", "rebase"];

// ---------------------------------------------------------------------------
// Form-value helpers & strict JSON serialization
// ---------------------------------------------------------------------------

fn ensure_repo_object<'a>(state: &'a mut AppState, name: &str) -> &'a mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value = json!({
            "name": name,
            "tags": [],
        });
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized to a JSON object"),
    }
}

fn form_repo_tags(form: &Value) -> Vec<String> {
    form.get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_comma_tags(raw: &str) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn form_merge_method(form: &Value) -> String {
    form.get("merge_method")
        .and_then(Value::as_str)
        .filter(|m| VALID_MERGE_METHODS.contains(m))
        .unwrap_or("")
        .to_owned()
}

/// Builds the strict `ManagedRepoFromYaml` JSON payload for
/// `PUT /api/configuration/entities/repository/:name`.
///
/// Emits only `name`, `tags`, and optional `merge_method` (omitted when Default/unset so strict
/// `onExcessProperty: "error"` validation accepts the payload).
pub(crate) fn build_repository_json(form: &Value, name: &str) -> Value {
    let mut out = Map::new();
    out.insert("name".to_owned(), Value::String(name.trim().to_owned()));

    let mut seen: HashSet<String> = HashSet::new();
    let tags: Vec<Value> = form_repo_tags(form)
        .into_iter()
        .filter_map(|t| {
            let trimmed = t.trim().to_owned();
            (!trimmed.is_empty() && seen.insert(trimmed.clone())).then_some(Value::String(trimmed))
        })
        .collect();
    out.insert("tags".to_owned(), Value::Array(tags));

    let method = form_merge_method(form);
    if !method.is_empty() {
        out.insert("merge_method".to_owned(), Value::String(method));
    }

    Value::Object(out)
}

// ---------------------------------------------------------------------------
// Configuration lookup helpers
// ---------------------------------------------------------------------------

fn find_repo_config<'a>(state: &'a AppState, repository: &str) -> Option<&'a RepositoryConfigView> {
    state
        .configuration
        .as_ref()?
        .repositories
        .iter()
        .find(|r| r.name.eq_ignore_ascii_case(repository))
}

fn find_owner_project<'a>(state: &'a AppState, repository: &str) -> Option<&'a ConfigProjectView> {
    state
        .configuration
        .as_ref()?
        .projects
        .iter()
        .find(|p| p.repositories.iter().any(|r| r.eq_ignore_ascii_case(repository)))
}

fn loop_project_for_link(loop_name: &str, fallback_project: Option<&str>) -> Option<String> {
    if let Some((proj, _)) = loop_name.split_once('/')
        && !proj.is_empty()
    {
        return Some(proj.to_owned());
    }
    fallback_project.map(ToOwned::to_owned)
}

// ---------------------------------------------------------------------------
// Repository Configuration Cards
// ---------------------------------------------------------------------------

fn repository_identity_header(state: &AppState, repository: &str, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .gap(10.0)
        .center_y()
        .child(repository_mark_with_pixels(
            repository,
            20.0,
            state.owner_avatar_pixels(repository),
            theme,
        ))
        .child(
            row()
                .h(24.0)
                .px(8.0)
                .center_y()
                .radius(4.0)
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(repository.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.text),
                ),
        )
}

fn repository_form_card(state: &AppState, repository: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let safe_repo = sanitize_key_segment(repository);
    let busy = ed.saving;

    let tags_key = "repository.tags".to_owned();
    let current_tags = form_repo_tags(&ed.form_value);
    let seed_tags_str = current_tags.join(", ");
    let tags_edit = ed
        .form_inputs
        .get(&tags_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(seed_tags_str.clone()));

    let tags_key_edit = tags_key.clone();
    let tags_key_change = tags_key.clone();
    let repo_for_tags = repository.to_owned();

    let tags_input = TextInput::new(&tags_edit)
        .placeholder("e.g. backend, rust, critical")
        .width(None)
        .invalid(field_problem(state, "tags").is_some())
        .read_only(busy)
        .on_edit(move |s: &mut AppState| {
            let current = form_repo_tags(&s.entity_editor.form_value).join(", ");
            s.entity_editor
                .form_inputs
                .entry(tags_key_edit.clone())
                .or_insert_with(|| TextEdit::new(current))
        })
        .on_change(move |s: &mut AppState, _| {
            let raw = s.entity_editor.form_input(&tags_key_change).text.clone();
            let parsed = parse_comma_tags(&raw);
            let obj = ensure_repo_object(s, &repo_for_tags);
            obj.insert(
                "tags".to_owned(),
                Value::Array(parsed.into_iter().map(Value::String).collect()),
            );
            s.entity_editor.dirty = true;
        })
        .build(&theme.kit)
        .key(format!("repo-tags-input-{safe_repo}"));

    let mut tags_control = col().w_full().gap(8.0).child(tags_input);
    if !current_tags.is_empty() {
        let mut preview = row().w_full().gap(6.0).flex_wrap().center_y();
        for tag in &current_tags {
            preview = preview.child(status_pill(tag, theme.colors.sapphire, theme));
        }
        tags_control = tags_control.child(preview);
    }

    let merge_options = vec![
        (String::new(), "Default".to_owned()),
        ("merge".to_owned(), "merge".to_owned()),
        ("squash".to_owned(), "squash".to_owned()),
        ("rebase".to_owned(), "rebase".to_owned()),
    ];
    let selected_method = form_merge_method(&ed.form_value);
    let repo_for_method = repository.to_owned();
    let merge_pills = choice_pills(
        &format!("repo-merge-method-{safe_repo}"),
        &merge_options,
        &selected_method,
        busy,
        move |s: &mut AppState, val: String| {
            let obj = ensure_repo_object(s, &repo_for_method);
            if val.is_empty() {
                obj.remove("merge_method");
            } else {
                obj.insert("merge_method".to_owned(), Value::String(val));
            }
            s.entity_editor.dirty = true;
        },
        theme,
    );

    let body = col()
        .w_full()
        .gap(14.0)
        .child(fact_row(
            "Repository",
            repository_identity_header(state, repository, theme),
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Tags (comma-separated)",
            Some("Loop selectors can target this repository by matching any declared tag."),
            field_problem(state, "tags"),
            tags_control,
            theme,
        ))
        .child(field_divider(theme))
        .child(field_block(
            "Merge method",
            Some("Default prefers squash if GitHub allows it, otherwise merge, then rebase."),
            field_problem(state, "merge_method"),
            merge_pills,
            theme,
        ));

    settings_card(
        "Repository configuration",
        Some("Selector tags and pull request merge preference."),
        None,
        body,
        theme,
    )
}

fn repository_read_card(
    state: &AppState,
    repository: &str,
    repo_cfg: Option<&RepositoryConfigView>,
    theme: &UsineTheme,
) -> El {
    let tags = repo_cfg
        .map(|r| r.tags.clone())
        .unwrap_or_else(|| form_repo_tags(&state.entity_editor.form_value));
    let merge_method = form_merge_method(&state.entity_editor.form_value);

    let tags_el = if tags.is_empty() {
        text("None")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0)
    } else {
        let mut r = row().gap(6.0).flex_wrap().center_y();
        for t in tags {
            r = r.child(status_pill(&t, theme.colors.sapphire, theme));
        }
        r
    };

    let merge_label = if merge_method.is_empty() {
        "Default (squash → merge → rebase)".to_owned()
    } else {
        merge_method
    };

    settings_card(
        "Repository configuration",
        None,
        None,
        col()
            .w_full()
            .gap(4.0)
            .child(fact_row(
                "Repository",
                repository_identity_header(state, repository, theme),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row("Tags", tags_el, theme))
            .child(field_divider(theme))
            .child(fact_row(
                "Merge method",
                text(merge_label)
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
                theme,
            )),
        theme,
    )
}

fn label_status_pill(label: &LabelStateView, theme: &UsineTheme) -> El {
    let (msg, tone) = if let Some(failure) = &label.failure {
        let m = failure
            .get("message")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Sync failed");
        (m, theme.colors.run_failed)
    } else {
        match label.on_github {
            Some(true) => ("On GitHub", theme.colors.run_succeeded),
            Some(false) if label.declared => {
                ("Missing on GitHub (created at next poll)", theme.colors.warning)
            }
            Some(false) => ("Missing on GitHub", theme.colors.warning),
            None => ("Not polled yet", theme.colors.subtext0),
        }
    };
    row()
        .h(22.0)
        .px(8.0)
        .shrink()
        .min_w(0.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone.alpha(0.32))
        .help(msg.to_owned())
        .child(
            text(msg.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

fn hex_swatch_el(hex_opt: Option<&str>, theme: &UsineTheme) -> El {
    let Some(raw) = hex_opt.filter(|s| !s.trim().is_empty()) else {
        return text("—")
            .font(theme.mono_sm())
            .color(theme.colors.overlay0);
    };
    let clean = raw.trim().trim_start_matches('#');
    let dot_color = parse_hex_rgb(clean)
        .map(|(r, g, b)| rgb(r, g, b))
        .unwrap_or(theme.colors.surface2);

    row()
        .gap(6.0)
        .center_y()
        .shrink_by(0.0)
        .child(
            el().size(10.0, 10.0)
                .radius(5.0)
                .fill(dot_color)
                .border(1.0, Color::WHITE.alpha(0.18))
                .a11y_hidden(),
        )
        .child(
            text(format!("#{clean}"))
                .font(theme.mono_sm())
                .color(theme.colors.subtext1),
        )
}

fn facts_and_labels_section(
    state: &AppState,
    repository: &str,
    repo_cfg: Option<&RepositoryConfigView>,
    owner_project: Option<&ConfigProjectView>,
    theme: &UsineTheme,
) -> El {
    let safe_repo = sanitize_key_segment(repository);

    // Project assignment fact
    let project_val = if let Some(proj) = owner_project {
        let proj_id_settings = proj.id.clone();
        let proj_id_board = proj.id.clone();
        row()
            .gap(10.0)
            .center_y()
            .flex_wrap()
            .child(
                row()
                    .key(format!("repo-fact-project-{safe_repo}"))
                    .role("link")
                    .px(6.0)
                    .py(2.0)
                    .radius(4.0)
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.mauve.alpha(0.14))
                    .on_press(move |s: &mut AppState| {
                        s.request_navigate(Route::ProjectSettings {
                            project: proj_id_settings.clone(),
                        });
                    })
                    .child(
                        text(proj.name.clone())
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.mauve),
                    ),
            )
            .child(
                row()
                    .key(format!("repo-fact-board-{safe_repo}"))
                    .role("link")
                    .px(6.0)
                    .py(2.0)
                    .radius(4.0)
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(Color::WHITE.alpha(0.06))
                    .on_press(move |s: &mut AppState| {
                        s.request_navigate(Route::Board {
                            project: proj_id_board.clone(),
                        });
                    })
                    .child(
                        text("Open board")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext1),
                    ),
            )
    } else {
        status_pill("Unassigned", theme.colors.subtext0, theme)
    };

    // Matching loops fact
    let fallback_proj_id = owner_project.map(|p| p.id.as_str());
    let loops = repo_cfg.map(|r| r.loops.as_slice()).unwrap_or(&[]);
    let loops_val = if loops.is_empty() {
        text("Not selected by any loop")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0)
    } else {
        let mut list = row().gap(6.0).flex_wrap().center_y();
        for (idx, lp) in loops.iter().enumerate() {
            if let Some(target_proj) = loop_project_for_link(lp, fallback_proj_id) {
                let lp_name = lp.clone();
                list = list.child(
                    row()
                        .key(format!("repo-fact-loop-{safe_repo}-{idx}"))
                        .role("link")
                        .h(22.0)
                        .px(8.0)
                        .center_y()
                        .radius(999.0)
                        .fill(theme.colors.mauve.alpha(0.12))
                        .border(1.0, theme.colors.mauve.alpha(0.32))
                        .cursor(Cursor::Pointer)
                        .focusable(true)
                        .hover_fill(theme.colors.mauve.alpha(0.20))
                        .on_press(move |s: &mut AppState| {
                            s.selected_loop = Some(lp_name.clone());
                            s.request_navigate(Route::Loops {
                                project: target_proj.clone(),
                            });
                        })
                        .child(
                            text(lp.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.mauve),
                        ),
                );
            } else {
                list = list.child(status_pill(lp, theme.colors.subtext1, theme));
            }
        }
        list
    };

    let facts_card = settings_card(
        "Repository facts",
        Some("Project assignment and loops matching this repository."),
        None,
        col()
            .w_full()
            .gap(4.0)
            .child(fact_row("Project", project_val, theme))
            .child(field_divider(theme))
            .child(fact_row("Loops", loops_val, theme)),
        theme,
    );

    // Declared labels managed by usine
    let declared = repo_cfg
        .map(|r| r.declared_labels.as_slice())
        .unwrap_or(&[]);
    let live_count = state
        .config_catalog
        .repo_labels
        .get(repository)
        .map(Vec::len);

    let aside = live_count.map(|n| {
        status_pill(
            &format!("{n} on GitHub"),
            theme.colors.subtext0,
            theme,
        )
    });

    let labels_body = if declared.is_empty() {
        text("No declared labels for this repository.")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(540.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        row().grow(1.2).min_w(140.0).child(
                            text("Label")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(104.0).shrink_by(0.0).child(
                            text("Color")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().grow(1.0).min_w(160.0).justify_end().child(
                            text("Status")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    ),
            );

        for (idx, lbl) in declared.iter().enumerate() {
            let mut r = row()
                .key(format!("repo-declared-label-{safe_repo}-{idx}"))
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(12.0)
                .center_y()
                .child(
                    col()
                        .grow(1.2)
                        .shrink()
                        .min_w(140.0)
                        .gap(3.0)
                        .child(row().child(github_label_chip(
                            &lbl.name,
                            lbl.color.as_deref(),
                            theme,
                        )))
                        .children(
                            lbl.description
                                .as_deref()
                                .filter(|d| !d.trim().is_empty())
                                .map(|desc| {
                                    text(desc.to_owned())
                                        .font(theme.kit.ty.small)
                                        .color(theme.colors.subtext0)
                                        .wrap()
                                }),
                        ),
                )
                .child(
                    row()
                        .w(104.0)
                        .shrink_by(0.0)
                        .center_y()
                        .child(hex_swatch_el(lbl.color.as_deref(), theme)),
                )
                .child(
                    row()
                        .grow(1.0)
                        .shrink()
                        .min_w(160.0)
                        .justify_end()
                        .center_y()
                        .child(label_status_pill(lbl, theme)),
                );
            if idx + 1 < declared.len() {
                r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(r);
        }
        col()
            .key(format!("repo-declared-labels-table-{safe_repo}"))
            .w_full()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.42))
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner))
    };

    let labels_card = settings_card(
        "Labels usine manages",
        Some("Declared project labels synced to GitHub for this repository."),
        aside,
        labels_body,
        theme,
    );

    col()
        .w_full()
        .gap(16.0)
        .child(facts_card)
        .child(labels_card)
}

fn repository_detail_page(
    state: &AppState,
    project: Option<&str>,
    repository: &str,
    theme: &UsineTheme,
) -> El {
    let safe_repo = sanitize_key_segment(repository);
    let repo_cfg = find_repo_config(state, repository);
    let owner_project = find_owner_project(state, repository);
    let canonical_name = repo_cfg
        .map(|r| r.name.as_str())
        .unwrap_or(repository);

    let is_admin = state.is_admin();
    let history_route = match project {
        Some(proj) if is_admin || state.can("maintain", Some(proj)) => Some(Route::ProjectHistory {
            project: proj.to_owned(),
        }),
        None if is_admin => Some(Route::InstanceHistory),
        _ => None,
    };

    let mut references = Vec::new();
    if let Some(proj) = owner_project {
        references.push(format!("project:{}", proj.id));
    }
    if let Some(rc) = repo_cfg {
        for lp in &rc.loops {
            references.push(lp.clone());
        }
    }

    let cfg = EntityEditorConfig {
        title: canonical_name.to_owned(),
        subtitle: Some("Repository selector tags, merge method, and managed labels".to_owned()),
        file_path: None,
        kind: "repository".to_owned(),
        identifier: canonical_name.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route,
        references,
        allow_text_toggle: true,
    };

    let form_body = repository_form_card(state, canonical_name, theme);
    let read_body = repository_read_card(state, canonical_name, repo_cfg, theme);
    let repo_for_save = canonical_name.to_owned();

    let editor = entity_editor_shell(
        state,
        &cfg,
        Some(read_body),
        form_body,
        move |s: &mut AppState| {
            let payload = build_repository_json(&s.entity_editor.form_value, &repo_for_save);
            dispatch_entity_save(s, "repository", &repo_for_save, Some(payload), None);
        },
        theme,
    );

    let page_content = col()
        .key(format!("repo-detail-content-{safe_repo}"))
        .w_full()
        .gap(20.0)
        .child(editor)
        .child(facts_and_labels_section(
            state,
            canonical_name,
            repo_cfg,
            owner_project,
            theme,
        ));

    let tabs = match project {
        Some(proj) => project_settings_tabs(state, proj, theme),
        None => instance_settings_tabs(state, theme),
    };
    let page_key = match project {
        Some(proj) => format!("project-repo-page-{}-{safe_repo}", sanitize_key_segment(proj)),
        None => format!("instance-repo-page-{safe_repo}"),
    };
    let scroll_key = match project {
        Some(proj) => format!(
            "project-repo-scroll-{}-{safe_repo}",
            sanitize_key_segment(proj)
        ),
        None => format!("instance-repo-scroll-{safe_repo}"),
    };

    col()
        .key(page_key)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(tabs)
        .child(settings_page(&scroll_key, 920.0, page_content, theme))
}

// ---------------------------------------------------------------------------
// Public Entrypoints
// ---------------------------------------------------------------------------

/// Renders `Route::ProjectRepository`.
pub fn project_repository_view(
    state: &AppState,
    project: &str,
    repository: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    repository_detail_page(state, Some(project), repository, theme)
}

/// Renders `Route::InstanceRepository`.
pub fn instance_repository_view(
    state: &AppState,
    repository: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    repository_detail_page(state, None, repository, theme)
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
        LabelStateView, RepositoryConfigView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{build_repository_json, project_repository_view};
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
    fn build_repository_json_omits_default_merge_method_and_excess_properties() {
        let default_payload = build_repository_json(
            &json!({
                "name": "acme/web",
                "tags": ["frontend", "frontend", " ", "ts"],
                "lanes": [{ "name": "legacy" }],
                "extra": true
            }),
            "acme/web",
        );
        let obj = default_payload.as_object().expect("repo json");
        assert_eq!(obj.len(), 2);
        assert_eq!(obj["name"], json!("acme/web"));
        assert_eq!(obj["tags"], json!(["frontend", "ts"]));
        assert!(obj.get("merge_method").is_none());
        assert!(obj.get("lanes").is_none());
        assert!(obj.get("extra").is_none());

        let with_method = build_repository_json(
            &json!({
                "name": "acme/web",
                "tags": [],
                "merge_method": "squash"
            }),
            "acme/web",
        );
        let obj2 = with_method.as_object().expect("repo json with method");
        assert_eq!(obj2.len(), 3);
        assert_eq!(obj2["merge_method"], json!("squash"));
    }

    #[test]
    fn project_repository_view_renders_declared_labels_and_saves_merge_method() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-repo-test"), Some(tx));
        state.route = Route::ProjectRepository {
            project: "core".to_owned(),
            repository: "acme/web".to_owned(),
        };
        state.configuration = Some(ConfigurationView {
            projects: vec![ConfigProjectView {
                id: "core".to_owned(),
                name: "Core".to_owned(),
                repositories: vec!["acme/web".to_owned()],
                lanes: Vec::new(),
                labels: Vec::new(),
                release_branches: Vec::new(),
            }],
            repositories: vec![RepositoryConfigView {
                name: "acme/web".to_owned(),
                tags: vec!["ui".to_owned()],
                lanes: Vec::new(),
                declared_labels: vec![LabelStateView {
                    name: "ready".to_owned(),
                    on_github: Some(true),
                    color: Some("0e8a16".to_owned()),
                    description: Some("Ready for pickup".to_owned()),
                    declared: true,
                    failure: None,
                }],
                loops: vec!["core/build".to_owned()],
            }],
            ..ConfigurationView::default()
        });
        state.entity_editor.kind = "repository".to_owned();
        state.entity_editor.identifier = "acme/web".to_owned();
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("repository", "acme/web"),
            value: json!({ "name": "acme/web", "tags": ["ui"] }),
            text: "name: acme/web\ntags:\n  - ui\n".to_owned(),
            number: 2,
            quarantine: None,
            can: None,
        });
        state.entity_editor.form_value = json!({ "name": "acme/web", "tags": ["ui"] });

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col().w(1024.0).h(900.0).child(project_repository_view(
                state,
                "core",
                "acme/web",
                &state.theme,
                &mut overlays,
            ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("Labels usine manages")));
        assert!(texts.iter().any(|t| t.contains("ready")));
        assert!(texts.iter().any(|t| t.contains("#0e8a16")));
        assert!(texts.iter().any(|t| t.contains("On GitHub")));

        rt.click("repo-merge-method-acme_web-rebase");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.entity_editor.form_value["merge_method"], json!("rebase"));

        rt.click("entity-save-repository-acme_web");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected SaveConfigurationEntity");
        match cmd {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "repository");
                assert_eq!(identifier, "acme/web");
                let val = replacement.value.expect("json payload");
                assert_eq!(
                    val,
                    json!({ "name": "acme/web", "tags": ["ui"], "merge_method": "rebase" })
                );
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }

    #[test]
    fn instance_repository_view_renders_read_only_for_non_admin_and_unassigned_fact() {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-repo-ro-test"), None);
        state.route = Route::InstanceRepository {
            repository: "acme/orphan".to_owned(),
        };
        state.session_loaded = true;
        state.session_permissions = vec![usine_rune_core::api::types::PermissionGrant {
            permission: "read".to_owned(),
            scope: usine_rune_core::api::types::PermissionScope::Instance,
        }];
        state.configuration = Some(ConfigurationView {
            repositories: vec![RepositoryConfigView {
                name: "acme/orphan".to_owned(),
                tags: vec!["tools".to_owned()],
                lanes: Vec::new(),
                declared_labels: Vec::new(),
                loops: Vec::new(),
            }],
            ..ConfigurationView::default()
        });
        state.entity_editor.kind = "repository".to_owned();
        state.entity_editor.identifier = "acme/orphan".to_owned();
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("repository", "acme/orphan"),
            value: json!({ "name": "acme/orphan", "tags": ["tools"] }),
            text: "name: acme/orphan\n".to_owned(),
            number: 1,
            quarantine: None,
            can: None,
        });
        state.entity_editor.form_value = json!({ "name": "acme/orphan", "tags": ["tools"] });

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col()
                .w(1024.0)
                .h(900.0)
                .child(super::instance_repository_view(
                    state,
                    "acme/orphan",
                    &state.theme,
                    &mut overlays,
                ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("Unassigned")));
        assert!(texts.iter().any(|t| t.contains("tools")));
        assert!(rt.find("entity-save-repository-acme_orphan").is_none());
    }
}
