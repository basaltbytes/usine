//! The two reports of the agents on this computer: the instance's, and the one of the check here.

use usine_rune_core::api::types::{ComputerView, HarnessReport};
use usine_rune_core::conversations::computers::runnable_agents;

/// Returns `listed`, this computer as the instance knows it, with the agents of `own` that can run
/// by the check here. It's for the time until the app read the instance's own report of that result:
/// after that, the instance's is newer.
pub(super) fn with_own_agents(mut listed: ComputerView, own: &[HarnessReport]) -> ComputerView {
    for report in runnable_agents(own) {
        let mut known = listed.harnesses.iter_mut();
        match known.find(|known| known.harness == report.harness) {
            Some(known) if known.available => {}
            Some(known) => known.clone_from(report),
            None => listed.harnesses.push(report.clone()),
        }
    }
    if !listed.available
        && let Some(agent) = runnable_agents(&listed.harnesses).next()
    {
        listed.available = true;
        listed.line.clone_from(&agent.line);
    }
    listed
}
