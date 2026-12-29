//! Reads `init.js` and the plugin folders.
//!
//! The folder of `init.js` also holds `config.json` and `plugins/`, so the app reads two things
//! there and never the whole of it: the script itself, and the folder `lib/`.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use super::script::{
    MANIFEST, PLUGIN_ENTRIES, Place, PluginSource, RawScript, USER_ENTRIES, Unread,
};
use super::{ScriptFiles, USER};

const MAX_FILES: usize = 256;
const MAX_FILE_BYTES: u64 = 2 << 20;
const MAX_SCRIPT_BYTES: u64 = 4 << 20;

pub(super) const LIB: &str = "lib";
pub(super) const PLUGINS: &str = "plugins";

/// Where the app looks for scripts.
#[derive(Clone, Debug)]
pub struct ScriptFolders {
    pub(super) config: PathBuf,
    /// The folders that `--plugin-dir` names.
    pub(super) extra: Vec<PathBuf>,
}

impl ScriptFolders {
    pub fn new(config_dir: PathBuf, extra: Vec<PathBuf>) -> Self {
        Self {
            config: config_dir,
            extra,
        }
    }

    pub(super) fn lib(&self) -> PathBuf {
        self.config.join(LIB)
    }

    pub fn plugins(&self) -> PathBuf {
        self.config.join(PLUGINS)
    }

    /// Reads every script, by ID.
    pub(super) fn read(&self) -> BTreeMap<String, ScriptFiles> {
        let folders = fs::read_dir(self.plugins())
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| (entry.path(), PluginSource::Installed));
        let extra = self.extra.iter();
        let extra = extra.map(|folder| (folder.clone(), PluginSource::LaunchOption));
        // A folder that an option names replaces the installed plugin with its ID.
        let plugins = folders.chain(extra).filter_map(|(folder, source)| {
            let script = read_plugin(&folder, source)?.check();
            Some((script.id().to_owned(), script))
        });
        let mut scripts: BTreeMap<_, _> = plugins.collect();
        if let Some(script) = self.read_user() {
            scripts.insert(USER.to_owned(), script.check());
        }
        scripts
    }

    fn read_user(&self) -> Option<RawScript> {
        let entry = USER_ENTRIES
            .into_iter()
            .find(|name| exists(&self.config, name))?;
        let mut reader = FolderReader::default();
        let mut read = if is_link(&self.config.join(entry)) {
            Err(format!("{entry} is a link. Move the file here."))
        } else {
            reader.add(&self.config.join(entry), entry.to_owned())
        };
        if is_link(&self.lib()) {
            reader.leave_out(LIB);
        } else {
            read = read.and_then(|()| reader.read_folder(&self.lib(), LIB));
        }
        Some(reader.finish(Place::User, read))
    }
}

/// Whether `folder` has a file or a link with this name, also when the link leads nowhere.
fn exists(folder: &Path, name: &str) -> bool {
    fs::symlink_metadata(folder.join(name)).is_ok()
}

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_symlink())
}

/// Returns `None` when the folder isn't a plugin.
fn read_plugin(folder: &Path, source: PluginSource) -> Option<RawScript> {
    let name = folder.file_name()?.to_string_lossy().into_owned();
    let named = source == PluginSource::LaunchOption;
    let has_script = PLUGIN_ENTRIES.iter().any(|name| exists(folder, name));
    if is_hidden(&name) || !(has_script || exists(folder, MANIFEST) || named) {
        return None;
    }
    let mut reader = FolderReader::default();
    let read = if is_link(folder) && !named {
        Err("The folder is a link. Start usine with --plugin-dir to use it.".to_owned())
    } else if folder.is_file() {
        let path = folder.display();
        Err(format!("{path} is a file. --plugin-dir takes a folder."))
    } else {
        reader.read_folder(folder, "")
    };
    let place = Place::Plugin {
        folder: name,
        source,
    };
    Some(reader.finish(place, read))
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// Whether the app reads nothing under this name, whatever it holds.
pub(super) fn is_left_out(name: &str) -> bool {
    is_hidden(name) || name == "node_modules"
}

/// Whether the app reads a file with this name. Type declarations are for editors.
fn is_script_file(name: &str) -> bool {
    let kind = Path::new(name).extension().and_then(|kind| kind.to_str());
    matches!(kind, Some("js" | "jsx" | "ts" | "tsx" | "json")) && !name.ends_with(".d.ts")
}

/// Collects the files of one script, up to the limits.
#[derive(Default)]
struct FolderReader {
    files: BTreeMap<String, String>,
    bytes: u64,
    /// The folders that were read, so that a link can't start a loop.
    seen: HashSet<PathBuf>,
    notes: Vec<String>,
}

impl FolderReader {
    /// Reads the scripts under `folder`, each under its path after `prefix`. Leaves out a link
    /// that leads out of `folder`. A missing folder has no files.
    fn read_folder(&mut self, folder: &Path, prefix: &str) -> Result<(), String> {
        match folder.canonicalize() {
            Ok(root) => self.walk(&root, &root, prefix),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn walk(&mut self, root: &Path, folder: &Path, prefix: &str) -> Result<(), String> {
        if !self.seen.insert(folder.to_path_buf()) {
            return Ok(());
        }
        let mut entries: Vec<_> = fs::read_dir(folder)
            .and_then(Iterator::collect::<io::Result<Vec<_>>>)
            .map_err(|error| match prefix {
                "" => cant_read("The folder", &error),
                prefix => cant_read(prefix, &error),
            })?;
        // The manifest first, so that the app has it when another file can't be read.
        entries.sort_by_key(|entry| {
            let name = entry.file_name();
            (!prefix.is_empty() || name != MANIFEST, name)
        });
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_left_out(&name) {
                continue;
            }
            let path = match prefix {
                "" => name.clone(),
                prefix => format!("{prefix}/{name}"),
            };
            let Ok(target) = entry.path().canonicalize() else {
                self.leave_out(&path);
                continue;
            };
            if !target.starts_with(root) {
                if target.is_dir() || is_script_file(&name) {
                    self.leave_out(&path);
                }
            } else if target.is_dir() {
                self.walk(root, &target, &path)?;
            } else if is_script_file(&name) {
                self.add(&target, path)?;
            }
        }
        Ok(())
    }

    fn leave_out(&mut self, path: &str) {
        self.notes
            .push(format!("{path} is left out: it links out of the folder"));
    }

    fn add(&mut self, file: &Path, path: String) -> Result<(), String> {
        if self.files.len() == MAX_FILES {
            return Err(format!("The folder has more than {MAX_FILES} script files"));
        }
        let text = fs::File::open(file)
            .map_err(|error| cant_read(&path, &error))
            .and_then(|file| read_bounded(file, &path))?;
        self.bytes += text.len() as u64;
        if self.bytes > MAX_SCRIPT_BYTES {
            return Err("The script files are larger than 4 MiB together".to_owned());
        }
        let text = String::from_utf8(text).map_err(|_| format!("{path} isn't UTF-8 text"))?;
        self.files.insert(path, text);
        Ok(())
    }

    fn finish(mut self, place: Place, read: Result<(), String>) -> RawScript {
        let files = match read {
            Ok(()) => Ok(self.files),
            Err(problem) => Err(Unread {
                problem,
                manifest: self.files.remove(MANIFEST),
            }),
        };
        RawScript {
            place,
            files,
            notes: self.notes,
        }
    }
}

/// Reads the file `path`. The limit holds for what is read, because a file can grow after its
/// size is known.
fn read_bounded(file: impl Read, path: &str) -> Result<Vec<u8>, String> {
    let mut text = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut text)
        .map_err(|error| cant_read(path, &error))?;
    if text.len() as u64 > MAX_FILE_BYTES {
        return Err(format!("{path} is larger than 2 MiB"));
    }
    Ok(text)
}

fn cant_read(path: &str, error: &io::Error) -> String {
    format!("{path} can't be read: {error}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a file that grows while the app reads it, and fills the memory.
    #[test]
    fn a_file_without_an_end_is_read_up_to_the_limit() {
        struct Endless(u64);
        impl Read for Endless {
            fn read(&mut self, text: &mut [u8]) -> io::Result<usize> {
                text.fill(b' ');
                self.0 += text.len() as u64;
                assert!(self.0 <= 2 * MAX_FILE_BYTES, "read past the limit");
                Ok(text.len())
            }
        }
        let read = read_bounded(Endless(0), "init.js");
        assert_eq!(read, Err("init.js is larger than 2 MiB".to_owned()));
    }
}
