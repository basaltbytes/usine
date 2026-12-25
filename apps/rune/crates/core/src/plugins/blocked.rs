//! The note that a script leaves when it blocks the window, for the next launch.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use serde_json::{Value, json};
use tracing::{info, warn};

use crate::config::{ConfigError, atomic_write};

/// Notes that script `id` blocks the window. The app can stop at any time after this.
pub fn note(path: &Path, id: &str) -> Result<(), ConfigError> {
    atomic_write(path, json!({ "id": id }).to_string().as_bytes())
}

/// Returns the script that the note names. The note stays until [`acknowledge`].
pub(crate) fn read(path: &Path) -> Option<String> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return None,
        Err(error) => {
            warn!(path = %path.display(), %error, "The note about a blocked window can't be read");
            return None;
        }
    };
    let note = serde_json::from_str::<Value>(&text).ok();
    let id = note.and_then(|note| Some(note["id"].as_str()?.to_owned()));
    if id.is_none() {
        warn!(path = %path.display(), "The note about a blocked window names no script");
        remove(path);
    }
    id
}

/// Removes the note about script `id`, once `config.json` has it off.
pub(crate) fn acknowledge(path: &Path, id: &str) {
    if read(path).as_deref() == Some(id) {
        info!(plugin = %id, "The script that blocked the window is off in config.json");
        remove(path);
    }
}

fn remove(path: &Path) {
    if let Err(error) = fs::remove_file(path) {
        warn!(path = %path.display(), %error, "The note about a blocked window stays");
    }
}
