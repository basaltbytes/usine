//! What a worker's state is called and its color, wherever the worker shows.

use rune::Color;
use usine_rune_core::api::types::{
    PreflightCheckView, ProvisioningPauseView, WorkerConfigurationView, WorkerDeskView,
};

use super::helpers::{PreflightSummaryState, preflight_summary};
use crate::theme::UsineTheme;

/// The facts that decide a worker's status, from its configuration or from the desk.
pub(crate) struct WorkerStatus {
    paused: bool,
    awaits_setup: bool,
    creation_blocked: bool,
    preflight_running: bool,
    preflight: PreflightSummaryState,
}

impl WorkerStatus {
    pub(crate) fn label(&self, theme: &UsineTheme) -> (&'static str, Color) {
        let c = &theme.colors;
        if self.paused {
            return ("Paused", c.warning);
        }
        if self.awaits_setup {
            return ("Waiting for GitHub setup", c.text_muted);
        }
        if self.creation_blocked {
            return ("Machine creation failed", c.run_failed);
        }
        if self.preflight_running {
            return ("Running preflight", c.run_active);
        }
        match self.preflight {
            PreflightSummaryState::Passed => ("Ready", c.run_succeeded),
            PreflightSummaryState::Degraded => ("Preflight degraded", c.warning),
            PreflightSummaryState::Deferred => ("Preflight deferred", c.info),
            PreflightSummaryState::Failed => ("Preflight failed", c.run_failed),
            PreflightSummaryState::Unchecked => ("Not checked", c.text_muted),
        }
    }
}

/// A pause that has ended does not stop the next machine, so it is not a failure.
fn blocks_creation(pause: Option<&ProvisioningPauseView>) -> bool {
    pause.is_some_and(|pause| pause.blocked)
}

impl From<&WorkerConfigurationView> for WorkerStatus {
    fn from(worker: &WorkerConfigurationView) -> Self {
        Self {
            paused: worker.paused,
            awaits_setup: worker.slots.is_none(),
            creation_blocked: blocks_creation(worker.provisioning.as_ref()),
            preflight_running: worker.preflight_running,
            preflight: preflight_summary(worker).0,
        }
    }
}

impl From<&WorkerDeskView> for WorkerStatus {
    fn from(worker: &WorkerDeskView) -> Self {
        Self {
            paused: worker.paused,
            awaits_setup: false,
            creation_blocked: blocks_creation(worker.provisioning.as_ref()),
            preflight_running: false,
            preflight: match worker.preflight {
                Some(PreflightCheckView::Passed { .. }) => PreflightSummaryState::Passed,
                Some(PreflightCheckView::Degraded { .. }) => PreflightSummaryState::Degraded,
                Some(PreflightCheckView::Deferred { .. }) => PreflightSummaryState::Deferred,
                Some(PreflightCheckView::Failed { .. }) => PreflightSummaryState::Failed,
                Some(PreflightCheckView::Unknown) | None => PreflightSummaryState::Unchecked,
            },
        }
    }
}
