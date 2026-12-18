use super::seed_full_mode_base;
use crate::state::{AppState, Route};
use serde_json::json;
use usine_rune_core::api::types::{
    Can, Message, PluginCan, PluginFactoryEventView, PluginManifestView, PluginOperationView,
    PluginPreflightFindingView, PluginPreflightView, PluginSecretView, PluginStreamView,
    PluginUseView, PluginView, PluginsView,
};

/// 13. Instance Plugins showing trust callout, bundled + external + failed plugins, capabilities, secrets status, and preflight findings.
pub(crate) fn scene_plugins(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Plugins;
    state.plugins = Some(PluginsView {
        trust: Message {
            code: "plugins.trust".to_owned(),
            data: json!({}),
            message: "Plugins run inside the server process with the instance's credentials and permissions. Only load packages you trust.".to_owned(),
        },
        agent_operations: Message {
            code: "plugins.agent_operations".to_owned(),
            data: json!({}),
            message: "Agents can call a plugin operation only when their token explicitly lists it and holds the operation's permission.".to_owned(),
        },
        plugins: vec![
            PluginView {
                name: "source-sync".to_owned(),
                bundled: true,
                package: "@usine/plugin-source".to_owned(),
                version: Some("0.14.0".to_owned()),
                level: Some("0.4".to_owned()),
                adapter: None,
                load: "Loaded".to_owned(),
                reason: None,
                running: true,
                preflight: Some(PluginPreflightView {
                    plugin: "source-sync".to_owned(),
                    outcome: "Passed".to_owned(),
                    findings: Vec::new(),
                    at: "2026-12-10T17:50:00Z".to_owned(),
                }),
                manifest: Some(PluginManifestView {
                    settings: json!({
                        "type": "object",
                        "properties": {
                            "poll_interval": {
                                "type": "integer",
                                "description": "Seconds between repository polling passes."
                            }
                        }
                    }),
                    secrets: vec![PluginSecretView {
                        id: "webhook_secret".to_owned(),
                        description: "HMAC secret used to verify incoming webhook deliveries.".to_owned(),
                        required: false,
                        variable: Some("USINE_SOURCE_WEBHOOK_SECRET".to_owned()),
                        set: true,
                    }],
                    egress: vec!["api.example.test".to_owned()],
                    streams: vec![
                        PluginStreamView {
                            name: "source.issue".to_owned(),
                            label: "Issues".to_owned(),
                            settings: json!({}),
                        },
                        PluginStreamView {
                            name: "source.pr".to_owned(),
                            label: "Pull requests".to_owned(),
                            settings: json!({}),
                        },
                    ],
                    webhook: true,
                    uses: Vec::new(),
                    factory_events: Vec::new(),
                    operations: vec![PluginOperationView {
                        name: "source.poll".to_owned(),
                        plugin: "source-sync".to_owned(),
                        label: "Check again now".to_owned(),
                        permission: "operate".to_owned(),
                        scope: "repository".to_owned(),
                        confirm: false,
                        parameters: serde_json::Map::new(),
                    }],
                }),
                can: PluginCan {
                    run_preflight: Can::allowed(),
                },
            },
            PluginView {
                name: "issue-tracker".to_owned(),
                bundled: false,
                package: "@acme/usine-tracker".to_owned(),
                version: Some("1.2.3".to_owned()),
                level: Some("0.4".to_owned()),
                adapter: Some("0.3".to_owned()),
                load: "Loaded".to_owned(),
                reason: None,
                running: true,
                preflight: Some(PluginPreflightView {
                    plugin: "issue-tracker".to_owned(),
                    outcome: "Degraded".to_owned(),
                    findings: vec![PluginPreflightFindingView {
                        code: "tracker.webhook_secret_unset".to_owned(),
                        title: "Webhook secret is not set".to_owned(),
                        message: r"Set `TRACKER\_WEBHOOK\_SECRET` to verify incoming webhook deliveries.".to_owned(),
                    }],
                    at: "2026-12-10T17:44:00Z".to_owned(),
                }),
                manifest: Some(PluginManifestView {
                    settings: json!({}),
                    secrets: vec![
                        PluginSecretView {
                            id: "api_token".to_owned(),
                            description: "API token for reading tracker issues.".to_owned(),
                            required: true,
                            variable: Some("TRACKER_API_TOKEN".to_owned()),
                            set: true,
                        },
                        PluginSecretView {
                            id: "webhook_secret".to_owned(),
                            description: "Signing secret for webhook deliveries.".to_owned(),
                            required: true,
                            variable: Some("TRACKER_WEBHOOK_SECRET".to_owned()),
                            set: false,
                        },
                    ],
                    egress: vec!["*.tracker.example".to_owned()],
                    streams: vec![PluginStreamView {
                        name: "tracker.ticket".to_owned(),
                        label: "Tickets".to_owned(),
                        settings: json!({}),
                    }],
                    webhook: true,
                    uses: vec![PluginUseView {
                        service: "storage".to_owned(),
                        sentence: Message {
                            code: "uses.storage".to_owned(),
                            data: json!({}),
                            message: "Reads and writes plugin-scoped state in the instance store.".to_owned(),
                        },
                    }],
                    factory_events: vec![PluginFactoryEventView {
                        event: "run.completed".to_owned(),
                        sentence: Message {
                            code: "event.run_completed".to_owned(),
                            data: json!({}),
                            message: "Receives completed run notifications.".to_owned(),
                        },
                    }],
                    operations: vec![PluginOperationView {
                        name: "tracker.sync".to_owned(),
                        plugin: "issue-tracker".to_owned(),
                        label: "Resync tracker".to_owned(),
                        permission: "maintain".to_owned(),
                        scope: "instance".to_owned(),
                        confirm: true,
                        parameters: serde_json::Map::new(),
                    }],
                }),
                can: PluginCan {
                    run_preflight: Can::allowed(),
                },
            },
            PluginView {
                name: "legacy-alerts".to_owned(),
                bundled: false,
                package: "@acme/usine-legacy-alerts".to_owned(),
                version: Some("0.1.0".to_owned()),
                level: None,
                adapter: None,
                load: "Failed".to_owned(),
                reason: Some("Plugin contract level 0.1 is older than the minimum supported level 0.3.".to_owned()),
                running: false,
                preflight: None,
                manifest: None,
                can: PluginCan {
                    run_preflight: Can::refused(Message {
                        code: "plugin.not_loaded".to_owned(),
                        data: json!({}),
                        message: "Preflight requires a loaded plugin.".to_owned(),
                    }),
                },
            },
        ],
    });
}
