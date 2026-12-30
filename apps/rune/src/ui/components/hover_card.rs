use rune::{Align, El, Key, KeyEvent, Side, Tx};
use rune_kit::HoverCard;

use crate::state::{AppState, CardKind};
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

/// A control whose card has controls of its own. The kit's card and [`mount_hover_card`] open on
/// hover and focus, for reading; this adds the press, and the way into the card and back for the
/// keyboard.
pub(crate) struct CardControl {
    pub kind: CardKind,
    /// The key of the control.
    pub owner: String,
    /// The key of the card.
    pub card: String,
}

impl CardControl {
    /// The key that the kit gives the surface of the card.
    fn surface(&self) -> String {
        rune_kit::headless::hover_card_key(&self.card)
    }

    /// Opens the card when the pointer rests on `control` or the keyboard focuses it. Tab goes from
    /// there into the open card. The caller opens the card on a press, with `HoverCards::show`.
    pub(crate) fn opened_by(&self, control: El) -> El {
        let kind = self.kind;
        let (hovered, focused, owner) =
            (self.owner.clone(), self.owner.clone(), self.owner.clone());
        let (left_for, entered) = (self.surface(), self.surface());
        control
            .key(self.owner.clone())
            .on_hover_change(move |s: &mut AppState, inside, tx: &mut Tx| {
                // `HoverCards` calls `live_only` unless the open card changes.
                if inside {
                    s.hover_cards.enter(kind, &hovered, tx);
                } else {
                    s.hover_cards.leave(kind, &hovered, tx);
                }
            })
            .on_focus_change(move |s: &mut AppState, inside, tx: &mut Tx| {
                if inside && tx.focus_visible() {
                    s.hover_cards.focus(kind, &focused, tx);
                } else if inside || tx.focus_within(&left_for) {
                    tx.live_only();
                } else {
                    s.hover_cards.leave(kind, &focused, tx);
                }
            })
            .chain_on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
                let enters = ev.key == Key::Tab && !ev.mods.shift && !ev.mods.ctrl;
                if !enters || !s.hover_cards.is_open(kind, &owner) {
                    return false;
                }
                tx.focus_next_in(entered.clone(), true);
                true
            })
    }

    /// Mounts the open card, whose first and last controls have the keys `first` and `last`. Escape
    /// and Tab past the last one close it and give the focus back to the control.
    pub(crate) fn mount(
        &self,
        card: HoverCard,
        (first, last): (String, String),
        place: (Side, Align, f32),
        theme: &UsineTheme,
        overlays: &mut Vec<El>,
    ) {
        let start = overlays.len();
        let surface = self.surface();
        let (escaped, hovered) = (surface.clone(), surface);
        let card = card
            .on_hover_tx(move |s: &mut AppState, inside, tx: &mut Tx| {
                let used = tx.focus_visible() && tx.focus_within(&hovered);
                s.hover_cards.hover_card(inside || used, tx);
            })
            .on_escape(move |s: &mut AppState, tx: &mut Tx| {
                if tx.focus_within(&escaped) {
                    s.hover_cards.return_focus();
                } else {
                    s.hover_cards.close();
                }
            });
        mount_hover_card(card, &self.owner, place, theme, overlays);
        if overlays.len() == start {
            return;
        }
        let Some(surface) = overlays.pop() else {
            return;
        };
        let (owner, back) = (self.owner.clone(), self.owner.clone());
        let surface = surface
            .focus_return(self.owner.clone())
            .on_focus_within_change(move |s: &mut AppState, inside, tx: &mut Tx| {
                s.hover_cards
                    .hover_card(inside || tx.focus_within(&owner), tx);
            })
            .chain_on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
                if ev.key != Key::Tab || ev.mods.ctrl {
                    return false;
                }
                if ev.mods.shift && tx.focus_within(&first) {
                    tx.focus(back.clone(), true);
                    return true;
                }
                if !ev.mods.shift && tx.focus_within(&last) {
                    s.hover_cards.return_focus();
                    return true;
                }
                false
            });
        overlays.push(surface);
    }
}
