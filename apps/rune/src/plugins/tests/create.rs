//! **New desktop plugin…**, from the name to the card on Overview.

use std::fs;
use std::path::PathBuf;

use usine_rune_core::config::LaunchOptions;
use usine_rune_core::plugins::NotCreated;

use super::watch::{Watched, eventually};
use super::*;

const CREATE: &str = "new-desktop-plugin-create";

/// Opens the dialog and types `name`.
fn name_plugin(rt: &mut Runtime<AppState>, name: &str) {
    rt.update(|state, tx| {
        state.run_command(ids::DESKTOP_PLUGINS_NEW, tx);
    });
    frame(rt);
    press_key(rt, Key::Text(name.to_owned()));
}

impl Watched {
    /// Presses **Create**, and runs the app until `done`.
    fn create_plugin(&mut self, done: impl Fn(&Runtime<AppState>) -> bool) {
        self.rt.click(CREATE);
        eventually(|| {
            self.exchange();
            done(&self.rt).then_some(())
        });
    }

    /// Gives the app what the window asked for about plugins, and the window what the app answered.
    fn exchange(&mut self) {
        while let Ok(command) = self.sent.try_recv() {
            let about_plugins = matches!(
                command,
                AppCommand::CreateDesktopPlugin { .. } | AppCommand::SetPluginEnabled { .. }
            );
            if about_plugins {
                self.app.as_ref().expect("the app").send(command);
            }
        }
        for event in self.events.take() {
            let about_plugins = matches!(
                event,
                BackendEvent::DesktopPluginCreated { .. } | BackendEvent::PluginFilesLoaded(_)
            );
            if about_plugins {
                apply(&mut self.rt, event);
            }
        }
        frame(&mut self.rt);
    }
}

fn shows(rt: &Runtime<AppState>, text: &str) -> bool {
    let mut shown = rt.elements().into_iter().filter(|e| !e.exiting);
    shown.any(|e| e.text.as_deref() == Some(text))
}

fn is_disabled(rt: &Runtime<AppState>, key: &str) -> bool {
    let node = accessibility_node(rt, key);
    let states = node["states"].as_array();
    states.is_some_and(|states| states.contains(&"disabled".into()))
}

/// Catches a template for another version of the contract or with a function that isn't declared, a
/// control of it that runs nothing, and a plugin that needs a restart of the app.
#[test]
fn a_new_plugin_shows_its_card_and_runs_its_command() {
    let mut app = Watched::start(&[]);
    app.rt.state.route = Route::Workers;
    app.rt.state.palette_open = true;
    app.rt.state.palette_query = TextEdit::new("New desktop plugin…");
    app.rt.state.palette_query.focused = true;
    frame(&mut app.rt);
    press_key(&mut app.rt, Key::Enter);
    press_key(&mut app.rt, Key::Text("CI builds".to_owned()));
    assert!(shows(&app.rt, "ci-builds"), "the ID under the field");
    app.create_plugin(|rt| shows(rt, "Hello from CI builds"));

    assert_eq!(page(&app.rt), "nav.overview");
    assert!(!app.rt.state.desktop_plugins.has_dialog());
    let folder = app.scripts.join("plugins/ci-builds");
    let revealed = app.rt.take_path_requests();
    assert!(revealed.iter().any(|request| request.path == folder));
    assert_eq!(status(&app.rt, "ci-builds"), Status::On);
    assert_eq!(problem(&app.rt, "ci-builds"), None);
    assert_eq!(log(&app.rt, "ci-builds"), Vec::<String>::new());

    let item = "ci-builds.item";
    assert_eq!(entry(&app.rt, item).as_deref(), Some("CI builds"));
    let elements = app.rt.elements().into_iter();
    let mut buttons = elements.filter(|e| e.role == "button" && e.path.contains("ci-builds.card"));
    let button = buttons.next().expect("the button of the card");
    for press in [button.path, format!("status-{item}")] {
        app.rt.click(&press);
        frame(&mut app.rt);
        assert!(app.rt.state.has_toast("CI builds: Hello!"), "{press}");
        wait(&mut app.rt, 10.0);
        assert_eq!(app.rt.state.toast_count(), 0);
    }
}

/// Catches a new plugin that replaces the work of the user, that says nothing about it or blames the
/// layout, or that turns on the plugin that it didn't replace, and a button in **Desktop plugins**
/// that does nothing.
#[test]
fn the_name_of_an_existing_folder_shows_an_error_and_changes_no_file() {
    let config = r#"{ "plugins": { "ci-builds": { "enabled": false } } }"#;
    let manifest = json!({
        "id": "ci-builds",
        "name": "Mine",
        "version": "1.0.0",
        "contract": contract::VERSION,
    })
    .to_string();
    let mine = [("plugin.json", manifest.as_str()), ("init.js", "// mine")];
    let mut app = Watched::start(&[
        ("config.json", config),
        ("plugins/ci-builds/plugin.json", mine[0].1),
        ("plugins/ci-builds/init.js", mine[1].1),
    ]);
    configure(&mut app.rt, json!({}), json!({ "overview": [] }));
    app.rt.update(|state, tx| {
        state.run_command(ids::DESKTOP_PLUGINS_OPEN, tx);
    });
    frame(&mut app.rt);
    app.rt.click("desktop-plugins-new");
    frame(&mut app.rt);
    press_key(&mut app.rt, Key::Text("CI builds".to_owned()));
    app.create_plugin(|rt| shows(rt, "A plugin named ci-builds exists"));

    let folder = app.scripts.join("plugins/ci-builds");
    let files = fs::read_dir(&folder).expect("the folder");
    assert_eq!(files.count(), mine.len());
    for (file, text) in mine {
        let kept = fs::read_to_string(folder.join(file));
        assert_eq!(kept.expect("the file"), text);
    }
    assert_eq!(status(&app.rt, "ci-builds"), Status::Off);

    press_key(&mut app.rt, Key::Text(" 2".to_owned()));
    assert!(!shows(&app.rt, "A plugin named ci-builds exists"));
    assert!(!is_disabled(&app.rt, CREATE));
}

/// Catches a plugin that takes over a folder that appears after the app looked for one, and deletes
/// its files when it can't write its own, and an error for it that doesn't name the plugin.
#[cfg(target_os = "linux")]
#[test]
fn a_folder_that_appears_during_the_creation_keeps_its_files() {
    // While `gone` is missing, Linux finds nothing under `gone/../config`. So the app sees no
    // folder of the plugin until it makes the folders above it, `gone` included.
    let config = "gone/../config";
    let mine = ("plugins/ci-builds/init.js", "// mine");
    let mut app = Watched::start_with(config, LaunchOptions::default(), &[mine]);
    let gone = app.scripts.ancestors().nth(2).expect("a folder").to_owned();
    fs::remove_dir(&gone).expect("an empty folder");
    assert!(!app.scripts.join("plugins/ci-builds").exists());

    name_plugin(&mut app.rt, "CI builds");
    app.create_plugin(|rt| shows(rt, "A plugin named ci-builds exists"));
    assert!(gone.exists(), "the app saw the folder too early");
    let files = fs::read_dir(app.scripts.join("plugins/ci-builds")).expect("the folder");
    assert_eq!(files.count(), 1);
    let kept = fs::read_to_string(app.scripts.join(mine.0));
    assert_eq!(kept.expect("the file"), mine.1);
}

/// Catches a name that changes while the app writes its folder, a second request from a second
/// press, and an answer that shows in a dialog that didn't ask for it.
#[test]
fn a_late_answer_reaches_only_the_dialog_that_waits_for_it() {
    let (mut rt, mut sent) = mount(Vec::new(), &[]);
    let mut requests = || -> Vec<u64> {
        let sent = std::iter::from_fn(|| sent.try_recv().ok());
        let requests = sent.filter_map(|command| match command {
            AppCommand::CreateDesktopPlugin { request, .. } => Some(request),
            _ => None,
        });
        requests.collect()
    };
    let answer = |rt: &mut Runtime<AppState>, request, id: &str, result| {
        let id = id.to_owned();
        let event = BackendEvent::DesktopPluginCreated {
            request,
            id,
            result,
        };
        apply(rt, event);
    };

    name_plugin(&mut rt, "CI builds");
    press_key(&mut rt, Key::Enter);
    press_key(&mut rt, Key::Enter);
    press_key(&mut rt, Key::Text(" 2".to_owned()));
    assert!(shows(&rt, "ci-builds"));
    assert!(is_disabled(&rt, CREATE));
    let first = requests();
    assert_eq!(first.len(), 1);
    answer(&mut rt, first[0], "ci-builds", Err(NotCreated::Exists));
    assert!(shows(&rt, "A plugin named ci-builds exists"));

    press_key(&mut rt, Key::Text(" 2".to_owned()));
    assert!(shows(&rt, "ci-builds-2"));
    rt.click(CREATE);
    frame(&mut rt);
    rt.click("new-desktop-plugin-cancel");
    frame(&mut rt);
    name_plugin(&mut rt, "CI builds 2");
    rt.click(CREATE);
    frame(&mut rt);
    let later = requests();
    assert_eq!(later.len(), 2);
    let failed = NotCreated::Failed("No space left on device".to_owned());
    answer(&mut rt, later[0], "ci-builds-2", Err(failed));
    assert!(!shows(&rt, "No space left on device"));
    assert!(is_disabled(&rt, CREATE));
    let folder = PathBuf::from("/plugins/ci-builds-2");
    answer(&mut rt, later[1], "ci-builds-2", Ok(folder));
    assert!(!rt.state.desktop_plugins.has_dialog());
}

/// Catches a folder that the app writes although the layout of the user hides its card or its entry
/// in the status bar, an error that names the wrong one of the two, and a layout with a place for
/// both that stops the plugin.
#[test]
fn a_plugin_that_the_layout_would_hide_is_not_written() {
    let card = "\"ci-builds.card\" or \"...\" to overview";
    let item = "\"ci-builds.item\" or \"...\" to status_bar";
    let both = format!("{card}, and {item}");
    let mut app = Watched::start(&[]);
    name_plugin(&mut app.rt, "CI builds");
    for (overview, status_bar, missing) in [
        (["running"], ["connection"], both.as_str()),
        (["running"], ["..."], card),
        (["running"], ["ci-builds.item"], card),
        (["..."], ["connection"], item),
        (["ci-builds.card"], ["connection"], item),
    ] {
        let layout = json!({ "overview": overview, "status_bar": status_bar });
        configure(&mut app.rt, json!({}), layout);
        let words = format!("The layout in config.json would hide the plugin. Add {missing}.");
        app.create_plugin(|rt| shows(rt, &words));
        assert!(!app.scripts.join("plugins/ci-builds").exists(), "{missing}");
    }

    let layout = json!({ "overview": ["ci-builds.card"], "status_bar": ["ci-builds.item"] });
    configure(&mut app.rt, json!({}), layout);
    app.create_plugin(|rt| shows(rt, "Hello from CI builds"));
    assert!(entry(&app.rt, "ci-builds.item").is_some());
}

/// Catches a folder that the app writes although it reads no plugins, and an error about that for a
/// folder that exists.
#[test]
fn an_app_without_plugins_creates_none() {
    let options = LaunchOptions {
        no_plugins: true,
        ..LaunchOptions::default()
    };
    let mine = ("plugins/mine/notes.txt", "mine");
    let mut app = Watched::start_with("config", options, &[mine]);
    name_plugin(&mut app.rt, "CI builds");
    let words = "usine runs without plugins. Start it without --no-plugins.";
    app.create_plugin(|rt| shows(rt, words));
    assert!(!app.scripts.join("plugins/ci-builds").exists());

    name_plugin(&mut app.rt, "Mine");
    app.create_plugin(|rt| shows(rt, "A plugin named mine exists"));
    let kept = fs::read_to_string(app.scripts.join(mine.0));
    assert_eq!(kept.expect("the file"), mine.1);
}

/// Catches a write that fails without a word, and the half of a plugin that it leaves, which also
/// takes the name.
#[cfg(target_os = "linux")]
#[test]
fn a_write_that_fails_on_the_third_file_shows_the_error_and_leaves_no_folder() {
    // Linux takes paths of up to 4095 bytes. In a folder whose path has 4083, `AGENTS.md` and
    // `init.js` fit, and `jsconfig.json` doesn't.
    let folder = 4083 - "/plugins/ci-builds".len();
    let root = tempfile::tempdir().expect("a folder");
    let mut left = folder - root.path().as_os_str().len();
    let mut config = PathBuf::new();
    while left > 0 {
        // No part can have more than 255 bytes, and a part of 0 bytes doesn't count.
        let part = if left > 202 { 200 } else { left - 1 };
        config.push("c".repeat(part));
        left -= part + 1;
    }
    let mut app = Watched::start_with(config, LaunchOptions::default(), &[]);
    assert_eq!(app.scripts.as_os_str().len(), folder);

    name_plugin(&mut app.rt, "CI builds");
    app.create_plugin(|rt| shows(rt, "File name too long (os error 36)"));
    let plugins = fs::read_dir(app.scripts.join("plugins")).expect("the folder");
    assert_eq!(plugins.count(), 0);
    assert!(app.rt.take_path_requests().is_empty());
}

/// Catches a new plugin that stays off, now or after the next launch, because one with its ID was
/// off before its folder was removed.
#[test]
fn a_new_plugin_is_on_after_an_earlier_one_with_its_id_was_off() {
    let mut app = Watched::start(&[(
        "config.json",
        r#"{ "plugins": { "ci-builds": { "enabled": false } } }"#,
    )]);
    name_plugin(&mut app.rt, "CI builds");
    app.create_plugin(|rt| shows(rt, "Hello from CI builds"));
    assert_eq!(status(&app.rt, "ci-builds"), Status::On);
    eventually(|| {
        app.exchange();
        let saved = fs::read_to_string(app.scripts.join("config.json")).ok()?;
        let saved: Value = serde_json::from_str(&saved).ok()?;
        (saved["plugins"]["ci-builds"]["enabled"] == true).then_some(())
    });
}

/// Catches a folder that the app can't run as a plugin, or whose commands cover those of the app.
#[test]
fn a_name_without_an_id_that_a_plugin_can_have_keeps_create_disabled() {
    for name in ["", " ", "!?", "Nav", "User", "2nd build"] {
        let (mut rt, mut sent) = mount(Vec::new(), &[]);
        name_plugin(&mut rt, name);
        assert!(is_disabled(&rt, CREATE), "{name}");
        press_key(&mut rt, Key::Enter);
        let mut sent = std::iter::from_fn(|| sent.try_recv().ok());
        let creates = |sent| matches!(sent, AppCommand::CreateDesktopPlugin { .. });
        assert!(!sent.any(creates), "{name}");
    }
}

/// Catches an example that fails, or that has a property that the app doesn't know.
#[test]
fn the_example_starts_without_an_error() {
    let manifest = include_str!("../../../../../examples/desktop-plugins/hello/plugin.json");
    let code = include_str!("../../../../../examples/desktop-plugins/hello/init.js");
    let manifest = serde_json::from_str(manifest).expect("JSON");
    let hello = plugin_from(PluginSource::LaunchOption, "hello", &manifest, code);
    let (rt, _sent) = mount(vec![hello], &[]);
    assert_eq!(
        status(&rt, "hello"),
        Status::On,
        "{:?}",
        problem(&rt, "hello")
    );
    assert!(shows(&rt, "Hello from Hello"));
    assert_eq!(log(&rt, "hello"), Vec::<String>::new());
}
