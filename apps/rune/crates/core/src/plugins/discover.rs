//! Reads `init.js` and the plugin folders.
//!
//! The folder of `init.js` also holds `config.json` and `plugins/`, so the app reads two things
//! there and never the whole of it: the script itself, and the folder `lib/`.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use super::{ScriptCode, ScriptFiles, USER, manifest};

const MAX_FILES: usize = 256;
const MAX_FILE_BYTES: u64 = 2 << 20;
const MAX_SCRIPT_BYTES: u64 = 4 << 20;

pub(super) const USER_ENTRIES: [&str; 2] = ["init.js", "init.ts"];
const PLUGIN_ENTRIES: [&str; 4] = ["init.js", "init.ts", "init.jsx", "init.tsx"];
pub(super) const LIB: &str = "lib";
const PLUGINS: &str = "plugins";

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
            .map(|entry| (entry.path(), false));
        let extra = self.extra.iter().map(|folder| (folder.clone(), true));
        // A folder that an option names replaces the installed plugin with its ID.
        let plugins = folders.chain(extra).filter_map(|(folder, from_option)| {
            let script = read_plugin(&folder, from_option)?;
            Some((script.id.clone(), script))
        });
        let mut scripts: BTreeMap<_, _> = plugins.collect();
        if let Some(script) = self.read_user() {
            scripts.insert(USER.to_owned(), script);
        }
        scripts
    }

    fn read_user(&self) -> Option<ScriptFiles> {
        let entry = USER_ENTRIES
            .into_iter()
            .find(|name| exists(&self.config, name))?;
        let mut reader = FolderReader::default();
        let mut code = if is_link(&self.config.join(entry)) {
            Err(format!("{entry} is a link. Move the file here."))
        } else {
            reader.add(&self.config.join(entry), entry.to_owned())
        };
        if is_link(&self.lib()) {
            reader.leave_out(LIB);
        } else {
            code = code.and_then(|()| reader.read_folder(&self.lib(), LIB));
        }
        Some(ScriptFiles {
            id: USER.to_owned(),
            folder: self.config.clone(),
            from_option: false,
            manifest: None,
            code: code.and_then(|()| reader.code(&[entry])),
            notes: reader.notes,
        })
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
fn read_plugin(folder: &Path, from_option: bool) -> Option<ScriptFiles> {
    let id = folder.file_name()?.to_string_lossy().into_owned();
    let has_script = PLUGIN_ENTRIES.iter().any(|name| exists(folder, name));
    let is_plugin = has_script || exists(folder, "plugin.json") || from_option;
    if is_hidden(&id) || !is_plugin {
        return None;
    }
    let mut script = ScriptFiles {
        id,
        folder: folder.to_path_buf(),
        from_option,
        manifest: None,
        code: Ok(ScriptCode::default()),
        notes: Vec::new(),
    };
    script.code = read_code(&mut script);
    Some(script)
}

fn read_code(script: &mut ScriptFiles) -> Result<ScriptCode, String> {
    let folder = script.folder.clone();
    if is_link(&folder) && !script.from_option {
        return Err("The folder is a link. Start usine with --plugin-dir to use it.".to_owned());
    }
    let mut reader = FolderReader::default();
    let read = reader.read_folder(&folder, "");
    script.notes = std::mem::take(&mut reader.notes);
    read?;
    let text = reader.files.get("plugin.json");
    let text = text.ok_or("plugin.json is missing")?;
    let (manifest, unknown) = manifest::check(text, &script.id)?;
    let unknown = unknown.into_iter();
    script
        .notes
        .extend(unknown.map(|field| format!("plugin.json: usine doesn't know {field}")));
    script.manifest = Some(manifest);
    reader.code(&PLUGIN_ENTRIES)
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.')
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
            .map_err(|error| format!("{prefix}: {error}"))?;
        entries.sort_by_key(fs::DirEntry::file_name);
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_hidden(&name) || name == "node_modules" {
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
        let mut text = Vec::new();
        // The limit holds for what is read, because the file can grow after its size is known.
        fs::File::open(file)
            .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_end(&mut text))
            .map_err(|error| format!("{path} can't be read: {error}"))?;
        let bytes = text.len() as u64;
        if bytes > MAX_FILE_BYTES {
            return Err(format!("{path} is larger than 2 MiB"));
        }
        self.bytes += bytes;
        if self.bytes > MAX_SCRIPT_BYTES {
            return Err("The script files are larger than 4 MiB together".to_owned());
        }
        let text = String::from_utf8(text).map_err(|_| format!("{path} isn't UTF-8 text"))?;
        self.files.insert(path, text);
        Ok(())
    }

    /// The files, with the first of `entries` that is there.
    fn code(&mut self, entries: &[&str]) -> Result<ScriptCode, String> {
        let files = std::mem::take(&mut self.files);
        let entry = entries.iter().find(|name| files.contains_key(**name));
        let entry = entry.ok_or_else(|| format!("{} is missing", entries[0]))?;
        Ok(ScriptCode {
            entry: (*entry).to_owned(),
            files,
        })
    }
}
