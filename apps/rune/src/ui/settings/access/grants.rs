use super::project_display_name;
use crate::state::{AppState, Route, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Column, data_table, empty_state, loading_skeleton_panel};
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
        let table = data_table(
            "access-grants",
            [
                Column::Flex("Operation", 180.0),
                Column::Left("Allowed by", 128.0),
                Column::Left("Created", 105.0),
                Column::Left("Last used", 105.0),
                Column::Right("", 220.0),
            ],
        )
        .nested();
        let mut rows = Vec::new();
        for grant in &grants {
            let safe_id = sanitize_key_segment(&grant.id);
            let confirming = ui.confirm_revoke_grant.as_deref() == Some(grant.id.as_str());
            let busy = ui.revoking_grants.contains(&grant.id);

            let mut op_col = col()
                .gap(3.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .flex_wrap()
                        .child(
                            text(grant.summary.clone())
                                .font(theme.body_sm())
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
                    .font(theme.body_sm())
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
                    .font(theme.body_sm())
                    .color(theme.colors.subtext1)
                    .help(full_time_label(iso)),
                None => text("Never")
                    .font(theme.body_sm())
                    .color(theme.colors.subtext0),
            };

            let tr = table.row(
                row()
                    .key(format!("access-grant-row-{safe_id}"))
                    .py(10.0)
                    .center_y(),
                [
                    op_col,
                    col().child(
                        text(grant.member.login.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.text)
                            .truncate(),
                    ),
                    row().child(
                        text(day_time_label(&grant.created_at))
                            .font(theme.body_sm())
                            .color(theme.colors.subtext1)
                            .help(full_time_label(&grant.created_at)),
                    ),
                    row().child(last_used_el),
                    row().justify_end().child(action_slot),
                ],
            );
            rows.push(tr);
        }
        table.build(rows, theme)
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
        let table = data_table(
            "access-calls",
            [
                Column::Flex("Call", 180.0),
                Column::Left("Project", 120.0),
                Column::Left("Allowed", 164.0),
                Column::Left("Outcome", 128.0),
                Column::Right("", 78.0),
            ],
        )
        .nested();
        let mut rows = Vec::new();
        for (call, parsed_state) in &calls {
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
                let mut c = col().gap(2.0).child(
                    text(label)
                        .font(theme.body_sm())
                        .color(theme.colors.text)
                        .wrap(),
                );
                if !at.is_empty() {
                    c = c.child(
                        text(day_time_label(at))
                            .font(theme.body_sm())
                            .color(theme.colors.subtext0)
                            .help(full_time_label(at)),
                    );
                }
                c
            } else {
                col()
            };

            let mut outcome_col = col()
                .gap(4.0)
                .items_start()
                .child(call_outcome_pill(parsed_state, theme));

            if let RequestStateView::Failed { error, .. } = parsed_state
                && !error.trim().is_empty()
            {
                outcome_col = outcome_col.child(
                    text(error.clone())
                        .font(theme.body_sm())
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

            let tr = table.row(
                row()
                    .key(format!("access-call-row-{safe_id}"))
                    .py(10.0)
                    .center_y(),
                [
                    col()
                        .gap(2.0)
                        .child(
                            text(call.summary.clone())
                                .font(theme.body_sm())
                                .color(theme.colors.text)
                                .wrap(),
                        )
                        .child(
                            text(call.target.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.subtext0)
                                .truncate(),
                        ),
                    col().child(
                        text(project_label)
                            .font(theme.body_sm())
                            .color(if call.project.is_some() {
                                theme.colors.text
                            } else {
                                theme.colors.subtext0
                            })
                            .truncate(),
                    ),
                    allowed_col,
                    outcome_col,
                    row().justify_end().child(open_btn),
                ],
            );
            rows.push(tr);
        }
        table.build(rows, theme)
    };

    settings_card(
        "Allowed calls",
        Some("Supervisor calls executed after approval or under a standing grant, latest first."),
        Some(refresh_btn),
        body,
        theme,
    )
}
