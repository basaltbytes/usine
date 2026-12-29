use rune::{Key, KeyEvent, Mods};
use usine_rune_core::api::types::{
    ConfigurationEntityCan, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationRevisionSummary, FactoryOverview, PermissionGrant, PermissionScope,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigSection, EntityRevisions};

use super::{build_loops_runtime, click_key, project_entity, stored_entity};
use crate::state::{AppState, Route};

const ID: &str = "core/implement";

fn loop_entity(state: &AppState) -> ConfigurationEntityView {
    stored_entity("loop", ID, &state.loops_ui.stored_loops[ID].0)
}

#[test]
fn editing_loop_tools_writes_the_full_source_and_reloads_the_form() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    rt.update(|s, tx| {
        let Some(FactoryOverview::Ready { web_pages, .. }) = s.overview.as_mut() else {
            panic!("expected a ready factory");
        };
        *web_pages = "all".into();
        s.apply_backend_event(
            BackendEvent::LoopCheckLoaded {
                request_id: 1,
                name: ID.into(),
                problems: vec![],
                error: Some("Could not check the draft".into()),
            },
            tx,
        )
    });
    rt.frame(0.1);
    assert!(rt.find("drawer-check-error").is_some());
    click_key(&mut rt, "drawer-actions-btn");
    click_key(&mut rt, "drawer-actions-menu-item-edit");
    assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(
        cmd, AppCommand::LoadConfigurationEntity { kind, identifier } if kind == "loop" && identifier == ID
    )));
    let mut entity = loop_entity(&rt.state);
    entity.number = 42;
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConfigurationEntityLoaded {
                kind: "loop".into(),
                identifier: ID.into(),
                result: Ok(entity.clone()),
            },
            tx,
        )
    });
    rt.frame(0.1);
    assert!(rt.find("flow-loop-drawer").is_none());
    assert!(rt.find("entity-view-history-loop-core_implement").is_some());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::EntityRevisionsLoaded(EntityRevisions {
                key: ConfigurationEntityKey::new("loop", ID),
                head: 42,
                revisions: vec![ConfigurationRevisionSummary {
                    number: 42,
                    actor: Some("Alex".into()),
                    time: "2026-12-10T17:48:00Z".into(),
                    message: None,
                    entities: vec![],
                    existing: Vec::new(),
                }],
            }),
            tx,
        )
    });
    rt.frame(0.1);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.text.as_deref() == Some("Changed by Alex ·"))
    );
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(0.1);
    click_key(&mut rt, "entity-source-textarea-loop-core_implement");
    rt.key(KeyEvent {
        key: Key::Command('a'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    let source = &rt.state.loops_ui.source.source_input.text;
    assert!(source.contains("tools:\n  - tracker.get_issue"));
    let edited = source.replace("tracker.get_issue", "tracker.list_issues");
    rt.paste(&edited);
    rt.frame(0.1);
    click_key(&mut rt, "entity-save-loop-core_implement");
    let Ok(AppCommand::SaveConfigurationEntity {
        kind,
        identifier,
        replacement,
    }) = rx.try_recv()
    else {
        panic!("expected the save of the loop");
    };
    assert_eq!((kind.as_str(), identifier.as_str()), ("loop", ID));
    assert_eq!((replacement.expected, replacement.value), (42, None));
    assert_eq!(replacement.text.as_ref(), Some(&edited));

    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConfigurationEntitySaved {
                kind: "loop".into(),
                identifier: ID.into(),
                save: replacement.save,
                result: Ok(serde_json::from_str(r#"{"number":43}"#).unwrap()),
            },
            tx,
        )
    });
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(
            cmd, AppCommand::FetchFlowProject { project } if project == "core"
        ))
    );
    rt.frame(0.1);
    assert!(rt.find("drawer-check-error").is_none());
    entity.text = edited;
    entity.number = 43;
    entity.value["tools"] = serde_json::json!(["tracker.list_issues"]);
    entity.value["trigger"]["without"] = serde_json::json!([]);
    let project = project_entity(&rt.state);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::FlowProjectLoaded {
                project: "core".into(),
                error: None,
                head_number: 43,
                project_entity: Some(project),
                loop_entities: vec![entity],
            },
            tx,
        )
    });
    rt.frame(0.1);
    assert!(rt.find("drawer-condition-input").is_some());
    assert!(rt.find("drawer-trig-without-rm-blocked").is_none());
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

#[test]
fn switching_to_text_waits_for_discard_and_keep_editing_preserves_the_form() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    click_key(&mut rt, "drawer-trig-without-rm-blocked");
    click_key(&mut rt, "drawer-actions-btn");
    click_key(&mut rt, "drawer-actions-menu-item-edit");
    click_key(&mut rt, "leave-guard-stay-btn");
    assert!(rt.find("loops-save-btn").is_some());
    assert!(rt.find("drawer-trig-without-rm-blocked").is_none());
    click_key(&mut rt, "drawer-actions-btn");
    click_key(&mut rt, "drawer-actions-menu-item-edit");
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::LoadConfigurationEntity { .. }))
    );
    click_key(&mut rt, "leave-guard-discard-btn");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::LoadConfigurationEntity {
        kind, identifier,
    }) if kind == "loop" && identifier == ID)
    );
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

#[test]
fn loop_history_filters_project_revisions_by_the_qualified_name() {
    let (mut rt, mut rx) = build_loops_runtime("loops-menu");
    click_key(&mut rt, "drawer-actions-menu-item-history");
    assert!(rt.find("project-history-page-core").is_some());
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(
            cmd, AppCommand::EnterConfigSection {
                section: ConfigSection::History {
                    project: Some(project), kind: Some(kind), identifier: Some(id),
                }
            } if project == "core" && kind == "loop" && id == ID
        ))
    );
}

#[test]
fn delete_waits_for_confirmation_and_closes_the_drawer_on_success() {
    let (mut rt, mut rx) = build_loops_runtime("loops-menu");
    click_key(&mut rt, "drawer-actions-menu-item-delete");
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.text.as_deref() == Some("Delete core/implement?"))
    );
    click_key(&mut rt, "drawer-delete-cancel");
    click_key(&mut rt, "drawer-actions-btn");
    click_key(&mut rt, "drawer-actions-menu-item-delete");
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(
            cmd,
            AppCommand::DeleteLoop { .. } | AppCommand::DeleteConfigurationEntity { .. }
        ))
    );
    click_key(&mut rt, "drawer-delete-confirm-btn");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::DeleteLoop {
        project, name, expected: 12, ..
    }) if project == "core" && name == ID));
    assert!(rt.find("flow-loop-drawer").is_some());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::LoopDeleted {
                project: "core".into(),
                name: ID.into(),
            },
            tx,
        )
    });
    rt.frame(0.1);
    assert!(rt.find("flow-loop-drawer").is_none());
    assert!(rt.find("flow-loop-node-core/implement").is_none());
}

#[test]
fn restricted_loop_actions_hide_delete_and_essential_pages_disable_history() {
    for read_only in [true, false] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let Some(FactoryOverview::Ready { web_pages, .. }) = rt.state.overview.as_mut() else {
            panic!("expected a ready factory");
        };
        if read_only {
            *web_pages = "all".into();
            rt.state.session_loaded = true;
            rt.state.session_permissions = vec![PermissionGrant {
                permission: "read".into(),
                scope: PermissionScope::Project {
                    project: "core".into(),
                },
            }];
        } else {
            *web_pages = "essential".into();
            let mut entity = loop_entity(&rt.state);
            entity.can = Some(ConfigurationEntityCan::default());
            rt.update(|s, tx| {
                s.apply_backend_event(
                    BackendEvent::FlowEntityReloaded {
                        project: "core".into(),
                        entity,
                    },
                    tx,
                )
            });
        }
        click_key(&mut rt, "drawer-actions-btn");
        assert!(rt.find("drawer-actions-menu-item-delete").is_none());
        click_key(&mut rt, "drawer-actions-menu-item-history");
        // The server lets a reader of the project read its revisions.
        let project = "core".to_owned();
        let page = if read_only {
            Route::ProjectHistory { project }
        } else {
            Route::Loops { project }
        };
        assert_eq!(rt.state.route, page);
        let opened = std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::EnterConfigSection { .. }));
        assert_eq!(opened, read_only);
    }
}
