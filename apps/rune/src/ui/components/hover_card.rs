use rune::{Align, El, Side};
use rune_kit::HoverCard;

use crate::theme::{ThemedOverlay, UsineTheme};

/// Shows `card` beside the element with the key `owner`, at a side of it, aligned with it, and a
/// gap away. The kit wraps the element of a card; this one can be anywhere in the window. See
/// [`HoverCards`](crate::state::HoverCards) for when it opens and closes.
pub(crate) fn mount_hover_card(
    card: HoverCard,
    owner: &str,
    (side, align, gap): (Side, Align, f32),
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let start = overlays.len();
    card.open(true).mount(theme, overlays);
    if overlays.len() > start
        && let Some(surface) = overlays.pop()
    {
        // One card serves several elements, and changes from one to the next at once.
        let surface = surface.instant_changes();
        overlays.push(surface.anchored_fit(owner, side, align, gap));
    }
}
