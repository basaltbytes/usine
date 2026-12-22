//! Overview, the sidebar, and the worker's page give a worker the same status.

use rune::{Color, Runtime};
use serde_json::Value;
use usine_rune_core::api::types::{
    PreflightCheckView, ProvisioningPauseView, UpgradeWaitView, WorkerConfigurationView,
    WorkerDeskView,
};

use crate::state::{AppState, Route};
use crate::theme::UsineColors;
use crate::ui::tests_design::ancestors;
use crate::ui::tests_layout::mount_scene;

const WORKER: &str = "eu-hetzner-1";
const CHECKED: &str = "2026-12-10T17:49:00Z";

fn passed(checked_at: &str) -> Option<PreflightCheckView> {
    Some(PreflightCheckView::Passed {
        checked_at: checked_at.to_owned(),
    })
}

fn failed() -> Option<PreflightCheckView> {
    Some(PreflightCheckView::Failed {
        checked_at: CHECKED.to_owned(),
        capability: None,
        message: "git is missing".to_owned(),
    })
}

fn upgrade() -> Option<UpgradeWaitView> {
    Some(UpgradeWaitView {
        target: "0.42.0".to_owned(),
        since: CHECKED.to_owned(),
    })
}

fn pause(blocked: bool) -> Option<ProvisioningPauseView> {
    Some(ProvisioningPauseView {
        reason: "quota".to_owned(),
        message: "Quota reached".to_owned(),
        failures: 2,
        failed_at: CHECKED.to_owned(),
        retry_at: CHECKED.to_owned(),
        blocked,
    })
}

/// A ready worker that the configuration and the desk both list, after `change`.
fn mount(change: impl Fn(&mut WorkerConfigurationView, &mut WorkerDeskView)) -> Runtime<AppState> {
    mount_scene("worker-detail", (1360.0, 1400.0), |s| {
        let mut desk = s.desk.workers[0].clone();
        desk.name = WORKER.to_owned();
        desk.preflight = passed(CHECKED);
        let configured = s.configuration.as_mut().map(|c| &mut c.workers);
        let listed = s.workers_ui.data.as_mut().map(|data| &mut data.workers);
        for workers in [configured, listed].into_iter().flatten() {
            let worker = workers.iter_mut().find(|w| w.name == WORKER);
            let worker = worker.expect("worker");
            worker.prerequisites = passed(CHECKED);
            worker.harnesses.clear();
            worker.provisioning = None;
            change(worker, &mut desk);
        }
        s.desk.workers = vec![desk];
    })
    .0
}

fn dot(rt: &Runtime<AppState>, row: &str) -> Color {
    let elements = rt.elements();
    let dot = elements.iter().find(|el| {
        el.fill.a > 0.0
            && el.rect[2] <= 8.0
            && ancestors(&elements, el).any(|i| elements[i].key.as_deref() == Some(row))
    });
    dot.unwrap_or_else(|| panic!("no dot in {row}")).fill
}

fn description(node: &Value, key: &str) -> Option<String> {
    if node["key"] == key {
        return node["description"].as_str().map(str::to_owned);
    }
    let mut children = node["children"].as_array()?.iter();
    children.find_map(|child| description(child, key))
}

/// Checks `label` and `tone` in the sidebar, on the worker's page, and in Overview.
fn assert_status(mut rt: Runtime<AppState>, label: &str, tone: Color) {
    let row = format!("nav-worker-{WORKER}");
    for route in [None, Some(Route::Overview)] {
        let on_page = route.is_none();
        if let Some(route) = route {
            rt.state.navigate(route);
            rt.invalidate();
            rt.frame(1.0 / 60.0);
        }
        rt.settle_all();
        let sidebar = description(&rt.accessibility_json(), &row).expect("sidebar row");
        assert_eq!(sidebar, format!("{label}, 4 slots"));
        assert_eq!(dot(&rt, &row), tone, "sidebar dot");
        if on_page {
            let elements = rt.elements();
            let text = elements
                .iter()
                .filter(|el| el.path.contains("/worker-live-status/"))
                .find_map(|el| el.text.as_deref());
            assert_eq!(text, Some(label));
            assert_eq!(dot(&rt, "worker-live-status"), tone, "page dot");
        } else {
            let overview = dot(&rt, &format!("workers-line-{WORKER}"));
            assert_eq!(overview, tone, "Overview dot");
        }
    }
}

#[test]
fn a_worker_that_waits_for_an_upgrade_is_not_ready() {
    let rt = mount(|_, desk| desk.upgrade_wait = upgrade());
    let label = "Waiting for the upgrade restart to 0.42.0";
    assert_status(rt, label, UsineColors::mocha().run_waiting);
}

#[test]
fn an_upgrade_wait_does_not_hide_a_failed_preflight() {
    let rt = mount(|worker, desk| {
        worker.prerequisites = failed();
        desk.preflight = failed();
        desk.upgrade_wait = upgrade();
    });
    assert_status(rt, "Preflight failed", UsineColors::mocha().run_failed);
}

#[test]
fn a_running_preflight_shows_wherever_the_worker_does() {
    let rt = mount(|worker, _| worker.preflight_running = true);
    assert_status(rt, "Running preflight", UsineColors::mocha().run_active);
}

#[test]
fn a_preflight_that_ended_after_the_configuration_loaded_no_longer_runs() {
    let rt = mount(|worker, desk| {
        worker.preflight_running = true;
        desk.preflight = passed("2026-12-10T17:55:00Z");
    });
    assert_status(rt, "Ready", UsineColors::mocha().run_succeeded);
}

#[test]
fn a_paused_worker_is_paused_whatever_its_preflight_found() {
    let rt = mount(|worker, desk| {
        worker.paused = true;
        worker.prerequisites = failed();
        desk.paused = true;
        desk.preflight = failed();
    });
    assert_status(rt, "Paused", UsineColors::mocha().warning);
}

#[test]
fn a_creation_pause_is_a_failure_only_while_it_blocks_machines() {
    let colors = UsineColors::mocha();
    for (blocked, label, tone) in [
        (true, "Machine creation failed", colors.run_failed),
        (false, "Ready", colors.run_succeeded),
    ] {
        let rt = mount(|worker, desk| {
            worker.provisioning = pause(blocked);
            desk.provisioning = pause(blocked);
        });
        assert_status(rt, label, tone);
    }
}

#[test]
fn a_worker_that_was_never_checked_is_not_ready() {
    let rt = mount(|worker, desk| {
        worker.prerequisites = None;
        desk.preflight = None;
    });
    assert_status(rt, "Not checked", UsineColors::mocha().text_muted);
}
