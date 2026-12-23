use super::*;
use crate::state::ConversationPanelView;

/// Presses the secondary button on the element keyed `key`.
fn open_menu(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|state, tx| state.apply_backend_event(event, tx));
    refresh(rt);
}

/// Presses the one menu entry labelled `label`.
fn choose(rt: &mut Runtime<AppState>, label: &str) {
    let entries = rt.elements().into_iter();
    let entry = entries
        .filter(|e| e.role.starts_with("menuitem") && !e.exiting)
        .find(|e| e.label.as_deref() == Some(label))
        .unwrap_or_else(|| panic!("no menu entry {label}"));
    let [x, y, w, h] = entry.rect;
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// The archive requests sent since the last call.
fn requests(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<(String, bool)> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|command| match command {
            AppCommand::SetConversationArchived {
                conversation_id,
                archived,
            } => Some((conversation_id, archived)),
            _ => None,
        })
        .collect()
}

fn listed(rt: &Runtime<AppState>, prefix: &str) -> Vec<String> {
    let keys = rt.elements().into_iter().filter(|e| !e.exiting);
    keys.filter_map(|e| Some(e.key?.strip_prefix(prefix)?.to_owned()))
        .filter(|id| id.starts_with("conv-") && !id.contains('/'))
        .collect()
}

fn archived(id: &str, archived: bool) -> BackendEvent {
    BackendEvent::ConversationArchiveChanged {
        conversation_id: id.to_owned(),
        archived,
    }
}

const SIDEBAR: &str = "nav-conversation-";
const INBOX: &str = "panel-conv-row-";

#[test]
fn archive_in_the_menu_of_a_row_asks_the_server_and_the_row_leaves_the_list() {
    for (prefix, filter) in [
        (SIDEBAR, "nav-filter-conversations"),
        (INBOX, "panel-conv-filter"),
    ] {
        let (mut rt, mut rx) = mount("sidebar");
        if prefix == INBOX {
            rt.state
                .open_conversation_panel(ConversationPanelView::Inbox);
            refresh(&mut rt);
        }
        let row = format!("{prefix}conv-4");
        open_menu(&mut rt, &row);
        choose(&mut rt, "Archive");
        assert_eq!(requests(&mut rx), [("conv-4".to_owned(), true)]);
        assert!(rt.state.conversation_ui.menu.is_none());

        // A failure leaves the row where it is.
        let failed = BackendEvent::ActionFinished {
            label: "Archive".to_owned(),
            error: Some("offline".to_owned()),
        };
        apply(&mut rt, failed);
        assert_eq!(
            listed(&rt, prefix),
            ["conv-1", "conv-2", "conv-3", "conv-4"]
        );

        apply(&mut rt, archived("conv-4", true));
        assert_eq!(listed(&rt, prefix), ["conv-1", "conv-2", "conv-3"]);
        assert_eq!(rt.state.conversations[3].unread, Some(false));

        click(&mut rt, filter);
        choose(&mut rt, "Archived");
        rt.key(KeyEvent::from(Key::Escape));
        refresh(&mut rt);
        assert_eq!(listed(&rt, prefix), ["conv-4"]);
        open_menu(&mut rt, &row);
        choose(&mut rt, "Unarchive");
        assert_eq!(requests(&mut rx), [("conv-4".to_owned(), false)]);
        apply(&mut rt, archived("conv-4", false));
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(listed(&rt, prefix).is_empty());
        assert!(texts.iter().any(|text| text == "No conversations"));
    }
}

#[test]
fn unread_with_a_project_lists_only_what_matches_both() {
    let (mut rt, _rx) = mount("sidebar");
    let unread = |rt: &Runtime<AppState>| {
        let entries = rt.state.conversations.iter();
        entries
            .filter(|entry| entry.unread == Some(true))
            .map(|entry| entry.conversation.id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(unread(&rt), ["conv-1", "conv-4"]);
    click(&mut rt, "nav-filter-conversations");
    choose(&mut rt, "Unread");
    assert_eq!(listed(&rt, SIDEBAR), ["conv-1", "conv-4"]);
    choose(&mut rt, "Core");
    assert_eq!(listed(&rt, SIDEBAR), ["conv-1"]);
    choose(&mut rt, "Billing");
    assert!(listed(&rt, SIDEBAR).is_empty());
    choose(&mut rt, "Instance");
    assert_eq!(listed(&rt, SIDEBAR), ["conv-4"]);
    choose(&mut rt, "Unread");
    assert_eq!(listed(&rt, SIDEBAR), ["conv-2", "conv-4"]);
}

#[test]
fn the_inbox_shares_the_filter_and_its_keys_follow_the_listed_rows() {
    let (mut rt, _rx) = mount("sidebar");
    rt.update(|state, tx| {
        state.run_command(ids::CONVERSATION_FILTER_PROJECT.on("instance"), tx);
    });
    rt.state
        .open_conversation_panel(ConversationPanelView::Inbox);
    refresh(&mut rt);
    assert_eq!(listed(&rt, INBOX), ["conv-2", "conv-4"]);
    for key in [Key::Down, Key::Down, Key::Enter] {
        keyboard::press(&mut rt, key);
    }
    assert_eq!(rt.state.shown_conversation(), Some("conv-4"));
}

#[test]
fn archiving_without_a_target_acts_on_the_open_conversation_which_stays_listed() {
    let (mut rt, mut rx) = mount("sidebar");
    let run = |rt: &mut Runtime<AppState>, id| {
        rt.update(|state, tx| {
            state.run_command(id, tx);
        });
        refresh(rt);
    };
    run(&mut rt, ids::CONVERSATION_ARCHIVE);
    assert!(requests(&mut rx).is_empty(), "no conversation is open");

    click(&mut rt, "nav-conversation-conv-2");
    run(&mut rt, ids::CONVERSATION_UNARCHIVE);
    assert!(requests(&mut rx).is_empty(), "it is not archived");
    run(&mut rt, ids::CONVERSATION_ARCHIVE);
    assert_eq!(requests(&mut rx), [("conv-2".to_owned(), true)]);
    apply(&mut rt, archived("conv-2", true));
    assert!(listed(&rt, SIDEBAR).contains(&"conv-2".to_owned()));
    click(&mut rt, "nav-overview");
    assert!(!listed(&rt, SIDEBAR).contains(&"conv-2".to_owned()));
}

/// Catches a menu that opens under the sidebar while that floats over the page.
#[test]
fn the_menus_work_in_a_sidebar_that_floats_over_the_page() {
    let (mut rt, mut rx) = mount("sidebar");
    rt.state.toggle_sidebar();
    refresh(&mut rt);
    let (x, y) = rt.find("sidebar-toggle").expect("button");
    rt.pointer_move(x, y);
    for _ in 0..30 {
        rt.frame(1.0 / 60.0);
    }
    assert!(rt.state.sidebar.is_peeking());
    open_menu(&mut rt, "nav-conversation-conv-3");
    choose(&mut rt, "Archive");
    assert_eq!(requests(&mut rx), [("conv-3".to_owned(), true)]);
}

#[test]
fn a_row_offers_its_menu_entry_to_assistive_technology_and_the_menu_key() {
    let (mut rt, mut rx) = mount("sidebar");
    assert!(
        node(&rt, "nav-conversation-conv-3")
            .to_string()
            .contains("\"Archive\"")
    );
    keyboard::focus(&mut rt, "nav-conversation-conv-3");
    rt.key(KeyEvent::from(Key::ContextMenu));
    refresh(&mut rt);
    assert!(rt.state.conversation_ui.menu.is_some());
    rt.key(KeyEvent::from(Key::Escape));
    refresh(&mut rt);
    assert_eq!(
        keyboard::focused(&rt).as_deref(),
        Some("nav-conversation-conv-3")
    );
    assert!(requests(&mut rx).is_empty());
}
