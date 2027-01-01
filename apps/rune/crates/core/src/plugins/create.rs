//! Creates a plugin that works, from the files of the example `hello`.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;
use tracing::{info, warn};
use usine_rune_plugin_contract as contract;

use super::discover::ScriptFolders;
use super::script::{MANIFEST, Place, PluginSource, RawScript, ScriptId};
use super::starter::TYPES_FILE;

/// The files of the example. In these, `"Hello"` is the name of the plugin, and `"hello"` or the
/// start of a text `"hello.` is its ID.
const EXAMPLE: [(&str, &str); 4] = [
    (
        MANIFEST,
        include_str!("../../../../../../examples/desktop-plugins/hello/plugin.json"),
    ),
    (
        "init.js",
        include_str!("../../../../../../examples/desktop-plugins/hello/init.js"),
    ),
    (
        "jsconfig.json",
        include_str!("../../../../../../examples/desktop-plugins/hello/jsconfig.json"),
    ),
    (
        "AGENTS.md",
        include_str!("../../../../../../examples/desktop-plugins/hello/AGENTS.md"),
    ),
];

/// A plugin to create, with an ID that a plugin can have.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewPlugin {
    id: ScriptId,
    name: String,
}

/// Why the app didn't create a plugin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NotCreated {
    /// There is a plugin with the ID already.
    Exists,
    Failed(String),
}

impl From<io::Error> for NotCreated {
    fn from(error: io::Error) -> Self {
        Self::Failed(error.to_string())
    }
}

impl NewPlugin {
    /// Returns `None` when no plugin can have the ID that comes from `name`.
    pub fn named(name: &str) -> Option<Self> {
        Some(Self {
            id: ScriptId::of_plugin(&Self::id_from(name)).ok()?,
            name: name.trim().to_owned(),
        })
    }

    /// The ID that comes from `name`, which can be empty or one that no plugin can have.
    pub fn id_from(name: &str) -> String {
        let name = name.to_lowercase();
        let words = name.split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit());
        let words: Vec<_> = words.filter(|word| !word.is_empty()).collect();
        words.join("-")
    }

    pub fn id(&self) -> &str {
        self.id.as_str()
    }

    /// The text of each file under its name.
    fn files(&self) -> BTreeMap<String, String> {
        let id = self.id();
        // A JSON text is a JavaScript text too.
        let name = Value::from(self.name.as_str()).to_string();
        let fill = |text: &str| {
            text.replace("\"hello\"", &format!("\"{id}\""))
                .replace("\"hello.", &format!("\"{id}."))
                .replace("\"Hello\"", &name)
        };
        let own = EXAMPLE.map(|(file, text)| (file, fill(text)));
        let generated = [
            (TYPES_FILE, contract::TYPES.to_owned()),
            (SCHEMA_FILE, contract::SCHEMA.to_owned()),
        ];
        let files = own.into_iter().chain(generated);
        files.map(|(file, text)| (file.to_owned(), text)).collect()
    }

    /// Writes the folder of the plugin, and returns its path. After an error there is no folder
    /// that wasn't there before.
    pub(crate) fn create(&self, folders: &ScriptFolders) -> Result<PathBuf, NotCreated> {
        // The app would show such a plugin in place of the new one.
        let mut extra = folders.extra.iter().filter_map(|folder| folder.file_name());
        if extra.any(|name| name == self.id()) {
            return Err(NotCreated::Exists);
        }
        let files = self.files();
        let raw = RawScript {
            place: Place::Plugin {
                folder: self.id().to_owned(),
                source: PluginSource::Installed,
            },
            files: Ok(files.clone()),
            notes: Vec::new(),
        };
        if let Err(refusal) = raw.check().version() {
            return Err(NotCreated::Failed(refusal.words(&self.name)));
        }
        fs::create_dir_all(folders.plugins())?;
        let folder = folders.plugins().join(self.id());
        write_folder(&folder, &files)?;
        info!(plugin = %self.id, folder = %folder.display(), "Plugin created");
        Ok(folder)
    }
}

const SCHEMA_FILE: &str = "usine.schema.json";

/// Makes `folder` with all of `files`, or not at all.
fn write_folder(folder: &Path, files: &BTreeMap<String, String>) -> Result<(), NotCreated> {
    fs::create_dir(folder).map_err(|error| match error.kind() {
        ErrorKind::AlreadyExists => NotCreated::Exists,
        _ => error.into(),
    })?;
    let written = files.iter().try_for_each(|(name, text)| {
        fs::File::create_new(folder.join(name))?.write_all(text.as_bytes())
    });
    if written.is_err()
        && let Err(error) = fs::remove_dir_all(folder)
    {
        warn!(folder = %folder.display(), %error, "The incomplete plugin can't be removed");
    }
    Ok(written?)
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::super::starter::{Reveal, prepare};
    use super::*;

    fn read(folder: &Path) -> BTreeMap<String, String> {
        let files = fs::read_dir(folder).expect("the folder").map(|file| {
            let file = file.expect("a file");
            let text = fs::read_to_string(file.path()).expect("the text");
            (file.file_name().to_string_lossy().into_owned(), text)
        });
        files.collect()
    }

    /// Catches an example with a file that a new plugin doesn't get, and a new plugin with the ID
    /// or the name of the example in place of its own.
    #[test]
    fn a_new_plugin_has_the_files_of_the_example_with_its_own_name() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let mut example = read(&root.join("examples/desktop-plugins/hello"));
        let contract = root.join("apps/rune/crates/plugin-contract");
        for file in [TYPES_FILE, SCHEMA_FILE] {
            let text = fs::read_to_string(contract.join(file)).expect("a generated file");
            example.insert(file.to_owned(), text);
        }
        let hello = NewPlugin::named("Hello").expect("a plugin");
        assert_eq!(hello.files(), example);

        let name = r#"The "hello" `${name}` \ builds"#;
        let folder = tempfile::tempdir().expect("a folder");
        let folders = ScriptFolders::new(folder.path().to_path_buf(), Vec::new());
        let plugin = NewPlugin::named(name).expect("a plugin");
        assert_eq!(plugin.id(), "the-hello-name-builds");
        let created = plugin.create(&folders).expect("the plugin");
        let files = read(&created);
        let manifest: Value = serde_json::from_str(&files[MANIFEST]).expect("JSON");
        assert_eq!(manifest["name"], name);
        assert_eq!(manifest["id"], "the-hello-name-builds");
        for (file, text) in [(MANIFEST, &files[MANIFEST]), ("init.js", &files["init.js"])] {
            for of_example in ["\"hello\"", "\"hello.", "\"Hello\""] {
                assert!(!text.contains(of_example), "{of_example} in {file}");
            }
        }
    }

    /// Catches half a plugin in the folder after an error, which also takes the name.
    #[test]
    fn a_write_that_fails_on_the_third_file_leaves_no_folder() {
        let parent = tempfile::tempdir().expect("a folder");
        let folder = parent.path().join("ci-builds");
        let files = ["a.js", "b.js", "missing/c.js"].map(|file| (file.to_owned(), String::new()));
        let result = write_folder(&folder, &files.into());
        assert!(matches!(result, Err(NotCreated::Failed(_))), "{result:?}");
        assert!(!folder.exists());
    }

    /// Catches a plugin that the app writes and then refuses, and one that `--plugin-dir` hides.
    #[test]
    fn a_plugin_that_could_not_show_is_not_written() {
        let folder = tempfile::tempdir().expect("a folder");
        let extra = vec![PathBuf::from("/elsewhere/ci-builds")];
        let folders = ScriptFolders::new(folder.path().to_path_buf(), extra);
        let create = |name: &str| NewPlugin::named(name).expect("a plugin").create(&folders);
        assert_eq!(create("CI builds"), Err(NotCreated::Exists));
        let long = create("Builds of every repository of the platform");
        assert!(matches!(long, Err(NotCreated::Failed(_))), "{long:?}");
        assert!(!folders.plugins().exists());
    }

    /// Catches an `init.js` that doesn't match `usine.d.ts`, and types that clash with those beside
    /// the `init.js` of the user.
    #[test]
    #[ignore = "requires the path of tsc in USINE_TEST_TSC"]
    fn a_new_plugin_passes_the_type_check() {
        let tsc = crate::env::test_tsc().expect("USINE_TEST_TSC");
        let folder = tempfile::tempdir().expect("a folder");
        let folders = ScriptFolders::new(folder.path().to_path_buf(), Vec::new());
        prepare(&folders, Reveal::Init).expect("init.js");
        let plugin = NewPlugin::named("CI builds").expect("a plugin");
        let created = plugin.create(&folders).expect("the plugin");
        for project in [&created, &folders.config] {
            let mut check = Command::new(&tsc);
            check.args(["--noEmit", "--skipLibCheck", "false", "--project"]);
            let checked = check.arg(project.join("jsconfig.json")).output();
            let checked = checked.expect("tsc runs");
            let errors = String::from_utf8_lossy(&checked.stdout);
            assert!(checked.status.success(), "{}: {errors}", project.display());
        }
    }
}
