use super::*;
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
    let row = rt
        .presented(&format!("row-msg-event:{sequence}"))
        .expect("mounted transcript entry")
        .0;
    row[1] - rt.presented("run-detail-scroll").unwrap().0[1]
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
    rt.update(|s, _| s.navigate(Route::Overview));
    rt.settle_all();
    route
}

#[test]
fn reopening_after_eviction_restores_the_row_offset_disclosures_and_unread_updates() {
    let (mut rt, _) = setup_workspace_runtime();
    let route = leave_at_140(&mut rt);
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        s.navigate(route);
    });
    load(&mut rt, page(130, 182, false), false);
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
    rt.update(|s, _| s.navigate(route));
    rt.settle_all();
    rt.frame(1. / 60.);
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
}

#[test]
fn restore_pages_back_until_the_saved_entry_is_visible() {
    let (mut rt, mut rx) = setup_workspace_runtime();
    let route = leave_at_140(&mut rt);
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        s.navigate(route);
    });
    let mut requests = std::iter::from_fn(|| rx.try_recv().ok()).filter_map(|cmd| match cmd {
        AppCommand::LoadEarlierTranscript {
            attempt_id, before, ..
        } => Some((attempt_id, before)),
        _ => None,
    });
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
    rt.update(|s, _| s.navigate(Route::Overview));
    rt.settle_all();
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::DetailsReset, tx);
        s.navigate(route);
    });
    load(&mut rt, page(140, 142, false), false);
    assert!(collect_text(&rt).iter().any(|text| text == "1 new update"));
}

#[test]
fn the_drawer_and_run_page_share_the_saved_position() {
    let (mut rt, _) = setup_workspace_runtime();
    leave_at_140(&mut rt);
    rt.update(|s, _| s.open_run_drawer("run-ws-1".into()));
    rt.frame(1. / 60.);
    rt.click("run-drawer-tabs/segment1");
    for _ in 0..10 {
        rt.frame(1. / 60.);
    }
    let y = rt.presented("row-msg-event:140").unwrap().0[1];
    let top = rt.presented("run-drawer-transcript-scroll").unwrap().0[1];
    assert!((y - top + 12.).abs() < 1.);
    rt.click("run-drawer-expand");
    for _ in 0..10 {
        rt.frame(1. / 60.);
    }
    assert!((offset(&rt, 140) + 12.).abs() < 1.);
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
                reader,
                folded_lanes: Default::default(),
            },
            tx,
        );
        s.navigate(route);
    });
    let mut detail = page(130, 181, false);
    let mut retry = detail.run.attempts.last().unwrap().clone();
    retry.id = "att-3".into();
    retry.number = 3;
    detail.run.attempts.push(retry);
    detail.transcript.last_mut().unwrap().attempt_id = "att-3".into();
    load(&mut reopened, detail, false);
    assert!((offset(&reopened, 140) + 12.).abs() < 1.);
    assert!(reopened.find("outline-timeline-att-2").is_some());
    click(&mut reopened, "transcript-new-updates");
    assert!(reopened.find("outline-timeline-att-3").is_some());
    assert!(reopened.find("row-msg-event:181").is_some());
}
