//! Instance Workers list (`Route::Workers`) and Worker detail (`Route::WorkerDetail`).

mod cloudflare;
mod form;
mod form_fields;
mod helpers;
mod inspector;
mod list;
mod live;
mod providers;
mod serialize;
mod status;
mod summary;

#[cfg(test)]
mod tests;

use rune::El;
use usine_rune_core::commands::ConfigurationWriteError;

use self::helpers::workers_snapshot;
use self::live::worker_live_view;
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{
    EntityDocument, dispatch_entity_save, document_editable, entity_document,
};

pub(crate) use self::helpers::PreflightSummaryState;
pub(crate) use self::inspector::entries as inspector_entries;
pub use self::list::list_view;
pub(crate) use self::serialize::{WorkerMode, build_worker_json, validate_worker_numeric_fields};
pub(crate) use self::status::{Preflight, WorkerStatus};

/// Renders `Route::WorkerDetail`.
pub fn detail_view(
    state: &AppState,
    worker: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let (workers, _) = workers_snapshot(state);
    let live_worker = workers.iter().find(|w| w.name == worker);
    let config = inspector::config(state, worker);
    let editable = document_editable(state, &config);

    let worker_for_save = worker.to_owned();
    entity_document(
        state,
        EntityDocument {
            config,
            editable,
            view_label: "Live",
            control: None,
            notices: Vec::new(),
            center: Some(worker_live_view(state, worker, live_worker, theme)),
            inspector: &state.slots.worker_inspector,
        },
        move |s: &mut AppState| {
            let problems =
                validate_worker_numeric_fields(&s.entity_editor.form_value, &worker_for_save);
            if !problems.is_empty() {
                s.entity_editor.write_error = Some(ConfigurationWriteError::ConfigurationInvalid {
                    message: "Fix invalid numeric values before saving.".to_owned(),
                    problems,
                });
                return;
            }
            let payload = build_worker_json(
                &s.entity_editor.form_value,
                &worker_for_save,
                WorkerMode::Edit,
            );
            dispatch_entity_save(s, "worker", &worker_for_save, Some(payload), None);
        },
        theme,
    )
}
