//! Unassigned repositories listing and repository registration picker.

use std::collections::HashSet;

use rune::{Cursor, El, ScrollSpec, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, ScrollBar, TextInput};
use usine_rune_core::api::types::RepositoryConfigView;
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{repository_mark_with_pixels, usine_mark_running_el};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::palette::page;
use crate::ui::settings::editor::{field_block, settings_card, status_pill};

const MANUAL_REPO_INPUT_KEY: &str = "_repo_picker.manual";

pub(crate) fn unassigned_repositories(state: &AppState) -> Vec<&RepositoryConfigView> {
    let Some(cfg) = &state.configuration else {
        return Vec::new();
    };
    let assigned: HashSet<String> = cfg
        .projects
        .iter()
        .flat_map(|p| p.repositories.iter().map(|r| r.to_ascii_lowercase()))
        .collect();
    cfg.repositories
        .iter()
        .filter(|repo| !assigned.contains(&repo.name.to_ascii_lowercase()))
        .collect()
}

fn is_valid_owner_repo(value: &str) -> bool {
    let trimmed = value.trim();
    let Some((owner, repo)) = trimmed.split_once('/') else {
        return false;
    };
    !owner.is_empty()
        && !repo.is_empty()
        && !repo.contains('/')
        && !owner.chars().any(char::is_whitespace)
        && !repo.chars().any(char::is_whitespace)
}

fn dispatch_register_repository(state: &mut AppState, repo_name: String) {
    let trimmed = repo_name.trim().to_owned();
    if !is_valid_owner_repo(&trimmed) {
        state.config_catalog.add_repo_error =
            Some("Enter a repository in owner/repo format.".to_owned());
        return;
    }
    state.config_catalog.adding_repo = true;
    state.config_catalog.add_repo_error = None;
    state.send(AppCommand::RegisterConfigurationRepository {
        repository: trimmed,
    });
}

pub(crate) fn repository_picker(state: &AppState, theme: &UsineTheme) -> (Option<El>, Option<El>) {
    if !state.is_admin() {
        return (None, None);
    }
    let catalog = &state.config_catalog;
    let picker_open = catalog.creating_repo_picker_open;

    let toggle = |s: &mut AppState| {
        let next_open = !s.config_catalog.creating_repo_picker_open;
        s.config_catalog.creating_repo_picker_open = next_open;
        s.config_catalog.add_repo_error = None;
        if next_open {
            s.config_catalog.selected_new_repo = None;
            s.entity_editor.form_inputs.remove(MANUAL_REPO_INPUT_KEY);
            s.config_catalog.available_repos_loading = true;
            s.send(AppCommand::LoadConfigurationRepositories);
        }
    };
    let enabled = picker_open
        || page::permitted(
            "New repository",
            state
                .session_can
                .as_ref()
                .map(|can| &can.create_entity.repository),
        );
    let header_action = {
        Button::new(if picker_open {
            "Close"
        } else {
            "New repository"
        })
        .icon(if picker_open {
            &icons::CLOSE
        } else {
            &icons::PLUS
        })
        .variant(if picker_open {
            ButtonVariant::Ghost
        } else {
            ButtonVariant::Outline
        })
        .control_size(ControlSize::Small)
        .disabled(!enabled)
        .on_press(if picker_open || !enabled {
            toggle
        } else {
            page::action("New repository", toggle)
        })
        .build(&theme.kit)
        .key("instance-new-repo-toggle")
    };
    if picker_open {
        let registered: HashSet<String> = state
            .configuration
            .as_ref()
            .map(|cfg| {
                cfg.repositories
                    .iter()
                    .map(|r| r.name.to_ascii_lowercase())
                    .collect()
            })
            .unwrap_or_default();

        let candidates: Vec<&String> = catalog
            .available_repos
            .iter()
            .filter(|name| !registered.contains(&name.to_ascii_lowercase()))
            .collect();

        let mut picker = col()
            .key("instance-new-repo-picker")
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.surface0.alpha(0.35))
            .border(1.0, theme.colors.border_subtle)
            .child(
                text("Register a repository")
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text),
            );

        if catalog.available_repos_loading && candidates.is_empty() {
            picker = picker.child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(usine_mark_running_el(14.0, theme))
                    .child(
                        text("Loading GitHub installation repositories…")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0),
                    ),
            );
        }

        if let Some(err) = &catalog.available_repos_error {
            picker = picker.child(
                Callout::warning()
                    .title("Could not load installation repositories")
                    .description(err.clone())
                    .build(&theme.kit)
                    .key("instance-repo-catalog-error"),
            );
        }

        if !candidates.is_empty() {
            let mut list = col().w_full().gap(4.0);
            for repo_name in candidates {
                let selected = catalog
                    .selected_new_repo
                    .as_deref()
                    .is_some_and(|sel| sel.eq_ignore_ascii_case(repo_name));
                let repo_pick = repo_name.clone();
                let safe_repo = sanitize_key_segment(repo_name);
                let mut item = row()
                    .key(format!("instance-repo-candidate-{safe_repo}"))
                    .role("option")
                    .w_full()
                    .px(8.0)
                    .py(6.0)
                    .gap(8.0)
                    .center_y()
                    .justify_between()
                    .radius(theme.kit.radius.sm)
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .fill(if selected {
                        theme.colors.mauve.alpha(0.14)
                    } else {
                        theme.colors.mantle
                    })
                    .border(
                        1.0,
                        if selected {
                            tone_border(theme.colors.mauve)
                        } else {
                            theme.colors.border_subtle
                        },
                    )
                    .hover_fill(theme.colors.surface0)
                    .on_press(move |s: &mut AppState| {
                        s.config_catalog.selected_new_repo = Some(repo_pick.clone());
                        s.entity_editor.form_inputs.insert(
                            MANUAL_REPO_INPUT_KEY.to_owned(),
                            TextEdit::new(repo_pick.clone()),
                        );
                        s.config_catalog.add_repo_error = None;
                    })
                    .child(
                        row()
                            .gap(8.0)
                            .center_y()
                            .shrink()
                            .min_w(0.0)
                            .child(repository_mark_with_pixels(
                                repo_name,
                                18.0,
                                state.owner_avatar_pixels(repo_name),
                                theme,
                            ))
                            .child(
                                text(repo_name.clone())
                                    .font(theme.mono_sm())
                                    .color(theme.colors.text)
                                    .truncate(),
                            ),
                    );
                if selected {
                    item = item.child(icon(&icons::CHECK, 14.0).color(theme.colors.mauve));
                }
                list = list.child(item);
            }
            picker = picker.child(
                col()
                    .w_full()
                    .max_h(190.0)
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    })
                    .child(list)
                    .scroll_bar_styled(theme.scroll_bar()),
            );
        } else if !catalog.available_repos_loading && catalog.available_repos_error.is_none() {
            picker = picker.child(
                text("All discovered installation repositories are already registered. You can still enter one manually below.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap(),
            );
        }

        let manual_edit = state
            .entity_editor
            .form_inputs
            .get(MANUAL_REPO_INPUT_KEY)
            .cloned()
            .unwrap_or_else(|| {
                TextEdit::new(catalog.selected_new_repo.clone().unwrap_or_default())
            });
        let manual_input = TextInput::new(&manual_edit)
            .placeholder("owner/repository")
            .width(None)
            .read_only(catalog.adding_repo)
            .on_edit(|s: &mut AppState| {
                s.entity_editor
                    .form_input_mut(MANUAL_REPO_INPUT_KEY.to_owned())
            })
            .on_change(|s: &mut AppState, _| {
                let trimmed = s
                    .entity_editor
                    .form_inputs
                    .get(MANUAL_REPO_INPUT_KEY)
                    .map(|e| e.text.trim().to_owned())
                    .unwrap_or_default();
                s.config_catalog.selected_new_repo = (!trimmed.is_empty()).then_some(trimmed);
                s.config_catalog.add_repo_error = None;
            })
            .on_submit(|s: &mut AppState, _| {
                let chosen = s
                    .config_catalog
                    .selected_new_repo
                    .clone()
                    .unwrap_or_else(|| {
                        s.entity_editor
                            .form_inputs
                            .get(MANUAL_REPO_INPUT_KEY)
                            .map(|e| e.text.clone())
                            .unwrap_or_default()
                    });
                if !s.config_catalog.adding_repo {
                    dispatch_register_repository(s, chosen);
                }
            })
            .build(&theme.kit)
            .key("instance-repo-manual-input");

        picker = picker.child(field_block(
            "Repository (owner/repo)",
            None,
            None,
            manual_input,
            theme,
        ));

        if let Some(err) = &catalog.add_repo_error {
            picker = picker.child(
                Callout::danger()
                    .role("alert")
                    .title("Could not register repository")
                    .description(err.clone())
                    .build(&theme.kit)
                    .key("instance-repo-add-error"),
            );
        }

        let selected_candidate = catalog
            .selected_new_repo
            .clone()
            .unwrap_or_else(|| manual_edit.text.trim().to_owned());
        let can_register = is_valid_owner_repo(&selected_candidate) && !catalog.adding_repo;

        picker = picker.child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    Button::new(if catalog.adding_repo {
                        "Registering…"
                    } else {
                        "Register repository"
                    })
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Regular)
                    .disabled(!can_register)
                    .on_press(move |s: &mut AppState| {
                        let chosen =
                            s.config_catalog
                                .selected_new_repo
                                .clone()
                                .unwrap_or_else(|| {
                                    s.entity_editor
                                        .form_inputs
                                        .get(MANUAL_REPO_INPUT_KEY)
                                        .map(|e| e.text.clone())
                                        .unwrap_or_default()
                                });
                        dispatch_register_repository(s, chosen);
                    })
                    .build(&theme.kit)
                    .key("instance-repo-register-btn"),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Regular)
                        .disabled(catalog.adding_repo)
                        .on_press(|s: &mut AppState| {
                            s.config_catalog.creating_repo_picker_open = false;
                            s.config_catalog.selected_new_repo = None;
                            s.config_catalog.add_repo_error = None;
                            s.entity_editor.form_inputs.remove(MANUAL_REPO_INPUT_KEY);
                        })
                        .build(&theme.kit)
                        .key("instance-repo-cancel-btn"),
                ),
        );

        return (Some(header_action), Some(picker));
    }
    (Some(header_action), None)
}

pub(super) fn unassigned_repositories_card(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let is_admin = state.is_admin();
    let unassigned = unassigned_repositories(state);
    if !is_admin && unassigned.is_empty() {
        return None;
    }

    let (header_action, picker) = repository_picker(state, theme);
    let mut body = col()
        .key("instance-unassigned-repos-body")
        .w_full()
        .gap(12.0)
        .children(picker);

    if unassigned.is_empty() {
        body = body.child(
            text("Every registered repository is assigned to a project.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        let mut list = col().w_full().gap(6.0);
        for repo in unassigned {
            let repo_name = repo.name.clone();
            let safe_repo = sanitize_key_segment(&repo.name);
            let mut tags_row = row().gap(6.0).center_y().flex_wrap();
            for tag in &repo.tags {
                tags_row = tags_row.child(status_pill(tag, theme.colors.subtext1, theme));
            }
            let mut item = row()
                .key(format!("instance-unassigned-repo-{safe_repo}"))
                .role("button")
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(12.0)
                .center_y()
                .justify_between()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0.alpha(0.32))
                .border(1.0, theme.colors.border_subtle)
                .hover_fill(theme.colors.surface0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .on_press(move |s: &mut AppState| {
                    s.request_navigate(Route::InstanceRepository {
                        repository: repo_name.clone(),
                    });
                })
                .child(
                    row()
                        .gap(12.0)
                        .center_y()
                        .shrink()
                        .min_w(0.0)
                        .child(repository_mark_with_pixels(
                            &repo.name,
                            20.0,
                            state.owner_avatar_pixels(&repo.name),
                            theme,
                        ))
                        .child(
                            text(repo.name.clone())
                                .font(theme.mono_md())
                                .color(theme.colors.text)
                                .truncate(),
                        ),
                );
            let mut right = row().gap(8.0).center_y().shrink_by(0.0);
            if !repo.tags.is_empty() {
                right = right.child(tags_row);
            }
            right = right.child(icon(&icons::CHEVRON_RIGHT, 14.0).color(theme.colors.subtext0));
            item = item.child(right);
            list = list.child(item);
        }
        body = body.child(list);
    }

    Some(settings_card(
        "Unassigned repositories",
        Some(
            "Registered repositories not attached to a project yet. Add them to a project in Project Settings.",
        ),
        header_action,
        body,
        theme,
    ))
}
