//! Needs-attention section for Overview and shared need row renderer reused by
//! `NotificationTray`. Mode-aware: hides Worker / Settings links in essential mode and unlocks
//! them in full mode (`web_pages == "all"`).

mod actions;
mod details;
mod progress;

pub(crate) use actions::{asks_to_cancel_run_of, asks_to_confirm};
pub(super) use details::mount_details;
use details::{details_button, need_heading};
use progress::pull_request_progress;

use actions::{build_active_need_actions, open_run_button};
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{ItemRef, NeedView, OperatorView};

use crate::commands::ids;
use crate::commands::page::{self, PageButton};
use crate::state::{AppState, NeedAction, need_key};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, panel_card, section_heading};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::short_loop_name;

/// The space beside the content of the header, the entries, and the footer of `NotificationTray`.
pub(super) const TRAY_PAD_X: f32 = 16.0;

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
        .gap(12.0)
        .child(section_heading(
            "Needs attention",
            Some(needs.len()),
            dismissed_toggle,
            theme,
        ));

    if needs.is_empty() {
        section = section.child(empty_state(
            &icons::CHECK,
            "Nothing needs attention",
            "",
            None,
            theme,
        ));
    } else {
        section = section.child(need_groups(state, needs, false, theme));
    }

    if DismissedList::Overview.expanded(state) && !dismissed.is_empty() {
        let mut dismissed_col = col().key("dismissed-needs-list").w_full().gap(8.0).pt(4.0);
        for need in dismissed {
            dismissed_col =
                dismissed_col.child(render_dismissed_card(need, state, "need", false, theme));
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
                    .color(theme.ink(theme.colors.needs_you)),
            )
            .child(
                text(entries.len().to_string())
                    .font(theme.tabular_sm())
                    .color(theme.ink(theme.colors.needs_you)),
            );
        let mut group = col()
            .key(format!("{prefix}-group-{tag}"))
            .w_full()
            .gap(gap)
            .child(if compact {
                heading.px(TRAY_PAD_X).pt(8.0).pb(4.0)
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

/// The item of a plugin's stream that an entry shows. A failure shows none, as it shows no item on
/// GitHub: only the lists of running work name it.
fn shown_source(need: &NeedView) -> Option<ItemRef> {
    need.item_source().filter(|_| need.tag() == "ApprovalNeed")
}

/// Names an entry in the title of its commands. The item comes first, because two entries of one
/// loop can have the same notice title.
fn command_subject(need: &NeedView) -> String {
    let title = need.title();
    match (need.item_link(), shown_source(need)) {
        (Some(item), _) => format!("#{} {} · {title}", item.number, item.title),
        (None, Some(item)) => format!("{} · {title}", item.label),
        (None, None) => title,
    }
}

/// Renders one active attention item, either as a full Overview card (`compact == false`) or a
/// dense `NotificationTray` list row (`compact == true`).
pub fn render_need_row(need: &NeedView, state: &AppState, compact: bool, theme: &UsineTheme) -> El {
    let prefix = if compact { "tray-need" } else { "need" };
    let need_id = need_key(need);
    let detail_line = need.summary();
    let meta = need_meta_row(need, state, theme);
    let actions = build_active_need_actions(need, state, prefix, compact, theme);

    let mut body = col()
        .w_full()
        .gap(if compact { 3.0 } else { 4.0 })
        .child(need_heading(need, prefix, &need_id, compact, theme));

    if !detail_line.is_empty() {
        body = body.child(
            text(detail_line)
                .font(if compact {
                    theme.kit.ty.small
                } else {
                    theme.kit.ty.ui
                })
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }
    let progress_key = format!("{prefix}-{need_id}");
    body = body.children(pull_request_progress(need, &progress_key, theme));
    if let Some(meta_el) = meta {
        body = body.child(meta_el);
    }

    if compact {
        col()
            .key(format!("{prefix}-row-{need_id}"))
            .w_full()
            .px(TRAY_PAD_X)
            .py(8.0)
            .gap(8.0)
            .hover(theme.colors.hover_subtle)
            .child(body)
            .child(actions)
    } else {
        panel_card(col(), theme)
            .key(format!("need-card-a-{need_id}"))
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .child(body)
            .child(actions)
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
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let key_id = need_key(need);
    let attention_id = need.attention_id();
    let revision = need.attention_revision();
    let can_undo = need.can_undo_dismiss();
    let status = state.need_status(need);
    let detail_line = need.summary();
    let meta = need_meta_row(need, state, theme);

    let mut actions = row().gap(6.0).center_y().flex_wrap();
    if let Some(run_id) = need.run_id() {
        actions = actions.child(
            open_run_button(
                Button::new("Open run"),
                run_id,
                status.busy(),
                compact,
                theme,
            )
            .key(format!("{prefix}-dismissed-open-run-{key_id}")),
        );
    }
    let undo = ids::NEED_UNDO_DISMISS.on(&key_id);
    let undo_title = format!("Undo · {}", command_subject(need));
    let takes = page::takes(undo.clone(), &undo_title, status.busy(), Some(&can_undo));
    let undo_run = need.run_id().map(str::to_owned);
    let mut undo_btn = Button::new(status.pending().map_or("Undo", NeedAction::label))
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .page_action(undo, undo_title, takes, move |s| {
            s.start_need_action(NeedAction::Undo {
                id: attention_id.clone(),
                revision: revision.clone(),
                run_id: undo_run.clone(),
            });
        });
    if let Some(reason) = can_undo.reason_plain() {
        undo_btn = undo_btn.help(reason);
    }
    actions = actions.child(
        undo_btn
            .build(&theme.kit)
            .key(format!("{prefix}-undo-{key_id}")),
    );

    let dismissed_prefix = format!("{prefix}-dismissed");
    actions = actions.child(details_button(
        need,
        &dismissed_prefix,
        &key_id,
        status,
        theme,
    ));
    let mut body =
        col()
            .w_full()
            .gap(4.0)
            .child(need_heading(need, &dismissed_prefix, &key_id, false, theme));
    if !detail_line.is_empty() {
        body = body.child(
            text(detail_line)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }
    let progress_key = format!("{dismissed_prefix}-{key_id}");
    body = body.children(pull_request_progress(need, &progress_key, theme));
    if let Some(meta_el) = meta {
        body = body.child(meta_el);
    }

    panel_card(col(), theme)
        .key(format!("{prefix}-card-d-{key_id}"))
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .child(body)
        .child(actions)
}

fn need_accent_color(need: &NeedView, theme: &UsineTheme) -> rune::Color {
    if let Some(severity) = need.severity() {
        match severity.as_str() {
            "error" => return theme.colors.run_failed,
            "warning" => return theme.colors.warning,
            "information" | "info" => return theme.colors.info,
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
        "BackgroundWaitNeed" => theme.colors.info,
        _ => theme.colors.warning,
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
                .color(theme.ink(theme.colors.info)),
        );
    }
    if let Some(lp) = loop_label {
        meta = meta.child(
            text(lp.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.accent)),
        );
    }
    if let Some(r) = repo {
        meta = meta.child(text(r).font(theme.mono_sm()).color(theme.colors.text_muted));
    }
    if let Some(target) = target {
        meta = meta.child(
            text(target.to_owned())
                .font(theme.mono_sm())
                .color(theme.colors.text_muted),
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
                    .color(theme.colors.text_muted),
            );
        }
        meta = meta.child(
            clock
                .el()
                .font(theme.tabular_sm())
                .color(theme.colors.text_muted)
                .help(timestamp.to_owned()),
        );
    }
    Some(meta)
}

#[cfg(test)]
mod tests;
