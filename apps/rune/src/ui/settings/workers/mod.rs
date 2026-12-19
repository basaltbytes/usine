//! Instance Workers list (`Route::Workers`) and Worker detail (`Route::WorkerDetail`).

mod cloudflare;
mod form;
mod form_fields;
mod helpers;
mod list;
mod live;
mod providers;
mod serialize;
mod summary;

#[cfg(test)]
mod tests;

use rune::El;
use usine_rune_core::commands::ConfigurationWriteError;

use self::form::worker_form_body;
use self::helpers::{worker_kind_label, workers_snapshot};
use self::live::worker_read_body;
use crate::state::{AppState, Route};
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{
    EditorLayout, EntityEditorConfig, PageKind, dispatch_entity_save, entity_editor_shell,
    settings_page,
};

pub(crate) use self::helpers::worker_location_summary;
pub use self::list::list_view;
pub(crate) use self::serialize::{WorkerMode, build_worker_json, validate_worker_numeric_fields};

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

    let subtitle = live_worker
        .map(|w| {
            format!(
                "{} worker · {}",
                worker_kind_label(&w.kind),
                worker_location_summary(w)
            )
        })
        .or_else(|| Some("Worker configuration and runtime diagnostics".to_owned()));

    let cfg = EntityEditorConfig {
        title: worker.to_owned(),
        subtitle,
        file_path: None,
        kind: "worker".to_owned(),
        identifier: worker.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: false,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: Vec::new(),
        allow_text_toggle: true,
    };

    let read_body = worker_read_body(state, worker, live_worker, theme);
    let form_body = worker_form_body(state, worker, live_worker, theme);
    let worker_for_save = worker.to_owned();

    let shell = entity_editor_shell(
        state,
        &cfg,
        EditorLayout::Page(vec![]),
        Some(read_body),
        form_body,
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
    );

    settings_page(
        &format!("worker-detail-scroll-{worker}"),
        PageKind::Form,
        shell,
        theme,
    )
}
