use std::collections::BTreeSet;

use super::preferences::App;
use super::*;
use crate::plugins::{PluginFiles, blocked};

impl App {
    /// The scripts that `config.json` turns off, as the app hears it after event `from`.
    async fn disabled(&self, from: usize) -> PluginFiles {
        self.sink
            .wait_for(from, |event| match event {
                BackendEvent::PluginFilesLoaded(files) if files.disabled.is_some() => {
                    Some(files.clone())
                }
                _ => None,
            })
            .await
    }
}

/// Catches a script that blocks the window at each launch, so that the user can't turn it off.
#[tokio::test]
async fn a_script_that_blocked_the_window_is_off_at_the_next_launch() {
    let tmp = TempDir::new().expect("temp dir");
    let note = temp_paths(&tmp).blocked_plugin_file;
    blocked::note(&note, "builds").expect("the note");

    let app = App::launch(&tmp, "{}");
    let files = app.disabled(0).await;
    assert_eq!(files.blocked.as_deref(), Some("builds"));
    assert_eq!(files.disabled, Some(BTreeSet::from(["builds".to_owned()])));
    assert!(!note.exists(), "the note is for one launch");
    assert_eq!(
        saved(&app)["plugins"],
        json!({ "builds": { "enabled": false } })
    );
}

fn saved(app: &App) -> Value {
    let saved = std::fs::read_to_string(&app.file).expect("config.json");
    serde_json::from_str(&saved).expect("JSON")
}

/// Catches a note that is gone before `config.json` has the script off, so that a restart in
/// between, or a file with a typo, lets the script block the window again.
#[tokio::test]
async fn a_note_about_a_blocked_window_stays_until_the_script_is_off_in_the_file() {
    let off = Some(BTreeSet::from(["builds".to_owned()]));
    let entry = json!({ "builds": { "enabled": false } });
    for restarts in [true, false] {
        let tmp = TempDir::new().expect("temp dir");
        let paths = temp_paths(&tmp);
        blocked::note(&paths.blocked_plugin_file, "builds").expect("the note");
        let app = App::launch(&tmp, "{,");
        assert_eq!(app.disabled(0).await.disabled, off);
        app.readable(false).await;
        assert!(paths.blocked_plugin_file.exists());

        let app = if restarts {
            app.handle.shutdown_and_wait();
            App::launch(&tmp, "{}")
        } else {
            app.edit("{}");
            app
        };
        app.readable(true).await;
        assert_eq!(app.disabled(0).await.disabled, off);
        assert_eq!(saved(&app)["plugins"], entry, "restarts: {restarts}");
        assert!(!paths.blocked_plugin_file.exists());
    }
}

/// Catches a note about one script that takes a newer note about another one with it.
#[tokio::test]
async fn a_newer_note_about_another_script_is_kept_for_the_next_launch() {
    let tmp = TempDir::new().expect("temp dir");
    let note = temp_paths(&tmp).blocked_plugin_file;
    blocked::note(&note, "builds").expect("the note");
    // The app can't save that `builds` is off, so it holds on to the note.
    let app = App::launch(&tmp, "{,");
    app.readable(false).await;

    blocked::note(&note, "deploys").expect("a newer note");
    app.edit("{}");
    app.readable(true).await;
    let off = json!({ "enabled": false });
    assert_eq!(saved(&app)["plugins"], json!({ "builds": off }));
    app.handle.shutdown_and_wait();

    let config = std::fs::read_to_string(&app.file).expect("config.json");
    let app = App::launch(&tmp, &config);
    let files = app.disabled(0).await;
    assert_eq!(files.blocked.as_deref(), Some("deploys"));
    app.readable(true).await;
    let both = json!({ "builds": off, "deploys": off });
    assert_eq!(saved(&app)["plugins"], both);
    assert!(!note.exists());
}

/// Catches a launch that trips over the note when the app stopped after the save and before it
/// removed the note.
#[tokio::test]
async fn a_note_that_outlived_its_save_changes_nothing_more() {
    let tmp = TempDir::new().expect("temp dir");
    let note = temp_paths(&tmp).blocked_plugin_file;
    blocked::note(&note, "builds").expect("the note");
    let config = json!({ "plugins": { "builds": { "enabled": false, "settings": 1 } } });
    let app = App::launch(&tmp, &config.to_string());
    let files = app.disabled(0).await;
    assert_eq!(files.blocked.as_deref(), Some("builds"));
    assert_eq!(files.disabled, Some(BTreeSet::from(["builds".to_owned()])));
    app.readable(true).await;
    assert_eq!(saved(&app)["plugins"], config["plugins"]);
    assert!(!note.exists());
}

/// Catches a switch that `config.json` doesn't keep, and an edit of that file that the app shows
/// only after a restart.
#[tokio::test]
async fn config_json_and_the_app_agree_on_which_scripts_are_off() {
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, "{}");
    assert_eq!(app.disabled(0).await.disabled, Some(BTreeSet::new()));

    app.handle.send(AppCommand::SetPluginEnabled {
        id: "builds".to_owned(),
        enabled: false,
    });
    app.readable(true).await;
    assert_eq!(
        saved(&app)["plugins"],
        json!({ "builds": { "enabled": false } })
    );

    let from = app.sink.len();
    app.edit(r#"{ "plugins": { "user": { "enabled": false } } }"#);
    app.handle.send(AppCommand::ReloadConfig);
    let files = app.disabled(from).await;
    assert_eq!(files.disabled, Some(BTreeSet::from(["user".to_owned()])));
}

/// Catches `--no-plugins` that still reads the script that breaks the app.
#[tokio::test]
async fn no_plugins_reads_no_script() {
    let tmp = TempDir::new().expect("temp dir");
    let config = temp_paths(&tmp).config_dir;
    std::fs::create_dir_all(&config).expect("the folder");
    std::fs::write(config.join("init.js"), "").expect("init.js");
    let options = LaunchOptions {
        no_plugins: true,
        ..LaunchOptions::default()
    };
    let app = App::launch_with(&tmp, "{}", options);
    let files = app.disabled(0).await;
    assert!(files.complete && files.scripts.is_empty());
    // A reader that runs answers this with what it read.
    let id = None;
    app.handle.send(AppCommand::LoadDesktopPlugins { id });
    let answer = |event: &BackendEvent| match event {
        BackendEvent::PluginFilesLoaded(files) if files.complete && files.disabled.is_none() => {
            Some(files.scripts.len())
        }
        _ => None,
    };
    assert_eq!(app.sink.wait_for(0, answer).await, 0);
}
