//! Semantic design tokens, `rune_kit::Kit` configuration, and theme presets for `usine-rune`.
//!
//! Views, shared components, scripts, and plugins bind strictly to semantic surface, ink,
//! status, border, layout, and typography tokens on [`UsineTheme`] so themes can be swapped
//! cleanly without coupling UI code to a single palette.

pub mod icons;

mod overlay;
mod typography;

pub use overlay::{ThemedOverlay, raised_shadow, top_dialog};

use rune::color::srgb_decode;
use rune::{Color, TextStyle};
use rune_kit::{
    DialogMetrics, Kit, PaletteFocus, PaletteSeed, ScrollBarStyle, SegmentedMetrics, StateColors,
    SwitchMetrics, TextAreaMetrics,
};

use crate::slots::Tone;

pub const RADIUS_XXS: f32 = 2.0;
pub const SEGMENT_PADDING: f32 = 6.0;

pub fn tone_border(color: Color) -> Color {
    color.alpha(0.34)
}

/// Semantic color tokens driving every surface, ink level, status tone, border, and chart series.
#[derive(Clone, Copy, Debug)]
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
    pub brand_tile_bg: Color,
    /// Six-color categorical palette for multi-series charts and sparklines.
    pub chart_series: [Color; 6],
}

impl UsineColors {
    /// Catppuccin Mocha dark semantic palette (default desktop theme).
    pub fn mocha() -> Self {
        let sunken = rgb(0x11, 0x11, 0x1b);
        let accent = rgb(0xcb, 0xa6, 0xf7);
        let run_active = rgb(0x89, 0xb4, 0xfa);
        let run_waiting = rgb(0xfa, 0xb3, 0x87);
        let run_succeeded = rgb(0xa6, 0xe3, 0xa1);
        let teal = rgb(0x94, 0xe2, 0xd5);
        let flamingo = rgb(0xf2, 0xcd, 0xcd);
        Self {
            sunken,
            panel: rgb(0x18, 0x18, 0x25),
            canvas: rgb(0x1e, 0x1e, 0x2e),
            surface: rgb(0x31, 0x32, 0x44),
            surface_hover: rgb(0x45, 0x47, 0x5a),
            surface_active: rgb(0x58, 0x5b, 0x70),
            text: rgb(0xcd, 0xd6, 0xf4),
            text_secondary: rgb(0xba, 0xc2, 0xde),
            text_muted: rgb(0xa6, 0xad, 0xc8),
            text_faint: rgb(0x6c, 0x70, 0x86),
            ink_on_accent: sunken,
            accent,
            info: rgb(0x74, 0xc7, 0xec),
            run_active,
            run_waiting,
            needs_you: run_waiting,
            run_failed: rgb(0xf3, 0x8b, 0xa8),
            run_succeeded,
            run_canceled: rgb(0x6c, 0x70, 0x86),
            warning: rgb(0xf9, 0xe2, 0xaf),
            border_subtle: Color::WHITE.alpha(0.07),
            border_input: Color::WHITE.alpha(0.10),
            border_strong: Color::WHITE.alpha(0.16),
            border_overlay: Color::WHITE.alpha(0.12),
            hover_subtle: Color::WHITE.alpha(0.05),
            hover_strong: Color::WHITE.alpha(0.10),
            overlay_scrim: sunken.alpha(0.72),
            shadow: Color::BLACK,
            note_fill: rgb(0x3a, 0x35, 0x2b),
            brand_tile_bg: rgb(0xef, 0xf1, 0xf5),
            chart_series: [
                run_active,
                accent,
                teal,
                run_waiting,
                run_succeeded,
                flamingo,
            ],
        }
    }

    /// Catppuccin Latte light semantic palette.
    pub fn latte() -> Self {
        let sunken = rgb(0xdc, 0xe0, 0xe8);
        let canvas = rgb(0xef, 0xf1, 0xf5);
        let text = rgb(0x4c, 0x4f, 0x69);
        let accent = rgb(0x88, 0x39, 0xef);
        let run_active = rgb(0x1e, 0x66, 0xf5);
        let run_waiting = rgb(0xfe, 0x64, 0x0b);
        let run_succeeded = rgb(0x40, 0xa0, 0x2b);
        let teal = rgb(0x17, 0x92, 0x99);
        let flamingo = rgb(0xdd, 0x78, 0x78);
        Self {
            sunken,
            panel: rgb(0xe6, 0xe9, 0xef),
            canvas,
            surface: rgb(0xcc, 0xd0, 0xda),
            surface_hover: rgb(0xbc, 0xc0, 0xcc),
            surface_active: rgb(0xac, 0xb0, 0xbe),
            text,
            text_secondary: rgb(0x5c, 0x5f, 0x77),
            text_muted: rgb(0x6c, 0x6f, 0x85),
            text_faint: rgb(0x8c, 0x8f, 0xa1),
            ink_on_accent: canvas,
            accent,
            info: rgb(0x20, 0x9f, 0xb5),
            run_active,
            run_waiting,
            needs_you: run_waiting,
            run_failed: rgb(0xd2, 0x0f, 0x39),
            run_succeeded,
            run_canceled: rgb(0x8c, 0x8f, 0xa1),
            warning: rgb(0xdf, 0x8e, 0x1d),
            border_subtle: text.alpha(0.10),
            border_input: text.alpha(0.16),
            border_strong: text.alpha(0.24),
            border_overlay: text.alpha(0.18),
            hover_subtle: text.alpha(0.05),
            hover_strong: text.alpha(0.10),
            overlay_scrim: text.alpha(0.42),
            shadow: text,
            note_fill: rgb(0xdf, 0x8e, 0x1d).alpha(0.14),
            brand_tile_bg: canvas,
            chart_series: [
                run_active,
                accent,
                teal,
                run_waiting,
                run_succeeded,
                flamingo,
            ],
        }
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
    pub field_label: FieldLabel,
    pub layout: ThemeLayout,
}

impl UsineTheme {
    /// Builds a complete desktop theme from a semantic [`UsineColors`] palette.
    fn from_colors(dark: bool, colors: UsineColors) -> Self {
        let mut kit = Kit::from_palette_focus(
            PaletteSeed {
                bg: colors.canvas,
                fg: colors.text,
                accent: colors.accent,
            },
            PaletteFocus::Custom(colors.accent),
        );

        let make_state = |fg: Color| StateColors {
            bg: fg.alpha(if dark { 0.13 } else { 0.12 }),
            fg,
            border: fg.alpha(if dark { 0.34 } else { 0.38 }),
            icon: fg,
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
        kit.c.text_muted = colors.text_muted;
        kit.c.text_weak = colors.text_muted;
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
        kit.c.border_strong = colors.border_strong;
        kit.c.border_focus = colors.accent;
        kit.c.border_active = colors.accent;
        kit.c.std_border = colors.border_subtle;
        // Rune Kit uses the top of the knob gradient for the switch thumb border.
        kit.c.depth_top = colors.border_strong;

        kit.c.hover = colors.hover_subtle;
        kit.c.pressed = colors.hover_strong;
        kit.c.surface_hover = colors.hover_subtle;
        kit.c.surface_base = colors.surface;
        kit.c.surface_weak = colors.panel;
        kit.c.surface_raised = colors.surface;
        kit.c.surface_raised_base = colors.surface;
        kit.c.surface_raised_hover = colors.surface_hover;
        kit.c.scrim = colors.overlay_scrim;
        kit.elevation.overlay = raised_shadow(colors.shadow, dark).into();

        kit.c.success = make_state(colors.run_succeeded);
        kit.c.warning = make_state(colors.warning);
        kit.c.danger = make_state(colors.run_failed);
        kit.c.info = make_state(colors.run_active);

        kit.roles.link = Some(colors.accent);
        kit.roles.meta = Some(colors.text_muted);
        kit.roles.code = Some(colors.text_secondary);
        kit.roles.added = Some(colors.run_succeeded);
        kit.roles.removed = Some(colors.run_failed);
        kit.roles.error = Some(colors.run_failed);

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
        switches.mini.knob_height = 2.0 * kit.radius.sm;
        switches.mini.inset = 2.0;
        kit.metrics.switch = Some(switches);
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
            layout: ThemeLayout::default(),
        }
    }

    /// Builds the default dark desktop theme (Catppuccin Mocha).
    pub fn mocha() -> Self {
        Self::from_colors(true, UsineColors::mocha())
    }

    /// Builds the light desktop theme (Catppuccin Latte).
    pub fn latte() -> Self {
        Self::from_colors(false, UsineColors::latte())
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

    pub fn segmented_kit(&self) -> Kit {
        // SegmentedControl sets the line height to 13 scaled points independently of ty.ui.
        let label = self.kit.ty.ui_compact;
        let mut kit = self.kit.with_text_scale(label.line_height / 13.0);
        kit.ty.ui = label;
        kit.metrics.segmented = Some(SegmentedMetrics {
            padding_x: SEGMENT_PADDING,
            ..SegmentedMetrics::kit(&self.kit)
        });
        kit.segments_fit_labels = true;
        kit
    }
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
