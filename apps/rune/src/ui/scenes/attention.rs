use super::*;
use crate::state::NeedAction;

pub(super) fn approving(state: &mut AppState) {
    scene_overview(state);
    state
        .pending_needs
        .push(NeedAction::Approve("run-142".into()));
}

pub(super) fn cancelling(state: &mut AppState) {
    scene_overview(state);
    state
        .pending_needs
        .push(NeedAction::Cancel("run-142".into()));
}

pub(super) fn retrying(state: &mut AppState) {
    scene_overview(state);
    state
        .pending_needs
        .push(NeedAction::Retry("run-135".into()));
}

pub(super) fn resetting(state: &mut AppState) {
    scene_overview(state);
    state
        .pending_needs
        .push(NeedAction::Reset("ask-budget-9".into()));
}

pub(super) fn dismissing(state: &mut AppState) {
    scene_overview(state);
    if let Some(need) = state
        .overview
        .as_ref()
        .and_then(|overview| overview.needs_you().first())
    {
        state.pending_needs.push(NeedAction::Dismiss {
            id: need.attention_id(),
            revision: need.attention_revision(),
        });
    }
}

pub(super) fn undoing(state: &mut AppState) {
    scene_overview(state);
    if let Some(overview) = state.overview.as_mut()
        && let Some(need) = overview.needs_you().first().cloned()
    {
        state.pending_needs.push(NeedAction::Undo {
            id: need.attention_id(),
            revision: need.attention_revision(),
        });
        overview.set_attention(Vec::new(), vec![need]);
        state.dismissed_expanded = true;
    }
}
