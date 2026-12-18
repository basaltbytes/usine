//! Transcript chapter row renderers (`Message`, `Note`, `Delegation`, `GitHubChange`,
//! `BoardMove`, `LoopLabels`, `EffectApplied`, `ToolAction`, `Ending`), live `CurrentActivity`
//! footer with `PoolMeter` bars, and `UpdateNavigation` pill.

use rune::{Align, Color, Cursor, El, Span, Tx, col, el, icon, rich, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Markdown};
use serde_json::Value;
use usine_rune_core::api::types::{
    FailureView, LabelView, OutOfMemoryKillsView, RunView, run_verdict,
};
use usine_rune_core::transcript::{
    AttemptEnd, Chapter, ChapterRow, ConnectivitySignal, GitHubChangeKind, LabelChanges,
    MessageDelivery, MessageFrom, NoticeTone, PoolMeter, QueuedFor, RateLimitWindowView,
    SessionStatus, TextFormat, ToolCallEntry, ToolSection, ToolState, TranscriptSession,
    burst_span, call_activity_label, preview_text, retries_label,
};

use crate::state::{
    AppState, DisclosureState, OutlineSelection, RunState, clock_label, clock_seconds_label,
    day_time_label, duration_label_web, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    github_label_chip, item_mark_el, open_external_url, state_dot, usine_mark_running_el,
    with_raised_shadow,
};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run_parts::{
    harness_label_for, out_of_memory_el, result_message_el, run_again_line_el, run_markdown_el,
    run_verdict_el, salvage_line_el,
};
use crate::ui::transcript::tool::{DisclosureScope, tool_details_el};
use crate::ui::transcript::{resolve_label_color, session_display_name};

/// Parameters for rendering a [`ChapterRow::Message`].
pub struct MessageRowParams<'a> {
    pub key: &'a str,
    pub received_at: &'a str,
    pub speaker_name: &'a str,
    pub show_speaker: bool,
    pub from: MessageFrom,
    pub body: &'a str,
    pub format: TextFormat,
    pub undelivered: bool,
    pub queued: Option<QueuedFor>,
    pub delivery: Option<MessageDelivery>,
    pub blocked: bool,
    pub question: bool,
    pub is_live_tail: bool,
    pub compact: bool,
    pub repository: &'a str,
    pub state: &'a AppState,
    pub selected_error: Option<&'a str>,
    pub theme: &'a UsineTheme,
}

/// Renders an agent or operator message as an editorial 2-column `ReaderLine`:
/// 72px left gutter (`HH:MM:SS` mono timestamp + speaker on change) and unboxed `max_w(720)` prose
/// column (or mauve left-accented callout for operator messages).
pub fn message_row_el(p: MessageRowParams<'_>) -> El {
    let theme = p.theme;
    let is_selected = p.selected_error == Some(p.key);
    let is_operator = p.from == MessageFrom::Operator;
    let is_error_tone = p.blocked || p.undelivered;

    let speaker_label = if is_operator {
        if p.speaker_name.eq_ignore_ascii_case("operator") {
            "Operator".to_owned()
        } else {
            format!("Operator · {}", p.speaker_name)
        }
    } else {
        p.speaker_name.to_owned()
    };

    let speaker_color = if is_error_tone {
        theme.colors.run_failed
    } else if is_operator {
        theme.colors.mauve
    } else {
        theme.colors.subtext0
    };

    let gutter_w = if p.compact { 64.0 } else { 72.0 };
    let mut gutter = col()
        .w(gutter_w)
        .shrink_by(0.0)
        .pt(2.0)
        .gap(2.0)
        .child(
            text(clock_seconds_label(p.received_at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(p.received_at)),
        );
    if p.show_speaker || is_operator || p.blocked || p.question {
        gutter = gutter.child(
            text(speaker_label)
                .font(theme.kit.ty.small_medium)
                .color(speaker_color)
                .truncate()
                .w_full(),
        );
    }

    let has_badges = p.blocked || p.question || p.delivery.is_some() || p.undelivered;
    let badges_row = has_badges.then(|| {
        let mut r = row().gap(6.0).center_y().flex_wrap();
        if p.blocked {
            r = r.child(inline_pill("Blocked", theme.colors.run_failed, theme));
        }
        if p.question {
            r = r.child(inline_pill("Question", theme.colors.needs_you, theme));
        }
        if let Some(delivery) = p.delivery {
            let tone = if p.undelivered {
                theme.colors.run_failed
            } else {
                theme.colors.subtext0
            };
            r = r.child(inline_pill(delivery_label(delivery), tone, theme));
        } else if p.undelivered {
            r = r.child(inline_pill("Not delivered", theme.colors.run_failed, theme));
        }
        r
    });

    let body_el = match p.format {
        TextFormat::Markdown => run_markdown_el(
            p.body,
            p.repository,
            p.state,
            &format!("msg-md-{}", p.key),
            p.is_live_tail,
            theme,
        ),
        TextFormat::Plain => text(p.body.to_owned())
            .font(theme.kit.ty.body)
            .color(theme.colors.text)
            .selectable(true)
            .wrap()
            .w_full(),
    };

    let mut content_col = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .max_w(720.0)
        .gap(6.0);

    if is_selected {
        content_col = content_col
            .pl(12.0)
            .pr(10.0)
            .py(8.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.run_failed.alpha(0.08))
            .border_sides([0.0, 0.0, 0.0, 2.0], theme.colors.run_failed);
    } else if is_operator {
        content_col = content_col
            .pl(12.0)
            .pr(10.0)
            .py(8.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.mauve.alpha(0.06))
            .border_sides([0.0, 0.0, 0.0, 2.0], theme.colors.mauve);
    } else if p.blocked {
        content_col = content_col
            .pl(12.0)
            .pr(10.0)
            .py(8.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.run_failed.alpha(0.06))
            .border_sides([0.0, 0.0, 0.0, 2.0], theme.colors.run_failed);
    } else if p.question {
        content_col = content_col
            .pl(12.0)
            .pr(10.0)
            .py(8.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.needs_you.alpha(0.06))
            .border_sides([0.0, 0.0, 0.0, 2.0], theme.colors.needs_you);
    }

    if let Some(badges) = badges_row {
        content_col = content_col.child(badges);
    }
    content_col = content_col.child(body_el);

    if let Some(queued) = p.queued {
        let msg = match queued {
            QueuedFor::Parent => "Queued until the delegated task ends",
            QueuedFor::Child => "Queued until the current child step ends",
        };
        content_col = content_col.child(
            text(msg)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    }

    row()
        .key(format!("row-msg-{}", p.key))
        .w_full()
        .pt(if p.show_speaker || is_operator { 12.0 } else { 4.0 })
        .gap(12.0)
        .items_start()
        .child(gutter)
        .child(content_col)
}

/// Renders a subtle lifecycle, connectivity, or intervention status note row.
pub fn note_row_el(
    key: &str,
    received_at: &str,
    speaker: Option<&str>,
    body: &str,
    tone: NoticeTone,
    selected_error: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let is_selected = selected_error == Some(key);
    let (ink, fill, border) = match tone {
        NoticeTone::Failed => (
            theme.colors.run_failed,
            theme.colors.run_failed.alpha(if is_selected { 0.14 } else { 0.08 }),
            theme.colors.run_failed.alpha(if is_selected { 0.55 } else { 0.28 }),
        ),
        NoticeTone::Warning => (
            theme.colors.warning,
            theme.colors.warning.alpha(if is_selected { 0.14 } else { 0.07 }),
            theme.colors.warning.alpha(if is_selected { 0.50 } else { 0.25 }),
        ),
        NoticeTone::Plain => (
            theme.colors.subtext0,
            if is_selected {
                theme.colors.surface0.alpha(0.80)
            } else {
                theme.colors.mantle.alpha(0.65)
            },
            if is_selected {
                theme.colors.mauve.alpha(0.45)
            } else {
                theme.colors.border_subtle
            },
        ),
    };

    let dot_state = match tone {
        NoticeTone::Failed => "Failed",
        NoticeTone::Warning => "Waiting",
        NoticeTone::Plain => "HandedOff",
    };

    row()
        .key(format!("row-note-{key}"))
        .w_full()
        .px(10.0)
        .py(6.0)
        .gap(8.0)
        .items_start()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(fill)
        .border(1.0, border)
        .child(
            row()
                .gap(7.0)
                .items_start()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(row().pt(2.5).child(state_dot(dot_state, theme)))
                .children(speaker.map(|spk| {
                    text(format!("{spk}:"))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1)
                }))
                .child(
                    text(body.to_owned())
                        .font(theme.kit.ty.small)
                        .color(ink)
                        .wrap()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                ),
        )
        .child(
            text(clock_label(received_at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(received_at)),
        )
}

/// Renders a collapsible sub-agent delegation card with optional `"Open session"` jump.
#[allow(clippy::too_many_arguments)]
pub fn delegation_row_el(
    key: &str,
    tool: &ToolCallEntry,
    speaker: Option<&str>,
    chapter: &Chapter,
    run_state: &RunState,
    state: &AppState,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let view = tool.present();
    let disclosure = run_state
        .disclosures
        .get(&tool.key)
        .copied()
        .unwrap_or(DisclosureState::Closed);
    let expanded = disclosure != DisclosureState::Closed;
    let is_selected = run_state.selected_error.as_deref() == Some(key)
        || run_state.selected_error.as_deref() == Some(tool.key.as_str());

    let task_text = view
        .input_sections
        .iter()
        .find_map(|sec| match sec {
            ToolSection::Text { title, text: t } if title == "Task" => Some(t.as_str()),
            _ => None,
        })
        .unwrap_or(view.subject.as_str());
    let prompt_preview = {
        let plain = preview_text(task_text);
        if plain.chars().count() > 140 {
            let cut: String = plain.chars().take(140).collect();
            format!("{cut}…")
        } else {
            plain
        }
    };

    let sub_agent = tool
        .input()
        .and_then(Value::as_object)
        .and_then(|obj| {
            obj.get("agent")
                .or_else(|| obj.get("subagent_type"))
                .or_else(|| obj.get("name"))
        })
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let matching_child = find_matching_child_session(chapter, task_text, sub_agent);
    let span = burst_span(std::slice::from_ref(tool));

    let status_badge = match &tool.state {
        ToolState::Running => {
            let since = tool
                .start
                .as_ref()
                .map(|s| s.received_at.as_str())
                .unwrap_or(tool.received_at.as_str());
            let handle = state.live_clocks.bind(
                format!("deleg-elapsed-{}", tool.key),
                since,
                LiveClockKind::ToolElapsed,
                state.deterministic_now_ms,
            );
            row()
                .gap(5.0)
                .center_y()
                .child(usine_mark_running_el(12.0, theme))
                .child(
                    text(LiveClockKind::ToolElapsed.placeholder())
                        .align(Align::End)
                        .font(theme.mono_sm())
                        .color(theme.colors.run_active)
                        .live_text(&handle),
                )
        }
        ToolState::Error { .. } => inline_pill("Failed", theme.colors.run_failed, theme),
        ToolState::Stopped => inline_pill("Stopped", theme.colors.overlay0, theme),
        ToolState::Finished { .. } => inline_pill("Completed", theme.colors.run_succeeded, theme),
    };

    let toggle_key = tool.key.clone();
    let title = match sub_agent {
        Some(name) => format!("Delegated to {name}"),
        None => "Delegated task".to_owned(),
    };

    let mut header_right = row().gap(6.0).center_y();
    if let Some(ms) = span {
        header_right = header_right.child(
            text(duration_label_web(ms))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0),
        );
    }
    header_right = header_right.child(status_badge);

    if !compact && let Some(child_sess) = matching_child {
        let aid = chapter.attempt_id.clone();
        let skey = child_sess.key.clone();
        header_right = header_right.child(
            Button::new("Open session")
                .icon(&icons::ARROW_UP_RIGHT)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    if let Some(rs) = s.active_run.as_mut() {
                        rs.selected_attempt = Some(aid.clone());
                        rs.selection = Some(OutlineSelection::Session {
                            attempt_id: aid.clone(),
                            session_key: skey.clone(),
                            anchor: None,
                        });
                    }
                })
                .build(&theme.kit)
                .key(format!("delegation-open-session-{key}")),
        );
    }

    let header = row()
        .key(format!("delegation-toggle-{key}"))
        .w_full()
        .px(12.0)
        .py(9.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .hover(theme.colors.surface0.alpha(0.60))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                let current = rs
                    .disclosures
                    .get(&toggle_key)
                    .copied()
                    .unwrap_or(DisclosureState::Closed);
                let next = if current == DisclosureState::Closed {
                    DisclosureState::Open
                } else {
                    DisclosureState::Closed
                };
                rs.disclosures.insert(toggle_key.clone(), next);
            }
        })
        .child(
            row()
                .gap(7.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    icon(
                        if expanded {
                            &icons::CHEVRON_DOWN
                        } else {
                            &icons::CHEVRON_RIGHT
                        },
                        12.0,
                    )
                    .color(theme.colors.subtext0),
                )
                .child(icon(&icons::LAYERS, 14.0).color(theme.colors.mauve))
                .child(
                    text(title)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text(clock_label(&tool.received_at))
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .help(full_time_label(&tool.received_at)),
                ),
        )
        .child(header_right);

    let mut card = col()
        .key(format!("row-delegation-{key}"))
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(if is_selected {
            theme.colors.run_failed.alpha(0.10)
        } else {
            theme.colors.mantle
        })
        .border(
            1.0,
            if is_selected {
                theme.colors.run_failed.alpha(0.55)
            } else {
                theme.colors.mauve.alpha(0.24)
            },
        )
        .child(header);

    if !prompt_preview.is_empty() && !expanded {
        card = card.child(
            col().w_full().px(12.0).pb(9.0).child(
                text(prompt_preview)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap()
                    .w_full(),
            ),
        );
    }

    if expanded {
        card = card.child(
            col()
                .w_full()
                .px(12.0)
                .pt(8.0)
                .pb(12.0)
                .gap(10.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(tool_details_el(
                    tool,
                    &view,
                    disclosure,
                    DisclosureScope::Run,
                    theme,
                )),
        );
    }

    if let Some(spk) = speaker {
        col()
            .w_full()
            .gap(4.0)
            .child(
                text(spk.to_owned())
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            )
            .child(card)
    } else {
        card
    }
}

fn find_matching_child_session<'a>(
    chapter: &'a Chapter,
    task_text: &str,
    sub_agent: Option<&str>,
) -> Option<&'a TranscriptSession> {
    let trimmed = task_text.trim();
    if !trimmed.is_empty()
        && let Some(by_prompt) = chapter.sessions.iter().find(|s| {
            s.session.is_child()
                && s.prompt
                    .as_deref()
                    .is_some_and(|p| p.trim() == trimmed)
        })
    {
        return Some(by_prompt);
    }
    if let Some(agent_name) = sub_agent
        && let Some(by_agent) = chapter
            .sessions
            .iter()
            .find(|s| s.session.is_child() && s.session.agent().eq_ignore_ascii_case(agent_name))
    {
        return Some(by_agent);
    }
    None
}

mod effects;
pub use effects::*;
mod activity;
pub use activity::*;
/// Renders a compact clickable `"{n} new updates"` or `"Jump to latest"` pill when scrolled
/// above the bottom of a live transcript (`!at_bottom`). Returns `None` while at bottom.
pub fn update_navigation_el(
    scroll_key: &'static str,
    at_bottom: bool,
    unread_count: usize,
    is_drawer: bool,
    theme: &UsineTheme,
) -> Option<El> {
    if at_bottom {
        return None;
    }

    let has_unread = unread_count > 0;
    let label = if unread_count == 1 {
        "1 new update".to_owned()
    } else if unread_count > 1 {
        format!("{unread_count} new updates")
    } else {
        "Jump to latest".to_owned()
    };

    let (fill, border, hover, ink) = if has_unread {
        (
            theme.colors.mauve.alpha(0.16),
            theme.colors.mauve.alpha(0.45),
            theme.colors.mauve.alpha(0.24),
            theme.colors.mauve,
        )
    } else {
        (
            theme.colors.surface0.alpha(0.85),
            theme.colors.border_strong,
            theme.colors.surface1,
            theme.colors.subtext1,
        )
    };

    let bar_key = if is_drawer {
        "drawer-transcript-updates-bar"
    } else {
        "transcript-updates-bar"
    };
    let pill_key = if is_drawer {
        "drawer-transcript-new-updates"
    } else {
        "transcript-new-updates"
    };

    let pill = row()
        .key(pill_key)
        .h(26.0)
        .px(12.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(fill)
        .border(1.0, border)
        .hover(hover)
        .wheel_passes_below()
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            if is_drawer {
                if let Some(drawer) = s.run_drawer.as_mut() {
                    drawer.at_bottom = true;
                    drawer.unread_count = 0;
                }
            } else if let Some(rs) = s.active_run.as_mut() {
                rs.at_bottom = true;
                rs.unread_count = 0;
                rs.unread_through = None;
                rs.selected_error = None;
                if let Some(max_seq) = rs
                    .detail
                    .as_ref()
                    .and_then(|d| d.transcript.iter().map(|ev| ev.sequence).max())
                {
                    rs.read_through = Some(max_seq);
                }
            }
            tx.scroll_to_bottom(scroll_key);
        })
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(ink))
        .child(text(label).font(theme.kit.ty.small_medium).color(ink));

    Some(
        row()
            .key(bar_key)
            .pin(Some(0.0), None, Some(0.0), Some(12.0))
            .justify_center()
            .child(with_raised_shadow(
                row()
                    .radius(999.0)
                    .fill(theme.colors.mantle)
                    .child(pill),
            )),
    )
}

fn inline_pill(label: &str, tone: Color, theme: &UsineTheme) -> El {
    row()
        .h(18.0)
        .px(6.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone.alpha(0.32))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone),
        )
}

fn delivery_label(delivery: MessageDelivery) -> &'static str {
    match delivery {
        MessageDelivery::Parent => "Delivered to parent",
        MessageDelivery::Child => "Delivered to child",
        MessageDelivery::Forwarded => "Forwarded to child",
        MessageDelivery::NotActedOn => "Not acted on",
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::json;
    use usine_rune_core::api::types::LabelView;

    use super::{
        EffectAppliedRowParams, LoopLabelsRowParams, ToolActionRowParams, effect_applied_row_el,
        effect_moment_label, effect_state_label, loop_labels_row_el, tool_action_row_el,
        truncate_chars,
    };
    use crate::state::AppState;

    fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
        rt.elements()
            .into_iter()
            .filter_map(|el| el.text)
            .collect()
    }

    #[test]
    fn effect_moment_and_state_labels_cover_all_known_values() {
        let moments = [
            ("tool", "when the agent called a tool"),
            ("ci_green", "when CI passed"),
            ("failed", "when the run failed"),
            ("succeeded", "when the run succeeded"),
            ("canceled", "when the run was canceled"),
            ("handed_off", "when the fix run took over"),
            ("start", "when the attempt started"),
            ("question", "after the agent's question"),
            ("blocked", "after the agent's blocker"),
            ("outcome", "for the run's outcome"),
            ("custom_moment", "custom_moment"),
        ];
        for (wire, expected) in moments {
            assert_eq!(effect_moment_label(wire), expected);
        }

        let states = [
            ("pending", "Waiting"),
            ("applying", "Applying"),
            ("applied", "Applied"),
            ("reverted", "Reverted"),
            ("failed", "Failed"),
            ("unbound", "Could not prepare arguments"),
            ("other", "Unknown status"),
        ];
        for (wire, expected) in states {
            assert_eq!(effect_state_label(wire), expected);
        }
    }

    #[test]
    fn truncate_chars_respects_utf8_boundaries() {
        let multi = "αβγδεζηθικλ";
        assert_eq!(truncate_chars(multi, 5), "αβγδε…");
        assert_eq!(truncate_chars(multi, 20), multi);
    }

    #[test]
    fn renders_effect_applied_tool_action_and_closing_loop_labels_rows() {
        fn build_long_args() -> serde_json::Value {
            let long_text = "✓".repeat(120);
            json!({ "channel": "#ops", "message": long_text })
        }

        fn test_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let theme = &state.theme;
            let long_args = build_long_args();
            let done_label = vec![LabelView {
                name: "shipped".to_owned(),
                color: Some("0e8a16".to_owned()),
                description: None,
            }];
            let handoff_label = vec![LabelView {
                name: "ci-fixing".to_owned(),
                color: Some("d93f0b".to_owned()),
                description: None,
            }];
            let green_label = vec![LabelView {
                name: "verified".to_owned(),
                color: Some("1d76db".to_owned()),
                description: None,
            }];

            col()
                .w(880.0)
                .h(640.0)
                .padding(12.0)
                .gap(8.0)
                .child(effect_applied_row_el(EffectAppliedRowParams {
                    key: "eff-ok",
                    at: "2026-12-09T01:00:05Z",
                    effect: "notify.webhook",
                    moment: "ci_green",
                    target: Some("acme/repo#2"),
                    state: "applied",
                    failure: None,
                    theme,
                }))
                .child(effect_applied_row_el(EffectAppliedRowParams {
                    key: "eff-fail",
                    at: "2026-12-09T01:00:06Z",
                    effect: "notify.webhook",
                    moment: "succeeded",
                    target: None,
                    state: "failed",
                    failure: Some("HTTP 502 from webhook"),
                    theme,
                }))
                .child(tool_action_row_el(ToolActionRowParams {
                    key: "tool-1",
                    at: "2026-12-09T01:00:07Z",
                    tool: "alerts.post",
                    args: &long_args,
                    state: "failed",
                    failure: Some("HTTP 403"),
                    theme,
                }))
                .child(loop_labels_row_el(LoopLabelsRowParams {
                    key: "lbl-succeeded",
                    at: "2026-12-09T01:00:08Z",
                    moment: "succeeded",
                    added: &done_label,
                    removed: &[],
                    repository: "acme/repo",
                    state,
                    theme,
                }))
                .child(loop_labels_row_el(LoopLabelsRowParams {
                    key: "lbl-ci-green",
                    at: "2026-12-09T01:00:09Z",
                    moment: "ci_green",
                    added: &green_label,
                    removed: &[],
                    repository: "acme/repo",
                    state,
                    theme,
                }))
                .child(loop_labels_row_el(LoopLabelsRowParams {
                    key: "lbl-handed-off",
                    at: "2026-12-09T01:00:10Z",
                    moment: "handed_off",
                    added: &handoff_label,
                    removed: &[],
                    repository: "acme/repo",
                    state,
                    theme,
                }))
        }

        let long_args = build_long_args();
        let expected_snippet = truncate_chars(
            &serde_json::to_string(&long_args).expect("serialize args"),
            super::TOOL_ACTION_ARGS_MAX_CHARS,
        );

        let state = AppState::new(PathBuf::from("/tmp/usine-tx-rows-test"), None);
        let mut rt = Runtime::new(state, test_view, (900.0, 660.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        for key in [
            "row-effect-applied-eff-ok",
            "row-effect-applied-eff-fail",
            "row-tool-action-tool-1",
            "tool-action-args-tool-1",
            "row-loop-labels-lbl-succeeded",
            "row-loop-labels-lbl-ci-green",
            "row-loop-labels-lbl-handed-off",
        ] {
            assert!(rt.find(key).is_some(), "expected row `{key}` to mount");
        }

        let texts = collect_text(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "Applied · notify.webhook · acme/repo#2 · when CI passed"),
            "expected applied EffectApplied row text; got: {texts:?}"
        );
        assert!(
            texts
                .iter()
                .any(|t| t == "Failed · notify.webhook · when the run succeeded · HTTP 502 from webhook"),
            "expected failed EffectApplied row text; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "Failed · alerts.post"),
            "expected ToolAction headline; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == &expected_snippet),
            "expected safely truncated JSON args snippet; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t.contains("HTTP 403")),
            "expected ToolAction failure message; got: {texts:?}"
        );
        for phrase in [
            "when the run succeeded",
            "when CI passed",
            "when the fix run took over",
        ] {
            assert!(
                texts.iter().any(|t| t == phrase),
                "expected closing moment phrase `{phrase}`; got: {texts:?}"
            );
        }
    }
}
