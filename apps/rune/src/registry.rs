//! Entries under an ID, each with the owner that registered it.
//!
//! The app and every script register through the same calls. An entry of one owner covers an
//! earlier one with the same ID, which comes back when the owner leaves.

use crate::state::AppState;
use crate::ui::app_settings;

/// Who registered a command, a key binding, a slot entry, or a theme.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Owner {
    App,
    /// A script or plugin, by its name.
    Script(String),
}

pub(crate) trait Registered {
    fn id(&self) -> &str;
}

/// The entries of one kind, in the order their IDs were first registered.
pub(crate) struct Registry<T> {
    /// The entries of each ID. The last one is in effect and covers the others. Never empty.
    layers: Vec<Vec<Layer<T>>>,
    /// How many entries were ever registered.
    registered: u64,
}

struct Layer<T> {
    owner: Owner,
    entry: T,
    /// Its place among all registrations.
    place: u64,
}

impl<T> Default for Registry<T> {
    fn default() -> Self {
        Self {
            layers: Vec::new(),
            registered: 0,
        }
    }
}

impl<T: Registered> Registry<T> {
    /// Puts `entry` in effect. It replaces the owner's own entry with the same ID, and covers
    /// those of other owners.
    pub fn register(&mut self, owner: Owner, entry: T) {
        let id_layers = self.layers.iter().position(|layers| {
            let mut layers = layers.iter();
            layers.any(|layer| layer.entry.id() == entry.id())
        });
        self.registered += 1;
        let layer = Layer {
            owner,
            entry,
            place: self.registered,
        };
        match id_layers {
            Some(id) => {
                self.layers[id].retain(|other| other.owner != layer.owner);
                self.layers[id].push(layer);
            }
            None => self.layers.push(vec![layer]),
        }
    }

    pub fn unregister(&mut self, owner: &Owner, id: &str) {
        self.retain(|other, entry| other != owner || entry.id() != id);
    }

    pub fn remove_owner(&mut self, owner: &Owner) {
        self.retain(|other, _| other != owner);
    }

    fn retain(&mut self, keep: impl Fn(&Owner, &T) -> bool) {
        for layers in &mut self.layers {
            layers.retain(|layer| keep(&layer.owner, &layer.entry));
        }
        self.layers.retain(|layers| !layers.is_empty());
    }

    fn in_effect(&self) -> impl Iterator<Item = &Layer<T>> {
        self.layers.iter().filter_map(|layers| layers.last())
    }

    /// The entries in effect, in the order their IDs were first registered.
    pub fn iter(&self) -> impl Iterator<Item = &T> {
        self.in_effect().map(|layer| &layer.entry)
    }

    /// The entries in effect that cover another one.
    pub fn covering(&self) -> impl Iterator<Item = &T> {
        let covering = self.layers.iter().filter(|layers| layers.len() > 1);
        covering.filter_map(|layers| layers.last().map(|layer| &layer.entry))
    }

    /// The entries in effect, in the order they were registered themselves. One that covers an
    /// earlier entry doesn't take its place.
    pub fn by_registration(&self) -> impl Iterator<Item = &T> {
        let mut layers: Vec<_> = self.in_effect().collect();
        layers.sort_by_key(|layer| layer.place);
        layers.into_iter().map(|layer| &layer.entry)
    }

    /// Every entry with this ID, the covered ones too.
    pub fn layers(&self, id: &str) -> impl Iterator<Item = &T> {
        let layers = self.layers.iter().flatten();
        layers.map(|l| &l.entry).filter(move |e| e.id() == id)
    }

    pub fn get(&self, id: &str) -> Option<&T> {
        self.iter().find(|entry| entry.id() == id)
    }
}

impl AppState {
    /// Removes every command, key binding, slot entry, and theme of `owner`, and puts back what they
    /// covered. A script host calls this before it unloads or reloads a script.
    pub fn remove_owner(&mut self, owner: &Owner) {
        self.commands.remove_owner(owner);
        self.slots.remove_owner(owner);
        self.remove_themes(owner);
        app_settings::close_without_rows(self);
    }
}
