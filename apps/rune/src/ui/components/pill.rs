//! The one pill: every status, label, count, tag, and code chip, and every pill to press.

use rune::{Color, Cursor, El, Icon, Tx, el, icon, row, text};

use super::brand::usine_mark_running_el;
use super::cards::with_raised_shadow;
use super::link_routing::open_external_url;
use crate::state::AppState;
use crate::theme::{
    UsineTheme, icons, ink_over, painted, parse_github_hex, tone_border, tone_fill,
};

/// Space between the parts of a pill.
pub const PILL_GAP: f32 = 6.0;
/// Fits a pill with a name from configuration in the inspector.
pub const INSPECTOR_PILL_MAX_W: f32 = 280.0;
const ICON_SIZE: f32 = 12.0;
const REMOVE_SIZE: f32 = 16.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PillSize {
    /// Counts next to an icon, and pills inside a row of small text.
    Compact,
    #[default]
    Default,
    /// Pills to press: filters, choices, and jumps.
    Control,
}

impl PillSize {
    pub const fn height(self) -> f32 {
        match self {
            Self::Compact => 18.0,
            Self::Default => 20.0,
            Self::Control => 26.0,
        }
    }

    /// Side padding: about half the height, so the text starts where the rounded end stops.
    const fn padding(self) -> f32 {
        match self {
            Self::Compact => 7.0,
            Self::Default => 9.0,
            Self::Control => 12.0,
        }
    }

    /// The width of a pill around `content`, for callers that place it before layout.
    pub fn width(self, content: f32) -> f32 {
        (2.0 * self.padding() + content + 1.0).ceil()
    }
}

#[derive(Clone, Copy)]
enum Fill {
    Tinted,
    Outline,
    Solid,
}

/// A pill keeps its text on one line and never gets narrower than it, unless [`Pill::max_w`]
/// lets the text end in an ellipsis.
pub struct Pill {
    label: String,
    size: PillSize,
    fill: Fill,
    code: bool,
    pressable: bool,
    tone: Option<Color>,
    ink: Option<Color>,
    /// The color of a GitHub label, as the hex digits that GitHub gives.
    github: Option<String>,
    max_w: Option<f32>,
    lead: Option<El>,
    trail: Option<El>,
    remove: Option<El>,
}

impl Pill {
    pub fn new(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            size: PillSize::Default,
            fill: Fill::Tinted,
            code: false,
            pressable: false,
            tone: None,
            ink: None,
            github: None,
            max_w: None,
            lead: None,
            trail: None,
            remove: None,
        }
    }

    /// An identifier, path, or expression: monospace, with square corners.
    pub fn code(label: impl Into<String>) -> Self {
        Self {
            code: true,
            ..Self::new(label)
        }
    }

    /// A choice, filter, or suggestion to press.
    pub fn choice(label: impl Into<String>, selected: bool, theme: &UsineTheme) -> Self {
        let pill = Self {
            size: PillSize::Control,
            pressable: true,
            ..Self::new(label)
        };
        if selected {
            pill.tone(theme.colors.accent)
        } else {
            pill.outline()
        }
    }

    pub fn tone(mut self, tone: Color) -> Self {
        self.tone = Some(tone);
        self
    }

    /// Colors the text alone, in a shade of `ink` that reads on the pill.
    pub fn ink(mut self, ink: Color) -> Self {
        self.ink = Some(ink);
        self
    }

    /// The colors of a GitHub label, or neutral when it has none.
    pub fn github(mut self, hex: Option<&str>) -> Self {
        self.github = hex.map(str::to_owned);
        self
    }

    pub fn outline(mut self) -> Self {
        self.fill = Fill::Outline;
        self
    }

    pub fn solid(mut self) -> Self {
        self.fill = Fill::Solid;
        self
    }

    pub fn compact(mut self) -> Self {
        self.size = PillSize::Compact;
        self
    }

    /// Highlights the pill under the pointer. The caller adds what pressing it does.
    pub fn pressable(mut self) -> Self {
        self.pressable = true;
        self
    }

    pub fn max_w(mut self, max_w: f32) -> Self {
        self.max_w = Some(max_w);
        self
    }

    pub fn icon(self, glyph: &'static Icon, color: Color) -> Self {
        self.lead(icon(glyph, ICON_SIZE).color(color).a11y_hidden())
    }

    pub fn lead(mut self, lead: El) -> Self {
        self.lead = Some(lead);
        self
    }

    pub fn trail(mut self, trail: El) -> Self {
        self.trail = Some(trail);
        self
    }

    /// Ends the pill with a button that removes it.
    pub fn removable(
        mut self,
        key: String,
        label: String,
        on_remove: impl Fn(&mut AppState) + 'static,
        theme: &UsineTheme,
    ) -> Self {
        self.remove = Some(
            row()
                .key(key)
                .role("button")
                .label(label)
                .size(REMOVE_SIZE, REMOVE_SIZE)
                .center()
                .shrink_by(0.0)
                .radius(999.0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(theme.colors.hover_strong)
                .on_press(on_remove)
                .child(
                    icon(&icons::CLOSE, 10.0)
                        .color(theme.colors.text_muted)
                        .a11y_hidden(),
                ),
        );
        self
    }

    pub fn build(self, theme: &UsineTheme) -> El {
        let c = &theme.colors;
        let github = self.github.as_deref();
        let github = github.and_then(|hex| Some((parse_github_hex(hex)?, theme.label_ink(hex))));
        // Opaque, so that the text reads the same on a pressed button or in a tinted box.
        let tint = |color| painted(color, c.panel);
        let (fill, border, hover, ink) = match (self.fill, github, self.tone) {
            (_, Some((raw, ink)), _) => (
                tint(raw.alpha(0.122)),
                Some(c.border_strong),
                tint(raw.alpha(0.22)),
                ink,
            ),
            (Fill::Outline, _, tone) => (
                Color::TRANSPARENT,
                Some(tone.map_or(c.border_input, tone_border)),
                c.hover_strong,
                theme.ink(tone.unwrap_or(c.text_secondary)),
            ),
            (Fill::Solid, _, tone) => {
                let tone = tone.unwrap_or(c.accent);
                (tone, None, tone, theme.ink_on(tone))
            }
            (Fill::Tinted, _, Some(tone)) => (
                tint(tone_fill(tone)),
                Some(tone_border(tone)),
                tint(tone.alpha(0.22)),
                theme.ink(tone),
            ),
            (Fill::Tinted, _, None) => (
                c.surface,
                Some(c.border_subtle),
                theme.lit_control(),
                theme.ink(c.text_secondary),
            ),
        };
        let ink = self.ink.map_or(ink, |ink| theme.ink(ink));
        let ink = if self.pressable {
            ink_over(ink, painted(hover, c.canvas))
        } else {
            ink
        };
        let font = if self.code {
            theme.mono_sm()
        } else if self.label.bytes().all(|b| b.is_ascii_digit()) {
            // A count keeps its width while it changes.
            theme.tabular_sm()
        } else {
            theme.kit.ty.small_medium
        };
        let padding = self.size.padding();
        let height = self.size.height();
        let mut label = text(self.label.clone()).font(font).color(ink);
        let mut pill = row()
            .h(height)
            .pl(padding)
            .pr(if self.remove.is_some() {
                (height - REMOVE_SIZE) / 2.0
            } else {
                padding
            })
            .gap(PILL_GAP)
            .center_y()
            .justify_center()
            .radius(if self.code {
                theme.kit.radius.xs
            } else {
                999.0
            })
            .fill(fill);
        if let Some(border) = border {
            pill = pill.border(1.0, border);
        }
        if let Some(max_w) = self.max_w {
            label = label.truncate();
            pill = pill.max_w(max_w).shrink();
            // No character is wider than its font size, so a short label needs no measuring.
            let room = max_w - 2.0 * padding;
            if self.label.chars().count() as f32 * font.size > room
                && rune::text::measure(&self.label, &[], font, None).0 > room
            {
                pill = pill.help(self.label);
            }
        } else {
            label = label.nowrap().shrink_by(0.0);
            pill = pill.shrink_by(0.0);
        }
        if self.pressable {
            pill = pill.hover_fill(hover);
        }
        pill.children(self.lead)
            .child(label)
            .children(self.trail)
            .children(self.remove)
    }
}

/// The dot of a state in a pill, or the animated mark while it runs.
pub fn state_mark(state: &str, theme: &UsineTheme) -> El {
    if state.eq_ignore_ascii_case("running") {
        usine_mark_running_el(ICON_SIZE, theme)
    } else {
        dot_mark(theme.colors.state_tone(state))
    }
}

pub fn dot_mark(color: Color) -> El {
    el().size(6.0, 6.0)
        .radius(999.0)
        .shrink_by(0.0)
        .fill(color)
        .a11y_hidden()
}

/// A pill that opens `href` in the browser.
pub fn external_pill(pill: Pill, href: String, theme: &UsineTheme) -> El {
    pill.trail(
        icon(&icons::EXTERNAL, 10.0)
            .color(theme.colors.text_faint)
            .a11y_hidden(),
    )
    .pressable()
    .build(theme)
    .role("button")
    .cursor(Cursor::Pointer)
    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &href, tx))
}

/// The pill that returns to the end of a live transcript, with the number of unread updates.
pub fn jump_pill(unread: usize, theme: &UsineTheme) -> El {
    let label = match unread {
        0 => "Jump to latest".to_owned(),
        1 => "1 new update".to_owned(),
        n => format!("{n} new updates"),
    };
    let ink = if unread > 0 {
        theme.colors.accent
    } else {
        theme.colors.text_secondary
    };
    Pill::choice(label, unread > 0, theme)
        .icon(&icons::ARROW_DOWN, ink)
        .build(theme)
}

/// Raises a pill that floats over the page on an opaque backing.
pub fn floating_pill(pill: El, theme: &UsineTheme) -> El {
    with_raised_shadow(
        theme,
        row().radius(999.0).fill(theme.colors.panel).child(pill),
    )
}

#[cfg(test)]
mod tests {
    use rune::{Cx, Env, Runtime};

    use super::*;

    /// Catches a label name wider than its board lane that is cut off with no ellipsis.
    #[test]
    fn long_label_ends_in_an_ellipsis_inside_its_lane() {
        fn view(_: &(), _: &mut Cx<()>) -> El {
            let theme = UsineTheme::mocha();
            let label = "needs-a-second-review-from-the-platform-team-lead";
            let lane = row().w(180.0).flex_wrap();
            row().child(lane.child(Pill::new(label).max_w(240.0).build(&theme).key("label")))
        }
        let mut rt = Runtime::new((), view, (400.0, 200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let label = rt.presented("label").expect("label").0;
        assert!(label[2] <= 180.0, "{label:?}");
        assert_eq!(label[3], PillSize::Default.height());
    }
}
