//! `UsageFact` clickable token total, per-pool and per-session breakdown card, and cost cells.

use rune::{Align, Color, Cursor, El, col, row, text};
use rune_kit::{Placement, Popover};
use usine_rune_core::api::types::{
    AgentSessionView, AttemptView, RunUsageView, SessionUsageView,
};

use crate::state::{AppState, format_tokens};
use crate::theme::UsineTheme;

use super::{RunTarget, cost_cell_el, format_commas};

const USAGE_FOOTNOTE: &str = "Tokens are output and uncached input. Dollars reflect prices reported by each harness or estimated API pricing.";

/// Renders the clickable token total (`42.8k tokens`) and mounts a breakdown `Popover` into
/// `overlays` when open (or toggles inline state when `overlays` is `None`).
pub fn usage_fact_el(
    usage: &RunUsageView,
    attempts: &[AttemptView],
    target: RunTarget,
    state: &AppState,
    theme: &UsineTheme,
    overlays: Option<&mut Vec<El>>,
) -> El {
    let prefix = target.key_prefix();
    let trigger_key = format!("{prefix}-usage-trigger");
    let open = target.usage_open(state);
    let tip = format!(
        "Tokens: {}. Show per pool and session",
        format_commas(usage.tokens)
    );

    let trigger = row()
        .key(trigger_key.clone())
        .px(4.0)
        .py(2.0)
        .gap(4.0)
        .center_y()
        .radius(4.0)
        .fill(if open {
            theme.colors.surface0.alpha(0.75)
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .help(tip.clone())
        .label(tip)
        .on_press(move |s: &mut AppState| target.toggle_usage_open(s))
        .child(
            text(format_tokens(usage.tokens))
                .font(theme.mono_sm())
                .color(theme.colors.text),
        )
        .child(
            text("tokens")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );

    if let Some(layer) = overlays
        && open
    {
        let breakdown = usage_breakdown_el(usage, attempts, theme);
        Popover::new(format!("{prefix}-usage-popover"))
            .anchor_key(trigger_key)
            .placement(Placement::BottomStart)
            .gutter(6.0)
            .width(416.0)
            .open(true)
            .on_close(move |s: &mut AppState| target.set_usage_open(s, false))
            .child(breakdown)
            .build_overlay(&theme.kit, layer);
    }

    trigger
}

/// Renders the per-pool and per-session token breakdown card (used both inside the `UsageFact`
/// popover and inline on `RunDetail`).
pub fn usage_breakdown_el(
    usage: &RunUsageView,
    attempts: &[AttemptView],
    theme: &UsineTheme,
) -> El {
    let mut root = col().key("usage-breakdown").w_full().gap(10.0);

    // Tokens per pool
    let mut pools_sec = col().w_full().gap(4.0).child(
        text("Tokens per pool")
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text),
    );
    if usage.pools.is_empty() {
        pools_sec = pools_sec.child(
            text("No pool breakdown recorded.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
    } else {
        for pool in &usage.pools {
            pools_sec = pools_sec.child(
                row()
                    .w_full()
                    .gap(10.0)
                    .center_y()
                    .child(
                        text(pool.label.clone())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text)
                            .truncate()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0),
                    )
                    .child(
                        row()
                            .w(88.0)
                            .shrink_by(0.0)
                            .justify_end()
                            .child(
                                text(format_commas(pool.tokens))
                                    .align(Align::End)
                                    .font(theme.mono_sm())
                                    .color(theme.colors.text),
                            ),
                    )
                    .child(cost_cell_el(pool.cost.as_ref(), false, theme)),
            );
        }
    }
    root = root.child(pools_sec);

    // Tokens per session grouped by attempt
    let mut sessions_sec = col()
        .w_full()
        .pt(8.0)
        .gap(6.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Tokens per session")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        );

    let mut rendered_any_session = false;
    for attempt in attempts {
        let matching: Vec<&SessionUsageView> = usage
            .sessions
            .iter()
            .filter(|s| s.attempt_id == attempt.id)
            .collect();
        if matching.is_empty() {
            continue;
        }
        rendered_any_session = true;
        let mut group = col().w_full().gap(3.0).child(
            text(format!("Attempt {}", attempt.number))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
        for sess in matching {
            group = group.child(session_usage_row_el(sess, theme));
        }
        sessions_sec = sessions_sec.child(group);
    }
    if !rendered_any_session {
        sessions_sec = sessions_sec.child(
            text("No session usage recorded yet.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
    }
    root = root.child(sessions_sec);

    // Provider-agnostic footnote
    root.child(
        text(USAGE_FOOTNOTE)
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .wrap()
            .w_full(),
    )
}

fn session_usage_row_el(sess: &SessionUsageView, theme: &UsineTheme) -> El {
    let (speaker, model) = match &sess.session {
        AgentSessionView::ParentSession { brain, .. } => ("Parent", brain.model.as_str()),
        AgentSessionView::ChildSession { agent, brain, .. } => {
            (agent.as_str(), brain.model.as_str())
        }
        AgentSessionView::RoleSession {
            role, agent, brain, ..
        } => {
            let label = if !role.is_empty() {
                role.as_str()
            } else if !agent.is_empty() {
                agent.as_str()
            } else {
                "Role"
            };
            (label, brain.model.as_str())
        }
        AgentSessionView::Unknown => ("Session", ""),
    };

    row()
        .w_full()
        .gap(10.0)
        .center_y()
        .child(
            row()
                .gap(6.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text(speaker.to_owned())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .shrink_by(0.0),
                )
                .children((!model.is_empty()).then(|| {
                    text(model.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .truncate()
                        .shrink()
                        .min_w(0.0)
                })),
        )
        .child(
            row()
                .w(88.0)
                .shrink_by(0.0)
                .justify_end()
                .child(
                    text(format_commas(sess.tokens))
                        .align(Align::End)
                        .font(theme.mono_sm())
                        .color(theme.colors.text),
                ),
        )
        .child(cost_cell_el(sess.cost.as_ref(), false, theme))
}
