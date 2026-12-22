use super::inline_pill;
use crate::state::{AppState, full_time_label, relative_time};
use crate::theme::UsineTheme;
use crate::ui::settings::workers::{Preflight, PreflightSummaryState, WorkerStatus};
use rune::{El, el, row, text};
use usine_rune_core::api::types::{PreflightCheckView, ProvisioningPauseView, WorkerDeskView};

fn preflight_badge(state: &AppState, worker: &WorkerDeskView, theme: &UsineTheme) -> El {
    let preflight = Preflight::of(state, &worker.name);
    let status = preflight.status();
    let checked_at = preflight.checked_at.as_deref();
    match status {
        WorkerStatus::Preflight(PreflightSummaryState::Passed) => {
            let label = checked_at.map_or_else(
                || "Preflight passed".to_owned(),
                |at| format!("Preflight passed {}", relative_time(at)),
            );
            text(label)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .help(checked_at.map(full_time_label).unwrap_or_default())
        }
        WorkerStatus::Preflight(PreflightSummaryState::Unchecked) => text(status.label())
            .font(theme.kit.ty.small)
            .color(status.tone(theme)),
        _ => {
            let finding = worker.preflight.as_ref();
            let tip = finding
                .filter(|_| !preflight.running)
                .and_then(|check| finding_line(check, preflight.result))
                .or_else(|| checked_at.map(full_time_label));
            inline_pill(&status.label(), status.tone(theme), tip, theme)
        }
    }
}

/// What `check` found, if it is the one behind `result`.
fn finding_line(check: &PreflightCheckView, result: PreflightSummaryState) -> Option<String> {
    let (capability, message) = match (check, result) {
        (
            PreflightCheckView::Failed {
                capability,
                message,
                ..
            },
            PreflightSummaryState::Failed,
        ) => (capability.as_deref(), message),
        (PreflightCheckView::Degraded { message, .. }, PreflightSummaryState::Degraded)
        | (PreflightCheckView::Deferred { message, .. }, PreflightSummaryState::Deferred) => {
            (None, message)
        }
        _ => return None,
    };
    match (capability, message.is_empty()) {
        (Some(cap), false) => Some(format!("{cap}: {message}")),
        (Some(cap), true) => Some(format!("Failed capability: {cap}")),
        (None, false) => Some(message.clone()),
        (None, true) => None,
    }
}

fn provisioning_reason_phrase(reason: &str) -> &str {
    match reason {
        "check" => "preflight failed",
        "capacity" => "no capacity",
        "quota" => "quota reached",
        "refused" => "refused by provider",
        "provider" => "provider error",
        "unreachable" => "unreachable",
        "timeout" => "SSH timeout",
        other => other,
    }
}

fn provisioning_notice(pause: &ProvisioningPauseView, theme: &UsineTheme) -> El {
    let reason = provisioning_reason_phrase(&pause.reason);
    let label = format!("Provisioning paused: {reason}");
    let mut tip_parts = Vec::new();
    if !pause.message.is_empty() {
        tip_parts.push(pause.message.clone());
    }
    if pause.failures > 0 {
        tip_parts.push(format!("{} consecutive failures", pause.failures));
    }
    if !pause.retry_at.is_empty() {
        tip_parts.push(format!("Next try {}", full_time_label(&pause.retry_at)));
    }
    let tip = (!tip_parts.is_empty()).then(|| tip_parts.join(" · "));
    let tone = if pause.blocked {
        theme.colors.run_failed
    } else {
        theme.colors.warning
    };
    inline_pill(&label, tone, tip, theme)
}

/// Sleek horizontal workers footer strip — read-only, strictly omitting links to `/workers` or `/settings`.
pub(super) fn workers_line(state: &AppState, theme: &UsineTheme) -> El {
    let mut footer = row()
        .key("overview-workers-line")
        .w_full()
        .pt(12.0)
        .gap(20.0)
        .center_y()
        .flex_wrap()
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Workers")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        );

    for worker in &state.desk.workers {
        let status = WorkerStatus::of(state, &worker.name);
        let slots = if worker.slots.capacity > 0 {
            format!("{}/{}", worker.slots.leased, worker.slots.capacity)
        } else {
            format!("{} running", worker.slots.leased)
        };

        let mut item = row()
            .key(format!("workers-line-{}", worker.name))
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(
                el().size(6.5, 6.5)
                    .radius(999.0)
                    .fill(status.tone(theme))
                    .a11y_hidden(),
            )
            .child(
                text(worker.name.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
            )
            .child(
                text(slots)
                    .font(theme.mono_sm())
                    .color(theme.colors.text_muted),
            );

        if worker.paused {
            item = item.child(inline_pill(
                &status.label(),
                status.tone(theme),
                None,
                theme,
            ));
        }
        if let Some(uw) = &worker.upgrade_wait {
            let wait = WorkerStatus::AwaitingUpgrade(uw);
            item = item.child(inline_pill(&wait.label(), wait.tone(theme), None, theme));
        }
        item = item.child(preflight_badge(state, worker, theme));
        if let Some(prov) = &worker.provisioning {
            item = item.child(provisioning_notice(prov, theme));
        }
        footer = footer.child(item);
    }

    footer
}
