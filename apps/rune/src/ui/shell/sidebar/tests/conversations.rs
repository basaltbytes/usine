use rune::TextEdit;
use usine_rune_core::api::types::{Can, ConversationListEntry, TranscriptEventView};
use usine_rune_core::commands::{ConversationCreateOrigin, ReadError};

use super::*;
use crate::state::{BoardCancelConfirm, ConversationPanelView, IssueDraft, OperationCall};
use crate::ui::scenes::detail::sample_run_detail;

fn edit_agent(rt: &mut Runtime<AppState>) {
    click(rt, "nav-agent-coding-agent");
    rt.state.entity_editor.changed();
    refresh(rt);
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|state, tx| state.apply_backend_event(event, tx));
    refresh(rt);
}

#[test]
fn unsaved_edits_hold_a_conversation_back_until_they_are_discarded() {
    let (mut rt, _rx) = mount("sidebar");
    edit_agent(&mut rt);
    let agent = rt.state.route.clone();
    rt.state
        .open_conversation_panel(ConversationPanelView::Thread("conv-1".to_owned()));
    rt.state.composer_input = TextEdit::new("Half a reply");
    refresh(&mut rt);
    assert!(rt.find("panel-conv-thread-conv-1").is_some());

    // The panel must stay on its conversation after both ways to leave.
    command(&mut rt, 'n');
    click(&mut rt, "entity-leave-guard-stay-btn");
    rt.update(|state, tx| state.show_conversation("conv-2".to_owned(), tx));
    refresh(&mut rt);
    click(&mut rt, "entity-leave-guard-stay-btn");
    click(&mut rt, "conv-panel-popout");
    click(&mut rt, "entity-leave-guard-stay-btn");
    assert_eq!(rt.state.route, agent);
    assert!(rt.find("panel-conv-thread-conv-1").is_some());
    assert_eq!(rt.state.composer_input.text, "Half a reply");

    rt.state.close_conversation_panel();
    refresh(&mut rt);
    click(&mut rt, "nav-conversation-conv-2");
    click(&mut rt, "entity-leave-guard-discard-btn");
    assert_eq!(highlighted(&rt), ["nav-conversation-conv-2"]);

    edit_agent(&mut rt);
    command(&mut rt, 'n');
    click(&mut rt, "entity-leave-guard-discard-btn");
    assert_eq!(highlighted(&rt), ["nav-new-conversation"]);
}

#[test]
fn unsaved_edits_hold_back_the_conversation_that_a_run_drawer_starts() {
    let (mut rt, _rx) = mount("sidebar");
    let conversation = {
        let (rt, _rx) = mount("conversations");
        rt.state.active_conversation.clone().expect("conversation")
    };
    edit_agent(&mut rt);
    let agent = rt.state.route.clone();
    click(&mut rt, "nav-run-run-31");
    let created = BackendEvent::ConversationCreated {
        conversation,
        origin: ConversationCreateOrigin::RunDrawer,
    };
    apply(&mut rt, created);
    assert_eq!(rt.state.route, agent);
    assert!(rt.state.entity_editor.has_unsaved_changes());
    click(&mut rt, "entity-leave-guard-discard-btn");
    assert_eq!(highlighted(&rt), ["nav-conversation-conv-1"]);
}

#[test]
fn unsaved_edits_hold_back_the_conversation_of_an_allowed_call() {
    let (mut rt, _rx) = mount("access");
    rt.state.entity_editor.start_create("binding", None, None);
    rt.state.entity_editor.changed();
    refresh(&mut rt);
    let call = |e: &rune::ElementInfo| {
        let key = e.key.clone()?;
        key.starts_with("access-call-open-").then_some(key)
    };
    let open = rt.elements().iter().find_map(call).expect("allowed call");
    click(&mut rt, &open);
    assert_eq!(rt.state.route, Route::InstanceAccess);
    assert_eq!(rt.state.conversation_ui.selected_conversation_id, None);
    assert!(rt.find("entity-leave-guard-stay-btn").is_some());
}

#[test]
fn unsaved_edits_hold_back_the_page_of_a_run_in_the_drawer() {
    let (mut rt, _rx) = mount("sidebar");
    edit_agent(&mut rt);
    let agent = rt.state.route.clone();
    click(&mut rt, "nav-run-run-31");
    let mut detail = sample_run_detail();
    detail.run.id = "run-31".to_owned();
    let attempt = detail.run.attempts.last().expect("attempt").id.clone();
    detail.transcript = (1..=60)
        .map(|sequence| TranscriptEventView {
            sequence,
            attempt_id: attempt.clone(),
            received_at: "2026-12-08T21:36:00Z".to_owned(),
            direction: "inbound".to_owned(),
            target: None,
            operator: None,
            payload: serde_json::json!({
                "_tag": "OperatorMessage", "message": format!("Message {sequence}")
            }),
        })
        .collect();
    let loaded = BackendEvent::RunLoaded {
        detail,
        append_tail: false,
        prepend_earlier: false,
        earlier_attempt_id: None,
    };
    apply(&mut rt, loaded);
    click(&mut rt, "run-drawer-tabs/segment1");
    rt.update(|_, tx| tx.scroll_key_to("vrow-event_20", -12.0));
    refresh(&mut rt);
    // `Runtime::click` scrolls a live transcript to its end first.
    let press = |rt: &mut Runtime<AppState>, key: &str| {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
    };
    let offset = |rt: &Runtime<AppState>, viewport: &str| {
        let row = rt.presented("row-msg-event:20").expect("message 20").0;
        row[1] - rt.presented(viewport).expect("transcript").0[1]
    };
    assert!((offset(&rt, "run-drawer-transcript-scroll") + 12.0).abs() < 1.0);
    press(&mut rt, "run-drawer-expand");
    press(&mut rt, "entity-leave-guard-stay-btn");
    assert_eq!(rt.state.route, agent);
    assert!(rt.state.entity_editor.has_unsaved_changes());
    assert!(rt.find("run-drawer-expand").is_some());

    press(&mut rt, "run-drawer-expand");
    press(&mut rt, "entity-leave-guard-discard-btn");
    assert!(matches!(&rt.state.route, Route::RunDetail { run_id, .. } if run_id == "run-31"));
    assert!(rt.find("run-drawer-expand").is_none());
    assert!((offset(&rt, "run-detail-scroll") + 12.0).abs() < 1.0);
    click(&mut rt, "nav-overview");
    assert_eq!(rt.state.route, Route::Overview);
}

#[test]
fn a_conversation_sent_from_the_panel_opens_on_the_page_that_replaced_it() {
    type Leave = fn(&mut Runtime<AppState>);
    let leaves: [(&str, Leave); 2] = [
        ("pop out", |rt| click(rt, "conv-panel-popout")),
        ("Command-N", |rt| command(rt, 'n')),
    ];
    for (name, leave) in leaves {
        let conversation = {
            let (rt, _rx) = mount("conversations");
            rt.state.active_conversation.clone().expect("conversation")
        };
        let (mut rt, _rx) = mount("sidebar");
        rt.state
            .open_conversation_panel(ConversationPanelView::Inbox);
        rt.state.start_new_conversation_view(true);
        rt.state.new_conversation_input = TextEdit::new("Why did it stop?");
        refresh(&mut rt);
        click(&mut rt, "panel-new-conv-send");
        leave(&mut rt);
        let created = BackendEvent::ConversationCreated {
            conversation,
            origin: ConversationCreateOrigin::Panel,
        };
        apply(&mut rt, created);
        assert_eq!(highlighted(&rt), ["nav-conversation-conv-1"], "{name}");
    }
}

#[test]
fn an_unsent_reply_survives_another_conversation_that_does_not_load() {
    type Return = fn(&mut Runtime<AppState>);
    let returns: [(&str, Return); 4] = [
        ("its row", |_| {}),
        ("another row", |rt| {
            click(rt, "nav-conversation-conv-2");
        }),
        ("the page", |rt| rt.state.navigate(Route::Conversations)),
        ("Escape from the composer", |rt| {
            command(rt, 'n');
            rt.key(KeyEvent::from(Key::Escape));
        }),
    ];
    for (name, go) in returns {
        let (mut rt, mut rx) = mount("conversations");
        rt.state.composer_input = TextEdit::new("Half a reply");
        refresh(&mut rt);
        click(&mut rt, "nav-conversation-conv-2");
        click(&mut rt, "nav-overview");
        while rx.try_recv().is_ok() {}
        go(&mut rt);
        refresh(&mut rt);
        if rt.state.page_conversation() != Some("conv-1") {
            click(&mut rt, "nav-conversation-conv-1");
        }
        assert_eq!(rt.state.composer_input.text, "Half a reply", "{name}");
        // Updates follow the conversation selected last.
        let selected = std::iter::from_fn(|| rx.try_recv().ok()).filter_map(|c| match c {
            AppCommand::SelectConversation(id) => Some(id),
            _ => None,
        });
        assert_eq!(selected.last().as_deref(), Some("conv-1"), "{name}");
    }
}

#[test]
fn opening_a_conversation_leaves_the_last_one_unread() {
    let (mut rt, mut rx) = mount("conversations");
    click(&mut rt, "nav-overview");
    rt.state.conversations[0].unread = Some(true);
    while rx.try_recv().is_ok() {}
    click(&mut rt, "nav-conversation-conv-2");
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|c| matches!(c, AppCommand::MarkConversationRead { .. }))
    );
}

#[test]
fn a_new_conversation_keeps_the_scope_it_was_written_in() {
    let board = |project: &str| Route::Board {
        project: project.to_owned(),
    };
    let scope = |rt: &Runtime<AppState>| rt.state.default_new_conversation_scope();
    let write = |rt: &mut Runtime<AppState>| {
        rt.state.navigate(board("billing"));
        rt.state
            .open_conversation_panel(ConversationPanelView::Inbox);
        rt.state.start_new_conversation_view(true);
        rt.state.new_conversation_input = TextEdit::new("Why did it stop?");
        refresh(rt);
    };

    let (mut rt, _rx) = mount("sidebar");
    write(&mut rt);
    click(&mut rt, "conv-panel-popout");
    assert_eq!(rt.state.route, Route::Conversations);
    assert_eq!(scope(&rt).as_deref(), Some("billing"));

    let (mut rt, _rx) = mount("sidebar");
    write(&mut rt);
    rt.state.close_conversation_panel();
    rt.state.navigate(board("core"));
    rt.state.start_new_conversation_view(true);
    assert_eq!(scope(&rt).as_deref(), Some("billing"));

    // The message on its way comes back as the draft when the server refuses it.
    let (mut rt, _rx) = mount("sidebar");
    write(&mut rt);
    click(&mut rt, "panel-new-conv-send");
    assert!(rt.state.new_conversation_input.text.is_empty());
    rt.state.close_conversation_panel();
    rt.state.navigate(board("core"));
    command(&mut rt, 'n');
    let failed = BackendEvent::ConversationStartFailed {
        message: "offline".to_owned(),
        not_ready: false,
    };
    apply(&mut rt, failed);
    assert_eq!(rt.state.new_conversation_input.text, "Why did it stop?");
    assert_eq!(scope(&rt).as_deref(), Some("billing"));
}

#[test]
fn an_unsent_new_conversation_survives_every_way_back_to_it() {
    let (mut rt, _rx) = mount("sidebar");
    command(&mut rt, 'n');
    rt.state.conversation_ui.selected_scope = Some(Some("core".to_owned()));
    rt.state.new_conversation_input = TextEdit::new("Why did it stop?");
    refresh(&mut rt);
    let draft = |rt: &Runtime<AppState>| {
        assert!(rt.find("conv-new-input").is_some());
        (
            rt.state.new_conversation_input.text.clone(),
            rt.state.default_new_conversation_scope(),
        )
    };
    let kept = ("Why did it stop?".to_owned(), Some("core".to_owned()));
    command(&mut rt, 'n');
    assert_eq!(draft(&rt), kept);
    click(&mut rt, "nav-overview");
    click(&mut rt, "nav-new-conversation");
    assert_eq!(draft(&rt), kept);

    // A project on screen still sets where the draft goes.
    click(&mut rt, "nav-board-billing");
    command(&mut rt, 'n');
    assert_eq!(draft(&rt), (kept.0, Some("billing".to_owned())));
}

#[test]
fn a_conversation_of_a_removed_project_stays_reachable() {
    let (mut rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        let gone = state.projects["billing"].clone();
        state.projects.insert("gone".to_owned(), gone);
        state.conversations[2].conversation.scope =
            serde_json::json!({ "_tag": "Project", "project": "gone" });
    });
    assert!(y(&rt, "nav-conversation-conv-3") < y(&rt, "section-projects/section-header"));
    click(&mut rt, "nav-conversation-conv-3");
    assert_eq!(rt.state.page_conversation(), Some("conv-3"));
}

#[test]
fn a_conversation_that_fails_to_load_offers_a_retry_unless_it_is_gone() {
    let (mut rt, mut rx) = mount("sidebar");
    let failed = |error| BackendEvent::ConversationLoadFailed {
        conversation_id: "conv-2".to_owned(),
        error,
    };
    for in_panel in [false, true] {
        if in_panel {
            click(&mut rt, "nav-overview");
            rt.state
                .open_conversation_panel(ConversationPanelView::Thread("conv-2".to_owned()));
        } else {
            click(&mut rt, "nav-conversation-conv-2");
        }
        apply(&mut rt, failed(ReadError::Failed("server busy".into())));
        let shown = |rt: &Runtime<AppState>, text: &str| {
            rt.elements()
                .iter()
                .any(|e| e.text.as_deref() == Some(text))
        };
        assert!(shown(&rt, "server busy"), "panel: {in_panel}");
        while rx.try_recv().is_ok() {}
        click(&mut rt, "conversation-load-retry-btn");
        assert!(!shown(&rt, "server busy"), "panel: {in_panel}");
        assert!(
            std::iter::from_fn(|| rx.try_recv().ok())
                .any(|c| matches!(c, AppCommand::SelectConversation(id) if id == "conv-2"))
        );

        apply(&mut rt, failed(ReadError::NotFound));
        assert!(shown(&rt, "Conversation not found"), "panel: {in_panel}");
        assert!(!shown(&rt, "conv-2"), "panel: {in_panel}");
        let notice = rt.elements().into_iter();
        let notice = notice.filter(|e| e.key.as_deref() == Some("conversation-load-error-panel"));
        let width = notice.map(|e| e.rect[2]).fold(0.0, f32::max);
        let column = rt.state.theme.layout.conversation_max_w;
        assert!(width > 0.0 && width <= column, "{width}, panel: {in_panel}");
        assert!(rt.find("conversation-load-retry-btn").is_none());
    }
}

#[test]
fn a_failed_list_read_offers_a_retry_but_keeps_the_rows_of_an_earlier_read() {
    let (mut rt, mut rx) = mount("sidebar");
    let list = std::mem::take(&mut rt.state.conversations);
    let failed = || BackendEvent::ConversationsLoadFailed("offline".to_owned());
    apply(&mut rt, failed());
    let retry = node(&rt, "nav-conversations-retry");
    assert_eq!(retry["description"], "Not loaded");
    click(&mut rt, "nav-conversations-retry");
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok())
            .any(|command| matches!(command, AppCommand::RefreshConversations))
    );
    apply(&mut rt, BackendEvent::ConversationsLoaded(list));
    apply(&mut rt, failed());
    assert!(rt.find("nav-conversation-conv-2").is_some());
    assert!(rt.find("nav-conversations-retry").is_none());
}

fn open_issue(state: &mut AppState) {
    let project = state.projects.get_mut("core").expect("project");
    project.can.get_or_insert_default().create_issue = Can::allowed();
    state.board_ui.issue = Some(IssueDraft {
        project: "core".to_owned(),
        title: TextEdit::new("Half a title"),
        ..IssueDraft::default()
    });
}

#[test]
fn page_shortcuts_wait_for_an_open_dialog() {
    type Open = fn(&mut AppState);
    let dialogs: [(&str, &str, Open); 10] = [
        (
            "sidebar",
            "connections-modal",
            crate::ui::connections::open_connections_modal,
        ),
        (
            "sidebar",
            "updates-modal",
            crate::ui::updates::open_updates_modal,
        ),
        ("sidebar", "sign-out-confirm-dialog", |state| {
            state.sign_out_confirm_open = true
        }),
        ("sidebar", "operation-confirm-dialog", |state| {
            state.pending_operation_confirm = Some(OperationCall {
                label: "Publish".to_owned(),
                operation: "plugin.publish".to_owned(),
                parameters: Default::default(),
                repository: None,
            });
        }),
        ("need-details", "need-details-dialog", |_| {}),
        ("board", "board-issue-dialog", open_issue),
        ("board", "board-cancel-run-dialog", |state| {
            state.board_ui.confirm_cancel = Some(BoardCancelConfirm {
                run_id: "run-142".to_owned(),
                loop_name: "core/implement".to_owned(),
                item_kind: "issue".to_owned(),
                item_number: 142,
            });
        }),
        (
            "loops",
            "new-loop-dialog",
            crate::ui::loops::state::open_new_loop_modal,
        ),
        ("loops-label-edit", "flow-label-editor", |_| {}),
        ("task", "task-merge-confirm-dialog", |state| {
            let task = state.active_task.as_mut().expect("task");
            task.confirm_merge_pr = Some((1, "head".to_owned()));
        }),
    ];
    for (scene, dialog, open) in dialogs {
        let (mut rt, _rx) = mount(scene);
        open(&mut rt.state);
        refresh(&mut rt);
        let route = rt.state.route.clone();
        let is_open = |rt: &Runtime<AppState>| {
            let shown = rt.elements().into_iter().filter(|e| !e.exiting);
            let keys = shown.filter_map(|e| e.key);
            keys.filter(|key| key.starts_with(dialog)).count() > 0
        };
        assert!(is_open(&rt), "{dialog}");
        for key in ['n', '1'] {
            command(&mut rt, key);
            assert_eq!(rt.state.route, route, "{dialog}");
            assert!(is_open(&rt), "{dialog}");
        }
        command(&mut rt, 'k');
        let palette_replaces = matches!(
            dialog,
            "connections-modal" | "updates-modal" | "sign-out-confirm-dialog"
        );
        assert_eq!(rt.state.palette_open, palette_replaces, "{dialog}");
        assert_eq!(is_open(&rt), !palette_replaces, "{dialog}");
    }
}

#[test]
fn page_shortcuts_work_after_the_server_withdraws_an_open_dialog() {
    let (mut rt, _rx) = mount("board");
    open_issue(&mut rt.state);
    refresh(&mut rt);
    assert!(rt.find("issue-title").is_some());
    let project = rt.state.projects.get_mut("core").expect("project");
    project.can.get_or_insert_default().create_issue = Can::denied();
    refresh(&mut rt);
    assert!(rt.find("issue-title").is_none());
    command(&mut rt, '1');
    assert_eq!(rt.state.route, Route::Overview);
}

#[test]
fn a_supervisor_that_refuses_conversations_offers_no_way_to_start_one() {
    for (state, refusal) in [("setup-required", None), ("ready", Some("Paused"))] {
        let (mut rt, _rx) = mount("sidebar");
        let status = rt.state.conversation_status.as_mut().expect("status");
        status.state = state.to_owned();
        status.refusal = refusal.map(str::to_owned);
        refresh(&mut rt);
        assert!(rt.find("nav-new-conversation").is_none(), "{state}");
        assert!(rt.find("nav-start-conversation").is_none(), "{state}");
        command(&mut rt, 'n');
        assert_eq!(rt.state.route, Route::Overview, "{state}");
    }
}

#[test]
fn a_folded_header_says_that_it_hides_an_unread_conversation() {
    let (mut rt, _rx) = mount("sidebar");
    let unread = |rt: &Runtime<AppState>, key: &str| {
        node(rt, key)["description"]
            .as_str()
            .is_some_and(|text| text.contains("Unread"))
    };
    let section = "section-conversations";
    let header = |rt: &Runtime<AppState>, section: &str| {
        node(rt, section)["children"][0]["description"] == "Unread"
    };
    assert!(!header(&rt, section) && !unread(&rt, "nav-project-core"));
    click(&mut rt, "section-conversations/section-header");
    click(&mut rt, "nav-project-core");
    click(&mut rt, "nav-project-billing");
    assert!(header(&rt, section) && unread(&rt, "nav-project-core"));
    assert!(!unread(&rt, "nav-project-billing"), "it hides a read one");
    click(&mut rt, "section-projects/section-header");
    assert!(header(&rt, "section-projects"));
}

#[test]
fn a_long_list_shows_the_latest_and_the_open_conversation_until_asked_for_more() {
    let (mut rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        let entry = state.conversations[3].clone();
        state.conversations = (0..40)
            .map(|n| {
                let mut entry: ConversationListEntry = entry.clone();
                entry.conversation.id = format!("c{n}");
                entry.unread = Some(n == 30);
                entry
            })
            .collect();
    });
    let listed = |rt: &Runtime<AppState>| {
        rt.elements()
            .iter()
            .filter_map(|e| {
                e.key
                    .as_deref()?
                    .strip_prefix("nav-conversation-c")?
                    .parse()
                    .ok()
            })
            .collect::<Vec<u32>>()
    };
    assert_eq!(listed(&rt), [0, 1, 2, 3, 4]);
    assert_eq!(node(&rt, "nav-more-conversations")["description"], "Unread");
    rt.update(|state, tx| state.show_conversation("c39".to_owned(), tx));
    refresh(&mut rt);
    assert_eq!(listed(&rt), [0, 1, 2, 3, 4, 39]);

    click(&mut rt, "nav-more-conversations");
    assert_eq!(listed(&rt).len(), 26);
    click(&mut rt, "nav-more-conversations");
    assert_eq!(listed(&rt).len(), 40);
    assert!(rt.find("nav-more-conversations").is_none());
}
