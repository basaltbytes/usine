use rune::TextEdit;
use serde_json::json;

use super::*;
use crate::state::{ConversationList, ScopeFilter};
use crate::ui::tests::{run, sample_conversation_view};

/// Presses the secondary button on the element keyed `key`.
fn open_menu(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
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

fn shows(rt: &Runtime<AppState>, wanted: &str) -> bool {
    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    shown.filter_map(|e| e.text).any(|text| text == wanted)
}

fn opacity(rt: &Runtime<AppState>, key: &str) -> f32 {
    let mut elements = rt.elements().into_iter();
    let element = elements.find(|e| e.key.as_deref() == Some(key));
    element.unwrap_or_else(|| panic!("missing {key}")).opacity
}

/// The opacity of the element that shows or hides `key` with the hover of its row.
fn group_opacity(rt: &Runtime<AppState>, key: &str) -> f32 {
    let elements = rt.elements();
    let button = elements.iter().find(|e| e.key.as_deref() == Some(key));
    let button = button.unwrap_or_else(|| panic!("missing {key}"));
    let parent = button.path.rsplit_once('/').map(|(parent, _)| parent);
    let holder = elements.iter().find(|e| Some(e.path.as_str()) == parent);
    holder.map_or(button.opacity, |holder| holder.opacity)
}

fn archived(id: &str, archived: bool) -> BackendEvent {
    BackendEvent::ConversationArchiveChanged {
        conversation_id: id.to_owned(),
        archived,
    }
}

const SIDEBAR: &str = "nav-conversation-";
const INBOX: &str = "panel-conv-row-";

/// Catches a row that waits for the server's answer before it leaves the list, and a refused
/// request that leaves the conversation out of it.
#[test]
fn archive_in_the_menu_of_a_row_takes_it_out_at_once_and_a_refusal_puts_it_back() {
    for (prefix, filter) in [
        (SIDEBAR, "nav-filter-conversations"),
        (INBOX, "panel-conv-filter"),
    ] {
        let (mut rt, mut rx) = mount("sidebar");
        if prefix == INBOX {
            rt.state.toggle_conversation_panel();
            refresh(&mut rt);
        }
        let row = format!("{prefix}conv-4");
        let before = rt.state.conversations.clone();
        assert_eq!(before[3].unread, Some(true));
        open_menu(&mut rt, &row);
        choose(&mut rt, "Archive");
        assert_eq!(requests(&mut rx), [("conv-4".to_owned(), true)]);
        assert!(rt.state.row_menu.is_none());
        assert_eq!(listed(&rt, prefix), ["conv-1", "conv-2", "conv-3"]);

        // A list that the server read before the request does not bring the row back.
        apply(&mut rt, BackendEvent::ConversationsLoaded(before));
        assert_eq!(listed(&rt, prefix), ["conv-1", "conv-2", "conv-3"]);

        let refused = BackendEvent::ConversationArchiveFailed {
            conversation_id: "conv-4".to_owned(),
            archived: true,
        };
        apply(&mut rt, refused);
        let failed = BackendEvent::ActionFinished {
            label: "Archive".to_owned(),
            error: Some("offline".to_owned()),
        };
        apply(&mut rt, failed);
        assert!(shows(&rt, "Archive: offline"));
        assert_eq!(
            listed(&rt, prefix),
            ["conv-1", "conv-2", "conv-3", "conv-4"]
        );
        assert_eq!(rt.state.conversations[3].unread, Some(true));

        open_menu(&mut rt, &row);
        choose(&mut rt, "Archive");
        assert_eq!(requests(&mut rx), [("conv-4".to_owned(), true)]);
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
        assert!(listed(&rt, prefix).is_empty());
        assert!(shows(&rt, "No conversations"));
    }
}

/// Catches a filter that lists the open conversation although it does not match, and a row that
/// leaves the unread list under the pointer that opens it.
#[test]
fn a_filter_lists_only_its_matches_and_keeps_what_is_read_under_it() {
    let (mut rt, _rx) = mount("sidebar");
    click(&mut rt, "nav-conversation-conv-2");
    click(&mut rt, "nav-filter-conversations");
    choose(&mut rt, "Unread");
    rt.key(KeyEvent::from(Key::Escape));
    refresh(&mut rt);
    assert_eq!(listed(&rt, SIDEBAR), ["conv-1", "conv-4"]);

    click(&mut rt, "nav-conversation-conv-1");
    let opened = sample_conversation_view("conv-1", "First", "Hello");
    apply(&mut rt, BackendEvent::ConversationLoaded(opened));
    assert_eq!(rt.state.conversations[0].unread, Some(false));
    assert_eq!(listed(&rt, SIDEBAR), ["conv-1", "conv-4"]);

    for _ in 0..2 {
        rt.update(|state, tx| {
            state.run_command(ids::CONVERSATION_TOGGLE_FILTER.on("unread"), tx);
        });
    }
    refresh(&mut rt);
    assert_eq!(listed(&rt, SIDEBAR), ["conv-4"]);
}

/// Catches a list whose rows have no archive button, one that shows without the pointer, and a
/// press on it that archives nothing or opens the conversation.
#[test]
fn a_row_of_either_list_shows_its_archive_button_under_the_pointer() {
    for (prefix, filter) in [
        (SIDEBAR, "nav-filter-conversations"),
        (INBOX, "panel-conv-filter"),
    ] {
        let (mut rt, mut rx) = mount("sidebar");
        if prefix == INBOX {
            rt.state.toggle_conversation_panel();
            refresh(&mut rt);
        }
        let row = format!("{prefix}conv-3");
        let button = format!("{filter}-archive-conv-3");
        assert!(group_opacity(&rt, &button) < 0.1, "{prefix}");
        let (x, y) = rt.find(&row).expect("row");
        rt.pointer_move(x, y);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(group_opacity(&rt, &button) > 0.9, "{prefix}");
        click(&mut rt, &button);
        assert_eq!(requests(&mut rx), [("conv-3".to_owned(), true)]);
        assert_eq!(listed(&rt, prefix), ["conv-1", "conv-2", "conv-4"]);
        assert_eq!(rt.state.shown_conversation(), None, "{prefix} opened it");
    }
}

/// Catches a row of the inbox that the arrow keys mark without its archive button: they move no
/// focus, which is what shows the button of a sidebar row.
#[test]
fn the_arrow_keys_show_the_archive_button_of_the_inbox_row_they_mark() {
    let (mut rt, _rx) = mount("sidebar");
    rt.state.toggle_conversation_panel();
    refresh(&mut rt);
    keyboard::press(&mut rt, Key::Down);
    refresh(&mut rt);
    let shown = ["conv-1", "conv-2", "conv-3"]
        .map(|id| group_opacity(&rt, &format!("panel-conv-filter-archive-{id}")) > 0.9);
    assert_eq!(shown, [false, true, false]);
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
    // The button shows without the pointer, so that the member finds the filters.
    assert!(opacity(&rt, "nav-filter-conversations") > 0.9);
    rt.update(|state, tx| {
        state.run_command(ids::CONVERSATION_FILTER_PROJECT.on("instance"), tx);
    });
    refresh(&mut rt);
    rt.state.toggle_conversation_panel();
    refresh(&mut rt);
    assert_eq!(listed(&rt, INBOX), ["conv-2", "conv-4"]);
    for key in [Key::Down, Key::Down, Key::Enter] {
        keyboard::press(&mut rt, key);
    }
    assert_eq!(rt.state.shown_conversation(), Some("conv-4"));
}

/// Catches a row of the inbox that marks an instance conversation with another icon than the filter
/// of the same list.
#[test]
fn an_instance_conversation_has_the_icon_of_its_filter_in_the_inbox() {
    let (mut rt, _rx) = mount("sidebar");
    rt.state.toggle_conversation_panel();
    rt.state.conversation_ui.filter_menu = Some(ConversationList::Inbox);
    refresh(&mut rt);
    // The colors differ, so only the shapes are compared.
    let mut shape = |around: &str| {
        let icon = rt
            .elements()
            .into_iter()
            .find(|e| e.role == "icon" && e.path.contains(around) && e.rect[2] == 14.0)
            .unwrap_or_else(|| panic!("no icon in {around}"));
        let pixels = rt.capture_subtree_pixels(&icon.path).expect("an icon");
        let alpha: Vec<u8> = pixels.rgba().iter().skip(3).step_by(4).copied().collect();
        (pixels.size(), alpha)
    };
    let row = shape(&format!("{INBOX}conv-2/"));
    assert!(row.1.iter().any(|alpha| *alpha > 0));
    assert!(row == shape("/scope-instance/content/"));
}

/// Catches two requests for one conversation that are out together, which the server may apply
/// in the wrong order, and a refused request that undoes a later choice.
#[test]
fn a_change_of_mind_waits_for_the_answer_of_the_request_that_is_out() {
    let (mut rt, mut rx) = mount("sidebar");
    let set = |rt: &mut Runtime<AppState>, archived| {
        rt.update(|state, _| state.set_conversation_archived("conv-4", archived));
        refresh(rt);
    };
    let has = |rt: &Runtime<AppState>| listed(rt, SIDEBAR).contains(&"conv-4".to_owned());
    let refused = |archived| BackendEvent::ConversationArchiveFailed {
        conversation_id: "conv-4".to_owned(),
        archived,
    };

    set(&mut rt, true);
    set(&mut rt, false);
    assert_eq!(requests(&mut rx), [("conv-4".to_owned(), true)]);
    assert!(has(&rt));
    assert_eq!(rt.state.conversations[3].unread, Some(true), "as before");
    apply(&mut rt, archived("conv-4", true));
    assert_eq!(requests(&mut rx), [("conv-4".to_owned(), false)]);
    assert!(has(&rt), "the answer to the first request does not hide it");
    apply(&mut rt, archived("conv-4", false));
    assert!(requests(&mut rx).is_empty());
    assert!(has(&rt));

    // The server refuses the first request and still holds what the member went back to.
    set(&mut rt, true);
    set(&mut rt, false);
    apply(&mut rt, refused(true));
    assert_eq!(requests(&mut rx), [("conv-4".to_owned(), true)]);
    assert!(has(&rt));

    // It refuses the second one: the conversation stays where the first request put it.
    set(&mut rt, true);
    apply(&mut rt, archived("conv-4", true));
    set(&mut rt, false);
    assert!(has(&rt));
    apply(&mut rt, refused(false));
    assert_eq!(
        requests(&mut rx),
        [("conv-4".to_owned(), true), ("conv-4".to_owned(), false)]
    );
    assert!(!has(&rt));
}

#[test]
fn archiving_without_a_target_acts_on_the_open_conversation() {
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
    assert!(!listed(&rt, SIDEBAR).contains(&"conv-2".to_owned()));
    assert_eq!(
        rt.state.shown_conversation(),
        Some("conv-2"),
        "it stays open"
    );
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
    assert!(rt.state.row_menu.is_some());
    rt.key(KeyEvent::from(Key::Escape));
    refresh(&mut rt);
    assert_eq!(
        keyboard::focused(&rt).as_deref(),
        Some("nav-conversation-conv-3")
    );
    assert!(requests(&mut rx).is_empty());
}

/// Catches a palette that offers no archive, or that loses the conversation of the panel it closes.
#[test]
fn the_palette_archives_the_conversation_of_the_page_or_of_the_panel() {
    for in_panel in [false, true] {
        let (mut rt, mut rx) = mount("sidebar");
        if in_panel {
            rt.state.toggle_conversation_panel();
            refresh(&mut rt);
            click(&mut rt, "panel-conv-row-conv-2");
        } else {
            click(&mut rt, "nav-conversation-conv-2");
        }
        command(&mut rt, 'k');
        rt.state.palette_query = TextEdit::new("Archive");
        refresh(&mut rt);
        click(&mut rt, "palette-item-page-conversation.archive");
        assert_eq!(requests(&mut rx), [("conv-2".to_owned(), true)]);
        assert!(!rt.state.palette_open);
    }

    // The panel's conversation is out of reach once the palette that closed it is closed too.
    let (mut rt, mut rx) = mount("sidebar");
    run(&mut rt.state, ids::SUPERVISOR_OPEN.on("conv-2"));
    refresh(&mut rt);
    command(&mut rt, 'k');
    command(&mut rt, 'k');
    rt.update(|state, tx| {
        state.run_command(ids::CONVERSATION_ARCHIVE, tx);
    });
    assert!(requests(&mut rx).is_empty());
}

/// Catches a project that shares its ID with a scope, and a command or a menu key with it too.
#[test]
fn a_project_named_like_a_scope_has_its_own_filter() {
    let (mut rt, _rx) = mount_scene("sidebar", SIZE, |state| {
        let Some(FactoryOverview::Ready { projects, .. }) = state.overview.as_mut() else {
            panic!("overview")
        };
        for (id, name) in [("all", "Everything"), ("instance", "Machines")] {
            let mut project = projects[0].clone();
            project.id = Some(id.to_owned());
            project.name = Some(name.to_owned());
            projects.push(project);
        }
        for (entry, project) in state.conversations.iter_mut().zip(["all", "instance"]) {
            entry.conversation.scope = json!({ "_tag": "Project", "project": project });
        }
    });
    for (label, entry, target, expected) in [
        ("Everything", "project_all", "project:all", vec!["conv-1"]),
        (
            "Machines",
            "project_instance",
            "project:instance",
            vec!["conv-2"],
        ),
        ("Billing", "billing", "billing", vec!["conv-3"]),
        ("Instance", "instance", "instance", vec!["conv-4"]),
        (
            "All projects",
            "all",
            "all",
            vec!["conv-1", "conv-2", "conv-3", "conv-4"],
        ),
    ] {
        click(&mut rt, "nav-filter-conversations");
        click(&mut rt, &format!("scope-{entry}"));
        assert_eq!(listed(&rt, SIDEBAR), expected, "{label}");
        rt.key(KeyEvent::from(Key::Escape));
        rt.state.filter_conversations_by(ScopeFilter::default());
        rt.update(|state, tx| {
            let call = format!("conversation.filter-project:{target}");
            assert!(state.run_command(call.as_str(), tx), "{call}");
        });
        refresh(&mut rt);
        assert_eq!(listed(&rt, SIDEBAR), expected, "{target}");

        command(&mut rt, 'k');
        rt.state.palette_query = TextEdit::new(label);
        refresh(&mut rt);
        let row = format!("palette-item-conversation.filter-project:{target}");
        assert!(rt.find(&row).is_some(), "{row}");
        command(&mut rt, 'k');
    }
}
