#![cfg(unix)]

mod ids;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

use tokio::sync::Semaphore;

use super::*;
use crate::api::types::{BrainSpec, Effort};
use crate::commands::EventSink;
use crate::config::LaunchOptions;
use crate::keychain::{MemorySecretStore, SecretStore};
use crate::runtime::wave_b1_tests::{
    MockReply, RecordedReq, default_remote_state, handle_remote_request, spawn_async_mock_server,
};
use crate::runtime::{ActorStartConfig, RuntimeHandle, start_runtime_with_config};

/// Nothing listens here, so the app has the connection and no session.
const ORIGIN: &str = "http://127.0.0.1:9";
const OTHER_ORIGIN: &str = "http://127.0.0.1:10";

const INSTANCE_VERSION: &str = "0.14.0";

/// A `usine` CLI of a computer whose Codex is signed out until the browser step of its sign-in,
/// the file `browser`, says `ok`. A link writes what it got, and runs until it is stopped. The
/// files `fails`, `crash`, `crashes`, `ended`, and `removed` end it in another way, as does
/// `removed-id` with the token of a member and the ID that they removed. `floods` makes the next one report five open turns over and over.
const CLI: &str = r#"#!/bin/sh
cd "$STUB" || exit 1
ended() { echo '{"_tag":"Ended","reason":"'"$1"'","message":"Refused here"}'; exit 1; }
case "$2" in
  check)
    if test -f check-hangs; then exec sleep 60; fi
    if test -f check-fails; then echo "Internal check detail" >&2; exit 1; fi
    signed_in=$(test -f signed-in && echo true || echo false)
    models=$(test -f signed-in && echo '[{"id":"gpt-5.5","label":"GPT-5.5"}]' || echo '[]')
    label=$(test -f signed-in && echo '"ChatGPT Plus"' || echo null)
    echo '[{"harness":"codex","found":true,"version":"0.177.1","minimumVersion":"0.160.0","meetsMinimum":true,"signedIn":'"$signed_in"',"signIn":'"$label"',"problem":null,"models":'"$models"',"available":'"$signed_in"',"line":"A line","path":"/usr/bin/codex"}]'
    ;;
  sign-in)
    echo $$ >> sign-in
    echo "Open https://auth.example.com/authorize?state=secret-state&code_challenge=secret-hash" >&2
    while ! test -f browser; do sleep 0.02; done
    if test "$(cat browser)" = ok; then touch signed-in; else echo "Denied for state=secret-state" >&2; exit 1; fi
    ;;
  *)
    read -r token
    echo "$token $*" >> started
    if test -f fails; then echo "The disk is full" >&2; exit 1; fi
    if test -f removed-id && test "$(cat removed-id)" = "$token $4"; then ended removed; fi
    if test -f ended; then ended "$(cat ended)"; fi
    echo '{"_tag":"Connected","name":"Studio"}'
    if test -f floods; then rm floods; while :; do echo '{"_tag":"Turns","open":5}'; done; fi
    echo '{"_tag":"Turns","open":1}'
    if test -f crash; then rm crash; echo "The disk is full" >&2; exit 1; fi
    if test -f crashes; then exit 1; fi
    if test -f removed; then ended removed; fi
    echo $$ > "pid-${2##*:}"
    exec cat
    ;;
esac
"#;

struct Sink(Mutex<mpsc::Sender<ThisComputer>>);

impl EventSink for Sink {
    fn emit(&self, event: BackendEvent) {
        if let BackendEvent::ThisComputerChanged(computer) = event {
            // The app still emits while a test ends.
            drop(self.0.lock().expect("sink").send(computer));
        }
    }
}

struct App {
    handle: RuntimeHandle,
    changes: mpsc::Receiver<ThisComputer>,
    folder: TempDir,
    config: PathBuf,
    store: Arc<MemorySecretStore>,
}

/// What a test changes about the app before it starts.
struct Launch {
    connections: Value,
    options: LaunchOptions,
    restart: Restart,
    check_timeout: Duration,
    headless: bool,
    /// The keychain of an earlier start, or `None` for one with a sign-in for each connection.
    store: Option<Arc<MemorySecretStore>>,
}

impl Default for Launch {
    fn default() -> Self {
        Self {
            connections: json!([connection("work", ORIGIN, false)]),
            options: LaunchOptions::default(),
            restart: Restart::default(),
            check_timeout: Duration::from_secs(60),
            headless: false,
            store: None,
        }
    }
}

/// A saved connection, whose switch is on when it is `enabled`.
fn connection(id: &str, origin: &str, enabled: bool) -> Value {
    json!({
        "id": id, "name": id, "kind": "remote", "origin": origin,
        "computer": { "enabled": enabled },
    })
}

fn renamed(mut connection: Value, name: &str) -> Value {
    connection["name"] = json!(name);
    connection
}

fn paths_in(root: &Path) -> DesktopPaths {
    DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    )
}

/// Writes `config.json`, whose open connection is the first one.
fn write_config(file: &Path, connections: &Value) {
    let active = &connections[0]["id"];
    let config = json!({ "connections": connections, "active_connection_id": active });
    fs::create_dir_all(file.parent().expect("folder")).expect("config dir");
    fs::write(file, config.to_string()).expect("config");
}

impl App {
    fn start() -> Self {
        Self::launch(TempDir::new().expect("temp dir"), Launch::default())
    }

    fn launch(folder: TempDir, launch: Launch) -> Self {
        let root = folder.path();
        let paths = paths_in(root);
        write_config(&paths.config_file, &launch.connections);
        let program = root.join("usine");
        fs::write(&program, CLI).expect("stub");
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).expect("executable");
        let store = launch.store.unwrap_or_else(|| {
            let store = MemorySecretStore::persistent();
            for connection in launch.connections.as_array().expect("connections") {
                let text = |key: &str| connection[key].as_str().expect("text").to_owned();
                let (id, origin) = (text("id"), text("origin"));
                save_token(&store, &id, &origin, &format!("tok-{id}"));
            }
            Arc::new(store)
        });
        let (sender, changes) = mpsc::channel();
        let sink = Arc::new(Sink(Mutex::new(sender)));
        let mut start = ActorStartConfig::new(launch.options, sink, store.clone());
        let env = [
            ("PATH", "/usr/bin:/bin".to_owned()),
            ("STUB", root.to_string_lossy().into_owned()),
        ];
        let cli = UsineCli {
            program,
            args: Vec::new(),
            env: env.map(|(key, value)| (key.to_owned(), value)).into(),
            log_file: paths.log_dir.join("computer.log"),
            check_timeout: launch.check_timeout,
        };
        start.computer_cli = Some((cli, launch.restart));
        let config = paths.config_file.clone();
        start.paths_override = Some(paths);
        start.headless = launch.headless;
        start.client_version = INSTANCE_VERSION.to_owned();
        Self {
            handle: start_runtime_with_config(start),
            changes,
            folder,
            config,
            store,
        }
    }

    /// Edits the connections in `config.json` by hand.
    fn edit(&self, connections: &Value) {
        write_config(&self.config, connections);
        assert!(self.handle.send(AppCommand::ReloadConfig));
    }

    /// Waits until the app saved the name that each link reports. A save at the time of an edit by
    /// hand can replace the edit.
    fn names_saved(&self) {
        eventually("the names", || {
            let text = fs::read_to_string(&self.config).ok()?;
            let config: Value = serde_json::from_str(&text).ok()?;
            let mut connections = config["connections"].as_array()?.iter();
            connections
                .all(|connection| connection["computer"]["name"] == "Studio")
                .then_some(())
        });
    }

    /// Waits for `count` started links, and returns the token and the server of each.
    fn links(&self, count: usize) -> Vec<(String, String)> {
        self.started(count, 2)
    }

    /// Waits for `count` started links, and returns the token and the ID of each.
    fn ids(&self, count: usize) -> Vec<(String, String)> {
        self.started(count, 4)
    }

    /// Returns the token of each started link, and its argument at `position`.
    fn started(&self, count: usize, position: usize) -> Vec<(String, String)> {
        let started = eventually("the links", || {
            let text = fs::read_to_string(self.folder.path().join("started")).ok()?;
            (text.lines().count() >= count).then_some(text)
        });
        let words = started.lines().map(|line| {
            let words: Vec<_> = line.split(' ').collect();
            (words[0].to_owned(), words[position].to_owned())
        });
        words.collect()
    }

    fn log(&self) -> String {
        let file = paths_in(self.folder.path()).log_dir.join("computer.log");
        fs::read_to_string(file).expect("log")
    }

    fn forget(&self, name: &str) {
        fs::remove_file(self.folder.path().join(name)).expect("forget");
    }

    /// Quits the app, and returns its folder for the next start.
    fn quit(self) -> TempDir {
        self.handle.shutdown_and_wait();
        self.folder
    }

    fn send(&self, command: ComputerCommand) {
        assert!(self.handle.send(AppCommand::Computer(command)));
    }

    /// Waits until the app shows a computer that `is` what the test expects.
    fn wait(&self, what: &str, is: impl Fn(&ThisComputer) -> bool) -> ThisComputer {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut last = None;
        while let Ok(computer) = self
            .changes
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if is(&computer) {
                return computer;
            }
            last = Some(computer);
        }
        panic!("the app never showed {what}, but {last:?}");
    }

    /// Sends `command`, which checks the agents, and returns what the app shows after the check.
    fn checked(&self, command: ComputerCommand) -> ThisComputer {
        self.send(command);
        self.wait("a check", |computer| computer.check.running);
        self.wait("its end", |computer| !computer.check.running)
    }

    fn write(&self, name: &str, text: &str) {
        fs::write(self.folder.path().join(name), text).expect("write");
    }

    /// Waits for the file `name` and its text, which the stub writes after it makes the file.
    fn read(&self, name: &str) -> String {
        eventually(name, || {
            let text = fs::read_to_string(self.folder.path().join(name)).ok()?;
            (!text.is_empty()).then_some(text)
        })
    }

    /// Waits for the process of the link to `origin`, and returns its ID.
    fn pid(&self, origin: &str) -> String {
        let port = origin.rsplit(':').next().expect("port");
        self.read(&format!("pid-{port}"))
    }

    fn settings(&self) -> Value {
        let text = fs::read_to_string(&self.config).expect("config");
        let config: Value = serde_json::from_str(&text).expect("valid config");
        config["connections"][0]["computer"].clone()
    }
}

fn save_token(store: &MemorySecretStore, id: &str, origin: &str, token: &str) {
    let item = json!({ "origin": origin, "token": token }).to_string();
    store
        .set(&format!("connection:{id}"), &item)
        .expect("token");
}

fn eventually<T>(what: &str, read: impl Fn() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(value) = read() {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn is_alive(pid: &str) -> bool {
    std::process::Command::new("/bin/kill")
        .args(["-0", pid.trim()])
        .stderr(std::process::Stdio::null())
        .status()
        .expect("kill")
        .success()
}

fn wait_for_end(pid: &str) {
    eventually("the end of the process", || (!is_alive(pid)).then_some(()));
}

/// A remote instance that takes the app's token. Its first stream of changes ends at once, and each
/// later one waits for [`Instance::take_back`].
struct Instance {
    origin: String,
    requests: Arc<Mutex<Vec<RecordedReq>>>,
    streams: Arc<Semaphore>,
    /// Whether the instance can't have a computer checked now.
    refuses_checks: Arc<AtomicBool>,
}

impl Instance {
    async fn start(token: &str) -> Self {
        let state = default_remote_state(INSTANCE_VERSION, token);
        let streams = Arc::new(Semaphore::new(1));
        let waiting = streams.clone();
        let refuses_checks = Arc::new(AtomicBool::new(false));
        let refuses = refuses_checks.clone();
        let handler = move |request: RecordedReq| {
            let (state, waiting) = (state.clone(), waiting.clone());
            let refuses = refuses.load(Ordering::SeqCst);
            async move {
                if request.method == "POST" && request.target.starts_with("/api/computers/") {
                    let computer = json!({
                        "id": "laptop", "name": "Studio", "connected": true, "available": true,
                        "lastSeen": "2026-12-08T09:12:00Z", "line": "A line",
                    });
                    return MockReply::Json {
                        status: if refuses { 503 } else { 200 },
                        body: computer,
                    };
                }
                let mut reply = handle_remote_request(&state, &request);
                if let MockReply::Sse { keep_open, .. } = &mut reply {
                    waiting.acquire().await.expect("a stream").forget();
                    *keep_open = false;
                }
                reply
            }
        };
        let (origin, requests) = spawn_async_mock_server(handler).await;
        Self {
            origin,
            requests,
            streams,
            refuses_checks,
        }
    }

    /// Lets the app connect once more.
    fn take_back(&self) {
        self.streams.add_permits(1);
    }

    /// Returns the requests to the paths that start with `path`, such as `GET /api/changes`.
    fn asked(&self, path: &str) -> Vec<String> {
        let requests = self.requests.lock().expect("requests");
        let asked = requests.iter();
        let asked = asked.filter(|request| request.target.starts_with(path));
        asked
            .map(|request| format!("{} {}", request.method, request.target))
            .collect()
    }

    fn wait_for(&self, path: &str, count: usize) -> Vec<String> {
        eventually(path, || {
            Some(self.asked(path)).filter(|asked| asked.len() >= count)
        })
    }
}

/// Catches a switch that starts no link, one that forgets its state, and a link that runs on after
/// the switch is off or the app quits.
#[test]
fn the_switch_runs_a_link_with_the_saved_sign_in_until_it_is_off_or_the_app_quits() {
    let app = App::start();
    app.send(ComputerCommand::SetEnabled(true));
    let running = app.wait("a turn", |computer| computer.open_turns == 1);
    assert_eq!(running.link, LinkState::Connected);
    assert_eq!(running.name(), "Studio");
    let started = app.read("started");
    let id = &running.id;
    assert!(started.starts_with("tok-work computer "), "{started}");
    assert!(started.contains(ORIGIN), "{started}");
    assert!(started.contains(&format!("--id {id} --name ")), "{started}");
    assert!(started.contains("--report"), "{started}");
    assert_eq!(app.settings()["enabled"], true);

    let pid = app.read("pid-9");
    app.send(ComputerCommand::SetEnabled(false));
    let off = app.wait("the switch off", |computer| !computer.settings.enabled);
    assert_eq!(
        off.open_turns, 1,
        "the switch shows at once, before the link stops"
    );
    app.wait("no link", |computer| computer.link == LinkState::Off);
    wait_for_end(&pid);

    app.forget("pid-9");
    app.send(ComputerCommand::SetEnabled(true));
    let pid = app.read("pid-9");
    app.handle.shutdown_and_wait();
    wait_for_end(&pid);
}

/// Catches a sign-in that goes on after **Cancel**, one whose result the app doesn't show, and a
/// log that keeps the address of a sign-in.
#[test]
fn a_sign_in_waits_for_the_browser_and_can_be_canceled() {
    let app = App::start();
    app.send(ComputerCommand::Check { again: false });
    let checked = app.wait("a check", |computer| computer.check.reports.is_some());
    assert!(!checked.is_signed_in());

    let sign_in = || {
        app.send(ComputerCommand::SignIn {
            harness: "codex".to_owned(),
        });
        app.wait("the sign-in", |computer| {
            computer.signing_in.as_deref() == Some("codex")
        });
    };
    sign_in();
    let pid = app.read("sign-in");
    app.send(ComputerCommand::CancelSignIn);
    let canceled = app.wait("the cancel", |computer| computer.signing_in.is_none());
    assert_eq!(canceled.sign_in_error, None);
    wait_for_end(&pid);

    app.write("browser", "no");
    sign_in();
    let failed = app.wait("the failure", |computer| computer.sign_in_error.is_some());
    let error = failed.sign_in_error.expect("a failure");
    assert_eq!(error.failure, CommandFailure::Ended);
    let log = app.log();
    assert!(log.contains("Denied for"), "{log}");
    for secret in ["secret-state", "secret-hash", "auth.example.com"] {
        assert!(!log.contains(secret), "{log}");
    }

    app.write("browser", "ok");
    sign_in();
    let signed_in = app.wait("the sign-in's result", ThisComputer::is_signed_in);
    assert_eq!(
        signed_in.reports()[0].sign_in.as_deref(),
        Some("ChatGPT Plus")
    );
    assert_eq!(signed_in.sign_in_error, None);
}

/// Catches a second sign-in that takes the browser from the first, and one that runs on after the
/// app quits.
#[test]
fn one_sign_in_runs_at_a_time_and_ends_with_the_app() {
    let app = App::start();
    for harness in ["codex", "claude"] {
        app.send(ComputerCommand::SignIn {
            harness: harness.to_owned(),
        });
    }
    let pid = app.read("sign-in");
    app.send(ComputerCommand::DeclineOffer);
    let still = app.wait("the second request", |computer| computer.settings.answered);
    assert_eq!(still.signing_in.as_deref(), Some("codex"));
    app.handle.shutdown_and_wait();
    wait_for_end(&pid);
    assert_eq!(app.read("sign-in").lines().count(), 1);
}

/// Catches a check that never ends, and one whose member reads what the command wrote.
#[test]
fn a_failed_check_says_what_the_member_can_do() {
    let app = App::start();
    app.write("check-fails", "");
    let failure = |what: &str| {
        app.send(ComputerCommand::Check { again: true });
        app.wait(what, |computer| computer.check.running);
        let failed = app.wait(what, |computer| !computer.check.running);
        failed.check.error.expect("a failure")
    };
    assert_eq!(failure("a check that fails"), CommandFailure::Ended);
    assert!(app.log().contains("Internal check detail"));

    let path = PathBuf::from("/nowhere/codex");
    app.send(ComputerCommand::SetPath {
        harness: "codex".to_owned(),
        path: Some(path.clone()),
    });
    let broken = CommandFailure::BrokenPath {
        harness: "codex".to_owned(),
        path,
    };
    app.wait("the broken path", |computer| {
        computer.check.error.as_ref() == Some(&broken)
    });

    let folder = TempDir::new().expect("temp dir");
    fs::write(folder.path().join("check-hangs"), "").expect("write");
    let hangs = Launch {
        check_timeout: Duration::from_millis(100),
        ..Launch::default()
    };
    let app = App::launch(folder, hangs);
    app.send(ComputerCommand::Check { again: false });
    app.wait("the end of the check", |computer| {
        computer.check.error == Some(CommandFailure::TimedOut)
    });
}

/// Catches an offer that the app makes again after a restart.
#[test]
fn an_answer_to_the_offer_is_saved() {
    let app = App::start();
    app.send(ComputerCommand::DeclineOffer);
    app.wait("the answer", |computer| computer.settings.answered);
    assert_eq!(app.settings()["answered"], true);
    assert_eq!(app.settings()["enabled"], false);
}

/// Catches a crash that leaves the member without their computer, and a removed computer that the
/// app adds again.
#[test]
fn a_crashed_link_starts_again_and_a_removed_one_turns_the_switch_off() {
    let app = App::start();
    app.write("crash", "");
    app.send(ComputerCommand::SetEnabled(true));
    app.wait("the failure", |computer| {
        computer.link == LinkState::Failed(CommandFailure::Ended)
    });
    let again = app.wait("the next link", |computer| computer.open_turns == 1);
    assert_eq!(again.link, LinkState::Connected);
    // The stub doesn't look for the next file anymore.
    app.read("pid-9");

    app.write("removed", "");
    app.send(ComputerCommand::SetPath {
        harness: "codex".to_owned(),
        path: Some(PathBuf::from("/opt/codex")),
    });
    let removed = app.wait("the switch off", |computer| !computer.settings.enabled);
    assert!(removed.removed);
    let started = app.read("started");
    assert!(
        started.trim_end().ends_with("--codex /opt/codex"),
        "{started}"
    );
    assert_eq!(app.settings()["enabled"], false);
}

/// Catches a link that ended for good and that nothing but the switch starts again, and one that
/// each change of the settings starts.
#[test]
fn a_link_that_ended_starts_again_on_a_check_and_not_by_itself() {
    let app = App::start();
    app.write("ended", "update-instance");
    app.send(ComputerCommand::SetEnabled(true));
    let ended = |computer: &ThisComputer| {
        matches!(
            computer.link,
            LinkState::Ended {
                reason: LinkEndReason::UpdateInstance,
                ..
            }
        )
    };
    app.wait("the end", ended);
    app.forget("ended");
    let brain = BrainSpec {
        harness: "codex".to_owned(),
        model: "gpt-5.5".to_owned(),
        effort: Effort::new("high").expect("an effort"),
    };
    app.send(ComputerCommand::SetDefaults(brain));
    app.send(ComputerCommand::Check { again: false });
    app.send(ComputerCommand::SetName("Desk".to_owned()));
    let renamed = app.wait("the changes", |computer| computer.name() == "Desk");
    assert!(ended(&renamed), "{:?}", renamed.link);
    assert_eq!(app.links(1).len(), 1);

    app.send(ComputerCommand::Check { again: true });
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_eq!(app.links(2).len(), 2);
}

/// Catches a token that goes to another server than the one that issued it, after an edit of
/// `config.json` or beside another connection.
#[test]
fn a_token_goes_only_to_the_server_that_issued_it() {
    let both = json!([
        connection("work", ORIGIN, true),
        connection("home", OTHER_ORIGIN, true),
    ]);
    let app = launch_with_token_file(ORIGIN, both);
    let link = |token: &str, origin: &str| (token.to_owned(), origin.to_owned());
    let mut links = app.links(2);
    links.sort();
    let expected = [link("cli", ORIGIN), link("tok-home", OTHER_ORIGIN)];
    assert_eq!(links, expected);

    // The connection of the command line moves to a server that issued no token.
    let work = app.read("pid-9");
    app.edit(&json!([
        connection("work", "http://127.0.0.1:7", true),
        connection("home", OTHER_ORIGIN, true),
    ]));
    wait_for_end(&work);

    // A new sign-in replaces the token, and a sign-out forgets it.
    let home = app.read("pid-10");
    save_token(&app.store, "home", OTHER_ORIGIN, "tok-new");
    app.edit(&json!([renamed(
        connection("home", OTHER_ORIGIN, true),
        "2"
    )]));
    wait_for_end(&home);
    let links = app.links(3);
    assert_eq!(links[2..], [link("tok-new", OTHER_ORIGIN)]);
    let home = eventually("the next process", || {
        Some(app.read("pid-10")).filter(|pid| *pid != home)
    });
    app.store.delete("connection:home").expect("delete");
    app.edit(&json!([renamed(
        connection("home", OTHER_ORIGIN, true),
        "3"
    )]));
    wait_for_end(&home);

    // The ID of a connection now names the server of another one.
    save_token(&app.store, "home", OTHER_ORIGIN, "tok-home");
    app.edit(&json!([connection("home", ORIGIN, true)]));
    let links = app.links(4);
    assert_eq!(links[3..], [link("cli", ORIGIN)]);
}

/// Launches the app with `connections`, and signs `work` in to `origin` with the token `cli` from the
/// command line.
fn launch_with_token_file(origin: &str, connections: Value) -> App {
    let folder = TempDir::new().expect("temp dir");
    let token_file = folder.path().join("token");
    fs::write(&token_file, "cli").expect("write");
    let options = LaunchOptions {
        origin: Some(origin.to_owned()),
        token_file: Some(token_file),
        ..LaunchOptions::default()
    };
    App::launch(
        folder,
        Launch {
            connections,
            options,
            ..Launch::default()
        },
    )
}

/// Catches a token from the command line that runs the computer of another member, whose connection
/// is to the same server.
#[test]
fn a_token_from_the_command_line_stays_with_its_connection() {
    let both = json!([
        connection("work", ORIGIN, true),
        connection("twin", ORIGIN, true)
    ]);
    let mut links = launch_with_token_file(ORIGIN, both).links(2);
    links.sort();
    let link = |token: &str| (token.to_owned(), ORIGIN.to_owned());
    assert_eq!(links, [link("cli"), link("tok-twin")]);
}

/// Catches a computer that runs conversations on after its member disconnected, with a token from
/// the command line that the app still has, and a disconnection that stops another connection, or
/// that forgets the token of another server.
#[tokio::test(flavor = "multi_thread")]
async fn a_disconnection_stops_the_link_that_the_command_line_signed_in() {
    for stored_elsewhere in [false, true] {
        disconnect(stored_elsewhere).await;
    }
}

/// Disconnects a connection that the command line signed in. Its stored token is of another server
/// when it is `stored_elsewhere`.
async fn disconnect(stored_elsewhere: bool) {
    let instance = Instance::start("cli").await;
    let both = json!([
        connection("work", &instance.origin, true),
        connection("home", OTHER_ORIGIN, true),
    ]);
    let app = launch_with_token_file(&instance.origin, both);
    instance.wait_for("/api/changes", 1);
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    let work = app.pid(&instance.origin);
    let home = app.pid(OTHER_ORIGIN);
    if stored_elsewhere {
        save_token(&app.store, "work", OTHER_ORIGIN, "tok-elsewhere");
    }

    let disconnect = AppCommand::SignOut {
        revoke_remote: false,
    };
    assert!(app.handle.send(disconnect));
    app.wait("no link", |computer| computer.link == LinkState::Off);
    wait_for_end(&work);
    app.send(ComputerCommand::DeclineOffer);
    app.wait("the next change", |computer| computer.settings.answered);
    assert!(is_alive(&home));
    assert_eq!(app.links(2).len(), 2);
    let kept = app.store.get("connection:work").expect("the store");
    assert_eq!(kept.is_some(), stored_elsewhere);
}

/// Catches an app that starts a command that keeps failing without a pause, and one that waits
/// long after a link that worked.
#[test]
fn a_failing_link_starts_less_often_until_one_connects() {
    let start = |file: &str, restart: Restart| {
        let folder = TempDir::new().expect("temp dir");
        fs::write(folder.path().join(file), "").expect("write");
        let app = App::launch(
            folder,
            Launch {
                restart,
                ..Launch::default()
            },
        );
        app.send(ComputerCommand::SetEnabled(true));
        app.links(1);
        (app, Instant::now())
    };
    let millis = Duration::from_millis;
    let (app, first) = start(
        "fails",
        Restart {
            first: millis(200),
            most: millis(800),
        },
    );
    app.links(4);
    // The waits are 200, 400, and 800 ms. The first start is a little before `first`.
    assert!(first.elapsed() >= millis(1_300), "{:?}", first.elapsed());

    let (app, first) = start(
        "crashes",
        Restart {
            first: millis(100),
            most: Duration::from_secs(60),
        },
    );
    app.links(8);
    // Without the reset, the waits add up to 12.7 seconds.
    assert!(first.elapsed() < Duration::from_secs(10));
}

/// Catches a report of a link that was stopped, which would change or remove the next one.
#[test]
fn a_report_of_an_earlier_link_changes_nothing() {
    let app = App::start();
    app.write("floods", "");
    app.send(ComputerCommand::SetEnabled(true));
    app.wait("the first link", |computer| computer.open_turns == 5);
    // The app still has reports of the first link to read when it stops it.
    let path = PathBuf::from("/opt/codex");
    app.send(ComputerCommand::SetPath {
        harness: "codex".to_owned(),
        path: Some(path),
    });
    app.wait("the next link", |computer| {
        computer.link == LinkState::Starting && !computer.harnesses.is_empty()
    });
    app.wait("a report of the next link", |computer| {
        assert_ne!(computer.open_turns, 5, "{:?}", computer.link);
        computer.link == LinkState::Connected && computer.open_turns == 1
    });
}

/// An app whose computer runs the conversations of `instance`.
fn on(instance: &Instance) -> Launch {
    Launch {
        connections: json!([connection("work", &instance.origin, true)]),
        ..Launch::default()
    }
}

/// Catches a link that stays ended after the instance was updated, which closes the app's stream,
/// and a working one that the reconnection stops.
#[tokio::test(flavor = "multi_thread")]
async fn a_reconnection_starts_an_ended_link_again() {
    let instance = Instance::start("tok-work").await;
    let folder = TempDir::new().expect("temp dir");
    fs::write(folder.path().join("ended"), "update-instance").expect("write");
    let app = App::launch(folder, on(&instance));
    // The first stream is over, and the next one waits.
    instance.wait_for("/api/changes", 2);
    app.send(ComputerCommand::DeclineOffer);
    app.wait("the end", |computer| {
        computer.settings.answered && matches!(computer.link, LinkState::Ended { .. })
    });
    app.forget("ended");
    let ended = app.links(1).len();

    instance.take_back();
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    let pid = app.pid(&instance.origin);
    assert_eq!(app.links(1).len(), ended + 1);

    instance.wait_for("/api/changes", 3);
    let session = "/api/auth/session";
    let read = instance.asked(session).len();
    instance.take_back();
    // The app reads its session again after it connected again.
    instance.wait_for(session, read + 1);
    app.send(ComputerCommand::SetName("Desk".to_owned()));
    let renamed = app.wait("the next change", |computer| computer.name() == "Desk");
    assert_eq!(renamed.link, LinkState::Connected);
    assert!(is_alive(&pid));
    assert_eq!(app.links(1).len(), ended + 1);
}

/// Catches a screenshot or a test run of the app that connects the member's computer.
#[tokio::test(flavor = "multi_thread")]
async fn an_app_without_a_window_starts_no_link() {
    let instance = Instance::start("tok-work").await;
    let launch = Launch {
        headless: true,
        ..on(&instance)
    };
    let app = App::launch(TempDir::new().expect("temp dir"), launch);
    // With a window, the link starts once the app has its session.
    instance.wait_for("/api/changes", 1);
    app.send(ComputerCommand::Check { again: true });
    app.send(ComputerCommand::DeclineOffer);
    let shown = app.wait("the answer", |computer| computer.settings.answered);
    assert!(shown.settings.enabled);
    assert_eq!(shown.link, LinkState::Off);
    assert!(!shown.check.running);
    assert!(!app.quit().path().join("started").exists());
}

/// Catches an instance that runs turns by an old report, one that is asked without a change, and a
/// switch that stays on for a computer that its member removes here.
#[tokio::test(flavor = "multi_thread")]
async fn the_instance_learns_of_changed_agents_and_of_a_removal() {
    let instance = Instance::start("tok-work").await;
    let app = App::launch(TempDir::new().expect("temp dir"), on(&instance));
    let signed_out = |computer: &ThisComputer| {
        let check = &computer.check;
        let checked = !check.running && check.reports.is_some();
        checked && computer.link == LinkState::Connected && !computer.is_signed_in()
    };
    let id = app.wait("the first check", signed_out).id;
    let pid = app.pid(&instance.origin);
    // The app has its session, so it can ask.
    instance.wait_for("/api/changes", 1);

    // Turning the switch on checks the agents too.
    let check = || app.checked(ComputerCommand::SetEnabled(true));
    check();
    app.write("signed-in", "");
    assert!(check().is_signed_in());
    let computers = "/api/computers/";
    let checked = format!("POST /api/computers/{id}/check");
    instance.wait_for(computers, 1);
    app.write("browser", "ok");
    app.checked(ComputerCommand::SignIn {
        harness: "codex".to_owned(),
    });
    app.checked(ComputerCommand::Check { again: true });
    assert_eq!(
        instance.wait_for(computers, 2),
        [checked.clone(), checked.clone()],
        "one for the change, and one for the member who asked"
    );

    app.send(ComputerCommand::Remove {
        id: "studio".to_owned(),
    });
    let other = "DELETE /api/computers/studio".to_owned();
    assert_eq!(instance.wait_for(computers, 3)[2], other);
    assert!(is_alive(&pid));
    app.send(ComputerCommand::Remove { id: id.clone() });
    app.wait("the switch off", |computer| {
        !computer.settings.enabled && computer.link == LinkState::Off
    });
    wait_for_end(&pid);
    let own = format!("DELETE /api/computers/{id}");
    assert_eq!(instance.wait_for(computers, 4)[2..], [other, own]);
}

/// Catches an instance that keeps an old report because its connection isn't the open one, or
/// because the app already knew the result when the member opened it.
#[tokio::test(flavor = "multi_thread")]
async fn check_again_reaches_the_instance_of_every_connection() {
    let work = Instance::start("tok-work").await;
    let home = Instance::start("tok-home").await;
    let launch = Launch {
        connections: json!([
            connection("work", &work.origin, true),
            connection("home", &home.origin, true),
        ]),
        ..Launch::default()
    };
    let app = App::launch(TempDir::new().expect("temp dir"), launch);
    app.wait("the first check", |computer| {
        computer.check.reports.is_some() && computer.link == LinkState::Connected
    });
    app.pid(&home.origin);
    app.write("signed-in", "");
    let again = || app.checked(ComputerCommand::Check { again: true });
    assert!(again().is_signed_in());
    let check = "/api/computers/";
    assert_eq!(work.wait_for(check, 1).len(), 1);
    assert_eq!(home.wait_for(check, 1).len(), 1);

    let open = AppCommand::SelectConnection {
        id: "home".to_owned(),
    };
    assert!(app.handle.send(open));
    app.wait("the other connection", |computer| {
        computer.connection_id.as_deref() == Some("home") && computer.link == LinkState::Connected
    });
    again();
    assert_eq!(home.wait_for(check, 2).len(), 2, "the result is the same");
    assert_eq!(work.wait_for(check, 2).len(), 2);
}

/// Catches an instance that keeps the report of its link when the app's own check failed at first.
#[tokio::test(flavor = "multi_thread")]
async fn the_first_result_after_a_failed_check_reaches_the_instance() {
    for command in [
        ComputerCommand::Check { again: true },
        ComputerCommand::Check { again: false },
    ] {
        let instance = Instance::start("tok-work").await;
        let folder = TempDir::new().expect("temp dir");
        fs::write(folder.path().join("check-fails"), "").expect("write");
        let app = App::launch(folder, on(&instance));
        app.wait("the failed check", |computer| {
            computer.check.error.is_some() && computer.link == LinkState::Connected
        });
        app.forget("check-fails");
        app.write("signed-in", "");
        assert!(app.checked(command).is_signed_in());
        assert_eq!(instance.wait_for("/api/computers/", 1).len(), 1);
    }
}

/// Catches a result that is lost because the computer wasn't connected when the member asked.
#[tokio::test(flavor = "multi_thread")]
async fn check_again_reaches_the_instance_once_the_link_connects() {
    let instance = Instance::start("tok-work").await;
    let folder = TempDir::new().expect("temp dir");
    fs::write(folder.path().join("fails"), "").expect("write");
    let restart = Duration::from_millis(500);
    let launch = Launch {
        restart: Restart {
            first: restart,
            most: restart,
        },
        ..on(&instance)
    };
    let app = App::launch(folder, launch);
    app.wait("the failed link", |computer| {
        !computer.check.running && computer.link == LinkState::Failed(CommandFailure::Ended)
    });
    app.checked(ComputerCommand::Check { again: true });
    assert!(instance.asked("/api/computers/").is_empty());
    app.forget("fails");
    app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert_eq!(instance.wait_for("/api/computers/", 1).len(), 1);
}

/// Catches an instance that keeps an old report because the app couldn't reach it once.
#[tokio::test(flavor = "multi_thread")]
async fn an_instance_that_did_not_take_a_check_is_asked_after_the_next_one() {
    let instance = Instance::start("tok-work").await;
    instance.refuses_checks.store(true, Ordering::SeqCst);
    let app = App::launch(TempDir::new().expect("temp dir"), on(&instance));
    app.wait("the first check", |computer| {
        computer.check.reports.is_some() && computer.link == LinkState::Connected
    });
    app.checked(ComputerCommand::Check { again: true });
    let check = "/api/computers/";
    instance.wait_for(check, 1);
    instance.refuses_checks.store(false, Ordering::SeqCst);
    eventually("the next request", || {
        app.checked(ComputerCommand::SetEnabled(true));
        (instance.asked(check).len() == 2).then_some(())
    });
}
