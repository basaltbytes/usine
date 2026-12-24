//! Coalesce edits before validation. Only an explicit switch replaces the other editor's buffer.

use rune::{TextEdit, Tx, WakeKey};
use usine_rune_core::api::types::{ConfigurationDraft, ConfigurationDraftView};
use usine_rune_core::commands::AppCommand;

use super::generate_save_token;
use crate::state::{AppState, EditorSlot, Route};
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
}

pub fn poll_draft(state: &mut AppState, now: f64, tx: &mut Tx) {
    for slot in EditorSlot::ALL {
        let ed = state.editor_mut(slot);
        match ed.draft_check {
            DraftCheck::Changed => {
                let due = now + 0.3;
                ed.draft_check = DraftCheck::Waiting(due);
                let key = match slot {
                    EditorSlot::Settings => VALIDATE_SETTINGS,
                    EditorSlot::LoopSource => VALIDATE_LOOP_SOURCE,
                };
                tx.wake_at_key(key, due);
            }
            DraftCheck::Waiting(due) if now >= due => check(state, slot, false),
            _ => {}
        }
    }
}

pub(super) fn toggle(state: &mut AppState, slot: EditorSlot) {
    let ed = state.editor_mut(slot);
    if !ed.dirty && !ed.text_mode && !ed.source_input.text.is_empty() {
        ed.text_mode = true;
    } else {
        check(state, slot, true);
    }
}

fn check(state: &mut AppState, slot: EditorSlot, switch: bool) {
    let ed = state.editor(slot);
    let id = &ed.identifier;
    let form = &ed.form_value;
    let draft = if ed.text_mode {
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
                let project = match &state.route {
                    Route::ProjectBinding { project, .. } => Some(project.as_str()),
                    _ => ed.create_project_scope.as_deref(),
                };
                access::serialize_binding_value(state, id, project)
            }
            _ => form.clone(),
        };
        ConfigurationDraft::Form { value }
    };
    let request = generate_save_token();
    state.send(AppCommand::CheckConfigurationDraft {
        request: request.clone(),
        kind: ed.kind.clone(),
        identifier: id.clone(),
        draft,
    });
    state.editor_mut(slot).draft_check = if switch {
        DraftCheck::Switching(request)
    } else {
        DraftCheck::Checking(request)
    };
}

pub fn apply_draft(
    state: &mut AppState,
    request: String,
    result: Result<ConfigurationDraftView, String>,
) {
    let found =
        EditorSlot::ALL
            .into_iter()
            .find_map(|slot| match &state.editor(slot).draft_check {
                DraftCheck::Switching(id) if *id == request => Some((slot, true)),
                DraftCheck::Checking(id) if *id == request => Some((slot, false)),
                _ => None,
            });
    let Some((slot, switch)) = found else {
        return;
    };
    let ed = state.editor_mut(slot);
    ed.draft_check = DraftCheck::Idle;
    ed.draft_error = None;
    match result {
        Err(err) => ed.draft_error = Some(err),
        Ok(view) => {
            ed.draft_problems = view.problems;
            if switch {
                if ed.text_mode {
                    if view.value.is_null() {
                        if ed.draft_problems.is_empty() {
                            ed.draft_error = Some("This draft has no form representation.".into());
                        }
                        return;
                    }
                    ed.form_value = view.value;
                    ed.form_inputs.clear();
                } else {
                    ed.source_input = TextEdit::new(view.text);
                }
                ed.text_mode = !ed.text_mode;
            }
        }
    }
}
