//! Topbar Attention Bell button and floating `NotificationTray` popover.

use rune::{Color, Cursor, El, ScrollSpec, col, icon, row, text};
use rune_kit::{Placement, Popover, ScrollBar};
use usine_rune_core::api::types::NeedView;

use crate::state::{AppState, Route};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::compact_empty_state;
use crate::ui::overview_needs::{
    DismissedList, need_kind_label, render_dismissed_card, render_need_row,
};

/// Renders the topbar Attention Bell button with a peach count badge when needs are present.
pub fn bell_button(state: &AppState, theme: &UsineTheme) -> El {
    let count = state.needs_you_total();
    let label = format!("Needs attention ({count})");
    let open = state.notification_tray_open;

    let mut btn = row()
        .key("toolbar-notifications")
        .role("button")
        .label(label)
        .help("Needs attention")
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(if open {
            theme.colors.surface0
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.surface0.alpha(0.75))
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut AppState| {
            s.notification_tray_open = !s.notification_tray_open;
            if s.notification_tray_open {
                s.close_conversation_panel();
            } else {
                s.tray_confirm_cancel = None;
            }
        })
        .child(
            icon(&icons::BELL, 16.0)
                .color(if count > 0 || open {
                    theme.colors.text
                } else {
                    theme.colors.subtext0
                })
                .a11y_hidden(),
        );

    if count > 0 {
        btn = btn.child(
            row()
                .key("toolbar-notifications-badge")
                .h(20.0)
                .px(6.0)
                .center()
                .radius(999.0)
                .fill(theme.colors.needs_you.alpha(0.15))
                .child(
                    text(count.to_string())
                        .font(theme.tabular_sm())
                        .color(theme.colors.needs_you),
                ),
        );
    }

    btn
}

/// Mounts the floating `NotificationTray` popover into `overlays` when open.
pub fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.notification_tray_open {
        return;
    }

    let needs = state
        .overview
        .as_ref()
        .map(|o| o.needs_you())
        .unwrap_or(&[]);
    let count = needs.len();

    let header = row()
        .key("notification-tray-header")
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(8.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Needs attention")
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text),
        )
        .child(
            text(count.to_string())
                .font(theme.tabular_sm())
                .color(theme.colors.needs_you),
        );

    let mut body_content = if needs.is_empty() {
        col()
            .key("notification-tray-empty")
            .w_full()
            .px(16.0)
            .py(24.0)
            .child(compact_empty_state("Nothing needs attention", theme))
    } else {
        let grouped = group_needs_by_tag(needs);
        let mut groups_col = col().key("notification-tray-groups").w_full().pb(8.0);
        for (tag, entries) in grouped {
            let mut group = col()
                .key(format!("notification-tray-group-{tag}"))
                .w_full()
                .child(
                    row()
                        .w_full()
                        .px(12.0)
                        .pt(8.0)
                        .pb(4.0)
                        .gap(6.0)
                        .center_y()
                        .child(
                            text(need_kind_label(tag))
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.needs_you),
                        )
                        .child(
                            text(entries.len().to_string())
                                .font(theme.tabular_sm())
                                .color(theme.colors.needs_you),
                        ),
                );
            for (idx, need) in entries.iter().enumerate() {
                let mut row_el = render_need_row(need, state, true, theme);
                if idx > 0 {
                    row_el = row_el.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
                }
                group = group.child(row_el);
            }
            groups_col = groups_col.child(group);
        }
        groups_col
    };

    if let Some(overview) = &state.overview
        && !overview.dismissed_needs().is_empty()
    {
        let dismissed = overview.dismissed_needs();
        body_content =
            body_content.child(DismissedList::Tray.toggle_button(dismissed.len(), state, theme));
        if DismissedList::Tray.expanded(state) {
            for need in dismissed {
                body_content =
                    body_content.child(render_dismissed_card(need, state, "tray-need", theme));
            }
        }
    }

    let scrollable_body = col()
        .key("notification-tray-scroll")
        .w_full()
        .max_h(440.0)
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(body_content)
        .scroll_bar_styled(theme.scroll_bar());

    let footer = row()
        .key("notification-tray-footer")
        .corners([0.0, 0.0, theme.kit.radius.lg, theme.kit.radius.lg])
        .fill(theme.colors.mantle)
        .w_full()
        .px(16.0)
        .py(8.0)
        .center_y()
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .key("notification-tray-view-all")
                .px(4.0)
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface0.alpha(0.65))
                .cursor(Cursor::Pointer)
                .on_press(|s: &mut AppState| {
                    s.notification_tray_open = false;
                    s.tray_confirm_cancel = None;
                    s.request_navigate(Route::Overview);
                })
                .child(
                    text("View all on Overview")
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.mauve),
                ),
        );

    let tray_content = col()
        .key("notification-tray-panel")
        .w_full()
        .min_h(0.0)
        .child(header)
        .child(scrollable_body)
        .child(footer);

    Popover::new("notification-tray")
        .anchor_key("toolbar-notifications")
        .placement(Placement::BottomEnd)
        .gutter(8.0)
        .width(400.0)
        .padding(1.0)
        .open(true)
        .on_close(|s: &mut AppState| {
            s.notification_tray_open = false;
            s.tray_confirm_cancel = None;
        })
        .child(tray_content)
        .mount(theme, overlays);
}

fn group_needs_by_tag(needs: &[NeedView]) -> Vec<(&str, Vec<&NeedView>)> {
    let mut groups: Vec<(&str, Vec<&NeedView>)> = Vec::new();
    for need in needs {
        let tag = need.tag();
        if let Some((_, list)) = groups.iter_mut().find(|(existing, _)| *existing == tag) {
            list.push(need);
        } else {
            groups.push((tag, vec![need]));
        }
    }
    groups
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col, row};
    use rune_kit::root;
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{FactoryOverview, NeedView};
    use usine_rune_core::commands::{AppCommand, RunActionKind};

    use crate::state::{AppState, Route, scenes};
    use crate::ui::{notification_tray, run};

    fn test_shell_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let theme = &state.theme;
        let mut overlays = Vec::new();
        let topbar = row()
            .w_full()
            .h(48.0)
            .px(16.0)
            .center_y()
            .justify_end()
            .child(notification_tray::bell_button(state, theme));

        let body = col().w_full().h_full().child(topbar);
        run::drawer::mount_overlay(state, theme, &mut overlays);
        notification_tray::mount_overlay(state, theme, &mut overlays);
        root(body, overlays)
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

    fn click(rt: &mut Runtime<AppState>, key: &str) {
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("expected element `{key}` to be visible"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }

    fn setup_tray_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tray-test"), Some(tx));
        let (_, setup_board) = scenes()
            .iter()
            .find(|(name, _)| *name == "board")
            .expect("board scene");
        setup_board(&mut state);
        while rx.try_recv().is_ok() {}

        let mut rt = Runtime::new(state, test_shell_view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    }

    #[test]
    fn notification_tray_toggles_renders_grouped_needs_and_opens_run_drawer() {
        let (mut rt, mut rx) = setup_tray_runtime();

        assert!(rt.find("toolbar-notifications").is_some());
        assert!(rt.find("toolbar-notifications-badge").is_some());
        assert!(rt.find("notification-tray-panel").is_none());

        // Clicking bell opens the popover with grouped needs
        click(&mut rt, "toolbar-notifications");
        assert!(rt.state.notification_tray_open);
        assert!(rt.find("notification-tray-panel").is_some());

        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Needs attention"));
        assert!(texts.iter().any(|t| t == "Approval needed"));
        assert!(texts.iter().any(|t| t == "Run failed"));
        assert!(texts.iter().any(|t| t == "Cycle budget exhausted"));
        assert!(texts.iter().any(|t| t == "View all on Overview"));

        // Clicking "Open run" on the ApprovalNeed opens RunDrawer and closes the tray
        click(&mut rt, "tray-need-open-run-need-approval-1");
        assert!(
            !rt.state.notification_tray_open,
            "Open run must close NotificationTray"
        );
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
            Some("run-142"),
            "Open run must open RunDrawer for the need's run_id"
        );
        let preview = "core/implement · Running · acme/core#142 · Stream SSE delta updates directly into active transcript";
        assert!(collect_text(&rt).iter().any(|text| text == preview));
        click(&mut rt, "run-drawer-expand");
        assert!(collect_text(&rt).iter().any(|text| text == preview));
        let cmd = std::iter::from_fn(|| rx.try_recv().ok())
            .find(|cmd| !matches!(cmd, AppCommand::HoverDetail { .. }))
            .expect("OpenRun command dispatched");
        assert!(
            matches!(cmd, AppCommand::OpenRun { after: None, ref run_id } if run_id == "run-142")
        );
    }

    #[test]
    fn notification_tray_view_all_navigates_to_overview_and_closes_tray() {
        let (mut rt, _rx) = setup_tray_runtime();
        assert_eq!(
            rt.state.route,
            Route::Board {
                project: "core".to_owned()
            }
        );

        click(&mut rt, "toolbar-notifications");
        assert!(rt.state.notification_tray_open);

        click(&mut rt, "notification-tray-view-all");
        assert!(!rt.state.notification_tray_open);
        assert_eq!(rt.state.route, Route::Overview);
    }

    #[test]
    fn tray_undo_stays_pending_until_the_matching_dismissal_is_restored() {
        use usine_rune_core::api::types::AttentionRef;
        use usine_rune_core::commands::{AttentionTarget, BackendEvent};
        let (mut rt, mut rx) = setup_tray_runtime();
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::AttentionLoaded {
                    needs_you: Vec::new(),
                    dismissed_needs: vec![NeedView::from_raw(json!({
                        "_tag":"ApprovalNeed", "id":"approval", "runId":"r",
                        "attention":{"id":"a","revision":"v"}
                    }))],
                },
                tx,
            )
        });
        rt.frame(1.0 / 60.0);
        rt.click("toolbar-notifications");
        rt.click("tray-toggle-dismissed");
        assert!(!rt.state.dismissed_expanded);
        rt.click("tray-need-undo-approval");
        assert!(
            matches!(rx.try_recv(),Ok(AppCommand::UndoDismissNeed { id, revision }) if id=="a" && revision=="v")
        );
        assert!(collect_text(&rt).iter().any(|label| label == "Undoing…"));
        let finished = |revision: &str, success| BackendEvent::AttentionActionFinished {
            target: AttentionTarget::Entry(AttentionRef {
                id: "a".into(),
                revision: revision.into(),
            }),
            success,
        };
        rt.update(|s, tx| s.apply_backend_event(finished("older", true), tx));
        rt.frame(1.0 / 60.0);
        assert!(collect_text(&rt).iter().any(|label| label == "Undoing…"));
        rt.update(|s, tx| s.apply_backend_event(finished("v", false), tx));
        rt.frame(1.0 / 60.0);
        rt.click("tray-need-undo-approval");
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::UndoDismissNeed { .. })
        ));
        rt.update(|s, tx| s.apply_backend_event(finished("v", true), tx));
        rt.frame(1.0 / 60.0);
        assert!(rt.find("tray-need-undo-approval").is_none());
    }

    #[test]
    fn notification_tray_empty_state_and_approval_cancel_confirmation() {
        let (mut rt, mut rx) = setup_tray_runtime();

        // Test inline cancel confirmation inside ApprovalNeed
        click(&mut rt, "toolbar-notifications");
        click(&mut rt, "tray-need-cancel-run-need-approval-1");
        assert_eq!(
            rt.state.tray_confirm_cancel.as_deref(),
            Some("need-approval-1")
        );
        assert!(rx.try_recv().is_err());

        click(&mut rt, "tray-need-confirm-cancel-need-approval-1");
        assert!(rt.state.tray_confirm_cancel.is_none());
        let cmd = rx.try_recv().expect("Confirm cancel dispatches Cancel");
        assert!(matches!(
            cmd,
            AppCommand::RunAction {
                ref run_id,
                action: RunActionKind::Cancel
            } if run_id == "run-142"
        ));

        // Clear all needs -> verify empty state and hidden badge
        rt.state.overview = Some(FactoryOverview::Ready {
            identities: Vec::new(),
            projects: Vec::new(),
            loops: Vec::new(),
            needs_you: Vec::new(),
            dismissed_needs: Vec::new(),
            web_pages: "essential".to_owned(),
        });
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("toolbar-notifications-badge").is_none());
        assert!(rt.find("notification-tray-empty").is_some());
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Nothing needs attention"));

        // Verify essential-mode compliance: add UnresponsiveWorkerNeed with affected attempt
        rt.state.overview = Some(FactoryOverview::Ready {
            identities: Vec::new(),
            projects: Vec::new(),
            loops: Vec::new(),
            needs_you: vec![NeedView::from_raw(json!({
                "_tag": "UnresponsiveWorkerNeed",
                "id": "need-worker-1",
                "worker": "local-worker",
                "lastAnsweredAt": "2026-12-08T21:00:00Z",
                "attempts": [{
                    "attemptId": "att-9",
                    "attemptNumber": 2,
                    "runId": "run-worker-9",
                    "repository": "acme/core",
                    "loop": "core/implement"
                }]
            }))],
            dismissed_needs: Vec::new(),
            web_pages: "essential".to_owned(),
        });
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let worker_texts = collect_text(&rt);
        assert!(
            !worker_texts
                .iter()
                .any(|t| t == "Open worker" || t == "Settings"),
            "Essential mode must omit Open worker and Settings links"
        );
        click(&mut rt, "tray-need-attempt-need-worker-1-att-9");
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
            Some("run-worker-9")
        );
    }
}
