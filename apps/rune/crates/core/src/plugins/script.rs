//! A script as the app found it, and a version of it that the app can run.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use usine_rune_plugin_contract::{Contributes, VERSION};

use super::manifest::{self, Checked};
use super::{Permissions, USER, USER_NAME, is_app_area, is_script_id};
use crate::config::is_id_like;

pub(super) const USER_ENTRIES: [&str; 2] = ["init.js", "init.ts"];
pub(super) const PLUGIN_ENTRIES: [&str; 4] = ["init.js", "init.ts", "init.jsx", "init.tsx"];
pub(super) const MANIFEST: &str = "plugin.json";

/// The ID of a script that the app can run: the name of a plugin's folder, or [`USER`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptId(String);

impl ScriptId {
    pub fn user() -> Self {
        Self(USER.to_owned())
    }

    /// Whether this is `init.js`, whose ID no plugin can have.
    pub fn is_users(&self) -> bool {
        self.0 == USER
    }

    pub(super) fn of_plugin(id: &str) -> Result<Self, String> {
        PluginId::try_from(id.to_owned()).map(|PluginId(id)| Self(id))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The ID in `config.json` of what the script calls `id`.
    pub fn full(&self, id: &str) -> String {
        format!("{}.{id}", self.0)
    }
}

impl fmt::Display for ScriptId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// The ID of a plugin: the name of its folder, which is none that usine uses.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct PluginId(String);

impl TryFrom<String> for PluginId {
    type Error = String;

    fn try_from(id: String) -> Result<Self, String> {
        if [USER, "usine"].contains(&id.as_str()) || is_app_area(&id) {
            return Err(format!("id can't be {id}, because usine uses it"));
        }
        if !is_script_id(&id) {
            return Err(manifest::not_an_id("id"));
        }
        Ok(Self(id))
    }
}

impl fmt::Display for PluginId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Where a script is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    /// `init.js`, or `init.ts`, in the app's configuration folder.
    User,
    Plugin {
        /// The name of the folder.
        folder: String,
        source: PluginSource,
    },
}

/// How the app knows a plugin's folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PluginSource {
    /// It is in the plugins folder.
    Installed,
    /// `--plugin-dir` named it.
    LaunchOption,
}

impl Place {
    fn id(&self) -> &str {
        match self {
            Self::User => USER,
            Self::Plugin { folder, .. } => folder,
        }
    }
}

/// The files of a script as they are on disk. [`Self::check`] says whether the app can run them.
#[derive(Clone, Debug)]
pub struct RawScript {
    pub place: Place,
    /// The text of each file under its path in the folder, or why the app didn't read them.
    pub files: Result<BTreeMap<String, String>, Unread>,
    /// What the app left out while it read the folder.
    pub notes: Vec<String>,
}

/// A folder that the app didn't read to its end.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unread {
    pub problem: String,
    /// The text of `plugin.json`, when the app could read that file.
    pub manifest: Option<String>,
}

/// One script on disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptFiles {
    place: Place,
    version: Result<Arc<ScriptVersion>, Refused>,
    notes: Vec<String>,
}

/// A version of a script that the app can run: its code, with the manifest and the place that it
/// came with. [`RawScript::check`] is the only way to one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptVersion {
    id: ScriptId,
    declares: Declares,
    code: ScriptCode,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Declares {
    /// `init.js` registers what it adds while it runs.
    InCode,
    Plugin {
        about: About,
        contributes: Box<Contributes>,
        permissions: Permissions,
        source: PluginSource,
    },
}

/// What a plugin calls itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct About {
    pub name: String,
    pub version: String,
}

/// Files that the app can't run.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Refused {
    /// `None` when `plugin.json` can't be read, and for `init.js`.
    manifest: Option<Box<ReadManifest>>,
    reason: Refusal,
}

/// What `plugin.json` says of a plugin that the app can't run.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ReadManifest {
    about: About,
    /// `None` for another version of the contract, which can have another form.
    contributes: Option<Box<Contributes>>,
}

/// Why the app can't run a script.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    Files(String),
    /// This file isn't there. The plugin can be one that the user still writes.
    Missing(String),
    /// The plugin is for this other version of the contract.
    Contract(String),
}

/// The files of a script, with the one that runs first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptCode {
    entry: String,
    files: BTreeMap<String, String>,
}

impl ScriptCode {
    /// Starts with the first of `entries` that `files` has.
    pub fn new(entries: &[&str], files: BTreeMap<String, String>) -> Result<Self, Refusal> {
        let entry = entries.iter().find(|name| files.contains_key(**name));
        let entry = entry.ok_or_else(|| match entries.first() {
            Some(first) => Refusal::Missing((*first).to_owned()),
            None => Refusal::Files("The script has no file to start with".to_owned()),
        })?;
        Ok(Self {
            entry: (*entry).to_owned(),
            files,
        })
    }

    pub fn entry(&self) -> &str {
        &self.entry
    }

    /// The text of each file under its path in the folder.
    pub fn files(&self) -> &BTreeMap<String, String> {
        &self.files
    }
}

impl RawScript {
    pub fn check(self) -> ScriptFiles {
        let Self {
            place,
            files,
            mut notes,
        } = self;
        let version = match (&place, files) {
            (Place::User, Err(unread)) => Err(Refused::unnamed(Refusal::Files(unread.problem))),
            (Place::Plugin { folder, .. }, Err(unread)) => Err(refuse_unread(folder, unread)),
            (Place::User, Ok(files)) => match ScriptCode::new(&USER_ENTRIES, files) {
                Ok(code) => Ok(ScriptVersion {
                    id: ScriptId::user(),
                    declares: Declares::InCode,
                    code,
                }),
                Err(reason) => Err(Refused::unnamed(reason)),
            },
            (Place::Plugin { folder, source }, Ok(files)) => {
                check_plugin(folder, *source, files, &mut notes)
            }
        };
        ScriptFiles {
            place,
            version: version.map(Arc::new),
            notes,
        }
    }
}

/// Refuses a plugin for the file that the app couldn't read, and keeps what its manifest says.
fn refuse_unread(folder: &str, unread: Unread) -> Refused {
    let Unread { problem, manifest } = unread;
    let checked = manifest.and_then(|text| manifest::check(&text, folder).ok());
    let manifest = checked.map(|checked| match checked {
        Checked::Ours {
            about, contributes, ..
        } => ReadManifest {
            about,
            contributes: Some(contributes),
        },
        Checked::OtherContract { about, .. } => ReadManifest {
            about,
            contributes: None,
        },
    });
    Refused {
        manifest: manifest.map(Box::new),
        reason: Refusal::Files(problem),
    }
}

fn check_plugin(
    folder: &str,
    source: PluginSource,
    files: BTreeMap<String, String>,
    notes: &mut Vec<String>,
) -> Result<ScriptVersion, Refused> {
    let missing = || Refused::unnamed(Refusal::Missing(MANIFEST.to_owned()));
    let text = files.get(MANIFEST).ok_or_else(missing)?;
    let wrong = |problem| Refused::unnamed(Refusal::Files(problem));
    let checked = manifest::check(text, folder).map_err(wrong)?;
    let (id, about, contributes, permissions) = match checked {
        Checked::Ours {
            id,
            about,
            contributes,
            permissions,
            unknown,
        } => {
            let unknown = unknown.into_iter();
            notes.extend(unknown.map(|field| format!("{MANIFEST}: usine doesn't know {field}")));
            (id, about, contributes, permissions)
        }
        Checked::OtherContract { about, contract } => {
            return Err(Refused {
                manifest: Some(Box::new(ReadManifest {
                    about,
                    contributes: None,
                })),
                reason: Refusal::Contract(contract),
            });
        }
    };
    match ScriptCode::new(&PLUGIN_ENTRIES, files) {
        Ok(code) => Ok(ScriptVersion {
            id,
            declares: Declares::Plugin {
                about,
                contributes,
                permissions,
                source,
            },
            code,
        }),
        Err(reason) => Err(Refused {
            manifest: Some(Box::new(ReadManifest {
                about,
                contributes: Some(contributes),
            })),
            reason,
        }),
    }
}

impl Refused {
    fn unnamed(reason: Refusal) -> Self {
        Self {
            manifest: None,
            reason,
        }
    }
}

impl Refusal {
    /// The refusal of the script `name`, for its user.
    pub fn words(&self, name: &str) -> String {
        match self {
            Self::Files(problem) => problem.clone(),
            Self::Missing(file) => format!("{file} is missing"),
            Self::Contract(theirs) => {
                format!("{name} requires contract {theirs}. This version of usine has {VERSION}.")
            }
        }
    }
}

impl ScriptFiles {
    /// The name of the plugin's folder, which can be one that no plugin may have, or [`USER`].
    pub fn id(&self) -> &str {
        self.place.id()
    }

    pub fn is_users(&self) -> bool {
        self.place == Place::User
    }

    /// The version that these files are, or why the app can't run them.
    pub fn version(&self) -> Result<&Arc<ScriptVersion>, &Refusal> {
        self.version.as_ref().map_err(|refused| &refused.reason)
    }

    /// Whether the folder lacks a file that every plugin has.
    pub(super) fn is_incomplete(&self) -> bool {
        matches!(self.version(), Err(Refusal::Missing(_)))
    }

    /// What the app left out of the folder.
    pub fn notes(&self) -> &[String] {
        &self.notes
    }

    fn about(&self) -> Option<&About> {
        match &self.version {
            Ok(version) => version.about(),
            Err(refused) => refused.manifest.as_ref().map(|read| &read.about),
        }
    }

    /// What `plugin.json` declares, also when the app can't run the plugin. `None` for `init.js`,
    /// and when the app can't read the declarations.
    pub fn contributes(&self) -> Option<&Contributes> {
        match &self.version {
            Ok(version) => version.contributes(),
            Err(refused) => refused.manifest.as_ref()?.contributes.as_deref(),
        }
    }

    /// Whether a plugin in this folder can have a command with the full ID `command`, whatever its
    /// `plugin.json` declares. `false` for `init.js`, and for a folder with a name that no plugin
    /// may have.
    pub fn can_declare(&self, command: &str) -> bool {
        let Ok(id) = ScriptId::of_plugin(self.id()) else {
            return false;
        };
        let own = command
            .strip_prefix(id.as_str())
            .and_then(|rest| rest.strip_prefix('.'));
        own.is_some_and(is_script_id) && is_id_like(command)
    }

    /// What the app calls the script.
    pub fn name(&self) -> &str {
        match self.about() {
            Some(about) => &about.name,
            None if self.is_users() => USER_NAME,
            None => self.id(),
        }
    }

    /// The version in `plugin.json`.
    pub fn number(&self) -> Option<&str> {
        self.about().map(|about| about.version.as_str())
    }
}

impl ScriptVersion {
    pub fn id(&self) -> &ScriptId {
        &self.id
    }

    /// What this version calls itself.
    pub fn name(&self) -> &str {
        self.about().map_or(USER_NAME, |about| &about.name)
    }

    /// The version in its `plugin.json`.
    pub fn number(&self) -> Option<&str> {
        self.about().map(|about| about.version.as_str())
    }

    pub fn code(&self) -> &ScriptCode {
        &self.code
    }

    /// Whether `other` starts with the same file, and has the same `plugin.json` and the same
    /// files at `paths`. A path without a file counts too.
    pub fn is_same_at(&self, other: &Self, paths: &BTreeSet<String>) -> bool {
        let same = |path: &str| self.code.files.get(path) == other.code.files.get(path);
        self.id == other.id
            && self.declares == other.declares
            && self.code.entry == other.code.entry
            && same(MANIFEST)
            && paths.iter().all(|path| same(path))
    }

    /// What `plugin.json` declares, or `None` for `init.js`.
    pub fn contributes(&self) -> Option<&Contributes> {
        match &self.declares {
            Declares::InCode => None,
            Declares::Plugin { contributes, .. } => Some(contributes),
        }
    }

    /// The hosts in `egress` of `plugin.json`, or `None` for `init.js`, which can call any host.
    pub fn permissions(&self) -> Option<&Permissions> {
        match &self.declares {
            Declares::InCode => None,
            Declares::Plugin { permissions, .. } => Some(permissions),
        }
    }

    /// Where the app found the plugin, or `None` for `init.js`.
    pub fn source(&self) -> Option<PluginSource> {
        match &self.declares {
            Declares::InCode => None,
            Declares::Plugin { source, .. } => Some(*source),
        }
    }

    fn about(&self) -> Option<&About> {
        match &self.declares {
            Declares::InCode => None,
            Declares::Plugin { about, .. } => Some(about),
        }
    }
}
