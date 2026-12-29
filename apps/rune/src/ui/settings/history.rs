//! Project and Instance configuration revision history views (`Route::ProjectHistory`,
//! `Route::InstanceHistory`).

mod dates;
mod entities;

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
    field_block, format_revision_value, generate_save_token, settings_page, settings_page_header,
    source_language, status_pill, unified_diff_view,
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

/// The texts that the diff of `change` compares, and their language: the file of the entity, or the
/// JSON of the stored values when an older revision comes without text.
fn change_texts(
    change: &ConfigurationRevisionChange,
) -> (Cow<'_, str>, Cow<'_, str>, Option<&'static str>) {
    if let (Some(before), Some(after)) = (&change.before_text, &change.after_text) {
        let file = if after.is_empty() { before } else { after };
        // The server writes an agent or a loop that today's rules refuse as YAML, not as its file.
        let language = if file.starts_with("---") {
            source_language(&change.key.kind)
        } else {
            "yaml"
        };
        return (before.into(), after.into(), Some(language));
    }
    let [before, after] = [&change.before, &change.after].map(Option::as_ref);
    let value = after.filter(|value| !value.is_null()).or(before);
    let structured = value.is_some_and(|value| value.is_object() || value.is_array());
    (
        format_revision_value(before).into(),
        format_revision_value(after).into(),
        structured.then_some("json"),
    )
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
            let (before, after, language) = change_texts(change);
            let safe_entity = sanitize_key_segment(&change.key.as_key_string());
            let title = format!("{} / {}", change.key.kind, change.key.identifier);
            body = body.child(unified_diff_view(
                &format!("history-diff-{number}-{idx}-{safe_entity}"),
                &title,
                &before,
                &after,
                language,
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
        meta_row = meta_row.child(entity_link(state, number, entity, theme));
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::NaiveDate;
    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        Can, ConfigurationEntityKey, ConfigurationRevisionCan, ConfigurationRevisionChange,
        ConfigurationRevisionSummary, ConfigurationRevisionView, Message, PermissionGrant,
        PermissionScope, PluginView, PluginsView, SupervisorRuleView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{instance_history_view, project_history_view, revision_day_label};
    use crate::state::{AppState, Route};
    use crate::ui::tests_layout::mount_scene;

    const SIZE: (f32, f32) = (1440.0, 2200.0);

    fn revert_can(revert: Can) -> ConfigurationRevisionCan {
        ConfigurationRevisionCan {
            revert_configuration_revision: revert,
        }
    }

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

        rt.click("history-kind-instance/segment8");
        assert!(matches!(
            rx.try_recv().unwrap(),
            AppCommand::LoadConfigurationRevisions { project: None, kind: Some(k), .. } if k == "rule"
        ));

        rt.state.history_ui.loading = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        // Click kind filter pill `agent` -> dispatches LoadConfigurationRevisions.
        rt.click("history-kind-instance/segment2");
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
        let cmd = rx
            .try_recv()
            .expect("expected paginated LoadConfigurationRevisions");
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
        assert!(matches!(
            cmd,
            AppCommand::LoadConfigurationRevision { number: 12 }
        ));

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
                can: Some(revert_can(Can::allowed())),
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
            col().w(1160.0).h(820.0).child(project_history_view(
                state,
                "core",
                &state.theme,
                &mut overlays,
            ))
        }
        let mut rt = Runtime::new(state, proj_view, (1160.0, 820.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        assert!(rt.find("project-history-page-core").is_some());
        let labels = collect_texts(&rt);
        assert!(labels.iter().any(|label| label == "Supervisor rule"));
        assert!(labels.iter().any(|label| label == "Loop"));
        assert!(!labels.iter().any(|label| label == "Settings"));
    }

    /// Catches a persona that shows as one JSON string with escaped line breaks.
    #[test]
    fn a_changed_persona_shows_as_the_line_diff_of_its_file() {
        let (rt, _rx) = mount_scene("history", SIZE, |_| {});
        let lines: Vec<String> = rt
            .elements()
            .into_iter()
            .filter(|el| el.path.contains("history-diff-18"))
            .filter_map(|el| el.text)
            .collect();
        for line in [
            "- effort: medium",
            "+ effort: high",
            "- Implement changes cleanly and keep diffs focused.",
            "+ Implement changes cleanly, verify every invariant, and keep diffs focused.",
        ] {
            assert!(lines.iter().any(|text| text == line), "{line}: {lines:?}");
        }
        assert!(!lines.iter().any(|text| text.contains("\\n")), "{lines:?}");
    }

    /// Catches an entity that opens nothing or the page of another scope, and a link to an entity
    /// that was deleted.
    #[test]
    fn each_changed_entity_opens_its_page_while_it_exists() {
        let core = || "core".to_owned();
        let binding = "grace-core-maintainer";
        for (kind, identifier, page) in [
            ("settings", "instance", Some(Route::InstanceSettings)),
            (
                "project",
                "core",
                Some(Route::ProjectSettings { project: core() }),
            ),
            (
                "loop",
                "core/implement",
                Some(Route::Loops { project: core() }),
            ),
            (
                "agent",
                "legacy-agent",
                Some(Route::AgentDetail {
                    agent: "legacy-agent".to_owned(),
                }),
            ),
            (
                "worker",
                "eu-hetzner-1",
                Some(Route::WorkerDetail {
                    worker: "eu-hetzner-1".to_owned(),
                }),
            ),
            (
                "plugin",
                "@acme/sync",
                Some(Route::PluginDetail {
                    name: "@acme/sync".to_owned(),
                }),
            ),
            (
                "repository",
                "acme/core",
                Some(Route::ProjectRepository {
                    project: core(),
                    repository: "acme/core".to_owned(),
                }),
            ),
            (
                "repository",
                "acme/sandbox-tools",
                Some(Route::InstanceRepository {
                    repository: "acme/sandbox-tools".to_owned(),
                }),
            ),
            (
                "binding",
                binding,
                Some(Route::ProjectBinding {
                    project: core(),
                    binding: binding.to_owned(),
                }),
            ),
            (
                "binding",
                "operator-admin",
                Some(Route::InstanceBinding {
                    binding: "operator-admin".to_owned(),
                }),
            ),
            (
                "rule",
                "triage",
                Some(Route::InstanceRule {
                    rule: "triage".to_owned(),
                }),
            ),
            (
                "label",
                "core/ready",
                Some(Route::ProjectHistory { project: core() }),
            ),
            ("project", "deleted", None),
            ("loop", "core/deleted", None),
            ("agent", "deleted", None),
            ("worker", "deleted", None),
            ("plugin", "deleted", None),
            ("repository", "acme/deleted", None),
            ("binding", "deleted", None),
            ("rule", "deleted", None),
            ("label", "core/deleted", None),
        ] {
            let key = ConfigurationEntityKey::new(kind, identifier);
            let (mut rt, _rx) = mount_scene("history", SIZE, |state| {
                state.history_ui.revisions[0].entities = vec![key.clone()];
                state.plugins = Some(PluginsView {
                    plugins: vec![PluginView {
                        name: "@acme/sync".to_owned(),
                        ..PluginView::default()
                    }],
                    ..PluginsView::default()
                });
                let configuration = state.configuration.as_mut().expect("configuration");
                configuration.rules.push(SupervisorRuleView {
                    name: "triage".to_owned(),
                    scope: PermissionScope::Instance,
                    stream: "issues".to_owned(),
                    paused: false,
                    active: true,
                });
            });
            let entity = rt
                .elements()
                .into_iter()
                .find(|el| el.path.contains("history-entity-18-") && !el.role.is_empty())
                .map(|el| (el.role, el.path));
            let Some(page) = page else {
                let role = entity.map(|(role, _)| role);
                assert!(role.is_none_or(|role| role != "link"), "{key:?}");
                let texts = collect_texts(&rt);
                let label = format!("{kind}: {identifier}");
                assert!(texts.contains(&label), "{texts:?}");
                continue;
            };
            let (role, path) = entity.unwrap_or_else(|| panic!("no link for {key:?}"));
            assert_eq!(role, "link", "{key:?}");
            rt.click(&path);
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.route, page, "{key:?}");
            // The press opens the page without folding the revision under it.
            if page.active_project().is_none() {
                assert!(rt.state.history_ui.expanded.contains(&18), "{key:?}");
            }
        }
    }

    /// Catches a Revert that the app decides on its own: a maintainer had none for a label, which
    /// the server lets them revert, and had one for a project's repositories, which it refuses.
    #[test]
    fn a_maintainer_reverts_what_the_server_allows() {
        let refusal = "You need the admin permission on the instance to call operator.revertConfigurationRevision.";
        let refused = Can::refused(Message {
            code: "access.denied".to_owned(),
            message: refusal.to_owned(),
            ..Message::default()
        });
        for (kind, identifier, revert) in [
            ("label", "core/ready", Can::allowed()),
            ("project", "core", refused),
        ] {
            let allowed = revert.allowed;
            let (mut rt, _rx) = mount_scene("history", SIZE, |state| {
                let project = "core".to_owned();
                state.session_permissions = ["read", "operate", "maintain"]
                    .map(|permission| PermissionGrant {
                        permission: permission.to_owned(),
                        scope: PermissionScope::Project {
                            project: project.clone(),
                        },
                    })
                    .to_vec();
                state.route = Route::ProjectHistory {
                    project: project.clone(),
                };
                state.history_ui.project = Some(project);
                let key = ConfigurationEntityKey::new(kind, identifier);
                let detail = state.history_ui.details.get_mut(&18).expect("revision");
                detail.entities = vec![key.clone()];
                detail.changes[0].key = key;
                detail.can = Some(revert_can(revert));
            });
            let reason = collect_texts(&rt).iter().any(|text| text == refusal);
            assert_eq!(reason, !allowed, "{kind}");
            rt.click("history-revert-arm-18");
            rt.frame(1.0 / 60.0);
            assert_eq!(
                rt.state.history_ui.confirm_revert,
                allowed.then_some(18),
                "{kind}"
            );
        }
    }
}
