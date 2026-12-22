//! Keyboard shortcut hints, drawn as one cap per key.

use std::cell::RefCell;
use std::collections::BTreeSet;

use rune::{Chord, Color, El, HelpKey, HelpLook, Icon, KeyPlatform, icon, row, text};

use crate::theme::{UsineTheme, icons};

/// Fits a 24-point control and a 28-point row. Also the width of a cap with one character.
const HEIGHT: f32 = 18.0;
/// Left and right of a word, such as `Esc` or `Ctrl`.
const WORD_PADDING: f32 = 5.0;
const GAP: f32 = 2.0;
/// How much of its ink fills a cap, so that a cap shows on any background its ink shows on.
const FILL: f32 = 0.12;
/// Draws the glyphs of [`glyph`] as tall as the capitals beside them.
const GLYPH: f32 = 11.0;

/// The keys of `chord` as this platform writes them: `⌘` `N` on macOS, `Ctrl` `N` elsewhere.
///
/// Hidden from assistive technology, which reads the shortcut from the control that has it:
/// set it there with [`El::shortcut_hint`].
pub fn keycaps(chord: Chord, theme: &UsineTheme) -> El {
    caps(chord, theme.colors.text_muted, theme)
}

/// [`keycaps`] for a control filled with the accent colour.
pub fn keycaps_on_accent(chord: Chord, theme: &UsineTheme) -> El {
    caps(chord, theme.colors.ink_on_accent, theme)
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

/// The label of `chord` for a control of the kit that takes static text, or `""` without one.
pub fn static_label(chord: Option<Chord>) -> &'static str {
    thread_local! {
        // One entry for each chord that the control had since the app started.
        static LABELS: RefCell<BTreeSet<&'static str>> = const { RefCell::new(BTreeSet::new()) };
    }
    let Some(label) = chord.map(|chord| chord.label()) else {
        return "";
    };
    LABELS.with_borrow_mut(|labels| {
        if let Some(known) = labels.get(label.as_str()) {
            return *known;
        }
        let label: &'static str = Box::leak(label.into_boxed_str());
        labels.insert(label);
        label
    })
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

fn caps(chord: Chord, ink: Color, theme: &UsineTheme) -> El {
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
                .fill(ink.alpha(FILL))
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
