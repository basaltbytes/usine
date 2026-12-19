//! Workers list view (`Route::Workers`), active worker table rows, and removed workers card.

use rune::{Color, Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize};
use usine_rune_core::api::types::{RemovedWorkerView, WorkerConfigurationView};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::form::worker_form_body;
use super::helpers::{
    creation_failure_title, preflight_summary_pill, run_preflight_button, slot_cells_el,
    worker_kind_label, worker_location_summary, workers_snapshot,
};
use super::serialize::{WorkerMode, build_worker_json, validate_worker_numeric_fields};
use crate::state::{AppState, Route, day_time_label};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{Column, DataTable, data_table, empty_state};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EditorLayout, PageKind, create_entity_panel, dispatch_entity_save, field_divider,
    settings_card, settings_page, settings_page_header, status_pill,
};

const WORKERS: DataTable<5> = data_table(
    "workers-list",
    [
        Column::Flex("Worker", 160.0),
        Column::Left("Kind", 96.0),
        Column::Left("Location", 200.0),
        Column::Left("Slots", 140.0),
        Column::Left("Preflight", 240.0),
    ],
);

fn worker_list_row(state: &AppState, worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let safe_name = sanitize_key_segment(&worker.name);
    let nav_name = worker.name.clone();

    let mut name_col = row().gap(6.0).center_y().child(
        text(worker.name.clone())
            .help(worker.name.clone())
            .font(theme.body_sm())
            .color(theme.colors.text)
            .truncate()
            .shrink()
            .min_w(0.0),
    );
    if worker.paused {
        name_col =
            name_col.child(status_pill("Paused", theme.colors.warning, theme).shrink_by(0.0));
    }

    let slots_el = if let Some(slots) = worker.slots.as_ref() {
        row()
            .gap(8.0)
            .center_y()
            .child(slot_cells_el(slots, theme))
            .child(
                text(format!("{} / {}", slots.leased, slots.capacity))
                    .font(theme.body_sm())
                    .color(theme.colors.subtext1),
            )
    } else {
        text(format!("{} max", worker.max_concurrent_attempts))
            .font(theme.body_sm())
            .color(theme.colors.overlay0)
    };

    let [name, kind, location, slots, preflight] = WORKERS.cells([
        name_col,
        row().child(status_pill(
            worker_kind_label(&worker.kind),
            theme.colors.subtext1,
            theme,
        )),
        text(worker_location_summary(worker))
            .help(worker_location_summary(worker))
            .font(theme.mono_sm())
            .color(theme.colors.subtext0)
            .truncate(),
        row().center_y().child(slots_el),
        col()
            .py(10.0)
            .gap(6.0)
            .child(preflight_summary_pill(worker, theme))
            .child(run_preflight_button(state, worker, "list", theme)),
    ]);

    let clickable_left = row()
        .key(format!("worker-row-open-{safe_name}"))
        .role("button")
        .label(format!("Open worker {}", worker.name))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(12.0)
        .center_y()
        .py(12.0)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .hover_fill(Color::WHITE.alpha(0.04))
        .on_press(move |s: &mut AppState| {
            s.request_navigate(Route::WorkerDetail {
                worker: nav_name.clone(),
            });
        })
        .children([name, kind, location, slots]);

    let mut wrapper = col().key(format!("worker-row-{safe_name}")).w_full().child(
        row()
            .w_full()
            .px(12.0)
            .gap(12.0)
            .items_start()
            .child(clickable_left)
            .child(preflight),
    );

    if let Some(prov) = worker.provisioning.as_ref()
        && prov.blocked
    {
        wrapper = wrapper.child(
            row()
                .key(format!("worker-row-prov-blocked-{safe_name}"))
                .role("alert")
                .w_full()
                .px(16.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .fill(theme.colors.run_failed.alpha(0.09))
                .border_sides([1.0, 0.0, 0.0, 0.0], tone_border(theme.colors.run_failed))
                .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
                .child(
                    text(format!(
                        "{}: {} (next try {})",
                        creation_failure_title(prov),
                        prov.message,
                        day_time_label(&prov.retry_at)
                    ))
                    .font(theme.body_sm())
                    .color(theme.colors.run_failed)
                    .wrap(),
                ),
        );
    }

    wrapper
}

fn removed_workers_card(state: &AppState, removed: &[RemovedWorkerView], theme: &UsineTheme) -> El {
    let mut rows = col().w_full().gap(6.0);
    for (idx, rem) in removed.iter().enumerate() {
        let safe_name = sanitize_key_segment(&rem.name);
        let discarding = state.workers_ui.discarding.contains(&rem.name);
        let disabled = rem.running > 0 || discarding;
        let worker_name = rem.name.clone();
        let status_label = if rem.running == 0 {
            "Ready to discard leftovers".to_owned()
        } else {
            "Wait for active attempts to finish before discarding leftovers.".to_owned()
        };

        let mut left = col()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .gap(2.0)
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .flex_wrap()
                    .child(
                        text(rem.name.clone())
                            .help(rem.name.clone())
                            .font(theme.mono_md())
                            .color(theme.colors.text)
                            .truncate()
                            .shrink()
                            .min_w(0.0),
                    )
                    .child(status_pill(
                        &format!("{} running", rem.running),
                        if rem.running > 0 {
                            theme.colors.run_active
                        } else {
                            theme.colors.subtext0
                        },
                        theme,
                    )),
            )
            .child(
                text(status_label)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap(),
            );

        if let Some(err) = state.workers_ui.discard_errors.get(&rem.name) {
            left = left.child(
                text(err.clone())
                    .role("alert")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed)
                    .wrap(),
            );
        }

        let r = row()
            .key(format!("removed-worker-{safe_name}"))
            .w_full()
            .py(6.0)
            .gap(12.0)
            .justify_between()
            .center_y()
            .child(left)
            .child(
                Button::new(if discarding {
                    "Discarding…"
                } else {
                    "Discard leftovers"
                })
                .icon(&icons::TRASH)
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .disabled(disabled)
                .on_press(move |s: &mut AppState| {
                    s.workers_ui.discarding.insert(worker_name.clone());
                    s.workers_ui.discard_errors.remove(&worker_name);
                    s.send(AppCommand::DiscardWorkerLeftovers {
                        worker: worker_name.clone(),
                    });
                })
                .build(&theme.kit)
                .key(format!("removed-worker-discard-{safe_name}")),
            );
        rows = rows.child(r);
        if idx + 1 < removed.len() {
            rows = rows.child(field_divider(theme));
        }
    }

    settings_card(
        "Removed workers",
        Some("Workers removed from configuration that still hold state or draining attempts."),
        Some(status_pill(
            &format!("{}", removed.len()),
            theme.colors.warning,
            theme,
        )),
        rows,
        theme,
    )
}

/// Renders `Route::Workers`.
pub fn list_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    if state.entity_editor.create_kind.as_deref() == Some("worker") {
        let id = state.entity_editor.identifier.clone();
        let form_body = worker_form_body(state, &id, None, theme);
        let panel = create_entity_panel(
            state,
            EditorLayout::Page(vec![]),
            "worker",
            "New worker",
            "Worker name",
            "build-1",
            "Lowercase kebab-case identifier (e.g. local, eu-1, cloudflare-1).",
            form_body,
            |s: &mut AppState| {
                let wid = s.entity_editor.identifier.clone();
                let problems = validate_worker_numeric_fields(&s.entity_editor.form_value, &wid);
                if !problems.is_empty() {
                    s.entity_editor.write_error =
                        Some(ConfigurationWriteError::ConfigurationInvalid {
                            message: "Fix invalid numeric values before saving.".to_owned(),
                            problems,
                        });
                    return;
                }
                let payload =
                    build_worker_json(&s.entity_editor.form_value, &wid, WorkerMode::Create);
                dispatch_entity_save(s, "worker", &wid, Some(payload), None);
            },
            |s: &mut AppState| {
                s.entity_editor.reset();
            },
            theme,
        );
        return settings_page("workers-create-scroll", PageKind::Form, panel, theme);
    }

    let (workers, removed_workers) = workers_snapshot(state);
    let subtitle = if workers.len() == 1 {
        "1 worker".to_owned()
    } else {
        format!("{} workers", workers.len())
    };

    let new_btn = state.is_admin().then(|| {
        Button::new("New worker")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                s.entity_editor.start_create("worker", None, None);
            })
            .build(&theme.kit)
            .key("workers-new-button")
    });

    let mut content =
        col()
            .key("workers-list-content")
            .w_full()
            .gap(16.0)
            .child(settings_page_header(
                "Workers",
                Some(&subtitle),
                new_btn,
                theme,
            ));

    if let Some(err) = state.workers_ui.error.as_deref()
        && workers.is_empty()
    {
        content = content.child(
            Callout::danger()
                .role("alert")
                .title("Could not load workers")
                .description(err.to_owned())
                .build(&theme.kit)
                .key("workers-load-error"),
        );
    }

    let all_unstarted = !workers.is_empty() && workers.iter().all(|w| w.slots.is_none());
    if all_unstarted {
        content = content.child(
            Callout::info()
                .title("GitHub setup incomplete")
                .description("No attempts run until GitHub setup is complete.")
                .build(&theme.kit)
                .key("workers-setup-notice"),
        );
    }

    if workers.is_empty() {
        let empty_action = state.is_admin().then(|| {
            Button::new("New worker")
                .icon(&icons::PLUS)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    s.entity_editor.start_create("worker", None, None);
                })
                .build(&theme.kit)
                .key("workers-empty-new-button")
        });
        content = content.child(empty_state(
            &icons::SERVER,
            "No workers configured",
            "A worker is a local host, SSH machine, or Cloudflare sandbox that runs agent attempts.",
            empty_action,
            theme,
        ));
    } else {
        let rows = workers
            .iter()
            .map(|worker| worker_list_row(state, worker, theme));
        let table = WORKERS.build(rows, theme);
        content = content.child(table);
    }

    if !removed_workers.is_empty() {
        content = content.child(removed_workers_card(state, removed_workers, theme));
    }

    settings_page("workers-list-scroll", PageKind::List, content, theme)
}
