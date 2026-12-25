#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

use super::*;
use crate::commands::EventSink;
use crate::config::LaunchOptions;
use crate::keychain::{MemorySecretStore, SecretStore};
use crate::runtime::{ActorStartConfig, RuntimeHandle, start_runtime_with_config};

/// Nothing listens here, so the app has the connection and no session.
const ORIGIN: &str = "http://127.0.0.1:9";

/// A `usine` CLI of a computer whose Codex is signed out until the browser step of its sign-in,
/// the file `browser`, says `ok`. A link writes what it got, and runs until it is stopped.
const CLI: &str = r#"#!/bin/sh
cd "$STUB" || exit 1
case "$2" in
  check)
    signed_in=$(test -f signed-in && echo true || echo false)
    models=$(test -f signed-in && echo '[{"id":"gpt-5.5","label":"GPT-5.5"}]' || echo '[]')
    label=$(test -f signed-in && echo '"ChatGPT Plus"' || echo null)
    echo '[{"harness":"codex","found":true,"version":"0.177.1","minimumVersion":"0.160.0","meetsMinimum":true,"signedIn":'"$signed_in"',"signIn":'"$label"',"problem":null,"models":'"$models"'}]'
    ;;
  sign-in)
    echo $$ > sign-in
    while ! test -f browser; do sleep 0.02; done
    if test "$(cat browser)" = ok; then touch signed-in; else echo "Can't sign in to $3: denied" >&2; exit 1; fi
    ;;
  *)
    read -r token
    echo "$token $*" >> started
    echo '{"_tag":"Connected","name":"Studio"}'
    echo '{"_tag":"Turns","open":1}'
    if test -f crash; then rm crash; echo "The disk is full" >&2; exit 1; fi
    if test -f removed; then echo '{"_tag":"Ended","reason":"removed","message":"Removed"}'; exit 1; fi
    echo $$ > pid
    exec cat > /dev/null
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
}

impl App {
    fn start() -> Self {
        let folder = TempDir::new().expect("temp dir");
        let root = folder.path();
        let paths = DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );
        let config = json!({
            "connections": [{ "id": "work", "name": "Work", "kind": "remote", "origin": ORIGIN }],
            "active_connection_id": "work",
        });
        fs::create_dir_all(&paths.config_dir).expect("config dir");
        fs::write(&paths.config_file, config.to_string()).expect("config");
        let program = root.join("usine");
        fs::write(&program, CLI).expect("stub");
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).expect("executable");
        let store = MemorySecretStore::persistent();
        let token = json!({ "origin": ORIGIN, "token": "tok" }).to_string();
        store.set("connection:work", &token).expect("token");
        let (sender, changes) = mpsc::channel();
        let sink = Arc::new(Sink(Mutex::new(sender)));
        let mut start = ActorStartConfig::new(LaunchOptions::default(), sink, Arc::new(store));
        let env = [
            ("PATH", "/usr/bin:/bin".to_owned()),
            ("STUB", root.to_string_lossy().into_owned()),
        ];
        start.computer_cli = Some(UsineCli {
            program,
            args: Vec::new(),
            env: env.map(|(key, value)| (key.to_owned(), value)).into(),
            log_file: paths.log_dir.join("computer.log"),
        });
        let config = paths.config_file.clone();
        start.paths_override = Some(paths);
        Self {
            handle: start_runtime_with_config(start),
            changes,
            folder,
            config,
        }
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

    fn write(&self, name: &str, text: &str) {
        fs::write(self.folder.path().join(name), text).expect("write");
    }

    fn read(&self, name: &str) -> String {
        eventually(name, || {
            fs::read_to_string(self.folder.path().join(name)).ok()
        })
    }

    fn settings(&self) -> Value {
        let text = fs::read_to_string(&self.config).expect("config");
        let config: Value = serde_json::from_str(&text).expect("valid config");
        config["connections"][0]["computer"].clone()
    }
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

fn wait_for_end(pid: &str) {
    eventually("the end of the process", || {
        let alive = std::process::Command::new("/bin/kill")
            .args(["-0", pid.trim()])
            .stderr(std::process::Stdio::null())
            .status()
            .expect("kill");
        (!alive.success()).then_some(())
    });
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
    assert!(started.starts_with("tok computer "), "{started}");
    assert!(started.contains(ORIGIN), "{started}");
    assert!(started.contains(&format!("--id {id} --name ")), "{started}");
    assert!(started.contains("--report"), "{started}");
    assert_eq!(app.settings()["enabled"], true);

    let pid = app.read("pid");
    app.send(ComputerCommand::SetEnabled(false));
    let off = app.wait("the switch off", |computer| !computer.settings.enabled);
    assert_eq!(
        off.open_turns, 1,
        "the switch shows at once, before the link stops"
    );
    app.wait("no link", |computer| computer.link == LinkState::Off);
    wait_for_end(&pid);

    fs::remove_file(app.folder.path().join("pid")).expect("forget the first process");
    app.send(ComputerCommand::SetEnabled(true));
    let pid = app.read("pid");
    app.handle.shutdown_and_wait();
    wait_for_end(&pid);
}

/// Catches a sign-in that goes on after **Cancel**, one whose result the app doesn't show, and a
/// failure without its reason.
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
    assert_eq!(error.message, "Can't sign in to codex: denied");

    app.write("browser", "ok");
    sign_in();
    let signed_in = app.wait("the sign-in's result", ThisComputer::is_signed_in);
    assert_eq!(
        signed_in.reports()[0].sign_in.as_deref(),
        Some("ChatGPT Plus")
    );
    assert_eq!(signed_in.sign_in_error, None);
}

/// Catches a crash that leaves the member without their computer, and a removed computer that the
/// app adds again.
#[test]
fn a_crashed_link_starts_again_and_a_removed_one_turns_the_switch_off() {
    let app = App::start();
    app.write("crash", "");
    app.send(ComputerCommand::SetEnabled(true));
    app.wait("why it failed", |computer| {
        computer.link == LinkState::Failed("The disk is full".to_owned())
    });
    let again = app.wait("the next link", |computer| computer.open_turns == 1);
    assert_eq!(again.link, LinkState::Connected);

    app.write("removed", "");
    app.send(ComputerCommand::SetPath {
        harness: "codex".to_owned(),
        path: Some(PathBuf::from("/opt/codex")),
    });
    app.wait("the switch off", |computer| !computer.settings.enabled);
    let started = app.read("started");
    assert!(
        started.trim_end().ends_with("--codex /opt/codex"),
        "{started}"
    );
    assert_eq!(app.settings()["enabled"], false);
}
