use rune::{Cursor, El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog};
use usine_rune_core::api::types::NeedView;

use super::{
    actions::{asks_to_cancel_run_of, primary_action_button},
    need_accent_color, need_key, render_notice_action_button, resolve_need_copy,
};
use crate::state::{AppState, NeedStatus};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::open_external_url;
use crate::ui::markdown::plain_markdown_el;
use crate::ui::stall::NoticeContext;

fn item_url(need: &NeedView) -> Option<String> {
    need.item_url()
        .filter(|url| !url.trim().is_empty())
        .map(str::to_owned)
}

pub(super) fn need_heading(
    need: &NeedView,
    title: String,
    prefix: &str,
    key: &str,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let heading = text(title.clone())
        .font(if compact {
            theme.kit.ty.small_medium
        } else {
            theme.kit.ty.ui_medium
        })
        .wrap()
        .w_full();
    let Some(url) = item_url(need) else {
        return heading.color(theme.colors.text);
    };
    heading
        .key(format!("{prefix}-item-{key}"))
        .role("link")
        .label(title)
        .color(theme.ink(theme.colors.info))
        .cursor(Cursor::Pointer)
        .help(url.clone())
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
}

pub(super) fn reading_actions(
    need: &NeedView,
    prefix: &str,
    key: &str,
    status: NeedStatus<'_>,
    theme: &UsineTheme,
) -> Vec<El> {
    let id = need.attention_id();
    let mut actions = vec![
        Button::new("Details")
            .disabled(status.busy())
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                s.notification_tray_open = false;
                s.tray_confirm_cancel = None;
                s.need_details_id = Some(id.clone());
            })
            .build(&theme.kit)
            .key(format!("{prefix}-details-{key}")),
    ];
    if need.tag() == "CycleBudgetNeed"
        && let Some(url) = item_url(need)
    {
        actions.push(
            Button::new("Open item")
                .disabled(status.busy())
                .variant(ButtonVariant::Neutral)
                .icon(&icons::EXTERNAL)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
                .build(&theme.kit)
                .key(format!("{prefix}-open-item-{key}")),
        );
    }
    actions
}

pub(in crate::ui) fn mount_details(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let (Some(id), Some(overview)) = (&state.need_details_id, &state.overview) else {
        return;
    };
    let Some(need) = overview
        .needs_you()
        .iter()
        .chain(overview.dismissed_needs())
        .find(|need| need.attention_id() == *id)
    else {
        return;
    };
    let mut notice = need.notice().unwrap_or_default();
    let message = if notice.message.is_empty() {
        resolve_need_copy(need, state).1
    } else {
        notice.message
    };
    let mut body = col()
        .w_full()
        .gap(12.0)
        .child(
            text(need.title())
                .font(theme.kit.ty.body_medium)
                .color(theme.ink(need_accent_color(need, theme)))
                .wrap()
                .w_full(),
        )
        .child(plain_markdown_el(
            &message,
            "need-details-message",
            false,
            false,
            theme,
        ));
    if !notice.actions.is_empty() {
        let status = state.need_status(need);
        let (key, title) = (need_key(need), need.title());
        let entry = (key.as_str(), title.as_str());
        let held = status.busy() || asks_to_cancel_run_of(state, need);
        let primary = primary_action_button(
            need,
            status,
            &mut notice.actions,
            entry,
            held,
            AppState::approve_from_details,
            theme,
        )
        .map(|button| button.key("need-details-primary"));
        let actions = notice
            .actions
            .into_iter()
            .enumerate()
            .filter_map(|(idx, action)| {
                render_notice_action_button(
                    state,
                    action,
                    format!("need-details-action-{idx}"),
                    ControlSize::Small,
                    if held {
                        NoticeContext::Pending
                    } else {
                        NoticeContext::Standalone
                    },
                    theme,
                )
            });
        body = body.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .children(primary)
                .children(actions),
        );
    }
    Dialog::new("need-details-dialog", "Details")
        .open(true)
        .fit()
        .body_padded(true)
        .body_scrollable(true)
        .on_close(|s: &mut AppState| s.need_details_id = None)
        .child(body)
        .mount(theme, overlays);
}

#[cfg(test)]
mod tests {
    use rune::{Cx, Env, Runtime};
    use rune_kit::root;
    use serde_json::json;
    use usine_rune_core::api::types::FactoryOverview;

    use super::*;
    use crate::ui::tests_layout::accessibility_node;
    use crate::ui::{overview_needs::need_groups, scenes::seed_ready_base};

    fn view(state: &AppState, _: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        mount_details(state, &state.theme, &mut overlays);
        let needs = state
            .overview
            .as_ref()
            .map(FactoryOverview::needs_you)
            .unwrap_or_default();
        root(
            need_groups(state, needs, state.notification_tray_open, &state.theme),
            overlays,
        )
    }

    #[test]
    fn details_locks_approval_and_declared_operations_until_their_results() {
        use tokio::sync::mpsc;
        use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind};

        let (sender, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(Default::default(), Some(sender));
        seed_ready_base(&mut state);
        let need = NeedView::from_raw(json!({
            "_tag": "ApprovalNeed", "id": "approval", "runId": "run-142",
            "can": {"approve": {"allowed": true}},
            "notice": {"title": "Review this run", "message": "Read the changes.", "actions": [
                {"_tag":"Operation", "label":"Approve", "operation":"usine.approve",
                    "parameters":{"runId":"run-142"}},
                {"_tag":"Operation", "label":"Check", "operation":"acme.check",
                    "parameters":{"runId":"run-142"}}
            ]}
        }));
        state
            .overview
            .as_mut()
            .expect("ready overview")
            .set_attention(vec![need], vec![]);
        state.sync_attention();
        let mut rt = Runtime::new(state, view, (800.0, 680.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.click("need-details-approval");
        rt.settle_all();
        rt.click("need-details-primary");
        assert!(matches!(rx.try_recv(), Ok(AppCommand::RunAction {
            action: RunActionKind::Approve, run_id
        }) if run_id == "run-142"));
        rt.click("need-details-primary");
        rt.click("need-details-action-0");
        assert!(rx.try_recv().is_err());
        assert!(
            rt.elements()
                .iter()
                .any(|el| el.path.contains("need-details-dialog")
                    && el.label.as_deref() == Some("Approving…"))
        );
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::RunActionFinished {
                    run_id: "run-142".into(),
                    label: "Approve".into(),
                    error: Some("Approval refused".into()),
                },
                tx,
            )
        });
        rt.click("need-details-action-0");
        let Ok(AppCommand::CallOperation {
            request_id,
            operation,
            ..
        }) = rx.try_recv()
        else {
            panic!("expected the declared check operation");
        };
        assert_eq!(operation, "acme.check");
        rt.click("need-details-primary");
        rt.click("need-details-action-0");
        assert!(rx.try_recv().is_err());
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::OperationResult {
                    request_id,
                    operation,
                    label: "Check".into(),
                    result: Err("Check failed".into()),
                },
                tx,
            )
        });
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        assert!(
            rt.elements()
                .iter()
                .any(|el| el.path.contains("need-details-dialog")
                    && el.text.as_deref() == Some("Check failed"))
        );
        rt.click("need-details-primary");
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::RunAction {
                action: RunActionKind::Approve,
                ..
            })
        ));
    }

    /// Catches an **Approve** that looks ready and does nothing: for a dismissed entry, and while
    /// Overview asks whether to cancel the run. Also catches a question about a dismissed entry,
    /// which nobody can answer, that holds the button.
    #[test]
    fn approve_in_the_details_sends_or_is_disabled() {
        use tokio::sync::mpsc;
        use usine_rune_core::commands::{AppCommand, RunActionKind};

        for (dismissed, asks, sends) in [
            (false, false, true),
            (true, false, true),
            (false, true, false),
            (true, true, true),
        ] {
            let case = format!("dismissed: {dismissed}, asks: {asks}");
            let (sender, mut rx) = mpsc::unbounded_channel();
            let mut state = AppState::new(Default::default(), Some(sender));
            seed_ready_base(&mut state);
            let need = NeedView::from_raw(json!({
                "_tag": "ApprovalNeed", "id": "approval", "runId": "run-9",
                "can": {"approve": {"allowed": true}},
                "notice": {"title": "Review this run", "message": "Read the changes.", "actions": [
                    {"_tag":"Operation", "label":"Approve", "operation":"usine.approve",
                        "parameters":{"runId":"run-9"}}
                ]}
            }));
            state.need_details_id = Some(need.attention_id());
            let (active, rest) = if dismissed {
                (vec![], vec![need])
            } else {
                (vec![need], vec![])
            };
            let overview = state.overview.as_mut().expect("ready overview");
            overview.set_attention(active, rest);
            state.sync_attention();
            state.overview_confirm_cancel = asks.then(|| "approval".to_owned());
            let mut rt = Runtime::new(state, view, (800.0, 680.0), Env::new(true, 1.0));
            rt.frame(0.0);
            rt.settle_all();

            let button = accessibility_node(&rt, "need-details-primary");
            let disabled = button["states"].to_string().contains("disabled");
            assert_eq!(disabled, !sends, "{case}");
            // The menu of the icon can be older than the dismissal.
            if dismissed {
                assert!(!rt.state.approve_need("approval"), "{case}");
                assert!(rx.try_recv().is_err(), "{case}");
            }
            if sends {
                rt.click("need-details-primary");
                let sent = rx.try_recv();
                assert!(
                    matches!(&sent, Ok(AppCommand::RunAction {
                        action: RunActionKind::Approve, run_id
                    }) if run_id == "run-9"),
                    "{case}: {sent:?}"
                );
            }
        }
    }

    /// Catches an approval that the details send again after it succeeded, because the entry stays
    /// until the next read, and one that a refusal takes away.
    #[test]
    fn an_approved_entry_leaves_its_list_and_the_details_before_the_next_read() {
        use tokio::sync::mpsc;
        use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind};

        for dismissed in [false, true] {
            let (sender, mut rx) = mpsc::unbounded_channel();
            let mut state = AppState::new(Default::default(), Some(sender));
            seed_ready_base(&mut state);
            let needs = [9, 12, 17].map(|number| {
                NeedView::from_raw(json!({
                    "_tag": "ApprovalNeed", "id": format!("need-{number}"),
                    "runId": format!("run-{number}"), "can": {"approve": {"allowed": true}},
                    "notice": {"title": "Review this run", "message": "Read it.", "actions": [
                        {"_tag":"Operation", "label":"Approve", "operation":"usine.approve",
                            "parameters":{"runId":format!("run-{number}")}}
                    ]}
                }))
            });
            state.need_details_id = Some(needs[1].attention_id());
            let (active, rest) = if dismissed {
                (vec![], needs.to_vec())
            } else {
                (needs.to_vec(), vec![])
            };
            let overview = state.overview.as_mut().expect("ready overview");
            overview.set_attention(active, rest);
            state.sync_attention();
            let mut rt = Runtime::new(state, view, (800.0, 680.0), Env::new(true, 1.0));
            rt.frame(0.0);
            rt.settle_all();

            for error in [Some("The branch is gone".to_owned()), None] {
                rt.click("need-details-primary");
                let sent = rx.try_recv();
                assert!(
                    matches!(&sent, Ok(AppCommand::RunAction {
                        action: RunActionKind::Approve, run_id
                    }) if run_id == "run-12"),
                    "dismissed: {dismissed}, {error:?}: {sent:?}"
                );
                let finished = BackendEvent::RunActionFinished {
                    run_id: "run-12".into(),
                    label: "Approve".into(),
                    error,
                };
                rt.update(|s, tx| s.apply_backend_event(finished, tx));
                rt.settle_all();
                rt.frame(1.0 / 60.0);
            }

            assert!(rt.find("need-details-primary").is_none());
            assert_eq!(rt.state.need_details_id, None);
            let overview = rt.state.overview.as_ref().expect("ready overview");
            let left = overview
                .needs_you()
                .iter()
                .chain(overview.dismissed_needs());
            let left: Vec<_> = left.map(need_key).collect();
            assert_eq!(left, ["need-9", "need-17"], "dismissed: {dismissed}");
        }
    }

    #[test]
    fn overview_and_tray_open_the_supplied_item_urls_and_full_notice() {
        let approval_url = "https://github.com/acme/core/issues/42";
        let budget_url = "https://github.com/acme/core/pull/55";
        for compact in [false, true] {
            let mut state = AppState::new(Default::default(), None);
            seed_ready_base(&mut state);
            state.notification_tray_open = compact;
            let overview = state.overview.as_mut().expect("ready overview");
            overview.set_attention(vec![
                NeedView::from_raw(json!({
                    "_tag": "ApprovalNeed", "id": "approval", "runId": "run-142",
                    "item": {"number":42, "title":"Test item", "url":approval_url,
                        "itemKey":"acme/core#42", "kind":"issue", "state":"issue-open"}
                })),
                NeedView::from_raw(json!({
                    "_tag": "CycleBudgetNeed", "id": "budget", "itemLabel": "acme/core#55",
                    "itemUrl": budget_url,
                    "ask": {"id":"ask", "counts":[{"loop":"review","admitted":3}]},
                    "notice":{"title":"Paused for review", "message":"## Next steps\n\nCheck the **changes**."}
                })),
            ], vec![]);
            state.sync_attention();
            let mut rt = Runtime::new(state, view, (800.0, 680.0), Env::new(true, 1.0));
            rt.frame(0.0);
            rt.settle_all();
            let prefix = if compact { "tray-need" } else { "need" };
            for (key, url) in [
                ("item-approval", approval_url),
                ("item-budget", budget_url),
                ("open-item-budget", budget_url),
            ] {
                rt.click(&format!("{prefix}-{key}"));
                assert_eq!(rt.take_url_requests(), vec![url]);
            }
            rt.click(&format!("{prefix}-details-budget"));
            rt.frame(1.0 / 60.0);
            rt.settle_all();
            assert!(!rt.state.notification_tray_open);
            for expected in ["Paused for review", "Next steps", "Check the changes."] {
                assert!(
                    rt.elements()
                        .iter()
                        .any(|e| e.text.as_deref() == Some(expected)),
                    "missing {expected}"
                );
            }
        }
    }
}
