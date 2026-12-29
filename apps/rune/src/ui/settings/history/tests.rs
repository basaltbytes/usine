use std::path::PathBuf;

use chrono::NaiveDate;
use rune::{Cx, El, Env, Runtime, TextEdit, col};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    Can, ConfigFileError, ConfigurationEntityKey, ConfigurationRevisionCan,
    ConfigurationRevisionChange, ConfigurationRevisionSummary, ConfigurationRevisionView, Message,
    PermissionGrant, PermissionScope, PluginView, PluginsView, QuarantinedLoopView,
    SupervisorRuleView,
};
use usine_rune_core::commands::{AppCommand, ConfigSection};

use super::{instance_history_view, project_history_view, revision_day_label};
use crate::state::{AppState, Route};
use crate::ui::tests::open_page;
use crate::ui::tests_design::is_disabled;
use crate::ui::tests_layout::{mount_scene, show_change};

const SIZE: (f32, f32) = (1440.0, 2200.0);

fn revert_can(revert: Can) -> ConfigurationRevisionCan {
    ConfigurationRevisionCan {
        revert_configuration_revision: revert,
    }
}

fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements() {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

fn make_history_state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-history-test"), Some(tx));
    // Pin deterministic clock to 2026-12-10T18:00:00Z.
    state.deterministic_now_ms = Some(1_796_925_600_000);
    state.history_ui.revisions = vec![
        ConfigurationRevisionSummary {
            number: 12,
            actor: Some("ada".to_owned()),
            time: "2026-12-10T15:30:00Z".to_owned(),
            message: Some("Tune developer model".to_owned()),
            entities: vec![ConfigurationEntityKey::new("agent", "developer")],
        },
        ConfigurationRevisionSummary {
            number: 11,
            actor: None,
            time: "2026-12-09T09:15:00Z".to_owned(),
            message: None,
            entities: vec![ConfigurationEntityKey::new("settings", "instance")],
        },
        ConfigurationRevisionSummary {
            number: 10,
            actor: Some("bob".to_owned()),
            time: "2026-12-01T11:00:00Z".to_owned(),
            message: Some("Initial setup".to_owned()),
            entities: vec![ConfigurationEntityKey::new("project", "core")],
        },
    ];
    state.history_ui.next_before = Some(10);
    (state, rx)
}

fn instance_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
    let mut overlays = Vec::new();
    col()
        .w(1160.0)
        .h(820.0)
        .child(instance_history_view(state, &state.theme, &mut overlays))
}

#[test]
fn revision_day_label_formats_today_yesterday_and_older_dates() {
    let today = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
    assert_eq!(
        revision_day_label("2026-12-10T15:30:00Z", today, true),
        "Today"
    );
    assert_eq!(
        revision_day_label("2026-12-09T09:15:00Z", today, true),
        "Yesterday"
    );
    assert_eq!(
        revision_day_label("2026-12-01T11:00:00Z", today, true),
        "01 Dec 2026"
    );
}

#[test]
fn history_groups_by_day_filters_by_kind_and_paginates() {
    let (state, mut rx) = make_history_state();
    let mut rt = Runtime::new(state, instance_view, (1160.0, 820.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t == "Today"));
    assert!(texts.iter().any(|t| t == "Yesterday"));
    assert!(texts.iter().any(|t| t == "01 Dec 2026"));
    assert!(texts.iter().any(|t| t == "#12"));
    assert!(texts.iter().any(|t| t == "system"));
    assert!(texts.iter().any(|t| t == "Configuration update"));

    rt.click("history-kind-instance/segment8");
    assert!(matches!(
        rx.try_recv().unwrap(),
        AppCommand::LoadConfigurationRevisions { project: None, kind: Some(k), .. } if k == "rule"
    ));

    rt.state.history_ui.loading = false;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    // Click kind filter pill `agent` -> dispatches LoadConfigurationRevisions.
    rt.click("history-kind-instance/segment2");
    rt.frame(1.0 / 60.0);
    let cmd = rx.try_recv().expect("expected LoadConfigurationRevisions");
    assert!(matches!(
        cmd,
        AppCommand::LoadConfigurationRevisions {
            project: None,
            kind: Some(ref k),
            identifier: None,
            before: None,
        } if k == "agent"
    ));

    // Load older revisions pagination button.
    rt.state.history_ui.loading = false;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("history-load-more");
    rt.frame(1.0 / 60.0);
    let cmd = rx
        .try_recv()
        .expect("expected paginated LoadConfigurationRevisions");
    assert!(matches!(
        cmd,
        AppCommand::LoadConfigurationRevisions {
            before: Some(10),
            ..
        }
    ));
}

#[test]
fn history_expand_fetches_detail_renders_diff_and_reverts_with_blocked_display() {
    let (state, mut rx) = make_history_state();
    let mut rt = Runtime::new(state, instance_view, (1160.0, 820.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    // Expanding rev #12 dispatches LoadConfigurationRevision { number: 12 }.
    rt.click("history-rev-toggle-12");
    rt.frame(1.0 / 60.0);
    assert!(rt.state.history_ui.expanded.contains(&12));
    let cmd = rx.try_recv().expect("expected LoadConfigurationRevision");
    assert!(matches!(
        cmd,
        AppCommand::LoadConfigurationRevision { number: 12 }
    ));

    // Populate revision detail -> diff renders before/after lines.
    rt.state.history_ui.loading_details.remove(&12);
    rt.state.history_ui.details.insert(
        12,
        ConfigurationRevisionView {
            number: 12,
            actor: Some("ada".to_owned()),
            time: "2026-12-10T15:30:00Z".to_owned(),
            message: Some("Tune developer model".to_owned()),
            entities: vec![ConfigurationEntityKey::new("agent", "developer")],
            changes: vec![ConfigurationRevisionChange {
                key: ConfigurationEntityKey::new("agent", "developer"),
                before: Some(json!({ "model": "model-1" })),
                after: Some(json!({ "model": "model-2" })),
                position: None,
                before_text: None,
                after_text: None,
            }],
            can: Some(revert_can(Can::allowed())),
        },
    );
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("model-1")));
    assert!(texts.iter().any(|t| t.contains("model-2")));

    // Two-step revert flow.
    rt.click("history-revert-arm-12");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.history_ui.confirm_revert, Some(12));

    rt.state.history_ui.revert_message = TextEdit::new("rolling back model");
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    rt.click("history-revert-confirm-12");
    rt.frame(1.0 / 60.0);
    let cmd = rx.try_recv().expect("expected RevertConfigurationRevision");
    match cmd {
        AppCommand::RevertConfigurationRevision { number, write } => {
            assert_eq!(number, 12);
            assert_eq!(write.expected, 12);
            assert_eq!(write.message.as_deref(), Some("rolling back model"));
        }
        _ => panic!("expected RevertConfigurationRevision"),
    }

    // Simulate 409 ConfigurationRevertBlocked error display.
    rt.state.history_ui.reverting = None;
    rt.state.history_ui.revert_error = Some("Later revision modified this entity".to_owned());
    rt.state.history_ui.revert_blocked = vec![ConfigurationEntityKey::new("agent", "developer")];
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let texts = collect_texts(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Later revision modified this entity"))
    );
    assert!(texts.iter().any(|t| t == "agent:developer"));
}

#[test]
fn project_history_view_renders_tabs_and_project_scoped_filters() {
    let (mut state, _rx) = make_history_state();
    state.history_ui.project = Some("core".to_owned());
    fn proj_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col().w(1160.0).h(820.0).child(project_history_view(
            state,
            "core",
            &state.theme,
            &mut overlays,
        ))
    }
    let mut rt = Runtime::new(state, proj_view, (1160.0, 820.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    assert!(rt.find("project-history-page-core").is_some());
    let labels = collect_texts(&rt);
    assert!(labels.iter().any(|label| label == "Supervisor rule"));
    assert!(labels.iter().any(|label| label == "Loop"));
    assert!(!labels.iter().any(|label| label == "Settings"));
}

/// Catches a persona that shows as one JSON string with escaped line breaks.
#[test]
fn a_changed_persona_shows_as_the_line_diff_of_its_file() {
    let (rt, _rx) = mount_scene("history", SIZE, |_| {});
    let lines: Vec<String> = rt
        .elements()
        .into_iter()
        .filter(|el| el.path.contains("history-diff-18"))
        .filter_map(|el| el.text)
        .collect();
    for line in [
        "- effort: medium",
        "+ effort: high",
        "- Implement changes cleanly and keep diffs focused.",
        "+ Implement changes cleanly, verify every invariant, and keep diffs focused.",
    ] {
        assert!(lines.iter().any(|text| text == line), "{line}: {lines:?}");
    }
    assert!(!lines.iter().any(|text| text.contains("\\n")), "{lines:?}");
}

/// Catches an entity that opens nothing or the page of another scope, and a link to an entity
/// that was deleted.
#[test]
fn each_changed_entity_opens_its_page_while_it_exists() {
    let core = || "core".to_owned();
    let binding = "grace-core-maintainer";
    for (kind, identifier, page) in [
        ("settings", "instance", Some(Route::InstanceSettings)),
        (
            "project",
            "core",
            Some(Route::ProjectSettings { project: core() }),
        ),
        (
            "loop",
            "core/implement",
            Some(Route::Loops { project: core() }),
        ),
        (
            "loop",
            "core/refused",
            Some(Route::Loops { project: core() }),
        ),
        (
            "agent",
            "coding-agent",
            Some(Route::AgentDetail {
                agent: "coding-agent".to_owned(),
            }),
        ),
        (
            "agent",
            "legacy-agent",
            Some(Route::AgentDetail {
                agent: "legacy-agent".to_owned(),
            }),
        ),
        (
            "worker",
            "eu-hetzner-1",
            Some(Route::WorkerDetail {
                worker: "eu-hetzner-1".to_owned(),
            }),
        ),
        (
            "plugin",
            "@acme/sync",
            Some(Route::PluginDetail {
                name: "@acme/sync".to_owned(),
            }),
        ),
        (
            "repository",
            "acme/core",
            Some(Route::ProjectRepository {
                project: core(),
                repository: "acme/core".to_owned(),
            }),
        ),
        (
            "repository",
            "acme/sandbox-tools",
            Some(Route::InstanceRepository {
                repository: "acme/sandbox-tools".to_owned(),
            }),
        ),
        (
            "binding",
            binding,
            Some(Route::ProjectBinding {
                project: core(),
                binding: binding.to_owned(),
            }),
        ),
        (
            "binding",
            "operator-admin",
            Some(Route::InstanceBinding {
                binding: "operator-admin".to_owned(),
            }),
        ),
        (
            "rule",
            "triage",
            Some(Route::InstanceRule {
                rule: "triage".to_owned(),
            }),
        ),
        (
            "label",
            "core/ready",
            Some(Route::ProjectHistory { project: core() }),
        ),
        ("project", "deleted", None),
        ("loop", "core/deleted", None),
        ("agent", "deleted", None),
        ("worker", "deleted", None),
        // A bundled plugin stays loaded without an entry.
        ("plugin", "github", None),
        ("repository", "acme/deleted", None),
        ("binding", "deleted", None),
        ("rule", "deleted", None),
        ("label", "core/deleted", None),
    ] {
        let key = ConfigurationEntityKey::new(kind, identifier);
        let (mut rt, mut rx) = mount_scene("history", SIZE, |state| {
            state.history_ui.revisions[0].entities = vec![key.clone()];
            state.plugins = Some(PluginsView {
                plugins: vec![PluginView {
                    name: "github".to_owned(),
                    ..PluginView::default()
                }],
                ..PluginsView::default()
            });
            let configuration = state.configuration.as_mut().expect("configuration");
            // An entry that waits for a restart to load.
            configuration.plugins = vec!["@acme/sync".to_owned()];
            configuration.quarantined_loops.push(QuarantinedLoopView {
                name: "core/refused".to_owned(),
                file: "projects/core/loops/refused.md".to_owned(),
                error: ConfigFileError::default(),
            });
            configuration.rules.push(SupervisorRuleView {
                name: "triage".to_owned(),
                scope: PermissionScope::Instance,
                stream: "issues".to_owned(),
                paused: false,
                active: true,
            });
        });
        let entity = rt
            .elements()
            .into_iter()
            .find(|el| el.path.contains("history-entity-18-") && !el.role.is_empty())
            .map(|el| (el.role, el.path));
        let Some(page) = page else {
            let role = entity.map(|(role, _)| role);
            assert!(role.is_none_or(|role| role != "link"), "{key:?}");
            let texts = collect_texts(&rt);
            let label = format!("{kind}: {identifier}");
            assert!(texts.contains(&label), "{texts:?}");
            continue;
        };
        let (role, path) = entity.unwrap_or_else(|| panic!("no link for {key:?}"));
        assert_eq!(role, "link", "{key:?}");
        rt.click(&path);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.route, page, "{key:?}");
        if kind == "loop" {
            let open = rt.state.loops_ui.drawer_loop.as_deref();
            assert_eq!(open, Some(identifier), "{key:?}");
        }
        if kind == "label" {
            let section = ConfigSection::History {
                project: Some(core()),
                kind: Some(kind.to_owned()),
                identifier: Some(identifier.to_owned()),
            };
            assert!(
                std::iter::from_fn(|| rx.try_recv().ok()).any(|command| matches!(
                    command,
                    AppCommand::EnterConfigSection { section: entered } if entered == section
                )),
                "{key:?}"
            );
        }
        // The press opens the page without folding the revision under it.
        if page.active_project().is_none() {
            assert!(rt.state.history_ui.expanded.contains(&18), "{key:?}");
        }
    }
}

/// The revision whose revert the app sent since the last call.
fn sent_revert(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Option<u64> {
    std::iter::from_fn(|| rx.try_recv().ok()).find_map(|command| match command {
        AppCommand::RevertConfigurationRevision { number, .. } => Some(number),
        _ => None,
    })
}

/// Catches a Revert that the app decides on its own: a maintainer had none for a label, which the
/// server lets them revert, and had one for a project's name, which it refuses.
#[test]
fn a_maintainer_reverts_what_the_server_allows() {
    let refusal = "You need the admin permission on the instance to call operator.revertConfigurationRevision.";
    let refused = Can::refused(Message {
        code: "access.denied".to_owned(),
        message: refusal.to_owned(),
        ..Message::default()
    });
    let label = |color: &str| json!({ "name": "ready", "color": color });
    let project = |name: &str| json!({ "id": "core", "name": name, "repositories": ["acme/core"] });
    let project_text =
        |name: &str| format!("id: core\nname: {name}\nrepositories:\n  - acme/core\n");
    let names = ["Core", "Factory"].map(|name| (project(name), project_text(name)));
    for (kind, identifier, sides, revert) in [
        (
            "label",
            "core/ready",
            [
                (label("a6e3a1"), "name: ready\ncolor: a6e3a1\n".to_owned()),
                (label("89b4fa"), "name: ready\ncolor: 89b4fa\n".to_owned()),
            ],
            Can::allowed(),
        ),
        ("project", "core", names, refused),
    ] {
        let allowed = revert.allowed;
        let (mut rt, mut rx) = mount_scene("history", SIZE, |state| {
            let project = "core".to_owned();
            state.session_permissions = ["read", "operate", "maintain"]
                .map(|permission| PermissionGrant {
                    permission: permission.to_owned(),
                    scope: PermissionScope::Project {
                        project: project.clone(),
                    },
                })
                .to_vec();
            state.route = Route::ProjectHistory {
                project: project.clone(),
            };
            state.history_ui.project = Some(project);
            let key = ConfigurationEntityKey::new(kind, identifier);
            let sides = sides
                .each_ref()
                .map(|(value, text)| Some((value.clone(), text.as_str())));
            show_change(state, &key, sides);
            let detail = state.history_ui.details.get_mut(&18).expect("revision");
            detail.can = Some(revert_can(revert));
        });
        let reason = collect_texts(&rt).iter().any(|text| text == refusal);
        assert_eq!(reason, !allowed, "{kind}");
        rt.click("history-revert-arm-18");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.find("history-revert-confirm-18").is_some(),
            allowed,
            "{kind}"
        );
        if allowed {
            rt.click("history-revert-confirm-18");
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(sent_revert(&mut rx), allowed.then_some(18), "{kind}");
    }
}

/// Catches a Revert that an admin gets against the server's answer or without one, a confirmation
/// that stays open after the server refuses, and a second revert while one is being written.
#[test]
fn revert_waits_for_the_server_to_allow_it_and_for_a_pending_write() {
    let refused: fn(&mut AppState) = |state| state.history_ui.confirm_revert = Some(18);
    let without_answer: fn(&mut AppState) = |state| {
        let detail = state.history_ui.details.get_mut(&18).expect("revision");
        detail.can = None;
    };
    let pending: fn(&mut AppState) = |state| state.history_ui.reverting = Some(17);
    for (case, scene, set) in [
        ("refused", "history-read-only", refused),
        ("no answer", "history", without_answer),
        ("pending", "history", pending),
    ] {
        let (mut rt, mut rx) = mount_scene(scene, SIZE, set);
        assert!(rt.state.is_admin(), "{case}");
        assert!(rt.find("history-revert-confirm-18").is_none(), "{case}");
        assert!(is_disabled(&rt, "history-revert-arm-18"), "{case}");
        rt.click("history-revert-arm-18");
        rt.frame(1.0 / 60.0);
        assert!(rt.find("history-revert-confirm-18").is_none(), "{case}");
        assert_eq!(sent_revert(&mut rx), None, "{case}");
    }

    let (mut rt, mut rx) = mount_scene("history", SIZE, |state| {
        state.history_ui.confirm_revert = Some(18);
        state.history_ui.reverting = Some(18);
    });
    assert!(collect_texts(&rt).iter().any(|text| text == "Reverting…"));
    assert!(is_disabled(&rt, "history-revert-confirm-18"));
    rt.click("history-revert-confirm-18");
    rt.frame(1.0 / 60.0);
    assert_eq!(sent_revert(&mut rx), None);
}

/// Catches a History that only maintainers can open, or that opens for the reader of another
/// project.
#[test]
fn a_projects_settings_link_its_reader_to_its_history() {
    for (readable, shown) in [("core", true), ("other", false)] {
        let (rt, _rx) = mount_scene("project-settings", SIZE, |state| {
            state.session_loaded = true;
            state.session_permissions = vec![PermissionGrant {
                permission: "read".to_owned(),
                scope: PermissionScope::Project {
                    project: readable.to_owned(),
                },
            }];
        });
        assert!(rt.find("project-tab-general-core").is_some(), "{readable}");
        for control in [
            "project-tab-history-core",
            "entity-view-history-project-core",
        ] {
            assert_eq!(rt.find(control).is_some(), shown, "{readable}: {control}");
        }
    }
}

/// Catches links that follow an old configuration, or none on a project's page, and a read of the
/// plugins, which the server refuses to a project's reader.
#[test]
fn opening_history_reads_the_configuration_again() {
    let project = "core".to_owned();
    for page in [Route::InstanceHistory, Route::ProjectHistory { project }] {
        for cached in [true, false] {
            let (mut rt, mut rx) = mount_scene("agents", SIZE, |state| {
                state.plugins = None;
                if !cached {
                    state.configuration = None;
                }
            });
            while rx.try_recv().is_ok() {}
            open_page(&mut rt.state, page.clone());
            let commands: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
            let sent = |is: fn(&AppCommand) -> bool| commands.iter().filter(|c| is(c)).count();
            let revisions = sent(|c| {
                let AppCommand::EnterConfigSection { section } = c else {
                    return false;
                };
                matches!(section, ConfigSection::History { .. })
            });
            let configuration = sent(|c| matches!(c, AppCommand::LoadConfiguration));
            let plugins = sent(|c| matches!(c, AppCommand::LoadPlugins));
            let counts = (revisions, configuration, plugins);
            assert_eq!(counts, (1, 1, 0), "{page:?} cached: {cached}");
        }
    }
}
