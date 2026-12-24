//! Left `RunOutline` rail (~256px) for the full-page `RunWorkspace`:
//! Documents (`Task`, `Trigger`), Attempt chapters (`ChapterTree`, `MachineStep`, child sessions
//! with dynamic `ResumeDetails` popover, folded `Timeline` checkpoints), and pinned `ErrorControls`.

mod sessions;
mod timeline;

use crate::state::{
    AppState, OutlineSelection, RunState, day_time_label, duration_label_web, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{keep_scroll, state_dot};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::transcript::{active_composer_session, chapter_state_key};
use rune::{Align, Color, Cursor, El, ScrollSpec, col, icon, row, text};
use rune_kit::ScrollBar;
use sessions::{
    attempt_machine_info_el, queued_machine_step_el, session_row_el, worker_step_info_el,
};
use timeline::{error_controls_footer, timeline_el};
use usine_rune_core::api::types::RunDetailView;
use usine_rune_core::transcript::{Chapter, ReaderDocument, event_preview, preview_text};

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
        .padding(8.0)
        .gap(4.0)
        .child(
            text("Documents")
                .px(8.0)
                .pb(2.0)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_faint),
        )
        .child(task_btn)
        .child(event_btn);

    if !document.chapters.is_empty() || detail.machine.is_some() {
        content = content.child(
            col()
                .w_full()
                .pt(8.0)
                .pb(2.0)
                .px(8.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(
                    text("Attempts")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_faint),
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

    let scroll = keep_scroll(
        col()
            .key("run-outline-scroll")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(content),
        "run-outline-scroll",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar());

    let mut rail = col()
        .key("run-outline")
        .w(OUTLINE_WIDTH)
        .min_h(0.0)
        .fill(theme.colors.panel)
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
            theme.colors.surface
        } else {
            Color::TRANSPARENT
        })
        .hover(if selected {
            theme.colors.surface
        } else {
            theme.colors.surface.alpha(0.55)
        })
        .cursor(Cursor::Pointer)
        .on_press(on_press)
        .child(
            text(title)
                .font(theme.kit.ty.small_medium)
                .color(if selected {
                    theme.colors.text
                } else {
                    theme.colors.text_secondary
                }),
        );

    if !subtitle.trim().is_empty() {
        btn = btn.child(
            text(subtitle.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint)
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
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(if expanded {
            theme.colors.surface
        } else {
            Color::TRANSPARENT
        })
        .hover(if expanded {
            theme.colors.surface
        } else {
            theme.colors.surface.alpha(0.55)
        })
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                rs.reader.cancel_restore();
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
                                    theme.colors.text_secondary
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
                    .color(theme.colors.text_faint),
                ),
        );

    if let Some(attempt) = &chapter.attempt {
        if let Some(start) = &attempt.start {
            header = header.child(
                text(start.label())
                    .pl(16.0)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .truncate()
                    .w_full(),
            );
        }
        if let Some(reattached) = attempt.reattached_at.as_deref() {
            header = header.child(
                text("Reattached after a restart")
                    .pl(16.0)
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
                    .color(theme.colors.text_faint)
            })
        };
        header = header.child(
            row()
                .w_full()
                .pl(16.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .child(
                    text(day_time_label(&attempt.started_at))
                        .font(theme.mono_sm())
                        .color(theme.colors.text_faint)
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
        .pl(8.0)
        .pt(2.0)
        .pb(6.0)
        .gap(2.0);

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
