//! **New desktop plugin…**, from the name to the card on Overview.

use std::fs;

use super::watch::{Watched, eventually};
use super::*;

const CREATE: &str = "new-desktop-plugin-create";

impl Watched {
    /// Opens the dialog and types `name`.
    fn name_plugin(&mut self, name: &str) {
        self.rt.update(|state, tx| {
            state.run_command(ids::DESKTOP_PLUGINS_NEW, tx);
        });
        frame(&mut self.rt);
        press_key(&mut self.rt, Key::Text(name.to_owned()));
    }

    /// Presses **Create**, and runs the app until `done`.
    fn create_plugin(&mut self, done: impl Fn(&Runtime<AppState>) -> bool) {
        self.rt.click(CREATE);
        eventually(|| {
            while let Ok(command) = self.sent.try_recv() {
                let about_plugins = matches!(
                    command,
                    AppCommand::CreateDesktopPlugin(_) | AppCommand::SetPluginEnabled { .. }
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
            done(&self.rt).then_some(())
        });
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
    app.name_plugin("CI builds");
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

/// Catches a new plugin that replaces the work of the user, or that says nothing about it.
#[test]
fn the_name_of_an_existing_folder_shows_an_error_and_changes_no_file() {
    let mut app = Watched::start(&[("plugins/ci-builds/notes.txt", "mine")]);
    app.name_plugin("CI builds");
    app.create_plugin(|rt| shows(rt, "A plugin named ci-builds exists"));
    let folder = app.scripts.join("plugins/ci-builds");
    let files = fs::read_dir(&folder).expect("the folder");
    assert_eq!(files.count(), 1);
    let notes = fs::read_to_string(folder.join("notes.txt"));
    assert_eq!(notes.expect("the file"), "mine");

    press_key(&mut app.rt, Key::Text(" 2".to_owned()));
    assert!(!shows(&app.rt, "A plugin named ci-builds exists"));
    assert!(!is_disabled(&app.rt, CREATE));
}

/// Catches a new plugin that stays off because one with its ID was off before its folder was
/// removed.
#[test]
fn a_new_plugin_is_on_after_an_earlier_one_with_its_id_was_off() {
    let mut app = Watched::start(&[(
        "config.json",
        r#"{ "plugins": { "ci-builds": { "enabled": false } } }"#,
    )]);
    app.name_plugin("CI builds");
    app.create_plugin(|rt| shows(rt, "Hello from CI builds"));
    assert_eq!(status(&app.rt, "ci-builds"), Status::On);
}

/// Catches a folder that the app can't run as a plugin, or whose commands cover those of the app.
#[test]
fn a_name_without_an_id_that_a_plugin_can_have_keeps_create_disabled() {
    for name in ["", " ", "!?", "Nav", "User", "2nd build"] {
        let (mut rt, mut sent) = mount(Vec::new(), &[]);
        rt.update(|state, tx| {
            state.run_command(ids::DESKTOP_PLUGINS_NEW, tx);
        });
        frame(&mut rt);
        press_key(&mut rt, Key::Text(name.to_owned()));
        assert!(is_disabled(&rt, CREATE), "{name}");
        press_key(&mut rt, Key::Enter);
        let mut sent = std::iter::from_fn(|| sent.try_recv().ok());
        let creates = |sent| matches!(sent, AppCommand::CreateDesktopPlugin(_));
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
