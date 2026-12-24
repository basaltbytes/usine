//! Overview, the sidebar, and the worker's page give a worker the same status.

use rune::{Color, Runtime};
use usine_rune_core::api::types::{
    PreflightCheckView, ProvisioningPauseView, UpgradeWaitView, WorkerConfigurationView,
    WorkerDeskView,
};

use crate::state::{AppState, Route};
use crate::theme::UsineColors;
use crate::ui::tests::open_page;
use crate::ui::tests_design::ancestors;
use crate::ui::tests_layout::{accessibility_node, mount_scene};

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

fn show(rt: &mut Runtime<AppState>, route: Route) {
    open_page(&mut rt.state, route);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
}

/// The texts in the row `key`, with their colors.
fn words(rt: &Runtime<AppState>, key: &str) -> Vec<(String, Color)> {
    let elements = rt.elements();
    let inside = |el: &&rune::ElementInfo| {
        ancestors(&elements, el).any(|i| elements[i].key.as_deref() == Some(key))
    };
    let texts = elements.iter().filter(inside);
    texts
        .filter_map(|el| Some((el.text.clone()?, el.text_color?)))
        .collect()
}

/// Checks `label` and `tone` in the sidebar, on the worker's page, and in Overview.
fn assert_status(mut rt: Runtime<AppState>, label: &str, tone: Color) {
    let row = format!("nav-worker-{WORKER}");
    for route in [None, Some(Route::Overview)] {
        let on_page = route.is_none();
        if let Some(route) = route {
            show(&mut rt, route);
        }
        let sidebar = accessibility_node(&rt, &row);
        assert_eq!(sidebar["description"], format!("{label}, 4 slots"));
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
    let ended = |worker: &mut WorkerConfigurationView, desk: &mut WorkerDeskView| {
        worker.preflight_running = true;
        desk.preflight = passed("2026-12-10T17:55:00Z");
    };
    assert_status(mount(ended), "Ready", UsineColors::mocha().run_succeeded);
    let rt = mount(ended);
    let texts = rt.elements().into_iter().filter_map(|el| el.text);
    let button: Vec<_> = texts
        .filter(|t| t.starts_with("Run") && t.contains("preflight"))
        .collect();
    assert_eq!(button, ["Run preflight"]);
}

#[test]
fn the_worker_list_shows_the_newest_preflight() {
    let mut rt = mount(|_, desk| {
        desk.preflight = Some(PreflightCheckView::Failed {
            checked_at: "2026-12-10T17:55:00Z".to_owned(),
            capability: None,
            message: "git is missing".to_owned(),
        });
    });
    show(&mut rt, Route::Workers);
    let row = words(&rt, &format!("worker-row-{WORKER}"));
    assert!(row.iter().any(|(text, _)| text == "Failed"), "{row:?}");
}

#[test]
fn the_worker_list_names_an_upgrade_wait() {
    let mut rt = mount(|_, desk| desk.upgrade_wait = upgrade());
    show(&mut rt, Route::Workers);
    let row = words(&rt, &format!("worker-row-{WORKER}"));
    let label = "Waiting for the upgrade restart to 0.42.0".to_owned();
    let tone = UsineColors::mocha().run_waiting;
    assert!(row.contains(&(label, tone)), "{row:?}");
}

#[test]
fn a_machine_check_failure_that_the_next_machine_cleared_does_not_outlast_the_desk() {
    let colors = UsineColors::mocha();
    // The server restores the check from before the failure. Overview reads only the desk again.
    for (restored, label, tone, overview) in [
        (
            passed(CHECKED),
            "Ready",
            colors.run_succeeded,
            "Preflight passed",
        ),
        (None, "Not checked", colors.text_muted, "Not checked"),
    ] {
        let mut rt = mount(|worker, desk| {
            worker.prerequisites = Some(PreflightCheckView::Failed {
                checked_at: "2026-12-10T17:55:00Z".to_owned(),
                capability: Some("disk".to_owned()),
                message: "Disk full".to_owned(),
            });
            desk.preflight = restored.clone();
        });
        show(&mut rt, Route::Overview);
        let sidebar = accessibility_node(&rt, &format!("nav-worker-{WORKER}"));
        assert_eq!(sidebar["description"], format!("{label}, 4 slots"));
        let line = format!("workers-line-{WORKER}");
        assert_eq!(dot(&rt, &line), tone, "{label}");
        let words = words(&rt, &line);
        assert!(
            words.iter().any(|(text, _)| text.starts_with(overview)),
            "{words:?}"
        );
    }
}

#[test]
fn overview_says_in_words_what_the_dot_shows() {
    let colors = UsineColors::mocha();
    type Change = fn(&mut WorkerConfigurationView, &mut WorkerDeskView);
    let cases: [(Change, &str, Color); 4] = [
        (
            |worker, _| worker.preflight_running = true,
            "Running preflight",
            colors.run_active,
        ),
        (|_, desk| desk.paused = true, "Paused", colors.warning),
        (
            |_, desk| {
                desk.preflight = Some(PreflightCheckView::Deferred {
                    checked_at: "2026-12-10T17:55:00Z".to_owned(),
                    message: String::new(),
                });
            },
            "Preflight deferred",
            colors.info,
        ),
        (
            |_, desk| desk.preflight = failed(),
            "Preflight failed",
            colors.run_failed,
        ),
    ];
    for (change, label, tone) in cases {
        let mut rt = mount(change);
        show(&mut rt, Route::Overview);
        let line = format!("workers-line-{WORKER}");
        assert_eq!(dot(&rt, &line), tone, "{label}");
        let words = words(&rt, &line);
        assert!(words.contains(&(label.to_owned(), tone)), "{words:?}");
        let passed = words.iter().any(|(text, _)| text.contains("passed"));
        assert_eq!(passed, label == "Paused", "{words:?}");
    }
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
