//! Configuration entity editor shell, save dispatch, mode switching, and draft management.

use std::rc::Rc;

use rune::{El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, CodeEditor, ControlSize, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::{ConfigurationReplacement, ConfigurationWrite};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::diagnostics::render_quarantine_banner;
use super::text::save_step_label;
use super::{
    EditorLayout, field_block, generate_save_token, render_write_error_banner, settings_card,
    status_pill,
};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{loading_skeleton_panel, usine_mark_running_el};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::palette::page::{self, PageButton};

/// Configuration metadata describing an entity edited through [`entity_editor_shell`].
#[derive(Clone, Debug)]
pub struct EntityEditorConfig {
    pub title: String,
    pub subtitle: Option<String>,
    pub file_path: Option<String>,
    pub kind: String,
    pub identifier: String,
    pub can_edit: bool,
    pub can_delete: bool,
    pub direct_edit: bool,
    pub history_route: Option<Route>,
    pub references: Vec<String>,
    pub allow_text_toggle: bool,
}

/// Returns the first field-level validation message in `state.entity_editor.write_error` whose
/// dot-joined path matches or starts with `path_prefix`, so structured forms can highlight invalid
/// inputs inline.
pub fn field_problem<'a>(state: &'a AppState, path_prefix: &str) -> Option<&'a str> {
    let dotted = format!("{path_prefix}.");
    for problem in &state.entity_editor.draft_problems {
        let path = problem.path_strings().join(".");
        if path == path_prefix || path.starts_with(&dotted) {
            return Some(&problem.message);
        }
    }
    let ConfigurationWriteError::ConfigurationInvalid { problems, .. } =
        state.entity_editor.write_error.as_ref()?
    else {
        return None;
    };
    let dotted_prefix = format!("{path_prefix}.");
    for problem in problems {
        let joined = problem.path_strings().join(".");
        if joined == path_prefix || joined.starts_with(&dotted_prefix) {
            return Some(problem.message.as_str());
        }
    }
    None
}

/// Dispatches `AppCommand::SaveConfigurationEntity` for `(kind, identifier)` using the active
/// editor's `expected` revision, optional `commit_message`, and a freshly generated 16-char hex
/// `save` token, and begins polling `PollConfigurationWrites`.
pub fn dispatch_entity_save(
    state: &mut AppState,
    kind: &str,
    identifier: &str,
    value: Option<Value>,
    text: Option<String>,
) {
    let expected = if state.entity_editor.creating {
        state.entity_editor.create_head.unwrap_or(0)
    } else {
        state.entity_editor.entity.as_ref().map_or(0, |e| e.number)
    };
    let message = {
        let trimmed = state.entity_editor.commit_message.text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    };
    let save_token = generate_save_token();
    state.entity_editor.reset_check();
    state.entity_editor.saving = true;
    state.entity_editor.save_id = Some(save_token.clone());
    state.entity_editor.save_progress = None;
    state.entity_editor.write_error = None;
    state.send(AppCommand::SaveConfigurationEntity {
        kind: kind.to_owned(),
        identifier: identifier.to_owned(),
        replacement: ConfigurationReplacement {
            expected,
            value,
            text,
            message,
            save: Some(save_token),
            position: None,
        },
    });
    state.send(AppCommand::PollConfigurationWrites);
}

pub(super) fn reload_entity_from_latest(state: &mut AppState, kind: &str, identifier: &str) {
    state.entity_editor.reset_check();
    if let Some(latest) = state.entity_editor.conflict_latest.take() {
        state.entity_editor.source_input = TextEdit::new(latest.text.clone());
        state.entity_editor.form_value = latest.value.clone();
        state.entity_editor.form_inputs.clear();
        state.entity_editor.entity = Some(latest);
        state.entity_editor.dirty = false;
        state.entity_editor.write_error = None;
        state.entity_editor.conflict_deleted = false;
        state.entity_editor.load_error = None;
    } else {
        state.entity_editor.dirty = false;
        state.entity_editor.write_error = None;
        state.entity_editor.conflict_deleted = false;
        state.entity_editor.loading = true;
        state.send(AppCommand::LoadConfigurationEntity {
            kind: kind.to_owned(),
            identifier: identifier.to_owned(),
        });
    }
}

fn discard_entity_draft(state: &mut AppState, direct_edit: bool) {
    state.entity_editor.reset_check();
    if let Some(entity) = state.entity_editor.entity.clone() {
        state.entity_editor.source_input = TextEdit::new(entity.text);
        state.entity_editor.form_value = entity.value;
    } else {
        state.entity_editor.restore_template();
    }
    state.entity_editor.form_inputs.clear();
    state.entity_editor.commit_message = TextEdit::default();
    state.entity_editor.dirty = false;
    state.entity_editor.write_error = None;
    state.entity_editor.conflict_latest = None;
    state.entity_editor.conflict_deleted = false;
    if !direct_edit && !state.entity_editor.creating {
        state.entity_editor.editing = false;
    }
}

/// Renders the shared Configuration Entity Editor Shell:
/// - Loading / retryable load error states
/// - Top editor bar (title, mono file path badge, revision badge, View history, Edit/Cancel,
///   Edit as text / Edit as form toggle, Delete)
/// - Quarantine banner when `entity.quarantine` is present
/// - Structured write error & conflict diagnostics (`StaleRevision`, `ConfigurationInvalid`,
///   `RestartRequired`, `ReloadPreflight`, `Other`)
/// - Inline Delete confirmation card with entity references and optional commit message
/// - Structured `form_body` or numbered `CodeEditor` source editor
/// - Bottom Save bar with optional commit message, live `SaveProgress`, Discard, and Save changes
pub fn entity_editor_shell(
    state: &AppState,
    config: &EntityEditorConfig,
    layout: EditorLayout,
    read_body: Option<El>,
    form_body: El,
    on_save: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let safe_id = sanitize_key_segment(&format!("{}-{}", config.kind, config.identifier));

    // 1. Loading & fatal load-error states (when editing an existing entity).
    // When read-only (`!config.can_edit`) and a `read_body` derived from `state.configuration`
    // is available, render it immediately without blocking on or failing from admin-only entity reads.
    let use_readonly_without_entity = !config.can_edit && read_body.is_some();
    if !ed.creating && ed.entity.is_none() && !use_readonly_without_entity {
        if ed.loading {
            return col()
                .key(format!("entity-editor-shell-{safe_id}"))
                .w_full()
                .gap(20.0)
                .child(layout.header(
                    state,
                    &config.title,
                    config.subtitle.as_deref(),
                    None,
                    None,
                    theme,
                ))
                .child(loading_skeleton_panel(
                    "Loading configuration…",
                    &format!("{}: {}", config.kind, config.identifier),
                    4,
                    theme,
                ));
        }
        if let Some(err) = &ed.load_error {
            let retry_kind = config.kind.clone();
            let retry_id = config.identifier.clone();
            return col()
                .key(format!("entity-editor-shell-{safe_id}"))
                .w_full()
                .gap(20.0)
                .child(layout.header(
                    state,
                    &config.title,
                    config.subtitle.as_deref(),
                    None,
                    None,
                    theme,
                ))
                .child(
                    col()
                        .w_full()
                        .gap(12.0)
                        .child(
                            Callout::danger()
                                .role("alert")
                                .title(format!(
                                    "Could not load {} {}",
                                    config.kind, config.identifier
                                ))
                                .description(err.clone())
                                .build(&theme.kit)
                                .key(format!("entity-load-error-{safe_id}")),
                        )
                        .child(
                            row().child(
                                Button::new("Retry")
                                    .icon(&icons::REFRESH)
                                    .variant(ButtonVariant::Outline)
                                    .control_size(ControlSize::Regular)
                                    .on_press(move |s: &mut AppState| {
                                        s.entity_editor.loading = true;
                                        s.entity_editor.load_error = None;
                                        s.send(AppCommand::LoadConfigurationEntity {
                                            kind: retry_kind.clone(),
                                            identifier: retry_id.clone(),
                                        });
                                    })
                                    .build(&theme.kit)
                                    .key(format!("entity-load-retry-{safe_id}")),
                            ),
                        ),
                );
        }
    }

    let capabilities = ed.entity.as_ref().and_then(|entity| entity.can.as_ref());
    let replace = capabilities.map(|can| &can.replace_configuration_entity);
    let delete = capabilities.map(|can| &can.delete_configuration_entity);
    let show_editor = config.can_edit && (config.direct_edit || ed.editing || ed.creating);

    // 2. Top editor bar with file path badge + action buttons.
    let mut actions = row().gap(8.0).center_y().flex_wrap();
    if let Some(history_route) = config.history_route.clone()
        && !ed.creating
    {
        let kind = config.kind.clone();
        let identifier = config.identifier.clone();
        if let Some(revision) = &ed.latest_revision {
            let actor = revision.actor.as_deref().unwrap_or("Local operator");
            let clock = state.live_clocks.bind(
                format!("entity-changed-{safe_id}"),
                &revision.time,
                LiveClockKind::AgoSeconds,
                state.deterministic_now_ms,
            );
            actions = actions.child(
                row()
                    .gap(4.0)
                    .center_y()
                    .shrink()
                    .min_w(0.0)
                    .help(revision.time.clone())
                    .child(
                        text(format!("Changed by {actor} ·"))
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0)
                            .truncate()
                            .shrink()
                            .min_w(0.0),
                    )
                    .child(
                        text(LiveClockKind::AgoSeconds.placeholder())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0)
                            .live_text(&clock),
                    ),
            );
        }
        actions = actions.child(
            Button::new("View history")
                .icon(&icons::HISTORY)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    s.history_ui = crate::state::HistoryUiState {
                        project: match &history_route {
                            Route::ProjectHistory { project } => Some(project.clone()),
                            _ => None,
                        },
                        kind_filter: Some(kind.clone()),
                        identifier_filter: TextEdit::new(identifier.clone()),
                        ..Default::default()
                    };
                    s.request_navigate(history_route.clone());
                })
                .build(&theme.kit)
                .key(format!("entity-view-history-{safe_id}")),
        );
    }

    if config.allow_text_toggle && show_editor && !ed.confirm_delete {
        let toggle_label = if ed.text_mode {
            "Edit as form"
        } else {
            "Edit as text"
        };
        let toggle_icon = if ed.text_mode {
            &icons::EDIT
        } else {
            &icons::CODE
        };
        actions = actions.child(
            Button::new(toggle_label)
                .icon(toggle_icon)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Regular)
                .disabled(ed.saving || matches!(ed.draft_check, super::DraftCheck::Switching(_)))
                .on_press(super::draft::toggle)
                .build(&theme.kit)
                .key(format!("entity-mode-toggle-{safe_id}")),
        );
    }

    if config.can_edit && !config.direct_edit && !ed.creating && ed.entity.is_some() {
        if ed.editing {
            actions = actions.child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Regular)
                    .disabled(ed.saving)
                    .on_press(|s: &mut AppState| discard_entity_draft(s, false))
                    .build(&theme.kit)
                    .key(format!("entity-cancel-edit-{safe_id}")),
            );
        } else {
            let enabled = !ed.confirm_delete && page::permitted("Edit", replace);
            actions = actions.child(
                Button::new("Edit")
                    .icon(&icons::EDIT)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .page_action("Edit", enabled, |s: &mut AppState| {
                        s.entity_editor.editing = true;
                        s.entity_editor.confirm_delete = false;
                        s.entity_editor.write_error = None;
                    })
                    .build(&theme.kit)
                    .key(format!("entity-start-edit-{safe_id}")),
            );
        }
    }

    if config.can_delete && !ed.creating && ed.entity.is_some() && !ed.confirm_delete {
        let enabled = !ed.saving && !ed.deleting && page::permitted("Delete", delete);
        actions = actions.child(
            Button::new("Delete")
                .icon(&icons::TRASH)
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .page_action("Delete", enabled, |s: &mut AppState| {
                    s.entity_editor.confirm_delete = true;
                    s.entity_editor.write_error = None;
                })
                .build(&theme.kit)
                .key(format!("entity-delete-arm-{safe_id}")),
        );
    }

    let mut meta_badges = row().gap(8.0).center_y().flex_wrap();
    let path_badge = config
        .file_path
        .clone()
        .unwrap_or_else(|| format!("{}:{}", config.kind, config.identifier));
    meta_badges = meta_badges.child(
        row()
            .h(22.0)
            .px(8.0)
            .center_y()
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface0)
            .border(1.0, theme.colors.border_subtle)
            .child(
                text(path_badge)
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
            ),
    );
    if let Some(entity) = &ed.entity {
        meta_badges = meta_badges.child(status_pill(
            &format!("rev #{}", entity.number),
            theme.colors.mauve,
            theme,
        ));
    }
    if ed.dirty {
        meta_badges = meta_badges.child(status_pill("Unsaved", theme.colors.warning, theme));
    }

    let header_block = layout.header(
        state,
        &config.title,
        config.subtitle.as_deref(),
        Some(actions),
        Some(meta_badges),
        theme,
    );

    let mut root = col()
        .key(format!("entity-editor-shell-{safe_id}"))
        .w_full()
        .gap(20.0)
        .child(header_block);

    // 3. Quarantine banner if present.
    if let Some(quarantine) = ed.entity.as_ref().and_then(|e| e.quarantine.as_ref()) {
        root = root.child(render_quarantine_banner(quarantine, theme));
    }

    // 4. Write error & conflict diagnostics.
    if let Some(err) = &ed.write_error {
        root = root.child(render_write_error_banner(
            state,
            &config.kind,
            &config.identifier,
            err,
            theme,
        ));
    }

    if show_editor {
        for problem in &ed.draft_problems {
            let path = problem.path_strings().join(".");
            let message = if path.is_empty() {
                problem.message.clone()
            } else {
                format!("{path} · {}", problem.message)
            };
            root = root.child(text(message).wrap().color(theme.colors.run_failed));
        }
        if let Some(err) = &ed.draft_error {
            root = root.child(
                Callout::danger()
                    .title("Could not check draft")
                    .description(err.clone())
                    .build(&theme.kit),
            );
        }
    }

    // 5. Inline Delete confirmation card.
    if ed.confirm_delete && !ed.creating {
        let refs_text = if config.references.is_empty() {
            "No loops or projects reference this entity.".to_owned()
        } else {
            format!("Referenced by: {}.", config.references.join(", "))
        };
        let del_kind = config.kind.clone();
        let del_id = config.identifier.clone();
        let expected = ed.entity.as_ref().map_or(0, |e| e.number);

        let delete_card = col()
            .key(format!("entity-delete-confirm-card-{safe_id}"))
            .role("alert")
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.run_failed.alpha(0.08))
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(icon(&icons::TRASH, 15.0).color(theme.colors.run_failed))
                    .child(
                        text(format!("Delete {}?", config.identifier))
                            .font(theme.kit.ty.body_medium)
                            .color(theme.colors.run_failed),
                    ),
            )
            .child(
                text(refs_text)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text)
                    .wrap(),
            )
            .child(field_block(
                "Message (optional)",
                None,
                None,
                TextInput::new(&ed.delete_message)
                    .placeholder("Why is this entity being deleted?")
                    .width(None)
                    .read_only(ed.deleting)
                    .on_edit(|s: &mut AppState| &mut s.entity_editor.delete_message)
                    .build(&theme.kit)
                    .key(format!("entity-delete-message-{safe_id}")),
                theme,
            ))
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(
                        Button::new("Keep")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Regular)
                            .disabled(ed.deleting)
                            .on_press(|s: &mut AppState| {
                                s.entity_editor.confirm_delete = false;
                            })
                            .build(&theme.kit)
                            .key(format!("entity-delete-keep-{safe_id}")),
                    )
                    .child(
                        Button::new(if ed.deleting {
                            "Deleting…"
                        } else {
                            "Confirm delete"
                        })
                        .variant(ButtonVariant::Danger)
                        .control_size(ControlSize::Regular)
                        .disabled(ed.deleting)
                        .on_press(move |s: &mut AppState| {
                            let message = {
                                let trimmed = s.entity_editor.delete_message.text.trim();
                                (!trimmed.is_empty()).then(|| trimmed.to_owned())
                            };
                            let save = generate_save_token();
                            s.entity_editor.deleting = true;
                            s.entity_editor.write_error = None;
                            s.send(AppCommand::DeleteConfigurationEntity {
                                kind: del_kind.clone(),
                                identifier: del_id.clone(),
                                write: ConfigurationWrite {
                                    expected,
                                    message,
                                    save: Some(save),
                                },
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("entity-delete-confirm-{safe_id}")),
                    ),
            );
        root = root.child(delete_card);
    }

    // 6. Main body: source editor in text_mode, structured form_body when editing, or read_body.
    let main_body = if show_editor {
        if ed.text_mode {
            let language = match config.kind.as_str() {
                "agent" | "loop" => "markdown",
                _ => "yaml",
            };
            settings_card(
                "Configuration source",
                Some("Edit YAML or Markdown. The server checks your draft as you type."),
                None,
                CodeEditor::new(&ed.source_input)
                    .language(language)
                    .label("Configuration source")
                    .style(theme.mono_table())
                    .gutter_digits(1)
                    .highlight_active_line(false)
                    .wrap(false)
                    .placeholder("Paste or edit configuration text…")
                    .width(None)
                    .rows(14)
                    .max_height(460.0)
                    .scroll_bar_styled(theme.scroll_bar())
                    .read_only(ed.saving)
                    .on_edit(|s: &mut AppState| &mut s.entity_editor.source_input)
                    .on_change(|s: &mut AppState, _| {
                        s.entity_editor.changed();
                    })
                    .build(&theme.kit)
                    .key(format!("entity-source-textarea-{safe_id}")),
                theme,
            )
        } else {
            form_body
        }
    } else {
        read_body.unwrap_or(form_body)
    };
    root = root.child(main_body);

    // 7. Bottom Save bar when editing.
    if show_editor && !ed.confirm_delete {
        let direct = config.direct_edit;
        let save_title = if ed.creating {
            "Create"
        } else if config.kind == "plugin" {
            "Save plugin settings"
        } else {
            "Save changes"
        };
        let enabled = !ed.saving && (ed.creating || page::permitted(save_title, replace));
        let save_kind = config.kind.clone();
        let save_id = config.identifier.clone();
        let text_mode = ed.text_mode;
        let save = Rc::new(move |s: &mut AppState| {
            if text_mode {
                let raw = s.entity_editor.source_input.text.clone();
                dispatch_entity_save(s, &save_kind, &save_id, None, Some(raw));
            } else {
                on_save(s);
            }
        });
        if enabled {
            let submit = save.clone();
            root = root.on_key_preview(move |s: &mut AppState, event, tx| {
                if !super::SAVE_SHORTCUT.matches_tx(event, tx) {
                    return false;
                }
                submit(s);
                true
            });
        }

        let mut footer = col()
            .key(format!("entity-save-bar-{safe_id}"))
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.surface0.alpha(0.35))
            .border(1.0, theme.colors.border_subtle);

        if ed.saving {
            let progress_text = ed
                .save_progress
                .as_deref()
                .map(save_step_label)
                .unwrap_or_else(|| "Saving configuration…".to_owned());
            footer = footer.child(
                row()
                    .key(format!("entity-save-progress-{safe_id}"))
                    .role("status")
                    .gap(8.0)
                    .center_y()
                    .child(usine_mark_running_el(14.0, theme))
                    .child(
                        text(progress_text)
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext1),
                    ),
            );
        }

        let controls_row = row()
            .w_full()
            .gap(12.0)
            .center_y()
            .flex_wrap()
            .child(
                col().grow(1.0).shrink().min_w(220.0).child(
                    TextInput::new(&ed.commit_message)
                        .placeholder("Optional change note…")
                        .width(None)
                        .read_only(ed.saving)
                        .on_edit(|s: &mut AppState| &mut s.entity_editor.commit_message)
                        .build(&theme.kit)
                        .key(format!("entity-commit-message-{safe_id}")),
                ),
            )
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .shrink_by(0.0)
                    .child(
                        Button::new("Discard")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Regular)
                            .disabled(ed.saving)
                            .on_press(move |s: &mut AppState| discard_entity_draft(s, direct))
                            .build(&theme.kit)
                            .key(format!("entity-discard-{safe_id}")),
                    )
                    .child(
                        Button::new(if ed.saving {
                            "Saving…"
                        } else if ed.creating {
                            "Create"
                        } else {
                            "Save changes"
                        })
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .page_action(save_title, enabled, move |s| save(s))
                        .build(&theme.kit)
                        .key(format!("entity-save-{safe_id}")),
                    ),
            );

        footer = footer.child(controls_row);
        root = root.child(footer);
    }

    root
}
