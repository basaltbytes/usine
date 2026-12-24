use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;

use super::*;
use crate::commands::{BackendEvent, EventSink};

const MANIFEST: &str =
    r#"{ "id": "builds", "name": "Builds", "version": "0.1.0", "contract": "0.1" }"#;

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().expect("a folder")).expect("the folder");
    fs::write(path, text).expect("the file");
}

fn read(root: &Path) -> BTreeMap<String, ScriptFiles> {
    ScriptFolders::new(root.to_path_buf(), Vec::new()).read()
}

fn paths(script: &ScriptFiles) -> Vec<&str> {
    let code = script.code.as_ref().expect("the script can start");
    code.files.keys().map(String::as_str).collect()
}

fn problem(script: &ScriptFiles) -> &str {
    script.code.as_ref().expect_err("the script can't start")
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
    write(root, "plugins/builds/plugin.json", MANIFEST);
    write(root, "plugins/builds/init.js", "");
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("config.json"), root.join("lib/config.json"))
        .expect("a link");

    let scripts = read(root);
    let user = &scripts[USER];
    assert_eq!(paths(user), ["init.js", "lib/a.js", "lib/deep/b.ts"]);
    assert_eq!(user.code.as_ref().expect("code").entry, "init.js");
    if cfg!(unix) {
        let note = "lib/config.json is left out: it links out of the folder";
        assert_eq!(user.notes, [note]);
    }
    assert_eq!(paths(&scripts["builds"]), ["init.js", "plugin.json"]);
}

/// Catches a folder that slows the start down, or that fills the memory.
#[test]
fn a_folder_over_a_limit_is_refused() {
    let config = tempfile::tempdir().expect("a folder");
    let root = config.path();
    write(root, "plugins/builds/plugin.json", MANIFEST);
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
    for index in 0..257 {
        write(root, &format!("plugins/builds/{index}.js"), "");
    }
    write(root, "plugins/builds/plugin.json", MANIFEST);
    assert_eq!(
        problem(&read(root)["builds"]),
        "The folder has more than 256 script files"
    );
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
    write(root, "plugins/builds/plugin.json", MANIFEST);
    let script = &read(root)["builds"];
    assert_eq!(problem(script), "init.js is missing");
    assert_eq!((script.name(), script.version()), ("Builds", Some("0.1.0")));
}

/// Catches `--plugin-dir` that starts the installed version of the same plugin.
#[test]
fn a_folder_of_the_command_line_replaces_the_installed_one() {
    let config = tempfile::tempdir().expect("a folder");
    let work = tempfile::tempdir().expect("a folder");
    for root in [&config.path().join("plugins"), work.path()] {
        write(root, "builds/plugin.json", MANIFEST);
        write(root, "builds/init.js", "");
    }
    let extra = work.path().join("builds");
    let folders = ScriptFolders::new(config.path().to_path_buf(), vec![extra.clone()]);
    let script = &folders.read()["builds"];
    assert!(script.from_option);
    assert_eq!(script.folder, extra);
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
    assert_eq!(files.scripts[0].id, USER);
    assert!(!files.complete && !files.restart);

    let installed = config.path().join("builds");
    write(&installed, "plugin.json", MANIFEST);
    write(&installed, "init.js", "1");
    fs::create_dir(root.join("plugins")).expect("the folder");
    fs::rename(&installed, root.join("plugins/builds")).expect("an install");
    let files = next_files(&mut events).await;
    assert_eq!(files.scripts.len(), 1);
    assert_eq!(files.scripts[0].name(), "Builds");

    write(&root, "plugins/builds/init.js", "2");
    let files = next_files(&mut events).await;
    let code = files.scripts[0].code.as_ref().expect("the code");
    assert_eq!(code.files["init.js"], "2");

    reader.reload(Some("builds".to_owned()));
    let files = next_files(&mut events).await;
    assert!(files.restart && files.scripts.len() == 1);

    fs::remove_dir_all(root.join("plugins")).expect("the folder goes");
    let gone = next(&mut events).await;
    assert!(matches!(&gone, BackendEvent::PluginRemoved(id) if id == "builds"));
}
