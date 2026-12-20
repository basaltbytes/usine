//! Collapsible tool-burst row grouping consecutive tool calls under a concise summary line.

use rune::{Align, Color, Cursor, El, Spring, Tx, col, icon, row, text};
use usine_rune_core::conversations::{ReasoningStep, ToolBurstGroup};
use usine_rune_core::transcript::{ToolCallEntry, burst_span, burst_summary, call_activity_label};

use crate::state::{AppState, DisclosureState, duration_label_web};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_running_el;
use crate::ui::live_clock::LiveClockKind;
use crate::ui::transcript::tool::{DisclosureScope, tool_row_el};

/// Renders a collapsible tool burst containing one or more consecutive tool calls, shared by
/// Run transcripts (`DisclosureScope::Run`) and supervisor Conversations (`DisclosureScope::Conversation`).
pub fn tool_burst_el(
    burst_key: &str,
    tools: &[ToolCallEntry],
    speaker: Option<&str>,
    scope: DisclosureScope,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    burst_el(burst_key, tools, &[], speaker, scope, state, theme)
}

pub fn conversation_burst_el(
    key: &str,
    group: &ToolBurstGroup,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    burst_el(
        key,
        &group.calls,
        &group.reasoning,
        None,
        DisclosureScope::Conversation,
        state,
        theme,
    )
}

fn burst_el(
    burst_key: &str,
    tools: &[ToolCallEntry],
    reasoning: &[ReasoningStep],
    speaker: Option<&str>,
    scope: DisclosureScope,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let open = scope.get(state, burst_key) != DisclosureState::Closed;

    let summary = if tools.is_empty() {
        "Reasoning".to_owned()
    } else {
        burst_summary(tools)
    };
    let span = burst_span(tools);
    let total = tools.len();
    let failed = tools.iter().filter(|t| t.state.is_error()).count();
    let running = tools.iter().filter(|t| t.state.is_running()).count();
    let selected_here = scope
        .selected_error(state)
        .is_some_and(|sel| sel == burst_key || tools.iter().any(|t| t.key == sel));

    let toggle_key = burst_key.to_owned();
    let header_key = format!("burst-toggle-{burst_key}");
    let header_keep_key = header_key.clone();
    let count_label = if total == 0 {
        if reasoning.len() == 1 {
            "1 step".to_owned()
        } else {
            format!("{} steps", reasoning.len())
        }
    } else if total == 1 {
        "1 call".to_owned()
    } else {
        format!("{total} calls")
    };

    let mut summary_row = row()
        .key(header_key)
        .w_full()
        .px(8.0)
        .py(6.0)
        .gap(7.0)
        .center_y()
        .flex_wrap()
        .radius(theme.kit.radius.sm)
        .fill(if selected_here && !open {
            theme.colors.run_failed.alpha(0.10)
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.surface.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            scope.toggle_open(s, &toggle_key);
            tx.keep_on_screen(&header_keep_key);
        })
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                12.0,
            )
            .color(theme.colors.text_muted),
        )
        .child(
            text(summary)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary)
                .wrap()
                .shrink(),
        )
        .child(
            row()
                .h(18.0)
                .px(6.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.surface)
                .child(
                    text(count_label)
                        .font(theme.tabular_sm())
                        .color(theme.colors.text_muted),
                ),
        );

    if let Some(ms) = span {
        summary_row = summary_row
            .child(
                text("·")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_faint),
            )
            .child(
                text(duration_label_web(ms))
                    .font(theme.mono_sm())
                    .color(theme.colors.text_faint),
            );
    }

    let active_running = tools.iter().rev().find(|t| t.state.is_running());
    if let Some(running_tool) = active_running {
        if !open {
            let pres = running_tool.present();
            let verb = call_activity_label(&pres);
            let since = running_tool
                .start
                .as_ref()
                .map(|s| s.received_at.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(running_tool.received_at.as_str());
            let mut active_line = row()
                .key(format!("burst-live-{burst_key}"))
                .gap(5.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(usine_mark_running_el(12.0, theme))
                .child(
                    text(verb)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_active),
                );
            if !pres.subject.is_empty() {
                active_line = active_line.child(
                    text(pres.subject)
                        .font(theme.mono_sm())
                        .color(theme.colors.text_muted)
                        .truncate()
                        .max_w(260.0),
                );
            }
            if !since.is_empty() {
                let handle = state.live_clocks.bind(
                    format!("burst-elapsed-{burst_key}"),
                    since,
                    LiveClockKind::ToolElapsed,
                    state.deterministic_now_ms,
                );
                active_line = active_line.child(
                    text(LiveClockKind::ToolElapsed.placeholder())
                        .align(Align::End)
                        .font(theme.mono_sm())
                        .color(theme.colors.text_faint)
                        .live_text(&handle),
                );
            }
            if running > 1 {
                active_line = active_line.child(
                    text(format!("+{} more", running - 1))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_faint),
                );
            }
            summary_row = summary_row.child(active_line);
        } else {
            summary_row = summary_row.child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(usine_mark_running_el(12.0, theme))
                    .child(
                        text(format!("{running} running"))
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.run_active),
                    ),
            );
        }
    }

    if failed > 0 {
        summary_row = summary_row.child(
            row()
                .h(18.0)
                .px(6.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.run_failed.alpha(0.14))
                .border(1.0, theme.colors.run_failed.alpha(0.35))
                .child(
                    text(format!("{failed} failed"))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed),
                ),
        );
    }

    let mut block = col()
        .key(format!("burst-{burst_key}"))
        .w_full()
        .gap(4.0)
        .fold_glide(Spring::new(0.18, 0.0));

    if let Some(spk) = speaker {
        block = block.child(
            text(spk.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted),
        );
    }

    block = block.child(summary_row);

    if open {
        let mut children = col()
            .key(format!("burst-body-{burst_key}"))
            .w_full()
            .pl(14.0)
            .pt(4.0)
            .pb(4.0)
            .gap(6.0)
            .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle);
        let mut notes = reasoning.iter().peekable();
        for index in 0..=tools.len() {
            while let Some(note) = notes.next_if(|note| note.after_calls == index) {
                children = children.child(
                    text(note.text.clone())
                        .key(note.key.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .selectable(true)
                        .wrap(),
                );
            }
            if let Some(tool) = tools.get(index) {
                children = children.child(tool_row_el(tool, scope, state, theme));
            }
        }
        block = block.child(children);
    }

    block
}
