use super::{AppState, scene_instance_settings, scene_setup};
use serde_json::json;
use usine_rune_core::api::types::{ConversationStatusView, SetupStateView};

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
    }, None, false);
}

pub(super) fn access_problems(state: &mut AppState) {
    scene_setup(state);
    state.on_setup_loaded(SetupStateView {
        raw: json!({
            "_tag": "NeedsInstallation",
            "problems": [
                {
                    "problem": {"_tag": "AppOwnedByOtherAccount", "app": {"slug": "usine-bot"}},
                    "notice": {
                        "title": "The App belongs to another account",
                        "message": "Create an App that belongs to acme.",
                        "actions": [{"_tag":"Open", "label":"Review Apps", "url":"https://github.com/settings/apps"}]
                    }
                },
                {
                    "problem": {"_tag": "AppNotInstalled"},
                    "notice": {
                        "title": "App not installed",
                        "message": "Install the App on acme.",
                        "actions": [{"_tag":"Open", "label":"Install App", "url":"https://github.com/apps/usine-bot/installations/new"}]
                    }
                },
                {
                    "problem": {"_tag": "RepositoryNotFound", "repository": "acme/web"},
                    "notice": {
                        "title": "Repository unavailable",
                        "message": "Check the repository name and access to acme/web.",
                        "actions": [{"_tag":"Open", "label":"Open repository", "url":"https://github.com/acme/web"}]
                    }
                }
            ]
        }),
    }, None, true);
}

pub(super) fn workflows_withheld(state: &mut AppState) {
    scene_setup(state);
    state.setup = Some(SetupStateView {
        raw: json!({"_tag":"PersonalReady","login":"operator","source":"gh","workflows":"withheld"}),
    });
}

pub(super) fn supervisor(state: &mut AppState, reason: Option<&str>) {
    scene_instance_settings(state);
    scene_setup(state);
    state.setup = Some(SetupStateView {
        raw: json!({"_tag":"Ready","problems":[]}),
    });
    state.conversation_status = Some(ConversationStatusView {
        state: if reason.is_some() {
            "setup-required"
        } else {
            "ready"
        }
        .into(),
        reason: reason.map(str::to_owned),
        placement: None,
        tools: None,
        refusal: None,
    });
}
