//! The name that the operator is typing to move the highlight of the open filter menu.

use rune::{Key, KeyEvent, Tx, WakeKey};

/// How long Rune waits for the next character before a name starts over, in seconds.
const PAUSE: f64 = 1.0;
/// The time after [`PAUSE`] at which the menu is drawn again, in seconds. A character that arrives
/// exactly at the end of the pause still continues the name.
const MARGIN: f64 = 0.01;
const WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_4E41);

/// Follows Rune's own type selection, which an app can't read.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TypeSelect {
    /// What was typed so far, in lowercase. Empty while no name is being typed.
    prefix: String,
    /// When the last character arrived, in seconds on [`Tx::clock`].
    at: f64,
}

impl TypeSelect {
    /// Takes note of a key that the open menu is about to get.
    pub(crate) fn hears(&mut self, ev: &KeyEvent, tx: &mut Tx) {
        let mods = ev.mods;
        if mods.cmd || mods.ctrl || mods.alt || mods.logo {
            return;
        }
        match &ev.key {
            Key::Text(typed) if !typed.trim().is_empty() => {
                self.expire(tx.clock());
                self.prefix.push_str(&typed.to_lowercase());
                self.at = tx.clock();
                tx.wake_at_key(WAKE, self.at + PAUSE + MARGIN);
            }
            Key::Up | Key::Down | Key::Home | Key::End | Key::PageUp | Key::PageDown
                if !mods.shift =>
            {
                self.prefix.clear();
            }
            _ => {}
        }
    }

    /// Ends the name once the pause is over. Returns whether there was one.
    pub(crate) fn expire(&mut self, now: f64) -> bool {
        let ends = !self.prefix.is_empty() && now - self.at > PAUSE;
        if ends {
            self.prefix.clear();
        }
        ends
    }

    /// Whether `typed` moves the highlight to one of `labels`, either as the next character of the
    /// name or as the first one of a new name, which it becomes after the pause.
    pub(crate) fn finds(&self, labels: &[&str], typed: char) -> bool {
        let next: String = typed.to_lowercase().collect();
        let name = format!("{}{next}", self.prefix);
        !typed.is_whitespace()
            && labels
                .iter()
                .any(|label| starts_with(label, &next) || starts_with(label, &name))
    }
}

/// Whether `label` starts with `prefix`, which is in lowercase.
fn starts_with(label: &str, prefix: &str) -> bool {
    let mut label = label.chars().flat_map(char::to_lowercase);
    prefix.chars().all(|c| label.next() == Some(c))
}
