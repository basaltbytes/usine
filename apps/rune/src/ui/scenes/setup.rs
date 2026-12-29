use super::{AppState, scene_instance_settings, scene_setup};
use serde_json::json;
use usine_rune_core::api::types::{ConversationStatusView, SetupStateView};

fn owners(state: &mut AppState, accounts: &[(&str, &str)], repositories: &[&str]) {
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
    }, None, Some(false));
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
    }, None, Some(false));
}

pub(super) fn workflows_withheld(state: &mut AppState) {
    scene_setup(state);
    state.setup = Some(SetupStateView {
        raw: json!({"_tag":"PersonalReady","login":"operator","source":"gh","workflows":"withheld"}),
    });
}

/// The configuration sets the personal login, and its token doesn't work.
pub(super) fn personal_unavailable(state: &mut AppState) {
    scene_setup(state);
    state.setup = Some(SetupStateView {
        raw: json!({"_tag":"PersonalUnavailable","message":"GitHub refused the token from gh. Run gh auth login to sign in again."}),
    });
}

fn supervisor(state: &mut AppState, reason: Option<&str>) {
    scene_instance_settings(state);
    let settings = std::mem::take(&mut state.entity_editor);
    scene_setup(state);
    state.entity_editor = settings;
    state.setup = Some(SetupStateView {
        raw: json!({"_tag":"Ready","problems":[]}),
    });
    state.setup_runtime_running = Some(true);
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

pub(super) fn supervisor_ready(s: &mut AppState) {
    supervisor(s, None);
}

pub(super) fn supervisor_not_ready(s: &mut AppState) {
    supervisor(
        s,
        Some("Sign in to the model provider on the local worker."),
    );
}

pub(super) fn no_owner(s: &mut AppState) {
    owners(s, &[], &[]);
}

pub(super) fn organization(s: &mut AppState) {
    owners(
        s,
        &[("Humans-Connexion", "Organization")],
        &["humans-connexion/OSports_Odoo", "Humans-Connexion/web"],
    );
}

pub(super) fn user(s: &mut AppState) {
    owners(s, &[("andril-huco", "User")], &["andril-huco/odoo"]);
}

pub(super) fn unknown_owner(s: &mut AppState) {
    owners(s, &[("acme", "Unknown")], &["acme/app"]);
}

pub(super) fn missing_owner(s: &mut AppState) {
    owners(s, &[("YOUR_ORG", "Missing")], &["YOUR_ORG/YOUR_REPO"]);
}

pub(super) fn several_owners(s: &mut AppState) {
    owners(
        s,
        &[
            ("Humans-Connexion", "Organization"),
            ("andril-huco", "User"),
        ],
        &["Humans-Connexion/OSports_Odoo", "andril-huco/odoo"],
    );
}
