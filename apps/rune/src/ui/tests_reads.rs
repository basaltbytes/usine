use rune::{Runtime, Tx};
use usine_rune_core::commands::{AppCommand, BackendEvent, ReadError};

use super::tests_layout::mount_scene;
use crate::state::{AppState, Route};

const SIZE: (f32, f32) = (1360.0, 860.0);

fn shows(rt: &Runtime<AppState>, text: &str) -> bool {
    rt.elements()
        .iter()
        .any(|e| e.text.as_deref() == Some(text))
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
}

#[test]
fn board_and_tasks_report_initial_errors_and_retry_the_matching_read() {
    for full in [false, true] {
        let scene = if full { "tasks" } else { "board" };
        let (mut rt, mut commands) = mount_scene(scene, SIZE, |s| {
            s.loaded_boards.clear();
            s.projects_full.clear();
        });
        let fail = |error| BackendEvent::ProjectLoadFailed {
            project: "core".into(),
            full,
            error,
        };
        rt.update(|s, tx| s.apply_backend_event(fail(ReadError::NotFound), tx));
        rt.frame(0.0);
        assert!(shows(&rt, "Project not found"));
        assert!(rt.find("project-load-retry-btn").is_none());
        rt.update(|s, tx| s.apply_backend_event(fail(ReadError::Failed("server busy".into())), tx));
        rt.frame(0.0);
        assert!(shows(&rt, "server busy"));
        click(&mut rt, "project-load-retry-btn");
        assert!(!shows(&rt, "server busy"));
        assert!(
            std::iter::from_fn(|| commands.try_recv().ok()).any(|cmd| match cmd {
                AppCommand::SelectProjectFull(id) => full && id == "core",
                AppCommand::SelectProject(id) => !full && id == "core",
                _ => false,
            })
        );

        let project = rt.state.project_by_id("core").unwrap().clone();
        rt.update(|s, tx| {
            s.apply_backend_event(
                if full {
                    BackendEvent::ProjectFullLoaded(project)
                } else {
                    BackendEvent::ProjectLoaded(project)
                },
                tx,
            );
            s.apply_backend_event(fail(ReadError::Failed("server busy".into())), tx);
        });
        rt.frame(0.0);
        assert!(
            rt.find(if full {
                "tasks-filter-input"
            } else {
                "board-page"
            })
            .is_some()
        );
    }
}

#[test]
fn missing_task_replaces_cached_task_and_returns_to_its_project_board() {
    let (mut rt, _) = mount_scene("task", SIZE, |s| {
        let key = s.active_task.as_ref().unwrap().key.clone();
        s.apply_backend_event(
            BackendEvent::TaskLoadFailed {
                key,
                error: ReadError::NotFound,
            },
            &mut Tx::default(),
        );
    });
    assert!(shows(&rt, "Task not found"));
    assert!(rt.find("task-detail-content").is_none());
    click(&mut rt, "task-back-to-board");
    assert_eq!(
        rt.state.route,
        Route::Board {
            project: "core".into()
        }
    );
}

#[test]
fn failed_description_keeps_the_task_and_clears_on_item_success() {
    let (mut rt, _) = mount_scene("task", SIZE, |s| {
        let key = s.active_task.as_ref().unwrap().key.clone();
        s.apply_backend_event(
            BackendEvent::TaskDescriptionFailed {
                key,
                number: 188,
                error: "GitHub unavailable".into(),
            },
            &mut Tx::default(),
        );
    });
    let message = "Could not load the description: GitHub unavailable";
    assert!(shows(&rt, message));
    assert!(rt.find("task-result-pr-188").is_some());
    assert!(rt.find("task-detail-content").is_some());
    rt.update(|s, tx| {
        let task = s.active_task.as_ref().unwrap();
        let mut item = task.item.clone().unwrap();
        item.number = 188;
        s.apply_backend_event(
            BackendEvent::TaskPrItemLoaded {
                key: task.key.clone(),
                pull_number: 188,
                item,
            },
            tx,
        );
    });
    rt.frame(0.0);
    assert!(!shows(&rt, message));
}

#[test]
fn setup_banner_opens_setup_and_tracks_overview_readiness() {
    let (mut rt, _) = mount_scene("setup-banner", SIZE, |_| {});
    assert!(shows(&rt, "GitHub not connected."));
    click(&mut rt, "finish-setup");
    assert_eq!(rt.state.route, Route::Setup);
    assert!(rt.find("setup-banner").is_none());
    let (ready, _) = mount_scene("overview", SIZE, |_| {});
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::OverviewLoaded(ready.state.overview.clone().unwrap()),
            tx,
        );
    });
    rt.frame(0.0);
    assert_eq!(rt.state.route, Route::Overview);
    assert!(rt.find("setup-banner").is_none());
}
