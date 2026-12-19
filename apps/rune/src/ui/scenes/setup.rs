use super::{AppState, scene_setup};
use serde_json::json;
use usine_rune_core::api::types::SetupStateView;

pub(super) fn owners(state: &mut AppState, accounts: &[(&str, &str)], repositories: &[&str]) {
    scene_setup(state);
    let owners: Vec<_> = accounts
        .iter()
        .map(|(login, kind)| json!({"login": login, "type": kind}))
        .collect();
    state.on_setup_loaded(SetupStateView {
        raw: json!({
            "_tag": "NoApp", "owners": owners, "repositories": repositories,
            "personal": { "_tag": "PersonalUnavailable", "message": "Sign in to GitHub with gh auth login." }
        }),
    }, None);
}
