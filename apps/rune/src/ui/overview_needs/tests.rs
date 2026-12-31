mod pending;

use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, col};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{Action, FactoryOverview, Message, NeedView, StallReasonView};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::{attention_section, need_accent_color, need_kind_label};
use crate::state::{AppState, NeedAction};
use crate::theme::UsineTheme;
use crate::ui::scenes::sample_run_summary;
use crate::ui::tests_design::{is_disabled, keyed};

fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements().into_iter().filter(|el| !el.exiting) {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

/// Shows the active entries of `state`, in the notification tray when it is open.
fn rows(state: AppState) -> Runtime<AppState> {
    let view = |s: &AppState, _: &mut Cx<AppState>| {
        let needs = s.overview.as_ref().unwrap().needs_you();
        let compact = s.notification_tray_open;
        let rows = needs
            .iter()
            .map(|need| super::render_need_row(need, s, compact, &s.theme));
        col().w(800.0).children(rows)
    };
    let mut rt = Runtime::new(state, view, (840.0, 900.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt
}

fn scene_rows(
    scene: &str,
    compact: bool,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-needs"), Some(tx));
    let (_, setup) = crate::state::scenes()
        .iter()
        .find(|(name, _)| *name == scene)
        .unwrap();
    setup(&mut state);
    state.notification_tray_open = compact;
    (rows(state), rx)
}

fn finish(rt: &mut Runtime<AppState>, request_id: u64, result: Result<Message, String>) {
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::OperationResult {
                request_id,
                operation: "usine.approve".into(),
                label: "Approve".into(),
                result,
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
}

#[test]
fn approval_disables_the_entry_until_failure_or_removes_it_on_success() {
    for compact in [false, true] {
        let (mut rt, mut rx) = scene_rows("overview", compact);
        let prefix = if compact { "tray-need" } else { "need" };
        let approve = format!("{prefix}-notice-action-need-approval-1-0");
        for failed in [true, false] {
            rt.click(&approve);
            let Ok(AppCommand::CallOperation {
                request_id,
                operation,
                parameters,
                ..
            }) = rx.try_recv()
            else {
                panic!("expected the notice's operation");
            };
            assert_eq!(operation, "usine.approve");
            assert_eq!(parameters["runId"], "run-142");
            for action in ["notice-action", "cancel-run", "open-run", "dismiss"] {
                let index = if action == "notice-action" { "-0" } else { "" };
                rt.click(&format!("{prefix}-{action}-need-approval-1{index}"));
            }
            assert!(rx.try_recv().is_err());
            assert!(
                rt.find(&format!("{prefix}-confirm-cancel-need-approval-1"))
                    .is_none()
            );
            let result = if failed {
                Err("Approval refused".to_owned())
            } else {
                Ok(Message::default())
            };
            finish(&mut rt, request_id, result);
            assert_eq!(rt.find(&approve).is_some(), failed);
            assert!(
                rt.find(&format!("{prefix}-notice-action-need-failure-1-0"))
                    .is_some()
            );
        }
    }
}

const CI_REFUSAL: &str = "You can't apply CI labels on main.";
const PICK_REFUSAL: &str = "You can't pick an outcome on main.";

fn refused(reason: &str) -> serde_json::Value {
    json!({"allowed":false, "reason":{"code":"access.denied", "message":reason}})
}

/// A failed run as the server sends it to an operator, or to a viewer: without Retry, and with
/// the other operations refused.
fn failed_run(viewer: bool) -> NeedView {
    let action = |label: &str, operation: &str, parameters: serde_json::Value, refusal: &str| {
        let can = if viewer {
            refused(refusal)
        } else {
            json!({"allowed":true})
        };
        json!({"_tag":"Operation", "label":label, "operation":operation,
            "parameters":parameters, "can":can})
    };
    let mut actions = vec![
        action(
            "Apply CI labels",
            "usine.apply_ci_labels",
            json!({"runId":"run-9","attemptId":"a"}),
            CI_REFUSAL,
        ),
        action(
            "Pick ship",
            "usine.pick_outcome",
            json!({"runId":"run-9","attemptId":"a","outcome":"ship"}),
            PICK_REFUSAL,
        ),
    ];
    if !viewer {
        actions.push(action("Retry", "usine.retry", json!({"runId":"run-9"}), ""));
    }
    let retry = if viewer {
        refused("You can't retry.")
    } else {
        json!({"allowed":true})
    };
    NeedView::from_raw(json!({
        "_tag":"RunFailureNeed", "id":"failure", "runId":"run-9",
        "can":{"retry":retry, "dismissNeed":{"allowed":true}},
        "outcomePick":{"attemptId":"a","outcomes":["ship"]},
        "unfinishedCiAttemptId":"a",
        "notice":{"title":"main/work: failed", "message":"Checks did not pass.", "actions":actions}
    }))
}

fn need_rows(
    needs: Vec<NeedView>,
    compact: bool,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(Default::default(), Some(tx));
    crate::ui::scenes::seed_ready_base(&mut state);
    let overview = state.overview.as_mut().unwrap();
    overview.set_attention(needs, vec![]);
    state.notification_tray_open = compact;
    (rows(state), rx)
}

/// Shows `needs` on Overview, or in the notification tray above it.
fn screen(
    needs: Vec<NeedView>,
    tray: bool,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = crate::ui::tests::build_scene_runtime("overview");
    let overview = rt.state.overview.as_mut().unwrap();
    overview.set_attention(needs, vec![]);
    rt.state.sync_attention();
    rt.state.notification_tray_open = tray;
    // Tall enough for the last table of Overview.
    rt.set_viewport((1360.0, 2400.0), 1.0);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    (rt, rx)
}

/// The labels of the entry's buttons, with whether each is disabled.
fn buttons(rt: &Runtime<AppState>) -> Vec<(String, bool)> {
    let tree = rt.accessibility_tree();
    let nodes = tree.nodes.iter().map(|(_, node)| node);
    nodes
        .filter(|node| node.role() == rune::rune_a11y::Role::Button)
        .filter_map(|node| Some((node.label()?.to_owned(), node.is_disabled())))
        .collect()
}

fn assert_disabled(rt: &Runtime<AppState>, label: &str) {
    let buttons = buttons(rt);
    assert!(
        buttons.contains(&(label.to_owned(), true)),
        "{label} should be disabled: {buttons:?}"
    );
}

/// Catches buttons that the desktop app builds from the need beside the server's own.
#[test]
fn a_failed_run_has_each_of_its_notices_actions_once() {
    let (rt, _rx) = need_rows(vec![failed_run(false)], false);
    let buttons = buttons(&rt);
    let labels: Vec<&str> = buttons.iter().map(|(label, _)| label.as_str()).collect();
    assert_eq!(
        labels,
        [
            "Apply CI labels",
            "Pick ship",
            "Retry",
            "Open run",
            "Details",
            "Dismiss"
        ]
    );
}

/// Catches a button that a viewer can press, only for the server to refuse it, one that shows the
/// reason of another, and a Retry that the server left out.
#[test]
fn a_viewer_sees_the_failed_runs_buttons_disabled_each_with_its_reason() {
    for compact in [false, true] {
        let (mut rt, mut rx) = screen(vec![failed_run(true)], compact);
        assert!(!buttons(&rt).iter().any(|(label, _)| label == "Retry"));
        while rx.try_recv().is_ok() {}
        let prefix = if compact { "tray-need" } else { "need" };
        for (index, label, reason) in [
            (0, "Apply CI labels", CI_REFUSAL),
            (1, "Pick ship", PICK_REFUSAL),
        ] {
            let key = format!("{prefix}-notice-action-failure-{index}");
            let button = keyed(&rt.elements(), &key).clone();
            assert_eq!(button.label.as_deref(), Some(label));
            assert_eq!(button.help.as_deref(), Some(reason));
            assert!(is_disabled(&rt, &key), "{key}");
            rt.click(&key);
        }
        assert!(rx.try_recv().is_err());
    }
}

/// Catches a disabled Cancel run that doesn't say why, or that gives the reason of Approve.
#[test]
fn a_refused_approval_and_cancellation_each_show_their_reason() {
    for compact in [false, true] {
        let approval = NeedView::from_raw(json!({
            "_tag":"ApprovalNeed", "id":"review", "runId":"run-9",
            "can":{"approve":refused("No approval access."), "cancel":refused("No cancel access.")},
            "notice":{"title":"Review", "actions":[{"_tag":"Operation", "label":"Approve",
                "operation":"usine.approve", "parameters":{"runId":"run-9"},
                "can":refused("No approval access.")}]}
        }));
        let (mut rt, mut rx) = need_rows(vec![approval], compact);
        let prefix = if compact { "tray-need" } else { "need" };
        for (key, label, reason) in [
            ("notice-action-review-0", "Approve", "No approval access."),
            ("cancel-run-review", "Cancel run", "No cancel access."),
        ] {
            assert_disabled(&rt, label);
            let key = format!("{prefix}-{key}");
            let help = keyed(&rt.elements(), &key).help.clone();
            assert_eq!(help.as_deref(), Some(reason), "{key}");
            rt.click(&key);
        }
        assert!(!super::asks_to_confirm(&rt.state));
        assert!(rx.try_recv().is_err());
    }
}

/// Catches an Overview that has nothing to show and says something else than the web app.
#[test]
fn an_empty_overview_says_nothing_needs_attention() {
    let (mut rt, _rx) = crate::ui::tests::build_scene_runtime("overview");
    let overview = rt.state.overview.as_mut().unwrap();
    overview.set_attention(vec![], vec![]);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "Nothing needs attention"));
}

/// Catches approvals of one loop that show nothing but the loop, so that the operator can't tell
/// which issue they approve.
#[test]
fn approvals_of_one_loop_each_show_and_link_their_item() {
    let issues = [
        (
            142,
            "Stream SSE delta updates directly into active transcript",
        ),
        (
            151,
            "Retry a webhook delivery that the receiver answered with HTTP 503",
        ),
    ];
    for list in ["need", "tray-need", "need-dismissed"] {
        for (index, (number, title)) in issues.into_iter().enumerate() {
            let (mut rt, _rx) = crate::ui::tests::build_scene_runtime("need-approvals");
            rt.state.notification_tray_open = list == "tray-need";
            if list == "need-dismissed" {
                let overview = rt.state.overview.as_mut().unwrap();
                let needs = overview.needs_you().to_vec();
                overview.set_attention(vec![], needs);
                rt.state.dismissed_expanded = true;
            }
            rt.set_viewport((1360.0, 2400.0), 1.0);
            rt.invalidate();
            rt.frame(1.0 / 60.0);
            rt.settle_all();
            // Pressed on the entry, then in Details.
            let id = format!("need-approval-{}", index + 1);
            for key in [format!("{list}-item-{id}"), "need-details-item".to_owned()] {
                let elements = rt.elements();
                let link = keyed(&elements, &key);
                let label = format!("#{number} {title}");
                assert_eq!(link.label.as_deref(), Some(label.as_str()), "{key}");
                assert_eq!(link.text.as_deref(), Some(title), "{key}");
                let mark = format!("#{number}");
                assert!(
                    elements.iter().any(|el| el.path.starts_with(&link.path)
                        && el.text.as_deref() == Some(mark.as_str())),
                    "{key} has no {mark}"
                );
                let texts = collect_text(&rt);
                for notice in [
                    "core/implement: approval needed",
                    "Loop requires operator approval before opening a pull request.",
                ] {
                    assert!(texts.iter().any(|text| text == notice), "{key}: {notice}");
                }
                rt.click(&key);
                let url = format!("https://github.com/acme/core/issues/{number}");
                assert_eq!(rt.take_url_requests(), [url], "{key}");
                if key != "need-details-item" {
                    rt.click(&format!("{list}-details-{id}"));
                    rt.settle_all();
                }
            }
        }
    }
}

/// Catches an approval of a run on a plugin's item that shows only its loop, in any place that shows
/// the GitHub item of another approval.
#[test]
fn an_approval_shows_and_links_the_item_of_a_plugins_stream() {
    let label = "CORE-M Error: write conflict";
    for list in ["need", "tray-need", "need-dismissed"] {
        let (mut rt, _rx) = crate::ui::tests::build_scene_runtime("overview-approval-plugin-item");
        rt.state.notification_tray_open = list == "tray-need";
        if list == "need-dismissed" {
            let overview = rt.state.overview.as_mut().unwrap();
            let needs = overview.needs_you().to_vec();
            overview.set_attention(vec![], needs);
            rt.state.dismissed_expanded = true;
        }
        rt.set_viewport((1360.0, 2400.0), 1.0);
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        let entry = format!("{list}-item-need-approval-sentry");
        for key in [entry.as_str(), "need-details-item"] {
            assert_eq!(
                keyed(&rt.elements(), key).label.as_deref(),
                Some(label),
                "{key}"
            );
            let texts = collect_text(&rt);
            let title = "core/triage: approval needed";
            assert!(texts.iter().any(|text| text == title), "{key}: {texts:?}");
            rt.click(key);
            let url = "https://acme.sentry.io/issues/7909215722/";
            assert_eq!(rt.take_url_requests(), [url], "{key}");
            if key == entry {
                rt.click(&format!("{list}-details-need-approval-sentry"));
                rt.settle_all();
            }
        }
    }
}

#[test]
fn an_action_on_the_failed_run_disables_the_others_until_its_result() {
    let (mut rt, mut rx) = need_rows(vec![failed_run(false)], false);
    rt.click("need-notice-action-failure-1");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation {operation, ..})
        if operation == "usine.pick_outcome")
    );
    for label in ["Apply CI labels", "Retry", "Dismiss"] {
        assert_disabled(&rt, label);
    }
    rt.click("need-notice-action-failure-2");
    rt.click("need-dismiss-failure");
    assert!(rx.try_recv().is_err());

    let (mut rt, mut rx) = need_rows(vec![failed_run(false)], false);
    rt.click("need-dismiss-failure");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::DismissNeed { .. })));
    assert_disabled(&rt, "Pick ship");
    rt.click("need-notice-action-failure-1");
    assert!(rx.try_recv().is_err());
}

/// Catches a desktop sentence in place of the server's, which counts the refunded runs.
#[test]
fn a_used_up_cycle_budget_shows_the_servers_message() {
    for compact in [false, true] {
        let (rt, _rx) = scene_rows("overview", compact);
        let texts = collect_text(&rt);
        for expected in [
            "Cycle budget exhausted on acme/core#139",
            "3 completed rounds. core/review: 3 runs, 1 refunded",
        ] {
            assert!(
                texts.iter().any(|text| text == expected),
                "missing {expected}: {texts:?}"
            );
        }
    }
}

/// Catches a used-up cycle budget that hides how much its pull request grew, that calls out growth
/// of half or less, that hides the newest review without a size, or that opens another page.
#[test]
fn a_used_up_cycle_budget_shows_how_much_its_pull_request_grew() {
    for compact in [false, true] {
        let (mut rt, _rx) = scene_rows("cycle-budgets", compact);
        let prefix = if compact { "tray-need" } else { "need" };
        let texts = collect_text(&rt);
        let factors: Vec<_> = texts.iter().filter(|text| text.ends_with('×')).collect();
        assert_eq!(factors, ["3.2×"]);
        let sizes: Vec<_> = texts
            .iter()
            .filter(|text| text.starts_with(['+', '−', '→']))
            .collect();
        assert_eq!(
            sizes,
            [
                "+412", "−30", "→", "+1,303", "−116", "+400", "−12", "→", "+600", "−20", "+400",
                "−12", "→", "+599", "−20"
            ]
        );
        for number in [139, 141, 143, 145] {
            rt.click(&format!("{prefix}-budget-{number}-latest-review"));
            let url = format!("https://github.com/acme/core/pull/{number}#pullrequestreview-2");
            assert_eq!(rt.take_url_requests(), [url]);
        }
        let paths = rt.elements().into_iter().map(|el| el.path);
        let reviews = paths.filter(|path| path.ends_with("latest-review")).count();
        assert_eq!(reviews, 4, "the entry of the issue has no review");
    }
}

/// Catches Discard leftovers, which deletes work, running on its first click.
#[test]
fn discard_leftovers_sends_nothing_until_it_is_confirmed() {
    for compact in [false, true] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-discard"), Some(tx));
        let mut scenes = crate::state::scenes().iter();
        let (_, setup) = scenes.find(|(name, _)| *name == "need-kinds").unwrap();
        setup(&mut state);
        state.notification_tray_open = compact;
        let size = (1360.0, 1800.0);
        let mut rt = Runtime::new(state, crate::ui::view, size, Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        let mut discards = move || {
            let sent = std::iter::from_fn(|| rx.try_recv().ok());
            sent.filter(|cmd| {
                matches!(cmd, AppCommand::CallOperation { operation, parameters, .. }
                if operation == "usine.discard_leftovers" && parameters["worker"] == "retired-1")
            })
            .count()
        };
        let prefix = if compact { "tray-need" } else { "need" };
        rt.click(&format!("{prefix}-notice-action-need-worker-1-0"));
        rt.settle_all();
        assert_eq!(discards(), 0);
        let confirm = keyed(&rt.elements(), "operation-confirm-submit-btn")
            .label
            .clone();
        assert_eq!(confirm.as_deref(), Some("Discard leftovers"));

        rt.click("operation-confirm-cancel-btn");
        rt.settle_all();
        assert_eq!(discards(), 0);
        assert!(rt.state.pending_operation_confirm.is_none());

        rt.click(&format!("{prefix}-notice-action-need-worker-1-0"));
        rt.settle_all();
        rt.click("operation-confirm-submit-btn");
        assert_eq!(discards(), 1);
    }
}

/// Catches a confirmation that outlives its entry and still sends the operation, and one that closes
/// while its entry is only dismissed.
#[test]
fn a_confirmation_closes_once_a_read_has_no_entry_for_it() {
    type Read = fn(NeedView) -> (Vec<NeedView>, Vec<NeedView>);
    let reads: [(&str, Read, bool); 4] = [
        ("unchanged", |need| (vec![need], vec![]), true),
        ("dismissed", |need| (vec![], vec![need]), true),
        ("gone", |_| (vec![], vec![]), false),
        (
            "without the button",
            |mut need| {
                need.raw["notice"]["actions"] = json!([]);
                (vec![need], vec![])
            },
            false,
        ),
    ];
    for compact in [false, true] {
        for (case, read, stays) in reads {
            let (mut rt, mut rx) = crate::ui::tests::build_scene_runtime("need-kinds");
            rt.state.notification_tray_open = compact;
            rt.set_viewport((1360.0, 2400.0), 1.0);
            rt.invalidate();
            rt.frame(1.0 / 60.0);
            rt.settle_all();
            let prefix = if compact { "tray-need" } else { "need" };
            rt.click(&format!("{prefix}-notice-action-need-worker-1-0"));
            rt.settle_all();
            assert!(rt.find("operation-confirm-submit-btn").is_some(), "{case}");
            while rx.try_recv().is_ok() {}

            let needs = rt.state.overview.as_ref().unwrap().needs_you();
            let worker = needs.iter().find(|need| need.id() == "need-worker-1");
            let (needs_you, dismissed_needs) = read(worker.unwrap().clone());
            let loaded = BackendEvent::AttentionLoaded {
                needs_you,
                dismissed_needs,
            };
            rt.update(|s, tx| s.apply_backend_event(loaded, tx));
            rt.frame(1.0 / 60.0);
            rt.settle_all();
            let open = rt.find("operation-confirm-submit-btn").is_some();
            assert_eq!(open, stays, "{case}");
            if open {
                rt.click("operation-confirm-submit-btn");
            }
            let sent = std::iter::from_fn(|| rx.try_recv().ok());
            let discards = sent.filter(|cmd| matches!(cmd, AppCommand::CallOperation { .. }));
            assert_eq!(discards.count(), usize::from(stays), "{case}");
        }
    }
}

/// Catches a read of the entries that closes a confirmation from another place, such as a stalled
/// item.
#[test]
fn a_confirmation_that_no_entry_opened_outlives_a_read() {
    let (mut rt, _rx) = screen(vec![failed_run(false)], false);
    let discard = json!({"_tag":"Operation", "label":"Discard leftovers",
        "operation":"usine.discard_leftovers", "parameters":{"worker":"retired-1"},
        "confirm":true, "can":{"allowed":true}});
    let discard: Action = serde_json::from_value(discard).unwrap();
    rt.update(|s, tx| s.trigger_operation_action(discard, tx));
    let loaded = BackendEvent::AttentionLoaded {
        needs_you: vec![],
        dismissed_needs: vec![],
    };
    rt.update(|s, tx| s.apply_backend_event(loaded, tx));
    assert!(rt.state.pending_operation_confirm.is_some());
}

/// Catches an entry that can be dismissed while its leftovers are being discarded, which would lose
/// the error, and the reverse.
#[test]
fn discarding_and_dismissing_a_removed_worker_wait_for_each_other() {
    for compact in [false, true] {
        let prefix = if compact { "tray-need" } else { "need" };
        let discard = format!("{prefix}-notice-action-need-worker-1-0");
        let dismiss = format!("{prefix}-dismiss-need-worker-1");
        let (mut rt, mut rx) = scene_rows("need-kinds", compact);
        let entry = rt.state.overview.as_ref().unwrap().needs_you();
        let entry = entry.iter().find(|need| need.id() == "need-worker-1");
        let dismissal = NeedAction::Dismiss {
            id: entry.unwrap().attention_id(),
            revision: entry.unwrap().attention_revision(),
            run_id: None,
        };

        rt.click(&discard);
        let confirmed = rt.state.pending_operation_confirm.take();
        let confirmed = confirmed.expect("a confirmation");
        // The dismissal arrives before the entry renders again.
        rt.update(|s, _| {
            s.call_operation(confirmed.clone());
            s.start_need_action(dismissal.clone());
        });
        let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
            panic!("expected the discard");
        };
        rt.frame(1.0 / 60.0);
        rt.click(&dismiss);
        assert!(rx.try_recv().is_err());

        finish(&mut rt, request_id, Err("The worker is busy".to_owned()));
        assert!(collect_text(&rt).iter().any(|t| t == "The worker is busy"));
        rt.click(&dismiss);
        assert!(matches!(rx.try_recv(), Ok(AppCommand::DismissNeed { .. })));
        rt.click(&discard);
        assert!(rt.state.pending_operation_confirm.is_none());
        // Confirmed on the Workers page, or before the entry renders again.
        rt.update(|s, _| s.call_operation(confirmed.clone()));
        assert!(rx.try_recv().is_err());
    }
}

/// Catches a result that locks or removes the entries of another run or cycle budget.
#[test]
fn an_operation_settles_only_the_entries_and_stalls_of_its_run_or_ask() {
    let calls = [
        ("run-1", "usine.retry", "runId"),
        ("run-2", "usine.retry", "runId"),
        ("ask-1", "usine.reset_cycle_budget", "askId"),
        ("ask-2", "usine.reset_cycle_budget", "askId"),
    ];
    for (settled, ..) in calls {
        let needs = calls.map(|(id, operation, parameter)| {
            let mut need = json!({"_tag":"CycleBudgetNeed", "id":id, "ask":{"id":id},
                "notice":{"title":id, "actions":[{"_tag":"Operation", "label":format!("Act on {id}"),
                    "operation":operation, "parameters":{parameter:id}}]}});
            if parameter == "runId" {
                need["_tag"] = json!("RunFailureNeed");
                need["runId"] = json!(id);
                need["ask"] = json!(null);
            }
            NeedView::from_raw(need)
        });
        let (mut rt, mut rx) = need_rows(needs.to_vec(), false);
        let template = rt.state.desk.not_moving[0].clone();
        rt.state.desk.not_moving = calls
            .map(|(id, _, parameter)| {
                let mut stalled = template.clone();
                stalled.item.item_key = id.to_owned();
                stalled.reason = if parameter == "runId" {
                    StallReasonView::RunFailed {
                        run: sample_run_summary(id, "core/implement", "Failed"),
                        agent_changed_since_configuration_failure: false,
                    }
                } else {
                    let ask = json!({"_tag":"CycleBudgetUsedUp", "ask":{"id":id, "itemKey":id,
                        "repository":"acme/core", "loop":"core/review", "limit":3}});
                    serde_json::from_value(ask).unwrap()
                };
                stalled
            })
            .to_vec();

        rt.click(&format!("need-notice-action-{settled}-0"));
        let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
            panic!("expected the operation on {settled}");
        };
        rt.frame(1.0 / 60.0);
        for (id, ..) in calls {
            let button = (format!("Act on {id}"), id == settled);
            assert!(buttons(&rt).contains(&button), "{id} while {settled} runs");
        }

        finish(&mut rt, request_id, Ok(Message::default()));
        let others: Vec<_> = calls
            .map(|(id, ..)| id)
            .into_iter()
            .filter(|id| *id != settled)
            .collect();
        let needs = rt.state.overview.as_ref().unwrap().needs_you();
        assert_eq!(needs.iter().map(NeedView::id).collect::<Vec<_>>(), others);
        let stalled = rt.state.desk.not_moving.iter();
        let stalled: Vec<_> = stalled.map(|s| s.item.item_key.as_str()).collect();
        assert_eq!(stalled, others);
    }
}

#[test]
fn budget_reset_keeps_the_stall_on_failure_and_removes_it_on_success() {
    let (mut rt, mut rx) = scene_rows("overview", false);
    let reset = "need-notice-action-need-budget-1-0";
    for success in [false, true] {
        rt.click(reset);
        let Ok(AppCommand::CallOperation {
            request_id,
            parameters,
            ..
        }) = rx.try_recv()
        else {
            panic!("expected a budget reset");
        };
        assert_eq!(parameters["askId"], "ask-budget-9");
        // The other buttons of the entry wait for the result.
        rt.click("need-dismiss-need-budget-1");
        assert!(rx.try_recv().is_err());
        let result = if success {
            Ok(Message::default())
        } else {
            Err("Refused".to_owned())
        };
        finish(&mut rt, request_id, result);
        assert_eq!(rt.find(reset).is_none(), success);
        assert_eq!(rt.state.desk.not_moving.is_empty(), success);
        assert_eq!(collect_text(&rt).iter().any(|t| t == "Refused"), !success);
    }
}

#[test]
fn overview_and_tray_target_the_waiting_session_and_pending_thread() {
    use usine_rune_core::api::types::InterventionTarget;
    use usine_rune_core::commands::InterveneKind;

    for compact in [false, true] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-wait"), Some(tx));
        state.notification_tray_open = compact;
        fn view(s: &AppState, _: &mut Cx<AppState>) -> El {
            let compact = s.notification_tray_open;
            let wait = NeedView::from_raw(json!({
                "_tag":"BackgroundWaitNeed", "id":"wait", "runId":"r", "attemptId":"a",
                "target":{"_tag":"Child","sessionId":"child"}, "can":{"intervene":{"allowed":true}}
            }));
            let permission = NeedView::from_raw(json!({
                "_tag":"PermissionRequestNeed", "id":"permission", "conversation":"thread",
                "summary":"Create issue", "target":"acme/web"
            }));
            col()
                .w(800.0)
                .child(super::render_need_row(&wait, s, compact, &s.theme))
                .child(super::render_need_row(&permission, s, compact, &s.theme))
        }
        let mut rt = Runtime::new(state, view, (840.0, 620.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        let texts = collect_text(&rt);
        for label in [
            "Return the answer now",
            "Open conversation",
            "Create issue",
            "acme/web",
        ] {
            assert!(texts.iter().any(|text| text == label), "{label}: {texts:?}");
        }
        let prefix = if compact { "tray-need" } else { "need" };
        rt.click(&format!("{prefix}-return-answer-wait"));
        assert!(matches!(rx.try_recv(), Ok(AppCommand::Intervene {
            run_id, attempt_id, target: Some(InterventionTarget::Child { session_id }),
            action: InterveneKind::ReturnAnswer,
            review_request: None,
        }) if run_id == "r" && attempt_id == "a" && session_id == "child"));
        rt.click(&format!("{prefix}-open-conversation-permission"));
        assert!(!rt.state.notification_tray_open);
        assert!(rt.state.conversation_panel.open);
        assert!(
            std::iter::from_fn(|| rx.try_recv().ok())
                .any(|cmd| matches!(cmd, AppCommand::SelectConversation(id) if id == "thread"))
        );
    }
}

/// Catches a Dismiss button, disabled or not, on an entry that the server refuses to dismiss.
#[test]
fn a_permission_request_has_no_dismiss_and_a_failed_run_has_one() {
    for compact in [false, true] {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-dismiss"), None);
        let (_, setup) = crate::state::scenes()
            .iter()
            .find(|(name, _)| *name == "need-permission")
            .unwrap();
        setup(&mut state);
        state.notification_tray_open = compact;
        let mut rt = Runtime::new(
            state,
            |s, _| {
                let mut rows = col().w(800.0);
                for need in s.overview.as_ref().unwrap().needs_you() {
                    rows = rows.child(super::render_need_row(
                        need,
                        s,
                        s.notification_tray_open,
                        &s.theme,
                    ));
                }
                rows
            },
            (840.0, 720.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        let prefix = if compact { "tray-need" } else { "need" };
        assert!(
            rt.find(&format!("{prefix}-open-conversation-permission"))
                .is_some()
        );
        assert!(rt.find(&format!("{prefix}-dismiss-permission")).is_none());
        assert!(
            rt.find(&format!("{prefix}-dismiss-need-failure-1"))
                .is_some()
        );
    }
}

#[test]
fn need_kind_labels_and_accent_colors_match_effect_and_source_needs() {
    assert_eq!(need_kind_label("EffectFailureNeed"), "Effect failed");
    assert_eq!(
        need_kind_label("EffectExpansionFailureNeed"),
        "Loop effects skipped"
    );
    assert_eq!(need_kind_label("SourceFailureNeed"), "Source failed");

    let theme = UsineTheme::mocha();
    let effect_need = NeedView::from_raw(json!({
        "_tag": "EffectFailureNeed",
        "id": "effect-failure:1"
    }));
    let expansion_need = NeedView::from_raw(json!({
        "_tag": "EffectExpansionFailureNeed",
        "id": "effect-expansion:1"
    }));
    assert_eq!(
        need_accent_color(&effect_need, &theme),
        theme.colors.run_failed
    );
    assert_eq!(
        need_accent_color(&expansion_need, &theme),
        theme.colors.run_failed
    );
}

#[test]
fn a_failed_effect_can_be_sent_again_after_an_error() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-needs-render-test"), Some(tx));
    state.overview = Some(FactoryOverview::Ready {
        identities: Vec::new(),
        projects: Vec::new(),
        loops: Vec::new(),
        needs_you: vec![
            NeedView::from_raw(json!({
                "_tag": "EffectFailureNeed",
                "id": "effect-failure:17",
                "runId": "run-17",
                "repository": "acme/repo",
                "loop": "main/ship",
                "applicationId": 17,
                "state": "failed",
                "failure": {
                    "effect": "notify.webhook",
                    "moment": "succeeded",
                    "outcome": "shipped",
                    "message": "Webhook returned HTTP 500"
                },
                "retryable": true,
                "notice": {
                    "code": "usine.effect_failed",
                    "severity": "error",
                    "title": "Effect notify.webhook failed",
                    "message": "Webhook returned HTTP 500",
                    "actions": [
                        {
                            "_tag": "Operation",
                            "label": "Send again",
                            "operation": "usine.retry_effect",
                            "parameters": { "runId": "run-17", "applicationId": 17 },
                            "confirm": false,
                            "can": { "allowed": true }
                        }
                    ]
                },
                "can": {
                    "dismissNeed": { "allowed": true },
                    "retryEffect": { "allowed": true }
                }
            })),
            NeedView::from_raw(json!({
                "_tag": "EffectExpansionFailureNeed",
                "id": "effect-expansion:att-1:succeeded",
                "runId": "run-19",
                "attemptId": "att-1",
                "repository": "acme/repo",
                "loop": "main/ship",
                "moment": "succeeded",
                "message": "Unknown field item.missing"
            })),
        ],
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    });

    fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
        let needs = s
            .overview
            .as_ref()
            .map(FactoryOverview::needs_you)
            .unwrap_or(&[]);
        col()
            .w(920.0)
            .h(720.0)
            .padding(16.0)
            .child(attention_section(s, needs, &[], &s.theme))
    }

    let mut rt = Runtime::new(state, test_view, (940.0, 740.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let texts = collect_text(&rt);
    assert!(
        texts.iter().any(|t| t == "Effect notify.webhook failed"),
        "expected EffectFailureNeed title; got: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "Send again"),
        "expected Send again operation button; got: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "Loop effects skipped"),
        "expected EffectExpansionFailureNeed title; got: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "Unknown field item.missing"),
        "expected EffectExpansionFailureNeed message; got: {texts:?}"
    );
    let send_again_key = "need-notice-action-effect-failure:17-0";
    let (x, y) = rt
        .find(send_again_key)
        .expect("Send again operation button should be mounted");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);

    let cmd = rx
        .try_recv()
        .expect("clicking Send again must dispatch CallOperation");
    let AppCommand::CallOperation { request_id, .. } = cmd else {
        panic!("expected operation");
    };
    assert!(matches!(
        cmd,
        AppCommand::CallOperation {
            ref operation,
            ref label,
            ref parameters,
            ..
        } if operation == "usine.retry_effect"
            && label == "Send again"
            && parameters.get("runId").and_then(|v| v.as_str()) == Some("run-17")
            && parameters.get("applicationId").and_then(|v| v.as_i64()) == Some(17)
    ));

    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::OperationResult {
                request_id,
                operation: "usine.retry_effect".into(),
                label: "Send again".into(),
                result: Err("Delivery refused".into()),
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(
        collect_text(&rt)
            .iter()
            .any(|text| text == "Delivery refused")
    );
    rt.click(send_again_key);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::CallOperation { .. })
    ));
    assert!(
        !collect_text(&rt)
            .iter()
            .any(|text| text == "Delivery refused")
    );
}
