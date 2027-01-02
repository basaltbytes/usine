//! The scripts of the desktop app: `init.js` and the plugin folders, as they are on disk.
//!
//! The app itself runs them. This module finds, checks, and watches their files.

mod approvals;
pub mod blocked;
mod create;
mod discover;
mod http;
mod manifest;
mod page_id;
mod permissions;
mod script;
mod starter;
#[cfg(test)]
mod tests;
mod text;
mod watch;

use std::collections::{BTreeMap, BTreeSet};

pub use usine_rune_plugin_contract as contract;

pub(crate) use approvals::Approvals;
pub use create::{NewPlugin, NotCreated};
pub use discover::ScriptFolders;
pub use http::{GivenBody, GivenRequest, HttpError, HttpErrorCode, PluginRequest, PluginResponse};
pub(crate) use http::{PluginHttp, TIME_LIMIT};
pub use manifest::{is_app_area, is_script_id};
pub use page_id::{NotAPageId, PageId};
pub use permissions::Permissions;
pub use script::{
    Place, PluginId, PluginSource, RawScript, Refusal, ScriptCode, ScriptFiles, ScriptId,
    ScriptVersion, Unread,
};
pub use starter::Reveal;
pub(crate) use starter::prepare;
pub use text::{cut, one_line};
pub(crate) use watch::PluginReader;

/// The ID of `init.js`, which is the user's own.
pub const USER: &str = "user";
/// What the app calls it.
pub const USER_NAME: &str = "init.js";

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
    /// The hosts that the user approved, by plugin of the plugins folder. Only the first event of a
    /// launch that reads scripts has them.
    pub approvals: Option<BTreeMap<PluginId, Permissions>>,
    /// The script that blocked the window during the last launch. It is now off.
    pub blocked: Option<String>,
}
