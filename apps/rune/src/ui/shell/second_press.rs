//! The place where the second press of a double click does nothing.

use rune::{El, PointerButton, Runtime, Tx, el};

use crate::state::{AppState, REACH};

/// Takes the presses around `point` and does nothing with them. The pointer still hovers and
/// scrolls what is under it.
pub(super) fn dead_spot([x, y]: [f32; 2]) -> El {
    el().key("second-press")
        .absolute(x - REACH, y - REACH)
        .size(2.0 * REACH, 2.0 * REACH)
        // Invisible. Rune gives no press to an element that is fully transparent.
        .opacity(0.01)
        .raise()
        .on_background_press(|_: &mut AppState, tx: &mut Tx| tx.live_only())
        .on_secondary_press(|_: &mut AppState, _, tx| tx.live_only())
        .pointer_buttons([PointerButton::Middle])
        .preserve_focus_on_press(true)
        .hover_passes_below()
        .wheel_passes_below()
        .a11y_hidden()
}

/// `App::on_frame_drawn` callback that takes the system's double-click time from the window.
pub fn on_frame_drawn(window: &Runtime<AppState>) {
    let presses = &window.state.second_press;
    presses.set_interval(window.double_click_interval);
}
