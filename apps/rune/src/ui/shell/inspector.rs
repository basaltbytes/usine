//! The inspector: a pane on the right of a page for the properties of what the page shows.
//!
//! It sits below the toolbar, beside the page. `SplitView::inspector` would put it beside the
//! toolbar, because the toolbar is part of the main pane here.

use rune::{
    Chord, ChordKey, ChordMod, Color, Cursor, Drag, El, KeyEvent, Phase, ScrollSpec, Spring,
    Transition, Tx, col, el, row, text,
};
use rune_kit::shell::PaneState;
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar};

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::palette::page;

const WIDTH: f32 = 320.0;
const MIN_WIDTH: f32 = 260.0;
const MAX_WIDTH: f32 = 420.0;
/// The page keeps this much before the inspector narrows, and the inspector never goes below
/// `SQUEEZED_WIDTH`. Together they fit beside the widest sidebar in the smallest window.
const PAGE_MIN_WIDTH: f32 = 444.0;
const SQUEEZED_WIDTH: f32 = 176.0;
const GRIP: f32 = 6.0;
const STEP: f32 = 8.0;

const TOGGLE: Chord = Chord::new(ChordKey::Char('i'))
    .with(ChordMod::Alt)
    .with(ChordMod::Primary);

/// The inspector's width and whether it shows. Every page with an inspector shares it.
#[derive(Clone, Copy, Debug)]
pub struct Inspector {
    pane: PaneState,
    /// The pane as it was when a drag on its edge started.
    dragged_from: Option<PaneState>,
}

impl Default for Inspector {
    fn default() -> Self {
        Self {
            pane: PaneState::new(WIDTH).range(MIN_WIDTH, MAX_WIDTH),
            dragged_from: None,
        }
    }
}

impl Inspector {
    pub fn is_open(&self) -> bool {
        self.pane.is_open()
    }

    pub fn toggle(&mut self) {
        self.pane.toggle();
    }

    pub fn open(&mut self) {
        self.pane.set_open(true);
    }

    fn drag(&mut self, drag: &Drag, tx: &mut Tx) {
        match drag.phase {
            Phase::Down => self.dragged_from = Some(self.pane),
            Phase::Move => {
                let Some(start) = self.dragged_from else {
                    return tx.live_only();
                };
                let before = self.pane;
                self.pane.drag_to(start.width() - drag.dx);
                if self.pane == before {
                    tx.live_only();
                } else {
                    tx.instant();
                }
            }
            Phase::Up => {
                if let Some(start) = self.dragged_from.take()
                    && drag.cancelled()
                {
                    self.pane = start;
                }
            }
        }
    }
}

fn has_inspector(route: &Route) -> bool {
    matches!(
        route,
        Route::AgentDetail { .. } | Route::WorkerDetail { .. }
    )
}

pub(super) fn handle_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let toggles = has_inspector(&state.route) && TOGGLE.matches_tx(ev, tx);
    if toggles {
        state.inspector.toggle();
    }
    toggles
}

/// The button that shows or hides the inspector.
pub(crate) fn toggle_button(state: &AppState, theme: &UsineTheme) -> El {
    let open = state.inspector.is_open();
    let label = if open {
        "Hide inspector"
    } else {
        "Show inspector"
    };
    let toggle = page::action(label, |s: &mut AppState| s.inspector.toggle());
    IconButton::new(&icons::INSPECTOR)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .pressed(open)
        .label(label)
        .help(label)
        .shortcut("⌥⌘I")
        .on_press(toggle)
        .build(&theme.kit)
        .key("inspector-toggle")
}

/// Lays out `page` with `content` in the inspector on its right.
pub(crate) fn beside(state: &AppState, page: El, content: El, theme: &UsineTheme) -> El {
    let pane = &state.inspector.pane;
    let open = pane.is_open();
    let spring = Spring::new(0.28, 0.0);

    let body = col()
        .key("inspector-content")
        .fill(theme.colors.panel)
        .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle)
        .border_layout()
        .child(content);
    let body = if open {
        body.pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
    } else {
        // Keep the width while the pane closes over it, so its text does not wrap again.
        body.pin(Some(0.0), Some(0.0), None, Some(0.0))
            .w(pane.width())
    };

    let mut slot = el()
        .key("inspector")
        .role("region")
        .label("Inspector")
        .w(pane.shown_width())
        .min_w(if open { SQUEEZED_WIDTH } else { 0.0 })
        .shrink()
        .h_full()
        .clip_soft(0.0)
        .motion(spring)
        .child(body);
    if !open {
        slot = slot.a11y_hidden();
    }
    if open || state.inspector.dragged_from.is_some() {
        slot = slot.child(grip(pane));
    }

    row()
        .key("page-with-inspector")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(page.h_full().grow(1.0).min_w(PAGE_MIN_WIDTH).motion(spring))
        .child(slot)
}

fn grip(pane: &PaneState) -> El {
    el().key("inspector-grip")
        .role("separator")
        .label("Resize inspector")
        .range_value(
            f64::from(pane.width()),
            f64::from(pane.min_width()),
            f64::from(pane.max_width()),
        )
        .range_step(f64::from(STEP))
        .pin(Some(0.0), Some(0.0), None, Some(0.0))
        .w(GRIP)
        .fill(Color::TRANSPARENT)
        .cursor(Cursor::ResizeColumn)
        // Nothing is drawn, so nothing is lost when it leaves with the closing pane.
        .opacity(0.02)
        .focusable(false)
        .transition(Transition::none())
        .on_drag(|s: &mut AppState, drag: &mut Drag, tx: &mut Tx| s.inspector.drag(drag, tx))
        .on_double_press(|s: &mut AppState| s.inspector.pane.reset_width())
        .on_step(|s: &mut AppState, steps, _| {
            let pane = &mut s.inspector.pane;
            pane.set_width(pane.width() + steps as f32 * STEP);
        })
        .on_set_value(|s: &mut AppState, value, _| {
            s.inspector.pane.set_width(value as f32);
        })
}

/// Stacks sections separated by hairlines above an optional footer that stays in view.
pub(crate) fn sections(key: &str, sections: Vec<El>, footer: Option<El>, theme: &UsineTheme) -> El {
    let divided = sections.into_iter().enumerate().map(|(i, section)| {
        if i == 0 {
            section
        } else {
            section.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        }
    });
    let list = col()
        .key(key)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(col().w_full().pt(4.0).pb(24.0).children(divided))
        .scroll_bar_styled(theme.scroll_bar());
    let footer = footer.map(|footer| {
        col()
            .key("inspector-footer")
            .w_full()
            .shrink_by(0.0)
            .px(16.0)
            .py(12.0)
            .gap(8.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(footer)
    });
    col().w_full().h_full().child(list).children(footer)
}

/// One titled group of properties.
pub(crate) fn section(title: &str, action: Option<El>, body: El, theme: &UsineTheme) -> El {
    untitled_section(
        col()
            .w_full()
            .gap(10.0)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(
                        text(title.to_owned())
                            .role("heading")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_muted)
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0),
                    )
                    .children(action),
            )
            .child(body),
    )
}

pub(crate) fn untitled_section(body: El) -> El {
    col().w_full().px(16.0).py(14.0).child(body)
}
