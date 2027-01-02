//! Worker formatting, preflight summary helpers, dynamic provider discovery, and shared badges.

use std::collections::HashSet;

use rune::{Cursor, El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use serde_json::Value;
use usine_rune_core::api::types::{
    Action, PreflightCheckView, ProvisioningPauseView, RemovedWorkerView, WorkerConfigurationView,
};
use usine_rune_core::commands::AppCommand;

use super::status::{Preflight, WorkerStatus};
use crate::commands::ids;
use crate::commands::page::{self, PageButton, Takes};
use crate::state::{AppState, day_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{INSPECTOR_PILL_MAX_W, Pill};
use crate::ui::markdown::sanitize_key_segment;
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

/// When `check` was made, or `None` when the server doesn't say.
pub(crate) fn check_checked_at(check: &PreflightCheckView) -> Option<&str> {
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
pub(crate) enum PreflightSummaryState {
    Passed,
    Degraded,
    Deferred,
    Failed,
    Unchecked,
}

pub(super) fn preflight_summary(
    worker: &WorkerConfigurationView,
) -> (PreflightSummaryState, Option<String>) {
    let harnesses = worker.harnesses.iter().map(|h| &h.check);
    summarize_checks(worker.prerequisites.iter().chain(harnesses))
}

/// The result that stands for all of a worker's checks, and when it was found.
pub(super) fn summarize_checks<'a>(
    checks: impl IntoIterator<Item = &'a PreflightCheckView>,
) -> (PreflightSummaryState, Option<String>) {
    let checks: Vec<_> = checks.into_iter().collect();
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
            PreflightCheckView::Unknown => PreflightSummaryState::Unchecked,
            _ => PreflightSummaryState::Passed,
        };
        return (state, check_checked_at(check).map(ToOwned::to_owned));
    }
    (PreflightSummaryState::Unchecked, None)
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

/// A row of **Removed workers**.
pub(super) struct RemovedWorker {
    pub(super) name: String,
    pub(super) running: u64,
    /// **Discard leftovers**, which the worker's entry in **Needs attention** supplies.
    pub(super) discard: Option<Action>,
}

/// The workers that still run attempts, then those that only an active or a dismissed entry of
/// **Needs attention** names. The Workers read leaves out a worker once its last attempt ends, and
/// its leftovers can be discarded only after that.
pub(super) fn removed_workers(state: &AppState) -> Vec<RemovedWorker> {
    let (_, draining) = workers_snapshot(state);
    let mut removed: Vec<_> = draining
        .iter()
        .map(|worker| RemovedWorker {
            name: worker.name.clone(),
            running: worker.running,
            discard: None,
        })
        .collect();
    for need in state.needs() {
        if need.tag() != "UnconfiguredWorkerNeed" {
            continue;
        }
        let Some(name) = need.worker_name() else {
            continue;
        };
        let running = need.running_attempts();
        let discard = need.actions().into_iter().find(|action| {
            matches!(action, Action::Operation { operation, .. }
                if operation == "usine.discard_leftovers")
        });
        if let Some(row) = removed.iter_mut().find(|row| row.name == name) {
            // The two reads arrive separately, so either can still count an attempt.
            row.running = row.running.max(running);
            row.discard = discard;
        } else {
            removed.push(RemovedWorker {
                name: name.to_owned(),
                running,
                discard,
            });
        }
    }
    removed
}

// ---------------------------------------------------------------------------
// Visual Building Blocks (Preflight Pill & Button)
// ---------------------------------------------------------------------------

/// A pill that fills in a detected provider when pressed.
pub(super) fn provider_suggestion(
    key: String,
    text: String,
    label: String,
    disabled: bool,
    on_press: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    let pill = Pill::choice(text, false, theme)
        .max_w(INSPECTOR_PILL_MAX_W)
        .build(theme)
        .key(key)
        .role("button")
        .label(label);
    if disabled {
        pill.opacity(0.5)
    } else {
        pill.cursor(Cursor::Pointer)
            .focusable(true)
            .on_press(on_press)
    }
}

pub(super) fn preflight_summary_pill(state: &AppState, worker: &str, theme: &UsineTheme) -> El {
    let preflight = Preflight::of(state, worker);
    let label = match preflight.result {
        PreflightSummaryState::Passed => "Passed",
        PreflightSummaryState::Degraded => "Degraded",
        PreflightSummaryState::Deferred => "Deferred",
        PreflightSummaryState::Failed => "Failed",
        PreflightSummaryState::Unchecked => "Not checked",
    };
    let tone = WorkerStatus::Preflight(preflight.result).tone(theme);
    let badge = status_pill(label, tone, theme);

    let mut wrap = row().gap(8.0).center_y().flex_wrap().child(badge);
    if let Some(ts) = preflight.checked_at {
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
    let running = Preflight::of(state, &worker.name).running;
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
    let command = ids::WORKER_PREFLIGHT.on(&worker.name);
    let takes = if running || disabled_reason.is_none() {
        let can = worker.can.as_ref().map(|c| &c.run_preflight);
        page::takes(command.clone(), &title, running, can)
    } else {
        Takes::No
    };
    let worker_name = worker.name.clone();
    let mut wrap = col().gap(4.0).items_start().child(
        Button::new(if running {
            "Running preflight…"
        } else {
            "Run preflight"
        })
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .page_action(command, title, takes, move |s: &mut AppState| {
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
                .color(theme.detail_ink),
        );
    }
    if let Some(err) = state.workers_ui.preflight_errors.get(&worker.name) {
        wrap = wrap.child(
            text(err.clone())
                .role("alert")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere(),
        );
    }
    wrap
}
