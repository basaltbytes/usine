//! The YAML of a loop, and whether it is what the server stored.

/// The YAML of a loop at one revision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LoopText {
    /// The text as a read of the revision returned it.
    Stored(String),
    /// The text that a save sent. The server can have stored it formatted differently, and the reply
    /// to a write doesn't have the stored text.
    Sent(String),
}

impl LoopText {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Stored(text) | Self::Sent(text) => text,
        }
    }
}

impl Default for LoopText {
    fn default() -> Self {
        Self::Stored(String::new())
    }
}
