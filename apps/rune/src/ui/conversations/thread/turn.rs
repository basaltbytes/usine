use super::*;
use crate::ui::components::{Callout, panel_card, usine_mark_running_el};

pub(super) fn render_turn(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    project_scope: Option<&str>,
    repo_scope: Option<&str>,
    in_panel: bool,
    theme: &UsineTheme,
) -> El {
    let prefix = if in_panel { "panel" } else { "page" };
    let safe_tid = sanitize_key_segment(&turn.turn_id);
    let mut turn_col = col().w_full().gap(12.0);

    let prompt_scope = ReferenceScope {
        project: project_scope,
        repository: repo_scope,
        sources: &[],
    };

    if let Some(notice) = &turn.notice {
        turn_col = turn_col.child(
            text(notice.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .selectable(true)
                .wrap_anywhere()
                .w_full()
                .key(format!("{prefix}-turn-notice-{safe_tid}")),
        );
    }

    if let Some(prompt) = &turn.prompt {
        turn_col = turn_col.child(render_prompt(
            state,
            conversation_id,
            prompt,
            prompt_scope,
            turn.optimistic,
            &format!("{prefix}-prompt-{safe_tid}"),
            theme,
        ));
    }

    if !turn.optimistic {
        let has_supervisor_body = !turn.activity.is_empty()
            || turn.reply.is_some()
            || matches!(
                turn.state,
                TurnStateView::Queued
                    | TurnStateView::Waiting { .. }
                    | TurnStateView::Running { .. }
                    | TurnStateView::Failed { .. }
                    | TurnStateView::Canceled { .. }
            );
        if has_supervisor_body {
            turn_col = turn_col.child(render_supervisor_section(
                state,
                conversation_id,
                turn,
                project_scope,
                repo_scope,
                prefix,
                &safe_tid,
                theme,
            ));
        }
    }

    turn_col
}

pub(super) fn render_prompt(
    state: &AppState,
    conversation_id: &str,
    prompt: &TurnPrompt,
    scope: ReferenceScope<'_>,
    optimistic: bool,
    key_prefix: &str,
    theme: &UsineTheme,
) -> El {
    match prompt {
        TurnPrompt::Member {
            author,
            own,
            attachments,
            body,
            markdown,
            created_at,
            ..
        } => {
            let content = if let Some(md) = markdown {
                usine_markdown_el(
                    md,
                    scope,
                    state,
                    &format!("{key_prefix}-md"),
                    false,
                    false,
                    theme,
                )
            } else {
                text(body.clone())
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text)
                    .selectable(true)
                    .wrap_anywhere()
            };

            let speaker_row = row()
                .gap(6.0)
                .center_y()
                .child(
                    text(author.clone())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
                )
                .children((!created_at.is_empty() && !optimistic).then(|| {
                    text(day_time_label(created_at))
                        .font(theme.mono_sm())
                        .color(theme.detail_ink)
                        .help(full_time_label(created_at))
                }));

            let bubble_fill = if *own {
                theme.colors.surface.alpha(0.68)
            } else {
                theme.colors.panel
            };

            let mut bubble_col = col().max_w(560.0).gap(4.0).child(speaker_row).child(
                col()
                    .px(12.0)
                    .py(8.0)
                    .radius(theme.kit.radius.md)
                    .fill(bubble_fill)
                    .border(1.0, theme.colors.border_subtle)
                    .gap(6.0)
                    .children((!body.trim().is_empty()).then_some(content))
                    .children(attachments.iter().map(|file| {
                        super::super::attachments::attachment_el(
                            state,
                            conversation_id,
                            file,
                            theme,
                        )
                    })),
            );

            if *own {
                bubble_col = bubble_col.items_end();
            }
            if optimistic {
                bubble_col = bubble_col.opacity(0.60).child(
                    text("Not sent")
                        .font(theme.kit.ty.small)
                        .color(theme.detail_ink),
                );
            }

            let mut outer = row().key(key_prefix.to_owned()).w_full();
            if *own {
                outer = outer.justify_end();
            }
            outer.child(bubble_col)
        }
        TurnPrompt::Outcomes {
            body,
            markdown,
            created_at,
            ..
        } => {
            let content = if let Some(md) = markdown {
                usine_markdown_el(
                    md,
                    scope,
                    state,
                    &format!("{key_prefix}-out"),
                    false,
                    true,
                    theme,
                )
            } else {
                text(body.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .selectable(true)
                    .wrap_anywhere()
            };

            panel_card(col(), theme)
                .key(key_prefix.to_owned())
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(6.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(
                            text("usine")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.text_muted),
                        )
                        .children((!created_at.is_empty()).then(|| {
                            text(day_time_label(created_at))
                                .font(theme.mono_sm())
                                .color(theme.detail_ink)
                                .help(full_time_label(created_at))
                        })),
                )
                .child(content)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn render_supervisor_section(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    project_scope: Option<&str>,
    repo_scope: Option<&str>,
    prefix: &str,
    safe_tid: &str,
    theme: &UsineTheme,
) -> El {
    let timestamp = turn
        .reply
        .as_ref()
        .map(|r| r.created_at.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(turn.queued_at.as_str());

    let speaker_header = row()
        .gap(8.0)
        .center_y()
        .child(
            text("Supervisor")
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.accent)),
        )
        .children((!timestamp.is_empty()).then(|| {
            text(day_time_label(timestamp))
                .font(theme.mono_sm())
                .color(theme.detail_ink)
                .help(full_time_label(timestamp))
        }));

    let mut section = col()
        .key(format!("{prefix}-sup-{safe_tid}"))
        .w_full()
        .gap(12.0)
        .child(speaker_header);

    let step_scope = ReferenceScope {
        project: project_scope,
        repository: repo_scope,
        sources: turn
            .reply
            .as_ref()
            .map(|r| r.sources.as_slice())
            .unwrap_or(&[]),
    };

    for (index, step) in turn.activity.iter().enumerate() {
        match step {
            ActivityStep::Text { key, body } => {
                let safe_step = sanitize_key_segment(key);
                section = section.child(usine_markdown_el(
                    body,
                    step_scope,
                    state,
                    &format!("{prefix}-step-{safe_step}"),
                    turn.state.is_running() && index + 1 == turn.activity.len(),
                    true,
                    theme,
                ));
            }
            ActivityStep::ToolGroup(group) => {
                let safe_group = sanitize_key_segment(&group.key);
                let burst_key = format!("{prefix}-conv-{safe_group}");
                section = section.child(conversation_burst_el(&burst_key, group, state, theme));
            }
            ActivityStep::Request(req) => {
                section = section.child(permission::permission_request_card(req, state, theme));
            }
        }
    }

    if let Some(reply) = &turn.reply {
        let reply_scope = ReferenceScope {
            project: project_scope,
            repository: repo_scope,
            sources: &reply.sources,
        };
        let reply_el = if let Some(md) = &reply.markdown {
            usine_markdown_el(
                md,
                reply_scope,
                state,
                &format!("{prefix}-reply-{safe_tid}"),
                false,
                false,
                theme,
            )
        } else {
            text(reply.body.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .selectable(true)
                .wrap_anywhere()
        };
        section = section.child(reply_el);
    }

    if let Some(state_footer) =
        render_turn_state_footer(state, conversation_id, turn, safe_tid, theme)
    {
        section = section.child(state_footer);
    }

    if let Some(ran_on) = turn.ran_on.as_ref().filter(|_| !turn.state.is_active()) {
        section = section.child(
            text(ran_on_label(ran_on))
                .key(format!("{prefix}-ran-on-{safe_tid}"))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap_anywhere(),
        );
    }

    section
}

pub(super) fn render_turn_state_footer(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    safe_tid: &str,
    theme: &UsineTheme,
) -> Option<El> {
    let notice = state
        .conversation(conversation_id)
        .and_then(|view| state.turn_notice(view, turn));
    let error = state.computers.turn_errors.get(&turn.turn_id);
    let error = error.map(|error| {
        text(error.clone())
            .key(format!("turn-action-error-{safe_tid}"))
            .role("alert")
            .font(theme.kit.ty.small)
            .color(theme.colors.run_failed)
            .wrap_anywhere()
            .w_full()
    });
    match &turn.state {
        TurnStateView::Waiting { name, full, .. } => {
            let (line, actions) = notice.map_or_else(
                || (waiting_line(name, *full), Vec::new()),
                |(notice, actions)| (notice.line, actions),
            );
            let line = row()
                .key(format!("turn-waiting-{safe_tid}"))
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(state_dot("Queued", theme))
                .child(
                    text(line)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .wrap_anywhere()
                        .shrink(),
                )
                .children(action_buttons(state, turn, &actions, safe_tid, theme))
                .children(error);
            Some(line)
        }
        TurnStateView::Queued => {
            let confirming =
                state.conversation_ui.confirm_cancel_turn.as_deref() == Some(turn.turn_id.as_str());
            let canceling = state
                .conversation_ui
                .canceling_turns
                .contains(&turn.turn_id);

            let mut line = row()
                .key(format!("turn-queued-{safe_tid}"))
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(state_dot("Queued", theme))
                .child(
                    text("Queued")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                );

            if confirming {
                let cid = conversation_id.to_owned();
                let tid = turn.turn_id.clone();
                let keep_btn = Button::new("Keep queued")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(canceling)
                    .on_press(|s: &mut AppState| {
                        s.conversation_ui.confirm_cancel_turn = None;
                    })
                    .build(&theme.kit)
                    .key(format!("turn-keep-queued-{safe_tid}"));

                let mut confirm_btn = Button::new(if canceling {
                    "Canceling…"
                } else {
                    "Confirm cancel"
                })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .disabled(canceling);
                if !canceling {
                    confirm_btn = confirm_btn.on_press(move |s: &mut AppState| {
                        s.conversation_ui.confirm_cancel_turn = None;
                        s.conversation_ui.cancel_errors.remove(&tid);
                        s.conversation_ui.canceling_turns.insert(tid.clone());
                        s.send(AppCommand::CancelConversationTurn {
                            conversation_id: cid.clone(),
                            turn_id: tid.clone(),
                        });
                    });
                }

                line = line.child(keep_btn).child(
                    confirm_btn
                        .build(&theme.kit)
                        .key(format!("turn-confirm-cancel-{safe_tid}")),
                );
            } else {
                let tid = turn.turn_id.clone();
                let cancel_btn = Button::new(if canceling {
                    "Canceling…"
                } else {
                    "Cancel turn"
                })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(canceling)
                .on_press(move |s: &mut AppState| {
                    s.conversation_ui.confirm_cancel_turn = Some(tid.clone());
                })
                .build(&theme.kit)
                .key(format!("turn-cancel-{safe_tid}"));
                line = line.child(cancel_btn);
            }

            Some(line)
        }
        TurnStateView::Running { .. } => Some(
            row()
                .key(format!("turn-running-{safe_tid}"))
                .gap(6.0)
                .center_y()
                .child(usine_mark_running_el(12.0, theme))
                .child(
                    text("Running")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.run_active)),
                )
                .children(turn.latest_reasoning.as_ref().map(|line| {
                    text(line.clone())
                        .truncate()
                        .shrink()
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .help(line.clone())
                })),
        ),
        TurnStateView::Failed { failure, .. } => {
            let (reason, actions) = notice.map_or_else(
                || (failure_reason(failure, &state.local_now()), Vec::new()),
                |(notice, actions)| (notice.line, actions),
            );
            let buttons = action_buttons(state, turn, &actions, safe_tid, theme);
            let callout = Callout::danger().title("Failed").children(error);
            Some(
                buttons
                    .into_iter()
                    .fold(callout, Callout::action)
                    .children((!reason.trim().is_empty()).then(|| {
                        text(reason)
                            .font(theme.kit.ty.small)
                            .color(theme.ink(theme.colors.run_failed))
                            .selectable(true)
                            .wrap_anywhere()
                            .w_full()
                    }))
                    .build(&theme.kit)
                    .key(format!("turn-failed-{safe_tid}")),
            )
        }
        TurnStateView::Canceled { by, .. } => Some(
            text(format!("Canceled by {by}"))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        ),
        TurnStateView::Succeeded { .. } | TurnStateView::Unknown(_) => None,
    }
}

/// The buttons of what the member can do about a turn that waits for a computer or failed.
fn action_buttons(
    state: &AppState,
    turn: &ConversationTurn,
    actions: &[TurnAction],
    safe_tid: &str,
    theme: &UsineTheme,
) -> Vec<El> {
    let canceling = state
        .conversation_ui
        .canceling_turns
        .contains(&turn.turn_id);
    let busy = canceling || state.computers.acting_turns.contains(&turn.turn_id);
    let button = |action: &TurnAction| {
        let (command, key) = match action {
            TurnAction::RunOnInstance => (ids::TURN_RUN_ON_INSTANCE, "turn-run-on-instance"),
            TurnAction::TryAgain => (ids::TURN_TRY_AGAIN, "turn-try-again"),
            TurnAction::Cancel => (ids::TURN_CANCEL, "turn-cancel"),
        };
        let label = match action {
            TurnAction::Cancel if canceling => "Canceling…",
            action => action.label(),
        };
        let call = command.on(turn.turn_id.as_str());
        Button::new(label)
            .variant(if *action == TurnAction::Cancel {
                ButtonVariant::GhostMuted
            } else {
                ButtonVariant::Neutral
            })
            .control_size(ControlSize::Small)
            .disabled(busy)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.run_command(call.clone(), tx);
            })
            .build(&theme.kit)
            .key(format!("{key}-{safe_tid}"))
    };
    actions.iter().map(button).collect()
}
