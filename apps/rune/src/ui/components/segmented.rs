use std::rc::Rc;

use rune::{Color, Cursor, El, Shadow, Tx, row, text};
use rune_kit::SegmentedMetrics;
use rune_kit::headless::{Segmented, SegmentedItem};

use crate::state::AppState;
use crate::theme::UsineTheme;

type Pick<T> = Rc<dyn Fn(&mut AppState, T, &mut Tx)>;

struct Segment<T> {
    value: T,
    label: String,
    mark: Option<El>,
}

/// The app's control for a choice between a few values that are all in view. The segments wrap to
/// more rows where they don't fit in one.
///
/// Rune Kit's own `SegmentedControl` cuts its labels short instead of wrapping them.
pub struct SegmentedControl<T> {
    key: String,
    name: String,
    segments: Vec<Segment<T>>,
    selected: Option<usize>,
    fills: bool,
    tabs: bool,
    disabled: bool,
    pick: Option<Pick<T>>,
}

impl<T: Clone + 'static> SegmentedControl<T> {
    /// `name` is what a screen reader calls the choice. Each option is a value and its label.
    /// Segment `i` has the key `segment{i}` under `key`.
    pub fn new<S, L: Into<String>>(
        key: impl Into<String>,
        name: impl Into<String>,
        options: impl IntoIterator<Item = (T, L)>,
        selected: S,
    ) -> Self
    where
        T: PartialEq<S>,
    {
        let segments = options.into_iter().map(|(value, label)| Segment {
            value,
            label: label.into(),
            mark: None,
        });
        let segments: Vec<_> = segments.collect();
        Self {
            key: key.into(),
            name: name.into(),
            selected: segments
                .iter()
                .position(|segment| segment.value == selected),
            segments,
            fills: false,
            tabs: false,
            disabled: false,
            pick: None,
        }
    }

    /// Makes the control as wide as its parent.
    pub fn fill(mut self) -> Self {
        self.fills = true;
        self
    }

    /// Makes the segments the tabs of the panel below them.
    pub fn as_tabs(mut self) -> Self {
        self.tabs = true;
        self
    }

    /// Puts a mark before the label of each value that has one.
    pub fn marks(mut self, of: impl Fn(&T) -> Option<El>) -> Self {
        for segment in &mut self.segments {
            segment.mark = of(&segment.value);
        }
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    pub fn on_pick(mut self, f: impl Fn(&mut AppState, T, &mut Tx) + 'static) -> Self {
        self.pick = Some(Rc::new(f));
        self
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "every other segmented control in the app is this component"
    )]
    pub fn build(self, theme: &UsineTheme) -> El {
        let kit = &theme.kit;
        let SegmentedMetrics { height, radius, .. } = SegmentedMetrics::kit(kit);
        let mut items = Vec::with_capacity(self.segments.len());
        for (index, segment) in self.segments.into_iter().enumerate() {
            let on = self.selected == Some(index);
            let lights = !on && !self.disabled && self.pick.is_some();
            let key = format!("segment{index}");
            let visual = segment_el(&segment.label, segment.mark, on, lights, theme)
                .key(key.clone())
                .h(height)
                .radius(radius);
            let visual = kit.focus_ring(visual, 2.0, -2.0);
            let mut item = SegmentedItem::new(key, segment.label)
                .visual(kit.disabled_dim(visual, self.disabled));
            if let Some(pick) = &self.pick {
                let (pick, value) = (pick.clone(), segment.value);
                item = item.on_select_tx(move |s, tx| pick(s, value.clone(), tx));
            }
            items.push(item);
        }

        let group = row()
            .key(self.key)
            .flex_wrap()
            .radius(radius)
            .fill(kit.c.layer_01)
            .box_shadow(hairline(kit.c.border_base));
        let group = if self.fills {
            group.w_full()
        } else {
            group.shrink()
        };
        let mut control = Segmented::new("")
            .label(self.name)
            .selected_opt(self.selected)
            .disabled(self.disabled)
            .container(group)
            .items(items);
        if self.tabs {
            control = control.as_tabs();
        }
        let control = control.build();
        if self.fills {
            control
        } else {
            // A column would stretch the group.
            row().shrink().child(control)
        }
    }
}

/// `lights` is whether the pointer shows that a click picks the segment.
fn segment_el(label: &str, mark: Option<El>, on: bool, lights: bool, theme: &UsineTheme) -> El {
    let colors = &theme.kit.c;
    let ink = if on {
        colors.text_base
    } else {
        colors.text_muted
    };
    let mut label = text(label.to_owned())
        .key("label")
        .font(theme.kit.ty.ui_compact)
        .color(ink)
        .nowrap()
        .a11y_hidden();
    if lights {
        label = label.group_color(colors.text_base);
    }
    let segment = row()
        .grow(1.0)
        .px(8.0)
        .gap(6.0)
        .center()
        .children(mark.map(El::a11y_hidden))
        .child(label);
    if on {
        segment
            .fill(colors.bg_base)
            .box_shadow(hairline(colors.border_strong))
    } else if lights {
        theme.kit.interactive(segment).cursor(Cursor::Pointer)
    } else {
        segment
    }
}

fn hairline(color: Color) -> Shadow {
    Shadow {
        spread: 0.5,
        color,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use rune::{Cx, El, Env, Key, Runtime, col};

    use super::SegmentedControl;
    use crate::state::AppState;

    fn letters(state: &AppState, _: &mut Cx<AppState>) -> El {
        let letters = |key, disabled| {
            let options = ["a", "b", "c"].map(|letter| (letter, letter.to_uppercase()));
            SegmentedControl::new(key, "Letter", options, state.palette_query.text.as_str())
                .disabled(disabled)
                .on_pick(|s, letter, _| s.palette_query.text = letter.to_owned())
                .build(&state.theme)
        };
        col()
            .child(letters("letters", false))
            .child(letters("locked", true))
    }

    /// Catches a control that the keyboard can't use, that picks another value than the one with the
    /// focus, or that takes a press while it is disabled.
    #[test]
    fn the_keyboard_picks_the_segment_with_the_focus() {
        let state = AppState::new("/tmp/usine-test".into(), None);
        let mut rt = Runtime::new(state, letters, (400.0, 200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.key(Key::Tab.into());
        for (key, picked) in [(Key::Right, "b"), (Key::End, "c"), (Key::Home, "a")] {
            rt.key(key.into());
            rt.key(Key::Enter.into());
            rt.frame(0.1);
            assert_eq!(rt.state.palette_query.text, picked);
        }
        rt.try_click("locked/segment1").ok();
        assert_eq!(rt.state.palette_query.text, "a");
    }
}
