//! The nodes that only show something.

use rune::{El, row};
use rune_psychoscript::{NodeArgs, Prop};

use super::{flag, glyph, glyph_of, text, tone};
use crate::plugins::snapshots::state_tag;
use crate::slots::Tone;
use crate::theme::UsineTheme;
use crate::ui::components::{Callout, Pill, compact_empty_state, section_heading, status_badge};

const ICON_SIZE: f32 = 14.0;
const MAX_ICON_SIZE: f64 = 256.0;

pub(super) fn icon(
    args: &NodeArgs,
    _: Vec<El>,
    name: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let size = match args.get("size") {
        None => ICON_SIZE,
        Some(Prop::Number(size)) if (1.0..=MAX_ICON_SIZE).contains(size) => *size as f32,
        Some(_) => return Err(format!("size must be a number from 1 to {MAX_ICON_SIZE}")),
    };
    let color = args.color("color").unwrap_or(theme.colors.text_muted);
    let icon = rune::icon(glyph(name)?, size).color(color);
    Ok(match text(args, "label")? {
        Some(label) => icon.role("image").label(label),
        None => icon.a11y_hidden(),
    })
}

pub(super) fn pill(
    args: &NodeArgs,
    _: Vec<El>,
    label: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let color = theme.colors.tone(tone(args)?);
    let mut pill = if flag(args, "code")? {
        Pill::code(label)
    } else {
        Pill::new(label)
    };
    if args.get("tone").is_some() {
        pill = pill.tone(color);
    }
    if let Some(glyph) = glyph_of(args)? {
        pill = pill.icon(glyph, color);
    }
    if flag(args, "compact")? {
        pill = pill.compact();
    }
    Ok(pill.build(theme))
}

pub(super) fn status(
    args: &NodeArgs,
    _: Vec<El>,
    state: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let tag = state_tag(state).ok_or_else(|| format!("there is no state \"{state}\""))?;
    Ok(status_badge(tag, text(args, "label")?.as_deref(), theme))
}

pub(super) fn heading(
    args: &NodeArgs,
    children: Vec<El>,
    title: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let count = match args.get("count") {
        None => None,
        Some(Prop::Number(count)) if *count >= 0.0 && count.fract() == 0.0 => Some(*count as usize),
        Some(_) => return Err("count must be a whole number".to_owned()),
    };
    let trailing = (!children.is_empty()).then(|| row().center_y().gap(8.0).children(children));
    Ok(section_heading(title, count, trailing, theme))
}

pub(super) fn callout(
    args: &NodeArgs,
    children: Vec<El>,
    description: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let mut callout = match tone(args)? {
        Tone::Neutral => Callout::neutral(),
        Tone::Good => Callout::success(),
        Tone::Waiting => Callout::info(),
        Tone::Attention => Callout::warning(),
        Tone::Bad => Callout::danger(),
    };
    if let Some(title) = text(args, "title")? {
        callout = callout.title(title);
    }
    let callout = callout.description(description);
    let callout = children.into_iter().fold(callout, Callout::action);
    Ok(callout.build(&theme.kit))
}

pub(super) fn empty(
    _: &NodeArgs,
    _: Vec<El>,
    message: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    Ok(compact_empty_state(message, theme))
}
