use super::*;
use crate::theme::tone_border;

/// Renders an inline GitHub change row (labels changed, commented, or reviewed).
pub fn github_change_row_el(
    key: &str,
    at: &str,
    change: &GitHubChangeKind,
    repository: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let content = match change {
        GitHubChangeKind::Labels(LabelChanges { removed, added }) => {
            let mut line = row().gap(4.0).center_y().flex_wrap();
            if !removed.is_empty() {
                line = line.child(
                    text("Removed")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                );
                for lbl in removed {
                    let color =
                        resolve_label_color(state, repository, &lbl.name, lbl.color.as_deref());
                    line = line.child(github_label_chip(&format!("-{}", lbl.name), color, theme));
                }
            }
            if !added.is_empty() {
                let verb = if removed.is_empty() {
                    "Added"
                } else {
                    "and added"
                };
                line = line.child(
                    text(verb)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                );
                for lbl in added {
                    let color =
                        resolve_label_color(state, repository, &lbl.name, lbl.color.as_deref());
                    line = line.child(github_label_chip(&format!("+{}", lbl.name), color, theme));
                }
            }
            line
        }
        GitHubChangeKind::Commented { url } => row()
            .gap(6.0)
            .center_y()
            .flex_wrap()
            .child(
                text("Commented on")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            )
            .child(github_url_chip(url, theme)),
        GitHubChangeKind::Reviewed {
            url,
            state: rev_state,
        } => {
            let (prefix, suffix) = match rev_state.as_str() {
                "APPROVED" => ("Approved", None),
                "CHANGES_REQUESTED" => ("Requested changes on", None),
                "DISMISSED" => ("Reviewed", Some("since dismissed")),
                _ => ("Reviewed", None),
            };
            row()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .child(
                    text(prefix)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(github_url_chip(url, theme))
                .children(suffix.map(|s| {
                    text(s)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0)
                }))
        }
    };

    row()
        .key(format!("row-gh-{key}"))
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.mantle.alpha(0.55))
        .child(
            row()
                .gap(6.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(icon(&icons::GIT_BRANCH, 13.0).color(theme.colors.subtext0))
                .child(content),
        )
        .child(
            text(clock_label(at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(format!("GitHub recorded this at {}", full_time_label(at))),
        )
}

pub(super) fn github_url_chip(url: &str, theme: &UsineTheme) -> El {
    if let Some((kind, number)) = parse_github_item_url(url) {
        let state = if kind == "pr" {
            "pr-open"
        } else {
            "issue-open"
        };
        return item_mark_el(kind, state, number, Some(url), theme);
    }
    let href = url.to_owned();
    row()
        .gap(4.0)
        .center_y()
        .px(4.0)
        .py(2.0)
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &href, tx))
        .child(
            text("GitHub")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.mauve),
        )
        .child(icon(&icons::EXTERNAL, 11.0).color(theme.colors.mauve))
}

pub(super) fn parse_github_item_url(url: &str) -> Option<(&'static str, u64)> {
    for (segment, kind) in [("/pull/", "pr"), ("/issues/", "issue")] {
        if let Some((_, rest)) = url.split_once(segment) {
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if let Ok(num) = digits.parse::<u64>() {
                return Some((kind, num));
            }
        }
    }
    None
}

/// Renders an inline lane move pill (`From → To`).
pub fn board_move_row_el(
    key: &str,
    at: &str,
    from_lane: &str,
    to_lane: &str,
    theme: &UsineTheme,
) -> El {
    let lane_pill = |name: &str| {
        row()
            .h(20.0)
            .px(6.0)
            .center_y()
            .radius(999.0)
            .fill(theme.colors.surface0)
            .border(1.0, theme.colors.border_subtle)
            .child(
                text(name.to_owned())
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text),
            )
    };

    row()
        .key(format!("row-board-move-{key}"))
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.mantle.alpha(0.55))
        .child(
            row()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(icon(&icons::BOARD, 13.0).color(theme.colors.subtext0))
                .child(
                    text("Board lane")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(lane_pill(from_lane))
                .child(
                    text("→")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.overlay0),
                )
                .child(lane_pill(to_lane)),
        )
        .child(
            text(clock_label(at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(at)),
        )
}

/// Maps an `EffectMoment` wire value to its human-readable transcript phrase, matching
/// `apps/web/src/lib/strings.ts::effectMoments`.
pub fn effect_moment_label(moment: &str) -> &str {
    match moment {
        "tool" => "when the agent called a tool",
        "ci_green" => "when CI passed",
        "failed" => "when the run failed",
        "succeeded" => "when the run succeeded",
        "canceled" => "when the run was canceled",
        "handed_off" => "when the fix run took over",
        "start" => "when the attempt started",
        "question" => "after the agent's question",
        "blocked" => "after the agent's blocker",
        "outcome" => "for the run's outcome",
        other => other,
    }
}

/// Maps a loop effect or tool action state to its operator-facing label, matching
/// `apps/web/src/lib/strings.ts::effectStateLabel`.
pub fn effect_state_label(state: &str) -> &'static str {
    match state {
        "pending" => "Waiting",
        "applying" => "Applying",
        "applied" => "Applied",
        "reverted" => "Reverted",
        "failed" => "Failed",
        "unbound" => "Could not prepare arguments",
        _ => "Unknown status",
    }
}

pub(super) fn effect_state_tone(state: &str, theme: &UsineTheme) -> Color {
    match state {
        "applied" => theme.colors.run_succeeded,
        "failed" | "unbound" => theme.colors.run_failed,
        "pending" => theme.colors.warning,
        "applying" => theme.colors.mauve,
        "reverted" => theme.colors.overlay0,
        _ => theme.colors.subtext0,
    }
}

pub(super) fn effect_status_dot(tone: Color) -> El {
    row()
        .size(12.0, 12.0)
        .shrink_by(0.0)
        .center()
        .a11y_hidden()
        .child(
            el().size(7.0, 7.0)
                .radius(999.0)
                .shrink_by(0.0)
                .fill(tone)
                .a11y_hidden(),
        )
}

pub(super) const TOOL_ACTION_ARGS_MAX_CHARS: usize = 96;

pub(super) fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let mut chars = raw.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Parameters for rendering a [`ChapterRow::LoopLabels`] row.
pub struct LoopLabelsRowParams<'a> {
    pub key: &'a str,
    pub at: &'a str,
    pub moment: &'a str,
    pub added: &'a [LabelView],
    pub removed: &'a [LabelView],
    pub repository: &'a str,
    pub state: &'a AppState,
    pub theme: &'a UsineTheme,
}

/// Renders inline loop label changes (`+label` / `-label` chips + moment label).
pub fn loop_labels_row_el(p: LoopLabelsRowParams<'_>) -> El {
    let theme = p.theme;
    let moment_text = effect_moment_label(p.moment);

    let mut chips = row()
        .gap(4.0)
        .center_y()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(icon(&icons::TAG, 12.0).color(theme.colors.subtext0))
        .child(
            text("Loop labels")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );

    for lbl in p.added {
        let color = resolve_label_color(p.state, p.repository, &lbl.name, lbl.color.as_deref());
        chips = chips.child(github_label_chip(&format!("+{}", lbl.name), color, theme));
    }
    for lbl in p.removed {
        let color = resolve_label_color(p.state, p.repository, &lbl.name, lbl.color.as_deref());
        chips = chips.child(github_label_chip(&format!("-{}", lbl.name), color, theme));
    }

    chips = chips.child(
        text(moment_text.to_owned())
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0),
    );

    row()
        .key(format!("row-loop-labels-{}", p.key))
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.mantle.alpha(0.55))
        .child(chips)
        .child(
            text(clock_label(p.at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(p.at)),
        )
}

/// Parameters for rendering a [`ChapterRow::EffectApplied`] row.
pub struct EffectAppliedRowParams<'a> {
    pub key: &'a str,
    pub at: &'a str,
    pub effect: &'a str,
    pub moment: &'a str,
    pub target: Option<&'a str>,
    pub state: &'a str,
    pub failure: Option<&'a str>,
    pub theme: &'a UsineTheme,
}

/// Renders a compact loop effect timeline row (`{state_label} · {effect} · {target?} · {moment} · {failure?}`).
pub fn effect_applied_row_el(p: EffectAppliedRowParams<'_>) -> El {
    let theme = p.theme;
    let state_label = effect_state_label(p.state);
    let moment_label = effect_moment_label(p.moment);
    let tone = effect_state_tone(p.state, theme);
    let is_failure =
        matches!(p.state, "failed" | "unbound") || p.failure.is_some_and(|f| !f.trim().is_empty());

    let mut line = String::new();
    let mut spans = Vec::new();

    let state_start = line.len();
    line.push_str(state_label);
    let mut state_span = Span::new(state_start, line.len());
    state_span.weight = Some(500.0);
    state_span.color = Some(tone);
    spans.push(state_span);

    line.push_str(" · ");
    let effect_start = line.len();
    line.push_str(p.effect);
    let mut effect_span = Span::new(effect_start, line.len());
    effect_span.color = Some(theme.colors.subtext1);
    spans.push(effect_span);

    if let Some(target) = p.target.filter(|t| !t.trim().is_empty()) {
        line.push_str(" · ");
        line.push_str(target);
    }

    if !moment_label.is_empty() {
        line.push_str(" · ");
        let moment_start = line.len();
        line.push_str(moment_label);
        let mut moment_span = Span::new(moment_start, line.len());
        moment_span.color = Some(theme.colors.overlay0);
        spans.push(moment_span);
    }

    if let Some(err) = p.failure.filter(|f| !f.trim().is_empty()) {
        let fail_start = line.len();
        line.push_str(" · ");
        line.push_str(err);
        let mut fail_span = Span::new(fail_start, line.len());
        fail_span.color = Some(theme.colors.run_failed);
        spans.push(fail_span);
    }

    let mut container = row()
        .key(format!("row-effect-applied-{}", p.key))
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .items_start()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(if is_failure {
            theme.colors.run_failed.alpha(0.08)
        } else {
            theme.colors.mantle.alpha(0.55)
        });
    if is_failure {
        container = container.border(1.0, tone_border(theme.colors.run_failed));
    }

    container
        .child(
            row()
                .gap(6.0)
                .items_start()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(row().pt(2.0).child(effect_status_dot(tone)))
                .child(
                    rich(line, spans)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                ),
        )
        .child(
            text(clock_label(p.at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(p.at)),
        )
}

/// Parameters for rendering a [`ChapterRow::ToolAction`] row.
pub struct ToolActionRowParams<'a> {
    pub key: &'a str,
    pub at: &'a str,
    pub tool: &'a str,
    pub args: &'a Value,
    pub state: &'a str,
    pub failure: Option<&'a str>,
    pub theme: &'a UsineTheme,
}

/// Renders a compact plugin agent tool action row (`{state_label} · {tool}`, compact JSON args
/// snippet with full JSON tooltip, and optional failure message).
pub fn tool_action_row_el(p: ToolActionRowParams<'_>) -> El {
    let theme = p.theme;
    let state_label = effect_state_label(p.state);
    let tone = effect_state_tone(p.state, theme);
    let is_failure =
        matches!(p.state, "failed" | "unbound") || p.failure.is_some_and(|f| !f.trim().is_empty());

    let headline = format!("{state_label} · {}", p.tool);
    let mut state_span = Span::new(0, state_label.len());
    state_span.weight = Some(500.0);
    state_span.color = Some(tone);

    let full_json = serde_json::to_string(p.args).unwrap_or_else(|_| "{}".to_owned());
    let args_snippet = truncate_chars(&full_json, TOOL_ACTION_ARGS_MAX_CHARS);

    let mut body = row()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(effect_status_dot(tone))
        .child(
            rich(headline, vec![state_span])
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext1),
        )
        .child(
            row()
                .key(format!("tool-action-args-{}", p.key))
                .px(4.0)
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .fill(theme.colors.surface0.alpha(0.75))
                .shrink()
                .min_w(0.0)
                .help(full_json)
                .child(
                    text(args_snippet)
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
        );

    if let Some(err) = p.failure.filter(|f| !f.trim().is_empty()) {
        body = body.child(
            text(format!(" · {err}"))
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap()
                .shrink()
                .min_w(0.0),
        );
    }

    let mut container = row()
        .key(format!("row-tool-action-{}", p.key))
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(8.0)
        .items_start()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .fill(if is_failure {
            theme.colors.run_failed.alpha(0.08)
        } else {
            theme.colors.mantle.alpha(0.55)
        });
    if is_failure {
        container = container.border(1.0, tone_border(theme.colors.run_failed));
    }

    container.child(body).child(
        text(clock_label(p.at))
            .font(theme.mono_sm())
            .color(theme.colors.overlay0)
            .help(full_time_label(p.at)),
    )
}

/// Renders an attempt's terminal outcome card (`AttemptEnd`, report, salvage, OOM, run-again).
#[allow(clippy::too_many_arguments)]
pub fn ending_row_el(
    key: &str,
    received_at: Option<&str>,
    end: &AttemptEnd,
    out_of_memory: Option<&OutOfMemoryKillsView>,
    run: &RunView,
    is_last_chapter: bool,
    selected_error: Option<&str>,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let is_selected = selected_error == Some(key);
    let mut card = col().key(format!("row-ending-{key}")).w_full().gap(12.0);

    match end {
        AttemptEnd::Succeeded { message, outcome } => {
            let verdict = run_verdict("Succeeded", outcome.as_deref());
            let mut inner = col()
                .w_full()
                .padding(16.0)
                .gap(12.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.run_succeeded.alpha(0.07))
                .border(1.0, tone_border(theme.colors.run_succeeded))
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .justify_between()
                        .child(run_verdict_el(&verdict, theme))
                        .children(received_at.map(|at| {
                            text(clock_label(at))
                                .font(theme.mono_sm())
                                .color(theme.colors.overlay0)
                                .help(full_time_label(at))
                        })),
                );
            if let Some(name) = outcome.as_deref().filter(|s| !s.is_empty()) {
                inner = inner.child(outcome_line_el(name, false, theme));
            }
            if let Some(msg) = message.as_deref().filter(|m| !m.trim().is_empty()) {
                inner = inner.child(result_message_el(msg, &run.repository, state, theme));
            }
            card = card.child(inner);
        }
        AttemptEnd::Failed {
            failure,
            report,
            outcome,
            salvage,
        } => {
            let harness_label = match failure {
                FailureView::ConfigurationFailure { harness, .. } => {
                    Some(harness_label_for(state, harness))
                }
                _ => None,
            };
            let msg = failure.display_message(harness_label);

            let mut fail_box = col()
                .w_full()
                .padding(16.0)
                .gap(12.0)
                .radius(theme.kit.radius.md)
                .fill(
                    theme
                        .colors
                        .run_failed
                        .alpha(if is_selected { 0.14 } else { 0.08 }),
                )
                .border(1.0, tone_border(theme.colors.run_failed))
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .justify_between()
                        .child(
                            text(failure.short_reason())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.run_failed),
                        )
                        .children(received_at.map(|at| {
                            text(clock_label(at))
                                .font(theme.mono_sm())
                                .color(theme.colors.overlay0)
                                .help(full_time_label(at))
                        })),
                );

            if !msg.trim().is_empty() {
                fail_box = fail_box.child(
                    Markdown::new(&msg)
                        .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                        .scroll_wide(true)
                        .selectable(true)
                        .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| {
                            open_external_url(s, url, tx);
                        })
                        .build(&theme.kit)
                        .key(format!("ending-fail-md-{key}")),
                );
            }
            card = card.child(fail_box);

            if let Some(picked) = outcome.as_deref().filter(|s| !s.is_empty()) {
                card = card.child(outcome_line_el(picked, true, theme));
            }
            if let Some(rep) = report.as_deref().filter(|r| !r.trim().is_empty()) {
                card = card.child(
                    col()
                        .w_full()
                        .gap(4.0)
                        .child(
                            text("Final report")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        )
                        .child(
                            Markdown::new(rep)
                                .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                                .scroll_wide(true)
                                .selectable(true)
                                .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| {
                                    open_external_url(s, url, tx);
                                })
                                .build(&theme.kit)
                                .key(format!("ending-report-md-{key}")),
                        ),
                );
            }
            card = card.child(salvage_line_el(salvage.as_ref(), theme));
        }
        AttemptEnd::Canceled { salvage } => {
            let verdict = run_verdict("Canceled", None);
            card = card
                .child(
                    row()
                        .w_full()
                        .px(12.0)
                        .py(8.0)
                        .center_y()
                        .justify_between()
                        .radius(theme.kit.radius.md)
                        .fill(theme.colors.mantle)
                        .border(1.0, theme.colors.border_subtle)
                        .child(run_verdict_el(&verdict, theme))
                        .children(received_at.map(|at| {
                            text(clock_label(at))
                                .font(theme.mono_sm())
                                .color(theme.colors.overlay0)
                                .help(full_time_label(at))
                        })),
                )
                .child(salvage_line_el(salvage.as_ref(), theme));
        }
    }

    if let Some(oom) = out_of_memory {
        card = card.child(out_of_memory_el(oom, theme));
    }
    if is_last_chapter && let Some(run_again) = run_again_line_el(run, theme) {
        card = card.child(run_again);
    }

    card
}

pub(super) fn outcome_line_el(name: &str, picked: bool, theme: &UsineTheme) -> El {
    row()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text(if picked {
                "Outcome picked by the operator:"
            } else {
                "Outcome:"
            })
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0),
        )
        .child(
            row()
                .px(6.0)
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .fill(theme.colors.surface0)
                .child(
                    text(name.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.text),
                ),
        )
}
