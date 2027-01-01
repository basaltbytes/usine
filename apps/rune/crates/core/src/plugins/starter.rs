//! Makes what a user needs to start with scripts: `init.js` with an example, and the plugins
//! folder.

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use ring::digest::{SHA256, digest};
use tracing::info;
use usine_rune_plugin_contract as contract;

use super::discover::ScriptFolders;
use super::script::USER_ENTRIES;
use crate::config::atomic_write;

/// What to show in the file manager.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reveal {
    Init,
    PluginsFolder,
}

pub(super) const TYPES_FILE: &str = "usine.d.ts";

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

/// Has an editor complete and check the scripts with the types of [`TYPES_FILE`]. A plugin can have
/// that file too, which would declare the modules twice.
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
  "include": ["usine.d.ts", "init.*", "lib", "plugins"],
  "exclude": ["node_modules", "plugins/*/usine.d.ts"]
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
        refresh_types(&types)?;
        return Ok(found);
    }
    fs::create_dir_all(folder)?;
    if !write_new(&types, &stamped(contract::TYPES))? {
        refresh_types(&types)?;
    }
    write_new(&folder.join("jsconfig.json"), PROJECT)?;
    let init = folder.join(USER_ENTRIES[0]);
    write_new(&init, INIT)?;
    Ok(init)
}

/// Has the types follow the version of the app. A file that the user wrote, edited, or linked
/// stays as it is.
fn refresh_types(path: &Path) -> io::Result<()> {
    if !fs::symlink_metadata(path).is_ok_and(|found| found.is_file()) {
        return Ok(());
    }
    let types = stamped(contract::TYPES);
    match fs::read_to_string(path) {
        Ok(text) if text == types => Ok(()),
        // This replaces the file itself, also when it has become a link by now.
        Ok(text) if is_unedited(&text) => {
            atomic_write(path, types.as_bytes()).map_err(io::Error::other)
        }
        _ => {
            info!(path = %path.display(), "The types stay as they are: the app didn't write them");
            Ok(())
        }
    }
}

/// Adds a first line from which [`is_unedited`] can tell later that the rest is what the app wrote.
fn stamped(text: &str) -> String {
    format!("{}\n{text}", stamp(text))
}

fn stamp(text: &str) -> String {
    let hash = digest(&SHA256, text.as_bytes());
    let hash: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("// usine updates this file until you edit it. sha256:{hash}")
}

fn is_unedited(text: &str) -> bool {
    let lines = text.split_once('\n');
    lines.is_some_and(|(first, rest)| first == stamp(rest))
}

/// Writes `text` unless there is a file or a link already. Returns whether it did.
fn write_new(path: &Path, text: &str) -> io::Result<bool> {
    match fs::File::create_new(path) {
        Ok(mut file) => file.write_all(text.as_bytes()).map(|()| true),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(path: &Path) -> String {
        fs::read_to_string(path).expect("the file")
    }

    /// Catches a reveal that overwrites the user's own script, and one that leaves an editor
    /// with the types of an older version.
    #[test]
    fn a_reveal_writes_an_example_once() {
        let folder = tempfile::tempdir().expect("a folder");
        let config = folder.path().join("usine-rune");
        let folders = ScriptFolders::new(config.clone(), Vec::new());

        let path = prepare(&folders, Reveal::Init).expect("the files");
        assert_eq!(path, config.join("init.js"));
        assert!(read(&path).lines().all(|line| line.starts_with("//")));
        assert!(config.join("jsconfig.json").exists());
        let types = config.join(TYPES_FILE);
        assert!(read(&types).ends_with(contract::TYPES));

        fs::write(&path, "mine").expect("an edit");
        fs::write(&types, stamped("// older\n")).expect("the types of an older version");
        prepare(&folders, Reveal::Init).expect("the same files");
        assert_eq!(read(&path), "mine");
        assert!(read(&types).ends_with(contract::TYPES));
    }

    /// Catches a reveal that destroys what the user wrote beside `init.js`, with or without one.
    #[test]
    fn a_reveal_keeps_every_file_of_the_user() {
        for has_init in [false, true] {
            for mine in [
                "// my own definitions",
                &stamped("// older\n").replace("older", "edited"),
            ] {
                let folder = tempfile::tempdir().expect("a folder");
                let config = folder.path();
                if has_init {
                    fs::write(config.join("init.js"), "mine").expect("init.js");
                }
                for name in [TYPES_FILE, "jsconfig.json"] {
                    fs::write(config.join(name), mine).expect("a file");
                }
                let folders = ScriptFolders::new(config.to_path_buf(), Vec::new());
                prepare(&folders, Reveal::Init).expect("the files");
                for name in [TYPES_FILE, "jsconfig.json"] {
                    assert_eq!(read(&config.join(name)), mine, "{name}, {has_init}");
                }
            }
        }
    }

    /// Catches a reveal that writes through a link to a file somewhere else.
    #[cfg(unix)]
    #[test]
    fn a_reveal_leaves_links_and_what_they_lead_to() {
        for has_init in [false, true] {
            let folder = tempfile::tempdir().expect("a folder");
            let config = folder.path().join("config");
            fs::create_dir(&config).expect("the folder");
            if has_init {
                fs::write(config.join("init.js"), "mine").expect("init.js");
            }
            // Text that the app would refresh in a file of its own.
            let older = stamped("// older\n");
            let shared = folder.path().join("shared.d.ts");
            fs::write(&shared, &older).expect("the shared types");
            let link = config.join(TYPES_FILE);
            std::os::unix::fs::symlink(&shared, &link).expect("a link");

            let folders = ScriptFolders::new(config, Vec::new());
            prepare(&folders, Reveal::Init).expect("the files");
            assert_eq!(read(&shared), older, "{has_init}");
            assert_eq!(fs::read_link(&link).expect("still a link"), shared);
        }
    }
}
