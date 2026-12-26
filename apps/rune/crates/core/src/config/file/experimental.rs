//! The `experimental` object of `config.json`: which experimental features are on.

use serde_json::Value;

use super::{ConfigFile, Document, EXPERIMENTAL, Reader};
use crate::config::{Experimental, FLAGS};

impl ConfigFile {
    /// Returns the file's object with the app's `flags` set in it. The other names stay, because a
    /// newer version of the app can know them.
    pub(super) fn render_experimental(&self, flags: Document) -> Document {
        let entries = self.document.get(EXPERIMENTAL).and_then(Value::as_object);
        let mut entries = entries.cloned().unwrap_or_default();
        entries.extend(flags);
        entries
    }
}

impl Reader<'_> {
    pub(super) fn experimental(&mut self) -> Experimental {
        let mut flags = Experimental::default();
        let entries = match self.document.get(EXPERIMENTAL) {
            None => return flags,
            Some(Value::Object(entries)) => entries,
            Some(_) => {
                self.skip_key(EXPERIMENTAL, "an object");
                return flags;
            }
        };
        for flag in FLAGS {
            match entries.get(flag.name()) {
                None => {}
                Some(Value::Bool(on)) => flags.set(*flag, *on),
                Some(_) => self.skipped.push(format!(
                    "{EXPERIMENTAL}.{} (expected `true` or `false`)",
                    flag.name()
                )),
            }
        }
        flags
    }
}
