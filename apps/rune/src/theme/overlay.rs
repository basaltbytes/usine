use super::UsineTheme;
use rune::{Color, El, Shadow};
use rune_kit::{Dialog, IconButtonMetrics, Kit, Popover};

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
}
