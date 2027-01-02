use rune::{Runtime, Tx};
use usine_rune_core::commands::{AppCommand, BackendEvent, ReadError, TaskKey};

use super::tests_layout::mount_scene;
use crate::commands::page_call;
use crate::state::{AppState, Route, RunState};
use crate::ui::tests::open_page;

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
fn successful_background_read_restores_the_board_and_shows_its_first_update_time() {
    let (mut rt, _) = mount_scene("board-error", SIZE, |_| {});
    assert!(shows(&rt, "Could not load project"));

    rt.update(|s, tx| {
        let board = s.project_by_id("core").unwrap().clone();
        s.apply_backend_event(BackendEvent::ProjectLoaded(board), tx);
    });
    rt.frame(0.0);
    assert!(rt.find("board-page").is_some());
    assert!(rt.find("project-load-error-panel").is_none());
    let line = status(&rt);
    let time = line
        .strip_prefix("Last updated ")
        .expect("first update time");
    assert!(chrono::NaiveTime::parse_from_str(time, "%H:%M:%S").is_ok());
}

#[test]
fn returning_to_agents_shows_the_saved_configuration_read_time() {
    let (mut rt, _) = mount_scene("agents", SIZE, |s| s.refresh.last_updated = None);
    assert_eq!(status(&rt), "Waiting for the first refresh");
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::CapabilitiesLoaded(s.capabilities.clone()), tx);
    });
    let time = rt
        .state
        .refresh
        .last_updated
        .clone()
        .expect("capabilities read time");
    rt.update(|s, tx| assert!(s.run_command(page_call(&Route::Overview), tx)));
    rt.frame(0.0);
    assert_eq!(rt.state.route, Route::Overview);
    rt.update(|s, tx| assert!(s.run_command(page_call(&Route::Agents), tx)));
    assert_eq!(rt.state.refresh.last_updated.as_ref(), Some(&time));
    rt.invalidate();
    rt.frame(0.0);
    assert!(rt.find("agents-list-content").is_some());
    assert_eq!(status(&rt), format!("Last updated {time}"));
}

/// Catches a missing project that shows only its ID, or that leaves no way out of the page.
#[test]
fn missing_project_says_what_is_missing_and_returns_to_overview() {
    for full in [false, true] {
        let scene = if full { "tasks" } else { "board" };
        let (mut rt, _rx) = mount_scene(scene, SIZE, |s| {
            s.refresh.board_updated.clear();
            s.refresh.tasks_updated.clear();
            s.projects_full.clear();
        });
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ProjectLoadFailed {
                    project: "core".into(),
                    full,
                    error: ReadError::NotFound,
                },
                tx,
            );
        });
        rt.frame(0.0);
        assert!(
            shows(
                &rt,
                "No project has the ID core. An instance admin creates a project with New project in the sidebar."
            ),
            "{scene}"
        );
        click(&mut rt, "project-back-to-overview");
        assert_eq!(rt.state.route, Route::Overview, "{scene}");
        assert!(!shows(&rt, "Project not found"), "{scene}");
    }
}

/// Catches an error page that says it still waits for the read that failed.
#[test]
fn error_pages_have_no_refresh_line() {
    for (scene, title) in [
        ("board-not-found", "Project not found"),
        ("board-error", "Could not load project"),
        ("task-not-found", "Task not found"),
        ("task-failed", "Could not load task"),
    ] {
        let (rt, _rx) = mount_scene(scene, SIZE, |s| s.refresh.last_updated = None);
        assert!(shows(&rt, title), "{scene}");
        assert!(rt.find("refresh-status").is_none(), "{scene}");
    }
}

#[test]
fn missing_task_replaces_cached_task_and_returns_to_its_project_board() {
    let (mut rt, _) = mount_scene("task", SIZE, |s| {
        s.projects.get_mut("core").unwrap().name = Some("Core platform".into());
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
    assert!(shows(
        &rt,
        "#142 is not among the newest items on the Core platform board"
    ));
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

    click(&mut rt, "task-tab-issue");
    assert!(rt.find("task-issue-tab").is_some());
    let task = rt.state.active_task.as_ref().unwrap();
    let key = task.key.clone();
    let item = task.item.clone().unwrap();
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskDescriptionFailed {
                key: key.clone(),
                number: item.number,
                error: "GitHub unavailable".into(),
            },
            tx,
        );
    });
    rt.frame(0.0);
    assert!(shows(&rt, message));
    assert!(rt.find("task-detail-content").is_some());
    assert!(rt.find("task-issue-tab").is_none());
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::TaskItemLoaded { key, item }, tx));
    rt.settle_all();
    rt.frame(0.0);
    assert!(!shows(&rt, message));
    assert!(rt.find("task-issue-tab").is_some());
}

#[test]
fn late_description_failure_for_the_same_issue_number_in_another_repository_is_ignored() {
    let (mut rt, _) = mount_scene("task", SIZE, |_| {});
    click(&mut rt, "task-tab-issue");
    rt.update(|s, tx| {
        let number = s.active_task.as_ref().unwrap().key.number;
        s.apply_backend_event(
            BackendEvent::TaskDescriptionFailed {
                key: TaskKey {
                    repository: "acme/other".into(),
                    number,
                },
                number,
                error: "other repository unavailable".into(),
            },
            tx,
        );
    });
    poll_at(&mut rt, 61.0);
    assert!(rt.find("task-issue-tab").is_some());
    assert!(!status(&rt).contains("other repository unavailable"));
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

#[test]
fn setup_banner_waits_for_confirmation_before_discarding_settings_edits() {
    let (mut rt, _) = mount_scene("instance-settings", SIZE, |s| {
        super::scenes::detail::scene_setup(s);
        s.route = Route::InstanceSettings;
        s.entity_editor.changed();
    });
    click(&mut rt, "finish-setup");
    assert_eq!(rt.state.route, Route::InstanceSettings);
    assert!(shows(&rt, "Discard unsaved changes?"));
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(rt.state.route, Route::Setup);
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
        .find(|element| element.key.as_deref() == Some("refresh-status"))
        .and_then(|element| element.text)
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
fn active_page_warns_when_its_project_desk_run_configuration_or_flow_read_fails() {
    let message = "service unavailable";
    for (scene, event) in [
        (
            "task",
            BackendEvent::ProjectLoadFailed {
                project: "core".into(),
                full: false,
                error: ReadError::Failed(message.into()),
            },
        ),
        ("overview", BackendEvent::DeskLoadFailed(message.into())),
        (
            "run",
            BackendEvent::RunLoadFailed {
                run_id: "run-142".into(),
                error: message.into(),
            },
        ),
        (
            "instance-settings",
            BackendEvent::ConfigurationLoadFailed(message.into()),
        ),
        (
            "loops",
            BackendEvent::FlowProjectLoaded {
                project: "core".into(),
                head_number: 12,
                project_entity: None,
                loop_entities: vec![],
                error: Some(message.into()),
            },
        ),
    ] {
        let (mut rt, _) = mount_scene(scene, SIZE, |_| {});
        rt.update(|s, tx| s.apply_backend_event(event, tx));
        poll_at(&mut rt, 61.0);
        assert!(
            status(&rt).contains("Refresh failing for over a minute: service unavailable."),
            "{scene}"
        );
    }
}

#[test]
fn run_header_warns_while_the_first_read_keeps_failing() {
    let (mut rt, _) = mount_scene("run", SIZE, |s| {
        s.active_run = Some(RunState::loading("run-142"));
        s.refresh.last_updated = None;
    });
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::RunLoadFailed {
                run_id: "run-142".into(),
                error: "service unavailable".into(),
            },
            tx,
        )
    });
    poll_at(&mut rt, 61.0);
    assert!(shows(&rt, "Loading transcript…"));
    assert!(status(&rt).contains("Refresh failing for over a minute: service unavailable."));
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
fn a_run_reconnects_through_a_restart_and_then_says_that_it_resumed() {
    let resumed = "Resumed; the command in progress was stopped";
    let (mut rt, _commands) = mount_scene("run-reconnecting", SIZE, |_| {});
    assert!(shows(&rt, "Reconnecting"));
    assert!(!shows(&rt, resumed));

    // The new server answers before the attempt resumed.
    let reconnection = |s: &mut AppState, active| {
        let detail = s.active_run.as_mut().unwrap().detail.as_mut().unwrap();
        detail.run.reconnection.as_mut().unwrap().active = active;
    };
    rt.update(|s, tx| {
        reconnection(s, true);
        s.apply_backend_event(BackendEvent::SseConnectionChanged(true), tx);
    });
    rt.settle_all();
    assert!(shows(&rt, "Reconnecting"));
    rt.update(|s, _| reconnection(s, false));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(!shows(&rt, "Reconnecting"));

    let (rt, _commands) = mount_scene("run-resumed", SIZE, |_| {});
    assert!(shows(&rt, resumed));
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
        open_page(
            s,
            Route::Tasks {
                project: "core".into(),
            },
        );
        s.apply_backend_event(fail(), tx);
    });
    poll_at(&mut rt, 122.0);
    assert!(!status(&rt).contains("board unavailable"));

    rt.update(|s, tx| {
        open_page(
            s,
            Route::Board {
                project: "core".into(),
            },
        );
        s.apply_backend_event(
            BackendEvent::ProjectLoadFailed {
                project: "core".into(),
                full: true,
                error: ReadError::Failed("tasks unavailable".into()),
            },
            tx,
        );
    });
    poll_at(&mut rt, 183.0);
    assert!(rt.find("board-page").is_some());
    assert!(!status(&rt).contains("tasks unavailable"));
}

#[test]
fn returning_to_a_cached_projection_restores_its_own_timestamp() {
    let (mut rt, _) = mount_scene("overview", SIZE, |_| {});
    rt.update(|s, _| {
        s.refresh
            .tasks_updated
            .insert("core".into(), "10:12:34".into());
        open_page(
            s,
            Route::Tasks {
                project: "core".into(),
            },
        );
    });
    rt.frame(0.0);
    assert!(status(&rt).starts_with("Last updated 10:12:34"));
    rt.update(|s, _| {
        open_page(
            s,
            Route::Board {
                project: "core".into(),
            },
        )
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

#[test]
fn pruned_task_output_shows_a_badge_in_place_of_download_and_preview() {
    let (rt, _) = mount_scene("task", SIZE, |s| {
        let task = s.active_task.as_mut().unwrap().task.as_mut().unwrap();
        task.outputs[0].pruned_at = Some("2026-12-09T00:00:00Z".into());
    });
    assert!(shows(&rt, "Pruned"));
    assert!(rt.find("task-output-download-0").is_none());
    assert!(rt.find("task-output-preview-0").is_none());
}

#[test]
fn truncated_descriptions_link_to_their_own_items_and_local_folding_does_not_imply_truncation() {
    let (mut rt, _) = mount_scene("task-truncated", SIZE, |_| {});
    assert!(shows(&rt, "The rest is on GitHub"));
    click(&mut rt, "task-body-github");
    assert_eq!(
        rt.take_url_requests(),
        ["https://github.com/acme/core/pull/188"]
    );
    click(&mut rt, "task-tab-issue");
    assert!(shows(&rt, "The rest is on GitHub"));
    click(&mut rt, "task-body-github");
    assert_eq!(
        rt.take_url_requests(),
        ["https://github.com/acme/core/issues/142"]
    );

    let (rt, _) = mount_scene("task", SIZE, |s| {
        let item = s.active_task.as_mut().unwrap().pr_item.as_mut().unwrap();
        item.entries[0].text = "🦀 ".repeat(650);
        item.entries[0].length = 1950;
    });
    assert!(rt.find("task-body-fold-toggle").is_some());
    assert!(!shows(&rt, "The rest is on GitHub"));
}

#[test]
fn files_distinguishes_unrecorded_attempts_from_attempts_without_new_commits() {
    for (scene, hint) in [
        (
            "task-files-no-attempts",
            "No attempt commits recorded for this pull request",
        ),
        (
            "task-files-no-commits",
            "Attempts on this pull request pushed no new commits",
        ),
    ] {
        let (rt, _) = mount_scene(scene, SIZE, |_| {});
        assert!(shows(&rt, hint), "{scene}");
    }
}

#[test]
fn task_header_opens_filtered_tasks_and_changing_the_list_filter_skips_reloading() {
    let (rt, _) = mount_scene("task", SIZE, |_| {});
    assert!(rt.find("tasks-repo-filter").is_none());

    let (mut rt, mut commands) = mount_scene("task-multi-repo", SIZE, |_| {});
    click(&mut rt, "tasks-repo-pill-acme/sdk");
    assert_eq!(
        rt.state.route,
        Route::Tasks {
            project: "core".into()
        }
    );
    assert!(shows(&rt, "No runs yet"));
    click(&mut rt, "tasks-repo-pill-all");
    assert!(rt.find("task-row-acme/core#142").is_some());
    assert_eq!(
        std::iter::from_fn(|| commands.try_recv().ok())
            .filter(|cmd| matches!(cmd, AppCommand::SelectProjectFull(_)))
            .count(),
        1
    );
}
