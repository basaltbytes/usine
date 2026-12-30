mod references;
mod status;

use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, col};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    ConfigurationCapabilitiesView, ConfigurationDraft, ConfigurationEntityCan,
    ConfigurationEntityKey, ConfigurationEntityView, ContainerLimitsView, ContainerView,
    HarnessPreflightView, HarnessPresentationView, MachineView, NeedView, PreflightCheckView,
    ProvisioningPauseView, RemovedWorkerView, WorkerConfigurationView, WorkerSlots,
    WorkersResponse,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationWriteError};

use super::{
    WorkerMode, build_worker_json, detail_view, list_view, validate_worker_numeric_fields,
};
use crate::state::{AppState, CreateEntityStep, NeedAction, Route};
use crate::ui::scenes::removed_worker;
use crate::ui::tests_design::{ancestors, is_disabled, keyed};
use crate::ui::tests_layout::mount_scene;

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

#[test]
fn new_workers_omit_inactive_fields_and_false_paused() {
    // 1. Local worker: paused=false omitted, extra keys dropped
    let local = build_worker_json(
        &json!({
            "kind": "local",
            "max_concurrent_attempts": 2,
            "paused": false,
            "destination": "stale@host",
            "worker_url": "https://stale.example"
        }),
        "local",
        WorkerMode::Create,
    );
    assert_eq!(
        local,
        json!({
            "name": "local",
            "kind": "local",
            "max_concurrent_attempts": 2
        })
    );

    // 2. Local worker paused=true kept
    let local_paused = build_worker_json(
        &json!({ "kind": "local", "max_concurrent_attempts": 1, "paused": true }),
        "local",
        WorkerMode::Create,
    );
    assert_eq!(local_paused["paused"], json!(true));

    // 3. A provisioned worker omits settings for a long-lived SSH machine.
    let ssh_prov = build_worker_json(
        &json!({
            "kind": "ssh",
            "max_concurrent_attempts": 4,
            "paused": false,
            "root": "/srv/usine",
            "destination": "should-be-dropped",
            "port": 2222,
            "tailnet": { "gateway_address": "100.64.0.1" },
            "identity_file": "  ",
            "provisioner": {
                "provider": "hetzner",
                "token_env": "HETZNER_TOKEN",
                "server_type": "cx33",
                "location": "nbg1",
                "image": "debian-13",
                "ssh_key": "usine-key",
                "network": "",
                "api_keys": { "provider-a": "PROVIDER_A_KEY", "empty": "  " },
                "timings": {}
            },
            "container": { "image": "", "cpus": 2.0 },
            "gateway": {
                "domain": "gw.internal",
                "destination": "gw@gw.internal",
                "admin_port": 7070,
                "admin_token_env": "GW_TOKEN",
                "llm_providers": []
            }
        }),
        "eu-1",
        WorkerMode::Create,
    );
    let obj = ssh_prov.as_object().expect("ssh obj");
    assert!(obj.get("paused").is_none());
    assert!(obj.get("destination").is_none());
    assert!(obj.get("port").is_none());
    assert!(obj.get("tailnet").is_none());
    assert!(obj.get("identity_file").is_none());
    assert_eq!(obj["root"], json!("/srv/usine"));
    assert_eq!(obj["container"], json!({ "cpus": 2.0 }));
    assert_eq!(
        obj["provisioner"],
        json!({
            "provider": "hetzner",
            "token_env": "HETZNER_TOKEN",
            "server_type": "cx33",
            "location": "nbg1",
            "image": "debian-13",
            "ssh_key": "usine-key",
            "api_keys": { "provider-a": "PROVIDER_A_KEY" }
        })
    );
    assert_eq!(
        obj["gateway"],
        json!({
            "domain": "gw.internal",
            "destination": "gw@gw.internal",
            "admin_port": 7070,
            "admin_token_env": "GW_TOKEN"
        })
    );

    // 4. Cloudflare worker: strict keys only
    let cf = build_worker_json(
        &json!({
            "kind": "cloudflare",
            "max_concurrent_attempts": 3,
            "paused": false,
            "worker_url": "https://sandbox.example.workers.dev",
            "access_client_id_env": "CF_ID",
            "access_client_secret_env": "CF_SECRET",
            "image": "worker_img",
            "instance_type": "standard-2",
            "llm_providers": [
                { "provider": "provider-a", "api_key_env": "KEY_A", "region": "eu" },
                { "provider": "provider-a", "api_key_env": "DUP" },
                { "provider": "", "api_key_env": "IGNORED" }
            ],
            "root": "/should-not-exist"
        }),
        "cf-1",
        WorkerMode::Create,
    );
    assert_eq!(
        cf,
        json!({
            "name": "cf-1",
            "kind": "cloudflare",
            "max_concurrent_attempts": 3,
            "worker_url": "https://sandbox.example.workers.dev",
            "access_client_id_env": "CF_ID",
            "access_client_secret_env": "CF_SECRET",
            "image": "worker_img",
            "instance_type": "standard-2",
            "llm_providers": [{ "provider": "provider-a", "api_key_env": "KEY_A", "region": "eu" }]
        })
    );
}

#[test]
fn ssh_worker_edits_preserve_unrecognized_fields_in_nested_blocks() {
    let mut form = json!({
        "name": "runner", "kind": "ssh", "max_concurrent_attempts": 2,
        "region": "eu", "image": "custom", "root": "/srv", "identity_file": "key",
        "container": {"memory_mib": 1024, "limits": {"disk": 12}},
        "provisioner": {
            "provider": "boat", "token_env": "TOKEN", "pool": "fast",
            "timings": {"ssh_wait": 30, "retry": 4},
            "reuse": {"attempts": 3, "max_age": "1h", "keep": true},
            "tailnet": {"gateway_address": "100.64.0.1", "client_id_env": "ID",
                        "client_secret_env": "SECRET", "tags": ["test"]}
        },
        "gateway": {"domain": "gw.internal", "destination": "gw", "admin_token_env": "ADMIN", "version": 2}
    });
    form["max_concurrent_attempts"] = json!(4);
    assert_eq!(build_worker_json(&form, "runner", WorkerMode::Edit), form);

    let mut cleared = form.clone();
    cleared["identity_file"] = json!(" ");
    form.as_object_mut()
        .expect("worker object")
        .remove("identity_file");
    assert_eq!(
        build_worker_json(&cleared, "runner", WorkerMode::Edit),
        form
    );
}

fn save_runner(rt: &mut Runtime<AppState>, rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Value {
    rt.click("entity-save-worker-runner");
    rt.frame(1.0 / 60.0);
    let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().expect("save")
    else {
        panic!("expected SaveConfigurationEntity");
    };
    assert_eq!(rt.paint_keep_mismatches(), 0);
    assert!(rt.live_only_warnings().is_empty());
    assert!(rune::memo::region_warnings().is_empty());
    replacement.value.expect("worker JSON")
}

#[test]
fn create_panel_excludes_stale_template_fields_from_worker_draft_and_save() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-worker-create"), Some(tx));
    state.route = Route::Workers;
    let ed = &mut state.entity_editor;
    ed.start_create("worker", None, None);
    ed.identifier = "runner".into();
    ed.create_step = CreateEntityStep::Form;
    ed.form_value = json!({
        "kind": "local", "max_concurrent_attempts": 2, "destination": "stale@host",
        "worker_url": "https://stale.example"
    });

    let mut rt = Runtime::new(state, workers_list, (1120.0, 820.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    rt.click("worker-paused-runner");
    rt.frame(1.0 / 60.0);
    for now in [0.0, 0.4] {
        crate::ui::settings::editor::poll_draft(&mut rt.state, now, &mut rune::Tx::at(now));
    }
    let AppCommand::CheckConfigurationDraft {
        draft: ConfigurationDraft::Form { value },
        ..
    } = rx.try_recv().expect("draft")
    else {
        panic!("expected a form draft");
    };
    let expected = json!({
        "name": "runner", "kind": "local", "max_concurrent_attempts": 2, "paused": true
    });
    assert_eq!(value, expected);
    assert_eq!(save_runner(&mut rt, &mut rx), expected);
}

fn save_tailnet_worker_after_click(control: &str) -> Value {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-worker-tailnet"), Some(tx));
    state.route = Route::WorkerDetail {
        worker: "runner".into(),
    };
    let ed = &mut state.entity_editor;
    ed.kind = "worker".into();
    ed.identifier = "runner".into();
    ed.editing = true;
    ed.form_value = json!({
        "name": "runner", "kind": "ssh", "max_concurrent_attempts": 3, "paused": true,
        "root": "/srv", "destination": "remote", "port": 22, "identity_file": "key",
        "min_free_disk_gib": 15, "container": {"cpus": 2},
        "gateway": {"domain": "gw.internal", "destination": "gw", "admin_token_env": "ADMIN"},
        "tailnet": {"gateway_address": "100.64.0.1"}
    });
    ed.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("worker", "runner"),
        value: ed.form_value.clone(),
        text: "name: runner\nkind: ssh\n".into(),
        number: 2,
        quarantine: None,
        can: None,
    });

    fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        col()
            .w(1040.0)
            .h(2600.0)
            .child(detail_view(state, "runner", &state.theme, &mut Vec::new()))
    }
    let mut rt = Runtime::new(state, view, (1040.0, 2600.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    rt.click(control);
    rt.frame(1.0 / 60.0);
    save_runner(&mut rt, &mut rx)
}

#[test]
fn switching_from_ssh_to_local_keeps_shared_fields_and_drops_ssh_configuration() {
    assert_eq!(
        save_tailnet_worker_after_click("worker-kind-runner/segment0"),
        json!({
            "name": "runner", "kind": "local", "max_concurrent_attempts": 3, "paused": true
        })
    );
}

#[test]
fn disabling_gateway_drops_worker_tailnet_and_keeps_ssh_destination() {
    let saved = save_tailnet_worker_after_click("worker-gateway-toggle-runner");
    assert_eq!(saved["destination"], "remote");
    assert!(saved.get("gateway").is_none());
    assert!(saved.get("tailnet").is_none());
}

#[test]
fn choosing_provisioner_drops_worker_tailnet_and_keeps_gateway() {
    let saved = save_tailnet_worker_after_click("worker-ssh-mode-runner/segment2");
    assert_eq!(saved["provisioner"]["provider"], "boat");
    assert_eq!(saved["gateway"]["domain"], "gw.internal");
    assert!(saved.get("tailnet").is_none());
}

fn workers_list(state: &AppState, _cx: &mut Cx<AppState>) -> El {
    col()
        .w(1120.0)
        .h(820.0)
        .child(list_view(state, &state.theme, &mut Vec::new()))
}

#[test]
fn workers_list_renders_slots_preflight_button_and_removed_workers() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-workers-list-test"), Some(tx));
    state.route = Route::Workers;
    state.workers_ui.data = Some(WorkersResponse {
        workers: vec![WorkerConfigurationView {
            name: "local".to_owned(),
            kind: "local".to_owned(),
            max_concurrent_attempts: 2,
            paused: false,
            slots: Some(WorkerSlots {
                capacity: 2,
                leased: 0,
            }),
            prerequisites: Some(PreflightCheckView::Passed {
                checked_at: "2026-12-10T10:00:00Z".to_owned(),
            }),
            ..WorkerConfigurationView::default()
        }],
        removed_workers: vec![RemovedWorkerView {
            name: "retired-1".to_owned(),
            running: 1,
        }],
    });

    let mut rt = Runtime::new(state, workers_list, (1120.0, 820.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("This machine")));
    assert!(texts.iter().any(|t| t.contains("0 / 2")));
    assert!(texts.iter().any(|t| t.contains("Passed")));
    assert!(texts.iter().any(|t| t.contains("Removed workers")));
    assert!(texts.iter().any(|t| t.contains("retired-1")));
    let elements = rt.elements();
    let left = |text: &str| {
        elements
            .iter()
            .find(|el| el.text.as_deref() == Some(text))
            .unwrap_or_else(|| panic!("missing {text}"))
            .rect[0]
    };
    assert_eq!(left("local"), left("Worker"));
    assert_eq!(left("This machine"), left("Location"));
    for help in ["local", "This machine", "retired-1"] {
        assert!(
            elements.iter().any(|el| el.help.as_deref() == Some(help)),
            "Missing {help}"
        );
    }

    let preflight = keyed(&elements, "list-preflight-btn-local");
    assert_eq!(preflight.role, "button");
    assert!(
        ancestors(&elements, preflight).all(|i| elements[i].role != "button"),
        "Run preflight must be outside the worker navigation button"
    );

    // Click Run preflight without navigating away
    rt.click("list-preflight-btn-local");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, Route::Workers);
    match rx.try_recv().expect("expected RunWorkerPreflight") {
        AppCommand::RunWorkerPreflight { worker } => assert_eq!(worker, "local"),
        _ => panic!("expected RunWorkerPreflight"),
    }
}

/// Shows a read of the Workers page and a read of **Needs attention**.
fn show_reads(
    rt: &mut Runtime<AppState>,
    draining: &[(&str, u64)],
    needs_you: Vec<NeedView>,
    dismissed_needs: Vec<NeedView>,
) {
    let workers = rt.state.workers_ui.data.as_ref().expect("workers");
    let draining = draining.iter().map(|&(name, running)| RemovedWorkerView {
        name: name.to_owned(),
        running,
    });
    let workers = BackendEvent::WorkersLoaded(Ok(WorkersResponse {
        workers: workers.workers.clone(),
        removed_workers: draining.collect(),
    }));
    let attention = BackendEvent::AttentionLoaded {
        needs_you,
        dismissed_needs,
    };
    for event in [workers, attention] {
        rt.update(|s, tx| s.apply_backend_event(event, tx));
    }
    rt.frame(1.0 / 60.0);
    rt.settle_all();
}

/// Clicks `key` and returns whether a confirmation that names `retired-1` is open, and the
/// operations that were sent.
fn click_and_collect(
    rt: &mut Runtime<AppState>,
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    key: &str,
) -> (bool, Vec<(String, Value)>) {
    rt.click(key);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    let asked = rt.find("operation-confirm-submit-btn").is_some();
    let elements = rt.elements();
    let mut shown = elements.iter().filter(|el| !el.exiting);
    let names_worker = shown.any(|el| el.text.as_deref() == Some("worker=retired-1"));
    assert_eq!(asked, names_worker, "{key}");
    let sent = std::iter::from_fn(|| rx.try_recv().ok());
    let called = sent.filter_map(|cmd| match cmd {
        AppCommand::CallOperation {
            operation,
            parameters,
            ..
        } => Some((operation, Value::Object(parameters))),
        _ => None,
    });
    (asked, called.collect())
}

/// Catches a removed worker that has no usable Discard leftovers after its last attempt, when the
/// Workers read no longer lists it, and a discard, which deletes work, that runs without the
/// member's consent, for another worker than the one they were asked about, while an attempt still
/// runs, or twice.
#[test]
fn a_removed_worker_can_be_discarded_once_after_its_last_attempt_ends() {
    const DISCARD: &str = "removed-worker-discard-retired-1";
    let entry = |running| removed_worker("need-retired", "retired-1", running);
    for dismissed in [false, true] {
        let (mut rt, mut rx) = crate::ui::tests::build_scene_runtime("workers");
        // Tall enough for the last card of the page.
        rt.set_viewport((1360.0, 2400.0), 1.0);
        let lists = |need| {
            if dismissed {
                (vec![], vec![need])
            } else {
                (vec![need], vec![])
            }
        };
        let rows = |rt: &Runtime<AppState>| {
            let elements = rt.elements();
            let named = |el: &&rune::ElementInfo| {
                !el.exiting && el.key.as_deref() == Some("removed-worker-retired-1")
            };
            elements.iter().filter(named).count()
        };
        show_reads(&mut rt, &[], vec![], vec![]);
        assert_eq!(rows(&rt), 0);

        // The last two cases are the two orders in which the reads can see the last attempt end.
        for (draining, running) in [(Some(2), 2), (None, 1), (Some(1), 0)] {
            let draining: Vec<_> = draining
                .map(|leased| ("retired-1", leased))
                .into_iter()
                .collect();
            let (active, hidden) = lists(entry(running));
            show_reads(&mut rt, &draining, active, hidden);
            assert_eq!(rows(&rt), 1);
            assert!(is_disabled(&rt, DISCARD), "{draining:?}, {running}");
            let clicked = click_and_collect(&mut rt, &mut rx, DISCARD);
            assert_eq!(clicked, (false, vec![]), "{draining:?}, {running}");
        }

        let (active, hidden) = lists(entry(0));
        show_reads(&mut rt, &[], active, hidden);
        assert_eq!(rows(&rt), 1);
        let mut click = |key: &str| click_and_collect(&mut rt, &mut rx, key);
        assert_eq!(click(DISCARD), (true, vec![]));
        assert_eq!(click("operation-confirm-cancel-btn"), (false, vec![]));
        assert_eq!(click(DISCARD), (true, vec![]));
        let call = (
            "usine.discard_leftovers".to_owned(),
            json!({"worker": "retired-1"}),
        );
        assert_eq!(click("operation-confirm-submit-btn"), (false, vec![call]));
        // It still runs.
        assert_eq!(click(DISCARD), (false, vec![]));
    }
}

/// Catches Discard leftovers offered to a member whom the server refuses it.
#[test]
fn a_refused_discard_of_a_removed_worker_shows_the_reason() {
    let refusal = "Only an admin can discard leftovers.";
    let (mut rt, mut rx) = crate::ui::tests::build_scene_runtime("workers");
    rt.set_viewport((1360.0, 2400.0), 1.0);
    let mut entry = removed_worker("need-retired", "retired-1", 0);
    entry.raw["notice"]["actions"][0]["can"] =
        json!({"allowed": false, "reason": {"code": "access.denied", "message": refusal}});
    show_reads(&mut rt, &[], vec![entry], vec![]);
    let discard = "removed-worker-discard-retired-1";
    assert!(is_disabled(&rt, discard));
    let help = keyed(&rt.elements(), discard).help.clone();
    assert_eq!(help.as_deref(), Some(refusal));
    let clicked = click_and_collect(&mut rt, &mut rx, discard);
    assert_eq!(clicked, (false, vec![]));
}

/// Catches a worker that seems to be discarded while its entry is only being dismissed, and a
/// refused discard that doesn't say why or whose error covers the worker's name.
#[test]
fn a_removed_worker_shows_a_pending_discard_and_its_error_only_for_a_discard() {
    let entry = removed_worker("need-retired", "retired-1", 0);
    let dismissal = NeedAction::Dismiss {
        id: entry.attention_id(),
        revision: entry.attention_revision(),
        run_id: None,
    };
    let (mut rt, mut rx) = crate::ui::tests::build_scene_runtime("workers");
    show_reads(&mut rt, &[], vec![entry], vec![]);
    // Tall enough for the last card of the page.
    rt.set_viewport((1360.0, 2400.0), 1.0);
    assert!(rt.state.start_need_action(dismissal));
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    let button = "removed-worker-discard-retired-1";
    let spins = |rt: &Runtime<AppState>| {
        let elements = rt.elements();
        let mut inside = elements.iter().filter(|el| el.path.contains(button));
        inside.any(|el| el.key.as_deref() == Some("usine-tile-0"))
    };
    let label = |rt: &Runtime<AppState>| keyed(&rt.elements(), button).label.clone();
    assert!(is_disabled(&rt, button));
    assert_eq!(label(&rt).as_deref(), Some("Discard leftovers"));
    assert!(!spins(&rt));

    rt.state.pending_needs.clear();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click(button);
    rt.settle_all();
    while rx.try_recv().is_ok() {}
    rt.click("operation-confirm-submit-btn");
    let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
        panic!("expected the discard");
    };
    rt.frame(1.0 / 60.0);
    assert!(is_disabled(&rt, button));
    assert!(spins(&rt));

    let error = "The worker is busy. ".repeat(20);
    let beside = rt.find(button).expect("the button").1;
    let refused = BackendEvent::OperationResult {
        request_id,
        operation: "usine.discard_leftovers".into(),
        label: "Discard leftovers".into(),
        result: Err(error.clone()),
    };
    rt.update(|s, tx| s.apply_backend_event(refused, tx));
    rt.frame(1.0 / 60.0);
    assert!(!is_disabled(&rt, button));
    let elements = rt.elements();
    let mut alerts = elements.iter().filter(|el| el.role == "alert");
    assert!(alerts.any(|el| el.text.as_deref() == Some(error.as_str())));
    // A long error moves the button below the worker instead of over its name.
    assert!(rt.find(button).expect("the button").1 > beside + 10.0);
}

#[test]
fn worker_page_shows_live_machines_and_findings_beside_the_form() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-worker-detail-test"), Some(tx));
    state.route = Route::WorkerDetail {
        worker: "eu-1".to_owned(),
    };
    state.capabilities = ConfigurationCapabilitiesView {
        harnesses: vec!["harness-a".to_owned()],
        harness_details: vec![HarnessPresentationView {
            id: "harness-a".to_owned(),
            label: "Harness Alpha".to_owned(),
            mark: None,
            handoff: None,
            own_tools: None,
        }],
        ..ConfigurationCapabilitiesView::default()
    };
    state.workers_ui.data = Some(WorkersResponse {
        workers: vec![WorkerConfigurationView {
            name: "eu-1".to_owned(),
            kind: "ssh".to_owned(),
            max_concurrent_attempts: 2,
            paused: true,
            root: Some("/srv/usine".to_owned()),
            container: Some(ContainerView {
                image: None,
                cpus: Some(2.0),
                memory_mib: None,
                pids: None,
                shm_size_mib: None,
                tmpfs_size_mib: None,
            }),
            container_limits: Some(ContainerLimitsView {
                cpus: 2.0,
                memory_mib: 4096,
                pids: 512,
                shm_size_mib: None,
                tmpfs_size_mib: None,
            }),
            provisioner: Some(json!({
                "_tag": "hetzner",
                "tokenEnv": "HETZNER_TOKEN",
                "serverType": "cx33",
                "location": "nbg1",
                "image": "debian-13",
                "sshKey": "usine-key",
                "apiKeys": { "provider-x": "PROVIDER_X_KEY" }
            })),
            machines: vec![MachineView {
                worker: "eu-1".to_owned(),
                provider: "hetzner".to_owned(),
                state: "ready".to_owned(),
                id: Some("srv-52341896".to_owned()),
                run_id: Some("run-1234567890".to_owned()),
                attempt_id: Some("att-1".to_owned()),
                since: "2026-12-10T10:00:00Z".to_owned(),
                attempts: 2,
            }],
            provisioning: Some(ProvisioningPauseView {
                reason: "quota".to_owned(),
                message: "Server quota reached".to_owned(),
                failures: 2,
                failed_at: "2026-12-10T10:05:00Z".to_owned(),
                retry_at: "2026-12-10T10:10:00Z".to_owned(),
                blocked: true,
            }),
            slots: Some(WorkerSlots {
                capacity: 2,
                leased: 1,
            }),
            prerequisites: Some(PreflightCheckView::Passed {
                checked_at: "2026-12-10T09:00:00Z".to_owned(),
            }),
            harnesses: vec![HarnessPreflightView {
                harness: "harness-a".to_owned(),
                check: PreflightCheckView::Failed {
                    checked_at: "2026-12-10T09:00:00Z".to_owned(),
                    capability: Some("harness-login".to_owned()),
                    message: "Login expired".to_owned(),
                },
            }],
            findings: vec!["dmesg unreadable".to_owned()],
            ..WorkerConfigurationView::default()
        }],
        removed_workers: Vec::new(),
    });
    state.entity_editor.kind = "worker".to_owned();
    state.entity_editor.identifier = "eu-1".to_owned();
    state.entity_editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("worker", "eu-1"),
        value: json!({
            "name": "eu-1",
            "kind": "ssh",
            "max_concurrent_attempts": 2,
            "paused": true,
            "root": "/srv/usine"
        }),
        text: "name: eu-1\nkind: ssh\n".to_owned(),
        number: 7,
        quarantine: None,
        can: None,
    });
    state.entity_editor.form_value = state
        .entity_editor
        .entity
        .as_ref()
        .expect("entity")
        .value
        .clone();

    fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col()
            .w(1040.0)
            .h(1200.0)
            .child(detail_view(state, "eu-1", &state.theme, &mut overlays))
    }

    let mut rt = Runtime::new(state, view, (1040.0, 1200.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("1/2 slots in use")));
    assert!(texts.iter().any(|t| t.contains("srv-52341896")));
    assert!(texts.iter().any(|t| t.contains("Server quota reached")));
    assert!(texts.iter().any(|t| t.contains("Harness Alpha")));
    assert!(texts.iter().any(|t| t.contains("Failed: harness login")));
    assert!(texts.iter().any(|t| t.contains("dmesg unreadable")));

    // Clicking active run opens run drawer
    assert!(
        rt.elements()
            .iter()
            .any(|el| el.help.as_deref() == Some("2026-12-10T10:00:00Z"))
    );
    rt.click("worker-machine-run-eu-1-0");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-1234567890")
    );
    match std::iter::from_fn(|| rx.try_recv().ok())
        .find(|cmd| !matches!(cmd, AppCommand::HoverDetail { .. }))
        .expect("expected OpenRun")
    {
        AppCommand::OpenRun { run_id, .. } => assert_eq!(run_id, "run-1234567890"),
        _ => panic!("expected OpenRun"),
    }
}

#[test]
fn worker_detail_edit_switches_to_cloudflare_and_suggests_dynamic_providers() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-worker-edit-test"), Some(tx));
    state.route = Route::WorkerDetail {
        worker: "cf-sandbox".to_owned(),
    };
    state.providers = Some(usine_rune_core::api::types::ProviderStatusView {
        targets: vec![usine_rune_core::api::types::ProviderTargetView {
            target: "local".to_owned(),
            label: "Local".to_owned(),
            providers: vec![usine_rune_core::api::types::ProviderEntryView {
                provider: "vendor-a".to_owned(),
                id: "vendor-a".to_owned(),
                label: "Vendor A".to_owned(),
                accepts: usine_rune_core::api::types::ProviderAccepts {
                    api_key: true,
                    login: None,
                },
                mark: None,
                credential: None,
                expires_at: None,
                last_refresh: None,
                refreshable: None,
                error: None,
            }],
            error: None,
        }],
        logins: Vec::new(),
    });
    state.entity_editor.kind = "worker".to_owned();
    state.entity_editor.identifier = "cf-sandbox".to_owned();
    state.entity_editor.editing = true;
    state.entity_editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("worker", "cf-sandbox"),
        value: json!({
            "name": "cf-sandbox",
            "kind": "local",
            "max_concurrent_attempts": 1
        }),
        text: "name: cf-sandbox\nkind: local\n".to_owned(),
        number: 2,
        quarantine: None,
        can: None,
    });
    state.entity_editor.form_value = json!({
        "name": "cf-sandbox",
        "kind": "local",
        "max_concurrent_attempts": 1
    });

    fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col().w(1040.0).h(1400.0).child(detail_view(
            state,
            "cf-sandbox",
            &state.theme,
            &mut overlays,
        ))
    }

    let mut rt = Runtime::new(state, view, (1040.0, 1400.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    // Switch worker kind from Local to Cloudflare
    rt.click("worker-kind-cf-sandbox/segment2");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.entity_editor.form_value["kind"],
        json!("cloudflare")
    );

    // Dynamic provider from `state.providers` is suggested and clickable
    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("Vendor A (vendor-a)")));

    // Seed required Cloudflare fields + click dynamic suggestion + add env var + save
    rt.click("worker-cf-prov-sug-cf-sandbox-0");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state
            .entity_editor
            .form_input("worker.cf.new_provider")
            .text,
        "vendor-a"
    );
    rt.state.entity_editor.form_inputs.insert(
        "worker.cf.new_env".to_owned(),
        rune::TextEdit::new("VENDOR_A_KEY"),
    );
    rt.state.entity_editor.form_value["worker_url"] =
        json!("https://cf-sandbox.example.workers.dev");
    rt.state.entity_editor.form_value["access_client_id_env"] = json!("CF_ID");
    rt.state.entity_editor.form_value["access_client_secret_env"] = json!("CF_SECRET");
    rt.state.entity_editor.form_value["image"] = json!("worker_img");
    rt.state.entity_editor.form_value["region"] = json!("eu");
    rt.state.entity_editor.form_value["llm_providers"] = json!([
        {"provider": "vendor-a", "api_key_env": "OLD_KEY", "quota": 10}
    ]);
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    rt.click("worker-cf-prov-add-cf-sandbox");
    rt.frame(1.0 / 60.0);
    rt.click("entity-save-worker-cf-sandbox");
    rt.frame(1.0 / 60.0);

    match rx.try_recv().expect("expected SaveConfigurationEntity") {
        AppCommand::SaveConfigurationEntity {
            kind,
            identifier,
            replacement,
        } => {
            assert_eq!(kind, "worker");
            assert_eq!(identifier, "cf-sandbox");
            let val = replacement.value.expect("worker json");
            assert!(val.get("paused").is_none());
            assert_eq!(val["region"], "eu");
            assert_eq!(
                val["llm_providers"],
                json!([{ "provider": "vendor-a", "api_key_env": "VENDOR_A_KEY", "quota": 10 }])
            );
        }
        _ => panic!("expected SaveConfigurationEntity"),
    }
}

#[test]
fn workers_toggles_prune_stale_form_inputs_and_invalid_numeric_blocks_save() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-worker-m3-m1"), Some(tx));
    state.route = Route::WorkerDetail {
        worker: "ssh-box".to_owned(),
    };
    state.entity_editor.kind = "worker".to_owned();
    state.entity_editor.identifier = "ssh-box".to_owned();
    state.entity_editor.editing = true;
    let initial_val = json!({
        "name": "ssh-box",
        "kind": "ssh",
        "max_concurrent_attempts": 2,
        "destination": "usine@ssh-box.internal",
        "port": 22,
        "gateway": {
            "domain": "gw.internal",
            "destination": "gw@gw.internal",
            "admin_port": 8443,
            "admin_token_env": "GW_TOKEN",
            "llm_providers": []
        },
        "provisioner": {
            "provider": "boat",
            "size": "default",
            "token_env": "BOAT_TOKEN",
            "tailnet": { "gateway_address": "100.64.0.1", "client_id_env": "TS_ID", "client_secret_env": "TS_SECRET" }
        }
    });
    state.entity_editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("worker", "ssh-box"),
        value: initial_val.clone(),
        text: "name: ssh-box\nkind: ssh\n".to_owned(),
        number: 5,
        quarantine: None,
        can: None,
    });
    state.entity_editor.form_value = initial_val;
    state.entity_editor.form_inputs.insert(
        "worker.gateway.domain".to_owned(),
        rune::TextEdit::new("stale-gw.internal"),
    );
    state.entity_editor.form_inputs.insert(
        "worker.provisioner.tailnet.gateway_address".to_owned(),
        rune::TextEdit::new("100.64.9.9"),
    );
    state.entity_editor.form_inputs.insert(
        "worker.provisioner.token_env".to_owned(),
        rune::TextEdit::new("STALE_BOAT_TOKEN"),
    );

    fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col()
            .w(1040.0)
            .h(2600.0)
            .child(detail_view(state, "ssh-box", &state.theme, &mut overlays))
    }

    let mut rt = Runtime::new(state, view, (1040.0, 2600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    // M3: Toggling tailnet OFF prunes `worker.provisioner.tailnet.*` from form_inputs.
    rt.click("worker-prov-tailnet-ssh-box");
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state
            .entity_editor
            .form_inputs
            .contains_key("worker.provisioner.tailnet.gateway_address"),
        "toggling tailnet off must prune stale tailnet form_inputs"
    );

    // M3: Toggling gateway OFF prunes `worker.gateway.*` from form_inputs.
    rt.click("worker-gateway-toggle-ssh-box");
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state
            .entity_editor
            .form_inputs
            .contains_key("worker.gateway.domain"),
        "toggling gateway off must prune stale gateway form_inputs"
    );

    // M3: Switching provisioner provider prunes `worker.provisioner.*` from form_inputs.
    rt.click("worker-ssh-mode-ssh-box/segment1");
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state
            .entity_editor
            .form_inputs
            .contains_key("worker.provisioner.token_env"),
        "switching provisioner provider must prune stale provisioner form_inputs"
    );

    // m1: Switch to existing-machine SSH and verify invalid numeric text is preserved & blocks Save.
    rt.click("worker-ssh-mode-ssh-box/segment0");
    rt.frame(1.0 / 60.0);
    rt.state.entity_editor.form_value["max_concurrent_attempts"] = json!("not-a-number");
    rt.state.entity_editor.form_value["port"] = json!("abc");
    let built = build_worker_json(
        &rt.state.entity_editor.form_value,
        "ssh-box",
        WorkerMode::Edit,
    );
    assert_eq!(built["max_concurrent_attempts"], json!("not-a-number"));
    assert_eq!(built["port"], json!("abc"));

    let problems = validate_worker_numeric_fields(&rt.state.entity_editor.form_value, "ssh-box");
    assert!(
        !problems.is_empty(),
        "invalid numeric fields must produce validation problems"
    );
    assert!(
        problems
            .iter()
            .any(|p| p.path == vec![json!("max_concurrent_attempts")])
    );
    assert!(problems.iter().any(|p| p.path == vec![json!("port")]));

    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("entity-save-worker-ssh-box");
    rt.frame(1.0 / 60.0);
    assert!(
        rx.try_recv().is_err(),
        "save must be blocked when numeric worker fields are invalid"
    );
    assert!(matches!(
        rt.state.entity_editor.write_error,
        Some(ConfigurationWriteError::ConfigurationInvalid { .. })
    ));
}

/// Catches a digest that only the form or only the read-only facts show, and a row without one.
#[test]
fn worker_page_shows_the_digest_of_the_attempt_image_if_there_is_one() {
    let digest = format!("sha256:{}", "4b".repeat(32));
    for editable in [true, false] {
        for reported in [Some(digest.clone()), None] {
            let shown = reported.is_some();
            let (rt, _sent) = mount_scene("worker-detail", (1360.0, 2400.0), |s| {
                if !editable {
                    let entity = s.entity_editor.entity.as_mut().expect("entity");
                    entity.can = Some(ConfigurationEntityCan::default());
                }
                let data = s.workers_ui.data.as_mut().expect("workers");
                let worker = data.workers.iter_mut().find(|w| w.name == "eu-hetzner-1");
                worker.expect("worker").image_digest = reported;
            });
            let texts = collect_texts(&rt);
            let has = |text: &str| texts.iter().any(|t| t == text);
            assert!(has("Container image"), "editable: {editable}");
            // Only the form has this field, so each pass covers the view that it names.
            assert_eq!(has("Process limit (PIDs)"), editable);
            assert_eq!(has("Image digest"), shown, "editable: {editable}");
            assert_eq!(has(&digest), shown, "editable: {editable}");
        }
    }
}
