use std::path::PathBuf;

use rune::{Env, Runtime};
use tokio::sync::mpsc;

use crate::state::{AppState, Route, scenes};
use crate::ui::{on_key, view};

fn run_scene(scene_name: &str) -> Runtime<AppState> {
    let (tx, _rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-shell-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == scene_name)
        .unwrap_or_else(|| panic!("scene `{scene_name}` should exist"));
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    rt
}

fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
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
fn task_detail_uses_top_breadcrumbs_and_omits_redundant_back_bar() {
    let rt = run_scene("task");
    let texts = collect_text(&rt);

    assert!(
        texts.iter().any(|t| t == "Issue #142"),
        "TaskDetail active breadcrumb must format as Issue #142; got: {texts:?}"
    );
    assert!(
        !texts.iter().any(|t| t == "/"),
        "Breadcrumbs must use chevron icons instead of literal '/' separators"
    );
    assert!(rt.find("task-detail-back-bar").is_none());
    assert!(rt.find("task-back-board").is_none());
    assert!(rt.find("task-back-tasks").is_none());
}

#[test]
fn run_detail_shows_clickable_task_breadcrumb_and_omits_redundant_back_button() {
    let mut rt = run_scene("run");
    let texts = collect_text(&rt);

    assert!(
        rt.find("run-back-btn").is_none(),
        "RunDetail must not render redundant Back to board/overview button"
    );
    assert!(
        rt.find("run-detail-back-bar").is_none(),
        "RunDetail loading view must not render redundant back bar"
    );
    assert!(
        rt.find("breadcrumb-run-task").is_some(),
        "RunDetail must show clickable middle Task breadcrumb when run resolves a task"
    );
    assert!(
        texts.iter().any(|t| t == "Issue #142"),
        "RunDetail middle breadcrumb must format resolved task as Issue #142"
    );
    assert!(
        texts.iter().any(|t| t.starts_with("Run ")),
        "RunDetail active breadcrumb must show Run <short-id>"
    );

    let (x, y) = rt
        .find("breadcrumb-run-task")
        .expect("breadcrumb-run-task visible");
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);

    assert_eq!(
        rt.state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 142,
        }
    );
}

#[test]
fn operation_action_handles_refusal_immediate_dispatch_and_confirm_dialog() {
    use serde_json::{Map, json};
    use usine_rune_core::api::types::{Action, Can, Message};
    use usine_rune_core::commands::{AppCommand, BackendEvent};

    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-shell-op-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == "overview")
        .expect("overview scene");
    setup_fn(&mut state);
    while rx.try_recv().is_ok() {}

    let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();

    let mut params = Map::new();
    params.insert("scope".to_owned(), json!("all"));

    // 1. Refused operation pushes an error toast and dispatches nothing.
    let refused_action = Action::Operation {
        label: "Sync webhooks".to_owned(),
        operation: "github.sync_webhooks".to_owned(),
        parameters: params.clone(),
        repository: Some("acme/core".to_owned()),
        confirm: true,
        can: Can::refused(Message {
            code: "forbidden".to_owned(),
            data: json!({}),
            message: "Admin permission required.".to_owned(),
        }),
    };
    rt.update(|s, rtx| s.trigger_operation_action(refused_action.clone(), rtx));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.pending_operation_confirm.is_none());
    assert!(rx.try_recv().is_err());
    assert!(
        rt.state
            .toast_stack
            .entries()
            .iter()
            .any(|t| t.options.is_error() && t.options.title == "Admin permission required.")
    );

    // 2. Non-confirmed operation dispatches AppCommand::CallOperation immediately.
    let immediate_action = Action::Operation {
        label: "Refresh source".to_owned(),
        operation: "github.poll".to_owned(),
        parameters: params.clone(),
        repository: Some("acme/core".to_owned()),
        confirm: false,
        can: Can::allowed(),
    };
    rt.update(|s, rtx| s.trigger_operation_action(immediate_action.clone(), rtx));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.pending_operation_confirm.is_none());
    let cmd = rx.try_recv().expect("immediate CallOperation command");
    let AppCommand::CallOperation {
        request_id: id1, ..
    } = cmd
    else {
        panic!("expected operation")
    };
    assert!(matches!(
        cmd,
        AppCommand::CallOperation {
            ref operation,
            ref label,
            ref repository,
            ..
        } if operation == "github.poll"
            && label == "Refresh source"
            && repository.as_deref() == Some("acme/core")
    ));

    rt.update(|s, rtx| {
        s.apply_backend_event(
            BackendEvent::OperationResult {
                request_id: id1,
                operation: "github.poll".to_owned(),
                label: "Refresh source".to_owned(),
                result: Err("upstream timeout".to_owned()),
            },
            rtx,
        );
    });

    // 3. Confirmed operation opens dialog; Cancel clears without dispatching.
    let confirmed_action = Action::Operation {
        label: "Reset source cursor".to_owned(),
        operation: "github.reset_cursor".to_owned(),
        parameters: params.clone(),
        repository: Some("acme/core".to_owned()),
        confirm: true,
        can: Can::allowed(),
    };
    rt.update(|s, rtx| s.trigger_operation_action(confirmed_action.clone(), rtx));
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(rt.find("operation-confirm-cancel-btn").is_some());
    assert!(rt.find("operation-confirm-submit-btn").is_some());
    assert!(rx.try_recv().is_err());

    let (cx, cy) = rt
        .find("operation-confirm-cancel-btn")
        .expect("cancel button");
    rt.pointer_down(cx, cy);
    rt.pointer_up(cx, cy);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.pending_operation_confirm.is_none());
    assert!(rx.try_recv().is_err());

    // 4. Re-open and Confirm -> dispatches CallOperation & clears pending state.
    rt.update(|s, rtx| s.trigger_operation_action(confirmed_action.clone(), rtx));
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    let (sx, sy) = rt
        .find("operation-confirm-submit-btn")
        .expect("submit button");
    rt.pointer_down(sx, sy);
    rt.pointer_up(sx, sy);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.pending_operation_confirm.is_none());
    let cmd = rx.try_recv().expect("confirmed CallOperation command");
    let AppCommand::CallOperation {
        request_id: id2, ..
    } = cmd
    else {
        panic!("expected operation")
    };
    assert!(matches!(
        cmd,
        AppCommand::CallOperation {
            ref operation,
            ref label,
            ref repository,
            ..
        } if operation == "github.reset_cursor"
            && label == "Reset source cursor"
            && repository.as_deref() == Some("acme/core")
    ));

    // 5. OperationResult events surface success and error toasts.
    rt.update(|s, rtx| {
        s.apply_backend_event(
            BackendEvent::OperationResult {
                request_id: id2,
                operation: "github.reset_cursor".to_owned(),
                label: "Reset source cursor".to_owned(),
                result: Ok(Message {
                    code: "ok".to_owned(),
                    data: json!({}),
                    message: "Cursor reset for acme/core.".to_owned(),
                }),
            },
            rtx,
        );
    });
    assert!(
        rt.state
            .toast_stack
            .entries()
            .iter()
            .any(|t| !t.options.is_error() && t.options.title == "Cursor reset for acme/core.")
    );
    assert!(rt.state.toast_stack.entries().iter().any(|t| {
        t.options.is_error() && t.options.title == "Refresh source failed: upstream timeout"
    }));
}
