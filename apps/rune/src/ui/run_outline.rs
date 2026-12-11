//! Left `RunOutline` rail (~256px) for the full-page `RunWorkspace`:
//! Documents (`Task`, `Trigger`), Attempt chapters (`ChapterTree`, `MachineStep`, child sessions
//! with dynamic `ResumeDetails` popover, folded `Timeline` checkpoints), and pinned `ErrorControls`.

use rune::{Align, Color, Cursor, El, MotionIntent, ScrollSpec, Tx, col, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Placement, Popover,
    ScrollBar,
};
use usine_rune_core::api::types::{AttemptView, MachineView, RunDetailView, WorkerAccessView};
use usine_rune_core::transcript::{
    Chapter, Checkpoint, NavigableRow, NoticeTone, OutlineEntry, ReaderDocument, SessionStatus,
    TranscriptSession, error_tally, event_preview, preview_text,
};

use crate::state::{
    AppState, OutlineSelection, RunState, day_time_label, duration_label_web, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::state_dot;
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run_parts::harness_label_for;
use crate::ui::transcript::{
    active_composer_session, apply_navigable_error, chapter_state_key, find_navigable_location,
    format_handoff_command, session_display_name, session_resume_info,
};

const OUTLINE_WIDTH: f32 = 256.0;

/// Renders the left `RunOutline` rail with its own scrollable tree and pinned `ErrorControls` bar.
pub fn view(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    document: &ReaderDocument,
    effective_selection: &OutlineSelection,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let run = &detail.run;
    let current_attempt_for_return = match effective_selection {
        OutlineSelection::Attempt { attempt_id, .. }
        | OutlineSelection::Session { attempt_id, .. } => Some(attempt_id.clone()),
        OutlineSelection::Task | OutlineSelection::Event => run_state.return_to_attempt.clone(),
    };

    let task_preview = {
        let plain = preview_text(&run.task);
        if plain.chars().count() > 68 {
            let cut: String = plain.chars().take(68).collect();
            format!("{cut}…")
        } else {
            plain
        }
    };
    let trigger_preview = event_preview(&run.loop_name, &detail.event_payload);

    let is_task = matches!(effective_selection, OutlineSelection::Task);
    let is_event = matches!(effective_selection, OutlineSelection::Event);

    let ret_for_task = current_attempt_for_return.clone();
    let task_btn = doc_entry_button(
        "outline-doc-task",
        "Task",
        &task_preview,
        is_task,
        move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                if let Some(aid) = &ret_for_task {
                    rs.return_to_attempt = Some(aid.clone());
                }
                rs.selection = Some(OutlineSelection::Task);
            }
        },
        theme,
    );

    let ret_for_event = current_attempt_for_return;
    let event_btn = doc_entry_button(
        "outline-doc-event",
        "Trigger",
        &trigger_preview,
        is_event,
        move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                if let Some(aid) = &ret_for_event {
                    rs.return_to_attempt = Some(aid.clone());
                }
                rs.selection = Some(OutlineSelection::Event);
            }
        },
        theme,
    );

    let expanded_attempt_id = match effective_selection {
        OutlineSelection::Attempt { attempt_id, .. }
        | OutlineSelection::Session { attempt_id, .. } => Some(attempt_id.as_str()),
        OutlineSelection::Task | OutlineSelection::Event => None,
    };
    let active_anchor = match effective_selection {
        OutlineSelection::Attempt { anchor, .. } | OutlineSelection::Session { anchor, .. } => {
            anchor.as_deref()
        }
        OutlineSelection::Task | OutlineSelection::Event => None,
    };
    let selected_session_key = match effective_selection {
        OutlineSelection::Session { session_key, .. } => Some(session_key.as_str()),
        _ => active_composer_session(document, effective_selection).map(|s| s.key.as_str()),
    };

    let mut content = col()
        .key("run-outline-content")
        .w_full()
        .padding(10.0)
        .gap(4.0)
        .child(
            text("Documents")
                .px(8.0)
                .pb(2.0)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.overlay0),
        )
        .child(task_btn)
        .child(event_btn);

    if !document.chapters.is_empty() || detail.machine.is_some() {
        content = content.child(
            col()
                .w_full()
                .pt(10.0)
                .pb(2.0)
                .px(8.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(
                    text("Attempts")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.overlay0),
                ),
        );
    }

    let latest_attempt_id = document.chapters.last().map(|c| c.attempt_id.as_str());
    for chapter in &document.chapters {
        let expanded = expanded_attempt_id == Some(chapter.attempt_id.as_str());
        let is_latest = latest_attempt_id == Some(chapter.attempt_id.as_str());
        content = content.child(chapter_entry_el(
            state,
            detail,
            run_state,
            chapter,
            expanded,
            is_latest,
            selected_session_key,
            active_anchor,
            theme,
            overlays,
        ));
    }

    // Queued machine provisioning step for the upcoming attempt (matching web `Outline`).
    if let Some(machine) = &detail.machine
        && run.state == "Queued"
        && (machine.state == "creating"
            || machine.state == "preparing"
            || (machine.state == "ready" && machine.attempt_id.is_none()))
    {
        content = content.child(queued_machine_step_el(
            state,
            machine,
            run.attempts.len() as u64 + 1,
            theme,
        ));
    }

    let scroll = col()
        .key("run-outline-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(content)
        .scroll_bar(&theme.kit);

    let mut rail = col()
        .key("run-outline")
        .w(OUTLINE_WIDTH)
        .min_h(0.0)
        .fill(theme.colors.mantle)
        .border_sides([0.0, 1.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(scroll);

    if let Some(footer) = error_controls_footer(detail, run_state, document, theme) {
        rail = rail.child(footer);
    }

    rail
}

fn doc_entry_button(
    key: &'static str,
    title: &'static str,
    subtitle: &str,
    selected: bool,
    on_press: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let mut btn = col()
        .key(key)
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(if selected {
            theme.colors.surface0
        } else {
            Color::TRANSPARENT
        })
        .hover(if selected {
            theme.colors.surface0
        } else {
            theme.colors.surface0.alpha(0.55)
        })
        .cursor(Cursor::Pointer)
        .on_press(on_press)
        .child(
            text(title)
                .font(theme.kit.ty.small_medium)
                .color(if selected {
                    theme.colors.text
                } else {
                    theme.colors.subtext1
                }),
        );

    if !subtitle.trim().is_empty() {
        btn = btn.child(
            text(subtitle.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .truncate()
                .w_full(),
        );
    }
    btn
}

#[allow(clippy::too_many_arguments)]
fn chapter_entry_el(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    expanded: bool,
    is_latest: bool,
    selected_session_key: Option<&str>,
    active_anchor: Option<&str>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let name = match chapter.attempt_number {
        Some(n) => format!("Attempt {n}"),
        None => "Attempt".to_owned(),
    };
    let state_key = chapter_state_key(chapter);
    let aid = chapter.attempt_id.clone();

    let mut header = col()
        .key(format!("outline-attempt-{}", chapter.attempt_id))
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(3.0)
        .radius(theme.kit.radius.sm)
        .fill(if expanded {
            theme.colors.surface0
        } else {
            Color::TRANSPARENT
        })
        .hover(if expanded {
            theme.colors.surface0
        } else {
            theme.colors.surface0.alpha(0.55)
        })
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                rs.following_latest_attempt = is_latest;
                rs.selected_attempt = Some(aid.clone());
                rs.selection = Some(OutlineSelection::Attempt {
                    attempt_id: aid.clone(),
                    anchor: None,
                });
            }
        })
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .justify_between()
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(state_dot(state_key, theme))
                        .child(
                            text(name)
                                .font(theme.kit.ty.small_medium)
                                .color(if expanded {
                                    theme.colors.text
                                } else {
                                    theme.colors.subtext1
                                }),
                        ),
                )
                .child(
                    icon(
                        if expanded {
                            &icons::CHEVRON_DOWN
                        } else {
                            &icons::CHEVRON_RIGHT
                        },
                        11.0,
                    )
                    .color(theme.colors.overlay0),
                ),
        );

    if let Some(attempt) = &chapter.attempt {
        if let Some(start) = &attempt.start {
            header = header.child(
                text(start.label())
                    .pl(18.0)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .truncate()
                    .w_full(),
            );
        }
        if let Some(reattached) = attempt.reattached_at.as_deref() {
            header = header.child(
                text("Reattached after a restart")
                    .pl(18.0)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.warning)
                    .truncate()
                    .w_full()
                    .help(format!("Reattached {}", full_time_label(reattached))),
            );
        }
        let span_el = if chapter.live {
            let handle = state.live_clocks.bind(
                format!("outline-attempt-elapsed-{}", chapter.attempt_id),
                &attempt.started_at,
                LiveClockKind::ToolElapsed,
                state.deterministic_now_ms,
            );
            Some(
                text(LiveClockKind::ToolElapsed.placeholder())
                    .align(Align::End)
                    .font(theme.mono_sm())
                    .color(theme.colors.run_active)
                    .live_text(&handle),
            )
        } else {
            chapter.span_ms.map(|ms| {
                text(duration_label_web(ms))
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0)
            })
        };
        header = header.child(
            row()
                .w_full()
                .pl(18.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .child(
                    text(day_time_label(&attempt.started_at))
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .help(full_time_label(&attempt.started_at)),
                )
                .children(span_el),
        );
    }

    let mut wrapper = col().w_full().gap(2.0).child(header);

    if expanded {
        wrapper = wrapper.child(chapter_tree_el(
            state,
            detail,
            run_state,
            chapter,
            is_latest,
            selected_session_key,
            active_anchor,
            theme,
            overlays,
        ));
    }

    wrapper
}

#[allow(clippy::too_many_arguments)]
fn chapter_tree_el(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    is_latest: bool,
    selected_session_key: Option<&str>,
    active_anchor: Option<&str>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let mut tree = col()
        .key(format!("outline-tree-{}", chapter.attempt_id))
        .w_full()
        .pl(10.0)
        .pt(2.0)
        .pb(6.0)
        .gap(3.0);

    // Attempt machine/worker start info when start or machine info exists.
    if let Some(machine) = &detail.machine
        && machine.attempt_id.as_deref() == Some(chapter.attempt_id.as_str())
    {
        tree = tree.child(attempt_machine_info_el(machine, theme));
    } else if let Some(attempt) = &chapter.attempt
        && (attempt.start.is_some() || attempt.worker_access.is_some())
    {
        tree = tree.child(worker_step_info_el(attempt, theme));
    }

    // Sessions (parent & child sessions) + dynamic ResumeDetails popover.
    for session in &chapter.sessions {
        let is_selected = selected_session_key == Some(session.key.as_str());
        tree = tree.child(session_row_el(
            state,
            run_state,
            chapter,
            session,
            is_selected,
            is_latest,
            theme,
            overlays,
        ));
    }

    // Timeline checkpoints with folded multi-turn groups.
    if !chapter.outline_entries.is_empty() {
        tree = tree.child(timeline_el(
            chapter,
            run_state,
            is_latest,
            active_anchor,
            theme,
        ));
    }

    tree
}

fn attempt_machine_info_el(machine: &MachineView, theme: &UsineTheme) -> El {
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
        .fill(theme.colors.surface0.alpha(0.35))
        .child(icon(&icons::TERMINAL, 11.0).color(theme.colors.sapphire))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext1)
                        .truncate(),
                )
                .child(
                    text(detail)
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .truncate(),
                ),
        )
}

fn worker_step_info_el(attempt: &AttemptView, theme: &UsineTheme) -> El {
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
        .py(3.0)
        .gap(6.0)
        .center_y()
        .child(icon(&icons::GIT_COMMIT, 11.0).color(theme.colors.overlay0))
        .child(
            text(detail)
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

fn queued_machine_step_el(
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
        .fill(theme.colors.surface0.alpha(0.45))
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
                .pl(18.0)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .truncate()
                .w_full(),
        )
        .child(
            row()
                .w_full()
                .pl(18.0)
                .justify_between()
                .child(
                    text(day_time_label(&machine.since))
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .help(full_time_label(&machine.since)),
                )
                .child(
                    text(LiveClockKind::ToolElapsed.placeholder())
                        .align(Align::End)
                        .font(theme.mono_sm())
                        .color(theme.colors.run_active)
                        .live_text(&elapsed_handle),
                ),
        )
}

#[allow(clippy::too_many_arguments)]
fn session_row_el(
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
            if session.paused || session.held || session.idle {
                "Waiting"
            } else {
                "Running"
            }
        }
        SessionStatus::Finished => "Succeeded",
        SessionStatus::Stopped => "Canceled",
    };

    let live_status = if session.status == SessionStatus::Live {
        if session.paused {
            Some(("Paused", theme.colors.needs_you))
        } else if session.held {
            Some((
                if session.idle { "Held, idle" } else { "Held" },
                if session.idle {
                    theme.colors.needs_you
                } else {
                    theme.colors.run_active
                },
            ))
        } else if session.idle {
            Some(("Idle", theme.colors.needs_you))
        } else {
            Some(("Live", theme.colors.run_active))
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
            theme.colors.mauve.alpha(0.14)
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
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
                            theme.colors.subtext1
                        })
                        .truncate()
                        .shrink(),
                )
                .children(harness_badge.map(|lbl| {
                    text(lbl.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .truncate()
                        .shrink()
                })),
        )
        .children(live_status.map(|(lbl, tone)| {
            text(lbl)
                .font(theme.kit.ty.small)
                .color(tone)
        }));

    let mut line = row().w_full().gap(2.0).center_y().child(btn);

    // Dynamic ResumeDetails popover trigger when capabilities declare a handoff command and
    // this session has a saved harness session ID.
    if let Some(attempt) = &chapter.attempt
        && let Some((resume, saved)) = session_resume_info(session, attempt, state)
    {
        let trigger_key = format!("outline-resume-trigger-{}", session.key);
        let popover_open = run_state.resume_popover_session.as_deref()
            == Some(session.key.as_str());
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
            let pop_content = resume_popover_body(
                session,
                attempt,
                resume,
                saved,
                theme,
            );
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
                .build_overlay(&theme.kit, overlays);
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
                        .color(theme.colors.subtext0),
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
            .color(theme.colors.subtext0)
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
                    .color(theme.colors.subtext0),
            )
            .child(
                text(worktree_line)
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1)
                    .wrap()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0),
            ),
    );

    if attempt.worker_access.is_none() {
        body = body.child(
            text(format!("Worker {} is no longer configured.", attempt.worker))
                .font(theme.kit.ty.small)
                .color(theme.colors.warning)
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

    let cmd_box = col()
        .w_full()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.crust)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .w_full()
                .px(10.0)
                .py(5.0)
                .center_y()
                .justify_between()
                .fill(theme.colors.mantle)
                .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                .child(
                    text("Terminal command")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0),
                )
                .child(
                    Button::new("Copy")
                        .icon(&icons::COPY)
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            tx.copy(copy_cmd.clone());
                            s.push_toast("Copied resume command", false);
                        })
                        .build(&theme.kit)
                        .key(format!("outline-resume-copy-{}", session.key)),
                ),
        )
        .child(
            col().w_full().padding(10.0).child(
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
            .color(theme.colors.overlay0)
            .wrap()
            .w_full(),
    )
}

fn timeline_el(
    chapter: &Chapter,
    run_state: &RunState,
    is_latest: bool,
    active_anchor: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let mut rail = col()
        .key(format!("outline-timeline-{}", chapter.attempt_id))
        .w_full()
        .mt(4.0)
        .ml(6.0)
        .pl(6.0)
        .gap(2.0)
        .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle);

    for entry in &chapter.outline_entries {
        match entry {
            OutlineEntry::Mark(cp) => {
                rail = rail.child(checkpoint_button_el(
                    &chapter.attempt_id,
                    cp,
                    is_latest,
                    active_anchor,
                    true,
                    theme,
                ));
            }
            OutlineEntry::Turns {
                key,
                speaker,
                turns,
                ..
            } => {
                let open = run_state.opened_turns.contains(key);
                let contains_active = active_anchor
                    .is_some_and(|a| turns.iter().any(|t| t.key == a));
                let count = if turns.len() == 1 {
                    "1 msg".to_owned()
                } else {
                    format!("{} msgs", turns.len())
                };
                let tkey = key.clone();
                let fold_btn = row()
                    .key(format!("outline-turns-{key}"))
                    .w_full()
                    .h(24.0)
                    .px(5.0)
                    .gap(5.0)
                    .center_y()
                    .justify_between()
                    .radius(theme.kit.radius.xs)
                    .fill(if !open && contains_active {
                        theme.colors.surface0.alpha(0.65)
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover(theme.colors.surface0.alpha(0.55))
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(rs) = s.active_run.as_mut()
                            && !rs.opened_turns.remove(&tkey)
                        {
                            rs.opened_turns.insert(tkey.clone());
                        }
                    })
                    .child(
                        row()
                            .gap(4.0)
                            .center_y()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0)
                            .child(
                                icon(
                                    if open {
                                        &icons::CHEVRON_DOWN
                                    } else {
                                        &icons::CHEVRON_RIGHT
                                    },
                                    10.0,
                                )
                                .color(theme.colors.overlay0),
                            )
                            .child(
                                text(speaker.clone())
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.subtext1)
                                    .truncate()
                                    .shrink(),
                            ),
                    )
                    .child(
                        text(count)
                            .font(theme.tabular_xs())
                            .color(theme.colors.overlay0)
                            .motion_intent(MotionIntent::CUT),
                    );

                let mut group = col().w_full().gap(1.0).child(fold_btn);
                if open {
                    let mut list = col().w_full().pl(12.0).gap(1.0);
                    for turn in turns {
                        list = list.child(checkpoint_button_el(
                            &chapter.attempt_id,
                            turn,
                            is_latest,
                            active_anchor,
                            false,
                            theme,
                        ));
                    }
                    group = group.child(list);
                }
                rail = rail.child(group);
            }
        }
    }

    rail
}

fn checkpoint_button_el(
    attempt_id: &str,
    cp: &Checkpoint,
    is_latest: bool,
    active_anchor: Option<&str>,
    show_speaker: bool,
    theme: &UsineTheme,
) -> El {
    let is_active = active_anchor == Some(cp.key.as_str());
    let ink = match cp.tone {
        NoticeTone::Failed => theme.colors.run_failed,
        NoticeTone::Warning => theme.colors.warning,
        NoticeTone::Plain => {
            if is_active {
                theme.colors.text
            } else {
                theme.colors.subtext0
            }
        }
    };

    let aid = attempt_id.to_owned();
    let cp_key = cp.key.clone();
    let is_failed = cp.tone == NoticeTone::Failed;

    row()
        .key(format!("outline-cp-{}", cp.key))
        .w_full()
        .h(24.0)
        .px(5.0)
        .gap(5.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .fill(if is_active {
            theme.colors.surface0.alpha(0.75)
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.surface0.alpha(0.55))
        .cursor(Cursor::Pointer)
        .help(cp.text.clone())
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                rs.following_latest_attempt = is_latest;
                rs.selected_attempt = Some(aid.clone());
                rs.selection = Some(OutlineSelection::Attempt {
                    attempt_id: aid.clone(),
                    anchor: Some(cp_key.clone()),
                });
                if is_failed {
                    rs.selected_error = Some(cp_key.clone());
                }
            }
        })
        .children(
            (show_speaker && cp.speaker.is_some()).then(|| {
                text(cp.speaker.clone().unwrap_or_default())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext1)
            }),
        )
        .child(
            text(cp.label.clone())
                .font(if is_active {
                    theme.kit.ty.small_medium
                } else {
                    theme.kit.ty.small
                })
                .color(ink)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

fn error_controls_footer(
    detail: &RunDetailView,
    run_state: &RunState,
    document: &ReaderDocument,
    theme: &UsineTheme,
) -> Option<El> {
    let tally = error_tally(document);
    if tally.errors.is_empty() && tally.recovered.is_empty() {
        return None;
    }

    let earlier = !detail.earlier_transcript.is_empty();
    let mut footer = col()
        .key("outline-error-controls")
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(4.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

    if !tally.errors.is_empty() {
        footer = footer.child(error_stepper_row(
            &tally.errors,
            false,
            earlier,
            run_state.selected_error.as_deref(),
            document,
            theme,
        ));
    }
    if !tally.recovered.is_empty() {
        footer = footer.child(error_stepper_row(
            &tally.recovered,
            true,
            earlier,
            run_state.selected_error.as_deref(),
            document,
            theme,
        ));
    }

    Some(footer)
}

fn error_stepper_row(
    items: &[NavigableRow],
    is_recovered: bool,
    earlier: bool,
    selected_error: Option<&str>,
    document: &ReaderDocument,
    theme: &UsineTheme,
) -> El {
    let (Some(first), Some(last)) = (items.first(), items.last()) else {
        return row();
    };
    let total = items.len();
    let current_idx = selected_error.and_then(|sel| items.iter().position(|e| e.key == sel));

    let prev_item = current_idx
        .and_then(|idx| idx.checked_sub(1).and_then(|i| items.get(i)))
        .unwrap_or(last);
    let next_item = current_idx
        .and_then(|idx| items.get(idx + 1))
        .unwrap_or(first);

    let status_text = if is_recovered {
        let suffix = if earlier { "+ recovered" } else { " recovered" };
        match current_idx {
            Some(i) => format!("{} / {total}{suffix}", i + 1),
            None => format!("{total}{suffix}"),
        }
    } else {
        let noun = if total == 1 { "error" } else { "errors" };
        let loaded = if earlier { "loaded " } else { "" };
        match current_idx {
            Some(i) => format!("{} / {total} {loaded}{noun}", i + 1),
            None => format!("{total} {loaded}{noun}"),
        }
    };

    let prev_target = prev_item.clone();
    let prev_loc = find_navigable_location(document, &prev_target.key)
        .map(|(aid, burst)| (aid.to_owned(), burst.map(ToOwned::to_owned)));

    let next_target = next_item.clone();
    let next_loc = find_navigable_location(document, &next_target.key)
        .map(|(aid, burst)| (aid.to_owned(), burst.map(ToOwned::to_owned)));

    let (prev_key, next_key, prev_label, next_label, ink) = if is_recovered {
        (
            "outline-recovered-prev",
            "outline-recovered-next",
            "Previous recovered tool failure",
            "Next recovered tool failure",
            theme.colors.subtext0,
        )
    } else {
        (
            "outline-errors-prev",
            "outline-errors-next",
            "Previous error",
            "Next error",
            theme.colors.run_failed,
        )
    };

    row()
        .key(if is_recovered {
            "outline-recovered-row"
        } else {
            "outline-errors-row"
        })
        .w_full()
        .gap(4.0)
        .center_y()
        .justify_between()
        .child(
            text(status_text)
                .font(theme.tabular_sm())
                .color(ink)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(
            row()
                .gap(2.0)
                .center_y()
                .child(
                    IconButton::new(&icons::CHEVRON_UP)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(prev_label)
                        .help(prev_label)
                        .on_press(move |s: &mut AppState| {
                            apply_navigable_error(s, &prev_target, prev_loc.as_ref());
                        })
                        .build(&theme.kit)
                        .key(prev_key),
                )
                .child(
                    IconButton::new(&icons::CHEVRON_DOWN)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(next_label)
                        .help(next_label)
                        .on_press(move |s: &mut AppState| {
                            apply_navigable_error(s, &next_target, next_loc.as_ref());
                        })
                        .build(&theme.kit)
                        .key(next_key),
                ),
        )
}
