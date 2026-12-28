//! Reads the scripts when the app starts, when their files change, and when the user asks.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::event::{EventKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use tokio::sync::mpsc;
use tokio::time::{Instant, timeout_at};
use tracing::{debug, info, warn};

use super::discover::{LIB, ScriptFolders, is_left_out};
use super::script::USER_ENTRIES;
use super::{PluginFiles, ScriptFiles};
use crate::commands::{BackendEvent, EventSink};

/// How long the folders must stay as they are. An editor writes a file in several steps.
const QUIET: Duration = Duration::from_millis(100);
/// How long the app waits for that. A build in a plugin's folder can go on writing.
const LONGEST_WAIT: Duration = Duration::from_millis(600);

/// Returns every script in the folders, by ID.
pub(super) type Read = dyn Fn(&ScriptFolders) -> BTreeMap<String, ScriptFiles> + Send + Sync;

/// Reads the scripts in the background until it is dropped.
pub(crate) struct PluginReader {
    reload: mpsc::UnboundedSender<Option<String>>,
}

impl PluginReader {
    pub(crate) fn start(folders: ScriptFolders, sink: Arc<dyn EventSink>) -> Self {
        Self::start_with(folders, sink, Arc::new(ScriptFolders::read))
    }

    /// Reads the folders with `read`.
    pub(super) fn start_with(
        folders: ScriptFolders,
        sink: Arc<dyn EventSink>,
        read: Arc<Read>,
    ) -> Self {
        let (reload, requests) = mpsc::unbounded_channel();
        tokio::spawn(run(folders, sink, requests, read));
        Self { reload }
    }

    /// Reads all scripts again, or one, so that the app starts them again.
    pub(crate) fn reload(&self, id: Option<String>) {
        if self.reload.send(id).is_err() {
            info!("The scripts are not read again: the app stops");
        }
    }
}

/// Why the scripts are read.
enum Cause {
    Start,
    Change,
    /// The user asked for all scripts, or for one.
    Reload(Option<String>),
}

async fn run(
    folders: ScriptFolders,
    sink: Arc<dyn EventSink>,
    mut requests: mpsc::UnboundedReceiver<Option<String>>,
    read: Arc<Read>,
) {
    // Without the folder, the app would miss the first `init.js`.
    if let Err(error) = tokio::fs::create_dir_all(&folders.config).await {
        warn!(folder = %folders.config.display(), %error, "The folder can't be made");
    }
    let (changed, mut changes) = mpsc::unbounded_channel();
    let mut watches = Watches::new(&folders, changed);
    let mut known = BTreeMap::new();
    let mut cause = Cause::Start;
    loop {
        // Before the read, so that a change during it isn't missed.
        watches.follow(&folders);
        let (to_read, read) = (folders.clone(), Arc::clone(&read));
        match tokio::task::spawn_blocking(move || read(&to_read)).await {
            Ok(found) => {
                send(&mut known, found, &cause, sink.as_ref());
            }
            Err(error) => warn!(%error, "The scripts could not be read"),
        }
        cause = tokio::select! {
            request = requests.recv() => match request {
                Some(id) => Cause::Reload(id),
                None => return,
            },
            Some(path) = changes.recv() => {
                watches.lost(path);
                for path in until_quiet(&mut changes).await {
                    watches.lost(path);
                }
                Cause::Change
            }
        };
    }
}

/// Collects the changes until none came for [`QUIET`], or until [`LONGEST_WAIT`] is over.
async fn until_quiet(changes: &mut mpsc::UnboundedReceiver<PathBuf>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let end = Instant::now() + LONGEST_WAIT;
    while Instant::now() < end {
        let quiet = end.min(Instant::now() + QUIET);
        let Ok(Some(path)) = timeout_at(quiet, changes.recv()).await else {
            break;
        };
        paths.push(path);
    }
    paths
}

/// Sends the scripts of `found` that `cause` is about. `known` then has what the app was told, so
/// that a save which a reload of another script came across still arrives with its own change.
fn send(
    known: &mut BTreeMap<String, ScriptFiles>,
    found: BTreeMap<String, ScriptFiles>,
    cause: &Cause,
    sink: &dyn EventSink,
) {
    known.retain(|id, _| {
        let stays = found.contains_key(id);
        if !stays {
            info!(plugin = %id, "Script removed");
            sink.emit(BackendEvent::PluginRemoved(id.clone()));
        }
        stays
    });
    let mut scripts = Vec::new();
    for (id, script) in found {
        let wanted = match cause {
            Cause::Start | Cause::Reload(None) => true,
            Cause::Reload(Some(wanted)) => id == *wanted,
            // The user creates the files of a new plugin one after the other.
            Cause::Change if script.is_incomplete() && !known.contains_key(&id) => {
                info!(plugin = %id, "New plugin left out until it has all its files");
                false
            }
            Cause::Change => known.get(&id) != Some(&script),
        };
        if wanted {
            known.insert(id, script.clone());
            scripts.push(script);
        }
    }
    let complete = matches!(cause, Cause::Start | Cause::Reload(None));
    if complete || !scripts.is_empty() {
        sink.emit(BackendEvent::PluginFilesLoaded(PluginFiles {
            scripts,
            complete,
            restart: matches!(cause, Cause::Reload(_)),
            ..PluginFiles::default()
        }));
    }
}

/// The folders that the system reports changes of.
struct Watches {
    watcher: Option<RecommendedWatcher>,
    watched: BTreeMap<PathBuf, RecursiveMode>,
}

impl Watches {
    /// Sends the path of each change, except those of files that aren't scripts.
    fn new(folders: &ScriptFolders, changed: mpsc::UnboundedSender<PathBuf>) -> Self {
        let config = resolved(&folders.config);
        let extra: Vec<_> = folders
            .extra
            .iter()
            .map(|folder| resolved(folder))
            .collect();
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            let event = match event {
                Ok(event) => event,
                Err(error) => {
                    warn!(%error, "Changes of scripts can be missed");
                    return;
                }
            };
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }
            let gone = matches!(
                event.kind,
                EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
            );
            for path in event
                .paths
                .into_iter()
                .filter(|path| concerns(&config, &extra, path))
            {
                // An empty path says that something changed, and no folder is gone.
                if changed
                    .send(if gone { path } else { PathBuf::new() })
                    .is_err()
                {
                    return;
                }
            }
        });
        let watcher = watcher
            .inspect_err(|error| warn!(%error, "Changes of scripts don't apply by themselves"));
        Self {
            watcher: watcher.ok(),
            watched: BTreeMap::new(),
        }
    }

    /// Watches the folders that exist now, and waits for those that `--plugin-dir` names and that
    /// don't exist yet.
    fn follow(&mut self, folders: &ScriptFolders) {
        // A folder can appear before the watch of the one above it starts.
        while self.watch(wanted(folders)) {}
    }

    /// Watches the folders in `wanted` and no other ones. Returns whether there is a new watch.
    fn watch(&mut self, wanted: BTreeMap<PathBuf, RecursiveMode>) -> bool {
        let Some(watcher) = &mut self.watcher else {
            return false;
        };
        self.watched.retain(|folder, mode| {
            let stays = wanted.get(folder) == Some(mode);
            if !stays {
                unwatch(watcher, folder);
            }
            stays
        });
        let mut is_new = false;
        for (folder, mode) in wanted {
            if self.watched.contains_key(&folder) {
                continue;
            }
            match watcher.watch(&folder, mode) {
                Ok(()) => {
                    self.watched.insert(folder, mode);
                    is_new = true;
                }
                Err(error) => {
                    warn!(folder = %folder.display(), %error, "The folder can't be watched");
                }
            }
        }
        is_new
    }

    /// Forgets the watch of a folder that is gone, so that a new one with its name gets another.
    fn lost(&mut self, path: PathBuf) {
        if self.watched.remove(&path).is_some()
            && let Some(watcher) = &mut self.watcher
        {
            unwatch(watcher, &path);
        }
    }
}

fn unwatch(watcher: &mut RecommendedWatcher, folder: &Path) {
    if let Err(error) = watcher.unwatch(folder) {
        debug!(folder = %folder.display(), %error, "The watch was gone already");
    }
}

/// The folders to watch now. In place of a missing folder that `--plugin-dir` names, this has the
/// closest folder above it.
fn wanted(folders: &ScriptFolders) -> BTreeMap<PathBuf, RecursiveMode> {
    let deep = [folders.lib(), folders.plugins()];
    let deep = deep.iter().chain(&folders.extra);
    let all = deep.map(|folder| (folder, RecursiveMode::Recursive));
    let config = (&folders.config, RecursiveMode::NonRecursive);
    let existing = std::iter::once(config).chain(all);
    let mut wanted: BTreeMap<_, _> = existing
        .filter(|(folder, _)| folder.is_dir())
        .map(|(folder, mode)| (resolved(folder), mode))
        .collect();
    for missing in folders.extra.iter().filter(|folder| !folder.is_dir()) {
        let Some(above) = missing.ancestors().skip(1).find(|above| above.is_dir()) else {
            continue;
        };
        let above = resolved(above);
        let is_watched = wanted.iter().any(|(folder, mode)| {
            above == *folder || *mode == RecursiveMode::Recursive && above.starts_with(folder)
        });
        if !is_watched {
            wanted.insert(above, RecursiveMode::NonRecursive);
        }
    }
    wanted
}

/// The system reports changes under the path without links. Of a path that doesn't exist, only the
/// part that does can have them.
fn resolved(folder: &Path) -> PathBuf {
    let mut above = folder.ancestors();
    let existing = above.find_map(|above| Some((above.canonicalize().ok()?, above)));
    let Some((mut path, above)) = existing else {
        return folder.to_path_buf();
    };
    path.extend(folder.strip_prefix(above).into_iter().flatten());
    path
}

/// Whether a change at `path` can be one of a script. The app writes `config.json` in the folder
/// `config`, and often. In the folder of a plugin, an install fills `node_modules`. Beside a folder
/// that doesn't exist yet, anything can change.
fn concerns(config: &Path, extra: &[PathBuf], path: &Path) -> bool {
    if extra.iter().any(|folder| folder.starts_with(path)) {
        return true;
    }
    if path.parent() == Some(config) {
        let name = path.file_name().and_then(|name| name.to_str());
        return name
            .is_some_and(|name| USER_ENTRIES.contains(&name) || name == LIB || name == "plugins");
    }
    let is_read = |inside: &Path| {
        let mut names = inside.iter();
        !names.any(|name| is_left_out(&name.to_string_lossy()))
    };
    let roots = extra.iter().map(PathBuf::as_path).chain([config]);
    let mut inside = roots
        .filter_map(|root| path.strip_prefix(root).ok())
        .peekable();
    if inside.peek().is_some() {
        return inside.any(is_read);
    }
    let is_beside = |folder: &PathBuf| path.parent().is_some_and(|above| folder.starts_with(above));
    !extra.iter().any(is_beside)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a script that the app reads while an editor still writes it.
    #[tokio::test(start_paused = true)]
    async fn a_burst_of_writes_is_one_change() {
        let (changed, mut changes) = mpsc::unbounded_channel();
        let start = Instant::now();
        let writes = tokio::spawn(async move {
            for _ in 0..5 {
                tokio::time::sleep(Duration::from_millis(80)).await;
                changed.send(PathBuf::new()).expect("the reader waits");
            }
            // The folder stays watched.
            std::future::pending::<()>().await;
            drop(changed);
        });
        assert_eq!(until_quiet(&mut changes).await.len(), 5);
        assert!(start.elapsed() >= Duration::from_millis(5 * 80 + 100));
        writes.abort();
    }

    /// Catches a save that doesn't apply while a build goes on in the folder.
    #[tokio::test(start_paused = true)]
    async fn a_folder_that_is_never_quiet_is_read_too() {
        let (changed, mut changes) = mpsc::unbounded_channel();
        let start = Instant::now();
        let writes = tokio::spawn(async move {
            while changed.send(PathBuf::new()).is_ok() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        assert!(!until_quiet(&mut changes).await.is_empty());
        assert!(start.elapsed() < Duration::from_millis(700));
        writes.abort();
    }

    /// Catches a read for each file of an install or beside a folder that the app waits for, and a
    /// folder that isn't watched because it is in a hidden one.
    #[test]
    fn only_a_file_that_the_app_reads_is_a_change() {
        let config = Path::new("/home/me/.config/usine-rune");
        let extra = [PathBuf::from("/work/.cache/node_modules/builds")];
        for (path, expected) in [
            ("init.js", true),
            ("config.json", false),
            ("lib/runs.js", true),
            ("plugins/builds/init.js", true),
            ("plugins/builds/node_modules/a/index.js", false),
            ("plugins/builds/.git/index", false),
            ("/work/.cache/node_modules/builds", true),
            ("/work/.cache/node_modules/builds/init.js", true),
            ("/work/.cache/node_modules/builds/node_modules/a.js", false),
            ("/work/.cache/node_modules", true),
            ("/work/.cache/node_modules/other", false),
            ("/work/other", false),
        ] {
            let changed = concerns(config, &extra, &config.join(path));
            assert_eq!(changed, expected, "{path}");
        }
    }
}
