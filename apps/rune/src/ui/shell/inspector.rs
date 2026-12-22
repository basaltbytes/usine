//! The inspector: a pane on the right of a page for the properties of what the page shows.

use rune::{
    Chord, ChordKey, ChordMod, Color, Cursor, Curve, Drag, Easing, El, KeyEvent, Phase, ScrollSpec,
    Spring, Transition, Tx, col, el, row, text,
};
use rune_kit::shell::PaneState;
use rune_kit::{ControlSize, Grip, IconButton, IconButtonVariant, ScrollBar};

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::with_shortcut_help;
use crate::ui::palette::page;

const WIDTH: f32 = 320.0;
const MIN_WIDTH: f32 = 260.0;
const MAX_WIDTH: f32 = 420.0;
/// The page keeps this much before the inspector narrows, and gives way once the inspector is at
/// `SQUEEZED_WIDTH`.
const PAGE_MIN_WIDTH: f32 = 464.0;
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
    /// The width that the page and the pane share. Unbounded until the first layout.
    available: f32,
    grip: Grip<DragStart>,
}

/// The pane when a drag on its edge started.
#[derive(Clone, Copy, Debug)]
struct DragStart {
    pane: PaneState,
    width: f32,
}

impl Default for Inspector {
    fn default() -> Self {
        Self {
            pane: PaneState::new(WIDTH).range(MIN_WIDTH, MAX_WIDTH),
            available: f32::INFINITY,
            grip: Grip::Idle,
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

    /// The width on screen, which is less than the pane's own width in a narrow window.
    fn width(&self) -> f32 {
        self.pane.width().min(self.room())
    }

    /// The most the pane can take beside the page.
    fn room(&self) -> f32 {
        (self.available - PAGE_MIN_WIDTH).max(SQUEEZED_WIDTH)
    }

    fn page_min_width(&self) -> f32 {
        (self.available - SQUEEZED_WIDTH).clamp(0.0, PAGE_MIN_WIDTH)
    }

    /// The width of the page beside the pane.
    pub(crate) fn page_width(&self) -> f32 {
        self.available - if self.is_open() { self.width() } else { 0.0 }
    }

    fn range(&self) -> (f32, f32) {
        (
            self.pane.min_width().min(self.room()),
            self.pane.max_width().min(self.room()),
        )
    }

    /// Fits the pane beside the page in `available` points. Returns whether that width changed.
    fn fit(&mut self, available: f32) -> bool {
        let changed = self.available != available;
        self.available = available;
        changed
    }

    /// Returns whether the edge moved. A width that the window already limits stays as it was.
    fn set_width(&mut self, width: f32) -> bool {
        let before = self.width();
        let (min, max) = self.range();
        let width = width.clamp(min, max);
        if width != before {
            self.pane.set_width(width);
        }
        self.width() != before
    }

    fn drag(&mut self, drag: &Drag, tx: &mut Tx) {
        match drag.phase {
            Phase::Down => {
                let start = DragStart {
                    pane: self.pane,
                    width: self.width(),
                };
                self.grip.press(start, Some(drag.window_point()));
            }
            Phase::Move => {
                let start = self.grip.moved(drag.window_point()).copied();
                if start.is_some_and(|start| self.drag_to(start.width - drag.dx)) {
                    tx.instant();
                } else {
                    tx.live_only();
                }
            }
            Phase::Up => {
                if let Some(start) = self.grip.release()
                    && drag.cancelled()
                {
                    self.pane = start.pane;
                }
            }
        }
    }

    /// Closes the pane below half its minimum width, as the sidebar does.
    fn drag_to(&mut self, width: f32) -> bool {
        let was_open = self.is_open();
        self.pane.set_open(width >= self.pane.min_width() * 0.5);
        let resized = self.is_open() && self.set_width(width);
        resized || self.is_open() != was_open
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
    let button = IconButton::new(&icons::INSPECTOR)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .pressed(open)
        .label(label)
        .help(label)
        .on_press(toggle)
        .build(&theme.kit)
        .key("inspector-toggle");
    with_shortcut_help(button, TOGGLE)
}

/// Lays out `page` with `content` in the inspector on its right.
pub(crate) fn beside(state: &AppState, page: El, content: El, theme: &UsineTheme) -> El {
    let inspector = &state.inspector;
    let pane = &inspector.pane;
    let open = pane.is_open();
    let spring = Spring::new(0.28, 0.0);
    let fade = if open {
        Curve::tween(spring.duration * 0.5, Easing::EASE_OUT)
    } else {
        Curve::tween(spring.duration * 0.35, Easing::EASE_IN)
    };

    let body = col()
        .key("inspector-content")
        .fill(theme.colors.panel)
        .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle)
        .border_layout()
        // Rune takes focus and keys away from what is fully transparent.
        .opacity(if open { 1.0 } else { 0.0 })
        .opacity_motion(fade)
        .child(content);
    let body = if open {
        body.pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
    } else {
        // Keep the width while the pane closes over it, so its text does not wrap again.
        body.pin(Some(0.0), Some(0.0), None, Some(0.0))
            .w(inspector.width())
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
    if open {
        slot = slot.child(
            el().key("inspector-open")
                .size(0.0, 0.0)
                .a11y_hidden()
                .transition(Transition::none())
                .focus_return("inspector-toggle"),
        );
    } else {
        slot = slot.a11y_hidden();
    }
    if open || inspector.grip.is_held() {
        slot = slot.child(grip(inspector));
    }

    let frame = row()
        .key("page-with-inspector")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .on_layout_tx(|s: &mut AppState, [_, _, width, _], tx| {
            if !s.inspector.fit(width) {
                tx.live_only();
            }
        })
        .child(
            page.h_full()
                .grow(1.0)
                .min_w(inspector.page_min_width())
                .motion(spring),
        )
        .child(slot);
    if !inspector.grip.is_held() {
        return frame;
    }
    // A drag can lose its release, for example to a dialog. The pane then stays where it is.
    frame
        .on_window_focus(|s: &mut AppState, focused, tx| {
            if focused || s.inspector.grip.lose().is_none() {
                tx.live_only();
            }
        })
        .on_pointer_move_local(|s: &mut AppState, pointer, tx| {
            let at = [pointer.window_x, pointer.window_y];
            if s.inspector.grip.pointer(at).is_none() {
                tx.live_only();
            }
        })
}

fn grip(inspector: &Inspector) -> El {
    let (min, max) = inspector.range();
    el().key("inspector-grip")
        .role("separator")
        .label("Resize inspector")
        .range_value(f64::from(inspector.width()), f64::from(min), f64::from(max))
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
        .on_step(|s: &mut AppState, steps, tx| {
            let width = s.inspector.width() + steps as f32 * STEP;
            if !s.inspector.set_width(width) {
                tx.live_only();
            }
        })
        .on_set_value(|s: &mut AppState, value, tx| {
            if !s.inspector.set_width(value as f32) {
                tx.live_only();
            }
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
    let footer = footer.map(|footer| footer_bar("inspector-footer", footer.px(16.0), theme));
    col().w_full().h_full().child(list).children(footer)
}

/// Holds `content` at the foot of a pane, under a hairline.
pub(crate) fn footer_bar(key: &str, content: El, theme: &UsineTheme) -> El {
    row()
        .key(key)
        .w_full()
        .shrink_by(0.0)
        .justify_center()
        .py(12.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(content)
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
