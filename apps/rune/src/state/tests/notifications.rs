//! System notifications: which entries post one, what it says, and what a press on it opens.

use super::*;
use crate::state::toasts_notify::MAX_NOTIFIED_ATTENTION_IDS;

#[test]
fn attention_notifications_seed_without_spam_deduplicate_batch_and_cap_memory() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-notify-test"), None);
    let mut tx = Tx::at(1.0);

    // Shell load omits attention and must NOT mark attention_seeded.
    state.apply_backend_event(
        BackendEvent::OverviewShellLoaded(ready_overview(Vec::new())),
        &mut tx,
    );
    assert!(!state.attention_seeded);

    // First AttentionLoaded seeds existing needs without emitting any notifications.
    if let Some(ov) = state.overview.as_mut() {
        ov.set_attention(
            vec![
                approval_need("need-1", "run-1", 10),
                budget_need("need-2", 11),
            ],
            Vec::new(),
        );
    }
    let first_batch = state.collect_new_attention_notifications();
    assert!(
        first_batch.is_empty(),
        "initial seed must emit zero notifications"
    );
    assert!(state.attention_seeded);
    assert!(state.notified_attention_ids.contains("need-1"));
    assert!(state.notified_attention_ids.contains("need-2"));

    // Repeating the exact same needs produces zero notifications.
    assert!(state.collect_new_attention_notifications().is_empty());

    // Adding 2 new items (1 run-backed ApprovalNeed, 1 task-backed CycleBudgetNeed) emits 2 notifications.
    if let Some(ov) = state.overview.as_mut() {
        ov.set_attention(
            vec![
                approval_need("need-1", "run-1", 10),
                approval_need("need-3", "run-3", 42),
                budget_need("need-4", 99),
            ],
            Vec::new(),
        );
    }
    let second_batch = state.collect_new_attention_notifications();
    assert_eq!(second_batch.len(), 2);
    assert_eq!(
        second_batch[0],
        rune_notify::Notification::new("need-3", "Approval required for core/implement")
            .body("Always asks")
            .info("kind", "run")
            .info("run_id", "run-3")
            .info("project", "core")
            .info("repository", "acme/core")
            .info("number", "42")
    );
    assert_eq!(
        second_batch[1],
        rune_notify::Notification::new("need-4", "Cycle budget reached on acme/core#99")
            .body("Loop core/review hit its cycle limit (3). Reset the budget to continue.")
            .info("kind", "task")
            .info("project", "core")
            .info("repository", "acme/core")
            .info("number", "99")
    );

    // A reconnect burst of 5 new needs collapses into one summary notification.
    let burst: Vec<NeedView> = (1..=5)
        .map(|i| approval_need(&format!("burst-{i}"), &format!("run-b-{i}"), 200 + i))
        .collect();
    if let Some(ov) = state.overview.as_mut() {
        ov.set_attention(burst, Vec::new());
    }
    let summary_batch = state.collect_new_attention_notifications();
    assert_eq!(summary_batch.len(), 1);
    assert_eq!(
        summary_batch[0],
        rune_notify::Notification::new("usine-attention-summary", "5 items need attention")
            .body("Approval required for core/implement and 4 more")
            .info("kind", "summary")
    );
    // All 5 burst IDs are now recorded, so refreshing again produces zero notifications.
    assert!(state.collect_new_attention_notifications().is_empty());

    // Memory stays bounded at MAX_NOTIFIED_ATTENTION_IDS (512).
    for round in 0..60 {
        let chunk: Vec<NeedView> = (0..10)
            .map(|j| {
                let idx = round * 10 + j;
                approval_need(&format!("cap-{idx}"), &format!("run-cap-{idx}"), idx as u64)
            })
            .collect();
        if let Some(ov) = state.overview.as_mut() {
            ov.set_attention(chunk, Vec::new());
        }
        let _ = state.collect_new_attention_notifications();
        assert!(
            state.notified_attention_ids.len() <= MAX_NOTIFIED_ATTENTION_IDS,
            "notified_attention_ids must stay bounded <= {MAX_NOTIFIED_ATTENTION_IDS}, got {}",
            state.notified_attention_ids.len()
        );
    }
}

#[test]
fn notification_click_routes_to_run_task_or_overview_with_instant_tx() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-click-test"), None);
    let mut boot_tx = Tx::at(0.5);
    state.apply_backend_event(
        BackendEvent::OverviewLoaded(ready_overview(Vec::new())),
        &mut boot_tx,
    );

    // 1. Run click -> Route::RunDetail
    let mut tx_run = Tx::at(10.0);
    state.handle_notification_click(
        rune_notify::Click {
            id: "need-3".to_owned(),
            info: vec![
                ("kind".to_owned(), "run".to_owned()),
                ("project".to_owned(), "core".to_owned()),
                ("run_id".to_owned(), "run-142".to_owned()),
            ],
        },
        &mut tx_run,
    );
    assert!(tx_run.requested().instant());
    assert_eq!(
        state.route,
        Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: "run-142".to_owned(),
        }
    );

    // 2. Task click without explicit repository resolves repository from project_by_id
    let mut tx_task = Tx::at(11.0);
    state.handle_notification_click(
        rune_notify::Click {
            id: "need-4".to_owned(),
            info: vec![
                ("kind".to_owned(), "task".to_owned()),
                ("project".to_owned(), "core".to_owned()),
                ("number".to_owned(), "139".to_owned()),
            ],
        },
        &mut tx_task,
    );
    assert!(tx_task.requested().instant());
    assert_eq!(
        state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 139,
        }
    );

    // 3. Summary click -> Route::Overview
    let mut tx_summary = Tx::at(12.0);
    state.handle_notification_click(
        rune_notify::Click {
            id: "usine-attention-summary".to_owned(),
            info: vec![("kind".to_owned(), "summary".to_owned())],
        },
        &mut tx_summary,
    );
    assert!(tx_summary.requested().instant());
    assert_eq!(state.route, Route::Overview);
}

/// Catches a failed approval that leaves out the reason or the item, one that also interrupts an
/// operator who sees the toast, one that nobody hears of, and a click that opens nothing.
#[test]
fn a_failed_approval_is_posted_only_out_of_focus_and_its_click_opens_the_entry() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-refusal-test"), None);
    let setup = scenes().iter().find(|(name, _)| *name == "overview");
    setup.expect("scene").1(&mut state);
    let (sender, _sent) = tokio::sync::mpsc::unbounded_channel();
    state.cmd_tx = Some(sender);
    let mut tx = Tx::at(1.0);
    let need = json!({
        "_tag": "ApprovalNeed", "id": "need-3", "runId": "run-3", "repository": "acme/core",
        "loop": "core/implement", "item": { "number": 42, "title": "Ship feature" },
        "can": { "approve": { "allowed": true } },
    });
    let on_plugin_item = json!({
        "_tag": "ApprovalNeed", "id": "need-4", "runId": "run-4", "repository": "acme/core",
        "loop": "core/triage", "item": null,
        "source": {
            "key": r#"["sentry","acme","79"]"#, "source": "sentry", "stream": "sentry.issue",
            "label": "CORE-M Error: write conflict", "url": "https://acme.sentry.io/issues/79/",
        },
        "can": { "approve": { "allowed": true } },
    });
    let overview = state.overview.as_mut().expect("overview");
    let needs = [need, on_plugin_item].map(NeedView::from_raw);
    overview.set_attention(needs.into(), Vec::new());
    state.assume_menu_bar(Some(true));
    let posted = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let system = posted.clone();
    state.post_through(Box::new(move |notification| {
        system.borrow_mut().push(notification.clone());
    }));
    let mut refuse = |state: &mut AppState, need: &str, run: &str| {
        assert!(state.approve_need(need));
        let refused = BackendEvent::RunActionFinished {
            run_id: run.to_owned(),
            label: "Approve".to_owned(),
            error: Some("The branch is gone".to_owned()),
        };
        state.apply_backend_event(refused, &mut tx);
        assert!(state.has_error_toast("The branch is gone"));
        posted.take()
    };
    let expected = rune_notify::Notification::new("usine-refused-need-3", "Couldn't approve #42")
        .body("The branch is gone")
        .info("kind", "run")
        .info("run_id", "run-3")
        .info("project", "core")
        .info("repository", "acme/core")
        .info("number", "42");

    let mut focus = Tx::at(1.0);
    state.on_window_focus(true, &mut focus);
    assert_eq!(refuse(&mut state, "need-3", "run-3"), []);
    state.on_window_focus(false, &mut focus);
    assert_eq!(
        refuse(&mut state, "need-3", "run-3"),
        std::slice::from_ref(&expected)
    );
    let title = "Couldn't approve CORE-M Error: write conflict";
    let on_plugin_item = rune_notify::Notification::new("usine-refused-need-4", title)
        .body("The branch is gone")
        .info("kind", "run")
        .info("run_id", "run-4")
        .info("project", "core")
        .info("repository", "acme/core");
    assert_eq!(refuse(&mut state, "need-4", "run-4"), [on_plugin_item]);
    // A window that hides can keep its focus.
    state.on_window_focus(true, &mut focus);
    state.on_close_request(&mut focus);
    assert!(state.window_hidden());
    assert_eq!(refuse(&mut state, "need-3", "run-3"), [expected]);
    // The system shows the window again without the app, as a press on the Dock icon does.
    state.on_window_visibility(false);
    state.on_window_visibility(true);
    state.on_window_focus(true, &mut focus);
    assert_eq!(refuse(&mut state, "need-3", "run-3"), []);

    state.on_close_request(&mut focus);
    assert!(state.window_hidden());
    let info = [("kind", "run"), ("run_id", "run-3"), ("project", "core")];
    let click = rune_notify::Click {
        id: "usine-refused-need-3".to_owned(),
        info: info.map(|(k, v)| (k.to_owned(), v.to_owned())).into(),
    };
    state.handle_notification_click(click, &mut focus);
    assert!(!state.window_hidden());
    let run = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-3".to_owned(),
    };
    assert_eq!(state.route, run);
}

/// Catches a notification service that holds up the window while it starts, a notification that
/// overtakes an earlier one, and one that is lost because the system refused the one before.
#[test]
fn a_slow_notification_service_gets_every_notification_in_order_without_a_wait() {
    use std::sync::mpsc::channel;
    use std::time::Duration;
    const LIMIT: Duration = Duration::from_secs(10);
    let (start, started) = channel();
    let (service, received) = channel();
    let post = crate::state::toasts_notify::post_in_background(move |notification| {
        started.recv_timeout(LIMIT).expect("start");
        service.send(notification.clone()).expect("test");
        false
    });
    let sent = ["first", "second"].map(|id| rune_notify::Notification::new(id, "Approve"));
    sent.iter().for_each(post);
    assert!(received.try_recv().is_err());
    for expected in sent {
        start.send(()).expect("service");
        assert_eq!(received.recv_timeout(LIMIT), Ok(expected));
    }
}
