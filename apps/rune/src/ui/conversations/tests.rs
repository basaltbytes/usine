use rune::{Key, KeyEvent, Runtime};
use usine_rune_core::commands::BackendEvent;

use super::inbox::{LIST_SCROLL, inbox_row_key};
use crate::state::{AppState, ScopeFilter};
use crate::ui::tests_design::keyed;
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

/// Catches keys that step from the active conversation when a filter hides it or when another row
/// has the highlight, and keys that ignore it when it isn't the first row.
#[test]
fn the_inbox_keys_step_from_the_highlight_before_the_listed_active_conversation() {
    for (scope, keys, opened) in [
        (ScopeFilter::Instance, vec![Key::Down], "conv-2"),
        (ScopeFilter::Instance, vec![Key::Up], "conv-4"),
        (ScopeFilter::All, vec![Key::Down], "conv-4"),
        (ScopeFilter::All, vec![Key::Up], "conv-2"),
        (ScopeFilter::All, vec![Key::Up, Key::Up], "conv-3"),
    ] {
        let rt = inbox(|state| {
            // The rows are 3, 2, 1, 4.
            state.conversations.swap(0, 2);
            state.filter_conversations_by(scope.clone());
        });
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

/// Catches a panic when a refresh leaves fewer rows than the position of the highlight.
#[test]
fn an_inbox_key_selects_the_last_row_after_a_refresh_shortens_the_list() {
    let mut rt = inbox(|state| state.active_conversation = None);
    for _ in 0..4 {
        press(&mut rt, Key::Down);
    }
    let shorter = rt.state.conversations[..2].to_vec();
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ConversationsLoaded(shorter), tx);
    });
    assert_eq!(opened_after(rt, &[Key::Up]).as_deref(), Some("conv-2"));
}

/// Catches a key that selects a row outside the visible part of the list, so that Enter opens a
/// conversation that the member can't see, and a scroll to a row that the filter hides.
#[test]
fn the_inbox_scrolls_to_the_row_that_a_key_selects() {
    let in_view = |rt: &Runtime<AppState>, id: &str| {
        let elements = rt.elements();
        let [_, top, _, height] = keyed(&elements, LIST_SCROLL).rect;
        let [_, row_top, _, row_height] = keyed(&elements, &inbox_row_key(id)).rect;
        top <= row_top && row_top + row_height <= top + height
    };
    for (key, presses, selected) in [
        (Key::Up, 1, "conv-24"),
        (Key::Down, 12, "conv-24"),
        (Key::Up, 12, "conv-2"),
    ] {
        let mut rt = inbox(|state| {
            state.active_conversation = None;
            // Only the conversations with an even number belong to the instance.
            for number in 5..=24 {
                let mut entry = state.conversations[number - 3].clone();
                entry.conversation.id = format!("conv-{number}");
                state.conversations.push(entry);
            }
            state.filter_conversations_by(ScopeFilter::Instance);
        });
        assert!(!in_view(&rt, "conv-24"), "the list overflows");
        for _ in 0..presses {
            press(&mut rt, key.clone());
        }
        assert!(in_view(&rt, selected), "{key:?} {presses} times");
        assert_eq!(opened_after(rt, &[]).as_deref(), Some(selected));
    }
}
