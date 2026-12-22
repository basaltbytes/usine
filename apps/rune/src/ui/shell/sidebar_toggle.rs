//! The button that shows or hides the sidebar. The kit's own button flips the pane by itself, so
//! the app draws the same one to run the command.

use std::time::Duration;

use rune::{El, Tx};
use rune_kit::shell::{PaneMotion, PaneState, SIDEBAR, SidebarToggle, toolbar_height};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};

use crate::commands::ids;
use crate::state::AppState;

/// The side of a large icon button.
const SIDE: f32 = 28.0;
/// The space before the button: past the traffic lights, or from the edge without them.
const LEAD: f32 = 14.0;
/// The space between the button and the toolbar while the sidebar is closed.
const GAP: f32 = 4.0;

/// Keeps room for the button at the start of the toolbar.
pub(super) fn space() -> SidebarToggle {
    let taken = LEAD + SIDE + GAP;
    SidebarToggle::new().past_lights(taken).edge(taken)
}

/// Builds the button for the top of a `SplitView`. `inset` is what the traffic lights take, and
/// `end` the sidebar's padding on the side of the page.
pub(super) fn button(state: &AppState, inset: f32, end: f32, motion: PaneMotion) -> El {
    let kit = &state.theme.kit;
    let pane = &state.sidebar;
    let open = pane.is_open();
    let label = if open { "Hide sidebar" } else { "Show sidebar" };
    let mut button = IconButton::new(&SIDEBAR)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Large)
        .label(label)
        .help(label);
    if let Some(chord) = state.commands.chord(ids::SIDEBAR_TOGGLE) {
        button = button.shortcut(chord.label());
    }
    let x = if open {
        pane.width() - end - SIDE
    } else {
        inset + LEAD
    };
    let button = button
        .build(kit)
        .expanded(open)
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::SIDEBAR_TOGGLE, tx);
        })
        .key("sidebar-toggle")
        .absolute(x, (toolbar_height(kit) - SIDE) / 2.0)
        .motion(motion.spring_for(kit, pane.width()));
    let button = if open { button } else { peeks(button, state) };
    if floats(pane) { button.raise() } else { button }
}

/// Shows the closed sidebar while the pointer rests on the button.
fn peeks(button: El, state: &AppState) -> El {
    if !state.sidebar.is_peeking() {
        return button
            .hover_delays(Duration::from_millis(80), Duration::ZERO)
            .on_hover_change(|s: &mut AppState, inside, tx: &mut Tx| {
                s.sidebar_ui.toggle_holds_peek = inside;
                if inside {
                    s.sidebar.peek();
                } else {
                    tx.live_only();
                }
            });
    }
    if !state.sidebar_ui.toggle_holds_peek {
        // The peek ends once the pointer leaves the pane, which lies under the button.
        return button.hover_passes_below();
    }
    button.on_hover_change(|s: &mut AppState, inside, tx: &mut Tx| {
        if inside {
            tx.live_only();
            return;
        }
        s.sidebar_ui.toggle_holds_peek = false;
        if !tx.is_hovered("sidebar-peek-hold") && !tx.is_hovered("sidebar-pane") {
            s.sidebar.end_peek();
        }
    })
}

/// Whether the pane still lies over the page, as it does from a peek until it next closes.
fn floats(pane: &PaneState) -> bool {
    let mut rested = *pane;
    rested.toggle();
    rested.toggle();
    rested != *pane
}

#[cfg(test)]
mod tests {
    use rune::Runtime;

    use crate::state::AppState;
    use crate::ui::tests_layout::mount_scene;

    /// Rests the pointer for half a second. Returns whether the sidebar peeked in every frame.
    fn rest(rt: &mut Runtime<AppState>, at: (f32, f32)) -> bool {
        rt.pointer_move(at.0, at.1);
        (0..30).fold(true, |peeked, _| {
            rt.frame(1.0 / 60.0);
            peeked && rt.state.sidebar.is_peeking()
        })
    }

    /// Catches a peek that closes under the pointer on its way to the button that keeps the
    /// sidebar open, one that stays after the pointer left, and a button that the open sidebar
    /// covers.
    #[test]
    fn a_peek_lasts_while_the_pointer_is_on_the_button_or_the_sidebar() {
        let page = (900.0, 400.0);
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |s| s.sidebar.toggle());
        let button = rt.find("sidebar-toggle").expect("button");
        rest(&mut rt, button);
        assert!(rt.state.sidebar.is_peeking(), "on the button");
        rest(&mut rt, page);
        assert!(!rt.state.sidebar.is_peeking(), "straight to the page");

        rest(&mut rt, button);
        for (place, at) in [("sidebar", (100.0, 300.0)), ("button again", button)] {
            assert!(rest(&mut rt, at), "{place}");
        }
        rt.click("sidebar-toggle");
        rest(&mut rt, page);
        assert!(rt.state.sidebar.is_open());
        rt.click("sidebar-toggle");
        assert!(!rt.state.sidebar.is_open());
    }

    /// Catches a peek that ends and opens again under the pointer, because the button still counts
    /// as what holds it from before the sidebar was docked.
    #[test]
    fn a_peek_from_the_edge_lasts_on_the_button_after_the_sidebar_was_docked_from_it() {
        let page = (900.0, 400.0);
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |s| s.sidebar.toggle());
        let button = rt.find("sidebar-toggle").expect("button");
        rest(&mut rt, button);
        rt.click("sidebar-toggle");
        assert!(rt.state.sidebar.is_open());
        rest(&mut rt, page);
        rt.update(|state, tx| {
            assert!(state.run_command("sidebar.toggle", tx));
        });
        rest(&mut rt, page);

        rest(&mut rt, (2.0, 400.0));
        assert!(rt.state.sidebar.is_peeking(), "from the edge");
        assert!(rest(&mut rt, (100.0, 300.0)), "on the sidebar");
        assert!(rest(&mut rt, button), "on the button");
    }
}
