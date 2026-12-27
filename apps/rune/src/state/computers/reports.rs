//! The two reports of the agents on this computer: the instance's, and the one of the check here.

use usine_rune_core::api::types::{ComputerView, HarnessReport};
use usine_rune_core::conversations::computers::runnable_agents;

use crate::state::AppState;

/// Returns `listed`, this computer as the instance knows it, with the agents of `own` that can run
/// by the check here. It's for the time while the app has the instance get that result: any later
/// report of the instance is newer.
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

impl AppState {
    /// Takes the instance's new report of a computer that it lists.
    pub(crate) fn on_computer_checked(&mut self, checked: ComputerView) {
        self.computers.follow_name(|computers| {
            let mut listed = computers.listed.iter_mut();
            if let Some(known) = listed.find(|known| known.id == checked.id) {
                *known = checked;
            }
        });
    }
}
