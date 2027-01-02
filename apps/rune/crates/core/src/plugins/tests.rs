use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use notify::{EventKind, RecursiveMode, Watcher};
use serde_json::Value;
use tokio::sync::mpsc;

use super::*;
use crate::commands::{BackendEvent, EventSink};

static MANIFEST: LazyLock<String> = LazyLock::new(|| declares("{}"));

/// The manifest of the plugin `builds`, which has `contributes`.
fn declares(contributes: &str) -> String {
    let version = contract::VERSION;
    format!(
        r#"{{ "id": "builds", "name": "Builds", "version": "0.1.0", "contract": "{version}", "contributes": {contributes} }}"#
    )
}

/// The plugin `builds` with this `egress`, checked as the app checks what it read from disk.
pub(super) fn with_egress(egress: &Value) -> ScriptFiles {
    let mut manifest: Value = serde_json::from_str(&MANIFEST).expect("JSON");
    manifest["egress"] = egress.clone();
    let files = [
        ("plugin.json", manifest.to_string()),
        ("init.js", String::new()),
    ];
    let raw = RawScript {
        place: Place::Plugin {
            folder: "builds".to_owned(),
            source: PluginSource::Installed,
        },
        files: Ok(BTreeMap::from(
            files.map(|(path, text)| (path.to_owned(), text)),
        )),
        notes: Vec::new(),
    };
    raw.check()
}

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().expect("a folder")).expect("the folder");
    fs::write(path, text).expect("the file");
}

fn read(root: &Path) -> BTreeMap<String, ScriptFiles> {
    ScriptFolders::new(root.to_path_buf(), Vec::new()).read()
}

fn paths(script: &ScriptFiles) -> Vec<&str> {
    let files = code(script).files().keys();
    files.map(String::as_str).collect()
}

fn code(script: &ScriptFiles) -> &ScriptCode {
    script.version().expect("the script can start").code()
}

fn problem(script: &ScriptFiles) -> String {
    let refusal = script.version().expect_err("the script can't start");
    refusal.words(script.name())
}

/// Catches a script that gets the connections in `config.json`, or the code of a plugin.
#[test]
fn init_js_brings_only_itself_and_lib() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    write(root, "config.json", r#"{ "connections": [] }"#);
    write(root, "init.js", "import './lib/a.js'");
    write(root, "init.ts", "");
    write(root, "other.js", "");
    write(root, "lib/a.js", "");
    write(root, "lib/deep/b.ts", "");
    write(root, "lib/types.d.ts", "");
    write(root, "lib/notes.md", "");
    write(root, "plugins/builds/plugin.json", &MANIFEST);
    write(root, "plugins/builds/init.js", "");
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("config.json"), root.join("lib/config.json"))
        .expect("a link");

    let scripts = read(root);
    let user = &scripts[USER];
    assert_eq!(paths(user), ["init.js", "lib/a.js", "lib/deep/b.ts"]);
    assert_eq!(code(user).entry(), "init.js");
    if cfg!(unix) {
        let note = "lib/config.json is left out: it links out of the folder";
        assert_eq!(user.notes(), [note]);
    }
    assert_eq!(paths(&scripts["builds"]), ["init.js", "plugin.json"]);
}

/// Catches a folder that slows the start down, or that fills the memory.
#[test]
fn a_folder_over_a_limit_is_refused() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    write(root, "plugins/builds/plugin.json", &MANIFEST);
    write(root, "plugins/builds/init.js", "");
    let large = " ".repeat((2 << 20) + 1);
    write(root, "plugins/builds/large.js", &large);
    assert_eq!(
        problem(&read(root)["builds"]),
        "large.js is larger than 2 MiB"
    );
    for name in ["large.js", "more.js", "init.js"] {
        write(root, &format!("plugins/builds/{name}"), &large[1..]);
    }
    assert_eq!(
        problem(&read(root)["builds"]),
        "The script files are larger than 4 MiB together"
    );
    fs::remove_dir_all(root.join("plugins/builds")).expect("the folder goes");
    write(root, "plugins/builds/plugin.json", &MANIFEST);
    for index in 0..257 {
        write(root, &format!("plugins/builds/{index}.js"), "");
    }
    write(root, "plugins/builds/init.js", "");
    assert_eq!(
        problem(&read(root)["builds"]),
        "The folder has more than 256 script files"
    );
    assert_eq!(read(root)["builds"].name(), "Builds");
}

/// Catches a plugin that vanishes from the list when its files are wrong, and a folder that isn't
/// one and shows an error.
#[test]
fn a_wrong_plugin_says_what_is_missing() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    write(root, "plugins/builds/init.js", "");
    write(root, "plugins/notes/readme.md", "");
    write(root, "plugins/.git/init.js", "");
    let scripts = read(root);
    assert_eq!(scripts.keys().collect::<Vec<_>>(), ["builds"]);
    assert_eq!(problem(&scripts["builds"]), "plugin.json is missing");

    fs::remove_file(root.join("plugins/builds/init.js")).expect("the script goes");
    write(root, "plugins/builds/plugin.json", &MANIFEST);
    let script = &read(root)["builds"];
    assert_eq!(problem(script), "init.js is missing");
    assert_eq!((script.name(), script.number()), ("Builds", Some("0.1.0")));
}

/// Catches `--plugin-dir` that starts the installed version of the same plugin.
#[test]
fn a_folder_of_the_command_line_replaces_the_installed_one() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    for root in [&config.path().join("plugins"), work.path()] {
        write(root, "builds/plugin.json", &MANIFEST);
        write(root, "builds/init.js", "");
    }
    let extra = work.path().join("builds");
    let folders = ScriptFolders::new(config.path().to_path_buf(), vec![extra.clone()]);
    let script = &folders.read()["builds"];
    let version = script.version().expect("the script can start");
    assert_eq!(version.source(), Some(PluginSource::LaunchOption));
}

/// Catches a plugin whose wrong manifest the app only checks when it is given as text, and one
/// where a second command silently takes the place of the first.
#[test]
fn a_wrong_manifest_on_disk_stops_the_plugin() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    let with = |commands: &str| declares(&format!(r#"{{ "commands": {commands} }}"#));
    let command = r#"{ "id": "open", "title": "Open" }"#;
    write(root, "plugins/builds/init.js", "");
    for (manifest, expected) in [
        ("{", "plugin.json isn't JSON: "),
        (
            with(r#"[{ "id": "open" }]"#).as_str(),
            "contributes.commands[0].title is missing",
        ),
        (
            with(&format!("[{command}, {command}]")).as_str(),
            "contributes.commands[1].id is used twice: open",
        ),
    ] {
        write(root, "plugins/builds/plugin.json", manifest);
        let problem = problem(&read(root)["builds"]);
        assert!(problem.starts_with(expected), "{problem}");
    }
    write(
        root,
        "plugins/builds/plugin.json",
        &with(&format!("[{command}]")),
    );
    assert!(read(root)["builds"].version().is_ok());
}

/// Catches a plugin that starts although the app would ask too many entries of it in each frame, or
/// although one of its entries hides another.
#[test]
fn a_plugin_on_disk_declares_at_most_32_entries() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    write(root, "plugins/builds/init.js", "");
    let declare = |slot: &str, entries: &[String]| {
        let manifest = declares(&format!(
            r#"{{ "slots": {{ "{slot}": [{}] }} }}"#,
            entries.join(",")
        ));
        write(root, "plugins/builds/plugin.json", &manifest);
    };
    let titled = r#", "title": "Queue""#;
    for (slot, path, fields) in [
        ("status_bar", ".status_bar", ""),
        ("sidebar", ".sidebar", titled),
        ("inspector.agent", r#"["inspector.agent"]"#, titled),
        ("inspector.worker", r#"["inspector.worker"]"#, titled),
    ] {
        let entry = |at: usize| format!(r#"{{ "id": "e{at}"{fields} }}"#);
        let mut entries: Vec<_> = (0..32).map(entry).collect();
        declare(slot, &entries);
        assert!(read(root)["builds"].version().is_ok(), "{slot}");
        entries.push(entry(32));
        declare(slot, &entries);
        assert_eq!(
            problem(&read(root)["builds"]),
            format!("contributes.slots{path} has more than 32 items")
        );
        declare(slot, &[entry(0), entry(0)]);
        assert_eq!(
            problem(&read(root)["builds"]),
            format!("contributes.slots{path}[1].id is used twice: e0")
        );
    }
}

/// Catches a link in place of `init.js`, `lib`, or a plugin's folder, which brings in files from
/// anywhere on the computer.
#[cfg(unix)]
#[test]
fn a_link_in_place_of_a_script_or_its_folder_is_not_followed() {
    use std::os::unix::fs::symlink;

    let elsewhere = tempfile::tempdir().expect("a folder");
    write(elsewhere.path(), "init.js", "secret");
    write(elsewhere.path(), "plugin.json", &MANIFEST);
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    write(root, "init.js", "");
    symlink(elsewhere.path(), root.join("lib")).expect("a link");
    fs::create_dir(root.join("plugins")).expect("the folder");
    symlink(elsewhere.path(), root.join("plugins/builds")).expect("a link");

    let scripts = read(root);
    assert_eq!(paths(&scripts[USER]), ["init.js"]);
    assert_eq!(
        scripts[USER].notes(),
        ["lib is left out: it links out of the folder"]
    );
    assert_eq!(
        problem(&scripts["builds"]),
        "The folder is a link. Start usine with --plugin-dir to use it."
    );
    assert_eq!(scripts["builds"].name(), "builds");

    fs::remove_file(root.join("init.js")).expect("the script goes");
    symlink(elsewhere.path().join("init.js"), root.join("init.js")).expect("a link");
    assert_eq!(
        problem(&read(root)[USER]),
        "init.js is a link. Move the file here."
    );
}

struct Sink(mpsc::UnboundedSender<BackendEvent>);

impl EventSink for Sink {
    fn is_visible(&self) -> bool {
        true
    }

    fn emit(&self, event: BackendEvent) {
        assert!(self.0.send(event).is_ok(), "the test still listens");
    }
}

async fn next(events: &mut mpsc::UnboundedReceiver<BackendEvent>) -> BackendEvent {
    let event = tokio::time::timeout(Duration::from_secs(5), events.recv()).await;
    event.expect("an event in time").expect("the reader runs")
}

async fn next_files(events: &mut mpsc::UnboundedReceiver<BackendEvent>) -> PluginFiles {
    match next(events).await {
        BackendEvent::PluginFilesLoaded(files) => files,
        event => panic!("not files: {event:?}"),
    }
}

/// Catches a save that applies only after a restart, also in folders that the user makes while the
/// app runs, and a read that sends scripts that nobody changed.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_sends_the_script_that_changed() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path().join("usine-rune");
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(root.clone(), Vec::new());
    let reader = PluginReader::start(folders, Arc::new(Sink(sent)));
    let first = next_files(&mut events).await;
    assert!(first.complete && first.scripts.is_empty());

    write(&root, "init.js", "1");
    let files = next_files(&mut events).await;
    assert_eq!(files.scripts[0].id(), USER);
    assert!(!files.complete && !files.restart);

    let installed = config.path().join("builds");
    write(&installed, "plugin.json", &MANIFEST);
    write(&installed, "init.js", "1");
    fs::create_dir(root.join("plugins")).expect("the folder");
    fs::rename(&installed, root.join("plugins/builds")).expect("an install");
    let files = next_files(&mut events).await;
    assert_eq!(files.scripts.len(), 1);
    assert_eq!(files.scripts[0].name(), "Builds");

    write(&root, "plugins/builds/init.js", "2");
    let files = next_files(&mut events).await;
    assert_eq!(code(&files.scripts[0]).files()["init.js"], "2");

    reader.reload(Some("builds".to_owned()));
    let files = next_files(&mut events).await;
    assert!(files.restart && files.scripts.len() == 1);

    fs::remove_dir_all(root.join("plugins")).expect("the folder goes");
    let gone = next(&mut events).await;
    assert!(matches!(&gone, BackendEvent::PluginRemoved(id) if id == "builds"));
}

/// A reader of `folders` that calls `before` with the number of each read, from 1.
fn start_counted(
    folders: ScriptFolders,
    sent: mpsc::UnboundedSender<BackendEvent>,
    before: impl Fn(usize) + Send + Sync + 'static,
) -> (PluginReader, Arc<AtomicUsize>) {
    let reads = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&reads);
    let read = move |folders: &ScriptFolders| {
        before(counted.fetch_add(1, Ordering::SeqCst) + 1);
        folders.read()
    };
    let open = Box::new(watch::system_watcher);
    let reader = PluginReader::start_with(folders, Arc::new(Sink(sent)), Arc::new(read), open);
    (reader, reads)
}

/// Waits until the reader hasn't read for longer than it waits for a burst of changes to end.
async fn settled(reads: &AtomicUsize) -> usize {
    loop {
        let before = reads.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(500)).await;
        if reads.load(Ordering::SeqCst) == before {
            return before;
        }
    }
}

/// Catches a reload of one script that takes in the save of another one without a word, so that
/// the save never applies.
#[tokio::test(flavor = "multi_thread")]
async fn a_reload_of_one_script_leaves_the_save_of_another_to_arrive() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path().to_path_buf();
    write(&root, "init.js", "1");
    write(&root, "plugins/builds/plugin.json", &MANIFEST);
    write(&root, "plugins/builds/init.js", "1");
    let (sent, mut events) = mpsc::unbounded_channel();
    let reloads = Arc::new(AtomicBool::new(false));
    let saves = {
        let (root, reloads) = (root.clone(), Arc::clone(&reloads));
        // The save lands within the read that the reload asked for, which then finds it.
        move |_| {
            if reloads.swap(false, Ordering::SeqCst) {
                write(&root, "init.js", "2");
            }
        }
    };
    let folders = ScriptFolders::new(root.clone(), Vec::new());
    let (reader, reads) = start_counted(folders, sent, saves);
    assert_eq!(next_files(&mut events).await.scripts.len(), 2);
    settled(&reads).await;

    reloads.store(true, Ordering::SeqCst);
    reader.reload(Some("builds".to_owned()));
    let files = next_files(&mut events).await;
    assert!(files.restart && files.scripts.len() == 1);
    assert_eq!(files.scripts[0].id(), "builds");

    let files = next_files(&mut events).await;
    assert!(!files.restart && files.scripts.len() == 1);
    assert_eq!(files.scripts[0].id(), USER);
    assert_eq!(code(&files.scripts[0]).files()["init.js"], "2");
}

/// Catches a read for each file of a build, and one for files that aren't scripts.
#[tokio::test(flavor = "multi_thread")]
async fn a_burst_is_read_once_and_other_files_never() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    let others = [
        "config.json",
        "plugins/builds/node_modules/a/index.js",
        "plugins/builds/.git/index",
    ];
    write(root, "plugins/builds/plugin.json", &MANIFEST);
    write(root, "plugins/builds/init.js", "0");
    for other in others {
        write(root, other, "0");
    }
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(root.to_path_buf(), Vec::new());
    let (_reader, reads) = start_counted(folders, sent, |_| {});
    assert_eq!(next_files(&mut events).await.scripts.len(), 1);
    let before = settled(&reads).await;

    for round in 1..=20 {
        for other in others {
            fs::write(root.join(other), round.to_string()).expect("the file");
        }
    }
    assert_eq!(settled(&reads).await, before);

    const WRITES: usize = 40;
    for round in 1..=WRITES {
        write(root, "plugins/builds/init.js", &round.to_string());
    }
    let read = settled(&reads).await - before;
    // A slow computer can take a break within the burst.
    assert!((1..=WRITES / 4).contains(&read), "{read} reads");
}

/// Catches an error about a plugin whose second file the user is about to create, and a plugin that
/// stays unknown when it never comes.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_plugin_is_left_out_until_it_has_its_files() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    fs::create_dir(root.join("plugins")).expect("the folder");
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(root.to_path_buf(), Vec::new());
    let reader = PluginReader::start(folders, Arc::new(Sink(sent)));
    assert!(next_files(&mut events).await.scripts.is_empty());

    write(root, "plugins/builds/plugin.json", &MANIFEST);
    write(root, "init.js", "1");
    let files = next_files(&mut events).await;
    assert_eq!(files.scripts.len(), 1);
    assert_eq!(files.scripts[0].id(), USER);

    reader.reload(None);
    let files = next_files(&mut events).await;
    assert_eq!(files.scripts[0].id(), "builds");
    assert_eq!(problem(&files.scripts[0]), "init.js is missing");

    write(root, "plugins/builds/init.js", "1");
    let files = next_files(&mut events).await;
    assert_eq!(code(&files.scripts[0]).entry(), "init.js");
}

/// Catches a plugin under development whose saves need a restart of the app.
#[tokio::test(flavor = "multi_thread")]
async fn a_save_in_a_folder_of_the_command_line_applies() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    write(work.path(), "builds/plugin.json", &MANIFEST);
    write(work.path(), "builds/init.js", "1");
    let (sent, mut events) = mpsc::unbounded_channel();
    let extra = vec![work.path().join("builds")];
    let folders = ScriptFolders::new(config.path().to_path_buf(), extra);
    let _reader = PluginReader::start(folders, Arc::new(Sink(sent)));
    assert_eq!(next_files(&mut events).await.scripts.len(), 1);

    write(work.path(), "builds/init.js", "2");
    let files = next_files(&mut events).await;
    assert_eq!(code(&files.scripts[0]).files()["init.js"], "2");
}

/// Reads the changes until one brings a script that `is_it` accepts. A slow computer can read a
/// folder while it changes.
async fn until(
    events: &mut mpsc::UnboundedReceiver<BackendEvent>,
    is_it: impl Fn(&ScriptFiles) -> bool,
) {
    while !next_files(events).await.scripts.iter().any(&is_it) {}
}

fn is_missing(script: &ScriptFiles) -> bool {
    script.version() == Err(&Refusal::Missing("plugin.json".to_owned()))
}

/// Whether the script can start and its `init.js` is `init`.
fn has(init: &str) -> impl Fn(&ScriptFiles) -> bool {
    has_file("init.js", init)
}

/// Whether the script can start and its file at `path` is `text`.
fn has_file(path: &str, text: &str) -> impl Fn(&ScriptFiles) -> bool {
    move |script| {
        let version = script.version().ok();
        let file = version.and_then(|version| version.code().files().get(path));
        file.is_some_and(|file| file == text)
    }
}

/// Catches a folder for `--plugin-dir` that only applies after a restart of the app when the user,
/// or a build, makes it after the launch, and a save in its subfolder that doesn't apply.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_of_the_command_line_can_come_after_the_launch() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let (sent, mut events) = mpsc::unbounded_channel();
    let extra = vec![work.path().join("dist/builds")];
    let folders = ScriptFolders::new(config.path().to_path_buf(), extra);
    let _reader = PluginReader::start(folders, Arc::new(Sink(sent)));
    until(&mut events, is_missing).await;

    // A build can also remove the folder and make it again.
    for round in ["first", "second"] {
        write(work.path(), "dist/builds/plugin.json", &MANIFEST);
        write(work.path(), "dist/builds/lib/read.js", "");
        write(work.path(), "dist/builds/init.js", round);
        until(&mut events, has(round)).await;

        let saved = format!("{round}, saved");
        write(work.path(), "dist/builds/init.js", &saved);
        until(&mut events, has(&saved)).await;
        write(work.path(), "dist/builds/lib/read.js", &saved);
        until(&mut events, has_file("lib/read.js", &saved)).await;

        fs::remove_dir_all(work.path().join("dist")).expect("the folder goes");
        until(&mut events, is_missing).await;
    }
}

/// Catches a finished build that doesn't apply when it replaces the folder above the plugin by a
/// rename. macOS reports nothing in the plugin's folder then.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_build_that_is_moved_into_place_applies() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path();
    for (folder, init) in [("dist", "1"), ("staged", "2")] {
        write(root, &format!("{folder}/builds/plugin.json"), &MANIFEST);
        write(root, &format!("{folder}/builds/init.js"), init);
    }
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(config.path().to_path_buf(), vec![root.join("dist/builds")]);
    let (_reader, reads) = start_counted(folders, sent, |_| {});
    until(&mut events, has("1")).await;
    settled(&reads).await;

    fs::remove_dir_all(root.join("dist")).expect("the folder goes");
    // With the new folder there at once, macOS reports the removal.
    tokio::time::sleep(Duration::from_millis(300)).await;
    fs::rename(root.join("staged"), root.join("dist")).expect("the build comes");
    until(&mut events, has("2")).await;
    write(root, "dist/builds/init.js", "3");
    until(&mut events, has("3")).await;
}

/// Starts the watch of a folder with the watcher of the system, or does something else.
type StartWatch =
    dyn Fn(&mut dyn Watcher, &Path, RecursiveMode) -> notify::Result<()> + Send + Sync;

/// The watcher of the system, but `start` starts each watch.
struct TestWatcher {
    system: Box<dyn Watcher + Send>,
    start: Arc<StartWatch>,
}

impl Watcher for TestWatcher {
    fn new<F: notify::EventHandler>(on_event: F, config: notify::Config) -> notify::Result<Self> {
        Ok(Self {
            system: Box::new(notify::RecommendedWatcher::new(on_event, config)?),
            start: Arc::new(|system, folder, mode| system.watch(folder, mode)),
        })
    }

    fn watch(&mut self, folder: &Path, mode: RecursiveMode) -> notify::Result<()> {
        (self.start)(self.system.as_mut(), folder, mode)
    }

    fn unwatch(&mut self, folder: &Path) -> notify::Result<()> {
        self.system.unwatch(folder)
    }

    fn kind() -> notify::WatcherKind {
        notify::RecommendedWatcher::kind()
    }
}

/// A reader of the plugin at `extra` whose watches `start` starts. It calls `reported` with each
/// event of the system once the reader has it.
fn start_watching(
    config: &Path,
    extra: PathBuf,
    start: impl Fn(&mut dyn Watcher, &Path, RecursiveMode) -> notify::Result<()> + Send + Sync + 'static,
    reported: impl Fn(EventKind) + Send + Sync + 'static,
) -> (PluginReader, mpsc::UnboundedReceiver<BackendEvent>) {
    let (sent, events) = mpsc::unbounded_channel();
    let start: Arc<StartWatch> = Arc::new(start);
    let reported = Arc::new(reported);
    let reader = PluginReader::start_with(
        ScriptFolders::new(config.to_path_buf(), vec![extra]),
        Arc::new(Sink(sent)),
        Arc::new(ScriptFolders::read),
        Box::new(move |mut on_event| {
            let reported = Arc::clone(&reported);
            let system = watch::system_watcher(Box::new(move |event| {
                let kind = event.as_ref().ok().map(|event| event.kind);
                on_event(event);
                if let Some(kind) = kind {
                    reported(kind);
                }
            }))?;
            let start = Arc::clone(&start);
            Ok(Box::new(TestWatcher { system, start }))
        }),
    );
    (reader, events)
}

/// A reader of the plugin at `extra`, which calls `before` with each folder that it is about to
/// watch.
fn start_slow(
    config: &Path,
    extra: PathBuf,
    before: impl Fn(&Path) + Send + Sync + 'static,
) -> (PluginReader, mpsc::UnboundedReceiver<BackendEvent>) {
    let start = move |system: &mut dyn Watcher, folder: &Path, mode| {
        before(folder);
        system.watch(folder, mode)
    };
    start_watching(config, extra, start, |_| {})
}

/// Catches a folder that stays unwatched when a build makes it after the app looked for it and
/// before the watch of the folder above it starts.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_made_while_a_watch_starts_is_watched() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path().to_path_buf();
    let build = move |folder: &Path| {
        if folder.ends_with("dist") && !folder.join("builds").exists() {
            write(&root, "dist/builds/plugin.json", &MANIFEST);
            write(&root, "dist/builds/init.js", "1");
        }
    };
    let extra = work.path().join("dist/builds");
    let (_reader, mut events) = start_slow(config.path(), extra, build);
    until(&mut events, is_missing).await;

    fs::create_dir(work.path().join("dist")).expect("the folder");
    until(&mut events, has("1")).await;
    write(work.path(), "dist/builds/init.js", "2");
    until(&mut events, has("2")).await;
}

/// Catches a folder that stays unwatched when it goes just before its watch starts, and comes back
/// just before the watch of the folder above it starts.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_that_goes_while_its_watch_starts_can_come_back() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path().to_path_buf();
    let build = {
        let root = root.clone();
        move |init: &str| {
            write(&root, "dist/builds/plugin.json", &MANIFEST);
            write(&root, "dist/builds/init.js", init);
        }
    };
    build("1");
    let goes = AtomicBool::new(true);
    let change = move |folder: &Path| {
        if folder.ends_with("builds") && goes.swap(false, Ordering::SeqCst) {
            fs::remove_dir_all(folder).expect("the folder goes");
        } else if folder.ends_with("dist") {
            build("2");
        }
    };
    let (_reader, mut events) = start_slow(config.path(), root.join("dist/builds"), change);
    until(&mut events, has("2")).await;

    write(&root, "dist/builds/init.js", "3");
    until(&mut events, has("3")).await;
}

/// Catches a folder that the app tries to watch forever when the system refuses it, so that no
/// script is ever read, and one whose removal then goes unnoticed.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_that_cant_be_watched_is_read_and_can_go() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    write(work.path(), "dist/builds/plugin.json", &MANIFEST);
    write(work.path(), "dist/builds/init.js", "1");
    let refusals = AtomicUsize::new(0);
    let refuse = move |system: &mut dyn Watcher, folder: &Path, mode| {
        if folder.ends_with("builds") {
            let before = refusals.fetch_add(1, Ordering::SeqCst);
            assert!(before < 20, "the reader never stops trying");
            return Err(notify::Error::generic("refused"));
        }
        system.watch(folder, mode)
    };
    let extra = work.path().join("dist/builds");
    let (_reader, mut events) = start_watching(config.path(), extra.clone(), refuse, |_| {});
    until(&mut events, has("1")).await;

    fs::remove_dir_all(extra).expect("the folder goes");
    until(&mut events, is_missing).await;
}

/// Catches a folder that stays unwatched when a build makes it again while its watch starts, and
/// the watch of the folder above it has already stopped. The new watch reports nothing, as on
/// Windows.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_made_again_while_its_watch_starts_is_watched() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path().to_path_buf();
    fs::create_dir(root.join("dist")).expect("the folder");
    let build = {
        let root = root.clone();
        move |init: &str| {
            write(&root, "dist/builds/plugin.json", &MANIFEST);
            write(&root, "dist/builds/init.js", init);
        }
    };
    let (removed, removals) = std::sync::mpsc::channel();
    let removals = Mutex::new(removals);
    let first = AtomicBool::new(true);
    let start = {
        let build = build.clone();
        move |system: &mut dyn Watcher, folder: &Path, mode| {
            if folder.ends_with("builds") && first.swap(false, Ordering::SeqCst) {
                fs::remove_dir_all(folder).expect("the folder goes");
                build("2");
                // The reader could stop the old watch before that one reports the removal. No
                // report comes when the old watch has stopped already, and the test then fails.
                let removals = removals.lock().expect("one watch starts at a time");
                let _reported = removals.recv_timeout(Duration::from_secs(2)).is_ok();
                return Ok(());
            }
            system.watch(folder, mode)
        }
    };
    let reported = move |kind: EventKind| {
        if kind.is_remove() {
            // The test can be over.
            let _sent = removed.send(()).is_ok();
        }
    };
    let extra = root.join("dist/builds");
    let (_reader, mut events) = start_watching(config.path(), extra, start, reported);
    until(&mut events, is_missing).await;

    build("1");
    until(&mut events, has("2")).await;
    write(&root, "dist/builds/init.js", "3");
    until(&mut events, has("3")).await;
}

/// Catches a folder that stays unwatched when a build removes it and makes it again before the app
/// looks. The watcher doesn't report this on Windows.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_made_again_at_once_stays_watched() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path().to_path_buf();
    write(&root, "dist/builds/plugin.json", &MANIFEST);
    write(&root, "dist/builds/init.js", "1");
    let (sent, mut events) = mpsc::unbounded_channel();
    // The app has looked for the folders before each read, and looks again after it.
    let build = move |read| {
        if read == 2 {
            fs::remove_dir_all(root.join("dist")).expect("the folder goes");
            write(&root, "dist/builds/plugin.json", &MANIFEST);
            write(&root, "dist/builds/init.js", "2");
        }
    };
    let extra = vec![work.path().join("dist/builds")];
    let folders = ScriptFolders::new(config.path().to_path_buf(), extra);
    let (reader, reads) = start_counted(folders, sent, build);
    until(&mut events, has("1")).await;
    settled(&reads).await;

    reader.reload(None);
    until(&mut events, has("2")).await;
    settled(&reads).await;
    write(work.path(), "dist/builds/init.js", "3");
    until(&mut events, has("3")).await;
}

/// Catches saves in the folder of the settings that no longer apply after another folder took its
/// place, as when the user restores a backup. The watcher doesn't report this on Windows.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_folder_of_the_settings_stays_watched() {
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path();
    for (folder, init) in [("settings", "1"), ("staged", "2")] {
        write(root, &format!("{folder}/init.js"), init);
        write(root, &format!("{folder}/lib/read.js"), init);
    }
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(root.join("settings"), Vec::new());
    let (_reader, reads) = start_counted(folders, sent, |_| {});
    until(&mut events, has("1")).await;

    fs::rename(root.join("settings"), root.join("backup")).expect("the folder goes");
    fs::rename(root.join("staged"), root.join("settings")).expect("another folder comes");
    until(&mut events, has("2")).await;
    settled(&reads).await;

    write(root, "settings/init.js", "3");
    until(&mut events, has("3")).await;
    write(root, "settings/lib/read.js", "3");
    until(&mut events, has_file("lib/read.js", "3")).await;
}

/// Catches a read for each change beside or above a folder of the command line, before the folder
/// is there and after, also when a link leads to it.
#[tokio::test(flavor = "multi_thread")]
async fn changes_beside_a_folder_of_the_command_line_are_not_read() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let root = work.path().join("node_modules");
    write(&root, "other/init.js", "0");
    let named = if cfg!(unix) {
        work.path().join("link")
    } else {
        root.clone()
    };
    #[cfg(unix)]
    std::os::unix::fs::symlink(&root, &named).expect("a link");
    let (sent, mut events) = mpsc::unbounded_channel();
    let extra = vec![named.join("dist/builds")];
    let folders = ScriptFolders::new(config.path().to_path_buf(), extra);
    let (_reader, reads) = start_counted(folders, sent, |_| {});
    until(&mut events, is_missing).await;

    let before = settled(&reads).await;
    write(&root, "other.js", "1");
    write(&root, "other/init.js", "1");
    assert_eq!(settled(&reads).await, before);

    write(&root, "dist/builds/plugin.json", &MANIFEST);
    write(&root, "dist/builds/init.js", "1");
    until(&mut events, has("1")).await;
    let before = settled(&reads).await;
    write(&root, "dist/other.js", "1");
    write(&root, "dist/other/init.js", "1");
    let above = root.join("dist");
    let permissions = fs::metadata(&above).expect("the folder").permissions();
    fs::set_permissions(&above, permissions).expect("the folder");
    assert_eq!(settled(&reads).await, before);
}

/// Catches a read for each change in the folder of the settings that no script needs, and a folder
/// of the command line in there that is never found.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_of_the_command_line_can_come_beside_the_settings() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    fs::create_dir(root.join("work")).expect("the folder");
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(root.to_path_buf(), vec![root.join("work/builds")]);
    let (_reader, reads) = start_counted(folders, sent, |_| {});
    until(&mut events, is_missing).await;

    let before = settled(&reads).await;
    write(root, "work/other.js", "1");
    assert_eq!(settled(&reads).await, before);

    write(root, "work/builds/plugin.json", &MANIFEST);
    write(root, "work/builds/init.js", "1");
    until(&mut events, has("1")).await;
}

/// Catches a save that doesn't apply when the folder is a link that the user made after the launch.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_link_made_after_the_launch_is_followed() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    let target = config.path().join("work/builds");
    write(&target, "plugin.json", &MANIFEST);
    write(&target, "init.js", "1");
    let link = work.path().join("builds");
    let (sent, mut events) = mpsc::unbounded_channel();
    let folders = ScriptFolders::new(config.path().to_path_buf(), vec![link.clone()]);
    let _reader = PluginReader::start(folders, Arc::new(Sink(sent)));
    until(&mut events, is_missing).await;

    std::os::unix::fs::symlink(&target, &link).expect("a link");
    until(&mut events, has("1")).await;
    write(&target, "init.js", "2");
    until(&mut events, has("2")).await;
}

/// Catches a folder that the app may not read and whose error names no folder.
#[cfg(unix)]
#[test]
fn a_folder_that_cant_be_read_says_so() {
    use std::os::unix::fs::PermissionsExt as _;

    let work = tempfile::tempdir().expect("a folder");
    let folder = work.path().join("builds");
    write(&folder, "plugin.json", &MANIFEST);
    let allow = |mode| {
        let permissions = fs::Permissions::from_mode(mode);
        fs::set_permissions(&folder, permissions).expect("the folder");
    };
    allow(0o000);
    // An administrator can read it all the same.
    let refused = fs::read_dir(&folder).err();
    let folders = ScriptFolders::new(work.path().join("config"), vec![folder.clone()]);
    let scripts = folders.read();
    allow(0o700);
    if let Some(error) = refused {
        let expected = format!("The folder can't be read: {error}");
        assert_eq!(problem(&scripts["builds"]), expected);
    }
}

/// Catches `--plugin-dir` with the path of a file, such as `init.js`, that only shows an error of
/// the operating system.
#[test]
fn a_file_in_place_of_a_folder_of_the_command_line_is_named() {
    let config = tempfile::tempdir().expect("a folder");
    write(config.path(), "work/init.js", "");
    let file = config.path().join("work/init.js");
    let folders = ScriptFolders::new(config.path().to_path_buf(), vec![file.clone()]);
    assert_eq!(
        problem(&folders.read()["init.js"]),
        format!("{} is a file. --plugin-dir takes a folder.", file.display())
    );
}
