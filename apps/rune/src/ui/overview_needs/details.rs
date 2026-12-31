use rune::{Cursor, El, InlineAlign, InlineBox, TextStyle, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog};
use usine_rune_core::api::types::NeedView;

use super::{
    actions::{asks_to_cancel_run_of, notice_buttons},
    need_accent_color,
    progress::pull_request_progress,
};
use crate::state::{AppState, NeedStatus};
use crate::theme::{ThemedOverlay, UsineTheme};
use crate::ui::components::{item_mark_el, item_mark_width, open_external_url};
use crate::ui::markdown::plain_markdown_el;
use crate::ui::run::parts::run_item_ref_el;
use crate::ui::stall::NoticeContext;

fn item_url(need: &NeedView) -> Option<String> {
    need.item_url()
        .filter(|url| !url.trim().is_empty())
        .map(str::to_owned)
}

fn item_link(heading: El, label: String, url: String, key: String, theme: &UsineTheme) -> El {
    heading
        .key(key)
        .role("link")
        .label(label)
        .color(theme.ink(theme.colors.info))
        .cursor(Cursor::Pointer)
        .help(url.clone())
        .on_press(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
}

/// The mark and the title of the item that an entry is about, linked to the item. An item that isn't
/// on GitHub looks as it does on the page of its run.
fn item_heading(need: &NeedView, font: TextStyle, key: String, theme: &UsineTheme) -> Option<El> {
    let Some(item) = need.item_link() else {
        let pill = run_item_ref_el(&super::shown_source(need)?, &key, theme)?;
        return Some(row().w_full().child(pill));
    };
    let mark = item_mark_el(&item.kind, &item.state, item.number, None, theme);
    let space = InlineBox::new(item_mark_width(item.number) + 6.0, 16.0);
    let heading = text(item.title.clone()).font(font).wrap().w_full().inline(
        0,
        space.align(InlineAlign::TextCenter),
        row().center_y().child(mark),
    );
    let label = format!("#{} {}", item.number, item.title);
    Some(item_link(heading, label, item.url, key, theme))
}

/// The item of an entry, if it has one, above the title of its notice.
pub(super) fn need_heading(
    need: &NeedView,
    prefix: &str,
    key: &str,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let font = if compact {
        theme.kit.ty.small_medium
    } else {
        theme.kit.ty.ui_medium
    };
    let key = format!("{prefix}-item-{key}");
    let title = need.title();
    let heading = text(title.clone()).font(font).wrap().w_full();
    if let Some(item) = item_heading(need, font, key.clone(), theme) {
        let heading = heading.color(theme.colors.text);
        return col().w_full().gap(2.0).child(item).child(heading);
    }
    match item_url(need) {
        Some(url) => item_link(heading, title, url, key, theme),
        None => heading.color(theme.colors.text),
    }
}

/// Opens the whole notice of an entry.
pub(super) fn details_button(
    need: &NeedView,
    prefix: &str,
    key: &str,
    status: NeedStatus<'_>,
    theme: &UsineTheme,
) -> El {
    let id = need.attention_id();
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
        .key(format!("{prefix}-details-{key}"))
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
    let message = need
        .notice()
        .map(|notice| notice.message)
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| need.summary());
    let item_font = theme.kit.ty.body_medium;
    let item = item_heading(need, item_font, "need-details-item".to_owned(), theme);
    let mut body = col()
        .w_full()
        .gap(12.0)
        .children(item)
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
        ))
        .children(pull_request_progress(need, "need-details", theme));
    let held = state.need_status(need).busy() || asks_to_cancel_run_of(state, need);
    let mut actions = notice_buttons(
        need,
        state,
        "need-details-action",
        NoticeContext::Standalone { held },
        theme,
    )
    .peekable();
    if actions.peek().is_some() {
        body = body.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .flex_wrap()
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
    fn details_locks_the_entrys_operations_until_their_results() {
        use tokio::sync::mpsc;
        use usine_rune_core::commands::{AppCommand, BackendEvent};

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
        rt.click("need-details-action-0");
        let Ok(AppCommand::CallOperation {
            request_id,
            operation,
            ..
        }) = rx.try_recv()
        else {
            panic!("expected the approval");
        };
        assert_eq!(operation, "usine.approve");
        // Every button of the entry waits for the result.
        rt.click("need-details-action-0");
        rt.click("need-details-action-1");
        assert!(rx.try_recv().is_err());
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::OperationResult {
                    request_id,
                    operation,
                    label: "Approve".into(),
                    result: Err("Approval refused".into()),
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
                    && el.text.as_deref() == Some("Approval refused"))
        );
        rt.click("need-details-action-1");
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::CallOperation { operation, .. }) if operation == "acme.check"
        ));
    }

    /// Catches an **Approve** that looks ready and does nothing: for a dismissed entry, and while
    /// Overview asks whether to cancel the run. Also catches a question about a dismissed entry,
    /// which nobody can answer, that holds the button.
    #[test]
    fn approve_in_the_details_sends_or_is_disabled() {
        use tokio::sync::mpsc;
        use usine_rune_core::commands::AppCommand;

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

            let button = accessibility_node(&rt, "need-details-action-0");
            let disabled = button["states"].to_string().contains("disabled");
            assert_eq!(disabled, !sends, "{case}");
            // The menu of the icon can be older than the dismissal.
            if dismissed {
                assert!(!rt.state.approve_need("approval"), "{case}");
                assert!(rx.try_recv().is_err(), "{case}");
            }
            if sends {
                rt.click("need-details-action-0");
                let sent = rx.try_recv();
                assert!(
                    matches!(&sent, Ok(AppCommand::CallOperation {
                        operation, parameters, ..
                    }) if operation == "usine.approve" && parameters["runId"] == "run-9"),
                    "{case}: {sent:?}"
                );
            }
        }
    }

    /// Catches Details that stays open on an entry whose action succeeded, where a second press
    /// sends the action again, or that closes without giving the page its shortcuts back.
    #[test]
    fn a_successful_action_closes_details_and_keeps_the_other_entries() {
        use tokio::sync::mpsc;
        use usine_rune_core::api::types::Message;
        use usine_rune_core::commands::{AppCommand, BackendEvent};

        for dismissed in [false, true] {
            let (sender, mut rx) = mpsc::unbounded_channel();
            let mut state = AppState::new(Default::default(), Some(sender));
            seed_ready_base(&mut state);
            let failure = |id: &str| {
                NeedView::from_raw(json!({
                    "_tag": "RunFailureNeed", "id": id, "runId": id,
                    "notice": {"title": id, "actions": [{"_tag": "Operation", "label": "Retry",
                        "operation": "usine.retry", "parameters": {"runId": id}}]}
                }))
            };
            let needs = vec![failure("run-1"), failure("run-2")];
            let overview = state.overview.as_mut().expect("ready overview");
            if dismissed {
                overview.set_attention(vec![], needs);
            } else {
                overview.set_attention(needs, vec![]);
            }
            state.sync_attention();
            state.need_details_id = Some("run-1".to_owned());
            let mut rt = Runtime::new(state, view, (800.0, 680.0), Env::new(true, 1.0));
            rt.frame(0.0);
            rt.settle_all();
            for success in [false, true] {
                rt.click("need-details-action-0");
                let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
                    panic!("expected a retry, dismissed: {dismissed}");
                };
                let result = if success {
                    Ok(Message::default())
                } else {
                    Err("Retry refused".to_owned())
                };
                let finished = BackendEvent::OperationResult {
                    request_id,
                    operation: "usine.retry".into(),
                    label: "Retry".into(),
                    result,
                };
                rt.update(|s, tx| s.apply_backend_event(finished.clone(), tx));
                rt.frame(1.0 / 60.0);
                rt.settle_all();
                assert_eq!(rt.find("need-details-action-0").is_some(), !success);
                assert_eq!(crate::ui::shell::dialog_open(&rt.state), !success);
            }
            let overview = rt.state.overview.as_ref().expect("ready overview");
            let left = overview
                .needs_you()
                .iter()
                .chain(overview.dismissed_needs());
            assert_eq!(left.map(NeedView::id).collect::<Vec<_>>(), ["run-2"]);
        }
    }

    /// Catches Details that closes when an action on another entry succeeds.
    #[test]
    fn details_stays_open_when_another_entrys_action_succeeds() {
        use tokio::sync::mpsc;
        use usine_rune_core::api::types::Message;
        use usine_rune_core::commands::{AppCommand, BackendEvent};

        let (sender, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(Default::default(), Some(sender));
        seed_ready_base(&mut state);
        let need = |tag: &str, id: &str, label: &str, operation: &str| {
            NeedView::from_raw(json!({
                "_tag": tag, "id": id, "runId": id,
                "notice": {"title": id, "actions": [{"_tag": "Operation", "label": label,
                    "operation": operation, "parameters": {"runId": id}}]}
            }))
        };
        let needs = vec![
            need("ApprovalNeed", "run-1", "Approve", "usine.approve"),
            need("RunFailureNeed", "run-2", "Retry", "usine.retry"),
        ];
        let overview = state.overview.as_mut().expect("ready overview");
        overview.set_attention(needs, vec![]);
        state.sync_attention();
        let mut rt = Runtime::new(state, view, (800.0, 680.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.click("need-notice-action-run-1-0");
        let Ok(AppCommand::CallOperation { request_id, .. }) = rx.try_recv() else {
            panic!("expected the approval");
        };
        rt.click("need-details-run-2");
        rt.settle_all();
        let approved = BackendEvent::OperationResult {
            request_id,
            operation: "usine.approve".into(),
            label: "Approve".into(),
            result: Ok(Message::default()),
        };
        rt.update(|s, tx| s.apply_backend_event(approved.clone(), tx));
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        assert!(rt.find("need-notice-action-run-1-0").is_none());
        assert_eq!(rt.state.need_details_id.as_deref(), Some("run-2"));
        rt.click("need-details-action-0");
        assert!(
            matches!(rx.try_recv(), Ok(AppCommand::CallOperation { parameters, .. })
            if parameters["runId"] == "run-2")
        );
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
            for (key, url) in [("item-approval", approval_url), ("item-budget", budget_url)] {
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
