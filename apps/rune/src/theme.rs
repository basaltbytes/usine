//! Semantic design tokens, `rune_kit::Kit` configuration, and theme presets for `usine-rune`.
//!
//! Views, shared components, scripts, and plugins bind strictly to semantic surface, ink,
//! status, border, layout, and typography tokens on [`UsineTheme`] so themes can be swapped
//! cleanly without coupling UI code to a single palette.

pub mod icons;

mod overlay;
mod palettes;
mod typography;

pub use overlay::{ThemedOverlay, raised_shadow, top_dialog};
pub use palettes::ThemePreset;
pub(crate) use palettes::{default_preset, first_party};

use rune::color::{over, srgb_decode};
use rune::{Color, Shadow, TextStyle};
use rune_kit::{
    ButtonMetrics, CheckboxColors, DialogMetrics, Kit, PaletteFocus, PaletteSeed, ScrollBarStyle,
    StateColors, SwitchLook, SwitchMetrics, TextAreaMetrics, legible, legible_on_all,
};
use usine_rune_core::flow::label_text_color_rgb;

use crate::slots::Tone;

pub const RADIUS_XXS: f32 = 2.0;
/// What WCAG 2.2 asks of text.
pub(crate) const TEXT_CONTRAST: f32 = 4.5;
/// What WCAG 2.2 asks of icons and large text.
pub(crate) const MARK_CONTRAST: f32 = 3.0;

/// The fill of a pill or mark in a status color.
pub fn tone_fill(color: Color) -> Color {
    color.alpha(0.14)
}

pub fn tone_border(color: Color) -> Color {
    color.alpha(0.34)
}

/// Semantic color tokens driving every surface, ink level, status tone, border, and chart series.
#[derive(Clone, Copy, Debug, PartialEq, Hash)]
pub struct UsineColors {
    // Surface elevation tiers (deepest inset -> canvas -> raised controls).
    pub sunken: Color,
    pub panel: Color,
    pub canvas: Color,
    pub surface: Color,
    pub surface_hover: Color,
    pub surface_active: Color,

    // Text and icon hierarchy.
    pub text: Color,
    pub text_secondary: Color,
    pub text_muted: Color,
    /// For placeholders, disabled text, separators, and icons. It is too weak for text that the
    /// operator reads: see [`UsineTheme::detail_ink`].
    pub text_faint: Color,
    /// High-contrast ink rendered on top of `accent` fills (buttons, pills, badges).
    pub ink_on_accent: Color,

    // Accents and semantic status tones.
    pub accent: Color,
    pub info: Color,
    pub run_active: Color,
    pub run_waiting: Color,
    pub needs_you: Color,
    pub run_failed: Color,
    pub run_succeeded: Color,
    pub run_canceled: Color,
    pub warning: Color,

    // Theme-aware structural borders, hover overlays, scrims, and elevation shadows.
    pub border_subtle: Color,
    pub border_input: Color,
    pub border_strong: Color,
    pub border_overlay: Color,
    pub hover_subtle: Color,
    pub hover_strong: Color,
    pub overlay_scrim: Color,
    pub shadow: Color,

    // Specialized semantic fills.
    pub note_fill: Color,
    /// The tile behind a logo that is hard to see on the page.
    pub brand_tile_bg: Color,
    /// Six-color categorical palette for multi-series charts and sparklines.
    pub chart_series: [Color; 6],
}

impl UsineColors {
    #[cfg(test)]
    pub(crate) fn mocha() -> Self {
        *default_preset().colors()
    }

    pub(crate) fn is_dark(&self) -> bool {
        self.text.luminance() > self.canvas.luminance()
    }

    /// The pages, under a row that the pointer is on. A page is farther from any ink without it.
    fn pages(&self) -> [Color; 3] {
        let hovered = |page| painted(self.hover_subtle, page);
        [hovered(self.canvas), hovered(self.panel), self.sunken]
    }

    /// The fill of a control under the pointer.
    fn lit_control(&self) -> Color {
        painted(self.hover_subtle, self.surface)
    }

    /// The same colors with text that reads where the app draws it, in the nearest shades of the
    /// palette's own: `text_secondary` also on controls, `text_muted` on pages.
    fn with_readable_text(self) -> Self {
        let on = |grounds: &[Color], ink| legible_on_all(ink, grounds, TEXT_CONTRAST);
        Self {
            text_secondary: on(&[self.surface], self.text_secondary),
            text_muted: on(&self.pages(), self.text_muted),
            ..self
        }
    }

    /// See [`UsineTheme::ink`].
    fn ink(&self, color: Color) -> Color {
        let [canvas, panel, sunken] = self.pages().map(|page| painted(tone_fill(color), page));
        // The other grounds are farther from any ink than these.
        let grounds = [self.surface, canvas, panel, sunken];
        legible_on_all(color, &grounds, TEXT_CONTRAST)
    }

    /// See [`UsineTheme::control_ink`].
    fn control_ink(&self, color: Color) -> Color {
        ink_over(self.ink(color), self.lit_control())
    }

    /// Maps a Run, Attempt, Project, Loop, or GitHub item state key to its semantic tone.
    pub fn state_tone(&self, state: &str) -> Color {
        match state {
            "Succeeded" | "clear" | "live" | "ready" | "open" | "issue-open" | "pr-open"
            | "pr-merged" | "MERGED" | "merged" => self.run_succeeded,
            "Running" | "Pending" | "Queued" | "active" | "Working" => self.run_active,
            "AwaitingCi" | "Waiting" | "needs-you" | "needs_you" => self.run_waiting,
            "HandedOff" => self.text_muted,
            "Failed" | "Error" | "error" | "conflicting" => self.run_failed,
            "Canceled" | "Cancelled" | "paused" | "closed" | "CLOSED" | "issue-closed"
            | "pr-closed" | "Stopped" => self.run_canceled,
            _ => self.text_muted,
        }
    }

    /// The color of a status bar item or a notice that says `tone`.
    pub fn tone(&self, tone: Tone) -> Color {
        match tone {
            Tone::Neutral => self.text_muted,
            Tone::Good => self.run_succeeded,
            Tone::Waiting => self.run_waiting,
            Tone::Attention => self.needs_you,
            Tone::Bad => self.run_failed,
        }
    }

    /// Maps a GitHub issue/PR state key to its semantic tone.
    pub fn item_state_tone(&self, state: &str) -> Color {
        match state {
            "issue-open" | "pr-open" | "open" => self.run_succeeded,
            "issue-closed" | "pr-merged" | "merged" | "MERGED" => self.accent,
            "pr-closed" => self.run_failed,
            _ => self.text_muted,
        }
    }
}

/// Shared layout geometry tokens used across pages, cards, readers, and dialogs.
#[derive(Clone, Copy, Debug)]
pub struct ThemeLayout {
    pub page_pad_x: f32,
    pub page_pad_y: f32,
    pub page_gap: f32,
    pub card_pad: f32,
    pub card_gap: f32,
    pub reader_max_w: f32,
    /// Width of a conversation's message column and composer, side padding included.
    pub conversation_max_w: f32,
    pub document_max_w: f32,
    pub gate_card_w: f32,
    pub modal_md_w: f32,
}

impl Default for ThemeLayout {
    fn default() -> Self {
        Self {
            page_pad_x: 24.0,
            page_pad_y: 20.0,
            page_gap: 20.0,
            card_pad: 16.0,
            card_gap: 12.0,
            reader_max_w: 860.0,
            conversation_max_w: 760.0,
            document_max_w: 760.0,
            gate_card_w: 520.0,
            modal_md_w: 520.0,
        }
    }
}

/// How the label of a form field looks.
#[derive(Clone, Copy, Debug)]
pub struct FieldLabel {
    pub font: TextStyle,
    pub color: Color,
}

/// Complete Usine theme bundling `rune_kit::Kit`, semantic [`UsineColors`], and [`ThemeLayout`].
#[derive(Clone, Debug)]
pub struct UsineTheme {
    pub kit: Kit,
    pub colors: UsineColors,
    /// The ink of a detail on a page, such as a time, a count, or a slot number: the weakest shade
    /// of `text_faint` that reads.
    pub detail_ink: Color,
    pub field_label: FieldLabel,
    pub layout: ThemeLayout,
}

impl UsineTheme {
    pub fn new(preset: &ThemePreset) -> Self {
        let colors = preset.colors().with_readable_text();
        let detail_ink = legible_on_all(colors.text_faint, &colors.pages(), TEXT_CONTRAST);
        let dark = colors.is_dark();
        let mut kit = Kit::from_palette_focus(
            PaletteSeed {
                bg: colors.canvas,
                fg: colors.text,
                accent: colors.accent,
            },
            PaletteFocus::Custom(colors.accent),
        );

        let make_state = |tone: Color| StateColors {
            bg: tone.alpha(if dark { 0.13 } else { 0.12 }),
            // Also the label of a button.
            fg: colors.control_ink(tone),
            border: tone.alpha(if dark { 0.34 } else { 0.38 }),
            icon: tone,
        };

        kit.dark = dark;
        kit.c.page = colors.panel;
        kit.c.bg_deep = colors.panel;
        kit.c.bg_base = colors.canvas;
        kit.c.layer_01 = colors.panel;
        kit.c.layer_02 = colors.surface;
        kit.c.layer_03 = colors.surface_hover;
        kit.c.layer_04 = colors.surface_active;
        kit.c.bg_button_neutral = colors.surface;
        kit.c.bg_contrast = colors.accent;
        kit.c.bg_icon_button_contrast = colors.accent;
        kit.c.bg_accent = colors.accent;
        kit.c.bg_inverse = colors.text;
        kit.c.submit_fg = colors.ink_on_accent;
        kit.c.submit_icon = colors.ink_on_accent;
        kit.c.submit_highlight = if dark {
            Color::WHITE.alpha(0.18)
        } else {
            colors.ink_on_accent.alpha(0.18)
        };
        kit.c.submit_hover = colors.ink_on_accent.alpha(0.12);

        kit.c.text_base = colors.text;
        kit.c.text_strong = colors.text;
        kit.c.std_text = colors.text;
        let muted_ink = colors.ink(colors.text_muted);
        kit.c.text_muted = muted_ink;
        kit.c.text_weak = muted_ink;
        kit.c.text_faint = colors.text_faint;
        kit.c.text_contrast = colors.ink_on_accent;
        kit.c.text_inverse = colors.ink_on_accent;
        kit.c.text_invert_strong = colors.ink_on_accent;
        kit.c.text_accent = colors.accent;

        kit.c.icon_base = colors.text;
        kit.c.icon_muted = colors.text_muted;
        kit.c.icon_faint = colors.text_faint;
        kit.c.icon_weaker = colors.text_faint;
        kit.c.icon_contrast = colors.ink_on_accent;
        kit.c.icon_inverse = colors.ink_on_accent;
        kit.c.icon_accent = colors.accent;

        kit.c.border_muted = colors.border_subtle;
        kit.c.border_base = colors.border_subtle;
        kit.c.border_weak = colors.border_subtle;
        kit.c.border_disabled = colors.border_subtle;
        kit.c.border_strong = colors.border_strong;
        kit.c.border_focus = colors.accent;
        kit.c.border_active = colors.accent;
        kit.c.std_border = colors.border_subtle;
        kit.c.knob = colors.text;
        kit.c.knob_on = colors.ink_on_accent;

        kit.c.hover = colors.hover_subtle;
        kit.c.pressed = colors.hover_strong;
        kit.c.surface_hover = colors.hover_subtle;
        kit.c.surface_base = colors.surface;
        kit.c.surface_disabled = colors.surface;
        kit.c.surface_weak = colors.panel;
        kit.c.surface_raised = colors.surface;
        kit.c.surface_raised_base = colors.surface;
        kit.c.surface_raised_hover = colors.surface_hover;
        kit.c.scrim = colors.overlay_scrim;
        kit.elevation.overlay = raised_shadow(colors.shadow, dark).into();
        // Without its own elevation, a field takes that of a button, whose drop shadow hides the
        // bottom edge of a field that has the color of its page.
        kit.elevation = std::mem::take(&mut kit.elevation).with_input([Shadow {
            spread: 1.0,
            inset: true,
            ..Shadow::default()
        }]);

        kit.c.success = make_state(colors.run_succeeded);
        kit.c.warning = make_state(colors.warning);
        kit.c.danger = make_state(colors.run_failed);
        kit.c.info = make_state(colors.info);

        kit.roles.link = Some(colors.ink(colors.accent));
        kit.roles.meta = Some(colors.text_muted);
        kit.roles.code = Some(colors.text_secondary);
        kit.roles.added = Some(colors.run_succeeded);
        kit.roles.removed = Some(colors.run_failed);
        kit.roles.error = Some(colors.ink(colors.run_failed));

        kit.radius.xs = 4.0;
        kit.radius.sm = 6.0;
        kit.radius.md = 8.0;
        kit.radius.lg = 12.0;
        kit.radius.xl = 16.0;

        kit.ty.ui = TextStyle::new(13.0, 400.0).lh(20.0);
        kit.ty.ui_medium = TextStyle::new(13.0, 500.0).lh(20.0);
        kit.ty.ui_compact = TextStyle::new(13.0, 400.0).lh(16.0);
        kit.ty.small = TextStyle::new(12.0, 400.0).lh(16.0);
        kit.ty.small_medium = TextStyle::new(12.0, 500.0).lh(16.0);
        kit.ty.body = TextStyle::new(14.0, 400.0).lh(20.0);
        kit.ty.body_medium = TextStyle::new(14.0, 500.0).lh(20.0);
        kit.ty.mono = TextStyle::new(12.0, 400.0).mono().lh(16.0);

        kit.ty.text_xsmall_medium = kit.ty.small_medium;
        kit.ty.text_small_medium = kit.ty.ui_medium;
        kit.metrics.text_area = Some(TextAreaMetrics {
            style: kit.ty.ui,
            ..TextAreaMetrics::kit(&kit)
        });
        let mut switches = SwitchMetrics::NS_SWITCH;
        // The size that a switch has unless it asks for another one.
        switches.mini = SwitchMetrics {
            track_width: 36.0,
            track_height: 20.0,
            knob_width: 16.0,
            knob_height: 16.0,
            inset: 2.0,
        };
        kit.metrics.switch = Some(switches);
        kit.metrics.switch_look = Some(SwitchLook::flat(&kit));
        kit.metrics.checkbox = Some(CheckboxColors {
            fill: colors.accent,
            border: tone_border(colors.accent),
            mark: colors.ink_on_accent,
            ..CheckboxColors::kit(&kit)
        });
        // A large button is a regular one with more height, not a capsule.
        let mut buttons = ButtonMetrics::kit(&kit);
        buttons.large = ButtonMetrics {
            height: buttons.large.height,
            ..buttons.regular
        };
        kit.metrics.button = Some(buttons);
        kit.metrics.dialog = Some(DialogMetrics {
            radius: kit.radius.lg,
            title: Some(kit.ty.ui_medium),
            ..DialogMetrics::kit(&kit)
        });

        Self {
            field_label: FieldLabel {
                font: kit.ty.ui_medium,
                color: colors.text,
            },
            kit,
            colors,
            detail_ink,
            layout: ThemeLayout::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn mocha() -> Self {
        Self::new(&default_preset())
    }

    /// `color` as text: the color itself where it reads at 4.5:1 on every ground of the theme and
    /// on [`tone_fill`] of the color, or else the nearest shade of it that does.
    ///
    /// The tokens for states and accents are made for dots, bars, borders, and icons. Take the ink
    /// of one for a word or a number, and the ink of `text_muted` for text on `surface`.
    pub fn ink(&self, color: Color) -> Color {
        self.colors.ink(color)
    }

    /// [`Self::ink`] for text on a control, or in a box with the fill of one, that the pointer
    /// lights.
    pub fn control_ink(&self, color: Color) -> Color {
        self.colors.control_ink(color)
    }

    /// The fill of a control under the pointer.
    pub fn lit_control(&self) -> Color {
        self.colors.lit_control()
    }

    /// The color of a median in a chart, over the points or bars that it sums up. Those have the
    /// color `info` or `run_active`, which `accent` can come close to.
    pub fn median_color(&self) -> Color {
        self.colors.chart_series[1]
    }

    /// The ink of text on an opaque `fill` in a status color.
    pub fn ink_on(&self, fill: Color) -> Color {
        ink_over(self.colors.ink_on_accent, fill)
    }

    /// The color of a GitHub label for text and lines, made light or dark enough to read. `hex` is
    /// its color as GitHub gives it.
    pub fn label_ink(&self, hex: &str) -> Color {
        let Some(raw) = parse_github_hex(hex) else {
            return self.colors.text_muted;
        };
        if self.kit.dark {
            let (r, g, b) = label_text_color_rgb(hex);
            return self.ink(rgb(r, g, b));
        }
        self.ink(raw)
    }

    pub fn scroll_bar(&self) -> ScrollBarStyle {
        // Rune rounds the thumb to half its widest dimension on hover.
        ScrollBarStyle::from_kit(&self.kit).hover_width(self.kit.radius.xs * 2.0)
    }

    /// The same theme with small secondary labels on form fields, for the inspector.
    pub fn with_small_field_labels(&self) -> Self {
        let mut theme = self.clone();
        theme.field_label = FieldLabel {
            font: self.kit.ty.small_medium,
            color: self.colors.text_secondary,
        };
        theme
    }

    /// The kit for a text area that is the page itself: larger text and no inset.
    pub fn document_kit(&self) -> Kit {
        let mut kit = self.kit.clone();
        kit.metrics.text_area = Some(TextAreaMetrics {
            style: self.document_text(),
            padding: 0.0,
        });
        kit
    }

    /// [`Self::detail_ink`] in a row. The fill of a selected row or of a changed line of code asks
    /// for a stronger shade.
    pub fn row_detail_ink(&self, filled: bool) -> Color {
        if filled {
            self.ink(self.colors.text_faint)
        } else {
            self.detail_ink
        }
    }

    /// The kit for a control that draws details in `text_faint`, such as the line numbers of a code
    /// editor or the visible label of a switch.
    pub fn detail_kit(&self) -> Kit {
        let mut kit = self.kit.clone();
        kit.c.text_faint = self.detail_ink;
        kit
    }
}

/// `color` as text on one opaque `ground`: the color itself, or else the nearest shade that reads.
pub(crate) fn ink_over(color: Color, ground: Color) -> Color {
    legible(color, ground, TEXT_CONTRAST)
}

/// `top` over an opaque `ground`, blended in sRGB as Rune paints it.
pub(crate) fn painted(top: Color, ground: Color) -> Color {
    let [r, g, b, a] = over(top.premul_srgb(1.0), ground.premul_srgb(1.0));
    Color {
        r: srgb_decode(r),
        g: srgb_decode(g),
        b: srgb_decode(b),
        a,
    }
}

/// The WCAG contrast ratio of two opaque colors.
pub(crate) fn contrast(a: Color, b: Color) -> f32 {
    let [a, b] = [a.luminance() + 0.05, b.luminance() + 0.05];
    a.max(b) / a.min(b)
}

/// Converts 8-bit sRGB channels into a linear `rune::Color`.
pub fn rgb(r: u8, g: u8, b: u8) -> Color {
    Color {
        r: srgb_decode(f32::from(r) / 255.0),
        g: srgb_decode(f32::from(g) / 255.0),
        b: srgb_decode(f32::from(b) / 255.0),
        a: 1.0,
    }
}

/// Parses a GitHub label hex string (with or without leading `#`) into a `Color`.
pub fn parse_github_hex(hex: &str) -> Option<Color> {
    let trimmed = hex.trim().trim_start_matches('#');
    let normalized = format!("#{trimmed}");
    rune::color::hex(&normalized)
}
