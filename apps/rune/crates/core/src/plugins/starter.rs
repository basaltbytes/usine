//! Makes what a user needs to start with scripts: `init.js` with an example, and the plugins
//! folder.

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use usine_rune_plugin_contract as contract;

use super::discover::{ScriptFolders, USER_ENTRIES};

/// What to show in the file manager.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reveal {
    Init,
    PluginsFolder,
}

const TYPES_FILE: &str = "usine.d.ts";

const INIT: &str = r#"// usine runs this file after it starts, and again when you save it.
//
// import { addCommand, addEntry, bindKey } from "@usine/desktop/init";
// import { commands, data } from "@usine/desktop";
//
// addCommand({
//   id: "failed",
//   title: "Show failed runs",
//   key: "mod+shift+u",
//   run: () => commands.run("nav.overview"),
// });
//
// addEntry("status_bar", {
//   id: "failed",
//   position: 35,
//   show: () => {
//     const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
//     return failed.length === 0
//       ? null
//       : { text: `${failed.length} failed`, dot: true, tone: "bad", command: "user.failed" };
//   },
// });
//
// bindKey("mod+u", "user.failed");
"#;

/// Has an editor complete and check the scripts with the types of [`TYPES_FILE`].
const PROJECT: &str = r#"{
  "compilerOptions": {
    "checkJs": true,
    "lib": ["ES2023"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "noEmit": true,
    "strict": true,
    "target": "ES2023",
    "types": []
  },
  "include": ["usine.d.ts", "init.*", "lib", "plugins"]
}
"#;

/// Makes what `reveal` shows when it doesn't exist, and returns its path.
pub(crate) fn prepare(folders: &ScriptFolders, reveal: Reveal) -> io::Result<PathBuf> {
    match reveal {
        Reveal::PluginsFolder => {
            let folder = folders.plugins();
            fs::create_dir_all(&folder)?;
            Ok(folder)
        }
        Reveal::Init => prepare_init(&folders.config),
    }
}

fn prepare_init(folder: &Path) -> io::Result<PathBuf> {
    let types = folder.join(TYPES_FILE);
    let mut paths = USER_ENTRIES.iter().map(|name| folder.join(name));
    if let Some(found) = paths.find(|path| fs::symlink_metadata(path).is_ok()) {
        // The types follow the version of the app.
        if fs::read_to_string(&types).is_ok_and(|text| text != contract::TYPES) {
            fs::write(&types, contract::TYPES)?;
        }
        return Ok(found);
    }
    fs::create_dir_all(folder)?;
    fs::write(&types, contract::TYPES)?;
    write_new(&folder.join("jsconfig.json"), PROJECT)?;
    let init = folder.join(USER_ENTRIES[0]);
    write_new(&init, INIT)?;
    Ok(init)
}

/// Writes `text` unless there is a file already.
fn write_new(path: &Path, text: &str) -> io::Result<()> {
    match fs::File::create_new(path) {
        Ok(mut file) => file.write_all(text.as_bytes()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a reveal that overwrites the user's own script, and one that leaves an editor
    /// without the types.
    #[test]
    fn a_reveal_writes_an_example_once() {
        let folder = tempfile::tempdir().expect("a folder");
        let config = folder.path().join("usine-rune");
        let folders = ScriptFolders::new(config.clone(), Vec::new());

        let path = prepare(&folders, Reveal::Init).expect("the files");
        assert_eq!(path, config.join("init.js"));
        let example = fs::read_to_string(&path).expect("init.js");
        assert!(example.lines().all(|line| line.starts_with("//")));
        assert!(config.join("jsconfig.json").exists());

        fs::write(&path, "mine").expect("an edit");
        fs::write(config.join(TYPES_FILE), "older").expect("the types of an older version");
        prepare(&folders, Reveal::Init).expect("the same files");
        assert_eq!(fs::read_to_string(&path).expect("init.js"), "mine");
        let types = fs::read_to_string(config.join(TYPES_FILE)).expect("the types");
        assert_eq!(types, contract::TYPES);
    }
}
