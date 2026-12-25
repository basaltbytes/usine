//! Workers list view (`Route::Workers`), active worker table rows, and removed workers card.

use rune::{Cursor, El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{RemovedWorkerView, WorkerConfigurationView};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError};

use super::form::worker_form_body;
use super::helpers::{
    creation_failure_title, preflight_summary_pill, run_preflight_button, worker_kind_label,
    worker_location_summary, workers_snapshot,
};
use super::serialize::{WorkerMode, build_worker_json, validate_worker_numeric_fields};
use super::status::WorkerStatus;
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, day_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, Column, DataTable, data_table, empty_state, slot_bars};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EditorLayout, create_entity_panel, dispatch_entity_save, field_divider, settings_card,
    settings_page, settings_page_header, status_pill,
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
    let status = WorkerStatus::of(state, &worker.name);
    let mut upgrade = None;
    match status {
        WorkerStatus::Paused => {
            let pill = status_pill(&status.label(), status.tone(theme), theme);
            name_col = name_col.child(pill.shrink_by(0.0));
        }
        WorkerStatus::AwaitingUpgrade(_) => {
            upgrade = Some(
                text(status.label())
                    .font(theme.kit.ty.small)
                    .color(status.tone(theme))
                    .wrap(),
            );
        }
        _ => {}
    }

    let slots_el = if let Some(slots) = worker.slots.as_ref() {
        row()
            .gap(8.0)
            .center_y()
            .children(slot_bars(slots.leased, slots.capacity, theme))
            .child(
                text(format!("{} / {}", slots.leased, slots.capacity))
                    .font(theme.body_sm())
                    .color(theme.colors.text_secondary),
            )
    } else {
        text(format!("{} max", worker.max_concurrent_attempts))
            .font(theme.body_sm())
            .color(theme.detail_ink)
    };

    let cells = [
        col().gap(4.0).child(name_col).children(upgrade),
        row().child(status_pill(
            worker_kind_label(&worker.kind),
            theme.colors.text_secondary,
            theme,
        )),
        text(worker_location_summary(worker))
            .help(worker_location_summary(worker))
            .font(theme.mono_sm())
            .color(theme.colors.text_muted)
            .truncate(),
        row().center_y().child(slots_el),
        // Starts on the line of the other cells.
        col()
            .pt(12.0)
            .pb(8.0)
            .gap(6.0)
            .child(preflight_summary_pill(state, &worker.name, theme))
            .child(run_preflight_button(state, worker, "list", theme)),
    ];

    let clickable_left = row()
        .key(format!("worker-row-open-{safe_name}"))
        .role("button")
        .label(format!("Open worker {}", worker.name))
        .center_y()
        .py(12.0)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .hover_fill(theme.colors.hover_subtle)
        .opens_page(ids::WORKER_OPEN.on(nav_name.as_str()))
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(ids::WORKER_OPEN.on(nav_name.as_str()), tx);
        });

    let mut wrapper = col()
        .key(format!("worker-row-{safe_name}"))
        .w_full()
        .child(WORKERS.row_with_action(clickable_left, cells));

    if let Some(prov) = worker.provisioning.as_ref()
        && prov.blocked
    {
        wrapper = wrapper.child(
            Callout::danger()
                .title(format!(
                    "{}: {} (next try {})",
                    creation_failure_title(prov),
                    prov.message,
                    day_time_label(&prov.retry_at)
                ))
                .build(&theme.kit)
                .key(format!("worker-row-prov-blocked-{safe_name}")),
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
                            theme.colors.text_muted
                        },
                        theme,
                    )),
            )
            .child(
                text(status_label)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .wrap(),
            );

        if let Some(err) = state.workers_ui.discard_errors.get(&rem.name) {
            left = left.child(
                text(err.clone())
                    .role("alert")
                    .font(theme.kit.ty.small)
                    .color(theme.ink(theme.colors.run_failed))
                    .wrap_anywhere(),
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
        let form_body = worker_form_body(state, &id, theme);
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
                dispatch_entity_save(s, payload);
            },
            |s: &mut AppState, _| s.entity_editor.reset(),
            None,
            theme,
        );
        return settings_page(state, "workers-create-scroll", panel, theme);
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
                state,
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
        let table = WORKERS.build(rows, state, theme);
        content = content.child(table);
    }

    if !removed_workers.is_empty() {
        content = content.child(removed_workers_card(state, removed_workers, theme));
    }

    settings_page(state, "workers-list-scroll", content, theme)
}
