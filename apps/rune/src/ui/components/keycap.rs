//! Keyboard shortcut hints, drawn as one cap per key.

use rune::{Chord, Color, El, HelpKey, HelpLook, Icon, KeyPlatform, el, icon, row, text};

use crate::theme::{UsineTheme, icons, ink_over, painted};

/// Fits a 24-point control and a 28-point row. Also the width of a cap with one character.
pub(super) const HEIGHT: f32 = 18.0;
/// Left and right of a word, such as `Esc` or `Ctrl`.
const WORD_PADDING: f32 = 5.0;
const GAP: f32 = 2.0;
/// How much of the color of its text fills a cap, so that a cap shows wherever the text does.
const FILL: f32 = 0.12;
/// Draws the glyphs of [`glyph`] as tall as the capitals beside them.
const GLYPH: f32 = 11.0;

/// The keys of `chord` as this platform writes them: `⌘` `N` on macOS, `Ctrl` `N` elsewhere.
///
/// Hidden from assistive technology, which reads the shortcut from the control that has it:
/// set it there with [`El::shortcut_hint`].
pub fn keycaps(chord: Chord, theme: &UsineTheme) -> El {
    let ink = theme.colors.text_muted;
    caps(chord, ink, theme.ink(ink), theme)
}

/// [`keycaps`] in a row that is selected, on its fill.
pub fn keycaps_on(chord: Chord, fill: Color, theme: &UsineTheme) -> El {
    let ink = theme.colors.text_muted;
    caps(chord, ink, cap_ink(ink, fill), theme)
}

/// [`keycaps`] for a control filled with the accent colour.
pub fn keycaps_on_accent(chord: Chord, theme: &UsineTheme) -> El {
    let ink = theme.colors.ink_on_accent;
    caps(chord, ink, cap_ink(ink, theme.colors.accent), theme)
}

/// [`keycaps`] struck through, for a key that the command `used_by` has instead.
pub fn struck_keycaps(chord: Chord, used_by: &str, theme: &UsineTheme) -> El {
    let line = el()
        .pin(Some(-2.0), Some((HEIGHT - 1.0) / 2.0), Some(-2.0), None)
        .h(1.0)
        .fill(theme.ink(theme.colors.text_muted))
        .a11y_hidden();
    row()
        .role("note")
        .label(chord.label())
        .help(format!("Used by {used_by}"))
        .shrink_by(0.0)
        .child(keycaps(chord, theme).key("keycaps"))
        .child(line)
}

/// Keys, one hint per chord, before the word for what they do.
pub fn key_legend(chords: &[Chord], label: &str, theme: &UsineTheme) -> El {
    let keys: String = chords.iter().map(Chord::label).collect();
    row()
        .role("group")
        .label(format!("{label} {keys}"))
        .gap(6.0)
        .center_y()
        .child(
            row()
                .gap(GAP)
                .children(chords.iter().map(|chord| keycaps(*chord, theme))),
        )
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        )
}

/// The width that [`keycaps`] takes.
pub fn keycaps_width(chord: Chord, theme: &UsineTheme) -> f32 {
    let labels = labels(chord);
    let gaps = GAP * labels.len().saturating_sub(1) as f32;
    let caps = labels.iter().map(|label| {
        if is_word(label) {
            rune::text::measure(label, &[], theme.kit.ty.small_medium, None).0 + 2.0 * WORD_PADDING
        } else {
            HEIGHT
        }
    });
    gaps + caps.sum::<f32>()
}

/// Shows `chord` after the tooltip of `control`, and tells assistive technology about it.
pub fn with_shortcut_help(control: El, chord: Option<Chord>) -> El {
    match chord {
        Some(chord) => control
            .help_keys(labels(chord))
            .shortcut_hint(chord.label()),
        None => control,
    }
}

/// The system tooltip with the caps of [`keycaps`].
pub fn tooltip_look(theme: &UsineTheme) -> HelpLook {
    let look = HelpLook::system(theme.kit.dark);
    look.keycaps(
        theme.colors.text.alpha(FILL),
        theme.colors.text,
        theme.kit.ty.small_medium,
        false,
    )
    .keycap_shape(
        HEIGHT,
        (HEIGHT - GLYPH) / 2.0,
        theme.kit.radius.xs,
        GAP,
        8.0,
    )
    .keycap_icon(glyph)
    .keycap_icon_size(GLYPH)
}

/// `color` as text on a cap of it over an opaque `ground`.
fn cap_ink(color: Color, ground: Color) -> Color {
    ink_over(color, painted(color.alpha(FILL), ground))
}

fn caps(chord: Chord, fill: Color, ink: Color, theme: &UsineTheme) -> El {
    row()
        .gap(GAP)
        .center_y()
        .shrink_by(0.0)
        .dir(rune::Direction::Ltr)
        .a11y_hidden()
        .children(labels(chord).into_iter().map(|label| {
            let cap = row().h(HEIGHT).center();
            let cap = if is_word(&label) {
                cap.px(WORD_PADDING)
            } else {
                cap.w(HEIGHT)
            };
            let label = match glyph(&label) {
                Some(glyph) => icon(glyph, GLYPH).color(ink),
                None => text(label)
                    .font(theme.kit.ty.small_medium)
                    .color(ink)
                    .nowrap()
                    // Capitals sit half a point above the middle of their line.
                    .pt(1.0),
            };
            cap.radius(theme.kit.radius.xs)
                .fill(fill.alpha(FILL))
                .child(label)
        }))
}

fn is_word(label: &str) -> bool {
    label.chars().nth(1).is_some()
}

fn labels(chord: Chord) -> Vec<String> {
    let mut labels = chord.keycaps_on(KeyPlatform::current());
    for label in &mut labels {
        // Few people know the Escape glyph, and Mac keyboards print the word.
        if label == "⎋" {
            "Esc".clone_into(label);
        }
    }
    labels
}

/// The icon for a key whose character is smaller than a capital, or missing, in the UI font.
fn glyph(label: &str) -> Option<&'static Icon> {
    match label {
        "↩" => Some(&icons::KEY_RETURN),
        "↑" => Some(&icons::KEY_UP),
        "↓" => Some(&icons::KEY_DOWN),
        _ => HelpKey::modifier_icon(label),
    }
}
