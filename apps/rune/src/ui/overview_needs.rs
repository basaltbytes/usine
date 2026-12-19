//! Needs-attention section for Overview and shared need row renderer reused by
//! `NotificationTray`. Mode-aware: hides Worker / Settings links in essential mode and unlocks
//! them in full mode (`web_pages == "all"`).

mod actions;
mod details;

pub(super) use details::mount_details;
use details::{need_heading, reading_actions};

use actions::build_active_need_actions;
use rune::{El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{FailureView, NeedView, OperatorView};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{AppState, NeedAction, NeedStatus, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, section_heading};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::{harness_label_for, short_loop_name, short_prefix};
use crate::ui::stall::render_notice_action_button;

/// Returns the operator-facing group heading for a [`NeedView`] tag, matching
/// `apps/web/src/lib/needs-you/strings.ts::needKindLabel`.
pub fn need_kind_label(tag: &str) -> &'static str {
    match tag {
        "GitHubAccessNeed" => "GitHub access",
        "GitHubAccessCheckFailedNeed" => "GitHub access check failed",
        "GitHubTokenNeed" => "GitHub token",
        "WebhookSilenceNeed" => "Webhook endpoint silent",
        "CheckRunsWithheldNeed" => "Check run not posted",
        "UpgradeDrainNeed" => "Upgrade waiting",
        "ProviderCapacityNeed" => "Provider at capacity",
        "PoolLimitNeed" => "Pool rate window",
        "BackgroundWaitNeed" => "Waiting for background work",
        "PermissionRequestNeed" => "Supervisor permission requests",
        "ApprovalNeed" => "Approval needed",
        "CycleBudgetNeed" => "Cycle budget exhausted",
        "WorkerPreflightNeed" => "Worker preflight failed",
        "WorkerQuotaNeed" => "Cloud quota reached",
        "WorkerGatewayNeed" => "Gateway upgrade needed",
        "WorkerPausedNeed" => "Worker paused",
        "UnconfiguredWorkerNeed" => "Unconfigured worker",
        "UnresponsiveWorkerNeed" => "Unresponsive worker",
        "RunFailureNeed" => "Run failed",
        "EffectFailureNeed" => "Effect failed",
        "EffectExpansionFailureNeed" => "Loop effects skipped",
        "BoardProjectionNeed" => "Board item unavailable",
        "PollFailureNeed" => "Poll failed",
        "PreflightFindingNeed" => "Label preflight failed",
        "ScheduleFailureNeed" => "Schedule failed",
        "ConfigFileNeed" => "Configuration file not loaded",
        "UnconfirmedStopNeed" => "Parent task not stopped",
        "SourceFailureNeed" => "Source failed",
        _ => "Needs attention",
    }
}

pub fn attention_section(
    state: &AppState,
    needs: &[NeedView],
    dismissed: &[NeedView],
    theme: &UsineTheme,
) -> El {
    let dismissed_toggle = (!dismissed.is_empty())
        .then(|| DismissedList::Overview.toggle_button(dismissed.len(), state, theme));

    let mut section = col()
        .key("section-attention")
        .w_full()
        .gap(10.0)
        .child(section_heading(
            "Needs attention",
            Some(needs.len()),
            dismissed_toggle,
            theme,
        ));

    if needs.is_empty() {
        section = section.child(empty_state(
            &icons::CHECK,
            "All clear",
            "No runs, approvals, or workers need your attention right now.",
            None,
            theme,
        ));
    } else {
        section = section.child(need_groups(state, needs, false, theme));
    }

    if DismissedList::Overview.expanded(state) && !dismissed.is_empty() {
        let mut dismissed_col = col().key("dismissed-needs-list").w_full().gap(8.0).pt(4.0);
        for need in dismissed {
            dismissed_col = dismissed_col.child(render_dismissed_card(need, state, "need", theme));
        }
        section = section.child(dismissed_col);
    }

    section
}

fn group_needs_by_tag(needs: &[NeedView]) -> Vec<(&str, Vec<&NeedView>)> {
    let mut groups: Vec<(&str, Vec<&NeedView>)> = Vec::new();
    for need in needs {
        let tag = need.tag();
        if let Some((_, list)) = groups.iter_mut().find(|(existing, _)| *existing == tag) {
            list.push(need);
        } else {
            groups.push((tag, vec![need]));
        }
    }
    groups
}

pub(super) fn need_groups(
    state: &AppState,
    needs: &[NeedView],
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let prefix = if compact {
        "notification-tray"
    } else {
        "overview"
    };
    let gap = if compact { 0.0 } else { 10.0 };
    let mut groups = col()
        .key(format!("{prefix}-groups"))
        .w_full()
        .gap(gap)
        .pb(8.0);
    for (tag, entries) in group_needs_by_tag(needs) {
        let heading = row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(
                text(need_kind_label(tag))
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.needs_you),
            )
            .child(
                text(entries.len().to_string())
                    .font(theme.tabular_sm())
                    .color(theme.colors.needs_you),
            );
        let mut group = col()
            .key(format!("{prefix}-group-{tag}"))
            .w_full()
            .gap(gap)
            .child(if compact {
                heading.px(12.0).pt(10.0).pb(4.0)
            } else {
                heading
            });
        for (idx, need) in entries.into_iter().enumerate() {
            let mut item = render_need_row(need, state, compact, theme);
            if compact && idx > 0 {
                item = item.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
            }
            group = group.child(item);
        }
        groups = groups.child(group);
    }
    groups
}

/// Renders one active attention item, either as a full Overview card (`compact == false`) or a
/// dense `NotificationTray` list row (`compact == true`).
pub fn render_need_row(need: &NeedView, state: &AppState, compact: bool, theme: &UsineTheme) -> El {
    let prefix = if compact { "tray-need" } else { "need" };
    let need_id = if need.id().is_empty() {
        need.attention_id()
    } else {
        need.id().to_owned()
    };
    let (title, detail_line) = resolve_need_copy(need, state);
    let meta = need_meta_row(need, state, theme);
    let actions = build_active_need_actions(need, state, prefix, &title, compact, theme);

    let mut body = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(if compact { 3.0 } else { 4.0 })
        .child(need_heading(need, title, prefix, &need_id, compact, theme));

    if !detail_line.is_empty() {
        body = body.child(
            text(detail_line)
                .font(if compact {
                    theme.kit.ty.small
                } else {
                    theme.kit.ty.ui
                })
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }
    if let Some(meta_el) = meta {
        body = body.child(meta_el);
    }

    if compact {
        col()
            .key(format!("{prefix}-row-{need_id}"))
            .w_full()
            .px(12.0)
            .py(9.0)
            .gap(8.0)
            .hover(theme.colors.surface0.alpha(0.45))
            .child(body)
            .child(actions)
    } else {
        let accent = need_accent_color(need, theme);
        row()
            .key(format!("need-card-a-{need_id}"))
            .w_full()
            .padding(14.0)
            .gap(12.0)
            .items_start()
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(el().w(3.0).h(36.0).radius(2.0).fill(accent).a11y_hidden())
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(10.0)
                    .child(body)
                    .child(actions),
            )
    }
}

#[derive(Clone, Copy)]
pub(super) enum DismissedList {
    Overview,
    Tray,
}

impl DismissedList {
    pub(super) fn expanded(self, state: &AppState) -> bool {
        match self {
            Self::Overview => state.dismissed_expanded,
            Self::Tray => state.tray_dismissed_expanded,
        }
    }

    pub(super) fn toggle_button(self, count: usize, state: &AppState, theme: &UsineTheme) -> El {
        let label = if self.expanded(state) {
            "Hide dismissed"
        } else {
            "Dismissed"
        };
        Button::new(format!("{label} ({count})"))
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                let expanded = match self {
                    Self::Overview => &mut s.dismissed_expanded,
                    Self::Tray => &mut s.tray_dismissed_expanded,
                };
                *expanded = !*expanded;
            })
            .build(&theme.kit)
            .key(match self {
                Self::Overview => "overview-toggle-dismissed",
                Self::Tray => "tray-toggle-dismissed",
            })
    }
}

pub(super) fn render_dismissed_card(
    need: &NeedView,
    state: &AppState,
    prefix: &str,
    theme: &UsineTheme,
) -> El {
    let key_id = if need.id().is_empty() {
        need.attention_id()
    } else {
        need.id().to_owned()
    };
    let attention_id = need.attention_id();
    let revision = need.attention_revision();
    let can_undo = need.can_undo_dismiss();
    let status = state.need_status(need);
    let (title, detail_line) = resolve_need_copy(need, state);
    let meta = need_meta_row(need, state, theme);

    let mut actions = row().gap(6.0).center_y().flex_wrap();
    if let Some(run_id) = need.run_id() {
        let rid = run_id.to_owned();
        actions = actions.child(
            Button::new("Open run")
                .disabled(status.busy())
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                .build(&theme.kit)
                .key(format!("{prefix}-dismissed-open-run-{key_id}")),
        );
    }
    let mut undo_btn = Button::new(status.pending().map_or("Undo", NeedAction::label))
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .disabled(status.busy() || !can_undo.allowed);
    if let Some(reason) = can_undo.reason_plain() {
        undo_btn = undo_btn.help(reason);
    }
    if can_undo.allowed {
        undo_btn = undo_btn.on_press({
            let id = attention_id.clone();
            let run_id = need.run_id().map(str::to_owned);
            move |s: &mut AppState| {
                s.start_need_action(NeedAction::Undo {
                    id: id.clone(),
                    revision: revision.clone(),
                    run_id: run_id.clone(),
                });
            }
        });
    }
    actions = actions.child(
        undo_btn
            .build(&theme.kit)
            .key(format!("{prefix}-undo-{key_id}")),
    );

    let dismissed_prefix = format!("{prefix}-dismissed");
    actions = actions.children(reading_actions(
        need,
        &dismissed_prefix,
        &key_id,
        status,
        theme,
    ));
    let mut body = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(4.0)
        .child(need_heading(
            need,
            title,
            &dismissed_prefix,
            &key_id,
            false,
            theme,
        ));
    if !detail_line.is_empty() {
        body = body.child(
            text(detail_line)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }
    if let Some(meta_el) = meta {
        body = body.child(meta_el);
    }

    row()
        .key(format!("{prefix}-card-d-{key_id}"))
        .w_full()
        .padding(14.0)
        .gap(12.0)
        .items_start()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            el().w(3.0)
                .h(36.0)
                .radius(2.0)
                .fill(theme.colors.overlay0)
                .a11y_hidden(),
        )
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(10.0)
                .child(body)
                .child(actions),
        )
}

fn need_accent_color(need: &NeedView, theme: &UsineTheme) -> rune::Color {
    if let Some(severity) = need.severity() {
        match severity.as_str() {
            "error" => return theme.colors.run_failed,
            "warning" => return theme.colors.warning,
            "information" | "info" => return theme.colors.sapphire,
            _ => {}
        }
    }
    match need.tag() {
        "RunFailureNeed"
        | "EffectFailureNeed"
        | "EffectExpansionFailureNeed"
        | "PollFailureNeed"
        | "BoardProjectionNeed"
        | "ConfigFileNeed"
        | "SourceFailureNeed" => theme.colors.run_failed,
        "ApprovalNeed" | "CycleBudgetNeed" | "PermissionRequestNeed" => theme.colors.needs_you,
        "BackgroundWaitNeed" => theme.colors.sapphire,
        _ => theme.colors.warning,
    }
}

fn resolve_need_copy(need: &NeedView, state: &AppState) -> (String, String) {
    match need.tag() {
        "ApprovalNeed" => {
            let title = if let Some(item) = need.item_link() {
                format!("#{} {}", item.number, item.title)
            } else {
                need.title()
            };
            (title, need.summary())
        }
        "CycleBudgetNeed" => {
            let title = need
                .item_label()
                .map(|lbl| format!("Cycle budget reached on {lbl}"))
                .unwrap_or_else(|| need.title());
            let detail = need.cycle_budget_counts().unwrap_or_else(|| need.summary());
            (title, detail)
        }
        "RunFailureNeed" => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(failure) = need.failure_view() {
                let harness_label = match &failure {
                    FailureView::ConfigurationFailure { harness, .. } => {
                        Some(harness_label_for(state, harness))
                    }
                    _ => None,
                };
                let msg = failure.display_message(harness_label);
                if !msg.trim().is_empty() {
                    parts.push(msg);
                }
            } else {
                let summary = need.summary();
                if !summary.is_empty() {
                    parts.push(summary);
                }
            }
            if let Some((fix_id, fix_state)) = need.fix_run() {
                let progress = match fix_state {
                    "Succeeded" => "finished the work",
                    "HandedOff" => "handed the work to another fix run",
                    "Failed" => "failed too",
                    _ => "continues the work",
                };
                parts.push(format!("fix run {} {progress}", short_prefix(fix_id, 8)));
            }
            if let Some(lbl_err) = need.label_change_failure() {
                parts.push(lbl_err.to_owned());
            }
            let effect_failures = need.run_effect_failures();
            if !effect_failures.is_empty() {
                let existing = parts.join(" ");
                for ef in &effect_failures {
                    let effect = ef.effect.trim();
                    let msg = ef.message.trim();
                    let formatted = if !effect.is_empty() && !msg.is_empty() {
                        format!("{effect}: {msg}")
                    } else if !msg.is_empty() {
                        msg.to_owned()
                    } else if !effect.is_empty() {
                        format!("{effect} failed")
                    } else {
                        continue;
                    };
                    let already_included = !msg.is_empty()
                        && existing.contains(msg)
                        && (effect.is_empty() || existing.contains(effect));
                    if !already_included {
                        parts.push(formatted);
                    }
                }
            }
            (need.title(), parts.join(" · "))
        }
        "UnresponsiveWorkerNeed" => {
            let mut parts = Vec::new();
            let count = need.affected_attempts().len();
            if count > 0 {
                let verb = if count == 1 {
                    "attempt is"
                } else {
                    "attempts are"
                };
                parts.push(format!("{count} {verb} still running"));
            }
            let detail = if parts.is_empty() {
                need.summary()
            } else {
                parts.join(" · ")
            };
            (need.title(), detail)
        }
        _ => (need.title(), need.summary()),
    }
}

fn need_meta_row(need: &NeedView, state: &AppState, theme: &UsineTheme) -> Option<El> {
    let repo = need.repository();
    let source = need.source().filter(|s| !s.trim().is_empty());
    let loop_label = if need.tag() == "CycleBudgetNeed" {
        need.blocked_loop().or_else(|| need.loop_name())
    } else {
        need.loop_name()
    };

    let target = need
        .str_field("target")
        .filter(|_| need.tag() == "PermissionRequestNeed");
    let since = state.need_time(need);
    if repo.is_none()
        && loop_label.is_none()
        && source.is_none()
        && target.is_none()
        && since.is_none()
    {
        return None;
    }

    let mut meta = row().gap(8.0).center_y().flex_wrap();
    if let Some(src) = source {
        meta = meta.child(
            text(src.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.sapphire),
        );
    }
    if let Some(lp) = loop_label {
        meta = meta.child(
            text(lp.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.mauve),
        );
    }
    if let Some(r) = repo {
        meta = meta.child(text(r).font(theme.mono_sm()).color(theme.colors.subtext0));
    }
    if let Some(target) = target {
        meta = meta.child(
            text(target.to_owned())
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }
    if let Some((label, timestamp)) = since {
        let clock = state.live_clocks.bind(
            format!("need-time-{}", need.attention_id()),
            timestamp,
            LiveClockKind::OverviewAgo,
            state.deterministic_now_ms,
        );
        if let Some(label) = label {
            meta = meta.child(
                text(label)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }
        meta = meta.child(
            text(LiveClockKind::OverviewAgo.placeholder())
                .font(theme.tabular_sm())
                .color(theme.colors.subtext0)
                .help(timestamp.to_owned())
                .live_text(&clock),
        );
    }
    Some(meta)
}

#[cfg(test)]
mod tests;
