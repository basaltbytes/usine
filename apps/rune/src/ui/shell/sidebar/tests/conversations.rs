use rune::TextEdit;
use usine_rune_core::api::types::ConversationListEntry;
use usine_rune_core::commands::ReadError;

use super::*;
use crate::state::ConversationPanelView;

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
        assert!(rt.find("conversation-load-retry-btn").is_none());
    }
}

#[test]
fn a_failed_list_read_offers_a_retry_but_keeps_the_rows_of_an_earlier_read() {
    let (mut rt, mut rx) = mount("sidebar");
    let list = std::mem::take(&mut rt.state.conversations);
    let failed = || BackendEvent::ConversationsLoadFailed("offline".to_owned());
    apply(&mut rt, failed());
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

#[test]
fn command_n_waits_for_an_open_dialog() {
    type Open = fn(&mut AppState);
    let dialogs: [Open; 3] = [
        crate::ui::connections::open_connections_modal,
        crate::ui::updates::open_updates_modal,
        |state| state.sign_out_confirm_open = true,
    ];
    for open in dialogs {
        let (mut rt, _rx) = mount("sidebar");
        open(&mut rt.state);
        refresh(&mut rt);
        command(&mut rt, 'n');
        assert_eq!(rt.state.route, Route::Overview);
    }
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
