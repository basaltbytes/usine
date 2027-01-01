//! Coalesce edits before validation. Only an explicit switch replaces the other editor's buffer.

use rune::{TextEdit, Tx, WakeKey};
use usine_rune_core::api::types::{ConfigurationDraft, ConfigurationDraftView};
use usine_rune_core::commands::AppCommand;

use super::generate_save_token;
use crate::state::{AppState, EditorSlot, Route, TabKey};
use crate::ui::settings::brain::refresh_effort;
use crate::ui::settings::{access, agents, instance, project, repository, workers};

const VALIDATE_SETTINGS: WakeKey = WakeKey::new(0x5553_494E_455F_4452);
const VALIDATE_LOOP_SOURCE: WakeKey = WakeKey::new(0x5553_494E_455F_4453);

#[derive(Clone, Debug, Default)]
pub enum DraftCheck {
    #[default]
    Idle,
    Changed,
    Waiting(f64),
    Checking(String),
    Switching(String),
    /// The source that is open gets the text of its form again.
    Rewriting(String),
}

pub fn poll_draft(state: &mut AppState, now: f64, tx: &mut Tx) {
    // An editor that is set aside goes on when its page is back.
    for (slot, key) in [
        (EditorSlot::LoopSource, VALIDATE_LOOP_SOURCE),
        (EditorSlot::Settings, VALIDATE_SETTINGS),
    ] {
        let ed = state.editor_mut(slot);
        match ed.draft_check {
            DraftCheck::Changed => {
                let due = now + 0.3;
                ed.draft_check = DraftCheck::Waiting(due);
                tx.wake_at_key(key, due);
            }
            DraftCheck::Waiting(due) if now >= due => {
                let request = send_draft(state, slot);
                state.editor_mut(slot).draft_check = DraftCheck::Checking(request);
            }
            _ => {}
        }
    }
}

/// Switches between the form and the source of `slot`. A source that nobody edited has nothing that
/// the form lacks, so its form opens at once.
pub(super) fn toggle(state: &mut AppState, slot: EditorSlot) {
    let ed = state.editor_mut(slot);
    if ed.text_mode && !ed.drafts_source() {
        ed.reopen_form();
    } else if !ed.dirty && !ed.text_mode && !ed.source_input.text.is_empty() {
        ed.text_mode = true;
    } else {
        let request = send_draft(state, slot);
        state.editor_mut(slot).draft_check = DraftCheck::Switching(request);
    }
}

/// Writes the source of `slot` again from its form, which has changes that the source lacks. A
/// switch to the source starts over, and one to the form needs no source. Without either, the next
/// switch asks for the source.
pub(crate) fn rewrite_source(state: &mut AppState, slot: EditorSlot) {
    let ed = state.editor_mut(slot);
    let switching = matches!(ed.draft_check, DraftCheck::Switching(_));
    if ed.text_mode == switching {
        if !switching {
            ed.source_input = TextEdit::default();
        }
        return;
    }
    tracing::info!(?slot, "Writing the source again from its form");
    let request = send_draft(state, slot);
    state.editor_mut(slot).draft_check = if switching {
        DraftCheck::Switching(request)
    } else {
        DraftCheck::Rewriting(request)
    };
}

/// Sends the draft of `slot` to the server, which checks it and returns both of its
/// representations. Returns the ID of the request.
fn send_draft(state: &mut AppState, slot: EditorSlot) -> String {
    let ed = state.editor(slot);
    let id = &ed.identifier;
    let form = &ed.form_value;
    let draft = if ed.drafts_source() {
        ConfigurationDraft::Source {
            text: ed.source_input.text.clone(),
        }
    } else {
        let value = match ed.kind.as_str() {
            "settings" => instance::serialize_settings_value(form, &ed.form_inputs),
            "agent" => agents::build_agent_json(form, id, &state.capabilities),
            "worker" => {
                let mode = if ed.creating {
                    workers::WorkerMode::Create
                } else {
                    workers::WorkerMode::Edit
                };
                workers::build_worker_json(form, id, mode)
            }
            "project" => project::build_project_json(form, id),
            "repository" => repository::build_repository_json(form, id),
            "binding" => {
                let project = match state.page_in_tab(&TabKey::Settings) {
                    Some(Route::ProjectBinding { project, .. }) => Some(project.as_str()),
                    _ => ed.create_project_scope.as_deref(),
                };
                access::serialize_binding_value(state, id, project)
            }
            _ => form.clone(),
        };
        ConfigurationDraft::Form { value }
    };
    let request = generate_save_token();
    tracing::info!(
        request,
        ?slot,
        kind = ed.kind,
        identifier = id,
        "Sent a draft to check"
    );
    state.send(AppCommand::CheckConfigurationDraft {
        request: request.clone(),
        kind: ed.kind.clone(),
        identifier: id.clone(),
        draft,
    });
    request
}

pub fn apply_draft(
    state: &mut AppState,
    request: String,
    result: Result<ConfigurationDraftView, String>,
) {
    let slot = EditorSlot::ALL.into_iter().find(|slot| {
        matches!(
            &state.editor(*slot).draft_check,
            DraftCheck::Checking(id) | DraftCheck::Switching(id) | DraftCheck::Rewriting(id)
                if *id == request
        )
    });
    let Some(slot) = slot else {
        tracing::info!(request, "Ignored the result of an old draft check");
        return;
    };
    let ed = state.editor_mut(slot);
    let check = std::mem::take(&mut ed.draft_check);
    ed.draft_error = None;
    match result {
        Err(err) => {
            tracing::info!(request, ?slot, "The draft check failed");
            if matches!(check, DraftCheck::Rewriting(_)) {
                tracing::info!(?slot, "Opened the form, because its source is out of date");
                ed.reopen_form();
            }
            ed.draft_error = Some(err);
        }
        Ok(view) => {
            tracing::info!(
                request,
                ?slot,
                problems = view.problems.len(),
                "Checked the draft"
            );
            ed.draft_problems = view.problems;
            if matches!(check, DraftCheck::Rewriting(_)) {
                ed.source_input = TextEdit::new(view.text);
            } else if matches!(check, DraftCheck::Switching(_)) {
                if ed.text_mode {
                    if view.value.is_null() {
                        if ed.draft_problems.is_empty() {
                            ed.draft_error = Some("This draft has no form representation.".into());
                        }
                        return;
                    }
                    ed.form_value = view.value;
                    ed.form_inputs.clear();
                    ed.text_mode = false;
                    refresh_effort(state, slot);
                } else {
                    ed.source_input = TextEdit::new(view.text);
                    ed.text_mode = true;
                }
            }
        }
    }
}
