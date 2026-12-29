//! Project and Instance configuration revision history views (`Route::ProjectHistory`,
//! `Route::InstanceHistory`).

mod dates;
mod entities;
#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
mod tests;

use std::borrow::Cow;

use chrono::{DateTime, Local, NaiveDate, TimeZone, Utc};
use rune::{Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use usine_rune_core::api::types::{
    Can, ConfigurationRevisionChange, ConfigurationRevisionSummary, ConfigurationRevisionView,
    ConfigurationWrite,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, clock_label, full_time_label, relative_time};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{
    Callout, SegmentedControl, compact_empty_state, empty_state, loading_skeleton_panel, mono_chip,
    standard_card, usine_mark_running_el,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    DiffSide, field_block, format_revision_value, generate_save_token, settings_page,
    settings_page_header, source_language, status_pill, unified_diff_view,
};
use crate::ui::settings::tabs::{instance_settings_tabs, project_settings_tabs};
#[cfg(test)]
use dates::revision_day_label;
use dates::{group_revisions_by_day, reference_today};
use entities::entity_link;

const PROJECT_KIND_OPTIONS: &[(&str, &str)] = &[
    ("", "All"),
    ("project", "Project"),
    ("loop", "Loop"),
    ("repository", "Repository"),
    ("label", "Label"),
    ("binding", "Binding"),
    ("rule", "Supervisor rule"),
];

const INSTANCE_KIND_OPTIONS: &[(&str, &str)] = &[
    ("", "All"),
    ("loop", "Loop"),
    ("agent", "Agent"),
    ("worker", "Worker"),
    ("project", "Project"),
    ("repository", "Repository"),
    ("label", "Label"),
    ("binding", "Binding"),
    ("rule", "Supervisor rule"),
    ("plugin", "Plugin"),
    ("settings", "Settings"),
];

fn dispatch_load_revisions(state: &mut AppState, project: Option<String>, before: Option<u64>) {
    let kind = state.history_ui.kind_filter.clone();
    let identifier = {
        let trimmed = state.history_ui.identifier_filter.text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    };
    if before.is_some() {
        state.history_ui.loading_more = true;
    } else {
        state.history_ui.loading = true;
    }
    state.history_ui.error = None;
    state.send(AppCommand::LoadConfigurationRevisions {
        project,
        kind,
        identifier,
        before,
    });
}

/// The two sides that the diff of `change` compares, each a text with its language: the file of the
/// entity, or the JSON of the stored values when an older revision comes without text.
fn change_sides(change: &ConfigurationRevisionChange) -> [(Cow<'_, str>, Option<&'static str>); 2] {
    if let (Some(before), Some(after)) = (&change.before_text, &change.after_text) {
        return [before, after].map(|text| {
            // The server writes an agent or a loop that today's rules refuse as YAML, not as its
            // file, so one side can be YAML and the other Markdown.
            let language = if text.starts_with("---") {
                source_language(&change.key.kind)
            } else {
                "yaml"
            };
            (text.into(), Some(language))
        });
    }
    [&change.before, &change.after].map(|value| {
        let value = value.as_ref();
        let structured = value.is_some_and(|value| value.is_object() || value.is_array());
        (
            format_revision_value(value).into(),
            structured.then_some("json"),
        )
    })
}

fn render_revision_detail_body(
    state: &AppState,
    number: u64,
    detail: &ConfigurationRevisionView,
    theme: &UsineTheme,
) -> El {
    let ui = &state.history_ui;
    let mut body = col()
        .key(format!("history-rev-detail-{number}"))
        .w_full()
        .pt(12.0)
        .gap(12.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

    if detail.changes.is_empty() {
        body = body.child(compact_empty_state(
            "No entity changes recorded in this revision.",
            theme,
        ));
    } else {
        for (idx, change) in detail.changes.iter().enumerate() {
            let sides = change_sides(change);
            let [before, after] = sides.each_ref().map(|(text, language)| DiffSide {
                text,
                language: *language,
            });
            let safe_entity = sanitize_key_segment(&change.key.as_key_string());
            let title = format!("{} / {}", change.key.kind, change.key.identifier);
            body = body.child(unified_diff_view(
                &format!("history-diff-{number}-{idx}-{safe_entity}"),
                &title,
                before,
                after,
                theme,
            ));
        }
    }

    let revert = detail
        .can
        .as_ref()
        .map(|can| &can.revert_configuration_revision);
    let can_revert = revert.is_some_and(|can| can.allowed);
    let confirming = can_revert && ui.confirm_revert == Some(number);
    let reverting = ui.reverting == Some(number);

    if !confirming {
        let mut arm = row().w_full().gap(8.0).center_y().child(
            Button::new("Revert")
                .icon(&icons::HISTORY)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Regular)
                .disabled(!can_revert || ui.reverting.is_some())
                .on_press(move |s: &mut AppState| {
                    s.history_ui.confirm_revert = Some(number);
                    s.history_ui.revert_error = None;
                    s.history_ui.revert_blocked.clear();
                })
                .build(&theme.kit)
                .shrink_by(0.0)
                .key(format!("history-revert-arm-{number}")),
        );
        if let Some(reason) = revert.and_then(Can::reason_plain) {
            arm = arm.child(
                text(reason)
                    .font(theme.kit.ty.small)
                    .color(theme.detail_ink)
                    .wrap(),
            );
        }
        return body.child(arm);
    }

    let mut entity_pills = row().w_full().gap(6.0).flex_wrap().center_y();
    for key in &detail.entities {
        let label = format!("{}: {}", key.kind, key.identifier);
        entity_pills = entity_pills.child(mono_chip(&label, theme).help(label));
    }

    let mut revert_card = col()
        .key(format!("history-revert-card-{number}"))
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.warning.alpha(0.08))
        .border(1.0, tone_border(theme.colors.warning))
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(icon(&icons::ALERT, 15.0).color(theme.colors.warning))
                .child(
                    text(format!("Revert revision #{number}?"))
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.ink(theme.colors.warning)),
                ),
        )
        .child(
            text("Restores all entities from this revision unless modified by a later revision.")
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap(),
        )
        .child(entity_pills)
        .child(field_block(
            "Revert message (optional)",
            None,
            None,
            TextInput::new(&ui.revert_message)
                .placeholder("Reason for reverting…")
                .width(None)
                .read_only(reverting)
                .on_edit(|s: &mut AppState| &mut s.history_ui.revert_message)
                .build(&theme.kit)
                .key(format!("history-revert-msg-{number}")),
            theme,
        ));

    if let Some(err) = &ui.revert_error {
        let mut err_box = Callout::danger().role("alert").title(err);
        if !ui.revert_blocked.is_empty() {
            let mut blocked_pills = row().w_full().gap(6.0).flex_wrap();
            for blocked in &ui.revert_blocked {
                blocked_pills = blocked_pills.child(status_pill(
                    &blocked.as_key_string(),
                    theme.colors.run_failed,
                    theme,
                ));
            }
            err_box = err_box
                .child(
                    text("Conflicting entities changed by later revisions:")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_secondary),
                )
                .child(blocked_pills);
        }
        revert_card = revert_card.child(
            err_box
                .build(&theme.kit)
                .key(format!("history-revert-err-{number}")),
        );
    }

    revert_card = revert_card.child(
        row()
            .gap(8.0)
            .center_y()
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Regular)
                    .disabled(reverting)
                    .on_press(|s: &mut AppState| {
                        s.history_ui.confirm_revert = None;
                        s.history_ui.revert_error = None;
                        s.history_ui.revert_blocked.clear();
                    })
                    .build(&theme.kit)
                    .key(format!("history-revert-cancel-{number}")),
            )
            .child(
                Button::new(if reverting {
                    "Reverting…"
                } else {
                    "Confirm revert"
                })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .disabled(reverting)
                .on_press(move |s: &mut AppState| {
                    let expected = s
                        .history_ui
                        .revisions
                        .iter()
                        .map(|r| r.number)
                        .max()
                        .unwrap_or(number);
                    let message = {
                        let trimmed = s.history_ui.revert_message.text.trim();
                        (!trimmed.is_empty()).then(|| trimmed.to_owned())
                    };
                    let save = generate_save_token();
                    s.history_ui.reverting = Some(number);
                    s.history_ui.revert_error = None;
                    s.history_ui.revert_blocked.clear();
                    s.send(AppCommand::RevertConfigurationRevision {
                        number,
                        write: ConfigurationWrite {
                            expected,
                            message,
                            save: Some(save),
                        },
                    });
                })
                .build(&theme.kit)
                .key(format!("history-revert-confirm-{number}")),
            ),
    );
    body.child(revert_card)
}

fn render_revision_card(
    state: &AppState,
    rev: &ConfigurationRevisionSummary,
    theme: &UsineTheme,
) -> El {
    let number = rev.number;
    let expanded = state.history_ui.expanded.contains(&number);
    let loading_detail = state.history_ui.loading_details.contains(&number);
    let detail = state.history_ui.details.get(&number);

    let message = rev
        .message
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    let actor = rev
        .actor
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .unwrap_or("system");

    let clock = clock_label(&rev.time);
    let time_display = if state.deterministic_now_ms.is_some() {
        clock.clone()
    } else {
        format!("{} · {}", relative_time(&rev.time), clock)
    };

    let chevron = if expanded {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };

    let mut meta_row = row()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(
            text(actor.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(
            text("·")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        )
        .child(
            text(time_display)
                .font(theme.tabular_xs())
                .color(theme.colors.text_muted)
                .help(full_time_label(&rev.time)),
        );

    for entity in &rev.entities {
        let existing = rev.existing.iter().find(|existing| existing.key == *entity);
        meta_row = meta_row.child(entity_link(number, entity, existing, theme));
    }

    let header = row()
        .key(format!("history-rev-toggle-{number}"))
        .role("button")
        .w_full()
        .gap(12.0)
        .items_start()
        .cursor(Cursor::Pointer)
        .focusable(true)
        .on_press(move |s: &mut AppState| {
            if s.history_ui.expanded.contains(&number) {
                s.history_ui.expanded.remove(&number);
                if s.history_ui.confirm_revert == Some(number) {
                    s.history_ui.confirm_revert = None;
                }
            } else {
                s.history_ui.expanded.insert(number);
                if !s.history_ui.details.contains_key(&number)
                    && !s.history_ui.loading_details.contains(&number)
                {
                    s.history_ui.loading_details.insert(number);
                    s.send(AppCommand::LoadConfigurationRevision { number });
                }
            }
        })
        .child(
            row()
                .pt(2.0)
                .shrink_by(0.0)
                .child(icon(chevron, 14.0).color(theme.colors.text_muted)),
        )
        .child(status_pill(
            &format!("#{number}"),
            theme.colors.accent,
            theme,
        ))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .child(
                    text(message.unwrap_or("Configuration update").to_owned())
                        .font(if message.is_some() {
                            theme.kit.ty.ui_medium
                        } else {
                            theme.kit.ty.ui
                        })
                        .color(if message.is_some() {
                            theme.colors.text
                        } else {
                            theme.colors.text_muted
                        })
                        .wrap(),
                )
                .child(meta_row),
        );

    let mut card = standard_card(theme)
        .key(format!("history-rev-{number}"))
        .child(header);

    if expanded {
        if let Some(loaded) = detail {
            card = card.child(render_revision_detail_body(state, number, loaded, theme));
        } else if loading_detail {
            card = card.child(
                row()
                    .key(format!("history-rev-loading-{number}"))
                    .pt(8.0)
                    .gap(8.0)
                    .center_y()
                    .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                    .child(usine_mark_running_el(14.0, theme))
                    .child(
                        text(format!("Loading changes for revision #{number}…"))
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text_muted),
                    ),
            );
        } else {
            card = card.child(
                row()
                    .pt(8.0)
                    .gap(8.0)
                    .center_y()
                    .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                    .child(
                        Button::new("Load revision diff")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.history_ui.loading_details.insert(number);
                                s.send(AppCommand::LoadConfigurationRevision { number });
                            })
                            .build(&theme.kit)
                            .key(format!("history-rev-retry-detail-{number}")),
                    ),
            );
        }
    }

    card
}

fn history_page(state: &AppState, project: Option<&str>, theme: &UsineTheme) -> El {
    let ui = &state.history_ui;
    let scope_slug = project
        .map(|p| format!("project-{}", sanitize_key_segment(p)))
        .unwrap_or_else(|| "instance".to_owned());
    let project_owned = project.map(ToOwned::to_owned);

    let refresh_proj = project_owned.clone();
    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Regular)
        .disabled(ui.loading)
        .on_press(move |s: &mut AppState| {
            dispatch_load_revisions(s, refresh_proj.clone(), None);
        })
        .build(&theme.kit)
        .key(format!("history-refresh-{scope_slug}"));

    // Filter bar: kind switch + identifier text filter + Apply / Clear.
    let kind_defs = if project.is_some() {
        PROJECT_KIND_OPTIONS
    } else {
        INSTANCE_KIND_OPTIONS
    };
    let selected_kind = ui.kind_filter.as_deref().unwrap_or("");
    let kind_proj = project_owned.clone();
    let kind_switch = SegmentedControl::new(
        format!("history-kind-{scope_slug}"),
        "Revision kind",
        kind_defs.iter().copied(),
        selected_kind,
    )
    .disabled(ui.loading)
    .on_pick(move |s, kind, _| {
        s.history_ui.kind_filter = (!kind.is_empty()).then(|| kind.to_owned());
        dispatch_load_revisions(s, kind_proj.clone(), None);
    })
    .build(theme);

    let apply_proj_submit = project_owned.clone();
    let apply_proj_btn = project_owned.clone();
    let clear_proj = project_owned.clone();
    let has_active_filter =
        ui.kind_filter.is_some() || !ui.identifier_filter.text.trim().is_empty();

    let id_input = TextInput::new(&ui.identifier_filter)
        .placeholder("Filter by identifier…")
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.history_ui.identifier_filter)
        .on_submit(move |s: &mut AppState, _| {
            dispatch_load_revisions(s, apply_proj_submit.clone(), None);
        })
        .build(&theme.kit)
        .key(format!("history-id-filter-{scope_slug}"));

    let mut filter_actions = row().gap(8.0).center_y().shrink_by(0.0).child(
        Button::new("Apply")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Regular)
            .disabled(ui.loading)
            .on_press(move |s: &mut AppState| {
                dispatch_load_revisions(s, apply_proj_btn.clone(), None);
            })
            .build(&theme.kit)
            .key(format!("history-apply-{scope_slug}")),
    );
    if has_active_filter {
        filter_actions = filter_actions.child(
            Button::new("Clear")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .disabled(ui.loading)
                .on_press(move |s: &mut AppState| {
                    s.history_ui.kind_filter = None;
                    s.history_ui.identifier_filter = TextEdit::default();
                    dispatch_load_revisions(s, clear_proj.clone(), None);
                })
                .build(&theme.kit)
                .key(format!("history-clear-{scope_slug}")),
        );
    }

    let filter_bar = standard_card(theme)
        .key(format!("history-filters-{scope_slug}"))
        .child(kind_switch)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(col().grow(1.0).shrink().min_w(200.0).child(id_input))
                .child(filter_actions),
        );

    let mut body = col()
        .key(format!("history-content-{scope_slug}"))
        .w_full()
        .gap(16.0)
        .child(settings_page_header(
            state,
            "History",
            None,
            Some(refresh_btn),
            theme,
        ))
        .child(match project {
            Some(project) => project_settings_tabs(state, project, theme),
            None => instance_settings_tabs(state, theme),
        })
        .child(filter_bar);

    if ui.loading && ui.revisions.is_empty() {
        body = body.child(loading_skeleton_panel(
            "Loading configuration history…",
            4,
            theme,
        ));
    } else if let Some(err) = &ui.error {
        let retry_proj = project_owned.clone();
        body = body.child(
            col()
                .w_full()
                .gap(12.0)
                .child(
                    Callout::danger()
                        .role("alert")
                        .title("Could not load configuration history")
                        .description(err.clone())
                        .build(&theme.kit)
                        .key(format!("history-error-{scope_slug}")),
                )
                .child(
                    row().child(
                        Button::new("Retry")
                            .icon(&icons::REFRESH)
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Regular)
                            .on_press(move |s: &mut AppState| {
                                dispatch_load_revisions(s, retry_proj.clone(), None);
                            })
                            .build(&theme.kit)
                            .key(format!("history-retry-{scope_slug}")),
                    ),
                ),
        );
    } else if ui.revisions.is_empty() {
        let empty_desc = if has_active_filter {
            "No matching revisions."
        } else {
            ""
        };
        body = body.child(empty_state(
            &icons::HISTORY,
            "No revisions",
            empty_desc,
            None,
            theme,
        ));
    } else {
        let today = reference_today(state);
        let use_utc = state.deterministic_now_ms.is_some();
        let groups = group_revisions_by_day(&ui.revisions, today, use_utc);

        for (day_idx, (day_label, day_revs)) in groups.into_iter().enumerate() {
            let safe_day = sanitize_key_segment(&day_label);
            let mut group_col = col()
                .key(format!("history-day-{day_idx}-{safe_day}"))
                .w_full()
                .gap(8.0)
                .child(
                    row()
                        .w_full()
                        .pb(6.0)
                        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                        .child(
                            text(day_label)
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.text_muted),
                        ),
                );

            for rev in day_revs {
                group_col = group_col.child(render_revision_card(state, rev, theme));
            }
            body = body.child(group_col);
        }

        if let Some(before) = ui.next_before {
            let more_proj = project_owned;
            body = body.child(
                row().w_full().pt(4.0).child(
                    Button::new(if ui.loading_more {
                        "Loading older revisions…"
                    } else {
                        "Load older revisions"
                    })
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .disabled(ui.loading_more)
                    .on_press(move |s: &mut AppState| {
                        dispatch_load_revisions(s, more_proj.clone(), Some(before));
                    })
                    .build(&theme.kit)
                    .key("history-load-more"),
                ),
            );
        }
    }

    settings_page(state, &format!("history-scroll-{scope_slug}"), body, theme)
}

/// Renders `Route::ProjectHistory`.
pub fn project_history_view(
    state: &AppState,
    project: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe_project = sanitize_key_segment(project);
    col()
        .key(format!("project-history-page-{safe_project}"))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(history_page(state, Some(project), theme))
}

/// Renders `Route::InstanceHistory`.
pub fn instance_history_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    col()
        .key("instance-history-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(history_page(state, None, theme))
}
