use rune::Chord;
use rune_kit::MenuItem;

/// What the app adds to an item of the kit's `Menu`.
pub trait MenuItemExt {
    /// Shows `chord`, the key that runs the item's command, and tells assistive technology about
    /// it.
    fn chord(self, chord: Option<Chord>) -> Self;

    /// [`Self::chord`] in the item and at the end of its tooltip `help`.
    fn tip(self, help: String, chord: Option<Chord>) -> Self;
}

impl MenuItemExt for MenuItem {
    fn chord(self, chord: Option<Chord>) -> Self {
        match chord {
            Some(chord) => self.shortcut(chord.label()),
            None => self,
        }
    }

    fn tip(self, help: String, chord: Option<Chord>) -> Self {
        self.chord(chord).help(match chord {
            Some(chord) => format!("{help} ({})", chord.label()),
            None => help,
        })
    }
}
