//! What a save does, from the file on disk, through the watcher, to the window.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use usine_rune_core::commands::EventSink;
use usine_rune_core::config::{DesktopPaths, LaunchOptions};
use usine_rune_core::keychain::MemorySecretStore;
use usine_rune_core::runtime::{RuntimeHandle, start_isolated_runtime};

use super::versions::beside;
use super::*;

#[derive(Default)]
pub(super) struct Events(Mutex<Vec<BackendEvent>>);

impl EventSink for Events {
    fn emit(&self, event: BackendEvent) {
        self.0.lock().expect("lock").push(event);
    }
}

impl Events {
    pub(super) fn take(&self) -> Vec<BackendEvent> {
        std::mem::take(&mut self.0.lock().expect("lock"))
    }
}

/// Waits until `find` returns something.
pub(super) fn eventually<T>(mut find: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(found) = find() {
            return found;
        }
        assert!(Instant::now() < deadline, "it didn't happen in time");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// A window that takes the result of a compile from the path of the real app.
fn window() -> Mounted {
    let compiler = beside(|work| {
        work();
        Ok(())
    });
    mount_scene("overview", (1360.0, 860.0), |state| {
        state.is_scene_fixture = false;
        state.desktop_plugins.compiler = compiler;
    })
}

/// A window whose scripts are in a folder that the app watches.
pub(super) struct Watched {
    pub(super) rt: Runtime<AppState>,
    /// What the window asks the app for.
    pub(super) sent: UnboundedReceiver<AppCommand>,
    pub(super) app: Option<RuntimeHandle>,
    pub(super) events: Arc<Events>,
    /// The configuration folder.
    pub(super) scripts: PathBuf,
    _folder: tempfile::TempDir,
}

impl Drop for Watched {
    fn drop(&mut self) {
        if let Some(app) = self.app.take() {
            app.shutdown_and_wait();
        }
    }
}

impl Watched {
    /// Starts the app with `files`, each the path in the configuration folder and its text.
    pub(super) fn start(files: &[(&str, &str)]) -> Self {
        Self::start_with("config", LaunchOptions::default(), files)
    }

    /// Starts the app with `options`, and its configuration folder at the relative path `config`.
    pub(super) fn start_with(
        config: impl AsRef<Path>,
        options: LaunchOptions,
        files: &[(&str, &str)],
    ) -> Self {
        let folder = tempfile::tempdir().expect("a folder");
        let root = folder.path();
        let paths = DesktopPaths::from_roots(
            root.join(config),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );
        let events = Arc::new(Events::default());
        let (rt, sent) = window();
        let mut watched = Self {
            rt,
            sent,
            app: None,
            events: Arc::clone(&events),
            scripts: paths.config_dir.clone(),
            _folder: folder,
        };
        for (path, text) in files {
            watched.write(path, text);
        }
        let store = Arc::new(MemorySecretStore::persistent());
        let sink: Arc<dyn EventSink> = events;
        let app = start_isolated_runtime(options, sink, store, paths);
        watched.app = Some(app);
        // The launch tells which scripts are off, and then which ones there are.
        while !watched.rt.state.desktop_plugins.is_loaded() {
            watched.read();
        }
        watched
    }

    fn write(&self, path: &str, text: &str) {
        let file = self.scripts.join(path);
        fs::create_dir_all(file.parent().expect("a folder")).expect("the folder");
        fs::write(file, text).expect("the file");
    }

    /// Saves `text` at `path`, and waits until the window has it.
    fn save(&mut self, path: &str, text: &str) {
        self.write(path, text);
        let in_plugin = path
            .strip_prefix("plugins/")
            .and_then(|path| path.split_once('/'));
        let path = in_plugin.map_or(path, |(_, path)| path);
        let has = |script: &ScriptFiles| {
            let files = script.version().map(|version| version.code().files());
            files.is_ok_and(|files| files.get(path).is_some_and(|read| read == text))
        };
        while !self.read().iter().any(has) {}
    }

    /// Waits until the app has read scripts, gives them to the window, and returns them.
    fn read(&mut self) -> Vec<ScriptFiles> {
        let events = &self.events;
        let read = eventually(|| {
            let read = events.take().into_iter().filter_map(|event| match event {
                BackendEvent::PluginFilesLoaded(files) => Some(files),
                _ => None,
            });
            Some(read.collect::<Vec<_>>()).filter(|read| !read.is_empty())
        });
        let mut scripts = Vec::new();
        for files in read {
            scripts.extend(files.scripts.clone());
            apply(&mut self.rt, BackendEvent::PluginFilesLoaded(files));
        }
        scripts
    }

    fn reload(&mut self, id: &str) {
        let id = Some(id.to_owned());
        let app = self.app.as_ref().expect("the app");
        app.send(AppCommand::LoadDesktopPlugins { id });
        self.read();
    }

    /// Runs the first command of `builds`, which says how often it ran since the start.
    fn count(&mut self) -> Vec<String> {
        press(&mut self.rt, 'Y');
        log(&self.rt, "builds")
    }
}

static MANIFEST: LazyLock<String> = LazyLock::new(|| {
    json!({
        "id": "builds",
        "name": "Builds",
        "version": "0.1.0",
        "contract": contract::VERSION,
        "contributes": { "commands": [{ "id": "open", "title": "Open", "key": "mod+shift+y" }] },
    })
    .to_string()
});

/// A plugin without entries, which keeps a count for as long as it runs.
const COUNTS: &str = r#"import { definePlugin } from "@usine/desktop";
import { step } from "./lib/step";
let runs = 0;
export default definePlugin({ commands: { open: () => console.log(`run ${(runs += step)}`) } });"#;

static PLUGIN: LazyLock<[(&str, &str); 3]> = LazyLock::new(|| {
    [
        ("plugins/builds/plugin.json", &MANIFEST),
        ("plugins/builds/init.js", COUNTS),
        (
            "plugins/builds/lib/step.ts",
            "export const step: number = 1;",
        ),
    ]
});

/// Catches a draft or a test that nothing imports and that stops a script, from its save on and at
/// the next launch, and an import of the draft that hides its error.
#[test]
fn a_broken_file_that_nothing_imports_stops_no_script() {
    let draft = "export const a = {";
    let mut app = Watched::start(&[("init.js", COUNTS_FAILED)]);
    app.save("lib/draft.js", draft);
    assert_eq!(status(&app.rt, "user"), Status::On);
    assert!(!app.rt.state.has_toast("Couldn't reload"));

    app.save(
        "init.js",
        &format!("import \"./lib/draft.js\";\n{COUNTS_FAILED}"),
    );
    let words = "Couldn't reload init.js: lib/draft.js:";
    assert!(
        app.rt.state.has_error_toast(words),
        "{:?}",
        log(&app.rt, "user")
    );

    let test = ("plugins/builds/test/init.test.ts", "enum Kind { A }");
    let files = [
        &[("init.js", COUNTS_FAILED), ("lib/draft.js", draft), test][..],
        &PLUGIN[..],
    ]
    .concat();
    let mut app = Watched::start(&files);
    assert!(entry(&app.rt, "user.failed").is_some());
    assert_eq!(app.count(), ["run 1"]);
}

/// Catches a script that a save restarts or stops, although the script only names the file in a
/// declaration of types, which the engine erases.
#[test]
fn a_file_that_only_a_declaration_of_types_names_neither_restarts_nor_stops_a_script() {
    let init = r#"declare module "tools" {
  import { Options } from "@self/lib/options";
  export function use(options: Options): void;
}
console.log("started");"#;
    let mut app = Watched::start(&[("init.ts", init)]);
    assert_eq!(log(&app.rt, "user"), ["started"]);
    for text in [
        "export interface Options { name: string }",
        "export const a = {",
    ] {
        app.save("lib/options.ts", text);
        assert_eq!(status(&app.rt, "user"), Status::On, "{text}");
        assert_eq!(log(&app.rt, "user"), ["started"], "{text}");
    }
}

/// Catches a plugin that loses what it holds because of a file that it doesn't use, and one that
/// goes on with an old version of a file that it does.
#[test]
fn only_a_file_that_a_script_uses_restarts_it() {
    let mut app = Watched::start(&*PLUGIN);
    assert_eq!(app.count(), ["run 1"]);
    app.save("plugins/builds/package.json", "{}");
    app.save("plugins/builds/lib/other.ts", "export const other = 1;");
    assert_eq!(app.count(), ["run 1", "run 2"]);

    app.save("plugins/builds/lib/step.ts", "export const step = 10;");
    assert_eq!(app.count().last().map(String::as_str), Some("run 10"));
    let manifest = MANIFEST.replace("0.1.0", "0.2.0");
    app.save("plugins/builds/plugin.json", &manifest);
    assert_eq!(app.count().last().map(String::as_str), Some("run 10"));
    // The same declarations, but another file.
    app.save("plugins/builds/plugin.json", &format!("{manifest}\n"));
    assert_eq!(app.count().last().map(String::as_str), Some("run 10"));
    // The engine takes this one before `lib/step.ts`, which then no longer counts.
    app.save("plugins/builds/lib/step.js", "export const step = 100;");
    assert_eq!(app.count().last().map(String::as_str), Some("run 100"));
    app.save("plugins/builds/lib/step.ts", "export const step = {");
    assert_eq!(status(&app.rt, "builds"), Status::On);
    assert_eq!(app.count().last().map(String::as_str), Some("run 200"));
}

/// Catches a script that goes on with `init.ts` after the user adds the `init.js` that goes before
/// it.
#[test]
fn a_file_that_the_app_starts_with_first_replaces_the_other_one() {
    let mut app = Watched::start(&[
        ("plugins/builds/plugin.json", &MANIFEST),
        ("plugins/builds/init.ts", COUNTS),
        ("plugins/builds/lib/step.ts", "export const step = 1;"),
    ]);
    assert_eq!(app.count(), ["run 1"]);
    let added = COUNTS.replace("run ${", "init.js ran ${");
    app.save("plugins/builds/init.js", &added);
    assert_eq!(app.count(), ["run 1", "init.js ran 1"]);
}

/// Catches a script that stays broken after the user creates the file that it lacks.
#[test]
fn a_script_starts_when_the_file_that_it_imports_appears() {
    let init = format!("import \"./lib/late.js\";\n{COUNTS_FAILED}");
    let mut app = Watched::start(&[("init.js", &init)]);
    assert_eq!(status(&app.rt, "user"), Status::Error);
    app.save("lib/late.js", "");
    assert_eq!(status(&app.rt, "user"), Status::On);
}

/// Catches a plugin that waits for its first command and doesn't say that its new version is
/// broken, and one that starts only because the user saved it.
#[test]
fn a_plugin_that_waits_says_why_a_save_or_a_reload_does_not_compile() {
    let mut app = Watched::start(&[
        ("plugins/builds/plugin.json", &MANIFEST),
        ("plugins/builds/init.js", "const = 1;"),
    ]);
    let broken = |app: &Watched, line: usize| {
        let words = format!("Couldn't reload Builds: init.js:{line}: ");
        assert!(app.rt.state.has_error_toast(&words));
        assert_eq!(status(&app.rt, "builds"), Status::Error);
        let log = log(&app.rt, "builds");
        assert!(
            log.last().is_some_and(|line| line.starts_with("init.js")),
            "{log:?}"
        );
    };
    let starts = format!("console.log(\"started\");\n{COUNTS}");
    let waits = |app: &Watched| {
        assert_eq!(status(&app.rt, "builds"), Status::On);
        let log = log(&app.rt, "builds");
        assert!(!log.iter().any(|line| line == "started"), "{log:?}");
    };
    waits(&app);
    app.reload("builds");
    broken(&app, 1);

    app.save(
        "plugins/builds/lib/step.ts",
        "export const step: number = 1;",
    );
    app.save("plugins/builds/init.js", &starts);
    waits(&app);
    app.save("plugins/builds/init.js", "\nconst = 1;");
    broken(&app, 2);
    app.save("plugins/builds/init.js", &starts);
    waits(&app);
    assert!(
        app.count()
            .ends_with(&["started", "run 1"].map(str::to_owned))
    );
}

/// Catches a typo that nobody hears about because the app can't read another file of the plugin,
/// although it can read the `plugin.json` that says which commands there are.
#[test]
fn a_key_for_a_plugin_with_an_unreadable_file_is_checked_against_its_manifest() {
    let mut app = Watched::start(&*PLUGIN);
    let file = app.scripts.join("plugins/builds/lib/bad.js");
    fs::write(file, [0xff]).expect("the file");
    app.reload("builds");
    let words = "lib/bad.js isn't UTF-8 text";
    assert_eq!(problem(&app.rt, "builds").as_deref(), Some(words));

    let init = r#"import { bindKey } from "@usine/desktop/init";
bindKey("mod+j", "builds.open");
bindKey("mod+x", "builds.wrong");"#;
    app.save("init.js", init);
    let named = ["mod+x is bound to builds.wrong, which isn't a command."];
    assert_eq!(log(&app.rt, "user"), named);
}
