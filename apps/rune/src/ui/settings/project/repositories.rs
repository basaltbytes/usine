use super::{ensure_project_object, form_project_name, form_project_repositories};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{compact_empty_state, repository_mark_with_pixels, surface_card};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    fact_row, field_block, field_divider, field_problem, settings_card, status_pill,
};
use rune::{Color, Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextInput};
use serde_json::Value;
use std::collections::HashSet;
use usine_rune_core::api::types::{RepositoryConfigView, RepositoryLaneSourceView};
use usine_rune_core::commands::AppCommand;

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

pub(super) fn request_missing_repo_labels(state: &mut AppState, repositories: &[String]) {
    for repo in repositories {
        if !state.config_catalog.repo_labels.contains_key(repo)
            && state
                .config_catalog
                .repo_labels_loading
                .insert(repo.clone())
        {
            state.send(AppCommand::LoadRepositoryLabels {
                repository: repo.clone(),
            });
        }
    }
}

pub(super) fn identity_and_repos_card(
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
            s.entity_editor.changed();
        })
        .build(&theme.kit)
        .key(format!("project-name-input-{safe_id}"));

    let mut body = col().w_full().gap(12.0);

    if !can_edit_identity {
        body = body.child(
            surface_card(row(), theme)
                .key(format!("project-admin-only-note-{safe_id}"))
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .child(
                    icon(&icons::INFO, 14.0)
                        .color(theme.colors.subtext0)
                        .a11y_hidden(),
                )
                .child(
                    text(
                        "Only instance administrators can rename projects or change repositories.",
                    )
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
                .radius(theme.kit.radius.xs)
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
        repos_col = repos_col.child(surface_card(row(), theme).w_full().px(12.0).py(8.0).child(
            compact_empty_state(
                "No repositories selected yet. Add at least one registered repository below.",
                theme,
            ),
        ));
    } else {
        let count = selected_repos.len();
        for (idx, repo) in selected_repos.iter().enumerate() {
            let safe_repo = sanitize_key_segment(repo);
            let id_up = project_id.to_owned();
            let id_down = project_id.to_owned();
            let id_rm = project_id.to_owned();

            let mut item_row = surface_card(row(), theme)
                .key(format!("project-repo-row-{safe_id}-{safe_repo}"))
                .w_full()
                .px(8.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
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
                            .variant(IconButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .disabled(identity_locked || idx == 0)
                            .on_press(move |s: &mut AppState| {
                                let mut list =
                                    form_project_repositories(&s.entity_editor.form_value);
                                if idx > 0 && idx < list.len() {
                                    list.swap(idx, idx - 1);
                                    let obj = ensure_project_object(s, &id_up);
                                    obj.insert(
                                        "repositories".to_owned(),
                                        Value::Array(list.into_iter().map(Value::String).collect()),
                                    );
                                    s.entity_editor.changed();
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("project-repo-up-{safe_id}-{idx}")),
                    )
                    .child(
                        IconButton::new(&icons::ARROW_DOWN)
                            .label(format!("Move {repo} down"))
                            .variant(IconButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .disabled(identity_locked || idx + 1 >= count)
                            .on_press(move |s: &mut AppState| {
                                let mut list =
                                    form_project_repositories(&s.entity_editor.form_value);
                                if idx + 1 < list.len() {
                                    list.swap(idx, idx + 1);
                                    let obj = ensure_project_object(s, &id_down);
                                    obj.insert(
                                        "repositories".to_owned(),
                                        Value::Array(list.into_iter().map(Value::String).collect()),
                                    );
                                    s.entity_editor.changed();
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("project-repo-down-{safe_id}-{idx}")),
                    )
                    .child(
                        IconButton::new(&icons::CLOSE)
                            .label(format!("Remove {repo}"))
                            .variant(IconButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .disabled(identity_locked)
                            .on_press(move |s: &mut AppState| {
                                let mut list =
                                    form_project_repositories(&s.entity_editor.form_value);
                                if idx < list.len() {
                                    list.remove(idx);
                                    let obj = ensure_project_object(s, &id_rm);
                                    obj.insert(
                                        "repositories".to_owned(),
                                        Value::Array(list.into_iter().map(Value::String).collect()),
                                    );
                                    s.entity_editor.changed();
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
                    .child(compact_empty_state(
                        "No unassigned registered repositories.",
                        theme,
                    ))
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
                                s.entity_editor.changed();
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

fn label_standing(repo: &RepositoryConfigView) -> (String, bool) {
    let lane_labels = repo
        .lanes
        .iter()
        .flat_map(|lane| &lane.sources)
        .filter_map(|source| match source {
            RepositoryLaneSourceView::Label { label } => Some(label),
            RepositoryLaneSourceView::State { .. } => None,
        });
    let mut labels = repo.declared_labels.iter().chain(lane_labels).peekable();
    if labels.peek().is_none() {
        return ("No labels".to_owned(), false);
    }

    let mut failed = HashSet::new();
    let mut missing = HashSet::new();
    for label in labels {
        let Some(present) = label.on_github else {
            return ("Not polled yet".to_owned(), false);
        };
        if label.failure.is_some() {
            failed.insert(label.name.to_lowercase());
        }
        if !present {
            missing.insert(label.name.to_lowercase());
        }
    }

    let mut problems = Vec::new();
    if !failed.is_empty() {
        problems.push(format!("{} failed", failed.len()));
    }
    if !missing.is_empty() {
        problems.push(format!("{} missing on GitHub", missing.len()));
    }
    if problems.is_empty() {
        ("All on GitHub".to_owned(), false)
    } else {
        (problems.join(", "), true)
    }
}

fn repository_row(identity: El, lanes: El, labels: El, loops: El, action: El) -> El {
    row()
        .w_full()
        .px(8.0)
        .gap(12.0)
        .center_y()
        .child(identity.grow(1.3).min_w(0.0))
        .child(lanes.w(68.0))
        .child(labels.grow(1.0).min_w(0.0))
        .child(loops.grow(1.0).min_w(0.0))
        .child(row().w(104.0).justify_end().child(action))
}

pub(super) fn project_repositories_card(state: &AppState, project: &str, theme: &UsineTheme) -> El {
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

    let (new_repository, picker) = crate::ui::settings::instance::repository_picker(state, theme);
    let mut body = col().w_full().gap(6.0).children(picker);
    if repos.is_empty() {
        body = body.child(compact_empty_state(
            "No repositories belong to this project yet.",
            theme,
        ));
    } else {
        let heading = |name| {
            text(name)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0)
        };
        body = body
            .child(repository_row(
                heading("Repository"),
                heading("Lanes"),
                heading("Labels"),
                heading("Loops"),
                row(),
            ))
            .child(field_divider(theme));
        for (idx, repo) in repos.iter().enumerate() {
            let safe_repo = sanitize_key_segment(&repo.name);
            let target_project = project.to_owned();
            let target_repo = repo.name.clone();

            let mut tags_row = row().gap(4.0).flex_wrap().center_y();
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

            let identity = row()
                .gap(8.0)
                .center_y()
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
                        .gap(2.0)
                        .child(
                            text(repo.name.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .help_when_truncated(repo.name.clone())
                                .truncate(),
                        )
                        .child(tags_row),
                );
            let lanes = if repo.lanes.is_empty() {
                text("Proposed")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
            } else {
                text(repo.lanes.len().to_string())
                    .font(theme.tabular_sm())
                    .color(theme.colors.text)
            };
            let (standing, problem) = label_standing(repo);
            let labels = text(standing)
                .font(theme.kit.ty.small)
                .color(if problem {
                    theme.colors.run_failed
                } else {
                    theme.colors.subtext0
                })
                .wrap();
            let loops = text(if repo.loops.is_empty() {
                "No loop".to_owned()
            } else {
                repo.loops.join(", ")
            })
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .wrap();
            let action = Button::new(if state.is_admin() {
                "Configure"
            } else {
                "View"
            })
            .icon(&icons::CHEVRON_RIGHT)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                s.request_navigate(Route::ProjectRepository {
                    project: target_project.clone(),
                    repository: target_repo.clone(),
                });
            })
            .build(&theme.kit)
            .key(format!("project-repo-configure-{safe_project}-{safe_repo}"));
            let row_el = repository_row(identity, lanes, labels, loops, action)
                .key(format!("project-repo-summary-{safe_project}-{safe_repo}"))
                .py(8.0)
                .radius(theme.kit.radius.sm)
                .hover_fill(Color::WHITE.alpha(0.04));
            body = body.child(row_el);
            if idx + 1 < repos.len() {
                body = body.child(field_divider(theme));
            }
        }
    }

    settings_card(
        "Project repositories",
        Some("Configure selector tags, merge methods, and managed GitHub labels per repository."),
        Some(
            row()
                .gap(8.0)
                .center_y()
                .child(count_badge)
                .children(new_repository),
        ),
        body,
        theme,
    )
}
