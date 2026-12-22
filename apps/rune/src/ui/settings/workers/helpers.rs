//! Worker formatting, preflight summary helpers, dynamic provider discovery, and shared badges.

use std::collections::HashSet;

use rune::{Color, El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use serde_json::Value;
use usine_rune_core::api::types::{
    PreflightCheckView, ProvisioningPauseView, RemovedWorkerView, WorkerConfigurationView,
    WorkerSlots,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, day_time_label};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::palette::page::{self, PageButton};
use crate::ui::settings::editor::status_pill;

pub(super) const BOAT_SIZES: &[&str] = &["small", "default", "large", "xlarge"];
pub(super) const CLOUDFLARE_INSTANCE_TYPES: &[&str] = &[
    "lite",
    "basic",
    "standard-1",
    "standard-2",
    "standard-3",
    "standard-4",
];

// ---------------------------------------------------------------------------
// Formatting, Capability & Dynamic Provider Helpers (zero hardcoded providers)
// ---------------------------------------------------------------------------

pub(super) fn worker_kind_label(kind: &str) -> &'static str {
    match kind {
        "local" => "Local",
        "ssh" => "SSH",
        "cloudflare" => "Cloudflare",
        "exe.dev" => "exe.dev",
        _ => "Worker",
    }
}

pub(super) fn provisioner_tag(prov: &Value) -> &str {
    prov.get("_tag")
        .and_then(Value::as_str)
        .or_else(|| prov.get("provider").and_then(Value::as_str))
        .unwrap_or("")
}

pub(super) fn prov_str<'a>(prov: &'a Value, camel: &str, snake: &str) -> Option<&'a str> {
    prov.get(camel)
        .and_then(Value::as_str)
        .or_else(|| prov.get(snake).and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
}

pub(super) fn prov_bool(prov: &Value, key: &str, default: bool) -> bool {
    prov.get(key).and_then(Value::as_bool).unwrap_or(default)
}

/// Human-readable location summary matching `apps/web/src/features/configuration/strings.ts::workerPlace`.
pub(crate) fn worker_location_summary(worker: &WorkerConfigurationView) -> String {
    match worker.kind.as_str() {
        "local" => "This machine".to_owned(),
        "exe.dev" => format!("exe.dev VM {}", worker.name),
        "cloudflare" => "Cloudflare sandbox per attempt".to_owned(),
        "ssh" => {
            let Some(prov) = worker.provisioner.as_ref() else {
                return worker
                    .destination
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "—".to_owned());
            };
            let tag = provisioner_tag(prov);
            let machine = match tag {
                "hetzner" => {
                    let st = prov_str(prov, "serverType", "server_type").unwrap_or("server");
                    let loc = prov_str(prov, "location", "location").unwrap_or("");
                    if loc.is_empty() {
                        format!("hetzner {st}")
                    } else {
                        format!("hetzner {st} in {loc}")
                    }
                }
                "boxd" => {
                    let mut parts = vec!["boxd"];
                    if let Some(sz) = prov_str(prov, "size", "size") {
                        parts.push(sz);
                    }
                    if let Some(reg) = prov_str(prov, "region", "region") {
                        parts.push(reg);
                    }
                    parts.join(" ")
                }
                "boat" => {
                    let sz = prov_str(prov, "size", "size").unwrap_or("default");
                    format!("boat {sz}")
                }
                other => other.to_owned(),
            };
            format!("{machine}, one machine per attempt")
        }
        other => other.to_owned(),
    }
}

pub(super) fn capability_label(cap: &str) -> &str {
    match cap {
        "machine" => "machine",
        "toolchain" => "toolchain",
        "memory" => "memory",
        "disk" => "disk space",
        "harness-login" => "harness login",
        "credentials" => "credentials",
        "gateway" => "gateway",
        "container" => "Docker",
        "provider" => "provider",
        other => other,
    }
}

pub(super) fn check_checked_at(check: &PreflightCheckView) -> Option<&str> {
    match check {
        PreflightCheckView::Passed { checked_at }
        | PreflightCheckView::Degraded { checked_at, .. }
        | PreflightCheckView::Deferred { checked_at, .. }
        | PreflightCheckView::Failed { checked_at, .. } => {
            (!checked_at.trim().is_empty()).then_some(checked_at.as_str())
        }
        PreflightCheckView::Unknown => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PreflightSummaryState {
    Passed,
    Degraded,
    Deferred,
    Failed,
    Unchecked,
}

fn preflight_summary(worker: &WorkerConfigurationView) -> (PreflightSummaryState, Option<String>) {
    let mut checks: Vec<&PreflightCheckView> = Vec::new();
    if let Some(prereq) = worker.prerequisites.as_ref() {
        checks.push(prereq);
    }
    for h in &worker.harnesses {
        checks.push(&h.check);
    }
    if checks.is_empty() {
        return (PreflightSummaryState::Unchecked, None);
    }

    let newest_of = |iter: &[&PreflightCheckView]| -> Option<String> {
        iter.iter()
            .filter_map(|c| check_checked_at(c))
            .max()
            .map(ToOwned::to_owned)
    };

    let failed: Vec<&PreflightCheckView> = checks
        .iter()
        .copied()
        .filter(|c| matches!(c, PreflightCheckView::Failed { .. }))
        .collect();
    if !failed.is_empty() {
        return (PreflightSummaryState::Failed, newest_of(&failed));
    }

    let degraded: Vec<&PreflightCheckView> = checks
        .iter()
        .copied()
        .filter(|c| matches!(c, PreflightCheckView::Degraded { .. }))
        .collect();
    if !degraded.is_empty() {
        return (PreflightSummaryState::Degraded, newest_of(&degraded));
    }

    let latest = checks.iter().copied().max_by(|a, b| {
        check_checked_at(a)
            .unwrap_or("")
            .cmp(check_checked_at(b).unwrap_or(""))
    });
    if let Some(check) = latest {
        let state = match check {
            PreflightCheckView::Deferred { .. } => PreflightSummaryState::Deferred,
            _ => PreflightSummaryState::Passed,
        };
        return (state, check_checked_at(check).map(ToOwned::to_owned));
    }
    (PreflightSummaryState::Unchecked, None)
}

/// The worker's state in a word or two, with its color.
pub(super) fn worker_status(
    worker: &WorkerConfigurationView,
    theme: &UsineTheme,
) -> (&'static str, Color) {
    let c = &theme.colors;
    if worker.paused {
        return ("Paused", c.warning);
    }
    if worker.slots.is_none() {
        return ("Waiting for GitHub setup", c.text_muted);
    }
    if worker.provisioning.as_ref().is_some_and(|p| p.blocked) {
        return ("Machine creation failed", c.run_failed);
    }
    if worker.preflight_running {
        return ("Running preflight", c.run_active);
    }
    match preflight_summary(worker).0 {
        PreflightSummaryState::Passed => ("Ready", c.run_succeeded),
        PreflightSummaryState::Degraded => ("Preflight degraded", c.warning),
        PreflightSummaryState::Deferred => ("Preflight deferred", c.info),
        PreflightSummaryState::Failed => ("Preflight failed", c.run_failed),
        PreflightSummaryState::Unchecked => ("Not checked", c.text_muted),
    }
}

pub(super) fn creation_failure_title(pause: &ProvisioningPauseView) -> String {
    if pause.reason == "check" {
        return "Preflight failed on the first machine of the day".to_owned();
    }
    let reason = match pause.reason.as_str() {
        "capacity" => "no capacity",
        "quota" => "quota reached",
        "refused" => "refused by the provider",
        "provider" => "provider error",
        "unreachable" => "unreachable",
        "timeout" => "SSH timeout",
        other => other,
    };
    format!("Machine creation failed: {reason}")
}

/// Discovers provider IDs and display labels dynamically from `state.providers` (`targets[].providers`).
pub(super) fn dynamic_api_key_providers(state: &AppState) -> Vec<(String, String)> {
    let Some(providers) = state.providers.as_ref() else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for target in &providers.targets {
        for entry in &target.providers {
            if entry.accepts.api_key && !entry.id.trim().is_empty() && seen.insert(entry.id.clone())
            {
                let label = if entry.label.trim().is_empty() {
                    entry.id.clone()
                } else {
                    entry.label.clone()
                };
                out.push((entry.id.clone(), label));
            }
        }
    }
    out
}

pub(super) fn dynamic_all_provider_ids(state: &AppState) -> Vec<(String, String)> {
    let Some(providers) = state.providers.as_ref() else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for target in &providers.targets {
        for entry in &target.providers {
            if !entry.id.trim().is_empty() && seen.insert(entry.id.clone()) {
                let label = if entry.label.trim().is_empty() {
                    entry.id.clone()
                } else {
                    entry.label.clone()
                };
                out.push((entry.id.clone(), label));
            }
        }
    }
    out
}

pub(super) fn workers_snapshot(
    state: &AppState,
) -> (&[WorkerConfigurationView], &[RemovedWorkerView]) {
    if let Some(data) = state.workers_ui.data.as_ref() {
        return (data.workers.as_slice(), data.removed_workers.as_slice());
    }
    if let Some(cfg) = state.configuration.as_ref() {
        return (cfg.workers.as_slice(), cfg.removed_workers.as_slice());
    }
    (&[], &[])
}

// ---------------------------------------------------------------------------
// Visual Building Blocks (Slots, Preflight Pill & Button)
// ---------------------------------------------------------------------------

pub(super) fn slot_cells_el(slots: &WorkerSlots, theme: &UsineTheme) -> El {
    let total = slots.capacity.max(slots.leased).min(24) as usize;
    let leased = slots.leased as usize;
    let mut cells = row().gap(2.0).center_y().shrink_by(0.0).a11y_hidden();
    for idx in 0..total {
        let filled = idx < leased;
        cells = cells.child(
            el().size(9.0, 9.0)
                .radius(crate::theme::RADIUS_XXS)
                .fill(if filled {
                    theme.colors.run_active
                } else {
                    Color::TRANSPARENT
                })
                .border(
                    1.0,
                    if filled {
                        tone_border(theme.colors.run_active)
                    } else {
                        theme.colors.border_strong
                    },
                ),
        );
    }
    cells
}

pub(super) fn preflight_summary_pill(worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let (state, checked_at) = preflight_summary(worker);
    let badge = match state {
        PreflightSummaryState::Passed => status_pill("Passed", theme.colors.run_succeeded, theme),
        PreflightSummaryState::Degraded => status_pill("Degraded", theme.colors.warning, theme),
        PreflightSummaryState::Deferred => status_pill("Deferred", theme.colors.info, theme),
        PreflightSummaryState::Failed => status_pill("Failed", theme.colors.run_failed, theme),
        PreflightSummaryState::Unchecked => {
            status_pill("Not checked", theme.colors.text_muted, theme)
        }
    };

    let mut wrap = row().gap(8.0).center_y().flex_wrap().child(badge);
    if let Some(ts) = checked_at {
        wrap = wrap.child(
            text(day_time_label(&ts))
                .font(theme.mono_sm())
                .color(theme.colors.text_muted),
        );
    }
    wrap
}

pub(super) fn run_preflight_button(
    state: &AppState,
    worker: &WorkerConfigurationView,
    key_prefix: &str,
    theme: &UsineTheme,
) -> El {
    let safe_name = sanitize_key_segment(&worker.name);
    let running = worker.preflight_running || state.workers_ui.preflighting.contains(&worker.name);
    let disabled_reason = if running {
        Some("Preflight running")
    } else if state.in_setup() || worker.slots.is_none() {
        Some("Available after GitHub setup")
    } else if worker.slots.as_ref().is_some_and(|s| s.leased > 0) {
        Some("Available after all attempts end")
    } else {
        None
    };

    let title = format!("Run preflight · {}", worker.name);
    let enabled = disabled_reason.is_none()
        && page::permitted(&title, worker.can.as_ref().map(|c| &c.run_preflight));
    let worker_name = worker.name.clone();
    let mut wrap = col().gap(4.0).items_end().child(
        Button::new(if running {
            "Running preflight…"
        } else {
            "Run preflight"
        })
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .page_action(title, enabled, move |s: &mut AppState| {
            s.workers_ui.preflighting.insert(worker_name.clone());
            s.workers_ui.preflight_errors.remove(&worker_name);
            s.send(AppCommand::RunWorkerPreflight {
                worker: worker_name.clone(),
            });
        })
        .build(&theme.kit)
        .key(format!("{key_prefix}-preflight-btn-{safe_name}")),
    );

    if let Some(reason) = disabled_reason {
        wrap = wrap.child(
            text(reason)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        );
    }
    if let Some(err) = state.workers_ui.preflight_errors.get(&worker.name) {
        wrap = wrap.child(
            text(err.clone())
                .role("alert")
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap(),
        );
    }
    wrap
}
