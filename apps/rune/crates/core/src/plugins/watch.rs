//! Reads the scripts when the app starts, when their files change, and when the user asks.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::event::{EventKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use super::discover::{LIB, ScriptFolders, USER_ENTRIES};
use super::{PluginFiles, ScriptFiles};
use crate::commands::{BackendEvent, EventSink};

/// How long the folders must stay as they are. An editor writes a file in several steps.
const QUIET: Duration = Duration::from_millis(100);

/// Reads the scripts in the background until it is dropped.
pub(crate) struct PluginReader {
    reload: mpsc::UnboundedSender<Option<String>>,
}

impl PluginReader {
    pub(crate) fn start(folders: ScriptFolders, sink: Arc<dyn EventSink>) -> Self {
        let (reload, requests) = mpsc::unbounded_channel();
        tokio::spawn(run(folders, sink, requests));
        Self { reload }
    }

    /// Reads all scripts again, or one, so that the app starts them again.
    pub(crate) fn reload(&self, id: Option<String>) {
        if self.reload.send(id).is_err() {
            debug!("The scripts can't be read again: the app stops");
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
        let to_read = folders.clone();
        match tokio::task::spawn_blocking(move || to_read.read()).await {
            Ok(found) => {
                send(&known, &found, &cause, sink.as_ref());
                known = found;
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
                while let Ok(Some(path)) = tokio::time::timeout(QUIET, changes.recv()).await {
                    watches.lost(path);
                }
                Cause::Change
            }
        };
    }
}

fn send(
    known: &BTreeMap<String, ScriptFiles>,
    found: &BTreeMap<String, ScriptFiles>,
    cause: &Cause,
    sink: &dyn EventSink,
) {
    for id in known.keys().filter(|id| !found.contains_key(*id)) {
        info!(plugin = %id, "Script removed");
        sink.emit(BackendEvent::PluginRemoved(id.clone()));
    }
    let wanted = |script: &&ScriptFiles| match cause {
        Cause::Start | Cause::Reload(None) => true,
        Cause::Reload(Some(id)) => script.id == *id,
        Cause::Change => known.get(&script.id) != Some(script),
    };
    let scripts: Vec<_> = found.values().filter(wanted).cloned().collect();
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
    watched: BTreeSet<PathBuf>,
}

impl Watches {
    /// Sends the path of each change, except those of files that aren't scripts.
    fn new(folders: &ScriptFolders, changed: mpsc::UnboundedSender<PathBuf>) -> Self {
        let config = resolved(&folders.config);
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
                .filter(|path| concerns(&config, path))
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
            watched: BTreeSet::new(),
        }
    }

    /// Watches the folders that exist now.
    fn follow(&mut self, folders: &ScriptFolders) {
        let Some(watcher) = &mut self.watcher else {
            return;
        };
        let deep = [folders.lib(), folders.plugins()];
        let deep = deep.iter().chain(&folders.extra);
        let all = deep.map(|folder| (folder, RecursiveMode::Recursive));
        let config = (&folders.config, RecursiveMode::NonRecursive);
        for (folder, mode) in std::iter::once(config).chain(all) {
            let folder = resolved(folder);
            if !folder.is_dir() || self.watched.contains(&folder) {
                continue;
            }
            match watcher.watch(&folder, mode) {
                Ok(()) => {
                    self.watched.insert(folder);
                }
                Err(error) => {
                    warn!(folder = %folder.display(), %error, "The folder can't be watched");
                }
            }
        }
    }

    /// Forgets the watch of a folder that is gone, so that a new one with its name gets another.
    fn lost(&mut self, path: PathBuf) {
        if self.watched.remove(&path)
            && let Some(watcher) = &mut self.watcher
            && let Err(error) = watcher.unwatch(&path)
        {
            debug!(folder = %path.display(), %error, "The watch was gone already");
        }
    }
}

/// The system reports changes under the path without links.
fn resolved(folder: &Path) -> PathBuf {
    let known = folder.canonicalize();
    known.unwrap_or_else(|_| folder.to_path_buf())
}

/// Whether a change at `path` can be one of a script. The app writes `config.json` in the same
/// folder, and often.
fn concerns(config: &Path, path: &Path) -> bool {
    if path.parent() != Some(config) {
        return true;
    }
    let name = path.file_name().and_then(|name| name.to_str());
    name.is_some_and(|name| USER_ENTRIES.contains(&name) || name == LIB || name == "plugins")
}
