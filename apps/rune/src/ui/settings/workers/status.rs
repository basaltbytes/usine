//! What a worker's state is called and its color, wherever the worker shows.

use std::borrow::Cow;

use rune::Color;
use usine_rune_core::api::types::{UpgradeWaitView, WorkerConfigurationView};

use super::helpers::{PreflightSummaryState, preflight_summary, summarize_checks};
use crate::state::{AppState, Route};
use crate::theme::UsineTheme;
use crate::ui::run::parts::upgrade_wait_line;

/// The one thing to say about a worker: what keeps it from taking attempts, or else its preflight.
pub(crate) enum WorkerStatus<'a> {
    Paused,
    AwaitingSetup,
    /// The last machine could not be created, and the worker does not try another yet.
    CreationBlocked,
    AwaitingUpgrade(&'a UpgradeWaitView),
    PreflightRunning,
    Preflight(PreflightSummaryState),
}

impl<'a> WorkerStatus<'a> {
    pub(crate) fn of(state: &'a AppState, name: &str) -> Self {
        let live = state.desk.workers.iter().find(|w| w.name == name);
        let configured = configuration_of(state, name);
        // The desk is always live. The configuration refreshes only on the pages that show it.
        if live.map_or_else(|| configured.is_some_and(|w| w.paused), |w| w.paused) {
            return Self::Paused;
        }
        if configured.is_some_and(|w| w.slots.is_none()) {
            return Self::AwaitingSetup;
        }
        // A pause that has ended does not stop the next machine, so it is not a failure.
        let pause = live.map_or_else(
            || configured.and_then(|w| w.provisioning.as_ref()),
            |w| w.provisioning.as_ref(),
        );
        if pause.is_some_and(|pause| pause.blocked) {
            return Self::CreationBlocked;
        }
        let preflight = Preflight::of(state, name).status();
        let upgrade = live.and_then(|w| w.upgrade_wait.as_ref());
        match (upgrade, preflight) {
            // The upgrade ends its own wait, but someone has to repair a failed worker.
            (Some(_), failed @ Self::Preflight(PreflightSummaryState::Failed)) => failed,
            (None, preflight) => preflight,
            (Some(wait), _) => Self::AwaitingUpgrade(wait),
        }
    }

    pub(crate) fn label(&self) -> Cow<'static, str> {
        match self {
            Self::Paused => "Paused",
            Self::AwaitingSetup => "Waiting for GitHub setup",
            Self::CreationBlocked => "Machine creation failed",
            Self::AwaitingUpgrade(wait) => return upgrade_wait_line(wait).into(),
            Self::PreflightRunning => "Running preflight",
            Self::Preflight(PreflightSummaryState::Passed) => "Ready",
            Self::Preflight(PreflightSummaryState::Degraded) => "Preflight degraded",
            Self::Preflight(PreflightSummaryState::Deferred) => "Preflight deferred",
            Self::Preflight(PreflightSummaryState::Failed) => "Preflight failed",
            Self::Preflight(PreflightSummaryState::Unchecked) => "Not checked",
        }
        .into()
    }

    pub(crate) fn tone(&self, theme: &UsineTheme) -> Color {
        let c = &theme.colors;
        match self {
            Self::Paused | Self::Preflight(PreflightSummaryState::Degraded) => c.warning,
            Self::AwaitingSetup | Self::Preflight(PreflightSummaryState::Unchecked) => c.text_muted,
            Self::CreationBlocked | Self::Preflight(PreflightSummaryState::Failed) => c.run_failed,
            Self::AwaitingUpgrade(_) => c.run_waiting,
            Self::PreflightRunning => c.run_active,
            Self::Preflight(PreflightSummaryState::Passed) => c.run_succeeded,
            Self::Preflight(PreflightSummaryState::Deferred) => c.info,
        }
    }
}

fn shows_workers(state: &AppState) -> bool {
    matches!(state.route, Route::Workers | Route::WorkerDetail { .. })
}

/// The worker pages keep their own copy of the configuration. It refreshes only while one of them
/// is open.
fn configuration_of<'a>(state: &'a AppState, name: &str) -> Option<&'a WorkerConfigurationView> {
    let page = || state.workers_ui.data.as_ref().map(|data| &data.workers);
    let shared = || state.configuration.as_ref().map(|config| &config.workers);
    let workers = if shows_workers(state) {
        page().or_else(shared)
    } else {
        shared().or_else(page)
    };
    workers?.iter().find(|w| w.name == name)
}

/// A worker's preflight, from the desk. A worker page reads the configuration too, and shows the
/// newer check.
pub(crate) struct Preflight {
    pub(crate) running: bool,
    pub(crate) result: PreflightSummaryState,
    pub(crate) checked_at: Option<String>,
}

impl Preflight {
    pub(crate) fn of(state: &AppState, name: &str) -> Self {
        let live = state.desk.workers.iter().find(|w| w.name == name);
        let (live_result, live_checked) =
            summarize_checks(live.iter().filter_map(|w| w.preflight.as_ref()));
        let (result, checked, running) = configuration_of(state, name).map_or_else(
            || (PreflightSummaryState::Unchecked, None, false),
            |worker| {
                let (result, checked) = preflight_summary(worker);
                (result, checked, worker.preflight_running)
            },
        );
        let newer = live_checked > checked;
        let running = state.workers_ui.preflighting.contains(name) || (running && !newer);
        // The newer check isn't always the current one: a machine that starts clears the failure
        // of the machine before it, which restores an older check.
        let (result, checked_at) = if newer || (live.is_some() && !shows_workers(state)) {
            (live_result, live_checked)
        } else {
            (result, checked)
        };
        Self {
            running,
            result,
            checked_at,
        }
    }

    pub(crate) fn status(&self) -> WorkerStatus<'static> {
        if self.running {
            WorkerStatus::PreflightRunning
        } else {
            WorkerStatus::Preflight(self.result)
        }
    }
}
