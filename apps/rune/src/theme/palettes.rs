//! The app's own themes, one file each.

mod gruvbox_dark;
mod latte;
mod mocha;
mod nord;
mod rose_pine_dawn;
mod solarized_light;
mod tokyo_night;

use std::borrow::Cow;

use super::UsineColors;
use crate::registry::Registered;

/// A theme that the operator can choose.
///
/// Operators have its ID in `config.json`, so a rename drops their choice. A script starts its IDs
/// with its own name, as in `acme.midnight`.
#[derive(Clone, Debug, PartialEq)]
pub struct ThemePreset {
    id: Cow<'static, str>,
    name: Cow<'static, str>,
    colors: UsineColors,
}

impl ThemePreset {
    /// The theme is dark when `colors.text` is lighter than `colors.canvas`.
    pub fn new(
        id: impl Into<Cow<'static, str>>,
        name: impl Into<Cow<'static, str>>,
        colors: UsineColors,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            colors,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn is_dark(&self) -> bool {
        self.colors.is_dark()
    }

    pub(super) fn colors(&self) -> &UsineColors {
        &self.colors
    }
}

impl Registered for ThemePreset {
    fn id(&self) -> &str {
        &self.id
    }
}

/// The theme of a window whose operator chose none.
pub(crate) fn default_preset() -> ThemePreset {
    mocha::preset()
}

/// The app's own themes, in the order that it lists them.
pub(crate) fn first_party() -> Vec<ThemePreset> {
    vec![
        // Dark.
        mocha::preset(),
        tokyo_night::preset(),
        gruvbox_dark::preset(),
        nord::preset(),
        // Light.
        latte::preset(),
        solarized_light::preset(),
        rose_pine_dawn::preset(),
    ]
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use rune::Color;

    use super::{ThemePreset, first_party};
    use crate::theme::{MARK_CONTRAST as MARK, TEXT_CONTRAST as TEXT, UsineTheme, contrast};

    /// Where the published colors of Catppuccin Latte are below the bar. Another theme takes a
    /// darker or lighter shade of its palette instead.
    const LATTE: [&str; 7] = [
        "text_faint on canvas",
        "info on canvas",
        "run_waiting on canvas",
        "needs_you on canvas",
        "run_succeeded on canvas",
        "run_canceled on canvas",
        "warning on canvas",
    ];

    fn low_contrasts(preset: &ThemePreset) -> Vec<(String, f32)> {
        let c = preset.colors();
        let canvas = ("canvas", c.canvas);
        let panel = ("panel", c.panel);
        let surface = ("surface", c.surface);
        let pairs = [
            ("text", c.text, TEXT, vec![canvas, panel, surface]),
            (
                "ink_on_accent",
                c.ink_on_accent,
                TEXT,
                vec![("accent", c.accent)],
            ),
            // The knob of a switch that is off, on its track.
            (
                "text",
                c.text,
                MARK,
                vec![("surface_active", c.surface_active)],
            ),
            ("text_faint", c.text_faint, MARK, vec![canvas]),
            ("accent", c.accent, MARK, vec![canvas]),
            ("info", c.info, MARK, vec![canvas]),
            ("run_active", c.run_active, MARK, vec![canvas]),
            ("run_waiting", c.run_waiting, MARK, vec![canvas]),
            ("needs_you", c.needs_you, MARK, vec![canvas]),
            ("run_failed", c.run_failed, MARK, vec![canvas]),
            ("run_succeeded", c.run_succeeded, MARK, vec![canvas]),
            ("run_canceled", c.run_canceled, MARK, vec![canvas]),
            ("warning", c.warning, MARK, vec![canvas]),
        ];
        let mut low = Vec::new();
        for (token, ink, bar, grounds) in pairs {
            for (ground, color) in grounds {
                let ratio = contrast(ink, color);
                if ratio < bar {
                    low.push((format!("{token} on {ground}"), ratio));
                }
            }
        }
        low
    }

    /// Catches a theme whose text, buttons, or states can't be read. The app moves the weaker text
    /// colors to a shade that reads.
    #[test]
    fn every_theme_has_enough_contrast() {
        for preset in first_party() {
            let mut low = low_contrasts(&preset);
            if preset.id() == "catppuccin-latte" {
                low.retain(|(pair, _)| !LATTE.contains(&pair.as_str()));
            }
            assert!(low.is_empty(), "{}: {low:.2?}", preset.id());
        }
    }

    /// Catches a theme whose charts draw a median in nearly the color of the points or bars under it.
    #[test]
    fn a_median_stands_out_from_what_it_sums_up() {
        let distance = |a: Color, b: Color| {
            let [a, b] = [a, b].map(Color::to_oklab);
            let squares = a.iter().zip(b).map(|(a, b)| (a - b).powi(2));
            squares.sum::<f32>().sqrt()
        };
        for preset in first_party() {
            let theme = UsineTheme::new(&preset);
            for marks in [theme.colors.info, theme.colors.run_active] {
                let apart = distance(theme.median_color(), marks);
                assert!(apart > 0.08, "{}: {apart:.3}", preset.id());
            }
        }
    }

    /// Catches a theme copied from another file with its ID, which takes the place of the first
    /// one, and an ID that nobody can type in `config.json` or a key binding.
    #[test]
    fn every_theme_has_its_own_plain_id() {
        let mut ids = HashSet::new();
        for preset in first_party() {
            let id = preset.id().to_owned();
            let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
            assert!(!id.is_empty() && id.chars().all(plain), "{id}");
            assert!(ids.insert(id), "{} repeats an ID", preset.name());
        }
    }
}
