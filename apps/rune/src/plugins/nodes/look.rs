//! The colors and text styles of the contract, in the app's theme.

use std::cell::RefCell;
use std::rc::Rc;

use rune::{Color, Provided, TextStyle};
use rune_psychoscript::Palette;
use serde_json::{Value, json};
use usine_rune_core::plugins::contract;

use crate::theme::UsineTheme;

/// The theme that a script draws in. The host sets it before each draw.
#[derive(Clone)]
pub(in crate::plugins) struct Look(Rc<RefCell<Provided<UsineTheme>>>);

impl Look {
    pub fn new(theme: Provided<UsineTheme>) -> Self {
        Self(Rc::new(RefCell::new(theme)))
    }

    pub fn theme(&self) -> Provided<UsineTheme> {
        self.0.borrow().clone()
    }

    /// Returns whether `theme` is another one.
    pub fn set(&self, theme: &Provided<UsineTheme>) -> bool {
        if self.0.borrow().ptr_eq(theme) {
            return false;
        }
        self.0.replace(theme.clone());
        true
    }

    /// The names that the engine asks for are those of the contract, and its own for a border
    /// without a color.
    pub fn palette(&self) -> Palette {
        let look = self.clone();
        Rc::new(move |name, _dark| match name {
            "separator" => color("border-subtle", &look.theme()),
            name => color(name, &look.theme()),
        })
    }
}

fn color(name: &str, theme: &UsineTheme) -> Option<Color> {
    let c = &theme.colors;
    if let Some(number) = name.strip_prefix("chart-series-") {
        let index = number.parse::<usize>().ok()?.checked_sub(1)?;
        return c.chart_series.get(index).copied();
    }
    Some(match name {
        "sunken" => c.sunken,
        "panel" => c.panel,
        "canvas" => c.canvas,
        "surface" => c.surface,
        "surface-hover" => c.surface_hover,
        "surface-active" => c.surface_active,
        "text" => c.text,
        "text-secondary" => c.text_secondary,
        "text-muted" => c.text_muted,
        "text-faint" => c.text_faint,
        "ink-on-accent" => c.ink_on_accent,
        "accent" => c.accent,
        "info" => c.info,
        "run-active" => c.run_active,
        "run-waiting" => c.run_waiting,
        "needs-you" => c.needs_you,
        "run-failed" => c.run_failed,
        "run-succeeded" => c.run_succeeded,
        "run-canceled" => c.run_canceled,
        "warning" => c.warning,
        "border-subtle" => c.border_subtle,
        "border-input" => c.border_input,
        "border-strong" => c.border_strong,
        "border-overlay" => c.border_overlay,
        "hover-subtle" => c.hover_subtle,
        "hover-strong" => c.hover_strong,
        "overlay-scrim" => c.overlay_scrim,
        "shadow" => c.shadow,
        "note-fill" => c.note_fill,
        "brand-tile-bg" => c.brand_tile_bg,
        _ => return None,
    })
}

fn text_style(name: &str, theme: &UsineTheme) -> Option<TextStyle> {
    Some(match name {
        "heading-xl" => theme.heading_xl(),
        "heading-lg" => theme.heading_lg(),
        "document" => theme.document_text(),
        "body" => theme.body(),
        "body-medium" => theme.kit.ty.body_medium,
        "body-sm" => theme.body_sm(),
        "ui" => theme.kit.ty.ui,
        "ui-medium" => theme.kit.ty.ui_medium,
        "small" => theme.kit.ty.small,
        "small-medium" => theme.kit.ty.small_medium,
        "mono-md" => theme.mono_md(),
        "mono-sm" => theme.mono_sm(),
        "mono-table" => theme.mono_table(),
        "tabular-sm" => theme.tabular_sm(),
        "tabular-ui" => theme.tabular_ui(),
        _ => return None,
    })
}

/// Each text style of the contract as properties of the engine's `text`. Every theme has the same
/// ones.
pub(in crate::plugins) fn text_styles(theme: &UsineTheme) -> Value {
    let styles = contract::TEXT_STYLES.iter().filter_map(|name| {
        let style = text_style(name, theme)?;
        Some(((*name).to_owned(), properties(&style)))
    });
    Value::Object(styles.collect())
}

fn properties(style: &TextStyle) -> Value {
    let mono = TextStyle::new(style.size, style.weight).mono();
    json!({
        "size": style.size,
        "weight": style.weight,
        "lineHeight": style.line_height,
        "tracking": style.tracking,
        "mono": style.family == mono.family,
        "tabular": !style.features.is_empty(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a name that `usine.d.ts` offers and that draws nothing, or in the wrong type.
    #[test]
    fn every_color_and_text_style_of_the_contract_has_a_meaning() {
        let presets = crate::theme::first_party();
        let theme = UsineTheme::new(presets.first().expect("a theme"));
        for name in contract::COLORS {
            assert!(color(name, &theme).is_some(), "{name}");
        }
        for name in contract::TEXT_STYLES {
            assert!(text_style(name, &theme).is_some(), "{name}");
        }
    }
}
