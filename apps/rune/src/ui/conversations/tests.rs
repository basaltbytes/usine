use rune::{ElementInfo, Key, KeyEvent, Runtime};

use super::inbox::{LIST_SCROLL, inbox_row_key};
use crate::state::{AppState, ScopeFilter};
use crate::ui::tests_layout::mount_scene;

/// The inbox with `conv-1` to `conv-4`, of which `conv-1` is active.
fn inbox(mutate: impl FnOnce(&mut AppState)) -> Runtime<AppState> {
    let (rt, _commands) = mount_scene("sidebar", (1360.0, 860.0), |state| {
        state.toggle_conversation_panel();
        mutate(state);
    });
    rt
}

fn press(rt: &mut Runtime<AppState>, key: impl Into<KeyEvent>) {
    rt.key(key.into());
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// The conversation that Enter opens after `keys`.
fn opened_after(mut rt: Runtime<AppState>, keys: &[Key]) -> Option<String> {
    for key in keys.iter().cloned().chain([Key::Enter]) {
        press(&mut rt, key);
    }
    rt.state.shown_conversation().map(str::to_owned)
}

/// Catches a first key that steps from the first row, which skips it on the way down and never
/// reaches the last one on the way up, and a key that wraps or leaves the list at either end.
#[test]
fn the_first_inbox_key_selects_the_first_or_the_last_conversation() {
    let j = || Key::Text("j".into());
    let k = || Key::Text("k".into());
    for (keys, opened) in [
        (vec![], None),
        (vec![j()], Some("conv-1")),
        (vec![Key::Down], Some("conv-1")),
        (vec![k()], Some("conv-4")),
        (vec![Key::Up], Some("conv-4")),
        (vec![j(), j()], Some("conv-2")),
        (vec![k(), k()], Some("conv-3")),
        (vec![Key::Down, Key::Up], Some("conv-1")),
        (vec![Key::Up, Key::Down], Some("conv-4")),
    ] {
        let rt = inbox(|state| state.active_conversation = None);
        assert_eq!(opened_after(rt, &keys).as_deref(), opened, "{keys:?}");
    }
}

/// Catches keys that step from the active conversation when a filter hides it, or when another row
/// has the highlight.
#[test]
fn the_inbox_keys_step_from_the_highlight_before_the_listed_active_conversation() {
    for (scope, keys, opened) in [
        (ScopeFilter::Instance, vec![Key::Down], "conv-2"),
        (ScopeFilter::Instance, vec![Key::Up], "conv-4"),
        (ScopeFilter::All, vec![Key::Down], "conv-2"),
        (ScopeFilter::All, vec![Key::Down, Key::Down], "conv-3"),
    ] {
        let rt = inbox(|state| state.filter_conversations_by(scope.clone()));
        let active = rt.state.active_conversation.as_ref();
        assert_eq!(active.map(|c| c.conversation.id.as_str()), Some("conv-1"));
        let after = opened_after(rt, &keys);
        assert_eq!(after.as_deref(), Some(opened), "{scope:?} {keys:?}");
    }
}

/// Catches a panic on an empty inbox, and a shortcut with a modifier that also moves the selection.
#[test]
fn the_inbox_selects_nothing_when_it_is_empty_or_a_modifier_is_held() {
    let empty = inbox(|state| state.conversations.clear());
    assert_eq!(opened_after(empty, &[Key::Down]), None);

    let mut rt = inbox(|_| {});
    let mut alt_down = KeyEvent::from(Key::Down);
    alt_down.mods.alt = true;
    press(&mut rt, alt_down);
    assert_eq!(opened_after(rt, &[]), None);
}

/// Catches a key that selects a row outside the visible part of the list, so that Enter opens a
/// conversation that the member can't see.
#[test]
fn the_inbox_scrolls_to_the_row_that_a_key_selects() {
    let mut rt = inbox(|state| {
        state.active_conversation = None;
        for number in 5..=20 {
            let mut entry = state.conversations[3].clone();
            entry.conversation.id = format!("conv-{number}");
            state.conversations.push(entry);
        }
    });
    let bounds = |rt: &Runtime<AppState>, key: &str| {
        let element = |e: &ElementInfo| e.key.as_deref() == Some(key);
        let [_, y, _, height] = rt.elements().into_iter().find(element).expect("shown").rect;
        (y, y + height)
    };
    let in_view = |rt: &Runtime<AppState>, id: &str| {
        let (top, bottom) = bounds(rt, LIST_SCROLL);
        let (row_top, row_bottom) = bounds(rt, &inbox_row_key(id));
        top <= row_top && row_bottom <= bottom
    };
    assert!(!in_view(&rt, "conv-20"), "the list overflows");
    press(&mut rt, Key::Up);
    assert!(in_view(&rt, "conv-20"));
    for _ in 1..20 {
        press(&mut rt, Key::Up);
    }
    assert!(in_view(&rt, "conv-1"));
    press(&mut rt, Key::Enter);
    assert_eq!(rt.state.shown_conversation(), Some("conv-1"));
}
