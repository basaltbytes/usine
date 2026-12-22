//! The operator's arrangement of the slots, from the `layout` object of `config.json`.

use std::fmt;

use serde_json::{Map, Value};

use super::Slot;

/// A part of the operator's layout that has no effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedEntry {
    /// The slot, and the entry when only that one is skipped.
    part: String,
    reason: SkipReason,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SkipReason {
    NotAnObject,
    UnknownSlot,
    NotAList,
    NotAnId,
    UnknownEntry,
    Repeated,
}

impl fmt::Display for SkippedEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let reason = match self.reason {
            SkipReason::NotAnObject => "not an object",
            SkipReason::UnknownSlot => "no such slot",
            SkipReason::NotAList => "not a list",
            SkipReason::NotAnId => "not an entry ID",
            SkipReason::UnknownEntry => "no such entry",
            SkipReason::Repeated => "listed twice",
        };
        write!(f, "{} ({reason})", self.part)
    }
}

/// A slot, whatever its entries hold.
pub(super) trait Arrange {
    fn has(&self, id: &str) -> bool;
    fn arrange(&mut self, layout: Option<Vec<String>>);
}

impl<T> Arrange for Slot<T> {
    fn has(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    fn arrange(&mut self, layout: Option<Vec<String>>) {
        self.layout = layout;
    }
}

/// Arranges each slot by its list in `config`. A slot without one keeps its default order.
pub(super) fn apply<const N: usize>(
    config: &Value,
    mut slots: [(&str, &mut dyn Arrange); N],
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
    for name in lists.keys() {
        if !slots.iter().any(|(slot, _)| slot == name) {
            skip(format!("\"{name}\""), SkipReason::UnknownSlot);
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
            for item in list {
                let part = format!("{name} {item}");
                match item.as_str() {
                    None => skip(part, SkipReason::NotAnId),
                    Some(id) if ids.iter().any(|seen| seen == id) => {
                        skip(part, SkipReason::Repeated);
                    }
                    Some(id) => {
                        if !slot.has(id) {
                            skip(part, SkipReason::UnknownEntry);
                        }
                        ids.push(id.to_owned());
                    }
                }
            }
            ids
        });
        slot.arrange(ids);
    }
    skipped
}
