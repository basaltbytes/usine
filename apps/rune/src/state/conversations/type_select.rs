//! The name that the operator is typing to move the highlight of the open filter menu.

use rune::{Tx, WakeKey};

/// How long the menu waits for the next character before a name starts over, in seconds.
const PAUSE: f64 = 1.0;
/// The time after [`PAUSE`] at which the menu is drawn again, in seconds. A character that arrives
/// exactly at the end of the pause still continues the name.
const MARGIN: f64 = 0.01;
const WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_4E41);

/// Finds entries by name as Rune's lists do: the name moves the highlight to the first label that
/// starts with it, and one letter typed again and again goes through the labels that start with
/// it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TypeSelect {
    /// What was typed so far, in lowercase. Empty while no name is being typed.
    prefix: String,
    /// When the last character arrived, in seconds on [`Tx::clock`].
    at: f64,
}

impl TypeSelect {
    /// Adds `typed` to the name. Returns the index of the label that the highlight moves to from
    /// `current`, or `None` when no label starts with the name.
    pub(crate) fn typed(
        &mut self,
        typed: &str,
        labels: &[&str],
        current: Option<usize>,
        tx: &mut Tx,
    ) -> Option<usize> {
        self.expire(tx.clock());
        self.prefix.push_str(&typed.to_lowercase());
        self.at = tx.clock();
        tx.wake_at_key(WAKE, self.at + PAUSE + MARGIN);

        let repeated = self.repeated();
        let name = repeated.map_or_else(|| self.prefix.clone(), String::from);
        let start = match (repeated, current) {
            (Some(_), Some(current)) => current + 1,
            _ => 0,
        };
        let mut order = (0..labels.len()).map(|step| (start + step) % labels.len());
        order.find(|index| rest_after(labels[*index], &name).is_some())
    }

    /// Starts the name over.
    pub(crate) fn clear(&mut self) {
        self.prefix.clear();
    }

    /// Ends the name once the pause is over. Returns whether there was one.
    pub(crate) fn expire(&mut self, now: f64) -> bool {
        let ends = !self.prefix.is_empty() && now - self.at > PAUSE;
        if ends {
            self.clear();
        }
        ends
    }

    /// The characters, in lowercase, that move the highlight to one of `labels` when they are typed
    /// next.
    pub(crate) fn next_chars(&self, labels: &[&str]) -> Vec<char> {
        let starts = |name: &str| labels.iter().any(|label| rest_after(label, name).is_some());
        let again = self.repeated().filter(|c| starts(&c.to_string()));
        let following = labels
            .iter()
            .filter_map(|label| rest_after(label, &self.prefix)?.next());
        following
            .chain(again)
            .filter(|c| !c.is_whitespace())
            .collect()
    }

    /// The character that the name consists of, when it is only one, typed once or more.
    fn repeated(&self) -> Option<char> {
        let first = self.prefix.chars().next()?;
        self.prefix.chars().all(|c| c == first).then_some(first)
    }
}

/// What follows `name`, which is in lowercase, in a label that starts with it.
fn rest_after<'a>(label: &'a str, name: &str) -> Option<impl Iterator<Item = char> + 'a> {
    let mut rest = label.chars().flat_map(char::to_lowercase);
    name.chars().all(|c| rest.next() == Some(c)).then_some(rest)
}
