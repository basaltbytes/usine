//! The nodes that the user presses.

use rune::{El, Tx};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Link};
use rune_psychoscript::NodeArgs;

use super::{flag, glyph, glyph_of, press, text};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{is_http_or_https_url, open_external_url};

enum Variant {
    Neutral,
    Primary,
    Ghost,
    Danger,
}

fn variant(args: &NodeArgs) -> Result<Option<Variant>, String> {
    let Some(name) = text(args, "variant")? else {
        return Ok(None);
    };
    Ok(Some(match name.as_str() {
        "neutral" => Variant::Neutral,
        "primary" => Variant::Primary,
        "ghost" => Variant::Ghost,
        "danger" => Variant::Danger,
        _ => return Err(format!("there is no variant \"{name}\"")),
    }))
}

fn size(args: &NodeArgs) -> Result<ControlSize, String> {
    Ok(match text(args, "size")?.as_deref() {
        None | Some("regular") => ControlSize::Regular,
        Some("small") => ControlSize::Small,
        Some(name) => return Err(format!("there is no size \"{name}\"")),
    })
}

pub(super) fn button(
    args: &NodeArgs,
    _: Vec<El>,
    label: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let variant = match variant(args)?.unwrap_or(Variant::Neutral) {
        Variant::Neutral => ButtonVariant::Neutral,
        Variant::Primary => ButtonVariant::Contrast,
        Variant::Ghost => ButtonVariant::GhostMuted,
        Variant::Danger => ButtonVariant::Danger,
    };
    let mut button = Button::new(label)
        .variant(variant)
        .control_size(size(args)?)
        .disabled(flag(args, "disabled")?)
        .on_press(press(args).ok_or("it needs onPress")?);
    if let Some(glyph) = glyph_of(args)? {
        button = button.icon(glyph);
    }
    if let Some(help) = text(args, "help")? {
        button = button.help(help);
    }
    Ok(button.build(&theme.kit))
}

pub(super) fn icon_button(
    args: &NodeArgs,
    _: Vec<El>,
    icon: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let variant = match variant(args)?.unwrap_or(Variant::Ghost) {
        Variant::Neutral => IconButtonVariant::Neutral,
        Variant::Primary => IconButtonVariant::Contrast,
        Variant::Ghost => IconButtonVariant::GhostMuted,
        Variant::Danger => IconButtonVariant::Danger,
    };
    let label = text(args, "label")?.filter(|label| !label.trim().is_empty());
    let label = label.ok_or("it needs a label")?;
    let button = IconButton::new(glyph(icon)?)
        .variant(variant)
        .control_size(size(args)?)
        .disabled(flag(args, "disabled")?)
        .label(label.clone())
        .help(label)
        .on_press(press(args).ok_or("it needs onPress")?);
    Ok(button.build(&theme.kit))
}

pub(super) fn link(
    args: &NodeArgs,
    _: Vec<El>,
    label: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let mut link = Link::new(label).control_size(ControlSize::Small);
    let href = text(args, "href")?;
    if let Some(press) = press(args) {
        link = link.on_press(press);
    } else {
        let url = href.ok_or("it needs href or onPress")?;
        if !is_http_or_https_url(&url) {
            return Err("href must be an http or https address".to_owned());
        }
        link = link.on_press(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx));
    }
    if let Some(glyph) = glyph_of(args)? {
        link = link.leading_icon(glyph);
    }
    Ok(link.build(&theme.kit))
}
