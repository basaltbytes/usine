use std::path::Path;
use std::time::Duration;

use serde_json::json;
use tempfile::TempDir;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

use super::*;
use crate::api::client::tests::{MockResponse, read_http_request, spawn_mock_http};
use crate::plugins::{
    GivenBody, GivenRequest, HttpError, HttpErrorCode, PluginId, PluginRequest, PluginResponse,
};
use crate::test_clock::hold_clock;

/// Hands each event to the test.
struct Events(mpsc::UnboundedSender<BackendEvent>);

impl EventSink for Events {
    fn emit(&self, event: BackendEvent) {
        self.0.send(event).expect("the test listens");
    }
}

/// An actor whose scripts can send requests.
struct Asking {
    actor: RuntimeActor,
    events: mpsc::UnboundedReceiver<BackendEvent>,
    wanted: Arc<()>,
}

impl Asking {
    fn new() -> Self {
        let (sender, events) = mpsc::unbounded_channel();
        let (actor, _) = test_actor(Arc::new(Events(sender)));
        Self {
            actor,
            events,
            wanted: Arc::new(()),
        }
    }

    fn ask(&mut self, url: &str) {
        let given = GivenRequest {
            url: Some(url.to_owned()),
            method: Some("GET".to_owned()),
            headers: Some(Vec::new()),
            body: GivenBody::Nothing,
        };
        let command = AppCommand::PluginFetch {
            plugin: "user".to_owned(),
            request: 1,
            what: Box::new(PluginRequest::new(given).expect("a request")),
            wanted: Arc::downgrade(&self.wanted),
        };
        self.actor.handle_plugin_command(&command);
    }

    async fn answer(&mut self) -> Result<PluginResponse, HttpError> {
        loop {
            let event = wait_with_held_clock(self.events.recv()).await;
            let event = event.expect("an event in time").expect("an event");
            if let BackendEvent::PluginFetched { result, .. } = event {
                return result;
            }
        }
    }
}

/// Catches a script that reaches the instance of `--origin` before the app has connected to it.
#[tokio::test]
async fn no_request_reaches_the_instance_before_the_connection() {
    let (instance, reached) = spawn_mock_http(|_| MockResponse::no_content()).await;
    let mut asking = Asking::new();
    asking.actor.active_target = ActiveTarget::Remote {
        connection_id: None,
        origin: instance.clone(),
        cli_token: None,
        cli_token_error: None,
    };
    assert_eq!(asking.actor.snapshot.url, None);
    asking.ask(&instance);
    let refused = asking.answer().await.expect_err("a refusal");
    assert_eq!(refused.code, HttpErrorCode::InstanceNotAllowed);
    assert!(reached.lock().expect("lock").is_empty());
}

/// Catches a time limit that isn't 15 seconds, and one that starts again with a redirect or with the
/// body.
#[tokio::test]
async fn a_request_has_15_seconds_with_its_redirects_and_its_body() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let host = listener.local_addr().expect("an address").to_string();
    let asked = async || -> TcpStream {
        let (mut socket, _) = listener.accept().await.expect("a connection");
        read_http_request(&mut socket).await.expect("a request");
        socket
    };
    let mut asking = Asking::new();
    let _clock = hold_clock();
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    asking.ask(&format!("http://{host}/start"));

    let mut first = asked().await;
    tokio::time::advance(Duration::from_secs(7)).await;
    let redirect = "HTTP/1.1 302 Found\r\nLocation: /end\r\nConnection: close\r\n\r\n";
    first.write_all(redirect.as_bytes()).await.expect("sent");
    drop(first);

    let mut second = asked().await;
    tokio::time::advance(Duration::from_secs(7)).await;
    let start = "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc";
    second.write_all(start.as_bytes()).await.expect("sent");
    assert!(asking.events.try_recv().is_err(), "an end after 14 seconds");

    // A timer ends with the millisecond that its time falls in.
    tokio::time::advance(Duration::from_millis(1_001)).await;
    let failure = asking.answer().await.expect_err("a failure");
    assert_eq!(failure.code, HttpErrorCode::Timeout);
    let words = format!("No answer from {host} in 15 seconds");
    assert_eq!(failure.message, words);
    // The clock goes on by itself once a wait takes too long.
    assert_eq!(started.elapsed(), Duration::from_millis(15_001));
}

/// An actor with `text` in the file of the approvals, before it starts the scripts. Returns the
/// path of the file too.
fn with_approvals(tmp: &TempDir, text: Option<&str>) -> (RuntimeActor, PathBuf) {
    let root = tmp.path();
    let folders = ["config", "cache", "data", "instance"].map(|name| root.join(name));
    let [config, cache, data, instance] = folders;
    let paths = DesktopPaths::from_roots(config, cache, data, instance);
    let file = paths.plugin_approvals_file.clone();
    if let Some(text) = text {
        let folder = file.parent().expect("a folder");
        std::fs::create_dir_all(folder).expect("the folder");
        std::fs::write(&file, text).expect("the approvals");
    }
    let (actor, _) = test_actor_at(paths, Arc::new(RecordingSink::new()));
    (actor, file)
}

/// Runs `work`, and returns the warnings that it wrote to the log.
fn warnings(log: &Path, work: impl FnOnce()) -> Vec<String> {
    let writer = std::fs::File::create(log).expect("a file");
    let subscriber = tracing_subscriber::fmt()
        .with_writer(Mutex::new(writer))
        .with_ansi(false)
        .with_max_level(tracing::Level::WARN)
        .finish();
    // With one subscriber alone, another test can decide that nobody listens to a line.
    let second = tracing::Dispatch::new(tracing_subscriber::registry());
    tracing::subscriber::with_default(subscriber, work);
    drop(second);
    let written = std::fs::read_to_string(log).expect("the log");
    written.lines().map(str::to_owned).collect()
}

/// Catches a launch that says nothing about a file that is broken or can't be opened, that warns
/// without a reason, or that reads the file twice.
#[tokio::test]
async fn a_launch_warns_once_about_approvals_that_it_cannot_read() {
    for (text, is_folder, count) in [
        (None, false, 0),
        (Some(r#"{ "user": {} }"#), false, 0),
        (Some("{,"), false, 1),
        (None, true, 1),
    ] {
        let tmp = TempDir::new().expect("temp dir");
        let (mut actor, file) = with_approvals(&tmp, text);
        if is_folder {
            std::fs::create_dir_all(&file).expect("a folder in its place");
        }
        let warnings = warnings(&tmp.path().join("usine.log"), || actor.start_plugins());
        assert_eq!(
            warnings.len(),
            count,
            "{text:?}, folder: {is_folder}: {warnings:?}"
        );
        let about = |line: &String| line.contains("No plugin is approved");
        assert!(warnings.iter().all(about), "{warnings:?}");
    }
}

/// Catches a launch without scripts that reads the approvals, or that writes an approval over the
/// ones it didn't read.
#[tokio::test]
async fn a_launch_without_scripts_leaves_the_approvals_alone() {
    let without_plugins = LaunchOptions {
        no_plugins: true,
        ..LaunchOptions::default()
    };
    let smoke_test = LaunchOptions {
        smoke_test: true,
        ..LaunchOptions::default()
    };
    for options in [without_plugins, smoke_test] {
        let tmp = TempDir::new().expect("temp dir");
        let (mut actor, file) = with_approvals(&tmp, Some("{,"));
        actor.options = options;
        let hosts = json!([{ "host": "ci.example.com", "methods": ["GET"] }]);
        let approval = AppCommand::ApproveDesktopPlugin {
            id: PluginId::try_from("builds".to_owned()).expect("an ID"),
            permissions: serde_json::from_value(hosts).expect("permissions"),
        };
        let warnings = warnings(&tmp.path().join("usine.log"), || {
            actor.start_plugins();
            actor.handle_plugin_command(&approval);
        });
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("Approval ignored"), "{warnings:?}");
        actor.shutdown().await;
        let kept = std::fs::read_to_string(&file).expect("the approvals");
        assert_eq!(kept, "{,");
    }
}
