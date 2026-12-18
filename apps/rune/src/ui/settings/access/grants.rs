use super::project_display_name;
use crate::state::{AppState, Route, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{settings_card, status_pill, two_step_danger_button};
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize};
use usine_rune_core::api::types::{
    PermissionRequestView, RequestAllowanceView, RequestStateView, StandingGrantView,
};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::conversations::{allowance_label, outcome_label};

// ---------------------------------------------------------------------------
// Standing Grants Card (Project Access)
// ---------------------------------------------------------------------------

pub(super) fn standing_grants_card(state: &AppState, project: &str, theme: &UsineTheme) -> El {
    let ui = &state.access_ui;
    let grants: Vec<&StandingGrantView> =
        ui.grants.iter().filter(|g| g.project == project).collect();

    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .disabled(ui.grants_loading)
        .on_press(|s: &mut AppState| {
            s.access_ui.grants_loading = true;
            s.access_ui.grants_error = None;
            s.send(AppCommand::LoadSupervisorGrants);
        })
        .build(&theme.kit)
        .key("access-grants-refresh");

    let body = if ui.grants_loading && grants.is_empty() {
        loading_skeleton_panel(
            "Loading standing grants…",
            "Fetching project supervisor standing permissions.",
            3,
            theme,
        )
    } else if let Some(err) = &ui.grants_error {
        Callout::danger()
            .role("alert")
            .title("Could not load standing grants")
            .description(err.clone())
            .build(&theme.kit)
            .key("access-grants-error")
    } else if grants.is_empty() {
        empty_state(
            &icons::SHIELD,
            "No standing grants",
            "Choose Allow always on a permission request in a conversation to let supervisor turns run that operation in this project without asking again.",
            None,
            theme,
        )
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(760.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        col().grow(2.2).shrink().min_w(180.0).child(
                            text("Operation")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.0).shrink().min_w(96.0).child(
                            text("Allowed by")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(105.0).shrink_by(0.0).child(
                            text("Created")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(105.0).shrink_by(0.0).child(
                            text("Last used")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(row().w(220.0).shrink_by(0.0)),
            );

        for (idx, grant) in grants.iter().enumerate() {
            let safe_id = sanitize_key_segment(&grant.id);
            let confirming = ui.confirm_revoke_grant.as_deref() == Some(grant.id.as_str());
            let busy = ui.revoking_grants.contains(&grant.id);

            let mut op_col = col()
                .grow(2.2)
                .shrink()
                .min_w(180.0)
                .gap(3.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .flex_wrap()
                        .child(
                            text(grant.summary.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .wrap(),
                        )
                        .children((!grant.applies).then(|| {
                            status_pill("Inactive", theme.colors.warning, theme).help(format!(
                                "{} lacks the access that this operation needs",
                                grant.member.login
                            ))
                        })),
                )
                .child(
                    text(grant.operation.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0)
                        .truncate()
                        .help(grant.operation.clone()),
                );

            if !grant.applies {
                op_col = op_col.child(
                    text(format!(
                        "{} lacks the access that this operation needs",
                        grant.member.login
                    ))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.warning)
                    .wrap(),
                );
            }

            let action_slot = if grant.revocable {
                let arm_id = grant.id.clone();
                let confirm_id = grant.id.clone();
                two_step_danger_button(
                    &format!("grant-revoke-{safe_id}"),
                    "Revoke",
                    "Confirm revoke",
                    "Keep",
                    confirming,
                    busy,
                    move |s: &mut AppState| {
                        s.access_ui.confirm_revoke_grant = Some(arm_id.clone());
                    },
                    move |s: &mut AppState| {
                        s.access_ui.revoking_grants.insert(confirm_id.clone());
                        s.send(AppCommand::RevokeStandingGrant {
                            grant_id: confirm_id.clone(),
                        });
                    },
                    |s: &mut AppState| {
                        s.access_ui.confirm_revoke_grant = None;
                    },
                    theme,
                )
            } else {
                row()
            };

            let last_used_el = match &grant.last_used_at {
                Some(iso) => text(day_time_label(iso))
                    .font(theme.tabular_xs())
                    .color(theme.colors.subtext1)
                    .help(full_time_label(iso)),
                None => text("Never")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            };

            let mut tr = row()
                .key(format!("access-grant-row-{safe_id}"))
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(12.0)
                .center_y()
                .child(op_col)
                .child(
                    col().grow(1.0).shrink().min_w(96.0).child(
                        text(grant.member.login.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.text)
                            .truncate(),
                    ),
                )
                .child(
                    row().w(105.0).shrink_by(0.0).child(
                        text(day_time_label(&grant.created_at))
                            .font(theme.tabular_xs())
                            .color(theme.colors.subtext1)
                            .help(full_time_label(&grant.created_at)),
                    ),
                )
                .child(row().w(105.0).shrink_by(0.0).child(last_used_el))
                .child(
                    row()
                        .w(220.0)
                        .shrink_by(0.0)
                        .justify_end()
                        .child(action_slot),
                );

            if idx > 0 {
                tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(tr);
        }
        col()
            .key("access-grants-table")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner))
    };

    settings_card(
        "Standing grants",
        Some("Operations supervisor turns can run in this project without asking."),
        Some(refresh_btn),
        body,
        theme,
    )
}

// ---------------------------------------------------------------------------
// Allowed Calls Card (Instance Access)
// ---------------------------------------------------------------------------

fn allowance_timestamp(allowance: &RequestAllowanceView) -> &str {
    match allowance {
        RequestAllowanceView::AllowedOnce { at, .. }
        | RequestAllowanceView::AllowedAlways { at, .. }
        | RequestAllowanceView::CoveredByGrant { at, .. } => at.as_str(),
        RequestAllowanceView::Unknown(_) => "",
    }
}

fn call_outcome_pill(state: &RequestStateView, theme: &UsineTheme) -> El {
    let label = match state {
        RequestStateView::Interrupted { .. } => "Interrupted",
        _ => outcome_label(state).unwrap_or("Unknown"),
    };
    let tone = match state {
        RequestStateView::Allowed { .. } => theme.colors.run_active,
        RequestStateView::Ran { .. } => theme.colors.run_succeeded,
        RequestStateView::Failed { .. } => theme.colors.run_failed,
        RequestStateView::Interrupted { .. } => theme.colors.warning,
        _ => theme.colors.subtext0,
    };
    status_pill(label, tone, theme)
}

pub(super) fn allowed_calls_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.access_ui;
    let calls: Vec<(&PermissionRequestView, RequestStateView)> = ui
        .actions
        .iter()
        .filter_map(|req| {
            let parsed = req.parsed_state();
            if matches!(
                parsed,
                RequestStateView::Waiting | RequestStateView::Denied { .. }
            ) {
                None
            } else {
                Some((req, parsed))
            }
        })
        .collect();

    let refresh_btn = Button::new("Refresh")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .disabled(ui.actions_loading)
        .on_press(|s: &mut AppState| {
            s.access_ui.actions_loading = true;
            s.access_ui.actions_error = None;
            s.send(AppCommand::LoadSupervisorActions);
        })
        .build(&theme.kit)
        .key("access-calls-refresh");

    let body = if ui.actions_loading && calls.is_empty() {
        loading_skeleton_panel(
            "Loading allowed calls…",
            "Fetching supervisor operations executed after approval.",
            3,
            theme,
        )
    } else if let Some(err) = &ui.actions_error {
        Callout::danger()
            .role("alert")
            .title("Could not load allowed calls")
            .description(err.clone())
            .build(&theme.kit)
            .key("access-calls-error")
    } else if calls.is_empty() {
        empty_state(
            &icons::CONVERSATIONS,
            "No allowed calls",
            "Supervisor calls that ran after a member allowed them or under a standing grant will appear here.",
            None,
            theme,
        )
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(660.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        col().grow(2.2).shrink().min_w(180.0).child(
                            text("Call")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(0.9).shrink().min_w(84.0).child(
                            text("Project")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.5).shrink().min_w(130.0).child(
                            text("Allowed")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        col().grow(1.2).shrink().min_w(108.0).child(
                            text("Outcome")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(row().w(78.0).shrink_by(0.0)),
            );

        for (idx, (call, parsed_state)) in calls.iter().enumerate() {
            let safe_id = sanitize_key_segment(&call.id);
            let project_label = call
                .project
                .as_deref()
                .map(|p| project_display_name(state, p))
                .unwrap_or_else(|| "Instance".to_owned());

            let allowed_col = if let Some(allowance) = parsed_state.allowance() {
                let label = allowance_label(
                    allowance,
                    call.project.as_deref().map(|_| project_label.as_str()),
                );
                let at = allowance_timestamp(allowance);
                let mut c = col().grow(1.5).shrink().min_w(130.0).gap(2.0).child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .wrap(),
                );
                if !at.is_empty() {
                    c = c.child(
                        text(day_time_label(at))
                            .font(theme.tabular_xs())
                            .color(theme.colors.subtext0)
                            .help(full_time_label(at)),
                    );
                }
                c
            } else {
                col().grow(1.5).shrink().min_w(130.0)
            };

            let mut outcome_col = col()
                .grow(1.2)
                .shrink()
                .min_w(108.0)
                .gap(4.0)
                .items_start()
                .child(call_outcome_pill(parsed_state, theme));

            if let RequestStateView::Failed { error, .. } = parsed_state
                && !error.trim().is_empty()
            {
                outcome_col = outcome_col.child(
                    text(error.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.run_failed)
                        .truncate()
                        .help(error.clone()),
                );
            }

            let conv_id = call.conversation.clone();
            let open_btn = Button::new("Open")
                .icon(&icons::ARROW_UP_RIGHT)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.request_navigate(Route::Conversations);
                    s.open_conversation_thread(conv_id.clone(), false);
                })
                .build(&theme.kit)
                .key(format!("access-call-open-{safe_id}"));

            let mut tr = row()
                .key(format!("access-call-row-{safe_id}"))
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(12.0)
                .center_y()
                .child(
                    col()
                        .grow(2.2)
                        .shrink()
                        .min_w(180.0)
                        .gap(2.0)
                        .child(
                            text(call.summary.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text)
                                .wrap(),
                        )
                        .child(
                            text(call.target.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.subtext0)
                                .truncate(),
                        ),
                )
                .child(
                    col().grow(0.9).shrink().min_w(84.0).child(
                        text(project_label)
                            .font(theme.kit.ty.small)
                            .color(if call.project.is_some() {
                                theme.colors.text
                            } else {
                                theme.colors.subtext0
                            })
                            .truncate(),
                    ),
                )
                .child(allowed_col)
                .child(outcome_col)
                .child(row().w(78.0).shrink_by(0.0).justify_end().child(open_btn));

            if idx > 0 {
                tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(tr);
        }
        col()
            .key("access-calls-table")
            .w_full()
            .radius(theme.kit.radius.sm)
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner))
    };

    settings_card(
        "Allowed calls",
        Some("Supervisor calls executed after approval or under a standing grant, latest first."),
        Some(refresh_btn),
        body,
        theme,
    )
}
