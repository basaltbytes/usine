//! Scenes of the status bar: what the running runs have used so far.

use usine_rune_core::api::types::{CostSummaryView, UsageSummaryView};

use super::full::scene_overview_stats;
use super::sample_run_summary;
use crate::state::{AppState, Route};

/// The usage of `measured` runs, with the price of `priced` of them.
pub(super) fn usage(measured: u64, priced: u64, estimate: bool) -> UsageSummaryView {
    let (usd, tokens) = (3.42, 1_240_000);
    UsageSummaryView {
        measured,
        tokens,
        mean_tokens: Some(tokens / measured),
        pools: Vec::new(),
        cost: (priced > 0).then(|| CostSummaryView {
            usd,
            mean_usd: usd / priced as f64,
            estimate,
            priced,
        }),
    }
}

fn two_running(state: &mut AppState, usage: UsageSummaryView) {
    scene_overview_stats(state);
    state.route = Route::Overview;
    let mut second = state.desk.running[0].clone();
    second.run = sample_run_summary("run-151", "core/review", "Running");
    second.attempt.id = "att-151-1".to_owned();
    state.desk.running.truncate(1);
    state.desk.running.push(second);
    state.desk.usage = usage;
}

/// Both runs have a price, and one price is an estimate.
pub(super) fn priced(state: &mut AppState) {
    two_running(state, usage(2, 2, true));
}

pub(super) fn partial(state: &mut AppState) {
    two_running(state, usage(2, 1, false));
}

pub(super) fn tokens_only(state: &mut AppState) {
    two_running(state, usage(2, 0, false));
}

pub(super) fn hovered(state: &mut AppState) {
    priced(state);
    rune::scene_hover("status-usage");
}
