//! Instance Workers list (`Route::Workers`) and Worker detail (`Route::WorkerDetail`).

mod cloudflare;
mod form;
mod form_fields;
mod helpers;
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

use self::form::worker_form_sections;
use self::helpers::workers_snapshot;
use self::live::{logins_section, worker_live_view};
use self::summary::worker_facts_section;
use crate::state::{AppState, Route};
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{
    EntityDocument, EntityEditorConfig, dispatch_entity_save, document_editable, entity_document,
};

pub(crate) use self::helpers::PreflightSummaryState;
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
    let is_admin = state.is_admin();

    let config = EntityEditorConfig {
        title: worker.to_owned(),
        subtitle: None,
        file_path: Some(format!("usine.yaml › workers › {worker}")),
        kind: "worker".to_owned(),
        identifier: worker.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: Vec::new(),
        allow_text_toggle: true,
    };
    let editable = document_editable(state, &config);
    let form = if editable {
        let inspector_theme = theme.with_small_field_labels();
        worker_form_sections(state, worker, live_worker, &inspector_theme)
            .into_iter()
            .map(|section| section.inspect(&inspector_theme))
            .collect()
    } else {
        live_worker
            .map(|w| worker_facts_section(w, theme))
            .into_iter()
            .collect()
    };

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
            form,
            sections: live_worker
                .and_then(|w| logins_section(state, w, theme))
                .into_iter()
                .collect(),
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
