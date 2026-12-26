//! The `plugins` object of `config.json`: which scripts are on.

use std::collections::BTreeMap;

use serde_json::Value;

use super::{ConfigFile, Document, PLUGINS, Reader, place};
use crate::config::PluginSettings;

impl ConfigFile {
    /// Returns the file's object with the app's `plugins` set in it. An entry keeps its other keys,
    /// and one that the app can't use stays until the app sets it.
    pub(super) fn render_plugins(&self, plugins: Document) -> Document {
        let entries = self.document.get(PLUGINS).and_then(Value::as_object);
        let mut entries = entries.cloned().unwrap_or_default();
        for (id, settings) in plugins {
            match (entries.get_mut(&id), settings) {
                (Some(Value::Object(entry)), Value::Object(settings)) => entry.extend(settings),
                (_, settings) => {
                    entries.insert(id, settings);
                }
            }
        }
        entries
    }
}

impl Reader<'_> {
    pub(super) fn plugins(&mut self) -> BTreeMap<String, PluginSettings> {
        let entries = match self.document.get(PLUGINS) {
            None => return BTreeMap::new(),
            Some(Value::Object(entries)) => entries,
            Some(_) => {
                self.skip_key(PLUGINS, "an object");
                return BTreeMap::new();
            }
        };
        let mut values = BTreeMap::new();
        for (index, (id, entry)) in entries.iter().enumerate() {
            let problem = match (entry.as_object(), &entry["enabled"]) {
                (None, _) => " (expected an object)",
                (_, Value::Null) => continue,
                (_, Value::Bool(enabled)) => {
                    values.insert(id.clone(), PluginSettings { enabled: *enabled });
                    continue;
                }
                _ => ".enabled (expected `true` or `false`)",
            };
            let place = place(id, index);
            self.skipped.push(format!("{PLUGINS}[{place}]{problem}"));
        }
        values
    }
}
