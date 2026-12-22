//! What the app does when `config.json` changes by hand under the connection it runs.

use super::preferences::{App, full_config};
use super::*;

const ORIGIN: &str = "http://127.0.0.1:9";

fn from_origin() -> LaunchOptions {
    LaunchOptions {
        origin: Some(ORIGIN.to_owned()),
        ..LaunchOptions::default()
    }
}

pub(super) fn running(event: &BackendEvent) -> Option<String> {
    match event {
        BackendEvent::ConnectionsUpdated {
            running_connection_id,
            ..
        } => running_connection_id.clone(),
        _ => None,
    }
}

impl App {
    pub(super) fn last_running(&self) -> Option<String> {
        self.sink.snapshot().iter().rev().find_map(running)
    }

    /// Returns the stored token of connection `id`, without the server that issued it.
    pub(super) fn token(&self, id: &str) -> Option<String> {
        let item = self
            .store
            .get(&format!("connection:{id}"))
            .expect("token")?;
        let stored: Value = serde_json::from_str(&item).expect("item");
        Some(stored["token"].as_str().expect("token").to_owned())
    }

    /// Stores the token that `origin` issued for connection `id`.
    pub(super) fn store_token(&self, id: &str, origin: &str, token: &str) {
        self.store_item(id, &token_item(origin, token));
    }

    pub(super) fn store_item(&self, id: &str, item: &str) {
        let key = format!("connection:{id}");
        self.store.set(&key, item).expect("store item");
    }

    fn sign_in(&self, id: &str, origin: &str) {
        self.store_token(id, origin, "secret");
    }

    /// Signs in to connection `id` in the browser, with `during` before the browser returns.
    pub(super) async fn browser_sign_in(&self, id: &str, during: impl FnOnce()) {
        self.handle.send(AppCommand::SetUrlSchemeRegistered(true));
        let from = self.sink.len();
        self.handle.send(AppCommand::StartRemoteBrowserSignIn {
            connection_id: id.to_owned(),
        });
        let waiting = self.sink.wait_for(from, |event| match event {
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Waiting {
                request_id, ..
            }) => Some(request_id.clone()),
            _ => None,
        });
        let request = waiting.await;
        during();
        self.handle.send(AppCommand::HandleIncomingUrl(format!(
            "usine-desktop://auth?request={request}&code=good-code"
        )));
    }

    /// Waits until the app is signed in to a server, in the events after `from`.
    pub(super) async fn ready(&self, from: usize) {
        let ready = self.sink.wait_for(from, |event| match event {
            BackendEvent::ServerStatusChanged(server) => {
                (server.phase == ServerPhase::Ready).then_some(())
            }
            _ => None,
        });
        ready.await;
    }

    fn skipped(&self) -> String {
        let events = self.sink.snapshot();
        let last = events.iter().rev().find_map(|event| match event {
            BackendEvent::OperatorConfigLoaded(Ok(config)) => Some(config.skipped.join(" ")),
            _ => None,
        });
        last.expect("operator config")
    }

    /// Waits until the app has handled everything that it was sent.
    async fn idle(&self) {
        let from = self.sink.len();
        self.handle.send(AppCommand::RenameConnection {
            id: String::new(),
            name: String::new(),
        });
        let refused = self.sink.wait_for(from, |event| match event {
            BackendEvent::ErrorBanner(Some(error)) => {
                error.contains("must be non-empty").then_some(())
            }
            _ => None,
        });
        refused.await;
    }

    /// Sends the removal of connection `id`, and returns its error once the app handled it.
    async fn remove(&self, id: &str) -> Option<String> {
        let from = self.sink.len();
        self.handle
            .send(AppCommand::RemoveConnection { id: id.to_owned() });
        self.idle().await;
        let events = self.sink.snapshot().split_off(from);
        events.iter().find_map(|event| match event {
            BackendEvent::ActionFinished { error, .. } => error.clone(),
            _ => None,
        })
    }
}

/// Catches a sign-in that is lost, and a token that stays behind, once the file that was invalid at
/// launch is corrected.
#[tokio::test]
async fn a_sign_in_made_while_the_file_is_invalid_outlives_its_correction() {
    let mut listed = full_config();
    listed["connections"][0]["origin"] = json!(ORIGIN);
    for (corrected, saved_id) in [(full_config(), None), (listed, Some("a"))] {
        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch_with(&tmp, &format!("{corrected},"), from_origin());
        let signed_in = app.sink.wait_for(0, running).await;
        app.sign_in(&signed_in, ORIGIN);

        app.edit(&corrected.to_string());
        app.readable(true).await;
        let id = app.last_running().expect("running connection");
        assert_eq!(id, saved_id.unwrap_or(&signed_in));
        if id != signed_in {
            // The window keeps its page only when it hears of the new ID first.
            let relinked = app.sink.wait_for(0, |event| match event {
                BackendEvent::RunningConnectionRelinked { .. } => Some(true),
                other => running(other).and_then(|running| (running == id).then_some(false)),
            });
            assert!(relinked.await);
        }
        assert_eq!(app.token(&id).as_deref(), Some("secret"));
        if id != signed_in {
            assert_eq!(app.token(&signed_in), None);
        }

        let file = app.quit();
        let connections = file["connections"].as_array().expect("connections");
        let entry = connections.iter().find(|entry| entry["origin"] == ORIGIN);
        assert_eq!(entry.expect("saved connection")["id"], json!(id));
    }
}

/// Catches a sign-in stored under an ID that the file, corrected before the sign-in ended, does not
/// have, or lost to the expired token of the connection that the file does have.
#[tokio::test]
async fn a_sign_in_that_ends_after_the_correction_belongs_to_the_saved_connection() {
    let state = default_remote_state("0.14.0", "secret");
    let (origin, _requests) =
        spawn_mock_server(move |request| handle_remote_request(&state, request)).await;
    let mut listed = full_config();
    listed["connections"][0]["origin"] = json!(origin);
    let options = LaunchOptions {
        origin: Some(origin.clone()),
        allow_version_mismatch: true,
        ..LaunchOptions::default()
    };
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch_with(&tmp, &format!("{listed},"), options);
    let connection_id = app.sink.wait_for(0, running).await;
    app.store_token("a", &origin, "expired");
    let corrected = listed.to_string();
    app.browser_sign_in(&connection_id, || app.edit(&corrected))
        .await;
    app.ready(0).await;
    assert_eq!(app.last_running().as_deref(), Some("a"));
    assert_eq!(app.token("a").as_deref(), Some("secret"));
    assert_eq!(app.token(&connection_id), None);
    assert_eq!(app.quit()["active_connection_id"], "a");
}

/// Catches a removed connection that comes back after a restart, signed out.
#[tokio::test]
async fn removing_a_connection_that_an_edit_broke_removes_its_entry() {
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &full_config().to_string());
    app.sink.wait_for(0, running).await;
    app.sign_in("a", "http://127.0.0.1:1");
    let mut broken = full_config();
    broken["connections"][0]["kind"] = json!("remot");
    app.edit(&broken.to_string());

    assert_eq!(app.remove("a").await, None);
    assert_eq!(app.token("a"), None);
    let file = app.quit();
    assert_eq!(file["connections"].as_array().expect("list").len(), 1);
    assert_eq!(file["connections"][0]["id"], "b");
}

/// Catches a removal that signs a connection out, leaves it in the file, and reports nothing.
#[tokio::test]
async fn removing_a_connection_whose_id_is_gone_from_the_file_fails() {
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &full_config().to_string());
    app.sink.wait_for(0, running).await;
    app.sign_in("a", "http://127.0.0.1:1");
    let mut broken = full_config();
    broken["connections"][0]["id"] = json!(7);
    app.edit(&broken.to_string());

    let error = app.remove("a").await.expect("error");
    assert!(error.contains("nothing was removed"), "{error}");
    assert_eq!(app.token("a").as_deref(), Some("secret"));
    let connections = app.quit()["connections"].clone();
    let entry = &broken["connections"][0];
    assert!(connections.as_array().expect("list").contains(entry));
}

/// Catches a removal that signs out the copy of a connection that stays in the file, and one that
/// hands the token to another server.
#[tokio::test]
async fn one_id_is_one_connection() {
    for (origin, token) in [("http://127.0.0.1:2/", Some("secret")), (ORIGIN, None)] {
        let mut config = full_config();
        let mut copy = config["connections"][1].clone();
        copy["name"] = json!("Copy");
        copy["origin"] = json!(origin);
        config["connections"][0] = config["connections"][1].clone();
        config["connections"][1] = copy.clone();

        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch(&tmp, &config.to_string());
        app.idle().await;
        assert!(app.skipped().contains("connections[1]"));
        app.sign_in("b", "http://127.0.0.1:2");

        let from = app.sink.len();
        assert_eq!(app.remove("b").await, None);
        assert_eq!(app.token("b").as_deref(), token, "{origin}");
        // The window leaves the page of the removed connection only when the running ID changes.
        let left = app.sink.wait_for(from, |event| match event {
            BackendEvent::ConnectionsUpdated {
                running_connection_id: None,
                ..
            } => Some(()),
            _ => None,
        });
        left.await;
        let connections = app.quit()["connections"].clone();
        assert_eq!(connections.as_array().expect("list").len(), 1);
        assert_eq!(connections[0]["name"], "Copy");
    }
}

/// Catches a fold that erases the folds of every other lane, or of every sidebar group, because one
/// value is wrong.
#[tokio::test]
async fn one_wrong_fold_does_not_erase_the_others() {
    let mut config = full_config();
    config["folded_lanes"] = json!({ "core/done": true, "core/review": false, "core/x": "yes" });
    config["folded_sidebar"] = json!(["project:core", 5]);
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &config.to_string());
    app.handle.send(AppCommand::SetLaneFolded {
        project: "web".to_owned(),
        lane_id: "todo".to_owned(),
        folded: true,
    });
    app.fold("workers");
    let file = app.quit();
    config["folded_lanes"]["web/todo"] = json!(true);
    assert_eq!(file["folded_lanes"], config["folded_lanes"]);
    let folded = json!(["project:core", 5, "workers"]);
    assert_eq!(file["folded_sidebar"], folded);
}

/// Catches a connection that looks saved, and is signed in to, but is gone at the next launch.
#[tokio::test]
async fn a_connection_that_has_no_place_in_the_file_keeps_the_alert() {
    let config = json!({ "connections": { "prod": "http://127.0.0.1:2" } });
    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch_with(&tmp, &config.to_string(), from_origin());
    let alert = app.sink.wait_for(0, |event| match event {
        BackendEvent::OperatorConfigLoaded(Err(error)) => Some(error.clone()),
        _ => None,
    });
    assert!(alert.await.contains("isn't a list"));
    app.fold("agents");
    app.readable(false).await;
    let saved = std::fs::read_to_string(&app.file).expect("read config");
    assert_eq!(saved, config.to_string());

    app.edit(&full_config().to_string());
    app.readable(true).await;
    let id = app.last_running().expect("running connection");
    let file = app.quit();
    assert_eq!(file["connections"][2]["id"], json!(id));
    assert_eq!(file["connections"][2]["origin"], ORIGIN);
    assert_eq!(file["folded_sidebar"], json!(["agents", "project:core"]));
}

/// Catches connections that were removed by hand and come back from the folder list of an older
/// version, while the app runs or at launch.
#[tokio::test]
async fn an_emptied_connection_list_stays_empty() {
    let tmp = TempDir::new().expect("temp dir");
    let folder = tmp.path().join("factory");
    let old = json!({ "instance_dir": folder, "recent_instances": [folder] });
    let mut emptied = old.clone();
    emptied["connections"] = json!([]);

    // The file of an older version has no list, and its folders become connections once.
    let options = LaunchOptions {
        server_entry: Some("/nonexistent/entry.js".into()),
        ..LaunchOptions::default()
    };
    let app = App::launch_with(&tmp, &old.to_string(), options);
    app.sink.wait_for(0, running).await;
    for edit in [&emptied, &old] {
        app.edit(&edit.to_string());
        app.fold("agents");
        app.idle().await;
        let saved = std::fs::read_to_string(&app.file).expect("read config");
        let saved: Value = serde_json::from_str(&saved).expect("valid config");
        assert_eq!(saved["connections"], json!([]));
    }
    app.quit();

    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch(&tmp, &emptied.to_string());
    app.fold("agents");
    assert_eq!(app.quit()["connections"], json!([]));
}

/// Catches the folders of an older file that disappear when the file is edited before the app first
/// writes it.
#[tokio::test]
async fn the_folders_of_an_older_file_survive_an_edit_before_the_first_save() {
    let tmp = TempDir::new().expect("temp dir");
    let folder = tmp.path().join("factory");
    let mut old = json!({ "instance_dir": folder, "recent_instances": [folder] });
    let options = LaunchOptions {
        server_entry: Some("/nonexistent/entry.js".into()),
        ..LaunchOptions::default()
    };
    let app = App::launch_with(&tmp, &old.to_string(), options);
    app.sink.wait_for(0, running).await;

    old["keymap"] = json!({ "mod+j": "palette.open" });
    app.edit(&old.to_string());
    app.readable(true).await;
    app.fold("agents");
    let file = app.quit();
    assert_eq!(file["connections"].as_array().map(Vec::len), Some(1));
    assert_eq!(file["keymap"], old["keymap"]);
}

#[cfg(unix)]
mod write_failure {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    /// Sets whether the app can write its file. Returns `false` when the user of the test, such as
    /// root, can write it anyway.
    fn writable(app: &App, writable: bool) -> bool {
        let dir = app.file.parent().expect("config dir");
        let mode = if writable { 0o700 } else { 0o500 };
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).expect("set mode");
        let probe = dir.join("probe");
        std::fs::write(&probe, "").is_ok_and(|()| std::fs::remove_file(&probe).is_ok()) == writable
    }

    /// Catches a fold that is dropped while the alert says that the changes are saved again.
    #[tokio::test]
    async fn a_fold_made_during_it_is_saved_after_it() {
        let mut config = full_config();
        config["folded_lanes"] = json!("oops");
        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch(&tmp, &config.to_string());
        app.readable(true).await;
        if writable(&app, false) {
            app.handle.send(AppCommand::SetLaneFolded {
                project: "web".to_owned(),
                lane_id: "todo".to_owned(),
                folded: true,
            });
            app.readable(false).await;
            writable(&app, true);
            app.readable(true).await;
            assert_eq!(app.quit()["folded_lanes"], json!({ "web/todo": true }));
        }
    }

    /// Catches a Reload that clears the alert while nothing can be saved.
    #[tokio::test]
    async fn reload_keeps_the_alert_until_a_write_works() {
        let tmp = TempDir::new().expect("temp dir");
        let app = App::launch(&tmp, &full_config().to_string());
        app.readable(true).await;
        if writable(&app, false) {
            app.handle.send(AppCommand::RenameConnection {
                id: "a".to_owned(),
                name: "Renamed".to_owned(),
            });
            let failed = app.sink.wait_for(0, |event| match event {
                BackendEvent::OperatorConfigLoaded(result) => result.is_err().then_some(()),
                _ => None,
            });
            failed.await;
            app.readable(false).await;
            writable(&app, true);
            app.readable(true).await;
            app.idle().await;
            let events = app.sink.snapshot();
            let last = events.iter().rev().find_map(|event| match event {
                BackendEvent::OperatorConfigLoaded(result) => Some(result.is_ok()),
                _ => None,
            });
            assert_eq!(last, Some(true));
            assert_eq!(app.quit()["connections"][0]["name"], "Staging");
        }
    }
}
