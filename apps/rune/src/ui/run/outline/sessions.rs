use crate::state::{AppState, OutlineSelection, RunState, day_time_label, full_time_label};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{inset_header_corners, state_dot, surface_card};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::harness_label_for;
use crate::ui::transcript::{format_handoff_command, session_display_name, session_resume_info};
use rune::{Align, Color, Cursor, El, Tx, col, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Placement, Popover,
};
use usine_rune_core::api::types::{AttemptView, MachineView, WorkerAccessView};
use usine_rune_core::transcript::{Chapter, SessionStatus, TranscriptSession};

pub(super) fn attempt_machine_info_el(machine: &MachineView, theme: &UsineTheme) -> El {
    let label = match machine.state.as_str() {
        "preparing" => "Preparing attempt image",
        "creating" => "Creating machine",
        _ => "Machine",
    };
    let detail = match &machine.id {
        Some(id) => format!("{} · {id}", machine.provider),
        None => machine.provider.clone(),
    };
    row()
        .w_full()
        .px(6.0)
        .py(4.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .fill(theme.colors.hover_subtle)
        .child(icon(&icons::TERMINAL, 11.0).color(theme.colors.info))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_secondary)
                        .truncate(),
                )
                .child(
                    text(detail)
                        .font(theme.mono_sm())
                        .color(theme.detail_ink)
                        .truncate(),
                ),
        )
}

pub(super) fn worker_step_info_el(attempt: &AttemptView, theme: &UsineTheme) -> El {
    let access_note = match &attempt.worker_access {
        Some(WorkerAccessView::Local) => "local",
        Some(WorkerAccessView::Ssh { .. }) => "ssh",
        Some(WorkerAccessView::Provisioned { provider }) => provider.as_str(),
        Some(WorkerAccessView::Sandbox) => "sandbox",
        Some(WorkerAccessView::Unknown) | None => "",
    };
    let detail = if access_note.is_empty() {
        attempt.worker.clone()
    } else {
        format!("{} ({access_note})", attempt.worker)
    };
    row()
        .w_full()
        .px(6.0)
        .py(2.0)
        .gap(6.0)
        .center_y()
        .child(icon(&icons::GIT_COMMIT, 11.0).color(theme.colors.text_faint))
        .child(
            text(detail)
                .font(theme.mono_sm())
                .color(theme.detail_ink)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

pub(super) fn queued_machine_step_el(
    state: &AppState,
    machine: &MachineView,
    attempt_number: u64,
    theme: &UsineTheme,
) -> El {
    let heading = match machine.state.as_str() {
        "preparing" => "Preparing the attempt image",
        "creating" => "Creating machine",
        _ => "Machine ready",
    };
    let subtitle = match &machine.id {
        Some(id) => format!("{} {id}, for attempt {attempt_number}", machine.provider),
        None => format!("{}, for attempt {attempt_number}", machine.provider),
    };
    let elapsed_handle = state.live_clocks.bind(
        "outline-queued-machine-elapsed",
        &machine.since,
        LiveClockKind::ToolElapsed,
        state.deterministic_now_ms,
    );
    col()
        .key("outline-queued-machine")
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.hover_subtle)
        .child(
            row()
                .gap(6.0)
                .center_y()
                .child(state_dot("Queued", theme))
                .child(
                    text(heading)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                ),
        )
        .child(
            text(subtitle)
                .pl(16.0)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .truncate()
                .w_full(),
        )
        .child(
            row()
                .w_full()
                .pl(16.0)
                .justify_between()
                .child(
                    text(day_time_label(&machine.since))
                        .font(theme.mono_sm())
                        .color(theme.detail_ink)
                        .help(full_time_label(&machine.since)),
                )
                .child(
                    elapsed_handle
                        .el()
                        .align(Align::End)
                        .font(theme.mono_sm())
                        .color(theme.ink(theme.colors.run_active)),
                ),
        )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn session_row_el(
    state: &AppState,
    run_state: &RunState,
    chapter: &Chapter,
    session: &TranscriptSession,
    is_selected: bool,
    is_latest: bool,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let name = session_display_name(session);
    let harness_badge = session
        .session
        .brain()
        .map(|b| harness_label_for(state, &b.harness))
        .filter(|lbl| !lbl.is_empty());

    let dot_state = match session.status {
        SessionStatus::Live => {
            if session.waits() || session.idle {
                "Waiting"
            } else {
                "Running"
            }
        }
        SessionStatus::Finished => "Succeeded",
        SessionStatus::Stopped => "Canceled",
    };

    let live_status = if session.status == SessionStatus::Live {
        if session.waits() {
            Some((
                session.activity_label.as_str(),
                theme.ink(theme.colors.needs_you),
            ))
        } else if session.idle {
            Some(("Idle", theme.ink(theme.colors.needs_you)))
        } else {
            Some(("Live", theme.ink(theme.colors.run_active)))
        }
    } else {
        None
    };

    let aid = chapter.attempt_id.clone();
    let skey = session.key.clone();
    let btn = row()
        .key(format!("outline-session-{}", session.key))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h(26.0)
        .px(6.0)
        .gap(6.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.xs)
        .fill(if is_selected {
            theme.colors.accent.alpha(0.14)
        } else {
            Color::TRANSPARENT
        })
        .hover(if is_selected {
            Color::TRANSPARENT
        } else {
            theme.colors.hover_subtle
        })
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                rs.reader.cancel_restore();
                rs.following_latest_attempt = is_latest;
                rs.selected_attempt = Some(aid.clone());
                rs.selection = Some(OutlineSelection::Session {
                    attempt_id: aid.clone(),
                    session_key: skey.clone(),
                    anchor: None,
                });
            }
        })
        .child(
            row()
                .gap(6.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(state_dot(dot_state, theme))
                .child(
                    text(name.clone())
                        .font(if is_selected {
                            theme.kit.ty.small_medium
                        } else {
                            theme.kit.ty.small
                        })
                        .color(if is_selected {
                            theme.colors.text
                        } else {
                            theme.colors.text_secondary
                        })
                        .truncate()
                        .shrink(),
                )
                .children(harness_badge.map(|lbl| {
                    text(lbl.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.row_detail_ink(is_selected))
                        .truncate()
                        .shrink()
                })),
        )
        .children(live_status.map(|(lbl, tone)| text(lbl).font(theme.kit.ty.small).color(tone)));

    let mut line = row().w_full().gap(2.0).center_y().child(btn);

    // Dynamic ResumeDetails popover trigger when capabilities declare a handoff command and
    // this session has a saved harness session ID.
    if let Some(attempt) = &chapter.attempt
        && let Some((resume, saved)) = session_resume_info(session, state)
    {
        let trigger_key = format!("outline-resume-trigger-{}", session.key);
        let popover_open =
            run_state.resume_popover_session.as_deref() == Some(session.key.as_str());
        let skey_toggle = session.key.clone();

        line = line.child(
            IconButton::new(&icons::TERMINAL)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label(format!("Resume details for {name}"))
                .help("Resume details")
                .on_press(move |s: &mut AppState| {
                    if let Some(rs) = s.active_run.as_mut() {
                        if rs.resume_popover_session.as_deref() == Some(skey_toggle.as_str()) {
                            rs.resume_popover_session = None;
                        } else {
                            rs.resume_popover_session = Some(skey_toggle.clone());
                        }
                    }
                })
                .build(&theme.kit)
                .key(trigger_key.clone()),
        );

        if popover_open {
            let pop_content = resume_popover_body(session, attempt, resume, saved, theme);
            Popover::new(format!("outline-resume-popover-{}", session.key))
                .anchor_key(trigger_key)
                .placement(Placement::RightStart)
                .gutter(6.0)
                .width(420.0)
                .open(true)
                .on_close(|s: &mut AppState| {
                    if let Some(rs) = s.active_run.as_mut() {
                        rs.resume_popover_session = None;
                    }
                })
                .child(pop_content)
                .mount(theme, overlays);
        }
    }

    line
}

fn resume_popover_body(
    session: &TranscriptSession,
    attempt: &AttemptView,
    resume: &usine_rune_core::api::types::ResumeCommandView,
    saved: &usine_rune_core::transcript::HarnessSessionView,
    theme: &UsineTheme,
) -> El {
    let mut body = col()
        .key(format!("resume-details-body-{}", session.key))
        .w_full()
        .gap(8.0)
        .child(
            text("Resume this session")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        )
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .child(
                    text("Session")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                )
                .child(
                    text(saved.id.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .wrap(),
                ),
        );

    if matches!(attempt.worker_access, Some(WorkerAccessView::Sandbox)) {
        return body.child(
            text(
                "This session ran in a sandbox, which accepts no terminal and is destroyed at attempt cleanup.",
            )
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .wrap()
            .w_full(),
        );
    }

    let worktree_line = match &attempt.worker_access {
        Some(WorkerAccessView::Ssh { .. } | WorkerAccessView::Provisioned { .. }) => {
            format!("{} on {}", saved.cwd, attempt.worker)
        }
        _ => saved.cwd.clone(),
    };
    body = body.child(
        row()
            .w_full()
            .gap(6.0)
            .items_start()
            .flex_wrap()
            .child(
                text("Worktree")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            )
            .child(
                text(worktree_line)
                    .font(theme.mono_sm())
                    .color(theme.colors.text_secondary)
                    .wrap()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0),
            ),
    );

    if attempt.worker_access.is_none() {
        body = body.child(
            text(format!(
                "Worker {} is no longer configured.",
                attempt.worker
            ))
            .font(theme.kit.ty.small)
            .color(theme.ink(theme.colors.warning))
            .wrap()
            .w_full(),
        );
    }

    // Until the attempt ends, its agent writes to the session, and a second writer can lose messages.
    if attempt.outcome.is_none() {
        return body.child(
            text("Available after the attempt ends.")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }

    let command = format_handoff_command(
        resume,
        &saved.id,
        &saved.cwd,
        saved.home.as_deref(),
        attempt.worker_access.as_ref(),
    );
    let copy_cmd = command.clone();

    let cmd_box = surface_card(col(), theme)
        .w_full()
        .border_layout()
        .child(
            row()
                .w_full()
                .px(8.0)
                .py(4.0)
                .center_y()
                .justify_between()
                .corners(inset_header_corners(theme.kit.radius.sm))
                .fill(theme.colors.panel)
                .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                .child(
                    text("Terminal command")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_muted),
                )
                .child(
                    Button::new("Copy")
                        .icon(&icons::COPY)
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            tx.copy(copy_cmd.clone());
                            s.push_toast("Copied resume command", false);
                        })
                        .build(&theme.kit)
                        .key(format!("outline-resume-copy-{}", session.key)),
                ),
        )
        .child(
            col().w_full().padding(8.0).child(
                text(command)
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.text)
                    .wrap()
                    .w_full(),
            ),
        );

    let gateway_cred = session.session.is_child() && session.session.gateway_credential().is_some();
    let footnote = match &attempt.worker_access {
        Some(WorkerAccessView::Provisioned { provider }) => {
            if gateway_cred {
                format!(
                    "Run it on the attempt's {provider} machine, which is deleted with the attempt. The gateway credential or API key isn't available from your shell."
                )
            } else {
                format!(
                    "Run it on the attempt's {provider} machine, which is deleted with the attempt."
                )
            }
        }
        _ if gateway_cred => {
            "The gateway credential isn't available from your shell. The worktree is removed at attempt cleanup."
                .to_owned()
        }
        _ => "Same harness login as the attempt. The worktree is removed at attempt cleanup."
            .to_owned(),
    };

    body.child(cmd_box).child(
        text(footnote)
            .font(theme.kit.ty.small)
            .color(theme.detail_ink)
            .wrap()
            .w_full(),
    )
}
