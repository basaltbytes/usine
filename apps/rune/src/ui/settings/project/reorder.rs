use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use rune::{Cursor, Drag, El, Phase, Tx, el, icon};
use serde_json::Value;

use super::clear_lane_inputs;

pub(super) fn move_lane(state: &mut AppState, from: usize, to: usize) {
    let editor = &mut state.entity_editor;
    if editor.is_writing() || from == to {
        return;
    }
    let Some(lanes) = editor
        .form_value
        .get_mut("lanes")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    if from >= lanes.len() || to >= lanes.len() {
        return;
    }
    let lane = lanes.remove(from);
    lanes.insert(to, lane);
    editor.changed();
    clear_lane_inputs(state);
}

fn insertion_slot(state: &AppState, [x, y]: [f32; 2], count: usize) -> Option<usize> {
    let rects = &state.entity_editor.lane_rects;
    for idx in 0..count {
        let &[left, top, width, height] = rects.get(&idx)?;
        if x >= left && x <= left + width && y >= top - 6.0 && y <= top + height + 6.0 {
            return Some(if y <= top + height / 2.0 {
                idx
            } else {
                idx + 1
            });
        }
    }
    None
}

pub(super) fn handle(key: String, idx: usize, count: usize, busy: bool, theme: &UsineTheme) -> El {
    let label = format!("Drag to reorder lane {}", idx + 1);
    let handle = el()
        .key(key)
        .size(24.0, 24.0)
        .center()
        .label(label.clone())
        .radius(theme.kit.radius.xs)
        .child(
            icon(&icons::GRIP, 16.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        );
    if busy || count < 2 {
        return handle.opacity(0.5);
    }
    handle
        .help(label)
        .cursor(Cursor::Grab)
        .hover_fill(theme.colors.surface)
        .on_drag(move |s: &mut AppState, drag: &mut Drag, tx: &mut Tx| {
            let slot = insertion_slot(s, drag.window_point(), count)
                .filter(|&slot| slot != idx && slot != idx + 1);
            match drag.phase {
                Phase::Down => tx.live_only(),
                Phase::Move => {
                    if slot == s.entity_editor.lane_drop_slot {
                        tx.live_only();
                    } else {
                        s.entity_editor.lane_drop_slot = slot;
                    }
                }
                Phase::Up => {
                    s.entity_editor.lane_drop_slot = None;
                    if !drag.cancelled()
                        && let Some(slot) = slot
                    {
                        move_lane(s, idx, if slot > idx { slot - 1 } else { slot });
                    }
                }
            }
        })
}

pub(super) fn drop_target(
    card: El,
    idx: usize,
    count: usize,
    slot: Option<usize>,
    theme: &UsineTheme,
) -> El {
    let card = card.on_layout_tx(move |s: &mut AppState, rect, tx| {
        s.entity_editor.lane_rects.insert(idx, rect);
        tx.live_only();
    });
    let marker = el().h(2.0).fill(theme.colors.accent).inert();
    if slot == Some(idx) {
        card.child(marker.pin(Some(0.0), Some(-7.0), Some(0.0), None))
    } else if idx + 1 == count && slot == Some(count) {
        card.child(marker.pin(Some(0.0), None, Some(0.0), Some(-7.0)))
    } else {
        card
    }
}
