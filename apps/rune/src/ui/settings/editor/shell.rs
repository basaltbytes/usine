//! Configuration entity editor shell, save dispatch, mode switching, and draft management.

use rune::{El, TextEdit, Tx, col, row};
use rune_kit::{Button, ButtonVariant, CodeEditor, ControlSize};
use serde_json::Value;
use usine_rune_core::api::types::{ConfigurationDraft, ConfigurationReplacement};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::parts::{
    change_note_input, delete_confirmation, load_error_notice, problem_notices, revision_byline,
    save_action, save_progress,
};
use super::{EditorLayout, generate_save_token, settings_card, status_pill};
use crate::commands::page::{self, PageButton, Takes};
use crate::commands::{OpensPage, before_fields, history_target, ids};
use crate::state::{AppState, EditorSlot, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::code_lines::syntax_theme;
use crate::ui::components::{loading_skeleton_panel, nested_standard_card, standard_card};
use crate::ui::markdown::sanitize_key_segment;

pub(in crate::ui::settings) fn source_language(kind: &str) -> &'static str {
    match kind {
        "agent" | "loop" => "markdown",
        _ => "yaml",
    }
}

/// Configuration metadata describing an entity edited through [`entity_editor_shell`].
#[derive(Clone, Debug)]
pub struct EntityEditorConfig {
    pub slot: EditorSlot,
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
    /// The paths of the fields whose problems in the draft the page doesn't show.
    pub hidden_draft_paths: Vec<String>,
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

/// Returns the first field-level validation message in the settings editor whose dot-joined path
/// matches or starts with `path_prefix`, so structured forms can highlight invalid inputs inline.
pub fn field_problem<'a>(state: &'a AppState, path_prefix: &str) -> Option<&'a str> {
    let ed = state.editor(EditorSlot::Settings);
    let dotted = format!("{path_prefix}.");
    for problem in &ed.draft_problems {
        let path = problem.path_strings().join(".");
        if path == path_prefix || path.starts_with(&dotted) {
            return Some(&problem.message);
        }
    }
    refused_field_problem(state, path_prefix)
}

/// Returns the message of [`field_problem`] that comes from a refused save, if any.
pub fn refused_field_problem<'a>(state: &'a AppState, path_prefix: &str) -> Option<&'a str> {
    let ed = state.editor(EditorSlot::Settings);
    let ConfigurationWriteError::ConfigurationInvalid { problems, .. } = ed.write_error.as_ref()?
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

/// Saves the entity of the settings pages from its form: see [`save_entity`].
pub fn dispatch_entity_save(state: &mut AppState, value: Value) {
    save_entity(
        state,
        EditorSlot::Settings,
        ConfigurationDraft::Form { value },
    );
}

/// Saves `draft` as the entity that is open in `slot`, against the revision and with the change
/// note of that editor, and starts polling the progress of the save.
pub(super) fn save_entity(state: &mut AppState, slot: EditorSlot, draft: ConfigurationDraft) {
    let ed = state.editor_mut(slot);
    let expected = if ed.creating {
        ed.create_head.unwrap_or(0)
    } else {
        ed.entity.as_ref().map_or(0, |e| e.number)
    };
    let message = {
        let trimmed = ed.commit_message.text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    };
    let (value, text) = match draft {
        ConfigurationDraft::Form { value } => (Some(value), None),
        ConfigurationDraft::Source { text } => (None, Some(text)),
    };
    let save_token = generate_save_token();
    ed.reset_check();
    ed.saving = true;
    ed.save_id = Some(save_token.clone());
    ed.save_progress = None;
    ed.write_error = None;
    // The save tells whether the name is free, so a pending check of the name no longer matters.
    ed.create_probe = None;
    let (kind, identifier) = (ed.kind.clone(), ed.identifier.clone());
    state.send(AppCommand::SaveConfigurationEntity {
        kind,
        identifier,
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

pub(super) fn reload_entity_from_latest(state: &mut AppState, config: &EntityEditorConfig) {
    let ed = state.editor_mut(config.slot);
    ed.reset_check();
    ed.dirty = false;
    ed.write_error = None;
    ed.conflict_deleted = false;
    if let Some(latest) = ed.conflict_latest.take() {
        ed.source_input = TextEdit::new(latest.text.clone());
        ed.form_value = latest.value.clone();
        ed.form_inputs.clear();
        ed.entity = Some(latest);
        ed.load_error = None;
    } else {
        ed.loading = true;
        state.send(AppCommand::LoadConfigurationEntity {
            kind: config.kind.clone(),
            identifier: config.identifier.clone(),
        });
    }
}

/// Restores the stored entity, or the template of a new one.
pub(super) fn discard_edits(state: &mut AppState, slot: EditorSlot) {
    let ed = state.editor_mut(slot);
    ed.reset_check();
    if let Some(entity) = ed.entity.clone() {
        ed.source_input = TextEdit::new(entity.text);
        ed.form_value = entity.value;
    } else {
        ed.restore_template();
    }
    ed.form_inputs.clear();
    ed.commit_message = TextEdit::default();
    ed.dirty = false;
    ed.write_error = None;
    ed.conflict_latest = None;
    ed.conflict_deleted = false;
}

/// Discards the edits and shows the stored entity read-only again.
fn cancel_editing(state: &mut AppState, slot: EditorSlot) {
    discard_edits(state, slot);
    state.editor_mut(slot).editing = false;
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
    let slot = config.slot;
    let ed = state.editor(slot);
    let safe_id = config.safe_id();
    let in_card = matches!(layout, EditorLayout::InCard(_));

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
                .on_press({
                    let history = history.clone();
                    move |s: &mut AppState, tx: &mut Tx| {
                        s.follow_link(history.clone(), tx);
                    }
                })
                .build(&theme.kit)
                .opens_page(history)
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
                .on_press(move |s: &mut AppState| super::draft::toggle(s, slot))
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
                    .disabled(ed.is_writing())
                    .on_press(move |s: &mut AppState| cancel_editing(s, slot))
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
                    .page_action(ids::EDITOR_EDIT, "Edit", takes, move |s: &mut AppState| {
                        let ed = s.editor_mut(slot);
                        ed.editing = true;
                        ed.confirm_delete = false;
                        ed.write_error = None;
                    })
                    .build(&theme.kit)
                    .key(format!("entity-start-edit-{safe_id}")),
            );
        }
    }

    if config.can_delete && !ed.creating && ed.entity.is_some() && !ed.confirm_delete {
        let busy = ed.is_writing();
        let takes = page::takes(ids::EDITOR_DELETE, "Delete", busy, delete);
        actions = actions.child(
            Button::new("Delete")
                .icon(&icons::TRASH)
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .page_action(
                    ids::EDITOR_DELETE,
                    "Delete",
                    takes,
                    move |s: &mut AppState| {
                        let ed = s.editor_mut(slot);
                        ed.confirm_delete = true;
                        ed.write_error = None;
                    },
                )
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
                    .syntax_theme(syntax_theme(theme))
                    .gutter_digits(1)
                    .highlight_active_line(false)
                    .wrap(false)
                    .placeholder("Paste or edit configuration text…")
                    .width(None)
                    .rows(14)
                    .max_height(460.0)
                    .scroll_bar_styled(theme.scroll_bar())
                    .read_only(ed.is_writing())
                    .on_edit(move |s: &mut AppState| &mut s.editor_mut(slot).source_input)
                    .on_change(move |s: &mut AppState, _| s.editor_mut(slot).changed())
                    .build(&theme.detail_kit())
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
        let discard = if config.direct_edit || ed.creating {
            discard_edits
        } else {
            cancel_editing
        };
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
            root = before_fields(root, [ids::EDITOR_SAVE]);
        }

        let card = if in_card {
            nested_standard_card(theme)
        } else {
            standard_card(theme)
        };
        let mut footer = card.key(format!("entity-save-bar-{safe_id}"));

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
                            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                                discard(s, slot);
                                // Tabs can wait for the end of these edits.
                                s.sync_workspace(tx);
                            })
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
