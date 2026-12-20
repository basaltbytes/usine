use super::*;
use crate::state::LanePage;
use usine_rune_core::commands::ServerPhase;

fn first_page(start: u64) -> BackendEvent {
    full_page(0, start)
}

fn full_page(offset: u64, start: u64) -> BackendEvent {
    BackendEvent::FoldedLaneLoaded {
        project: "core".into(),
        lane: "closed".into(),
        offset,
        items: (start..start + 20)
            .map(|n| make_task(n, "Archived task", &["ui"]))
            .collect(),
        next_offset: Some(offset + 20),
    }
}

fn failed_page(offset: u64) -> BackendEvent {
    BackendEvent::FoldedLaneLoadFailed {
        project: "core".into(),
        lane: "closed".into(),
        offset,
        error: "timeout".into(),
    }
}

fn scroll(rt: &mut Runtime<AppState>, y: f32) {
    rt.update(|_, tx| tx.scroll_to_y("lane-scroll-closed", y));
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn requested_offsets(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<u64> {
    drain_commands(rx)
        .into_iter()
        .filter_map(|command| match command {
            AppCommand::LoadFoldedLane {
                project,
                lane,
                offset,
            } if project == "core" && lane == "closed" => Some(offset),
            _ => None,
        })
        .collect::<Vec<_>>()
}

#[test]
fn foldable_lane_rail_requests_one_page_near_the_end_and_retries_the_failed_offset() {
    let (mut rt, mut rx) = build_board_runtime();

    // Closed lane folds by default into a 40px inline rail.
    let rail_el = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("lane-rail-closed"))
        .expect("closed lane should render folded inline LaneRail by default");
    assert!(
        (rail_el.rect[2] - 40.0).abs() < 1.0,
        "folded LaneRail must be 40px wide, got {}",
        rail_el.rect[2]
    );
    assert!(rt.find("lane-col-closed").is_none());
    assert!(rt.find("board-history-footer").is_none());

    // Click rail to unfold -> SetLaneFolded(false) + LoadFoldedLane(offset: 0) + Loading tasks…
    click_key(&mut rt, "lane-rail-closed");
    assert!(rt.find("lane-col-closed").is_some());
    assert!(rt.find("lane-loading-closed").is_some());
    let cmds = drain_commands(&mut rx);
    assert!(cmds.iter().any(|c| matches!(
        c,
        AppCommand::SetLaneFolded { project, lane_id, folded: false }
            if project == "core" && lane_id == "closed"
    )));
    assert!(cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadFoldedLane { project, lane, offset: 0 }
            if project == "core" && lane == "closed"
    )));

    apply_event(&mut rt, first_page(101));
    let elements = rt.elements();
    let bottom = |key| {
        let rect = crate::ui::tests_design::keyed(&elements, key).rect;
        rect[1] + rect[3]
    };
    let end = bottom("board-card-acme/core#120") - bottom("lane-scroll-closed");
    assert!(end > 500.0);
    scroll(&mut rt, end - 500.0);
    assert!(requested_offsets(&mut rx).is_empty());
    scroll(&mut rt, end - 350.0);
    assert!(rt.find("lane-loading-closed").is_some());
    apply_event(&mut rt, first_page(102));
    assert!(rt.find("board-card-acme/core#101").is_none());
    assert!(rt.find("board-card-acme/core#121").is_some());
    assert!(rt.find("lane-loading-closed").is_some());
    scroll(&mut rt, 0.0);
    scroll(&mut rt, end + 100.0);
    assert_eq!(requested_offsets(&mut rx), [20]);

    apply_event(&mut rt, failed_page(20));
    apply_event(&mut rt, first_page(103));
    assert!(rt.find("board-card-acme/core#102").is_none());
    assert!(rt.find("board-card-acme/core#122").is_some());
    scroll(&mut rt, end + 100.0);
    assert!(rt.find("lane-retry-closed").is_some());
    assert!(requested_offsets(&mut rx).is_empty());
    click_key(&mut rt, "lane-retry-closed");
    assert_eq!(requested_offsets(&mut rx), [20]);

    apply_event(
        &mut rt,
        BackendEvent::FoldedLaneLoaded {
            project: "core".to_owned(),
            lane: "closed".to_owned(),
            offset: 20,
            items: vec![make_task(123, "Last archived task", &[])],
            next_offset: None,
        },
    );
    scroll(&mut rt, end + 1000.0);
    assert!(rt.find("board-card-acme/core#122").is_some());
    assert!(rt.find("board-card-acme/core#123").is_some());
    assert!(requested_offsets(&mut rx).is_empty());

    // Refold via lane header fold button.
    click_key(&mut rt, "lane-fold-btn-closed");
    assert!(rt.find("lane-rail-closed").is_some());
    assert!(rt.find("lane-col-closed").is_none());
    let fold_cmds = drain_commands(&mut rx);
    assert!(fold_cmds.iter().any(|c| matches!(
        c,
        AppCommand::SetLaneFolded { project, lane_id, folded: true }
            if project == "core" && lane_id == "closed"
    )));
}

#[test]
fn two_loads_before_the_next_frame_send_one_request_even_if_the_refresh_fails() {
    let (mut rt, mut rx) = build_board_runtime();
    click_key(&mut rt, "lane-rail-closed");
    assert_eq!(requested_offsets(&mut rx), [0]);
    apply_event(&mut rt, first_page(101));
    rt.state
        .load_lane_page("core", "closed", LanePage::Next(20));
    rt.state
        .load_lane_page("core", "closed", LanePage::Next(20));
    assert_eq!(requested_offsets(&mut rx), [20]);

    apply_event(&mut rt, failed_page(0));
    assert!(rt.find("lane-loading-closed").is_some());
    apply_event(
        &mut rt,
        BackendEvent::FoldedLaneLoaded {
            project: "core".into(),
            lane: "closed".into(),
            offset: 20,
            items: vec![make_task(121, "Last archived task", &[])],
            next_offset: None,
        },
    );
    assert!(rt.find("board-card-acme/core#121").is_some());
}

#[test]
fn a_refresh_back_to_page_one_discards_a_late_third_page_and_requests_page_two_again() {
    let (mut rt, mut rx) = build_board_runtime();
    click_key(&mut rt, "lane-rail-closed");
    apply_event(&mut rt, first_page(101));
    scroll(&mut rt, 10000.0);
    assert_eq!(requested_offsets(&mut rx), [0, 20]);
    apply_event(&mut rt, full_page(20, 121));
    scroll(&mut rt, 10000.0);
    assert_eq!(requested_offsets(&mut rx), [40]);

    scroll(&mut rt, 0.0);
    apply_event(&mut rt, first_page(101));
    apply_event(&mut rt, full_page(40, 141));
    assert!(rt.find("board-card-acme/core#120").is_some());
    assert!(rt.find("board-card-acme/core#121").is_none());
    assert!(rt.find("board-card-acme/core#141").is_none());
    scroll(&mut rt, 10000.0);
    assert_eq!(requested_offsets(&mut rx), [20]);
}

#[test]
fn a_refresh_that_completes_the_lane_retires_the_pending_page() {
    for late_result in [failed_page(20), full_page(20, 121)] {
        let (mut rt, mut rx) = build_board_runtime();
        click_key(&mut rt, "lane-rail-closed");
        apply_event(&mut rt, first_page(101));
        rt.state
            .load_lane_page("core", "closed", LanePage::Next(20));
        assert_eq!(requested_offsets(&mut rx), [0, 20]);
        apply_event(
            &mut rt,
            BackendEvent::FoldedLaneLoaded {
                project: "core".into(),
                lane: "closed".into(),
                offset: 0,
                items: vec![make_task(501, "Only remaining task", &[])],
                next_offset: None,
            },
        );
        assert!(rt.find("lane-loading-closed").is_none());
        apply_event(&mut rt, late_result);
        assert!(rt.find("board-card-acme/core#501").is_some());
        assert!(rt.find("board-card-acme/core#121").is_none());
        assert!(rt.find("lane-retry-closed").is_none());
        assert!(requested_offsets(&mut rx).is_empty());
    }
}

#[test]
fn restarting_the_same_server_allows_loading_the_same_offset_again() {
    for failed in [false, true] {
        let (mut rt, mut rx) = build_board_runtime();
        click_key(&mut rt, "lane-rail-closed");
        apply_event(&mut rt, first_page(101));
        rt.state
            .load_lane_page("core", "closed", LanePage::Next(20));
        assert_eq!(requested_offsets(&mut rx), [0, 20]);
        if failed {
            apply_event(&mut rt, failed_page(20));
        }

        let ready = rt.state.server.clone();
        let mut restarting = ready.clone();
        restarting.phase = ServerPhase::Starting;
        apply_event(&mut rt, BackendEvent::ServerStatusChanged(restarting));
        assert!(requested_offsets(&mut rx).is_empty());
        apply_event(&mut rt, BackendEvent::ServerStatusChanged(ready));
        assert_eq!(requested_offsets(&mut rx), [0]);
        apply_event(&mut rt, first_page(102));
        scroll(&mut rt, 10000.0);
        assert!(rt.find("board-card-acme/core#121").is_some());
        assert_eq!(requested_offsets(&mut rx), [20]);
    }
}
