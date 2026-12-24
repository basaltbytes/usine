//! The note that a script leaves when it blocks the window, for the next launch.

use std::fs;
use std::path::Path;

use serde_json::{Value, json};
use tracing::warn;

use crate::config::{ConfigError, atomic_write};

/// Notes that script `id` blocks the window. The app can stop at any time after this.
pub fn note(path: &Path, id: &str) -> Result<(), ConfigError> {
    atomic_write(path, json!({ "id": id }).to_string().as_bytes())
}

/// Returns the script that blocked the window during the last launch, and removes the note.
pub(crate) fn take(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    if let Err(error) = fs::remove_file(path) {
        warn!(path = %path.display(), %error, "The note about a blocked window stays");
    }
    let note: Value = serde_json::from_str(&text).ok()?;
    note["id"].as_str().map(str::to_owned)
}
