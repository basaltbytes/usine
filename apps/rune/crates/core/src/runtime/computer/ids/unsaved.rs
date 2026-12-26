//! The changes of computer IDs that aren't in `computer-ids.json` yet.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::Ids;

/// A change of the entry of one connection in `computer-ids.json`. No entry, `None`, is the ID of
/// this installation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct IdChange {
    before: Option<String>,
    after: Option<String>,
    /// The name for which the file has the connection, or `None` when no connection has the name of
    /// this entry anymore.
    from: Option<String>,
}

/// What the app couldn't save yet.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::runtime::computer) struct Unsaved {
    changes: BTreeMap<String, IdChange>,
    /// The new names of connections by their old ones, for each edit of `config.json` since the app
    /// can't read the IDs, oldest first.
    renames: Vec<BTreeMap<String, String>>,
}

impl Unsaved {
    pub(in crate::runtime::computer) fn is_empty(&self) -> bool {
        self.changes.is_empty() && self.renames.is_empty()
    }

    pub(super) fn has(&self, connection: &str) -> bool {
        self.changes.contains_key(connection)
    }

    /// Gives `connection` another ID.
    pub(super) fn renew(&mut self, connection: &str, id: String, saved: &Ids) {
        let (_, from) = self.take(connection, saved);
        self.put(connection, Some(id), from, saved.get(connection));
    }

    /// Gives connections their new names, which `renames` has by their old ones.
    pub(super) fn rename(&mut self, renames: &BTreeMap<String, String>, saved: &Ids) {
        self.move_ids(renames, saved, |to| saved.get(to));
    }

    /// Keeps the new names of connections until [`Self::resolve_renames`].
    pub(super) fn rename_later(&mut self, renames: BTreeMap<String, String>) {
        self.renames.push(renames);
    }

    /// Makes changes of the renames, now that the app knows the `saved` IDs. An ID that is already
    /// there for a new name is one that the app never saw, so it is a conflict.
    pub(super) fn resolve_renames(&mut self, saved: &Ids) {
        for renames in std::mem::take(&mut self.renames) {
            self.move_ids(&renames, saved, |_| None);
        }
    }

    /// Moves the IDs of connections to their new names, for which the file is `expected` to have an
    /// ID.
    fn move_ids<'a>(
        &mut self,
        renames: &BTreeMap<String, String>,
        saved: &Ids,
        expected: impl Fn(&str) -> Option<&'a String>,
    ) {
        // Two connections can swap their names, so this takes every ID before it puts one back.
        let taken: Vec<_> = renames
            .iter()
            .map(|(from, to)| (to, self.take(from, saved)))
            .collect();
        for (to, (id, from)) in taken {
            self.put(to, id, from, expected(to));
        }
        self.drop_finished();
    }

    /// Takes the ID of `connection`, and returns it with the name that the file has for it.
    fn take(&mut self, connection: &str, saved: &Ids) -> (Option<String>, String) {
        let id = saved.get(connection);
        let entry = self.changes.entry(connection.to_owned());
        let change = entry.or_insert_with(|| IdChange {
            before: id.cloned(),
            after: id.cloned(),
            from: None,
        });
        let from = change.from.take();
        let from = from.unwrap_or_else(|| connection.to_owned());
        (change.after.take(), from)
    }

    /// Gives `connection` an ID. A connection that changes again before a save keeps what the file
    /// is expected to have.
    fn put(
        &mut self,
        connection: &str,
        id: Option<String>,
        from: String,
        expected: Option<&String>,
    ) {
        let entry = self.changes.entry(connection.to_owned());
        let change = entry.or_insert_with(|| IdChange {
            before: expected.cloned(),
            after: None,
            from: None,
        });
        change.after = id;
        change.from = Some(from);
    }

    /// Drops the entries that change nothing: one that is back at its start, and an old name whose
    /// connection has no change.
    fn drop_finished(&mut self) {
        let moved = self.changes.iter().filter_map(|(name, change)| {
            let from = change.from.as_ref()?;
            (from != name).then(|| from.clone())
        });
        let moved: BTreeSet<_> = moved.collect();
        self.changes.retain(|name, change| match &change.from {
            Some(from) => from != name || change.before != change.after,
            None => moved.contains(name),
        });
    }

    /// Returns whether `found` has neither the ID from before the change of `connection` nor the one
    /// after it.
    fn conflicts(&self, connection: &str, found: &Ids) -> bool {
        let change = self.changes.get(connection);
        change.is_some_and(|change| {
            let there = found.get(connection);
            there.is_some() && there != change.before.as_ref() && there != change.after.as_ref()
        })
    }

    /// Returns the connections with changes in groups. The changes of one group depend on each
    /// other: a rename takes the ID from the old name, which another connection can have by now, and
    /// gives it to the new one.
    fn groups(&self) -> Vec<BTreeSet<String>> {
        let mut groups: Vec<BTreeSet<String>> = Vec::new();
        for (name, change) in &self.changes {
            let mut group = BTreeSet::from([name.clone()]);
            group.extend(change.from.clone());
            let (others, related): (Vec<_>, Vec<_>) = groups
                .into_iter()
                .partition(|other| other.is_disjoint(&group));
            groups = others;
            group.extend(related.into_iter().flatten());
            groups.push(group);
        }
        groups
    }

    /// Splits off the groups of changes that conflict with `found`, and returns them with the
    /// connections of the conflicts.
    pub(super) fn split_conflicts(&mut self, found: &Ids) -> (Self, Vec<String>) {
        let mut conflicting = Self::default();
        let mut conflicts = Vec::new();
        for group in self.groups() {
            let Some(name) = group.iter().find(|name| self.conflicts(name, found)) else {
                continue;
            };
            conflicts.push(name.clone());
            for name in &group {
                conflicting.changes.extend(self.changes.remove_entry(name));
            }
        }
        (conflicting, conflicts)
    }

    /// Makes the changes in `ids`.
    pub(super) fn apply_to(&self, ids: &mut Ids) {
        for (connection, change) in &self.changes {
            match &change.after {
                Some(id) => ids.insert(connection.clone(), id.clone()),
                None => ids.remove(connection),
            };
        }
    }

    /// Gives `connection` the ID that `found` has for it, if that conflicts with its change. Other
    /// connections keep their changes. Returns whether there was a conflict.
    pub(super) fn settle(&mut self, connection: &str, found: &Ids) -> bool {
        let Some(change) = self.changes.get(connection) else {
            return false;
        };
        let Some(from) = change.from.clone() else {
            return false;
        };
        let there = found.get(connection);
        let has_new_name = there.is_some() && there != change.before.as_ref();
        if !self.conflicts(connection, found) && !self.conflicts(&from, found) {
            return false;
        }
        if has_new_name {
            self.changes.remove(connection);
        } else {
            // The file is from before the rename, so its ID is under the old name.
            let id = found.get(&from).cloned();
            if let Some(old) = self.changes.get_mut(&from) {
                old.before.clone_from(&id);
            }
            if let Some(change) = self.changes.get_mut(connection) {
                change.after = id;
            }
        }
        self.drop_finished();
        true
    }
}
