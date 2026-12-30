//! The card beside what the pointer or the keyboard rests on. The kit's `HoverCard` has no timer, so
//! the app opens and closes it.

use rune::{Tx, WakeKey};

const CARD_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_4843);
/// How long the card stays after the pointer left, so that the pointer can go into it.
const LEAVE: f64 = 0.12;

/// What a card is about. The pointer moves between cards of one kind without a delay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CardKind {
    /// The state of a run, in its header.
    RunState,
    /// A row of the sidebar's Running section.
    RunningRow,
    /// Why a pull request can't merge, at its **Merge** button.
    MergeRefusal,
}

impl CardKind {
    /// Seconds that the pointer rests on the element before its card opens.
    fn delay(self) -> f64 {
        match self {
            Self::RunState | Self::MergeRefusal => 0.25,
            Self::RunningRow => 0.35,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Card {
    kind: CardKind,
    /// The key of the element that the card belongs to.
    owner: String,
}

#[derive(Default)]
pub struct HoverCards {
    open: Option<Card>,
    /// What opens or closes next, and when.
    next: Option<(Option<Card>, f64)>,
    /// The element that gets the focus back from its card, which must not open the card again.
    returns_to: Option<String>,
}

impl HoverCards {
    /// The key of the element whose card of `kind` is open.
    pub fn open(&self, kind: CardKind) -> Option<&str> {
        let card = self.open.as_ref().filter(|card| card.kind == kind)?;
        Some(&card.owner)
    }

    pub fn is_open(&self, kind: CardKind, owner: &str) -> bool {
        self.open(kind) == Some(owner)
    }

    /// Opens the card of `owner` after the delay of its `kind`, or at once in place of another one.
    pub fn enter(&mut self, kind: CardKind, owner: &str, tx: &mut Tx) {
        if self.is_open(kind, owner) {
            self.keep(tx);
            return;
        }
        let card = Card {
            kind,
            owner: owner.to_owned(),
        };
        if self.open(kind).is_some() {
            self.open = Some(card);
            self.next = None;
            return;
        }
        self.plan(Some(card), kind.delay(), tx);
    }

    /// Opens the card of `owner` as [`Self::enter`] does, unless the focus comes back from the card.
    pub fn focus(&mut self, kind: CardKind, owner: &str, tx: &mut Tx) {
        if self.returns_to.take().as_deref() == Some(owner) {
            tx.live_only();
            return;
        }
        self.enter(kind, owner, tx);
    }

    /// Closes the open card, whose element gets the focus back.
    pub fn return_focus(&mut self) {
        self.returns_to = self.open.take().map(|card| card.owner);
        self.next = None;
    }

    /// Closes the card of `owner` shortly after the pointer left it.
    pub fn leave(&mut self, kind: CardKind, owner: &str, tx: &mut Tx) {
        if self.is_open(kind, owner) {
            self.plan(None, LEAVE, tx);
            return;
        }
        let waits = |card: &Card| card.kind == kind && card.owner == owner;
        if self
            .next
            .as_ref()
            .is_some_and(|(card, _)| card.as_ref().is_some_and(waits))
        {
            self.next = None;
        }
        tx.live_only();
    }

    /// Keeps the open card while the pointer is on it, and closes it after the pointer left.
    pub fn hover_card(&mut self, inside: bool, tx: &mut Tx) {
        if inside {
            self.keep(tx);
        } else if self.open.is_some() {
            self.plan(None, LEAVE, tx);
        }
    }

    /// Closes the card, and drops the one that waits. Returns whether one was open.
    pub fn close(&mut self) -> bool {
        self.next = None;
        self.returns_to = None;
        self.open.take().is_some()
    }

    /// Opens or closes what is due. Returns whether the view changed.
    pub fn poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        match self.next.take() {
            Some((card, due)) if due <= now => {
                let changed = self.open != card;
                self.open = card;
                changed
            }
            Some((card, due)) => {
                tx.wake_at_key(CARD_WAKE, due);
                self.next = Some((card, due));
                false
            }
            None => false,
        }
    }

    fn keep(&mut self, tx: &mut Tx) {
        self.next = None;
        tx.live_only();
    }

    fn plan(&mut self, card: Option<Card>, delay: f64, tx: &mut Tx) {
        let due = tx.clock() + delay;
        self.next = Some((card, due));
        tx.wake_at_key(CARD_WAKE, due);
        tx.live_only();
    }

    /// Opens the card of `owner` at once, as a press does.
    pub(crate) fn show(&mut self, kind: CardKind, owner: &str) {
        self.next = None;
        self.open = Some(Card {
            kind,
            owner: owner.to_owned(),
        });
    }
}
