use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use super::preferences::App;
use super::*;
use crate::plugins::{
    GivenBody, GivenRequest, HttpError, HttpErrorCode, Permissions, PluginFiles, PluginId,
    PluginRequest, PluginResponse, blocked,
};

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

    /// What the user approved for each plugin, as the app hears it at launch.
    async fn approvals(&self) -> Option<BTreeMap<PluginId, Permissions>> {
        self.disabled(0).await.approvals
    }

    /// The same as JSON, to compare with a list that no code of the app has read.
    async fn approvals_json(&self) -> Value {
        serde_json::to_value(self.approvals().await).expect("JSON")
    }

    fn approve(&self, id: &str, host: &str) {
        self.handle.send(AppCommand::ApproveDesktopPlugin {
            id: plugin_id(id),
            permissions: get_from(host),
        });
    }
}

fn plugin_id(id: &str) -> PluginId {
    PluginId::try_from(id.to_owned()).expect("an ID of a plugin")
}

/// The permissions of a plugin that only gets data from `host`.
fn get_from(host: &str) -> Permissions {
    let saved = json!([{ "host": host, "methods": ["GET", "HEAD"] }]);
    serde_json::from_value(saved).expect("permissions")
}

fn approved(plugins: &[(&str, &str)]) -> Option<BTreeMap<PluginId, Permissions>> {
    let plugins = plugins.iter();
    Some(
        plugins
            .map(|(id, host)| (plugin_id(id), get_from(host)))
            .collect(),
    )
}

/// Puts `text` in the file of the approvals, as an earlier launch left it.
fn write_approvals(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().expect("a folder")).expect("the folder");
    std::fs::write(file, text).expect("the approvals");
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
    assert_eq!(files.approvals, None);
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

/// Catches a question at each launch, an approval that removes the ones of other plugins, a host
/// that is lost or gets another method, and a write that a crash leaves half done.
#[tokio::test]
async fn approvals_are_there_at_the_next_launch() {
    let tmp = TempDir::new().expect("temp dir");
    let file = tmp.path().join("data/plugins/approvals.json");
    let runs = json!([
        { "host": "a.example.com", "methods": ["GET"] },
        { "host": "b.example.com", "methods": ["POST"] },
    ]);
    write_approvals(&file, &json!({ "user": { "runs": runs } }).to_string());
    let app = App::launch(&tmp, "{}");
    assert_eq!(app.approvals_json().await, json!({ "runs": runs }));
    app.approve("builds", "old.example.com");
    app.approve("deploys", "cd.example.com");
    app.approve("builds", "ci.example.com");
    app.handle.shutdown_and_wait();

    let saved = std::fs::read_to_string(&file).expect("the approvals");
    // A write into the file changes this name of it too. A new file in its place doesn't.
    let before = tmp.path().join("before.json");
    std::fs::hard_link(&file, &before).expect("another name");
    let app = App::launch(&tmp, "{}");
    let builds = json!([{ "host": "ci.example.com", "methods": ["GET", "HEAD"] }]);
    let deploys = json!([{ "host": "cd.example.com", "methods": ["GET", "HEAD"] }]);
    let three = json!({ "builds": builds, "deploys": deploys, "runs": runs });
    assert_eq!(app.approvals_json().await, three);
    app.approve("tests", "ci.example.com");
    app.handle.shutdown_and_wait();
    let kept = std::fs::read_to_string(&before).expect("the earlier file");
    assert_eq!(kept, saved);

    let app = App::launch(&tmp, "{}");
    let all = json!({ "builds": builds, "deploys": deploys, "runs": runs, "tests": builds });
    assert_eq!(app.approvals_json().await, all);
}

/// Catches an app that reads the file again after the launch, or sends the approvals again, so that
/// an edit of the file approves something while the app runs.
#[tokio::test]
async fn the_approvals_are_read_and_sent_only_at_launch() {
    let tmp = TempDir::new().expect("temp dir");
    let file = temp_paths(&tmp).plugin_approvals_file;
    let saved = |host| json!({ "user": { "builds": get_from(host) } }).to_string();
    write_approvals(&file, &saved("ci.example.com"));
    let app = App::launch(&tmp, "{}");
    let builds = ("builds", "ci.example.com");
    assert_eq!(app.approvals().await, approved(&[builds]));

    write_approvals(&file, &saved("other.example.com"));
    let from = app.sink.len();
    app.edit(r#"{ "plugins": { "user": { "enabled": false } } }"#);
    app.handle.send(AppCommand::ReloadConfig);
    assert_eq!(app.disabled(from).await.approvals, None);
    app.approve("deploys", "cd.example.com");
    app.handle.shutdown_and_wait();
    let sent = app.sink.snapshot().into_iter().filter(|event| {
        matches!(event, BackendEvent::PluginFilesLoaded(files) if files.approvals.is_some())
    });
    assert_eq!(sent.count(), 1);

    let app = App::launch(&tmp, "{}");
    let both = approved(&[builds, ("deploys", "cd.example.com")]);
    assert_eq!(app.approvals().await, both);
}

/// Catches an approval that is lost because the app still connects.
#[tokio::test]
async fn an_approval_during_the_connection_is_saved() {
    // Nothing accepts, so the app waits for the answer to its first request.
    let silent = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let address = silent.local_addr().expect("an address");
    let tmp = TempDir::new().expect("temp dir");
    let options = LaunchOptions {
        origin: Some(format!("http://{address}")),
        ..LaunchOptions::default()
    };
    let app = App::launch_with(&tmp, "{}", options);
    app.approve("builds", "ci.example.com");
    app.handle.shutdown_and_wait();

    let app = App::launch(&tmp, "{}");
    let builds = approved(&[("builds", "ci.example.com")]);
    assert_eq!(app.approvals().await, builds);
}

/// Catches a broken file that stops the app, approves something, or blocks the next approval.
#[tokio::test]
async fn a_broken_file_approves_nothing_until_the_next_approval() {
    let builds = json!([{ "host": "ci.example.com", "methods": ["GET"] }]);
    for broken in [
        "".to_owned(),
        "{,".to_owned(),
        "[]".to_owned(),
        json!({ "user": null }).to_string(),
        json!({ "user": [builds] }).to_string(),
        json!({ "user": { "builds": builds, "deploys": ["cd.example.com"] } }).to_string(),
        json!({ "user": { "builds": [["ci.example.com", ["GET"]]], "deploys": builds } })
            .to_string(),
        json!({ "user": { "": builds } }).to_string(),
        json!({ "user": { "user": builds } }).to_string(),
        json!({ "user": { "bad id": builds } }).to_string(),
    ] {
        let tmp = TempDir::new().expect("temp dir");
        let file = temp_paths(&tmp).plugin_approvals_file;
        write_approvals(&file, &broken);
        let app = App::launch(&tmp, "{}");
        assert_eq!(app.approvals().await, approved(&[]), "{broken}");
        let kept = std::fs::read_to_string(&file).expect("the file");
        assert_eq!(kept, broken, "only an approval replaces the file");
        app.approve("runs", "ci.example.com");
        app.handle.shutdown_and_wait();

        let app = App::launch(&tmp, "{}");
        let runs = approved(&[("runs", "ci.example.com")]);
        assert_eq!(app.approvals().await, runs, "{broken}");
    }
}

/// Catches an approval that is lost without a word, and one that counts only once it is saved.
#[tokio::test]
async fn an_approval_that_is_not_saved_gives_a_message_and_still_counts() {
    let tmp = TempDir::new().expect("temp dir");
    let file = temp_paths(&tmp).plugin_approvals_file;
    std::fs::create_dir_all(&file).expect("a folder in its place");
    let app = App::launch(&tmp, "{}");
    assert_eq!(app.approvals().await, approved(&[]));
    app.approve("builds", "ci.example.com");
    let cause = |event: &BackendEvent| match event {
        BackendEvent::ActionFinished { label, error } if label == "Approval not saved" => {
            error.clone()
        }
        _ => None,
    };
    let cause = app.sink.wait_for(0, cause).await;
    assert!(cause.contains("approvals.json"), "{cause}");

    std::fs::remove_dir(&file).expect("the folder goes");
    app.approve("deploys", "cd.example.com");
    app.handle.shutdown_and_wait();
    let app = App::launch(&tmp, "{}");
    let both = approved(&[("builds", "ci.example.com"), ("deploys", "cd.example.com")]);
    assert_eq!(app.approvals().await, both);
}

/// Catches an older version of the app that deletes the approvals of a newer one.
#[tokio::test]
async fn an_approval_keeps_the_places_of_a_later_version() {
    let tmp = TempDir::new().expect("temp dir");
    let file = temp_paths(&tmp).plugin_approvals_file;
    let later = json!({ "https://usine.example.com": { "builds": { "hosts": 2 } } });
    write_approvals(&file, &json!({ "instances": later }).to_string());
    let app = App::launch(&tmp, "{}");
    assert_eq!(app.approvals().await, approved(&[]));
    app.approve("ci-builds", "ci.example.com");
    app.handle.shutdown_and_wait();

    let saved = std::fs::read_to_string(&file).expect("the file");
    assert_eq!(
        serde_json::from_str::<Value>(&saved).expect("JSON"),
        json!({
            "user": { "ci-builds": [{ "host": "ci.example.com", "methods": ["GET", "HEAD"] }] },
            "instances": later,
        })
    );
}

/// Asks for the address `to` in the name of `init.js`, and returns the answer.
async fn fetch(app: &App, request: u64, to: &str) -> Result<PluginResponse, HttpError> {
    let what = PluginRequest::new(GivenRequest {
        url: Some(to.to_owned()),
        method: Some("GET".to_owned()),
        headers: Some(Vec::new()),
        body: GivenBody::Nothing,
    });
    let holds = Arc::new(());
    app.handle.send(AppCommand::PluginFetch {
        plugin: "user".to_owned(),
        request,
        what: Box::new(what.expect("a request")),
        wanted: Arc::downgrade(&holds),
    });
    let answer = |event: &BackendEvent| match event {
        BackendEvent::PluginFetched {
            plugin,
            request: answered,
            result,
        } if plugin == "user" && *answered == request => Some(result.clone()),
        _ => None,
    };
    app.sink.wait_for(0, answer).await
}

/// Catches an instance that the runtime doesn't name among those which scripts can't reach: a saved
/// one, that of `--origin`, and the local server.
#[tokio::test]
async fn scripts_reach_other_services_but_no_instance() {
    let (service, _) = spawn_mock_server(|_| MockReply::json(200, json!("up"))).await;
    // Too old for the app, which shows its address all the same.
    let old = json!({ "release": "0.0.1", "api": "0.0.1" });
    let (instance, _) = spawn_mock_server(move |_| MockReply::json(200, old.clone())).await;
    let saved = json!({ "connections": [{
        "id": "saved", "name": "Saved", "kind": "remote", "origin": "https://usine.example.com",
    }] });
    let tmp = TempDir::new().expect("temp dir");
    let options = LaunchOptions {
        origin: Some(instance.clone()),
        ..LaunchOptions::default()
    };
    let app = App::launch_with(&tmp, &saved.to_string(), options);
    let refused = |answer: Result<PluginResponse, HttpError>| {
        answer.expect_err("a refusal").code == HttpErrorCode::InstanceNotAllowed
    };
    assert_eq!(fetch(&app, 1, &service).await.expect("up").text, "\"up\"");
    assert!(refused(fetch(&app, 2, "https://usine.example.com/a").await));
    assert!(refused(fetch(&app, 3, &instance).await));

    let tmp = TempDir::new().expect("temp dir");
    let app = App::launch_local(&tmp, &instance);
    let ready = |event: &BackendEvent| match event {
        BackendEvent::ServerStatusChanged(server) => server.url.clone(),
        _ => None,
    };
    app.sink.wait_for(0, ready).await;
    assert!(refused(fetch(&app, 1, &instance).await));
}
