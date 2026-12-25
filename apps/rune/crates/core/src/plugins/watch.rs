//! Reads the scripts when the app starts, when their files change, and when the user asks.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::event::{EventKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use super::discover::{LIB, ScriptFolders};
use super::script::USER_ENTRIES;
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

/// Collects the changes until none came for [`QUIET`].
async fn until_quiet(changes: &mut mpsc::UnboundedReceiver<PathBuf>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    while let Ok(Some(path)) = tokio::time::timeout(QUIET, changes.recv()).await {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a script that the app reads while an editor still writes it.
    #[tokio::test(start_paused = true)]
    async fn a_burst_of_writes_is_one_change() {
        let (changed, mut changes) = mpsc::unbounded_channel();
        let start = tokio::time::Instant::now();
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
}
