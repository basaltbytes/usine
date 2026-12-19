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
            s.refresh.board_updated.clear();
            s.refresh.tasks_updated.clear();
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
        let item = task.pr_item.clone().unwrap();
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

fn poll_at(rt: &mut Runtime<AppState>, now: f64) {
    rt.poll = None;
    if super::live_clock::poll_live_timers(&mut rt.state, now, &mut Tx::at(now)) {
        rt.invalidate();
    }
    rt.frame(0.0);
}

fn status(rt: &Runtime<AppState>) -> String {
    rt.elements()
        .into_iter()
        .filter_map(|element| element.text)
        .find(|line| {
            line.starts_with("Last updated") || line.starts_with("Waiting for the first refresh")
        })
        .expect("page refresh status")
}

#[test]
fn refresh_warning_uses_first_failure_time_and_latest_message_until_the_read_recovers() {
    let (mut rt, _) = mount_scene("board", SIZE, |_| {});
    let fail = |message: &str| BackendEvent::ProjectLoadFailed {
        project: "core".into(),
        full: false,
        error: ReadError::Failed(message.into()),
    };
    rt.update(|s, tx| s.apply_backend_event(fail("timeout"), tx));
    poll_at(&mut rt, 40.0);
    rt.update(|s, _| {
        s.apply_backend_event(fail("server busy"), &mut Tx::at(40.0));
        s.apply_backend_event(
            BackendEvent::DeskLoaded(Default::default()),
            &mut Tx::at(40.0),
        );
    });
    poll_at(&mut rt, 59.0);
    assert!(!status(&rt).contains("Refresh failing"));
    poll_at(&mut rt, 60.1);
    assert!(
        status(&rt).contains(
            "Refresh failing for over a minute: server busy. Showing last available data."
        )
    );
    assert!(rt.find("board-page").is_some());
    rt.update(|s, tx| {
        let board = s.project_by_id("core").unwrap().clone();
        s.apply_backend_event(BackendEvent::ProjectLoaded(board), tx);
    });
    rt.frame(0.0);
    assert!(status(&rt).starts_with("Last updated "));
    assert!(!status(&rt).contains("Refresh failing"));
}

#[test]
fn disconnect_polls_the_active_view_each_minute_until_reconnected() {
    let (mut rt, mut commands) = mount_scene("board", SIZE, |_| {});
    let mut refreshes = || {
        std::iter::from_fn(|| commands.try_recv().ok())
            .filter(|cmd| matches!(cmd, AppCommand::RefreshAll))
            .count()
    };
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::SseConnectionChanged(false), tx));
    poll_at(&mut rt, 30.0);
    assert!(status(&rt).contains("Live updates disconnected. Checking every minute."));
    rt.update(|s, _| {
        s.apply_backend_event(BackendEvent::SseConnectionChanged(false), &mut Tx::at(30.0))
    });
    poll_at(&mut rt, 59.0);
    assert_eq!(refreshes(), 0);
    poll_at(&mut rt, 60.1);
    assert_eq!(refreshes(), 1);
    poll_at(&mut rt, 120.2);
    assert_eq!(refreshes(), 1);
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::SseConnectionChanged(true), tx));
    poll_at(&mut rt, 181.0);
    assert_eq!(refreshes(), 0);
    assert!(!status(&rt).contains("disconnected"));
}

#[test]
fn refresh_warnings_do_not_follow_navigation_or_late_responses() {
    let (mut rt, _commands) = mount_scene("board", SIZE, |_| {});
    let fail = || BackendEvent::ProjectLoadFailed {
        project: "core".into(),
        full: false,
        error: ReadError::Failed("board unavailable".into()),
    };
    rt.update(|s, tx| s.apply_backend_event(fail(), tx));
    poll_at(&mut rt, 61.0);
    assert!(status(&rt).contains("board unavailable"));
    rt.update(|s, tx| {
        s.navigate(Route::Tasks {
            project: "core".into(),
        });
        s.apply_backend_event(fail(), tx);
    });
    poll_at(&mut rt, 122.0);
    assert!(!status(&rt).contains("board unavailable"));
}

#[test]
fn returning_to_a_cached_projection_restores_its_own_timestamp() {
    let (mut rt, _) = mount_scene("overview", SIZE, |_| {});
    rt.update(|s, _| {
        s.refresh
            .tasks_updated
            .insert("core".into(), "10:12:34".into());
        s.navigate(Route::Tasks {
            project: "core".into(),
        });
    });
    rt.frame(0.0);
    assert!(status(&rt).starts_with("Last updated 10:12:34"));
    rt.update(|s, _| {
        s.navigate(Route::Board {
            project: "core".into(),
        })
    });
    rt.frame(0.0);
    assert!(status(&rt).starts_with("Last updated 21:22:57"));
}

#[test]
fn full_overview_refresh_recovers_the_attention_list() {
    let (mut rt, _) = mount_scene("overview", SIZE, |_| {});
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::AttentionLoadFailed("offline".into()), tx)
    });
    poll_at(&mut rt, 61.0);
    assert!(status(&rt).contains("offline"));
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::OverviewLoaded(s.overview.clone().unwrap()),
            tx,
        );
    });
    rt.frame(0.0);
    assert!(!status(&rt).contains("Refresh failing"));
}
