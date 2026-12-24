//! Configuration entity editor shell, save dispatch, mode switching, and draft management.

use rune::{El, TextEdit, Tx, col, row};
use rune_kit::{Button, ButtonVariant, CodeEditor, ControlSize};
use serde_json::Value;
use usine_rune_core::api::types::ConfigurationReplacement;
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::parts::{
    change_note_input, delete_confirmation, load_error_notice, problem_notices, revision_byline,
    save_action, save_progress,
};
use super::{EditorLayout, generate_save_token, settings_card, status_pill};
use crate::commands::page::{self, PageButton, Takes};
use crate::commands::{before_fields, history_target, ids};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{loading_skeleton_panel, standard_card};
use crate::ui::markdown::sanitize_key_segment;

pub(super) fn source_language(kind: &str) -> &'static str {
    match kind {
        "agent" | "loop" => "markdown",
        _ => "yaml",
    }
}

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

impl EntityEditorConfig {
    pub(super) fn safe_id(&self) -> String {
        sanitize_key_segment(&format!("{}-{}", self.kind, self.identifier))
    }

    /// Where the entity is in an exported configuration.
    pub(super) fn path(&self) -> String {
        let key = || format!("{}:{}", self.kind, self.identifier);
        self.file_path.clone().unwrap_or_else(key)
    }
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

pub(super) fn discard_entity_draft(state: &mut AppState, direct_edit: bool) {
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
    let safe_id = config.safe_id();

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
                    &format!("Loading {}: {}…", config.kind, config.identifier),
                    4,
                    theme,
                ));
        }
        if let Some(err) = &ed.load_error {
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
                .child(load_error_notice(config, err, theme));
        }
    }

    let capabilities = ed.entity.as_ref().and_then(|entity| entity.can.as_ref());
    let replace = capabilities.map(|can| &can.replace_configuration_entity);
    let delete = capabilities.map(|can| &can.delete_configuration_entity);
    let show_editor = config.can_edit && (config.direct_edit || ed.editing || ed.creating);

    // 2. Top editor bar with file path badge + action buttons.
    let mut actions = row().gap(8.0).center_y().flex_wrap();
    if let Some(history_route) = &config.history_route
        && !ed.creating
    {
        let history = history_target(
            history_route.active_project(),
            &config.kind,
            &config.identifier,
        );
        if let Some(revision) = ed.revisions.first() {
            actions = actions.child(revision_byline(
                state,
                revision,
                "Changed by ",
                format!("entity-changed-{safe_id}"),
                theme,
            ));
        }
        actions = actions.child(
            Button::new("View history")
                .icon(&icons::HISTORY)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    s.follow_link(history.clone(), tx);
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
            let takes = page::takes(ids::EDITOR_EDIT, "Edit", ed.confirm_delete, replace);
            actions = actions.child(
                Button::new("Edit")
                    .icon(&icons::EDIT)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .page_action(ids::EDITOR_EDIT, "Edit", takes, |s: &mut AppState| {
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
        let busy = ed.saving || ed.deleting;
        let takes = page::takes(ids::EDITOR_DELETE, "Delete", busy, delete);
        actions = actions.child(
            Button::new("Delete")
                .icon(&icons::TRASH)
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .page_action(ids::EDITOR_DELETE, "Delete", takes, |s: &mut AppState| {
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
    meta_badges =
        meta_badges.child(crate::ui::components::mono_chip(&path_badge, theme).help(path_badge));
    if let Some(entity) = &ed.entity {
        meta_badges = meta_badges.child(status_pill(
            &format!("rev #{}", entity.number),
            theme.colors.accent,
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

    // 3. Quarantine, write errors, conflicts, and draft problems.
    root = root.children(problem_notices(state, config, show_editor, theme));

    // 5. Inline Delete confirmation card.
    if ed.confirm_delete && !ed.creating {
        root = root.child(delete_confirmation(state, config, theme));
    }

    // 6. Main body: source editor in text_mode, structured form_body when editing, or read_body.
    let main_body = if show_editor {
        if ed.text_mode {
            settings_card(
                "Configuration source",
                None,
                None,
                CodeEditor::new(&ed.source_input)
                    .language(source_language(&config.kind))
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
        let replace = replace.filter(|_| !ed.creating);
        let takes = page::takes(ids::EDITOR_SAVE, save_title, ed.saving, replace);
        let save = save_action(state, config, on_save);
        if takes == Takes::Yes {
            root = before_fields(root, ids::EDITOR_SAVE);
        }

        let mut footer = standard_card(theme).key(format!("entity-save-bar-{safe_id}"));

        if ed.saving {
            footer = footer.child(save_progress(state, config, theme));
        }

        let controls_row = row()
            .w_full()
            .gap(12.0)
            .center_y()
            .flex_wrap()
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(220.0)
                    .child(change_note_input(state, config, &theme.kit)),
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
                        .page_action(ids::EDITOR_SAVE, save_title, takes, move |s| save(s))
                        .build(&theme.kit)
                        .key(format!("entity-save-{safe_id}")),
                    ),
            );

        footer = footer.child(controls_row);
        root = root.child(footer);
    }

    root
}
