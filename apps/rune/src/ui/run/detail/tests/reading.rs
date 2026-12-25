use super::*;
use crate::commands::ids;
use crate::ui::tests::{open_page, run};
use usine_rune_core::api::types::EarlierTranscriptCursor;

fn page(start: u64, end: u64, earlier: bool) -> RunDetailView {
    let mut detail = rich_workspace_detail();
    detail.transcript = (start..=end)
        .map(|sequence| TranscriptEventView {
            sequence,
            attempt_id: "att-2".into(),
            received_at: "2026-12-08T21:36:00Z".into(),
            direction: "inbound".into(),
            target: None,
            operator: None,
            payload: json!({"_tag": "OperatorMessage", "message": format!("Message {sequence}")}),
        })
        .collect();
    if earlier {
        detail.earlier_transcript.push(EarlierTranscriptCursor {
            attempt_id: "att-2".into(),
            before: start,
        });
    }
    detail
}

fn load(rt: &mut Runtime<AppState>, detail: RunDetailView, prepend: bool) {
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: prepend,
                earlier_attempt_id: prepend.then(|| "att-2".into()),
            },
            tx,
        )
    });
    rt.settle_all();
    rt.frame(1. / 60.);
}

fn offset(rt: &Runtime<AppState>, sequence: u64) -> f32 {
    offset_in(rt, "run-detail-scroll", sequence)
}

fn offset_in(rt: &Runtime<AppState>, viewport: &str, sequence: u64) -> f32 {
    let row = rt
        .presented(&format!("row-msg-event:{sequence}"))
        .expect("mounted transcript entry")
        .0;
    row[1] - rt.presented(viewport).unwrap().0[1]
}

fn leave_at_140(rt: &mut Runtime<AppState>) -> Route {
    load(rt, page(130, 180, false), false);
    rt.update(|s, tx| {
        let run = s.active_run.as_mut().unwrap();
        run.disclosures
            .insert("attempt-task:att-2".into(), DisclosureState::Open);
        run.disclosures.insert("tool".into(), DisclosureState::Raw);
        tx.scroll_key_to("vrow-event_140", -12.);
    });
    rt.settle_all();
    rt.frame(1. / 60.);
    assert!((offset(rt, 140) + 12.).abs() < 1.);
    let route = rt.state.route.clone();
    rt.update(|s, _| open_page(s, Route::Overview));
    rt.settle_all();
    route
}

fn reopen_at_140(rt: &mut Runtime<AppState>) {
    let route = leave_at_140(rt);
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        open_page(s, route);
    });
}

fn append(rt: &mut Runtime<AppState>, detail: RunDetailView) {
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::RunLoaded {
                detail,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            tx,
        )
    });
    rt.frame(1. / 60.);
}

fn telemetry(event: &mut TranscriptEventView) {
    event.direction = "outbound".into();
    event.payload = json!({"_tag": "SessionEvent", "event": {"_tag": "SessionTokensUpdated"}});
}

#[test]
fn reopening_after_eviction_restores_the_row_offset_disclosures_and_unread_updates() {
    let (mut rt, _) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    let mut detail = page(130, 183, false);
    telemetry(detail.transcript.last_mut().unwrap());
    load(&mut rt, detail, false);
    assert!(
        (offset(&rt, 140) + 12.).abs() < 1.,
        "offset {}",
        offset(&rt, 140)
    );
    let run = rt.state.active_run.as_ref().unwrap();
    assert_eq!(run.disclosures["attempt-task:att-2"], DisclosureState::Open);
    assert_eq!(run.disclosures["tool"], DisclosureState::Raw);
    assert!(collect_text(&rt).iter().any(|text| text == "2 new updates"));
}

#[test]
fn returning_to_a_cached_run_seeks_the_saved_entry_without_waiting_for_a_refresh() {
    let (mut rt, _) = setup_workspace_runtime();
    let route = leave_at_140(&mut rt);
    rt.update(|s, _| open_page(s, route));
    rt.settle_all();
    rt.frame(1. / 60.);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
}

#[test]
fn restore_pages_back_until_the_saved_entry_is_visible() {
    let (mut rt, mut rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    let mut requests = page_requests(&mut rx);
    load(&mut rt, page(201, 202, true), false);
    assert_eq!(requests.next(), Some(("att-2".into(), 201)));
    load(&mut rt, page(161, 200, true), true);
    assert_eq!(requests.next(), Some(("att-2".into(), 161)));
    load(&mut rt, page(121, 160, true), true);
    assert_eq!(requests.next(), None);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
    assert!(
        collect_text(&rt)
            .iter()
            .any(|text| text == "22 new updates")
    );
}

#[test]
fn a_missing_entry_within_the_loaded_range_seeks_its_nearest_neighbor_without_paging() {
    let (mut rt, mut rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    let mut detail = page(130, 230, true);
    detail
        .transcript
        .retain(|e| !(140..=141).contains(&e.sequence));
    load(&mut rt, detail, false);
    assert_eq!(page_requests(&mut rx).next(), None);
    assert!(offset(&rt, 139).abs() < 1.);
}

#[test]
fn outline_tracks_the_first_visible_checkpoint_and_clicking_another_scrolls_to_it() {
    let (mut rt, _) = setup_workspace_runtime();
    load(&mut rt, page(130, 180, false), false);
    rt.update(|_, tx| tx.scroll_key_to("vrow-event_160", -10.));
    for _ in 0..30 {
        rt.frame(1. / 60.);
    }
    let outline = rt.presented("run-outline-scroll").unwrap().0;
    let current = rt.presented("outline-current").unwrap().0;
    let checkpoint = rt.presented("outline-cp-event:160").unwrap().0;
    assert!((current[1] - checkpoint[1]).abs() < 1.);
    assert!(
        checkpoint[1] >= outline[1]
            && checkpoint[1] + checkpoint[3] <= outline[1] + outline[3] + 1.
    );
    // Runtime::click settles the live transcript to its end before pressing.
    let [x, y, w, h] = rt.presented("outline-cp-event:151").unwrap().0;
    rt.pointer_down(x + w / 2., y + h / 2.);
    rt.pointer_up(x + w / 2., y + h / 2.);
    for _ in 0..10 {
        rt.frame(1. / 60.);
    }
    assert!(offset(&rt, 151).abs() < 1.);
}

#[test]
fn restoring_a_short_transcript_does_not_acknowledge_unread_activity() {
    let (mut rt, _) = setup_workspace_runtime();
    load(&mut rt, page(140, 141, false), false);
    let route = rt.state.route.clone();
    rt.update(|s, _| open_page(s, Route::Overview));
    rt.settle_all();
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        open_page(s, route);
    });
    load(&mut rt, page(140, 142, false), false);
    assert!(collect_text(&rt).iter().any(|text| text == "1 new update"));
}

#[test]
fn the_drawer_and_run_page_share_the_saved_position() {
    let (mut rt, _) = setup_workspace_runtime();
    leave_at_140(&mut rt);
    rt.update(|s, _| run(s, ids::RUN_OPEN.on("run-ws-1")));
    rt.frame(1. / 60.);
    let open_transcript = |rt: &mut Runtime<AppState>| {
        rt.click("run-drawer-tabs/segment1");
        for _ in 0..10 {
            rt.frame(1. / 60.);
        }
        assert!((offset_in(rt, "run-drawer-transcript-scroll", 140) + 12.).abs() < 1.);
    };
    open_transcript(&mut rt);
    let (x, y) = rt.find("run-drawer-tabs/segment0").unwrap();
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1. / 60.);
    open_transcript(&mut rt);
    rt.click("run-drawer-expand");
    for _ in 0..10 {
        rt.frame(1. / 60.);
    }
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
}

#[test]
fn switching_drawer_tabs_while_paging_preserves_the_saved_entry_and_offset() {
    let (mut rt, _rx) = setup_workspace_runtime();
    leave_at_140(&mut rt);
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        run(s, ids::RUN_OPEN.on("run-ws-1"));
    });
    load(&mut rt, page(201, 230, true), false);
    click(&mut rt, "run-drawer-tabs/segment1");
    click(&mut rt, "run-drawer-tabs/segment0");
    click(&mut rt, "run-drawer-tabs/segment1");
    load(&mut rt, page(130, 200, true), true);
    assert!((offset_in(&rt, "run-drawer-transcript-scroll", 140) + 12.).abs() < 1.);
}

#[test]
fn jumping_to_updates_while_paging_keeps_the_latest_entry_visible_after_a_late_page() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    click(&mut rt, "transcript-new-updates");
    load(&mut rt, page(130, 200, true), true);
    assert!(rt.find("row-msg-event:230").is_some());
    assert!(rt.find("transcript-new-updates").is_none());
}

#[test]
fn a_new_attempt_does_not_replace_the_saved_attempt_until_the_reader_jumps_to_updates() {
    let (mut rt, mut rx) = setup_workspace_runtime();
    let route = leave_at_140(&mut rt);
    let reader = std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|cmd| match cmd {
            AppCommand::SaveReaderMemory(reader) => Some(reader),
            _ => None,
        })
        .unwrap();
    let (mut reopened, _) = setup_workspace_runtime();
    reopened.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        s.apply_backend_event(
            BackendEvent::PreferencesLoaded {
                workspace: Default::default(),
                review_comments: None,
                reader,
                folded_lanes: Default::default(),
                folded_sidebar: Default::default(),
            },
            tx,
        );
        open_page(s, route);
    });
    let detail = with_retry(page(130, 181, false));
    load(&mut reopened, detail, false);
    assert!((offset(&reopened, 140) + 12.).abs() < 1.);
    assert!(reopened.find("outline-timeline-att-2").is_some());
    click(&mut reopened, "transcript-new-updates");
    assert!(reopened.find("outline-timeline-att-3").is_some());
    assert!(reopened.find("row-msg-event:181").is_some());
}

fn with_retry(mut detail: RunDetailView) -> RunDetailView {
    let mut retry = detail.run.attempts.last().unwrap().clone();
    retry.id = "att-3".into();
    retry.number = 3;
    detail.run.attempts.push(retry);
    detail.transcript.last_mut().unwrap().attempt_id = "att-3".into();
    detail
}

fn page_requests(
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
) -> impl Iterator<Item = (String, u64)> {
    std::iter::from_fn(|| rx.try_recv().ok()).filter_map(|cmd| match cmd {
        AppCommand::LoadEarlierTranscript {
            attempt_id, before, ..
        } => Some((attempt_id, before)),
        _ => None,
    })
}

fn fail_page(rt: &mut Runtime<AppState>, attempt_id: &str, before: u64) {
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::EarlierTranscriptFailed {
                run_id: "run-ws-1".into(),
                attempt_id: attempt_id.into(),
                before,
                error: "Server is not running".into(),
            },
            tx,
        );
    });
    rt.settle_all();
    rt.frame(1. / 60.);
}

#[test]
fn only_the_current_page_failure_seeks_the_nearest_entry_and_releases_unread_updates() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    load(&mut rt, page(161, 200, true), true);
    fail_page(&mut rt, "att-2", 201);
    assert!(rt.find("row-msg-event:161").is_none());
    fail_page(&mut rt, "att-1", 161);
    assert!(rt.find("row-msg-event:161").is_none());
    fail_page(&mut rt, "att-2", 161);
    assert!(offset(&rt, 161).abs() < 1.);
    assert!(
        collect_text(&rt)
            .iter()
            .any(|text| text == "50 new updates")
    );
    scroll_to_end(&mut rt);
    assert!(rt.find("row-msg-event:230").is_some());
    assert!(rt.find("transcript-new-updates").is_none());
}

#[test]
fn a_repeated_cursor_stops_paging_and_seeks_the_nearest_available_entry() {
    let (mut rt, mut rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    load(&mut rt, page(201, 210, true), true);
    assert_eq!(
        page_requests(&mut rx).collect::<Vec<_>>(),
        [("att-2".into(), 201)]
    );
    assert!(offset(&rt, 201).abs() < 1.);
}

#[test]
fn a_disconnected_reader_seeks_the_nearest_entry_without_waiting_for_a_reply() {
    let (mut rt, rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    drop(rx);
    load(&mut rt, page(201, 230, true), false);
    assert!(offset(&rt, 201).abs() < 1.);
}

#[test]
fn a_restart_releases_a_page_whose_reply_was_discarded() {
    use usine_rune_core::commands::ServerPhase;
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    rt.update(|s, tx| {
        let mut server = s.server.clone();
        server.phase = ServerPhase::Ready;
        s.apply_backend_event(BackendEvent::ServerStatusChanged(server.clone()), tx);
        server.phase = ServerPhase::Restarting;
        s.apply_backend_event(BackendEvent::ServerStatusChanged(server), tx);
    });
    rt.settle_all();
    rt.frame(1. / 60.);
    assert!(offset(&rt, 201).abs() < 1.);
}

#[test]
fn a_same_run_reload_can_supply_the_missing_page_without_a_prepend() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    load(&mut rt, page(130, 230, true), false);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
}

#[test]
fn leaving_during_paging_preserves_the_original_target_for_the_next_visit() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    let route = rt.state.route.clone();
    rt.update(|s, _| open_page(s, Route::Overview));
    rt.settle_all();
    rt.update(|s, _| open_page(s, route));
    load(&mut rt, page(130, 200, true), true);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
}

#[test]
fn a_retry_arriving_while_paging_waits_for_the_reader_to_jump_to_updates() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    append(&mut rt, with_retry(page(231, 231, false)));
    load(&mut rt, page(130, 200, true), true);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
    append(&mut rt, with_retry(page(232, 232, false)));
    assert!(rt.find("outline-timeline-att-2").is_some());
    click(&mut rt, "transcript-new-updates");
    assert!(rt.find("row-msg-event:232").is_some());
}

#[test]
fn a_missing_saved_attempt_opens_the_latest_without_marking_its_short_transcript_read() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    let mut detail = page(181, 182, false);
    detail.run.attempts.last_mut().unwrap().id = "replacement".into();
    for event in &mut detail.transcript {
        event.attempt_id = "replacement".into();
    }
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            tx,
        );
        s.transcript_bottom(true);
    });
    rt.settle_all();
    rt.frame(1. / 60.);
    assert!(rt.find("outline-timeline-replacement").is_some());
    assert!(rt.find("row-msg-event:182").is_some());
    assert!(collect_text(&rt).iter().any(|text| text == "2 new updates"));
}

#[test]
fn live_appends_keep_history_while_paging_and_reading_then_cap_it_at_the_bottom() {
    let (mut rt, _rx) = setup_workspace_runtime();
    reopen_at_140(&mut rt);
    load(&mut rt, page(201, 230, true), false);
    let mut tail = page(231, 1701, false);
    for event in &mut tail.transcript {
        telemetry(event);
    }
    append(&mut rt, tail);
    assert!(rt.find("outline-cp-event:201").is_some());
    load(&mut rt, page(130, 200, true), true);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
    append(&mut rt, page(1702, 1702, false));
    assert!(rt.find("outline-cp-event:140").is_some());
    scroll_to_end(&mut rt);
    append(&mut rt, page(1703, 1703, false));
    assert!(rt.find("outline-cp-event:203").is_none());
    assert!(rt.find("outline-cp-event:204").is_some());
}

#[test]
fn manual_navigation_cancels_paging_before_a_late_page_can_move_the_reader() {
    for key in [
        "outline-cp-event:207",
        "outline-attempt-att-1",
        &format!("outline-session-{}", session_key("att-2", "child-1")),
        "outline-errors-next",
    ] {
        let (mut rt, mut rx) = setup_workspace_runtime();
        reopen_at_140(&mut rt);
        let mut detail = rich_workspace_detail();
        for event in &mut detail.transcript {
            event.sequence += 200;
        }
        detail.transcript.extend(page(207, 212, false).transcript);
        detail.earlier_transcript.push(EarlierTranscriptCursor {
            attempt_id: "att-2".into(),
            before: 202,
        });
        load(&mut rt, detail, false);
        click(&mut rt, key);
        load(&mut rt, page(161, 201, true), true);
        assert_eq!(
            page_requests(&mut rx).collect::<Vec<_>>(),
            [("att-2".into(), 202)],
            "{key}"
        );
    }
}

fn scroll_to_end(rt: &mut Runtime<AppState>) {
    rt.update(|_, tx| tx.scroll_to_bottom_instant("run-detail-scroll"));
    for _ in 0..10 {
        rt.frame(1. / 60.);
    }
}
