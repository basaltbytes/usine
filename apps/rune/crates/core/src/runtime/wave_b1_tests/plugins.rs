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
    let saved = std::fs::read_to_string(&app.file).expect("config.json");
    let saved: Value = serde_json::from_str(&saved).expect("JSON");
    assert_eq!(saved["plugins"], json!({ "builds": { "enabled": false } }));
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
    let saved = std::fs::read_to_string(&app.file).expect("config.json");
    let saved: Value = serde_json::from_str(&saved).expect("JSON");
    assert_eq!(saved["plugins"], json!({ "builds": { "enabled": false } }));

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
    let id = None;
    app.handle.send(AppCommand::LoadDesktopPlugins { id });
    app.readable(true).await;
    let events = app.sink.snapshot();
    let read = events.iter().filter(|event| {
        matches!(event, BackendEvent::PluginFilesLoaded(files) if !files.scripts.is_empty())
    });
    assert_eq!(read.count(), 0);
}
