//! Entries under an ID, each with the owner that registered it.
//!
//! The app and every script register through the same calls. An entry of one owner covers an
//! earlier one with the same ID, which comes back when the owner leaves.

use crate::state::AppState;

/// Who registered a command, a key binding, or a slot entry.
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
    layers: Vec<Vec<(Owner, T)>>,
}

impl<T> Default for Registry<T> {
    fn default() -> Self {
        Self { layers: Vec::new() }
    }
}

impl<T: Registered> Registry<T> {
    /// Puts `entry` in effect. It replaces the owner's own entry with the same ID, and covers
    /// those of other owners.
    pub fn register(&mut self, owner: Owner, entry: T) {
        let same_id =
            |layer: &&mut Vec<(Owner, T)>| layer.iter().any(|(_, e)| e.id() == entry.id());
        match self.layers.iter_mut().find(same_id) {
            Some(layer) => {
                layer.retain(|(other, _)| *other != owner);
                layer.push((owner, entry));
            }
            None => self.layers.push(vec![(owner, entry)]),
        }
    }

    pub fn unregister(&mut self, owner: &Owner, id: &str) {
        self.retain(|other, entry| other != owner || entry.id() != id);
    }

    pub fn remove_owner(&mut self, owner: &Owner) {
        self.retain(|other, _| other != owner);
    }

    fn retain(&mut self, keep: impl Fn(&Owner, &T) -> bool) {
        for layer in &mut self.layers {
            layer.retain(|(owner, entry)| keep(owner, entry));
        }
        self.layers.retain(|layer| !layer.is_empty());
    }

    /// The entries in effect.
    pub fn iter(&self) -> impl Iterator<Item = &T> {
        let last = self.layers.iter().filter_map(|layer| layer.last());
        last.map(|(_, entry)| entry)
    }

    pub fn get(&self, id: &str) -> Option<&T> {
        self.iter().find(|entry| entry.id() == id)
    }
}

impl AppState {
    /// Removes every command, key binding, and slot entry of `owner`, and puts back what they
    /// covered. A script host calls this before it unloads or reloads a script.
    pub fn remove_owner(&mut self, owner: &Owner) {
        self.commands.remove_owner(owner);
        self.slots.remove_owner(owner);
    }
}
