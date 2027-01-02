use rune::{Key, KeyEvent};

use crate::state::{ConversationPanelView, Route};
use crate::ui::tests_layout::mount_scene;

/// The position in the inbox of the conversation that Enter opens after `keys`, when the inbox
/// opens with no conversation selected.
fn opened_after(keys: &[Key]) -> Option<usize> {
    let (mut rt, _commands) = mount_scene("conversations", (1360.0, 860.0), |state| {
        state.route = Route::Overview;
        state.active_conversation = None;
        state.conversation_ui.selected_conversation_id = None;
        state.conversation_panel.open = true;
        state.conversation_panel.view = ConversationPanelView::Inbox;
    });
    let listed: Vec<String> = rt
        .state
        .listed_conversations()
        .iter()
        .map(|entry| entry.conversation.id.clone())
        .collect();
    assert_eq!(listed.len(), 2, "the scene lists two conversations");
    for key in keys.iter().cloned().chain([Key::Enter]) {
        rt.key(KeyEvent::from(key));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }
    match &rt.state.conversation_panel.view {
        ConversationPanelView::Thread(id) => listed.iter().position(|listed| listed == id),
        ConversationPanelView::Inbox | ConversationPanelView::New => None,
    }
}

/// Catches a first key that steps from the first row, which skips it on the way down and never
/// reaches the last one on the way up.
#[test]
fn the_first_inbox_key_selects_the_first_or_the_last_conversation() {
    let j = || Key::Text("j".into());
    let k = || Key::Text("k".into());
    assert_eq!(opened_after(&[]), None, "Enter alone opens nothing");
    for down in [j(), Key::Down] {
        assert_eq!(opened_after(&[down]), Some(0));
    }
    for up in [k(), Key::Up] {
        assert_eq!(opened_after(&[up]), Some(1));
    }
    assert_eq!(opened_after(&[j(), j()]), Some(1), "the next key moves on");
    assert_eq!(opened_after(&[k(), k()]), Some(0), "the next key moves on");
}
