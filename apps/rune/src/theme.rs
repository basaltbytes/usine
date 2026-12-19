//! Authentic Catppuccin Mocha palette, `rune_kit::Kit` configuration, and minimalist SVG icons
//! for `usine-rune` in essential mode.

mod typography;

use rune::color::srgb_decode;
use rune::{Color, El, Shadow, TextStyle};
use rune_kit::{
    Dialog, DialogMetrics, IconButtonMetrics, Kit, PaletteFocus, PaletteSeed, Popover,
    ScrollBarStyle, SegmentedMetrics, StateColors, SwitchMetrics, TextAreaMetrics,
};

pub const RADIUS_XXS: f32 = 2.0;
pub const SEGMENT_PADDING: f32 = 6.0;

/// Exact Catppuccin Mocha semantic colors matching `apps/web/src/index.css`.
#[derive(Clone, Copy, Debug)]
pub struct UsineColors {
    pub crust: Color,
    pub mantle: Color,
    pub base: Color,
    pub surface0: Color,
    pub surface1: Color,
    pub surface2: Color,
    pub text: Color,
    pub subtext1: Color,
    pub subtext0: Color,
    pub overlay0: Color,
    pub mauve: Color,
    pub run_active: Color,
    pub run_waiting: Color,
    pub needs_you: Color,
    pub run_failed: Color,
    pub run_succeeded: Color,
    pub run_canceled: Color,
    pub warning: Color,
    pub sapphire: Color,
    pub border_subtle: Color,
    pub border_input: Color,
    pub border_strong: Color,
    pub border_overlay: Color,
    pub overlay_scrim: Color,
}

pub fn tone_border(color: Color) -> Color {
    color.alpha(0.34)
}

impl UsineColors {
    pub fn mocha() -> Self {
        Self {
            crust: rgb(0x11, 0x11, 0x1b),
            mantle: rgb(0x18, 0x18, 0x25),
            base: rgb(0x1e, 0x1e, 0x2e),
            surface0: rgb(0x31, 0x32, 0x44),
            surface1: rgb(0x45, 0x47, 0x5a),
            surface2: rgb(0x58, 0x5b, 0x70),
            text: rgb(0xcd, 0xd6, 0xf4),
            subtext1: rgb(0xba, 0xc2, 0xde),
            subtext0: rgb(0xa6, 0xad, 0xc8),
            overlay0: rgb(0x6c, 0x70, 0x86),
            mauve: rgb(0xcb, 0xa6, 0xf7),
            run_active: rgb(0x89, 0xb4, 0xfa),
            run_waiting: rgb(0xfa, 0xb3, 0x87),
            needs_you: rgb(0xfa, 0xb3, 0x87),
            run_failed: rgb(0xf3, 0x8b, 0xa8),
            run_succeeded: rgb(0xa6, 0xe3, 0xa1),
            run_canceled: rgb(0x6c, 0x70, 0x86),
            warning: rgb(0xf9, 0xe2, 0xaf),
            sapphire: rgb(0x74, 0xc7, 0xec),
            border_subtle: Color::WHITE.alpha(0.07),
            border_input: Color::WHITE.alpha(0.10),
            border_strong: Color::WHITE.alpha(0.16),
            border_overlay: Color::WHITE.alpha(0.12),
            overlay_scrim: rgb(0x11, 0x11, 0x1b).alpha(0.72),
        }
    }

    /// Maps a Run, Attempt, Project, Loop, or GitHub item state key to its Mocha semantic tone.
    pub fn state_tone(&self, state: &str) -> Color {
        match state {
            "Succeeded" | "clear" | "live" | "ready" | "open" | "issue-open" | "pr-open"
            | "pr-merged" | "MERGED" | "merged" => self.run_succeeded,
            "Running" | "Pending" | "Queued" | "active" | "Working" => self.run_active,
            "AwaitingCi" | "Waiting" | "needs-you" | "needs_you" => self.run_waiting,
            "HandedOff" => self.subtext0,
            "Failed" | "Error" | "error" | "conflicting" => self.run_failed,
            "Canceled" | "Cancelled" | "paused" | "closed" | "CLOSED" | "issue-closed"
            | "pr-closed" | "Stopped" => self.run_canceled,
            _ => self.subtext0,
        }
    }

    /// Maps a GitHub issue/PR state key to its exact `apps/web/src/components/item/mark.tsx` tone.
    pub fn item_state_tone(&self, state: &str) -> Color {
        match state {
            "issue-open" | "pr-open" | "open" => self.run_succeeded,
            "issue-closed" | "pr-merged" | "merged" | "MERGED" => self.mauve,
            "pr-closed" => self.run_failed,
            _ => self.subtext0,
        }
    }
}

/// Complete Usine theme bundling the Catppuccin Mocha `rune_kit::Kit` and `UsineColors`.
#[derive(Clone, Debug)]
pub struct UsineTheme {
    pub kit: Kit,
    pub colors: UsineColors,
}

/// Front to back, as expected by Kit::elevate.
pub fn raised_shadow() -> [Shadow; 2] {
    [
        Shadow {
            x: 0.0,
            y: 2.0,
            blur: 6.0,
            spread: -2.0,
            color: Color::BLACK.alpha(0.35),
            inset: false,
        },
        Shadow {
            x: 0.0,
            y: 8.0,
            blur: 24.0,
            spread: -6.0,
            color: Color::BLACK.alpha(0.50),
            inset: false,
        },
    ]
}

pub const DIALOG_WIDTH: f32 = 520.0;

pub trait ThemedOverlay {
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>);
}

impl ThemedOverlay for Dialog {
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>) {
        self.width(DIALOG_WIDTH)
            .footer_fill(theme.colors.mantle)
            .build(&theme.overlay_kit(), overlays);
    }
}

impl ThemedOverlay for Popover {
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>) {
        // Rune Kit appends the surface after any anchor and dismiss layers, with a fixed 0.5 alpha.
        let start = overlays.len();
        // Popover reads the kit's medium radius for both its surface and arrow.
        let mut kit = theme.overlay_kit();
        kit.radius.md = kit.radius.lg;
        self.build_overlay(&kit, overlays);
        if let Some(surface) = overlays[start..].last_mut() {
            surface.set_border(1.0, theme.colors.border_overlay);
        }
    }
}

impl UsineTheme {
    fn overlay_kit(&self) -> Kit {
        let mut kit = self.kit.clone();
        kit.c.layer_01 = self.colors.base;
        kit.c.surface_raised = self.colors.base;
        kit.elevation.md = kit.elevation.overlay.clone();
        // Both Dialog and Popover request a regular icon button for the close action.
        let mut buttons = IconButtonMetrics::kit(&kit);
        buttons.regular = buttons.small;
        kit.metrics.icon_button = Some(buttons);
        kit
    }

    /// Builds the Catppuccin Mocha desktop theme.
    pub fn mocha() -> Self {
        let colors = UsineColors::mocha();
        let mut kit = Kit::from_palette_focus(
            PaletteSeed {
                bg: colors.base,
                fg: colors.text,
                accent: colors.mauve,
            },
            PaletteFocus::Custom(colors.mauve),
        );

        let make_state = |fg: Color| StateColors {
            bg: fg.alpha(0.13),
            fg,
            border: tone_border(fg),
            icon: fg,
        };

        kit.dark = true;
        kit.c.page = colors.mantle;
        kit.c.bg_deep = colors.mantle;
        kit.c.bg_base = colors.base;
        kit.c.layer_01 = colors.mantle;
        kit.c.layer_02 = colors.surface0;
        kit.c.layer_03 = colors.surface1;
        kit.c.layer_04 = colors.surface2;
        kit.c.bg_button_neutral = colors.surface0;
        kit.c.bg_contrast = colors.mauve;
        kit.c.bg_icon_button_contrast = colors.mauve;
        kit.c.bg_accent = colors.mauve;
        kit.c.bg_inverse = colors.text;
        kit.c.submit_fg = colors.crust;
        kit.c.submit_icon = colors.crust;
        kit.c.submit_highlight = Color::WHITE.alpha(0.18);
        kit.c.submit_hover = colors.crust.alpha(0.12);

        kit.c.text_base = colors.text;
        kit.c.text_strong = colors.text;
        kit.c.std_text = colors.text;
        kit.c.text_muted = colors.subtext0;
        kit.c.text_weak = colors.subtext0;
        kit.c.text_faint = colors.overlay0;
        kit.c.text_contrast = colors.crust;
        kit.c.text_inverse = colors.crust;
        kit.c.text_invert_strong = colors.crust;
        kit.c.text_accent = colors.mauve;

        kit.c.icon_base = colors.text;
        kit.c.icon_muted = colors.subtext0;
        kit.c.icon_faint = colors.overlay0;
        kit.c.icon_weaker = colors.overlay0;
        kit.c.icon_contrast = colors.crust;
        kit.c.icon_inverse = colors.crust;
        kit.c.icon_accent = colors.mauve;

        kit.c.border_muted = colors.border_subtle;
        kit.c.border_base = colors.border_subtle;
        kit.c.border_weak = colors.border_subtle;
        kit.c.border_strong = colors.border_strong;
        kit.c.border_focus = colors.mauve;
        kit.c.border_active = colors.mauve;
        kit.c.std_border = colors.border_subtle;
        // Rune Kit uses the top of the knob gradient for the switch thumb border.
        kit.c.depth_top = colors.border_strong;

        kit.c.hover = Color::WHITE.alpha(0.06);
        kit.c.pressed = Color::WHITE.alpha(0.11);
        kit.c.surface_hover = Color::WHITE.alpha(0.06);
        kit.c.surface_base = colors.surface0;
        kit.c.surface_weak = colors.mantle;
        kit.c.surface_raised = colors.surface0;
        kit.c.surface_raised_base = colors.surface0;
        kit.c.surface_raised_hover = colors.surface1;
        kit.c.scrim = colors.overlay_scrim;
        kit.elevation.overlay = raised_shadow().into();

        kit.c.success = make_state(colors.run_succeeded);
        kit.c.warning = make_state(colors.warning);
        kit.c.danger = make_state(colors.run_failed);
        kit.c.info = make_state(colors.run_active);

        kit.roles.link = Some(colors.mauve);
        kit.roles.meta = Some(colors.subtext0);
        kit.roles.code = Some(colors.subtext1);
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

        Self { kit, colors }
    }

    pub fn scroll_bar(&self) -> ScrollBarStyle {
        // Rune rounds the thumb to half its widest dimension on hover.
        ScrollBarStyle::from_kit(&self.kit).hover_width(self.kit.radius.xs * 2.0)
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

/// Picks readable dark (Crust) or light (Text) ink for a badge background color.
pub fn badge_ink_for(bg: Color) -> Color {
    if bg.luminance() > 0.34 {
        rgb(0x11, 0x11, 0x1b)
    } else {
        rgb(0xcd, 0xd6, 0xf4)
    }
}

/// Minimalist 16px stroke icons and the authentic 7-tile Usine mark.
pub mod icons {
    use rune::Icon;

    /// Exact 7-tile Usine mark matching `apps/web/src/components/usine-mark.tsx` on a 64x64 grid.
    pub static USINE_MARK: Icon = Icon {
        name: "usine-mark",
        view: 64.0,
        body: concat!(
            r##"<rect x="4" y="4" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.30"/>"##,
            r##"<rect x="4" y="24" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.40"/>"##,
            r##"<rect x="4" y="44" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.50"/>"##,
            r##"<rect x="24" y="44" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.62"/>"##,
            r##"<rect x="44" y="44" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.74"/>"##,
            r##"<rect x="44" y="24" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.87"/>"##,
            r##"<rect x="44" y="4" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="1.0"/>"##,
            r##"<circle cx="32" cy="32" r="6" fill="#cba6f7"/>"##,
        ),
    };

    pub static OVERVIEW: Icon = Icon {
        name: "usine-overview",
        view: 16.0,
        body: r#"<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/><rect x="9" y="2.25" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/><rect x="9" y="9" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/>"#,
    };

    /// Overlapping double speech-bubble silhouette matching Phosphor `ChatsCircleIcon`.
    pub static CONVERSATIONS: Icon = Icon {
        name: "usine-conversations",
        view: 16.0,
        body: r#"<path d="M2.39 8.6A4.4 4.4 0 1 1 4 10.21L1.75 10.85Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" fill="none"/><path d="M10.47 5.33A4.2 4.2 0 0 1 13.64 11.6L14.25 13.75L12.1 13.14A4.2 4.2 0 0 1 6 10.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static BOARD: Icon = Icon {
        name: "usine-board",
        view: 16.0,
        body: r#"<rect x="2.25" y="2.5" width="3.2" height="11" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="6.4" y="2.5" width="3.2" height="7.5" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="10.55" y="2.5" width="3.2" height="9.2" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
    };

    pub static TASKS: Icon = Icon {
        name: "usine-tasks",
        view: 16.0,
        body: r#"<path d="M2.5 4.5L3.8 5.8L6 3.5M8 4.75H13.5M2.5 8.5L3.8 9.8L6 7.5M8 8.75H13.5M2.5 12.5H5.5M8 12.5H13.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static LOOPS: Icon = Icon {
        name: "usine-loops",
        view: 16.0,
        body: r#"<path d="M12.5 5.5A4.75 4.75 0 0 0 4.4 4.2M3.5 10.5A4.75 4.75 0 0 0 11.6 11.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/><path d="M10.2 5.5H12.75V3M5.8 10.5H3.25V13" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static FOLDER: Icon = Icon {
        name: "usine-folder",
        view: 16.0,
        body: r#"<path d="M2.25 4.25A1.25 1.25 0 0 1 3.5 3H6.2L7.5 4.5H12.5A1.25 1.25 0 0 1 13.75 5.75V11.75A1.25 1.25 0 0 1 12.5 13H3.5A1.25 1.25 0 0 1 2.25 11.75V4.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static REFRESH: Icon = Icon {
        name: "usine-refresh",
        view: 16.0,
        body: r#"<path d="M13 8A5 5 0 1 1 11.4 4.35L13 5.75V2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static EXTERNAL: Icon = Icon {
        name: "usine-external",
        view: 16.0,
        body: r#"<path d="M9.5 3H13V6.5M13 3L7.5 8.5M11.5 9V12A1 1 0 0 1 10.5 13H4A1 1 0 0 1 3 12V5.5A1 1 0 0 1 4 4.5H7" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static SEARCH: Icon = Icon {
        name: "usine-search",
        view: 16.0,
        body: r#"<circle cx="7.2" cy="7.2" r="4.2" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M10.4 10.4L13.5 13.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/>"#,
    };

    pub static ISSUE: Icon = Icon {
        name: "usine-issue",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.25" fill="none"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/>"#,
    };

    pub static PULL_REQUEST: Icon = Icon {
        name: "usine-pull-request",
        view: 16.0,
        body: r#"<circle cx="4.5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.5V10.5M11.5 10.5V6.5A2 2 0 0 0 9.5 4.5H7.75M9 3L7.5 4.5L9 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static PLAY: Icon = Icon {
        name: "usine-play",
        view: 16.0,
        body: r#"<path d="M5 3.5L12.5 8L5 12.5V3.5Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static PAUSE: Icon = Icon {
        name: "usine-pause",
        view: 16.0,
        body: r#"<rect x="4" y="3.5" width="2.75" height="9" rx="0.7" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="9.25" y="3.5" width="2.75" height="9" rx="0.7" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
    };

    pub static CHECK: Icon = Icon {
        name: "usine-check",
        view: 16.0,
        body: r#"<path d="M3.25 8.5L6.5 11.75L12.75 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static CLOSE: Icon = Icon {
        name: "usine-close",
        view: 16.0,
        body: r#"<path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#,
    };

    pub static ALERT: Icon = Icon {
        name: "usine-alert",
        view: 16.0,
        body: r#"<path d="M8 2.5L13.75 12.75H2.25L8 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M8 6.25V9.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><circle cx="8" cy="11.2" r="0.7" fill="currentColor"/>"#,
    };

    pub static SEND: Icon = Icon {
        name: "usine-send",
        view: 16.0,
        body: r#"<path d="M2.5 7.75L13.5 2.75L10.25 13.5L7.6 8.9L2.5 7.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static SHIELD: Icon = Icon {
        name: "usine-shield",
        view: 16.0,
        body: r#"<path d="M8 2.25L13 4.25V7.75C13 10.75 10.8 12.95 8 13.75C5.2 12.95 3 10.75 3 7.75V4.25L8 2.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static ARROW_LEFT: Icon = Icon {
        name: "usine-arrow-left",
        view: 16.0,
        body: r#"<path d="M12.75 8H3.5M7.25 4.25L3.5 8L7.25 11.75" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static TERMINAL: Icon = Icon {
        name: "usine-terminal",
        view: 16.0,
        body: r#"<rect x="2" y="3" width="12" height="10" rx="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.75 6.25L7 8L4.75 9.75M8.25 9.75H11" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static SPARKLES: Icon = Icon {
        name: "usine-sparkles",
        view: 16.0,
        body: r#"<path d="M8 2.25L9.35 6.15L13.25 7.5L9.35 8.85L8 12.75L6.65 8.85L2.75 7.5L6.65 6.15L8 2.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static CHEVRON_RIGHT: Icon = Icon {
        name: "usine-chevron-right",
        view: 16.0,
        body: r#"<path d="M6 4.25L10 8L6 11.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static CHEVRON_DOWN: Icon = Icon {
        name: "usine-chevron-down",
        view: 16.0,
        body: r#"<path d="M4.25 6L8 10L11.75 6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static PLUS: Icon = Icon {
        name: "usine-plus",
        view: 16.0,
        body: r#"<path d="M8 3.25V12.75M3.25 8H12.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
    };

    pub static MINUS: Icon = Icon {
        name: "usine-minus",
        view: 16.0,
        body: r#"<path d="M3.25 8H12.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
    };

    pub static FIT: Icon = Icon {
        name: "usine-fit",
        view: 16.0,
        body: r#"<path d="M2.5 5.75V2.5H5.75M10.25 2.5H13.5V5.75M13.5 10.25V13.5H10.25M5.75 13.5H2.5V10.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static EXPAND: Icon = Icon {
        name: "usine-expand",
        view: 16.0,
        body: r#"<path d="M9.5 2.75H13.25V6.5M13.25 2.75L9 7M6.5 13.25H2.75V9.5M2.75 13.25L7 9" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static QUESTION: Icon = Icon {
        name: "usine-question",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M6.4 6.25A1.65 1.65 0 1 1 8.85 7.7C8.2 8.05 8 8.35 8 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><circle cx="8" cy="11.1" r="0.7" fill="currentColor"/>"#,
    };

    pub static BLOCKED: Icon = Icon {
        name: "usine-blocked",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.2 4.2L11.8 11.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    pub static TAG: Icon = Icon {
        name: "usine-tag",
        view: 16.0,
        body: r#"<path d="M2.75 8.15V3.5A0.75 0.75 0 0 1 3.5 2.75H8.15L13.1 7.7A1 1 0 0 1 13.1 9.1L9.1 13.1A1 1 0 0 1 7.7 13.1L2.75 8.15Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><circle cx="5.75" cy="5.75" r="0.85" fill="currentColor"/>"#,
    };

    pub static CLOCK: Icon = Icon {
        name: "usine-clock",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 5V8.25L10.25 9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static TRASH: Icon = Icon {
        name: "usine-trash",
        view: 16.0,
        body: r#"<path d="M3 4.5H13M6 4.5V3.25A0.75 0.75 0 0 1 6.75 2.5H9.25A0.75 0.75 0 0 1 10 3.25V4.5M4.5 4.5L5.1 12.6A1 1 0 0 0 6.1 13.5H9.9A1 1 0 0 0 10.9 12.6L11.5 4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static EYE: Icon = Icon {
        name: "usine-eye",
        view: 16.0,
        body: r#"<path d="M2 8C3.5 5 5.6 3.75 8 3.75C10.4 3.75 12.5 5 14 8C12.5 11 10.4 12.25 8 12.25C5.6 12.25 3.5 11 2 8Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
    };

    pub static EDIT: Icon = Icon {
        name: "usine-edit",
        view: 16.0,
        body: r#"<path d="M10.75 2.75L13.25 5.25L6 12.5H3.5V10L10.75 2.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static CODE: Icon = Icon {
        name: "usine-code",
        view: 16.0,
        body: r#"<path d="M5.5 4.75L2.5 8L5.5 11.25M10.5 4.75L13.5 8L10.5 11.25M9 3.5L7 12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    pub static GREEN_CHECK: Icon = Icon {
        name: "usine-green-check",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5.5 8.1L7.25 9.85L10.75 6.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Branching split-arrows pointing right (Phosphor `ArrowsSplitIcon` rotated -90°) for outcomes.
    pub static OUTCOME_SPLIT: Icon = Icon {
        name: "usine-outcome-split",
        view: 16.0,
        body: r#"<path d="M2 8H5.5L8.5 4.75H13.25M5.5 8L8.5 11.25H13.25M11.25 2.75L13.25 4.75L11.25 6.75M11.25 9.25L13.25 11.25L11.25 13.25" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Magnifying glass with plus (`MagnifyingGlassPlusIcon`) for canvas zoom-in.
    pub static ZOOM_IN: Icon = Icon {
        name: "usine-zoom-in",
        view: 16.0,
        body: r#"<circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M10.4 10.4L13.5 13.5M7 5.25V8.75M5.25 7H8.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Magnifying glass with minus (`MagnifyingGlassMinusIcon`) for canvas zoom-out.
    pub static ZOOM_OUT: Icon = Icon {
        name: "usine-zoom-out",
        view: 16.0,
        body: r#"<circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M10.4 10.4L13.5 13.5M5.25 7H8.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Four inward-pointing corner arrows (`ArrowsInIcon`) for fit-to-view.
    pub static FIT_IN: Icon = Icon {
        name: "usine-fit-in",
        view: 16.0,
        body: r#"<path d="M2.5 2.5L6.25 6.25M6.25 3.5V6.25H3.5M13.5 2.5L9.75 6.25M9.75 3.5V6.25H12.5M2.5 13.5L6.25 9.75M6.25 12.5V9.75H3.5M13.5 13.5L9.75 9.75M9.75 12.5V9.75H12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Notification bell (`BellIcon`) for the topbar Attention tray.
    pub static BELL: Icon = Icon {
        name: "usine-bell",
        view: 16.0,
        body: r#"<path d="M4.25 6.75A3.75 3.75 0 0 1 11.75 6.75C11.75 9.75 13 11 13.5 11.5H2.5C3 11 4.25 9.75 4.25 6.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M6.4 12.75A1.65 1.65 0 0 0 9.6 12.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Three horizontal dots (`DotsThreeIcon`) for contextual overflow menus.
    pub static DOTS_THREE: Icon = Icon {
        name: "usine-dots-three",
        view: 16.0,
        body: r#"<circle cx="3.75" cy="8" r="1.15" fill="currentColor"/><circle cx="8" cy="8" r="1.15" fill="currentColor"/><circle cx="12.25" cy="8" r="1.15" fill="currentColor"/>"#,
    };

    /// Horizontal inward fold arrows (`ArrowsInLineHorizontalIcon`) for folding board lanes.
    pub static FOLD_LANE: Icon = Icon {
        name: "usine-fold-lane",
        view: 16.0,
        body: r#"<path d="M8 2.5V13.5M2 8H6M4.25 6L6.25 8L4.25 10M14 8H10M11.75 6L9.75 8L11.75 10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Closed GitHub issue icon (circle with check mark).
    pub static ISSUE_CLOSED: Icon = Icon {
        name: "usine-issue-closed",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M5.75 8.1L7.35 9.7L10.5 6.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Merged GitHub pull request icon.
    pub static PR_MERGED: Icon = Icon {
        name: "usine-pr-merged",
        view: 16.0,
        body: r#"<circle cx="4.5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="11.5" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.5V10.5M4.5 5.5C4.5 8.2 7.2 10.5 10 11.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Closed (unmerged) GitHub pull request icon.
    pub static PR_CLOSED: Icon = Icon {
        name: "usine-pr-closed",
        view: 16.0,
        body: r#"<circle cx="4.5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.5V10.5M11.5 10.5V7.5M10 3L13 6M13 3L10 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Diagonal top-right arrow (`ArrowUpRightIcon`).
    pub static ARROW_UP_RIGHT: Icon = Icon {
        name: "usine-arrow-up-right",
        view: 16.0,
        body: r#"<path d="M4.5 11.5L11.5 4.5M6 4.5H11.5V10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Upward chevron (`CaretUpIcon`) for error navigation and disclosures.
    pub static CHEVRON_UP: Icon = Icon {
        name: "usine-chevron-up",
        view: 16.0,
        body: r#"<path d="M4.25 10L8 6L11.75 10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// File diff icon (`FileCode` / +/- diff glyph) for changed files & unified diffs.
    pub static FILE_DIFF: Icon = Icon {
        name: "usine-file-diff",
        view: 16.0,
        body: r#"<path d="M3.5 2.25H9.25L12.5 5.5V13.25A0.75 0.75 0 0 1 11.75 14H4.25A0.75 0.75 0 0 1 3.5 13.25V2.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M9 2.25V5.75H12.5M6.25 8.5H9.75M8 6.75V10.25M6.25 12H9.75" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Copy-to-clipboard icon (`CopyIcon`).
    pub static COPY: Icon = Icon {
        name: "usine-copy",
        view: 16.0,
        body: r#"<rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.25" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M3.5 10.5H3.25A1 1 0 0 1 2.25 9.5V3.25A1 1 0 0 1 3.25 2.25H9.5A1 1 0 0 1 10.5 3.25V3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Git commit glyph (`GitCommitIcon`) for attempt commit ranges and merge commits.
    pub static GIT_COMMIT: Icon = Icon {
        name: "usine-git-commit",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="2.4" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M2 8H5.6M10.4 8H14" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/>"#,
    };

    /// Git branch glyph (`GitBranchIcon`).
    pub static GIT_BRANCH: Icon = Icon {
        name: "usine-git-branch",
        view: 16.0,
        body: r#"<circle cx="4.5" cy="3.75" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12.25" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="6.25" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.25V10.75M11.5 7.75C11.5 9.75 8.5 10.75 6 10.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Stacked layers glyph (`StackIcon`) for delegations and step outputs.
    pub static LAYERS: Icon = Icon {
        name: "usine-layers",
        view: 16.0,
        body: r#"<path d="M8 2.5L13.5 5.5L8 8.5L2.5 5.5L8 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M2.5 8.25L8 11.25L13.5 8.25M2.5 10.75L8 13.75L13.5 10.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Chain-link glyph for section cross-references and related jump chips.
    pub static LINK: Icon = Icon {
        name: "usine-link",
        view: 16.0,
        body: r#"<path d="M6.75 9.25L9.25 6.75M8.5 11.25L7.1 12.65A2.5 2.5 0 0 1 3.55 9.1L4.95 7.7M7.5 4.75L8.9 3.35A2.5 2.5 0 0 1 12.45 6.9L11.05 8.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Info circle glyph for informational banners and omitted diff notices.
    pub static INFO: Icon = Icon {
        name: "usine-info",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 7.25V11" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><circle cx="8" cy="5.2" r="0.7" fill="currentColor"/>"#,
    };

    /// Open book glyph for overview and documentation walkthrough sections.
    pub static BOOK: Icon = Icon {
        name: "usine-book",
        view: 16.0,
        body: r#"<path d="M2.5 3.75H6.25A1.75 1.75 0 0 1 8 5.5V12.75A1.5 1.5 0 0 0 6.5 11.5H2.5V3.75ZM13.5 3.75H9.75A1.75 1.75 0 0 0 8 5.5V12.75A1.5 1.5 0 0 1 9.5 11.5H13.5V3.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Hollow circle glyph for unreviewed walkthrough outline items.
    pub static CIRCLE: Icon = Icon {
        name: "usine-circle",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="5.25" stroke="currentColor" stroke-width="1.25" fill="none"/>"#,
    };

    /// Upward arrow glyph (`ArrowUpIcon`) for the circular composer Send button.
    pub static ARROW_UP: Icon = Icon {
        name: "usine-arrow-up",
        view: 16.0,
        body: r#"<path d="M8 12.75V3.5M4.25 7.25L8 3.5L11.75 7.25" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Downward arrow glyph (`ArrowDownIcon`) for the floating Jump-to-latest button.
    pub static ARROW_DOWN: Icon = Icon {
        name: "usine-arrow-down",
        view: 16.0,
        body: r#"<path d="M8 3.25V12.5M4.25 8.75L8 12.5L11.75 8.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Solid square stop glyph (`StopIcon`) for cancelling a running supervisor turn.
    pub static STOP_SQUARE: Icon = Icon {
        name: "usine-stop-square",
        view: 16.0,
        body: r#"<rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.25" fill="currentColor"/>"#,
    };

    /// User silhouette glyph (`UserIcon`) for thread author metadata.
    pub static USER: Icon = Icon {
        name: "usine-user",
        view: 16.0,
        body: r#"<circle cx="8" cy="5.5" r="2.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M3.25 13.25C3.75 10.6 5.6 9.25 8 9.25C10.4 9.25 12.25 10.6 12.75 13.25" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Gear / cog glyph (`GearSixIcon`) for project and instance Settings navigation.
    pub static GEAR: Icon = Icon {
        name: "usine-gear",
        view: 16.0,
        body: r#"<circle cx="8" cy="8" r="2.1" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 2.25V3.5M8 12.5V13.75M2.25 8H3.5M12.5 8H13.75M3.9 3.9L4.8 4.8M11.2 11.2L12.1 12.1M12.1 3.9L11.2 4.8M4.8 11.2L3.9 12.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/><circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.1" fill="none"/>"#,
    };

    /// Robot head glyph (`RobotIcon`) for Instance Agents navigation.
    pub static ROBOT: Icon = Icon {
        name: "usine-robot",
        view: 16.0,
        body: r#"<rect x="2.75" y="4.75" width="10.5" height="8" rx="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 2.25V4.75M1.5 8.75H2.75M13.25 8.75H14.5M6 10.5H10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><circle cx="6" cy="8" r="0.85" fill="currentColor"/><circle cx="10" cy="8" r="0.85" fill="currentColor"/>"#,
    };

    /// Stacked server / hard-drive glyph (`HardDrivesIcon`) for Instance Workers navigation.
    pub static SERVER: Icon = Icon {
        name: "usine-server",
        view: 16.0,
        body: r#"<rect x="2.25" y="2.75" width="11.5" height="4.25" rx="1.1" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="2.25" y="9" width="11.5" height="4.25" rx="1.1" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.25" cy="4.85" r="0.75" fill="currentColor"/><circle cx="11.25" cy="11.15" r="0.75" fill="currentColor"/>"#,
    };

    /// Multi-user glyph (`UsersIcon`) for Instance Members navigation.
    pub static USERS: Icon = Icon {
        name: "usine-users",
        view: 16.0,
        body: r#"<circle cx="6.25" cy="5.75" r="2.25" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M2.25 13C2.75 10.7 4.35 9.5 6.25 9.5C8.15 9.5 9.75 10.7 10.25 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><path d="M10.25 4A1.9 1.9 0 0 1 11.75 7.45M11 9.75C12.35 10 13.35 11.05 13.75 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
    };

    /// Key glyph (`KeyIcon`) for Instance Tokens navigation.
    pub static KEY: Icon = Icon {
        name: "usine-key",
        view: 16.0,
        body: r#"<circle cx="5.5" cy="8" r="2.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8.25 8H13.75M11.5 8V10.25M13.5 8V9.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Sign-out doorway arrow glyph (`SignOutIcon`) for session sign-out.
    pub static SIGN_OUT: Icon = Icon {
        name: "usine-sign-out",
        view: 16.0,
        body: r#"<path d="M6.5 2.75H3.75A1 1 0 0 0 2.75 3.75V12.25A1 1 0 0 0 3.75 13.25H6.5M10.5 5.25L13.25 8L10.5 10.75M6.25 8H13" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Counter-clockwise clock glyph (`ClockCounterClockwiseIcon`) for configuration history.
    pub static HISTORY: Icon = Icon {
        name: "usine-history",
        view: 16.0,
        body: r#"<path d="M3.1 6.5A5.25 5.25 0 1 1 3.75 11.2M2.5 3.5V6.75H5.75M8 5.25V8.25L10.25 9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Bar chart glyph (`ChartBarIcon`) for Overview and Agent statistics.
    pub static CHART: Icon = Icon {
        name: "usine-chart",
        view: 16.0,
        body: r#"<path d="M2.25 13.25H13.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><rect x="3.5" y="8.25" width="2.25" height="5" rx="0.5" stroke="currentColor" stroke-width="1.15" fill="none"/><rect x="6.85" y="5.5" width="2.25" height="7.75" rx="0.5" stroke="currentColor" stroke-width="1.15" fill="none"/><rect x="10.25" y="3" width="2.25" height="10.25" rx="0.5" stroke="currentColor" stroke-width="1.15" fill="none"/>"#,
    };

    /// Square with diagonal outward arrow (`ArrowSquareOutIcon`) for deep links like Edit agent.
    pub static EXTERNAL_SQUARE: Icon = Icon {
        name: "usine-external-square",
        view: 16.0,
        body: r#"<path d="M9.5 2.75H13.25V6.5M13.25 2.75L7.75 8.25M11.75 9V12.25A1 1 0 0 1 10.75 13.25H3.75A1 1 0 0 1 2.75 12.25V5.25A1 1 0 0 1 3.75 4.25H7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };

    /// Electrical plug glyph (`PlugIcon`) for Instance Plugins navigation.
    pub static PLUG: Icon = Icon {
        name: "usine-plug",
        view: 16.0,
        body: r#"<path d="M5.75 2.5V5.75M10.25 2.5V5.75M4 5.75H12V8.25A4 4 0 0 1 8 12.25A4 4 0 0 1 4 8.25V5.75ZM8 12.25V14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };
}
