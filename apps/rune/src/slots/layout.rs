//! The operator's arrangement of the slots, from the `layout` object of `config.json`.

use std::fmt;

use serde_json::{Map, Value};
use usine_rune_core::config::is_id_like;

use super::{REST, Slot};
use crate::commands::json_type;
use crate::registry::Owner;

/// A part of the operator's layout that has no effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedEntry {
    /// The slot, and the entry when only that one is skipped.
    part: String,
    reason: SkipReason,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum SkipReason {
    NotAnObject,
    UnknownSlot,
    NotAList,
    NotAnId,
    /// The entry with this ID.
    UnknownEntry(String),
    Repeated,
}

impl SkippedEntry {
    /// The entry that isn't registered, when that is what is wrong.
    pub(crate) fn unknown_entry(&self) -> Option<&str> {
        match &self.reason {
            SkipReason::UnknownEntry(id) => Some(id),
            _ => None,
        }
    }
}

impl fmt::Display for SkippedEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let reason = match &self.reason {
            SkipReason::NotAnObject => "not an object",
            SkipReason::UnknownSlot => "no such slot",
            SkipReason::NotAList => "not a list",
            SkipReason::NotAnId => "not an entry ID",
            SkipReason::UnknownEntry(_) => "no such entry",
            SkipReason::Repeated => "listed twice",
        };
        write!(f, "{} ({reason})", self.part)
    }
}

/// A slot, whatever its entries hold.
pub(crate) trait AnySlot {
    fn arrange(&mut self, layout: Option<Vec<String>>);
    /// The IDs in the layout that no entry has.
    fn unknown(&self) -> Vec<&str>;
    fn remove_owner(&mut self, owner: &Owner);
}

impl<T> AnySlot for Slot<T> {
    fn arrange(&mut self, layout: Option<Vec<String>>) {
        self.layout = layout;
    }

    fn unknown(&self) -> Vec<&str> {
        let ids = self.layout.iter().flatten().map(String::as_str);
        ids.filter(|id| *id != REST && self.entries.get(id).is_none())
            .collect()
    }

    fn remove_owner(&mut self, owner: &Owner) {
        self.entries.remove_owner(owner);
    }
}

pub(super) fn unresolved<const N: usize>(
    slots: [(&str, &mut dyn AnySlot); N],
) -> Vec<SkippedEntry> {
    let mut skipped = Vec::new();
    for (name, slot) in slots {
        skipped.extend(slot.unknown().into_iter().map(|id| {
            let (part, reason) = if is_id_like(id) {
                (
                    format!("{name} \"{id}\""),
                    SkipReason::UnknownEntry(id.to_owned()),
                )
            } else {
                (format!("{name}, a string"), SkipReason::NotAnId)
            };
            SkippedEntry { part, reason }
        }));
    }
    skipped
}

/// Arranges each slot by its list in `config`. A slot without one keeps its default order.
/// Returns the parts that can never work.
pub(super) fn apply<const N: usize>(
    config: &Value,
    mut slots: [(&str, &mut dyn AnySlot); N],
) -> Vec<SkippedEntry> {
    let mut skipped = Vec::new();
    let mut skip = |part: String, reason| skipped.push(SkippedEntry { part, reason });
    let none = Map::new();
    let lists = match config {
        Value::Null => &none,
        Value::Object(lists) => lists,
        _ => {
            skip("\"layout\"".to_owned(), SkipReason::NotAnObject);
            &none
        }
    };
    for (index, name) in lists.keys().enumerate() {
        if !slots.iter().any(|(slot, _)| slot == name) {
            let part = if is_id_like(name) {
                format!("\"{name}\"")
            } else {
                format!("layout[{index}], a string")
            };
            skip(part, SkipReason::UnknownSlot);
        }
    }
    for (name, slot) in &mut slots {
        let list = match lists.get(*name) {
            None | Some(Value::Null) => None,
            Some(Value::Array(list)) => Some(list),
            Some(_) => {
                skip(format!("\"{name}\""), SkipReason::NotAList);
                None
            }
        };
        let ids = list.map(|list| {
            let mut ids: Vec<String> = Vec::new();
            for (index, item) in list.iter().enumerate() {
                let part = match item.as_str() {
                    Some(id) if id == REST || is_id_like(id) => format!("{name} \"{id}\""),
                    _ => format!("{name}[{index}], {}", json_type(item)),
                };
                match item.as_str() {
                    None => skip(part, SkipReason::NotAnId),
                    Some(id) if ids.iter().any(|seen| seen == id) => {
                        skip(part, SkipReason::Repeated);
                    }
                    Some(id) => ids.push(id.to_owned()),
                }
            }
            ids
        });
        slot.arrange(ids);
    }
    skipped
}
