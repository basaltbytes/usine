//! Project and Instance configuration revision history views (`Route::ProjectHistory`,
//! `Route::InstanceHistory`).

use chrono::{DateTime, Local, NaiveDate, TimeZone, Utc};
use rune::{Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::api::types::{
    ConfigurationEntityKey, ConfigurationRevisionSummary, ConfigurationRevisionView,
    ConfigurationWrite,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, clock_label, full_time_label, relative_time};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, loading_skeleton_panel, usine_mark_running_el,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    choice_pills, field_block, format_revision_value, generate_save_token, settings_page,
    settings_page_header, status_pill, unified_diff_view,
};
use crate::ui::settings::tabs::{instance_settings_tabs, project_settings_tabs};

const PROJECT_KIND_OPTIONS: &[(&str, &str)] = &[
    ("", "All"),
    ("project", "Project"),
    ("loop", "Loop"),
    ("repository", "Repository"),
    ("label", "Label"),
    ("binding", "Binding"),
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
    ("plugin", "Plugin"),
    ("settings", "Settings"),
];

fn dispatch_load_revisions(
    state: &mut AppState,
    project: Option<String>,
    before: Option<u64>,
) {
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

fn reference_today(state: &AppState) -> NaiveDate {
    if let Some(ms) = state.deterministic_now_ms
        && let Some(utc) = Utc.timestamp_millis_opt(ms).single()
    {
        return utc.date_naive();
    }
    Local::now().date_naive()
}

/// Formats an ISO-8601 revision timestamp into its day-group heading (`Today`, `Yesterday`, or
/// `DD Mon YYYY`).
pub(crate) fn revision_day_label(iso: &str, today: NaiveDate, use_utc: bool) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return "Unknown date".to_owned();
    };
    let date = if use_utc {
        parsed.with_timezone(&Utc).date_naive()
    } else {
        parsed.with_timezone(&Local).date_naive()
    };
    if date == today {
        return "Today".to_owned();
    }
    if today.pred_opt() == Some(date) {
        return "Yesterday".to_owned();
    }
    date.format("%d %b %Y").to_string()
}

fn group_revisions_by_day<'a>(
    revisions: &'a [ConfigurationRevisionSummary],
    today: NaiveDate,
    use_utc: bool,
) -> Vec<(String, Vec<&'a ConfigurationRevisionSummary>)> {
    let mut groups: Vec<(String, Vec<&'a ConfigurationRevisionSummary>)> = Vec::new();
    for rev in revisions {
        let label = revision_day_label(&rev.time, today, use_utc);
        if let Some(last) = groups.last_mut()
            && last.0 == label
        {
            last.1.push(rev);
        } else {
            groups.push((label, vec![rev]));
        }
    }
    groups
}

/// Checks whether the current operator can revert `detail` (admin for any revision, or project
/// maintainer for a single-entity revision touching only that project or one of its loops).
fn can_revert_revision(
    state: &AppState,
    project: Option<&str>,
    entities: &[ConfigurationEntityKey],
) -> bool {
    if state.is_admin() {
        return true;
    }
    let Some(proj) = project else {
        return false;
    };
    if !state.can("maintain", Some(proj)) || entities.len() != 1 {
        return false;
    }
    let Some(only) = entities.first() else {
        return false;
    };
    match only.kind.as_str() {
        "project" => only.identifier == proj,
        "loop" => only
            .identifier
            .split_once('/')
            .is_some_and(|(prefix, _)| prefix == proj),
        _ => false,
    }
}

fn entity_pill(key: &ConfigurationEntityKey, theme: &UsineTheme) -> El {
    let label = format!("{}: {}", key.kind, key.identifier);
    row()
        .h(20.0)
        .px(7.0)
        .shrink()
        .min_w(0.0)
        .max_w(340.0)
        .center_y()
        .radius(4.0)
        .fill(theme.colors.surface0)
        .border(1.0, theme.colors.border_subtle)
        .help(label.clone())
        .child(
            text(label)
                .font(theme.mono_sm())
                .color(theme.colors.subtext1)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

fn render_revision_detail_body(
    state: &AppState,
    project: Option<&str>,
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
        body = body.child(
            text("No entity changes recorded in this revision.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        for (idx, change) in detail.changes.iter().enumerate() {
            let before = format_revision_value(change.before.as_ref());
            let after = format_revision_value(change.after.as_ref());
            let safe_entity = sanitize_key_segment(&change.key.as_key_string());
            let title = format!("{} / {}", change.key.kind, change.key.identifier);
            body = body.child(unified_diff_view(
                &format!("history-diff-{number}-{idx}-{safe_entity}"),
                &title,
                &before,
                &after,
                theme,
            ));
        }
    }

    let can_revert = can_revert_revision(state, project, &detail.entities);
    if can_revert {
        let confirming = ui.confirm_revert == Some(number);
        let reverting = ui.reverting == Some(number);

        if !confirming {
            body = body.child(
                row().w_full().justify_between().center_y().child(
                    Button::new("Revert")
                        .icon(&icons::HISTORY)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Regular)
                        .disabled(ui.reverting.is_some())
                        .on_press(move |s: &mut AppState| {
                            s.history_ui.confirm_revert = Some(number);
                            s.history_ui.revert_error = None;
                            s.history_ui.revert_blocked.clear();
                        })
                        .build(&theme.kit)
                        .key(format!("history-revert-arm-{number}")),
                ),
            );
        } else {
            let mut entity_pills = row().w_full().gap(6.0).flex_wrap().center_y();
            for key in &detail.entities {
                entity_pills = entity_pills.child(entity_pill(key, theme));
            }

            let mut revert_card = col()
                .key(format!("history-revert-card-{number}"))
                .w_full()
                .padding(14.0)
                .gap(10.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.warning.alpha(0.08))
                .border(1.0, theme.colors.warning.alpha(0.38))
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(icon(&icons::ALERT, 15.0).color(theme.colors.warning))
                        .child(
                            text(format!("Revert revision #{number}?"))
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.warning),
                        ),
                )
                .child(
                    text("Reverting restores every entity touched by this revision. Later changes to the same entities can block a revert.")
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
                let mut err_box = col()
                    .key(format!("history-revert-err-{number}"))
                    .role("alert")
                    .w_full()
                    .padding(10.0)
                    .gap(8.0)
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.run_failed.alpha(0.10))
                    .border(1.0, theme.colors.run_failed.alpha(0.40))
                    .child(
                        text(err.clone())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.run_failed)
                            .wrap(),
                    );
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
                                .color(theme.colors.subtext1),
                        )
                        .child(blocked_pills);
                }
                revert_card = revert_card.child(err_box);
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

            body = body.child(revert_card);
        }
    }

    body
}

fn render_revision_card(
    state: &AppState,
    project: Option<&str>,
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
                .color(theme.colors.subtext1),
        )
        .child(
            text("·")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        )
        .child(
            text(time_display)
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
                .help(full_time_label(&rev.time)),
        );

    for entity in &rev.entities {
        meta_row = meta_row.child(entity_pill(entity, theme));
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
                .child(icon(chevron, 14.0).color(theme.colors.subtext0)),
        )
        .child(
            row()
                .h(22.0)
                .px(8.0)
                .center_y()
                .shrink_by(0.0)
                .radius(4.0)
                .fill(theme.colors.mauve.alpha(0.14))
                .border(1.0, theme.colors.mauve.alpha(0.32))
                .child(
                    text(format!("#{number}"))
                        .font(theme.mono_sm())
                        .color(theme.colors.mauve),
                ),
        )
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(5.0)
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
                            theme.colors.subtext0
                        })
                        .wrap(),
                )
                .child(meta_row),
        );

    let mut card = col()
        .key(format!("history-rev-{number}"))
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(header);

    if expanded {
        if let Some(loaded) = detail {
            card = card.child(render_revision_detail_body(
                state, project, number, loaded, theme,
            ));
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
                            .color(theme.colors.subtext0),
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

    let subtitle = match project {
        Some(p) => format!("Stored configuration revisions touching project {p} and its loops."),
        None => "All stored instance configuration revisions, newest first.".to_owned(),
    };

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

    // Filter bar: kind pills + identifier text filter + Apply / Clear.
    let kind_defs = if project.is_some() {
        PROJECT_KIND_OPTIONS
    } else {
        INSTANCE_KIND_OPTIONS
    };
    let kind_options: Vec<(String, String)> = kind_defs
        .iter()
        .map(|(val, label)| ((*val).to_owned(), (*label).to_owned()))
        .collect();
    let selected_kind = ui.kind_filter.as_deref().unwrap_or("");
    let kind_proj = project_owned.clone();
    let kind_pills = choice_pills(
        &format!("history-kind-{scope_slug}"),
        &kind_options,
        selected_kind,
        ui.loading,
        move |s: &mut AppState, val: String| {
            s.history_ui.kind_filter = (!val.is_empty()).then_some(val);
            dispatch_load_revisions(s, kind_proj.clone(), None);
        },
        theme,
    );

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

    let mut filter_actions = row()
        .gap(8.0)
        .center_y()
        .shrink_by(0.0)
        .child(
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

    let filter_bar = col()
        .key(format!("history-filters-{scope_slug}"))
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(kind_pills)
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
            "History",
            Some(&subtitle),
            Some(refresh_btn),
            theme,
        ))
        .child(filter_bar);

    if ui.loading && ui.revisions.is_empty() {
        body = body.child(loading_skeleton_panel(
            "Loading configuration history…",
            "Fetching stored configuration revisions.",
            4,
            theme,
        ));
    } else if let Some(err) = &ui.error {
        let retry_proj = project_owned.clone();
        body = body.child(
            col()
                .w_full()
                .gap(10.0)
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
            "No revisions match the active kind or identifier filter."
        } else {
            "Configuration edits will appear here as immutable revisions."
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
                                .color(theme.colors.subtext0),
                        ),
                );

            for rev in day_revs {
                group_col = group_col.child(render_revision_card(state, project, rev, theme));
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

    settings_page(&format!("history-scroll-{scope_slug}"), 1120.0, body, theme)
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
        .child(project_settings_tabs(state, project, theme))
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
        .child(instance_settings_tabs(state, theme))
        .child(history_page(state, None, theme))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use chrono::NaiveDate;
    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        ConfigurationEntityKey, ConfigurationRevisionChange, ConfigurationRevisionSummary,
        ConfigurationRevisionView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{instance_history_view, project_history_view, revision_day_label};
    use crate::state::AppState;

    fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    fn make_history_state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-history-test"), Some(tx));
        // Pin deterministic clock to 2026-12-10T18:00:00Z.
        state.deterministic_now_ms = Some(1_796_925_600_000);
        state.history_ui.revisions = vec![
            ConfigurationRevisionSummary {
                number: 12,
                actor: Some("ada".to_owned()),
                time: "2026-12-10T15:30:00Z".to_owned(),
                message: Some("Tune developer model".to_owned()),
                entities: vec![ConfigurationEntityKey::new("agent", "developer")],
            },
            ConfigurationRevisionSummary {
                number: 11,
                actor: None,
                time: "2026-12-09T09:15:00Z".to_owned(),
                message: None,
                entities: vec![ConfigurationEntityKey::new("settings", "instance")],
            },
            ConfigurationRevisionSummary {
                number: 10,
                actor: Some("bob".to_owned()),
                time: "2026-12-01T11:00:00Z".to_owned(),
                message: Some("Initial setup".to_owned()),
                entities: vec![ConfigurationEntityKey::new("project", "core")],
            },
        ];
        state.history_ui.next_before = Some(10);
        (state, rx)
    }

    fn instance_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col()
            .w(1160.0)
            .h(820.0)
            .child(instance_history_view(state, &state.theme, &mut overlays))
    }

    #[test]
    fn revision_day_label_formats_today_yesterday_and_older_dates() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        assert_eq!(
            revision_day_label("2026-12-10T15:30:00Z", today, true),
            "Today"
        );
        assert_eq!(
            revision_day_label("2026-12-09T09:15:00Z", today, true),
            "Yesterday"
        );
        assert_eq!(
            revision_day_label("2026-12-01T11:00:00Z", today, true),
            "01 Dec 2026"
        );
    }

    #[test]
    fn history_groups_by_day_filters_by_kind_and_paginates() {
        let (state, mut rx) = make_history_state();
        let mut rt = Runtime::new(state, instance_view, (1160.0, 820.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t == "Today"));
        assert!(texts.iter().any(|t| t == "Yesterday"));
        assert!(texts.iter().any(|t| t == "01 Dec 2026"));
        assert!(texts.iter().any(|t| t == "#12"));
        assert!(texts.iter().any(|t| t == "system"));
        assert!(texts.iter().any(|t| t == "Configuration update"));

        // Click kind filter pill `agent` -> dispatches LoadConfigurationRevisions.
        rt.click("history-kind-instance-agent");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected LoadConfigurationRevisions");
        assert!(matches!(
            cmd,
            AppCommand::LoadConfigurationRevisions {
                project: None,
                kind: Some(ref k),
                identifier: None,
                before: None,
            } if k == "agent"
        ));

        // Load older revisions pagination button.
        rt.state.history_ui.loading = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("history-load-more");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected paginated LoadConfigurationRevisions");
        assert!(matches!(
            cmd,
            AppCommand::LoadConfigurationRevisions {
                before: Some(10),
                ..
            }
        ));
    }

    #[test]
    fn history_expand_fetches_detail_renders_diff_and_reverts_with_blocked_display() {
        let (state, mut rx) = make_history_state();
        let mut rt = Runtime::new(state, instance_view, (1160.0, 820.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        // Expanding rev #12 dispatches LoadConfigurationRevision { number: 12 }.
        rt.click("history-rev-toggle-12");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.history_ui.expanded.contains(&12));
        let cmd = rx.try_recv().expect("expected LoadConfigurationRevision");
        assert!(matches!(cmd, AppCommand::LoadConfigurationRevision { number: 12 }));

        // Populate revision detail -> diff renders before/after lines.
        rt.state.history_ui.loading_details.remove(&12);
        rt.state.history_ui.details.insert(
            12,
            ConfigurationRevisionView {
                number: 12,
                actor: Some("ada".to_owned()),
                time: "2026-12-10T15:30:00Z".to_owned(),
                message: Some("Tune developer model".to_owned()),
                entities: vec![ConfigurationEntityKey::new("agent", "developer")],
                changes: vec![ConfigurationRevisionChange {
                    key: ConfigurationEntityKey::new("agent", "developer"),
                    before: Some(json!({ "model": "model-1" })),
                    after: Some(json!({ "model": "model-2" })),
                    position: None,
                    before_text: None,
                    after_text: None,
                }],
                can: None,
            },
        );
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("model-1")));
        assert!(texts.iter().any(|t| t.contains("model-2")));

        // Two-step revert flow.
        rt.click("history-revert-arm-12");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.history_ui.confirm_revert, Some(12));

        rt.state.history_ui.revert_message = TextEdit::new("rolling back model");
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        rt.click("history-revert-confirm-12");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected RevertConfigurationRevision");
        match cmd {
            AppCommand::RevertConfigurationRevision { number, write } => {
                assert_eq!(number, 12);
                assert_eq!(write.expected, 12);
                assert_eq!(write.message.as_deref(), Some("rolling back model"));
            }
            _ => panic!("expected RevertConfigurationRevision"),
        }

        // Simulate 409 ConfigurationRevertBlocked error display.
        rt.state.history_ui.reverting = None;
        rt.state.history_ui.revert_error = Some("Later revision modified this entity".to_owned());
        rt.state.history_ui.revert_blocked =
            vec![ConfigurationEntityKey::new("agent", "developer")];
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Later revision modified this entity"))
        );
        assert!(texts.iter().any(|t| t == "agent:developer"));
    }

    #[test]
    fn project_history_view_renders_tabs_and_project_scoped_filters() {
        let (mut state, _rx) = make_history_state();
        state.history_ui.project = Some("core".to_owned());
        fn proj_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col()
                .w(1160.0)
                .h(820.0)
                .child(project_history_view(state, "core", &state.theme, &mut overlays))
        }
        let mut rt = Runtime::new(state, proj_view, (1160.0, 820.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        assert!(rt.find("project-history-page-core").is_some());
        assert!(rt.find("history-kind-project-core-loop").is_some());
        assert!(rt.find("history-kind-project-core-settings").is_none());
    }
}
