use super::inline_pill;
use crate::state::{full_time_label, relative_time};
use crate::theme::UsineTheme;
use rune::{El, el, row, text};
use usine_rune_core::api::types::{PreflightCheckView, ProvisioningPauseView, WorkerDeskView};

fn worker_status_color(worker: &WorkerDeskView, theme: &UsineTheme) -> rune::Color {
    if matches!(worker.preflight, Some(PreflightCheckView::Failed { .. }))
        || worker.provisioning.as_ref().is_some_and(|p| p.blocked)
    {
        return theme.colors.run_failed;
    }
    if worker.paused
        || worker.upgrade_wait.is_some()
        || matches!(
            worker.preflight,
            Some(PreflightCheckView::Degraded { .. } | PreflightCheckView::Deferred { .. })
        )
        || worker.provisioning.is_some()
    {
        return theme.colors.run_waiting;
    }
    theme.colors.run_succeeded
}

fn preflight_badge(preflight: Option<&PreflightCheckView>, theme: &UsineTheme) -> El {
    match preflight {
        None => text("No preflight yet")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_faint),
        Some(PreflightCheckView::Passed { checked_at }) => {
            let label = if checked_at.is_empty() {
                "Preflight passed".to_owned()
            } else {
                format!("Preflight passed {}", relative_time(checked_at))
            };
            text(label)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .help(full_time_label(checked_at))
        }
        Some(PreflightCheckView::Degraded {
            checked_at,
            message,
        }) => {
            let tip = if message.is_empty() {
                full_time_label(checked_at)
            } else {
                message.clone()
            };
            inline_pill("Preflight degraded", theme.colors.warning, Some(tip), theme)
        }
        Some(PreflightCheckView::Deferred {
            checked_at,
            message,
        }) => {
            let tip = if message.is_empty() {
                full_time_label(checked_at)
            } else {
                message.clone()
            };
            inline_pill(
                "Preflight deferred",
                theme.colors.run_waiting,
                Some(tip),
                theme,
            )
        }
        Some(PreflightCheckView::Failed {
            checked_at,
            capability,
            message,
        }) => {
            let tip = match (capability.as_deref(), message.is_empty()) {
                (Some(cap), false) => format!("{cap}: {message}"),
                (Some(cap), true) => format!("Failed capability: {cap}"),
                (None, false) => message.clone(),
                (None, true) => full_time_label(checked_at),
            };
            inline_pill(
                "Preflight failed",
                theme.colors.run_failed,
                Some(tip),
                theme,
            )
        }
        Some(PreflightCheckView::Unknown) => text("Preflight unknown")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_faint),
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
pub(super) fn workers_line(workers: &[WorkerDeskView], theme: &UsineTheme) -> El {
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

    for worker in workers {
        let dot_tone = worker_status_color(worker, theme);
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
                    .fill(dot_tone)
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
            item = item.child(inline_pill("Paused", theme.colors.run_waiting, None, theme));
        }
        if let Some(uw) = &worker.upgrade_wait {
            item = item.child(inline_pill(
                &format!("Upgrade → {}", uw.target),
                theme.colors.run_waiting,
                None,
                theme,
            ));
        }
        item = item.child(preflight_badge(worker.preflight.as_ref(), theme));
        if let Some(prov) = &worker.provisioning {
            item = item.child(provisioning_notice(prov, theme));
        }
        footer = footer.child(item);
    }

    footer
}
