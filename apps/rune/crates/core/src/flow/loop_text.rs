//! The YAML of a loop, and whether it is what the server stored.

use tracing::info;

use crate::api::types::{ConfigurationEntityKey, ConfigurationRevisionView};

/// The YAML of a loop at one revision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LoopText {
    /// The text as a read of the revision returned it.
    Stored(String),
    /// The text that a save sent. The server can have stored it formatted differently, and the reply
    /// to a write doesn't have the stored text.
    Sent {
        text: String,
        /// The revision in which the save changed the loop. The history has the stored text there. It
        /// is older than the loop's revision if later saves changed nothing.
        saved_in: u64,
    },
}

impl LoopText {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Stored(text) | Self::Sent { text, .. } => text,
        }
    }

    /// Returns the YAML of the loop `name` at the revision `saved`, which a save of `text` made from
    /// the revision with `self`. A save that changes only the formatting makes a revision without a
    /// change of the loop, which then still has the YAML from before.
    pub fn after_save(self, name: &str, text: String, saved: &ConfigurationRevisionView) -> Self {
        let key = ConfigurationEntityKey::new("loop", name);
        if saved.changes.iter().any(|change| change.key == key) {
            return Self::Sent {
                text,
                saved_in: saved.number,
            };
        }
        info!(loop_name = %name, revision = saved.number, "The save didn't change the loop");
        self
    }
}

impl Default for LoopText {
    fn default() -> Self {
        Self::Stored(String::new())
    }
}
