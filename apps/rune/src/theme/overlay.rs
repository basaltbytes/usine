use super::UsineTheme;
use rune::{Color, El, Shadow};
use rune_kit::headless::{dialog_layer_key, scrim_key};
use rune_kit::{Combobox, Dialog, HoverCard, Kit, Menu, Popover};

/// Front to back, as expected by Kit::elevate.
pub fn raised_shadow(color: Color, dark: bool) -> [Shadow; 2] {
    [
        Shadow {
            x: 0.0,
            y: 2.0,
            blur: 6.0,
            spread: -2.0,
            color: color.alpha(if dark { 0.35 } else { 0.12 }),
            inset: false,
        },
        Shadow {
            x: 0.0,
            y: 8.0,
            blur: 24.0,
            spread: -6.0,
            color: color.alpha(if dark { 0.50 } else { 0.18 }),
            inset: false,
        },
    ]
}

pub trait ThemedOverlay {
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>);
}

impl ThemedOverlay for Dialog {
    /// Puts the dialog and its scrim over everything mounted before and after them, except a later
    /// dialog: a page mounts its dialogs before the run drawer. A modal dialog takes the press
    /// wherever it lies, so nothing may hide it. Toasts go [below its panel](top_dialog). See the
    /// order in `ui::shell`.
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>) {
        let mut layers = Vec::new();
        // The kit gives the close button the size of a small button, and the medium radius.
        let mut kit = theme.overlay_kit();
        kit.radius.md = kit.radius.sm;
        self.width(theme.layout.modal_md_w)
            .footer_fill(theme.colors.panel)
            .build(&kit, &mut layers);
        overlays.extend(layers.into_iter().map(El::raise));
    }
}

/// The place in `overlays` of the panel of the top dialog. A raised overlay inserted there lies
/// between the dialog's scrim and its panel.
pub fn top_dialog(overlays: &[El]) -> Option<usize> {
    let suffix = dialog_layer_key("");
    let scrim = overlays.windows(2).rposition(|pair| {
        let [scrim, panel] = pair else {
            return false;
        };
        let dialog = panel.key_ref().and_then(|key| key.strip_suffix(&*suffix));
        dialog.is_some_and(|dialog| scrim.key_ref() == Some(&*scrim_key(dialog)))
    })?;
    Some(scrim + 1)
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

impl ThemedOverlay for HoverCard {
    /// Shows the card only. The kit returns the wrapper of a trigger, which stays unused.
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>) {
        let start = overlays.len();
        self.build(&theme.overlay_kit(), overlays);
        if let Some(surface) = overlays[start..].last_mut() {
            surface.set_border(1.0, theme.colors.border_overlay);
        }
    }
}

impl ThemedOverlay for Menu {
    /// Insets the rows from the surface, so that the lit row is a rounded shape inside it.
    #[expect(clippy::disallowed_methods, reason = "every other menu is built here")]
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>) {
        let start = overlays.len();
        self.padding(4.0)
            .build_overlay(&theme.overlay_kit(), overlays);
        // An open submenu is a surface of its own.
        for layer in &mut overlays[start..] {
            if layer.key_ref().is_some_and(|key| key.ends_with("-menu")) {
                layer.set_border(1.0, theme.colors.border_overlay);
            }
        }
    }
}

impl<S: 'static> ThemedOverlay for Combobox<S> {
    #[expect(
        clippy::disallowed_methods,
        reason = "every other list to search is built here"
    )]
    fn mount(self, theme: &UsineTheme, overlays: &mut Vec<El>) {
        let start = overlays.len();
        // The surface has the kit's medium radius, as the one of a popover.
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
        // The key beside an entry of a menu, also of the lit one.
        kit.c.text_faint = self.row_detail_ink(true);
        kit.c.layer_01 = self.colors.canvas;
        kit.c.surface_raised = self.colors.canvas;
        kit.elevation.md = kit.elevation.overlay.clone();
        kit
    }
}
