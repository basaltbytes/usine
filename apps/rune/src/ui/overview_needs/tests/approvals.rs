//! The entry of a run that waits for approval: its item, its buttons, and **Details**.

use super::*;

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
        assert!(!crate::ui::overview_needs::asks_to_confirm(&rt.state));
        assert!(rx.try_recv().is_err());
    }
}

/// Finds the item of entry `id` of `scene` in each list of approvals, then in **Details**. Each time,
/// checks that `texts` are on the screen, runs `check` with the key of the item, and checks that a
/// press on the item opens `url`.
fn each_item(
    scene: &str,
    id: &str,
    texts: &[&str],
    url: &str,
    check: impl Fn(&Runtime<AppState>, &str),
) {
    for list in ["need", "tray-need", "need-dismissed"] {
        let (mut rt, _rx) = crate::ui::tests::build_scene_runtime(scene);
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
        let entry = format!("{list}-item-{id}");
        for key in [entry.as_str(), "need-details-item"] {
            check(&rt, key);
            let shown = collect_text(&rt);
            for expected in texts {
                assert!(
                    shown.iter().any(|text| text == expected),
                    "{key}: {expected}"
                );
            }
            rt.click(key);
            assert_eq!(rt.take_url_requests(), [url], "{key}");
            if key == entry {
                rt.click(&format!("{list}-details-{id}"));
                rt.settle_all();
            }
        }
    }
}

/// Catches approvals of one loop that show nothing but the loop, so that the operator can't tell
/// which issue they approve.
#[test]
fn approvals_of_one_loop_each_show_and_link_their_item() {
    for (id, number, title) in [
        (
            "need-approval-1",
            142,
            "Stream SSE delta updates directly into active transcript",
        ),
        (
            "need-approval-2",
            151,
            "Retry a webhook delivery that the receiver answered with HTTP 503",
        ),
    ] {
        let texts = [
            "core/implement: approval needed",
            "Loop requires operator approval before opening a pull request.",
        ];
        let url = format!("https://github.com/acme/core/issues/{number}");
        each_item("need-approvals", id, &texts, &url, |rt, key| {
            let elements = rt.elements();
            let link = keyed(&elements, key);
            let label = format!("#{number} {title}");
            assert_eq!(link.label.as_deref(), Some(label.as_str()), "{key}");
            assert_eq!(link.text.as_deref(), Some(title), "{key}");
            let mark = format!("#{number}");
            assert!(
                elements.iter().any(|el| el.path.starts_with(&link.path)
                    && el.text.as_deref() == Some(mark.as_str())),
                "{key} has no {mark}"
            );
        });
    }
}

/// Catches an approval of a run on a plugin's item that shows only its loop, in any place that shows
/// the GitHub item of another approval.
#[test]
fn an_approval_shows_and_links_the_item_of_a_plugins_stream() {
    let texts = ["core/triage: approval needed"];
    let url = "https://acme.sentry.io/issues/7909215722/";
    each_item(
        "overview-approval-plugin-item",
        "need-approval-sentry",
        &texts,
        url,
        |rt, key| {
            let label = keyed(&rt.elements(), key).label.clone();
            assert_eq!(
                label.as_deref(),
                Some("CORE-M Error: write conflict"),
                "{key}"
            );
        },
    );
}
