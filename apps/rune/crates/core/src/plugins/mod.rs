//! The scripts of the desktop app: `init.js` and the plugin folders, as they are on disk.
//!
//! The app itself runs them. This module finds, checks, and watches their files.

pub mod blocked;
mod discover;
mod manifest;
mod starter;
#[cfg(test)]
mod tests;
mod watch;

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

pub use usine_rune_plugin_contract as contract;
use usine_rune_plugin_contract::Manifest;

pub use discover::ScriptFolders;
pub use manifest::{full_id, is_app_area, is_script_id};
pub use starter::Reveal;
pub(crate) use starter::prepare;
pub(crate) use watch::PluginReader;

/// The ID of `init.js`, which is the user's own.
pub const USER: &str = "user";

/// What the app read about its scripts. A field that didn't change is empty.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginFiles {
    /// The scripts that are new or changed.
    pub scripts: Vec<ScriptFiles>,
    /// Whether `scripts` holds every script. The first read and each full reload send all.
    pub complete: bool,
    /// Whether each of `scripts` starts again, changed or not.
    pub restart: bool,
    /// Every script that `config.json` turns off.
    pub disabled: Option<BTreeSet<String>>,
    /// The script that blocked the window during the last launch. It is now off.
    pub blocked: Option<String>,
}

/// One script on disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptFiles {
    /// The name of the plugin's folder, or [`USER`].
    pub id: String,
    pub folder: PathBuf,
    /// Whether `--plugin-dir` named the folder.
    pub from_option: bool,
    /// What `plugin.json` holds. `init.js` has none, and neither has a plugin with a wrong one.
    pub manifest: Option<Manifest>,
    /// The code, or why the app can't use the script.
    pub code: Result<ScriptCode, String>,
    /// What the app left out while it read the folder.
    pub notes: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScriptCode {
    /// The file that runs first.
    pub entry: String,
    /// The text of each file under its path in the folder.
    pub files: BTreeMap<String, String>,
}

impl ScriptFiles {
    /// What the app calls the script.
    pub fn name(&self) -> &str {
        match &self.manifest {
            Some(manifest) => &manifest.name,
            None if self.id == USER => "init.js",
            None => &self.id,
        }
    }

    pub fn version(&self) -> Option<&str> {
        self.manifest.as_ref().map(|found| found.version.as_str())
    }
}
