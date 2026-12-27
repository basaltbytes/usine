use super::{RunFailure, retry_description, run_line_since, run_line_time_title};
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, BoardMovePhase, age_label};
use crate::theme::UsineTheme;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{Callout, open_external_url, usine_mark_running_el};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::stall::{self, StallActionAppearance};
use chrono::{DateTime, Utc};
use rune::{Cursor, El, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{BoardTaskView, RunSummaryView, StalledItemView};
use usine_rune_core::commands::RunActionKind;
use usine_rune_core::transcript::elapsed_ms_label;

fn elapsed_ms(since: &str, state: &AppState) -> Option<i64> {
    let since = DateTime::parse_from_rfc3339(since).ok()?;
    let now = state.deterministic_now_ms;
    let now = now.unwrap_or_else(|| Utc::now().timestamp_millis());
    Some(now - since.timestamp_millis())
}

pub(super) fn progress_message(
    state: &AppState,
    item: &BoardTaskView,
    run: Option<&RunSummaryView>,
    phase: Option<BoardMovePhase>,
) -> Option<String> {
    if let Some(r) = run
        && let Some(msg) = state.board_ui.pending_run_actions.get(&r.id)
    {
        return Some(msg.clone());
    }
    if let Some(r) = &item.run
        && let Some(msg) = state.board_ui.pending_run_actions.get(&r.id)
    {
        return Some(msg.clone());
    }
    match phase {
        Some(BoardMovePhase::Saving) => Some("Moving…".to_owned()),
        Some(BoardMovePhase::Syncing) => Some("Saved on GitHub · syncing…".to_owned()),
        None => None,
    }
}

pub(super) fn card_error<'a>(
    state: &'a AppState,
    item: &BoardTaskView,
    run: Option<&RunSummaryView>,
) -> Option<&'a str> {
    if let Some(r) = run
        && let Some(msg) = state.board_ui.card_errors.get(&r.id)
    {
        return Some(msg.as_str());
    }
    if let Some(r) = &item.run
        && let Some(msg) = state.board_ui.card_errors.get(&r.id)
    {
        return Some(msg.as_str());
    }
    state
        .board_ui
        .card_errors
        .get(&item.item_key)
        .map(String::as_str)
}

pub(super) fn run_line(
    state: &AppState,
    run: &RunSummaryView,
    is_drag_overlay: bool,
    theme: &UsineTheme,
) -> El {
    let indicator = if run.state == "Running" {
        usine_mark_running_el(12.0, theme)
    } else {
        el().size(6.0, 6.0)
            .radius(999.0)
            .shrink_by(0.0)
            .fill(theme.colors.state_tone(run.state.as_str()))
            .a11y_hidden()
    };

    let mut main = row().w_full().gap(6.0).center_y().child(indicator).child(
        text(run.loop_name.clone())
            .help(run.loop_name.clone())
            .font(theme.kit.ty.small)
            .color(theme.colors.text)
            .truncate()
            .shrink()
            .min_w(0.0),
    );

    if run.state != "AwaitingCi" {
        main = main.child(
            text(run.state.label_text())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .shrink_by(0.0),
        );
    }

    if let Some(since) = run_line_since(run) {
        // A running attempt has the time that the sidebar and Overview show. The others have an age.
        let running = run.state == "Running";
        let elapsed_el = if is_drag_overlay {
            let label = match elapsed_ms(since, state).filter(|_| running) {
                Some(elapsed) => elapsed_ms_label(elapsed),
                None => age_label(since),
            };
            text(label)
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .shrink_by(0.0)
                .help(run_line_time_title(run.state.as_str(), since))
        } else {
            let key = format!("board-run-elapsed-{}", run.id);
            let (clocks, now) = (&state.live_clocks, state.deterministic_now_ms);
            let handle = if running {
                clocks.bind_elapsed(key, since, 0, "", now)
            } else {
                clocks.bind(key, since, LiveClockKind::Age, now)
            };
            handle
                .el()
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .shrink_by(0.0)
                .help(run_line_time_title(run.state.as_str(), since))
        };
        main = main.child(elapsed_el);
    }

    main = main.child(el().grow(1.0).shrink().min_w(0.0)).child(
        text(run.agent.clone())
            .help(run.agent.clone())
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .truncate()
            .shrink()
            .min_w(0.0),
    );

    let mut stack = col().w_full().gap(4.0).child(main);

    if let Some(ci_wait) = &run.ci_wait {
        let checks_url = format!(
            "https://github.com/{}/pull/{}/checks",
            run.repository, ci_wait.pull_request
        );
        let mut wait_el = row().key(format!("card-ci-wait-{}", run.id)).child(
            text("Waiting for CI")
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.accent)),
        );
        if !is_drag_overlay {
            wait_el = wait_el
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.hover_subtle)
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &checks_url, tx);
                });
        }
        stack = stack.child(wait_el);
    }

    if let Some(mw) = &run.machine_wait {
        stack = stack.child(
            text(format!("Waiting for {}: {}", mw.worker, mw.message))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }

    if let Some(reconnecting) = &run.reconnecting {
        stack = stack.child(
            text(reconnecting.plain())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }

    stack
}

pub(super) fn ci_handoff_line(
    source: &RunSummaryView,
    is_drag_overlay: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let handoff = source.handoff.as_ref()?;
    let head_short: String = handoff.head.chars().take(8).collect();
    let fix_short: String = handoff.fix_run_id.chars().take(8).collect();
    let fix_run_id = handoff.fix_run_id.clone();

    let mut link = row()
        .key(format!("card-ci-handoff-{}", handoff.fix_run_id))
        .child(
            text(format!("{} run {fix_short}", handoff.fix_loop))
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.accent)),
        );
    if !is_drag_overlay {
        link = link
            .radius(theme.kit.radius.xs)
            .hover(theme.colors.hover_subtle)
            .cursor(Cursor::Pointer)
            .prefetch_run(&fix_run_id)
            .opens_page(ids::RUN_OPEN.on(fix_run_id.as_str()))
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link(ids::RUN_OPEN.on(fix_run_id.as_str()), tx);
            });
    }

    Some(
        row()
            .w_full()
            .flex_wrap()
            .center_y()
            .help(handoff.reason.clone())
            .child(
                text(format!("CI failed on {head_short}; "))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            )
            .child(link)
            .child(
                text(" continues the work")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            ),
    )
}

pub(super) fn failure_note(
    item: &BoardTaskView,
    failure: &RunFailure<'_>,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut note = Callout::danger().child(
        text(failure.message.clone())
            .font(theme.kit.ty.small)
            .color(theme.ink(theme.colors.run_failed))
            .max_lines(2)
            .w_full()
            .help(failure.message.clone()),
    );
    if let Some(btn) = action {
        note = note.action(btn);
    }
    note.build(&theme.kit)
        .key(format!("card-failure-note-{}", item.item_key))
}

pub(super) fn retry_button(
    state: &AppState,
    failure: &RunFailure<'_>,
    read_only: bool,
    theme: &UsineTheme,
) -> Option<El> {
    if read_only || !failure.run.can.retry.allowed || state.run_busy(&failure.run.id) {
        return None;
    }
    let rid = failure.run.id.clone();
    let tip = retry_description(&failure.run.agent_brain, state);
    Some(
        Button::new("Retry")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .help(tip)
            .disabled(state.run_busy(&failure.run.id))
            .on_press(move |s: &mut AppState| {
                s.start_run_action(&rid, RunActionKind::Retry, "Retrying…");
            })
            .build(&theme.kit)
            .key(format!("card-retry-btn-{}", failure.run.id)),
    )
}

pub(super) fn stall_note(
    state: &AppState,
    item: &BoardTaskView,
    stalled: &StalledItemView,
    named: bool,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    stall::stall_note_el(state, &item.item_key, stalled, named, action, theme)
}

pub(super) fn stall_action_button(
    state: &AppState,
    item: &BoardTaskView,
    stalled: &StalledItemView,
    read_only: bool,
    theme: &UsineTheme,
) -> Option<El> {
    stall::stall_action_button(
        state,
        &item.item_key,
        stalled,
        StallActionAppearance::Card,
        read_only,
        theme,
    )
}
