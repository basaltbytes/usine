use std::path::PathBuf;

use super::*;
use crate::config::{PresenceChange, TABS};
use crate::keychain::SecretStoreError;
use crate::runtime::RuntimeHandle;
use crate::version_gate::UpdateChannel;

/// A keychain that lists the items written to it, and refuses to write one.
pub(super) struct TestStore {
    items: MemorySecretStore,
    writes: Mutex<Vec<String>>,
    refused: Mutex<Option<String>>,
}

impl TestStore {
    fn new() -> Self {
        Self {
            items: MemorySecretStore::persistent(),
            writes: Mutex::default(),
            refused: Mutex::default(),
        }
    }

    /// The key of each item written so far, the refused ones too.
    pub(super) fn writes(&self) -> Vec<String> {
        self.writes.lock().expect("lock").clone()
    }

    pub(super) fn refuse(&self, key: &str) {
        *self.refused.lock().expect("lock") = Some(key.to_owned());
    }
}

impl SecretStore for TestStore {
    fn status(&self) -> KeychainStatus {
        self.items.status()
    }

    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        self.items.get(key)
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretStoreError> {
        self.writes.lock().expect("lock").push(key.to_owned());
        if self.refused.lock().expect("lock").as_deref() == Some(key) {
            return Err(SecretStoreError::Backend("refused".to_owned()));
        }
        self.items.set(key, secret)
    }

    fn delete(&self, key: &str) -> Result<(), SecretStoreError> {
        self.items.delete(key)
    }
}

/// The app running on a `config.json` that the test edits by hand.
pub(super) struct App {
    pub(super) handle: RuntimeHandle,
    pub(super) sink: Arc<EventRecorder>,
    pub(super) store: Arc<TestStore>,
    pub(super) file: PathBuf,
}

impl App {
    pub(super) fn launch(tmp: &TempDir, config: &str) -> Self {
        Self::launch_with(tmp, config, LaunchOptions::default())
    }

    pub(super) fn launch_with(tmp: &TempDir, config: &str, options: LaunchOptions) -> Self {
        let paths = temp_paths(tmp);
        let file = paths.config_file.clone();
        std::fs::create_dir_all(&paths.config_dir).expect("create config dir");
        std::fs::write(&file, config).expect("write config");
        Self::start(paths, file, options)
    }

    /// Launches the app with the local server that answers at `url`.
    pub(super) fn launch_local(tmp: &TempDir, url: &str) -> Self {
        let paths = temp_paths(tmp);
        let file = paths.config_file.clone();
        let local = Some((url.to_owned(), "admin".to_owned()));
        Self::start_with(paths, file, LaunchOptions::default(), local)
    }

    fn start(paths: DesktopPaths, file: PathBuf, options: LaunchOptions) -> Self {
        Self::start_with(paths, file, options, None)
    }

    fn start_with(
        paths: DesktopPaths,
        file: PathBuf,
        options: LaunchOptions,
        local: Option<(String, String)>,
    ) -> Self {
        let sink = Arc::new(EventRecorder::new());
        let store = Arc::new(TestStore::new());
        let mut cfg = ActorStartConfig::new(options, sink.clone(), store.clone());
        cfg.paths_override = Some(paths);
        cfg.headless = true;
        cfg.preconnected_local = local;
        Self {
            handle: start_runtime_with_config(cfg),
            sink,
            store,
            file,
        }
    }

    /// Replaces the file at once, so that the app never reads half an edit.
    pub(super) fn edit(&self, config: &str) {
        let edited = self.file.with_extension("edited");
        std::fs::write(&edited, config).expect("write edit");
        std::fs::rename(&edited, &self.file).expect("replace config");
    }

    pub(super) fn fold(&self, key: &str) {
        self.handle.send(AppCommand::SetSidebarFolded {
            key: key.to_owned(),
            folded: true,
        });
    }

    /// Whether the last read of the file worked, which decides if the app shows its notice.
    pub(super) async fn readable(&self, expected: bool) {
        let from = self.sink.len();
        self.handle.send(AppCommand::ReloadConfig);
        self.sink
            .wait_for(from, |event| match event {
                BackendEvent::OperatorConfigLoaded(result) => {
                    (result.is_ok() == expected).then_some(())
                }
                _ => None,
            })
            .await;
    }

    /// Lets the app finish what it was sent, and returns what `config.json` then holds.
    pub(super) fn quit(self) -> Value {
        self.handle.shutdown_and_wait();
        let text = std::fs::read_to_string(&self.file).expect("read config");
        serde_json::from_str(&text).expect("valid config")
    }
}

/// Two connections that nothing answers, the second one in use, and the other saved preferences.
pub(super) fn full_config() -> Value {
    json!({
        "connections": [
            { "id": "a", "name": "Staging", "kind": "remote", "origin": "http://127.0.0.1:1" },
            { "id": "b", "name": "Prod", "kind": "remote", "origin": "http://127.0.0.1:2" }
        ],
        "active_connection_id": "b",
        "folded_lanes": { "core/done": true },
        "folded_sidebar": ["project:core"],
        "update_channel": "next"
    })
}

fn names(event: &BackendEvent) -> Option<(Vec<String>, Option<String>)> {
    match event {
        BackendEvent::ConnectionsUpdated {
            connections,
            active_connection_id,
            ..
        } if !connections.is_empty() => Some((
            connections.iter().map(|c| c.name.clone()).collect(),
            active_connection_id.clone(),
        )),
        _ => None,
    }
}

/// Catches a save that writes the empty config of a failed launch over the file, once its typo is
/// corrected.
#[tokio::test]
async fn a_typo_at_launch_costs_no_saved_connection() {
    for reload in [true, false] {
        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch(&tmp, &format!("{},", full_config()));
        app.fold("agents");
        app.readable(false).await;

        app.edit(&full_config().to_string());
        if reload {
            app.readable(true).await;
        }
        app.fold("workers");
        let (saved, active) = app.sink.wait_for(0, names).await;
        assert_eq!(saved, ["Staging", "Prod"]);
        assert_eq!(active.as_deref(), Some("b"));
        // As after a launch that reads the file, the app opens the active connection.
        app.sink
            .wait_for(0, |event| match event {
                BackendEvent::ConnectionsUpdated {
                    running_connection_id,
                    ..
                } => (running_connection_id.as_deref() == Some("b")).then_some(()),
                _ => None,
            })
            .await;
        app.sink
            .wait_for(0, |event| match event {
                BackendEvent::UpdaterChanged(updater) => {
                    (updater.active_channel == UpdateChannel::Next).then_some(())
                }
                _ => None,
            })
            .await;
        app.sink
            .wait_for(0, |event| match event {
                BackendEvent::PreferencesLoaded { folded_lanes, .. } => {
                    folded_lanes.contains_key("core/done").then_some(())
                }
                _ => None,
            })
            .await;

        let file = app.quit();
        let expected = full_config();
        for key in ["active_connection_id", "folded_lanes", "update_channel"] {
            assert_eq!(file[key], expected[key], "{key}");
        }
        let origins = |config: &Value| [0, 1].map(|n| config["connections"][n]["origin"].clone());
        assert_eq!(origins(&file), origins(&expected));
        // The fold made while the file was invalid is saved with the one made after.
        let folds = json!(["agents", "project:core", "workers"]);
        assert_eq!(file["folded_sidebar"], folds);
    }
}

/// Catches a channel that the switch of the updates window changes only until the next start.
#[tokio::test]
async fn a_switched_update_channel_survives_a_restart() {
    let tmp = TempDir::new().expect("temp dir");
    // Without a saved channel, the app starts on the channel of the build that runs the tests.
    let mut app = App::launch(&tmp, &json!({ "update_channel": "stable" }).to_string());
    for channel in [UpdateChannel::Next, UpdateChannel::Stable] {
        app.handle.send(AppCommand::ToggleUpdateChannel);
        let file = app.file.clone();
        assert_eq!(app.quit()["update_channel"], channel.as_str());

        app = App::start(temp_paths(&tmp), file, LaunchOptions::default());
        let restored = app.sink.wait_for(0, |event| match event {
            BackendEvent::UpdaterChanged(updater) => Some(updater.active_channel),
            _ => None,
        });
        assert_eq!(restored.await, channel);
    }
}

/// Catches a connection or an update channel that looks saved and is gone after a restart.
#[tokio::test]
async fn an_action_that_cannot_be_saved_reports_failure_and_changes_nothing() {
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &full_config().to_string());
    app.sink.wait_for(0, names).await;
    let invalid = "{ \"keymap\": { \"mod+j\": null, } }";
    app.edit(invalid);
    app.handle.send(AppCommand::RequestUpdateChannelSwitch(
        UpdateChannel::Stable,
    ));

    let from = app.sink.len();
    let rename = || AppCommand::RenameConnection {
        id: "a".to_owned(),
        name: "Renamed".to_owned(),
    };
    let actions = [
        rename(),
        AppCommand::RemoveConnection { id: "a".to_owned() },
        AppCommand::AddRemoteConnection {
            origin: "http://127.0.0.1:3".to_owned(),
            name: None,
        },
        AppCommand::AddLocalConnection {
            instance_dir: tmp.path().join("other"),
            name: None,
        },
        AppCommand::ConfirmUpdateChannelSwitch,
        AppCommand::ToggleUpdateChannel,
    ];
    for action in actions {
        let sent = format!("{action:?}");
        let from = app.sink.len();
        app.handle.send(action);
        let failed = app.sink.wait_for(from, |event| match event {
            BackendEvent::ActionFinished { error, .. } => error.clone(),
            _ => None,
        });
        let error = failed.await;
        assert!(error.contains("trailing comma"), "{sent}: {error}");
    }
    // The file was valid when the app started, so the first failed save shows the notice.
    let events = app.sink.snapshot().split_off(from);
    let notices = events
        .iter()
        .filter(|event| matches!(event, BackendEvent::OperatorConfigLoaded(Err(_))));
    assert_eq!(notices.count(), 1);
    for (saved, _) in events.iter().filter_map(names) {
        assert_eq!(saved, ["Staging", "Prod"]);
    }
    assert_eq!(std::fs::read_to_string(&app.file).expect("read"), invalid);

    app.edit(&full_config().to_string());
    let from = app.sink.len();
    app.handle.send(rename());
    app.sink
        .wait_for(from, |event| match event {
            BackendEvent::OperatorConfigLoaded(result) => result.is_ok().then_some(()),
            _ => None,
        })
        .await;
    let file = app.quit();
    assert_eq!(file["connections"][0]["name"], "Renamed");
    assert_eq!(file["connections"][1]["name"], "Prod");
    assert_eq!(file["update_channel"], "next");
}

/// Catches an empty file, which holds nothing to lose, that keeps every change from being saved.
#[tokio::test]
async fn an_empty_file_is_repaired_by_the_next_save() {
    for empty in ["", " \n"] {
        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch(&tmp, empty);
        app.readable(true).await;
        app.fold("agents");
        assert_eq!(app.quit()["folded_sidebar"], json!(["agents"]));
    }
}

/// Catches one value or one key that makes the whole file unreadable, and a save that removes what
/// the app could not read.
#[tokio::test]
async fn one_bad_value_does_not_drop_the_others() {
    let mut config = full_config();
    config["update_channel"] = json!("beta");
    config["connections"][0]["kind"] = json!("remotee");
    config["notes"] = json!({ "accent": "teal" });
    let text = config.to_string();
    let text = text.trim_end_matches('}');
    let layouts = r#""layout": { "status_bar": [] }, "layout": { "status_bar": ["running"] }"#;

    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &format!("{text}}}, {layouts} }}"));
    let (saved, active) = app.sink.wait_for(0, names).await;
    assert_eq!(
        (saved, active.as_deref()),
        (vec!["Prod".to_owned()], Some("b"))
    );
    let read = app.sink.wait_for(0, |event| match event {
        BackendEvent::OperatorConfigLoaded(config) => config.clone().ok(),
        _ => None,
    });
    let read = read.await;
    assert_eq!(read.layout["status_bar"], json!(["running"]));
    let skipped = read.skipped.join(" ");
    assert!(skipped.contains("update_channel"), "{skipped}");
    assert!(skipped.contains("connections[0]"), "{skipped}");

    app.fold("agents");
    let file = app.quit();
    assert_eq!(file["folded_sidebar"], json!(["agents", "project:core"]));
    assert_eq!(file["update_channel"], "beta");
    assert_eq!(file["notes"], config["notes"]);
    let connections = file["connections"].as_array().expect("connections");
    assert_eq!(connections.len(), 2);
    assert!(connections.contains(&config["connections"][0]));
}

/// Catches a new connection that replaces the ones the app could not read.
#[tokio::test]
async fn connections_that_are_not_a_list_are_not_replaced() {
    let config = json!({ "connections": { "prod": "http://127.0.0.1:2" } });
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &config.to_string());
    app.handle.send(AppCommand::AddRemoteConnection {
        origin: "http://127.0.0.1:3".to_owned(),
        name: None,
    });
    let failed = app.sink.wait_for(0, |event| match event {
        BackendEvent::ActionFinished { error, .. } => error.clone(),
        _ => None,
    });
    assert!(failed.await.contains("isn't a list"));
    app.fold("agents");
    let file = app.quit();
    assert_eq!(file["connections"], config["connections"]);
    assert_eq!(file["folded_sidebar"], json!(["agents"]));
}

/// Catches a save that turns a `config.json` linked from a dotfiles repository into a regular file
/// that everyone can read.
#[cfg(unix)]
#[tokio::test]
async fn a_linked_file_stays_a_link_and_keeps_its_mode() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let tmp = TempDir::new().expect("temp dir");
    let target = tmp.path().join("dotfiles.json");
    std::fs::write(&target, "{}").expect("write target");
    let private = std::fs::Permissions::from_mode(0o600);
    std::fs::set_permissions(&target, private).expect("set mode");
    let paths = temp_paths(&tmp);
    let file = paths.config_file.clone();
    std::fs::create_dir_all(&paths.config_dir).expect("create config dir");
    symlink(&target, &file).expect("link config");

    let app = App::start(paths, file.clone(), LaunchOptions::default());
    app.fold("agents");
    app.quit();
    let link = std::fs::symlink_metadata(&file).expect("link metadata");
    assert!(link.file_type().is_symlink());
    let saved = std::fs::read_to_string(&target).expect("read target");
    assert!(saved.contains("agents"), "{saved}");
    let mode = std::fs::metadata(&target).expect("metadata").permissions();
    assert_eq!(mode.mode() & 0o777, 0o600);
}

#[tokio::test]
async fn sidebar_folds_come_back_after_a_restart_and_unfolded_ones_do_not() {
    let tmp = TempDir::new().expect("temp dir");
    let start = || {
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions::default(),
            sink.clone(),
            Arc::new(MemorySecretStore::persistent()),
        );
        cfg.paths_override = Some(temp_paths(&tmp));
        cfg.headless = true;
        (start_runtime_with_config(cfg), sink)
    };
    let folded = |event: &BackendEvent| match event {
        BackendEvent::PreferencesLoaded { folded_sidebar, .. } => {
            Some(folded_sidebar.iter().cloned().collect::<Vec<_>>())
        }
        _ => None,
    };

    let (handle, sink) = start();
    assert!(sink.wait_for(0, folded).await.is_empty());
    // A section of a script goes by its full ID, which holds a dot.
    for (key, folded) in [
        ("agents", true),
        ("project:core", true),
        ("builds.queue", true),
        ("agents", false),
    ] {
        handle.send(AppCommand::SetSidebarFolded {
            key: key.to_owned(),
            folded,
        });
    }
    handle.shutdown_and_wait();

    let (handle, sink) = start();
    assert_eq!(
        sink.wait_for(0, folded).await,
        ["builds.queue", "project:core"]
    );
    handle.shutdown_and_wait();
}

/// Catches a choice that comes back after a restart, one that is saved over a hand edit of the other
/// choice, and an edit of the file that the app ignores.
#[tokio::test]
async fn each_presence_choice_outlives_a_restart_and_keeps_a_hand_edit_of_the_other() {
    let presence = |event: &BackendEvent| match event {
        BackendEvent::PresenceLoaded(presence) => Some((presence.app_badge, presence.menu_bar)),
        _ => None,
    };
    let both_off =
        |event: &BackendEvent| presence(event).filter(|loaded| *loaded == (false, false));
    let cases = [
        (r#"{ "menu_bar": false }"#, PresenceChange::AppBadge(false)),
        (r#"{ "app_badge": false }"#, PresenceChange::MenuBar(false)),
    ];
    for (edit, change) in cases {
        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch(&tmp, "{}");
        assert_eq!(app.sink.wait_for(0, presence).await, (true, true));
        app.edit(edit);
        app.handle.send(AppCommand::ChangePresence(change));
        // The window learns of the edit that the save found.
        app.sink.wait_for(0, both_off).await;
        let file = app.quit();
        let saved = (&file["app_badge"], &file["menu_bar"]);
        assert_eq!(saved, (&json!(false), &json!(false)), "{change:?}");

        let app = App::launch(&tmp, &file.to_string());
        assert_eq!(app.sink.wait_for(0, presence).await, (false, false));
        let from = app.sink.len();
        app.edit(r#"{ "app_badge": false }"#);
        app.handle.send(AppCommand::ReloadConfig);
        assert_eq!(app.sink.wait_for(from, presence).await, (false, true));
        app.quit();
    }
}

/// Catches a theme that is lost after a restart, and an edit of the file that the app ignores.
#[tokio::test]
async fn the_theme_outlives_a_restart_and_follows_the_file() {
    let theme = |event: &BackendEvent| match event {
        BackendEvent::ThemeLoaded(theme) => Some(theme.clone()),
        _ => None,
    };
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, "{}");
    assert_eq!(app.sink.wait_for(0, theme).await, None);
    app.handle.send(AppCommand::SetTheme("latte".to_owned()));
    let file = app.quit();

    let app = App::launch(&tmp, &file.to_string());
    assert_eq!(app.sink.wait_for(0, theme).await.as_deref(), Some("latte"));
    let from = app.sink.len();
    app.edit(r#"{ "theme": "typo" }"#);
    // A save finds the edit too, and the app then names the theme that it doesn't have.
    app.fold("agents");
    assert_eq!(
        app.sink.wait_for(from, theme).await.as_deref(),
        Some("typo")
    );
    let named = |event: &BackendEvent| match event {
        BackendEvent::OperatorConfigLoaded(_) => Some(()),
        _ => None,
    };
    app.sink.wait_for(from, named).await;
    app.quit();
}

/// Catches an experimental feature that is off again after a restart, an edit of the file that
/// **Reload config.json** ignores, and one that comes with the key bindings of an earlier read.
#[tokio::test]
async fn an_experimental_feature_outlives_a_restart_and_follows_the_file() {
    let tabs = |event: &BackendEvent| match event {
        BackendEvent::ExperimentalLoaded { flags, keymap } => Some((
            flags.is_on(TABS),
            keymap["mod+j"].as_str().map(str::to_owned),
        )),
        _ => None,
    };
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, "{}");
    assert_eq!(app.sink.wait_for(0, tabs).await, (false, None));
    app.handle.send(AppCommand::SetExperimental {
        flag: TABS,
        on: true,
    });
    let file = app.quit();

    let app = App::launch(&tmp, &file.to_string());
    assert_eq!(app.sink.wait_for(0, tabs).await, (true, None));
    let from = app.sink.len();
    app.edit(r#"{ "keymap": { "mod+j": "nav.overview" } }"#);
    app.handle.send(AppCommand::ReloadConfig);
    let bound = Some("nav.overview".to_owned());
    assert_eq!(app.sink.wait_for(from, tabs).await, (false, bound));
    app.quit();
}

/// Catches a saved preference that writes the key bindings or the layout of the launch over an edit
/// made since, or that replaces a file whose edit left it invalid.
#[tokio::test]
async fn settings_edited_while_the_app_runs_survive_a_saved_preference() {
    let tmp = TempDir::new().expect("temp dir");
    let file = temp_paths(&tmp).config_file;
    let edit = |text: &str| {
        std::fs::create_dir_all(file.parent().expect("config dir")).expect("create config dir");
        std::fs::write(&file, text).expect("edit config");
    };
    edit(r#"{ "keymap": { "mod+j": "view.refresh" } }"#);

    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions::default(),
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
    );
    cfg.paths_override = Some(temp_paths(&tmp));
    cfg.headless = true;
    let handle = start_runtime_with_config(cfg);
    let bound_to = |command: &'static str| {
        move |event: &BackendEvent| match event {
            BackendEvent::OperatorConfigLoaded(Ok(config)) => {
                (config.keymap["mod+j"] == command).then(|| config.layout.clone())
            }
            _ => None,
        }
    };
    let fold = |key: &str| AppCommand::SetSidebarFolded {
        key: key.to_owned(),
        folded: true,
    };
    sink.wait_for(0, bound_to("view.refresh")).await;

    edit(r#"{ "keymap": { "mod+j": "palette.open" }, "layout": { "status_bar": ["running"] } }"#);
    handle.send(fold("agents"));
    handle.send(AppCommand::ReloadConfig);
    let layout = sink.wait_for(0, bound_to("palette.open")).await;
    assert_eq!(layout["status_bar"][0], "running");
    let saved = std::fs::read_to_string(&file).expect("read config");
    assert!(saved.contains("agents"), "{saved}");

    let invalid = r#"{ "keymap": { "mod+j": "palette.open", } }"#;
    edit(invalid);
    handle.send(fold("workers"));
    handle.send(AppCommand::ReloadConfig);
    let refused = |event: &BackendEvent| match event {
        BackendEvent::OperatorConfigLoaded(Err(_)) => Some(()),
        _ => None,
    };
    sink.wait_for(0, refused).await;
    assert_eq!(
        std::fs::read_to_string(&file).expect("read config"),
        invalid
    );
    handle.shutdown_and_wait();
}
