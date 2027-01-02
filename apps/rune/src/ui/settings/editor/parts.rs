//! Parts shared by the stacked entity editor and the document page.

use std::rc::Rc;

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextInput};
use usine_rune_core::api::types::{
    ConfigurationDraft, ConfigurationRevisionSummary, ConfigurationWrite,
};
use usine_rune_core::commands::AppCommand;

use super::diagnostics::render_quarantine_banner;
use super::shell::save_entity;
use super::text::save_step_label;
use super::{EntityEditorConfig, field_block, generate_save_token, render_write_error_banner};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, usine_mark_running_el};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::settings::brain::awaits_choice;

/// Shrink factor of text that gives way before the short labels beside it.
const YIELD_FIRST: f32 = 1000.0;

/// The reason an entity could not be read, with a way to read it again.
pub(super) fn load_error_notice(config: &EntityEditorConfig, err: &str, theme: &UsineTheme) -> El {
    let slot = config.slot;
    let safe_id = config.safe_id();
    let retry_kind = config.kind.clone();
    let retry_id = config.identifier.clone();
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
                .description(err.to_owned())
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
                        let ed = s.editor_mut(slot);
                        ed.loading = true;
                        ed.load_error = None;
                        s.send(AppCommand::LoadConfigurationEntity {
                            kind: retry_kind.clone(),
                            identifier: retry_id.clone(),
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("entity-load-retry-{safe_id}")),
            ),
        )
}

/// Who made a revision, and how long ago.
pub(super) fn revision_byline(
    state: &AppState,
    revision: &ConfigurationRevisionSummary,
    prefix: &str,
    key: String,
    theme: &UsineTheme,
) -> El {
    let actor = revision.actor.as_deref().unwrap_or("Local operator");
    let clock = state.live_clocks.bind(
        key,
        &revision.time,
        LiveClockKind::AgoSeconds,
        state.deterministic_now_ms,
    );
    row()
        .gap(4.0)
        .center_y()
        .shrink_by(YIELD_FIRST)
        .min_w(0.0)
        .help(revision.time.clone())
        .child(
            text(format!("{prefix}{actor} ·"))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .truncate()
                .shrink_by(YIELD_FIRST)
                .min_w(0.0),
        )
        .child(
            clock
                .el()
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

/// The quarantine, write-error, conflict, and draft problems of the open entity.
pub(super) fn problem_notices(
    state: &AppState,
    config: &EntityEditorConfig,
    editable: bool,
    theme: &UsineTheme,
) -> Vec<El> {
    let ed = state.editor(config.slot);
    let mut notices = Vec::new();
    if let Some(quarantine) = ed.entity.as_ref().and_then(|e| e.quarantine.as_ref()) {
        notices.push(render_quarantine_banner(quarantine, theme));
    }

    if let Some(err) = &ed.write_error {
        notices.push(render_write_error_banner(state, config, err, theme));
    }

    if editable {
        for problem in &ed.draft_problems {
            let path = problem.path_strings().join(".");
            if awaits_choice(ed, &path) {
                continue;
            }
            let message = if path.is_empty() {
                problem.message.clone()
            } else {
                format!("{path} · {}", problem.message)
            };
            notices.push(
                text(message)
                    .wrap_anywhere()
                    .color(theme.ink(theme.colors.run_failed)),
            );
        }
        if let Some(err) = &ed.draft_error {
            notices.push(
                Callout::danger()
                    .title("Could not check draft")
                    .description(err.clone())
                    .build(&theme.kit),
            );
        }
    }
    notices
}

/// Asks for confirmation before deleting the open entity, naming what references it.
pub(super) fn delete_confirmation(
    state: &AppState,
    config: &EntityEditorConfig,
    theme: &UsineTheme,
) -> El {
    let slot = config.slot;
    let ed = state.editor(slot);
    let safe_id = config.safe_id();
    let refs_text = if config.references.is_empty() {
        "No loops or projects reference this entity.".to_owned()
    } else {
        format!("Referenced by: {}.", config.references.join(", "))
    };
    let del_kind = config.kind.clone();
    let del_id = config.identifier.clone();
    let expected = ed.entity.as_ref().map_or(0, |e| e.number);

    Callout::danger()
        .role("alert")
        .icon(&icons::TRASH)
        .title(format!("Delete {}?", config.identifier))
        .description(refs_text)
        .child(field_block(
            "Message (optional)",
            None,
            None,
            TextInput::new(&ed.delete_message)
                .placeholder("Why is this entity being deleted?")
                .width(None)
                .read_only(ed.deleting)
                .on_edit(move |s: &mut AppState| &mut s.editor_mut(slot).delete_message)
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
                        .on_press(move |s: &mut AppState| {
                            s.editor_mut(slot).confirm_delete = false;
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
                        let ed = s.editor_mut(slot);
                        let message = {
                            let trimmed = ed.delete_message.text.trim();
                            (!trimmed.is_empty()).then(|| trimmed.to_owned())
                        };
                        let save = generate_save_token();
                        ed.deleting = true;
                        ed.save_id = Some(save.clone());
                        ed.write_error = None;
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
        )
        .build(&theme.kit)
        .key(format!("entity-delete-confirm-card-{safe_id}"))
}

pub(super) type SaveAction = Rc<dyn Fn(&mut AppState)>;

/// Saves the source buffer while it is open, and the structured form otherwise.
pub(super) fn save_action(
    state: &AppState,
    config: &EntityEditorConfig,
    on_save: impl Fn(&mut AppState) + 'static,
) -> SaveAction {
    let slot = config.slot;
    let text_mode = state.editor(slot).text_mode;
    Rc::new(move |s: &mut AppState| {
        if text_mode {
            let text = s.editor(slot).source_input.text.clone();
            save_entity(s, slot, ConfigurationDraft::Source { text });
        } else {
            on_save(s);
        }
    })
}

/// The save step the server reports, while a write is pending.
pub(super) fn save_progress(
    state: &AppState,
    config: &EntityEditorConfig,
    theme: &UsineTheme,
) -> El {
    let progress_text = state
        .editor(config.slot)
        .save_progress
        .as_deref()
        .map(save_step_label)
        .unwrap_or_else(|| "Saving configuration…".to_owned());
    let safe_id = config.safe_id();
    row()
        .key(format!("entity-save-progress-{safe_id}"))
        .role("status")
        .gap(8.0)
        .center_y()
        .min_w(0.0)
        .child(usine_mark_running_el(14.0, theme))
        .child(
            text(progress_text)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

/// The change note stored with the next revision.
pub(super) fn change_note_input(state: &AppState, config: &EntityEditorConfig, kit: &Kit) -> El {
    let slot = config.slot;
    let ed = state.editor(slot);
    TextInput::new(&ed.commit_message)
        .placeholder("Change note")
        .width(None)
        .read_only(ed.saving)
        .on_edit(move |s: &mut AppState| &mut s.editor_mut(slot).commit_message)
        .build(kit)
        .key(format!("entity-commit-message-{}", config.safe_id()))
}
