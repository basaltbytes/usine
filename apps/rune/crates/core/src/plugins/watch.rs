//! Reads the scripts when the app starts, when their files change, and when the user asks.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::event::{EventKind, ModifyKind};
use notify::{RecursiveMode, Watcher};
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, timeout_at};
use tracing::{debug, info, warn};

use super::discover::{LIB, PLUGINS, ScriptFolders, is_left_out};
use super::script::USER_ENTRIES;
use super::{PluginFiles, ScriptFiles};
use crate::commands::{BackendEvent, EventSink};
use crate::config::canonicalize_existing;

/// How long the folders must stay as they are. An editor writes a file in several steps.
const QUIET: Duration = Duration::from_millis(100);
/// How long the app waits for that. A build in a plugin's folder can go on writing.
const LONGEST_WAIT: Duration = Duration::from_millis(600);
/// How often the app looks for a replaced folder that the system doesn't report.
const LOOK: Duration = Duration::from_secs(1);

/// Returns every script in the folders, by ID.
pub(super) type Read = dyn Fn(&ScriptFolders) -> BTreeMap<String, ScriptFiles> + Send + Sync;

type OnEvent = Box<dyn FnMut(notify::Result<notify::Event>) + Send>;

/// Makes the watcher that reports to the function.
pub(super) type OpenWatcher =
    dyn Fn(OnEvent) -> notify::Result<Box<dyn Watcher + Send>> + Send + Sync;

pub(super) fn system_watcher(on_event: OnEvent) -> notify::Result<Box<dyn Watcher + Send>> {
    Ok(Box::new(notify::recommended_watcher(on_event)?))
}

/// Reads the scripts in the background until it is dropped.
pub(crate) struct PluginReader {
    reload: mpsc::UnboundedSender<Option<String>>,
}

impl PluginReader {
    pub(crate) fn start(folders: ScriptFolders, sink: Arc<dyn EventSink>) -> Self {
        Self::start_with(
            folders,
            sink,
            Arc::new(ScriptFolders::read),
            Box::new(system_watcher),
        )
    }

    /// Reads the folders with `read`, and watches them with what `open` makes.
    pub(super) fn start_with(
        folders: ScriptFolders,
        sink: Arc<dyn EventSink>,
        read: Arc<Read>,
        open: Box<OpenWatcher>,
    ) -> Self {
        let (reload, requests) = mpsc::unbounded_channel();
        tokio::spawn(run(folders, sink, requests, read, open));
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
    open: Box<OpenWatcher>,
) {
    // Without the folder, the app would miss the first `init.js`.
    if let Err(error) = tokio::fs::create_dir_all(&folders.config).await {
        warn!(folder = %folders.config.display(), %error, "The folder can't be made");
    }
    let (changed, mut changes) = mpsc::unbounded_channel();
    let mut watches = Watches::new(&folders, changed, open.as_ref());
    let mut known = BTreeMap::new();
    let mut cause = Cause::Start;
    loop {
        // Before the read, so that a change during it isn't missed.
        let named = Named::now(&folders.extra).await;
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
            path = first_change(&mut changes, &named, &folders.extra) => {
                watches.lost(path);
                for path in until_quiet(&mut changes).await {
                    watches.lost(path);
                }
                Cause::Change
            }
        };
    }
}

/// Waits for the next change. The path is empty when no watch is lost.
async fn first_change(
    changes: &mut mpsc::UnboundedReceiver<PathBuf>,
    named: &Named,
    extra: &[PathBuf],
) -> PathBuf {
    tokio::select! {
        Some(path) = changes.recv() => path,
        () = named.replaced(extra) => {
            info!("A folder of --plugin-dir was removed or replaced without a report");
            PathBuf::new()
        }
    }
}

/// The device and the inode of each folder that `--plugin-dir` names, or `None` for a missing one.
/// Empty except on macOS, where the system reports no change in a watched folder once the folder
/// above it is gone.
#[derive(PartialEq)]
struct Named(Vec<Option<(u64, u64)>>);

impl Named {
    #[cfg(target_os = "macos")]
    async fn now(extra: &[PathBuf]) -> Self {
        use std::os::unix::fs::MetadataExt as _;

        let mut named = Vec::new();
        for folder in extra {
            let found = tokio::fs::metadata(folder).await.ok();
            named.push(found.map(|found| (found.dev(), found.ino())));
        }
        Self(named)
    }

    #[cfg(not(target_os = "macos"))]
    async fn now(_extra: &[PathBuf]) -> Self {
        Self(Vec::new())
    }

    /// Waits until a path in `extra` leads to another folder than before, or to none.
    async fn replaced(&self, extra: &[PathBuf]) {
        if self.0.is_empty() {
            return std::future::pending().await;
        }
        loop {
            tokio::time::sleep(LOOK).await;
            if Self::now(extra).await != *self {
                return;
            }
        }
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
    watcher: Option<Box<dyn Watcher + Send>>,
    /// Tells the watcher which changes to report.
    roots: watch::Sender<Roots>,
    watched: BTreeMap<PathBuf, RecursiveMode>,
    /// The watch that reports the changes of each folder that `--plugin-dir` names.
    sources: Sources,
}

type Sources = BTreeMap<PathBuf, (PathBuf, RecursiveMode)>;

impl Watches {
    /// Sends the path of each change, except those of files that aren't scripts.
    fn new(
        folders: &ScriptFolders,
        changed: mpsc::UnboundedSender<PathBuf>,
        open: &OpenWatcher,
    ) -> Self {
        let (roots, current) = watch::channel(Roots::now(folders));
        let on_event = move |event: notify::Result<notify::Event>| {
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
            let roots = current.borrow();
            for path in event.paths.into_iter().filter(|path| roots.concern(path)) {
                // An empty path says that something changed, and no folder is gone.
                if changed
                    .send(if gone { path } else { PathBuf::new() })
                    .is_err()
                {
                    return;
                }
            }
        };
        let watcher = open(Box::new(on_event))
            .inspect_err(|error| warn!(%error, "Changes of scripts don't apply by themselves"));
        Self {
            watcher: watcher.ok(),
            roots,
            watched: BTreeMap::new(),
            sources: Sources::new(),
        }
    }

    /// Watches the folders that exist now, and waits for those that `--plugin-dir` names and that
    /// don't exist yet.
    fn follow(&mut self, folders: &ScriptFolders) {
        let Some(watcher) = &mut self.watcher else {
            return;
        };
        let mut refused = BTreeSet::new();
        // A folder can come or go before the watch that would report it starts, so each new watch
        // needs another look. The old watches stay until the new ones are complete.
        let wanted = loop {
            // Before the watches, because a link can lead to another folder than before.
            self.roots.send_replace(Roots::now(folders));
            let wanted = Wanted::now(folders, &refused);
            let missing = wanted.watches.iter();
            let missing: Vec<_> = missing
                .filter(|(folder, mode)| self.watched.get(*folder) != Some(*mode))
                .collect();
            if missing.is_empty() {
                break wanted;
            }
            for (folder, mode) in missing {
                if self.watched.remove(folder).is_some() {
                    unwatch(watcher.as_mut(), folder);
                }
                match watcher.watch(folder, *mode) {
                    Ok(()) => {
                        self.watched.insert(folder.clone(), *mode);
                        // A folder that was gone can be back, and no older watch reported it.
                        refused.clear();
                    }
                    Err(error) => {
                        warn!(folder = %folder.display(), %error, "The folder can't be watched");
                        refused.insert(folder.clone());
                    }
                }
            }
        };
        self.watched.retain(|folder, _| {
            let stays = wanted.watches.contains_key(folder);
            if !stays {
                unwatch(watcher.as_mut(), folder);
            }
            stays
        });
        for (folder, source) in &wanted.sources {
            if self.sources.get(folder) != Some(source) {
                let (watched, mode) = source;
                info!(
                    folder = %folder.display(),
                    watched = %watched.display(),
                    ?mode,
                    "Another watch reports the changes of the folder"
                );
            }
        }
        self.sources = wanted.sources;
    }

    /// Forgets the watch of a folder that is gone, so that a new one with its name gets another. The
    /// system doesn't report the watched folders in a folder that was renamed, so theirs go too.
    fn lost(&mut self, path: PathBuf) {
        // Every path starts with the empty one, which says that no folder is gone.
        if path.as_os_str().is_empty() {
            return;
        }
        let Some(watcher) = &mut self.watcher else {
            return;
        };
        self.watched.retain(|folder, _| {
            let stays = !folder.starts_with(&path);
            if !stays {
                unwatch(watcher.as_mut(), folder);
            }
            stays
        });
    }
}

fn unwatch(watcher: &mut dyn Watcher, folder: &Path) {
    if let Err(error) = watcher.unwatch(folder) {
        debug!(folder = %folder.display(), %error, "The watch was gone already");
    }
}

/// The folders to watch, under their paths without links.
struct Wanted {
    watches: BTreeMap<PathBuf, RecursiveMode>,
    sources: Sources,
}

impl Wanted {
    /// Leaves out the folders in `refused`. In place of a folder that `--plugin-dir` names and that
    /// is missing or refused, this has the closest folder above it.
    fn now(folders: &ScriptFolders, refused: &BTreeSet<PathBuf>) -> Self {
        let found = |folder: &Path| {
            let found = folder.is_dir().then(|| canonicalize_existing(folder));
            found.filter(|folder| !refused.contains(folder))
        };
        let own = [
            (folders.config.clone(), RecursiveMode::NonRecursive),
            (folders.lib(), RecursiveMode::Recursive),
            (folders.plugins(), RecursiveMode::Recursive),
        ];
        let own = own.iter();
        let mut watches: BTreeMap<_, _> = own
            .filter_map(|(folder, mode)| Some((found(folder)?, *mode)))
            .collect();
        let mut sources = Sources::new();
        for folder in &folders.extra {
            // A second look at a folder could give another answer than the first one.
            let mut closest = folder.ancestors();
            let closest = closest.find_map(|above| Some((above, found(above)?)));
            let Some((above, closest)) = closest else {
                continue;
            };
            let mode = if above == folder {
                watches.insert(closest.clone(), RecursiveMode::Recursive);
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            };
            sources.insert(folder.clone(), (closest, mode));
        }
        for source in sources.values_mut() {
            let covers = |(folder, mode): &(&PathBuf, &RecursiveMode)| {
                source.0 == **folder
                    || **mode == RecursiveMode::Recursive && source.0.starts_with(folder)
            };
            match watches.iter().find(covers) {
                Some((folder, mode)) => *source = (folder.clone(), *mode),
                None => {
                    watches.insert(source.0.clone(), source.1);
                }
            }
        }
        Self { watches, sources }
    }
}

/// Where a change can be one of a script. The system reports changes under the paths without links,
/// so these have none.
struct Roots {
    config: PathBuf,
    /// The folders that `--plugin-dir` names.
    extra: Vec<PathBuf>,
    /// The folders that the app reads with their subfolders, except those in `extra`.
    own: [PathBuf; 2],
}

impl Roots {
    fn now(folders: &ScriptFolders) -> Self {
        let extra = folders.extra.iter();
        Self {
            config: canonicalize_existing(&folders.config),
            extra: extra.map(|folder| canonicalize_existing(folder)).collect(),
            own: [folders.lib(), folders.plugins()].map(|folder| canonicalize_existing(&folder)),
        }
    }

    /// Whether a change at `path` can be one of a script. The app writes `config.json` in the
    /// folder `config`, and often. In the folder of a plugin, an install fills `node_modules`.
    /// Beside a folder that doesn't exist yet, anything can change. Another folder can also take the
    /// place of `config` itself.
    fn concern(&self, path: &Path) -> bool {
        if path == self.config || self.extra.iter().any(|folder| folder.starts_with(path)) {
            return true;
        }
        if path.parent() == Some(&self.config) {
            let name = path.file_name().and_then(|name| name.to_str());
            return name.is_some_and(|name| {
                USER_ENTRIES.contains(&name) || name == LIB || name == PLUGINS
            });
        }
        let is_read = |inside: &Path| {
            let mut names = inside.iter();
            !names.any(|name| is_left_out(&name.to_string_lossy()))
        };
        let mut roots = self.extra.iter().chain(&self.own);
        roots.any(|root| path.strip_prefix(root).is_ok_and(is_read))
    }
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

    /// Catches a read for each file of an install, and a folder that isn't watched because it is
    /// in a hidden one.
    #[test]
    fn only_a_file_that_the_app_reads_is_a_change() {
        let folder = tempfile::tempdir().expect("a folder");
        // The system reports changes under the path without links.
        let folder = folder.path().canonicalize().expect("the folder exists");
        let extra = vec![folder.join("work/.cache/node_modules/builds")];
        let roots = Roots::now(&ScriptFolders::new(folder.join("config"), extra));
        for (path, expected) in [
            ("config/init.js", true),
            ("config/config.json", false),
            ("config/lib/runs.js", true),
            ("config/plugins/builds/init.js", true),
            ("config/plugins/builds/node_modules/a/index.js", false),
            ("config/plugins/builds/.git/index", false),
            ("work/.cache/node_modules/builds", true),
            ("work/.cache/node_modules/builds/init.js", true),
            ("work/.cache/node_modules/builds/node_modules/a.js", false),
        ] {
            let changed = roots.concern(&folder.join(path));
            assert_eq!(changed, expected, "{path}");
        }
    }
}
