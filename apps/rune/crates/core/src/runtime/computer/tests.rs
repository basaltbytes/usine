#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

use tokio::sync::mpsc as tokio_mpsc;

use super::*;
use crate::api::client::UsineClient;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::api::types::{BrainSpec, Effort};
use crate::commands::EventSink;
use crate::config::{ConfigFile, LaunchOptions};
use crate::keychain::{MemorySecretStore, SecretStore};
use crate::runtime::actor::tests::test_actor;
use crate::runtime::{ActorStartConfig, RuntimeHandle, start_runtime_with_config};

/// Nothing listens here, so the app has the connection and no session.
const ORIGIN: &str = "http://127.0.0.1:9";
const OTHER_ORIGIN: &str = "http://127.0.0.1:10";

/// A `usine` CLI of a computer whose Codex is signed out until the browser step of its sign-in,
/// the file `browser`, says `ok`. A link writes what it got, and runs until it is stopped. The
/// files `fails`, `crash`, `crashes`, `ended`, `removed`, and `removed-id` end it in another way.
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
    if test -f removed-id && test "$(cat removed-id)" = "$4"; then ended removed; fi
    if test -f ended; then ended "$(cat ended)"; fi
    echo '{"_tag":"Connected","name":"Studio"}'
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
}

impl Default for Launch {
    fn default() -> Self {
        Self {
            connections: json!([
                { "id": "work", "name": "Work", "kind": "remote", "origin": ORIGIN }
            ]),
            options: LaunchOptions::default(),
            restart: Restart::default(),
            check_timeout: Duration::from_secs(60),
        }
    }
}

fn paths_in(root: &Path) -> DesktopPaths {
    DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    )
}

fn write_config(file: &Path, connections: &Value) {
    let config = json!({ "connections": connections, "active_connection_id": "work" });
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
        let store = Arc::new(MemorySecretStore::persistent());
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
        save_token(&store, "work", ORIGIN, "tok");
        save_token(&store, "home", OTHER_ORIGIN, "tok-home");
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

    /// Waits for `count` started links, and returns the token and the server of each.
    fn links(&self, count: usize) -> Vec<(String, String)> {
        let started = eventually("the links", || {
            let text = fs::read_to_string(self.folder.path().join("started")).ok()?;
            (text.lines().count() >= count).then_some(text)
        });
        let words = started.lines().map(|line| {
            let mut words = line.split(' ').map(str::to_owned);
            (words.next(), words.nth(1))
        });
        words
            .map(|(token, origin)| (token.expect("token"), origin.expect("origin")))
            .collect()
    }

    fn log(&self) -> String {
        let file = paths_in(self.folder.path()).log_dir.join("computer.log");
        fs::read_to_string(file).expect("log")
    }

    fn forget(&self, name: &str) {
        fs::remove_file(self.folder.path().join(name)).expect("forget");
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

    /// Waits for the file `name` and its text, which the stub writes after it makes the file.
    fn read(&self, name: &str) -> String {
        eventually(name, || {
            let text = fs::read_to_string(self.folder.path().join(name)).ok()?;
            (!text.is_empty()).then_some(text)
        })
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

/// Catches a computer that comes back by itself after a member removed it while the app was closed,
/// and one that its member can't add again.
#[test]
fn a_computer_removed_while_the_app_was_closed_returns_only_when_its_member_asks() {
    let folder = TempDir::new().expect("temp dir");
    let old = ComputerIds::open(&paths_in(folder.path()))
        .first()
        .to_owned();
    fs::write(folder.path().join("removed-id"), &old).expect("write");
    let enabled = json!([{
        "id": "work", "name": "Work", "kind": "remote", "origin": ORIGIN,
        "computer": { "enabled": true },
    }]);
    let app = App::launch(
        folder,
        Launch {
            connections: enabled,
            ..Launch::default()
        },
    );
    // A start also checks the agents, which decide where the next conversation runs.
    let removed = app.wait("the removal", |computer| {
        computer.removed && computer.check.reports.is_some()
    });
    assert!(!removed.settings.enabled);
    assert_eq!(app.links(1).len(), 1);

    app.send(ComputerCommand::SetEnabled(true));
    let back = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert!(!back.removed);
    assert_ne!(back.id, old);
    let saved = ComputerIds::open(&paths_in(app.folder.path()));
    assert_eq!(saved.of(ORIGIN), back.id);
    assert_eq!(saved.of(OTHER_ORIGIN), old);

    // The member removes this computer here, and then turns the switch on again.
    app.write("removed-id", &back.id);
    app.send(ComputerCommand::SetEnabled(false));
    app.wait("no link", |computer| computer.link == LinkState::Off);
    app.send(ComputerCommand::SetEnabled(true));
    let again = app.wait("the next link", |computer| {
        computer.link == LinkState::Connected
    });
    assert!(again.settings.enabled);
    assert_ne!(again.id, back.id);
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
        effort: Effort::High,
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
    let folder = TempDir::new().expect("temp dir");
    let token_file = folder.path().join("token");
    fs::write(&token_file, "cli").expect("write");
    let connection = |id: &str, origin: &str, name: &str| {
        json!({
            "id": id, "name": name, "kind": "remote", "origin": origin,
            "computer": { "enabled": true },
        })
    };
    let options = LaunchOptions {
        origin: Some(ORIGIN.to_owned()),
        token_file: Some(token_file),
        ..LaunchOptions::default()
    };
    let app = App::launch(
        folder,
        Launch {
            connections: json!([
                connection("work", ORIGIN, "Work"),
                connection("home", OTHER_ORIGIN, "Home"),
            ]),
            options,
            ..Launch::default()
        },
    );
    let link = |token: &str, origin: &str| (token.to_owned(), origin.to_owned());
    let mut links = app.links(2);
    links.sort();
    let expected = [link("cli", ORIGIN), link("tok-home", OTHER_ORIGIN)];
    assert_eq!(links, expected);

    // The connection of the command line moves to a server that issued no token.
    let work = app.read("pid-9");
    app.edit(&json!([
        connection("work", "http://127.0.0.1:7", "Work"),
        connection("home", OTHER_ORIGIN, "Home"),
    ]));
    wait_for_end(&work);

    // A new sign-in replaces the token, and a sign-out forgets it.
    let home = app.read("pid-10");
    save_token(&app.store, "home", OTHER_ORIGIN, "tok-new");
    app.edit(&json!([connection("home", OTHER_ORIGIN, "Home 2")]));
    wait_for_end(&home);
    let links = app.links(3);
    assert_eq!(links[2..], [link("tok-new", OTHER_ORIGIN)]);
    let home = eventually("the next process", || {
        Some(app.read("pid-10")).filter(|pid| *pid != home)
    });
    app.store.delete("connection:home").expect("delete");
    app.edit(&json!([connection("home", OTHER_ORIGIN, "Home 3")]));
    wait_for_end(&home);

    // The ID of a connection now names the server of another one.
    save_token(&app.store, "home", OTHER_ORIGIN, "tok-home");
    app.edit(&json!([connection("home", ORIGIN, "Work")]));
    let links = app.links(4);
    assert_eq!(links[3..], [link("cli", ORIGIN)]);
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

/// An actor with the connection `work`, whose switch is on and whose link is in `state`.
fn actor_with_link(
    folder: &TempDir,
    client: Option<UsineClient>,
    state: LinkState,
) -> (RuntimeActor, tokio_mpsc::UnboundedReceiver<InternalEvent>) {
    let sink = Arc::new(Sink(Mutex::new(mpsc::channel().0)));
    let (mut actor, events) = test_actor(sink);
    let paths = paths_in(folder.path());
    let connections = json!([{
        "id": "work", "name": "Work", "kind": "remote", "origin": ORIGIN,
        "computer": { "enabled": true },
    }]);
    write_config(&paths.config_file, &connections);
    actor.config = ConfigFile::open(paths.config_file.clone());
    actor.computers = Computers::new(&paths);
    actor.computers.cli = Some(UsineCli {
        program: "/bin/false".into(),
        args: Vec::new(),
        env: HashMap::new(),
        log_file: paths.log_dir.join("computer.log"),
        check_timeout: Duration::from_secs(60),
    });
    actor.paths = paths;
    actor.client = client.map(Arc::new);
    actor.active_target = ActiveTarget::Remote {
        connection_id: Some("work".to_owned()),
        origin: ORIGIN.to_owned(),
        cli_token: Some("tok".to_owned()),
        cli_token_error: None,
    };
    let link = Link {
        target: LinkTarget {
            origin: ORIGIN.to_owned(),
            token: LinkToken::new("tok".to_owned()),
            id: actor.computer_id(),
            harnesses: Default::default(),
        },
        run: 2,
        stop: watch::channel(false).0,
        task: tokio::spawn(async {}),
        state,
        open_turns: 1,
    };
    actor.computers.links.insert("work".to_owned(), link);
    (actor, events)
}

/// Catches a report of a link that was stopped, which would change or remove the next one.
#[tokio::test]
async fn a_report_of_an_earlier_link_changes_nothing() {
    let folder = TempDir::new().expect("temp dir");
    let (mut actor, _events) = actor_with_link(&folder, None, LinkState::Connected);
    let reports = [
        ComputerReport::Turns { open: 5 },
        ComputerReport::Ended {
            reason: LinkEndReason::Removed,
            message: "Removed".to_owned(),
        },
    ];
    for report in reports {
        actor.on_computer_event(ComputerEvent::Report {
            connection: "work".to_owned(),
            run: 1,
            report,
        });
    }
    actor.on_computer_event(ComputerEvent::Failed {
        connection: "work".to_owned(),
        run: 1,
        failure: CommandFailure::Ended,
    });
    let link = &actor.computers.links["work"];
    assert_eq!(link.state, LinkState::Connected);
    assert_eq!(link.open_turns, 1);
    assert!(actor.config.values().computer_settings("work").enabled);
}

/// Catches a link that stays ended after the instance was updated, which closes the app's stream,
/// and a working one that the reconnection stops.
#[tokio::test]
async fn a_reconnection_starts_an_ended_link_again() {
    let ended = LinkState::Ended {
        reason: LinkEndReason::UpdateInstance,
        message: "Update the instance".to_owned(),
    };
    for (state, starts) in [(ended, true), (LinkState::Connected, false)] {
        let folder = TempDir::new().expect("temp dir");
        let (mut actor, _events) = actor_with_link(&folder, None, state);
        actor.headless = false;
        let (_commands, mut commands) = tokio_mpsc::unbounded_channel();
        let connected = InternalEvent::SseConnected {
            generation: 1,
            connected: true,
        };
        actor.handle_internal(connected, &mut commands).await;
        actor.sync_computers();
        let link = &actor.computers.links["work"];
        assert_eq!(link.run != 2, starts, "{:?}", link.state);
    }
}

/// Catches a screenshot or a test run of the app that connects the member's computer.
#[tokio::test]
async fn an_app_without_a_window_starts_no_link() {
    let folder = TempDir::new().expect("temp dir");
    let (mut actor, _events) = actor_with_link(&folder, None, LinkState::Connected);
    for (headless, links) in [(true, 0), (false, 1)] {
        actor.headless = headless;
        actor.computers.mark_stale();
        actor.sync_computers();
        assert_eq!(actor.computers.links.len(), links);
    }
}

/// Catches an instance that runs turns by an old report, one that is asked without a change, and a
/// switch that stays on for a computer that its member removes here.
#[tokio::test]
async fn the_instance_learns_of_changed_agents_and_of_a_removal() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(404, &json!({}))).await;
    let asked = || {
        let requests = requests.lock().expect("requests");
        let asked = requests.iter();
        let asked = asked.filter(|request| request.target.starts_with("/api/computers/"));
        asked
            .map(|request| format!("{} {}", request.method, request.target))
            .collect::<Vec<_>>()
    };
    let folder = TempDir::new().expect("temp dir");
    let client = UsineClient::new_remote(url, "device").expect("client");
    let (mut actor, mut events) = actor_with_link(&folder, Some(client), LinkState::Connected);
    let id = actor.computer_id();
    let report = |available| HarnessReport {
        harness: "codex".to_owned(),
        found: true,
        version: None,
        minimum_version: "1.0.0".to_owned(),
        meets_minimum: true,
        signed_in: available,
        sign_in: None,
        problem: None,
        models: Vec::new(),
        available,
        line: "A line".to_owned(),
        path: None,
    };
    actor.computers.check.reports = Some(vec![report(false)]);
    actor.on_checked(Ok(vec![report(false)]));
    assert_eq!(actor.refreshes.in_flight_count(), 0);
    actor.on_checked(Ok(vec![report(true)]));
    let check = format!("POST /api/computers/{id}/check");
    tokio::time::timeout(Duration::from_secs(20), async {
        while asked().is_empty() {
            events.recv().await;
        }
    })
    .await
    .expect("a request");
    assert_eq!(asked(), [check]);

    actor.handle_computer_command(ComputerCommand::Remove {
        id: "studio".to_owned(),
    });
    assert!(actor.config.values().computer_settings("work").enabled);
    actor.handle_computer_command(ComputerCommand::Remove { id: id.clone() });
    assert!(!actor.config.values().computer_settings("work").enabled);
    let removals = [
        format!("DELETE /api/computers/{id}"),
        "DELETE /api/computers/studio".to_owned(),
    ];
    eventually_async(|| {
        let asked = asked();
        removals.iter().all(|removal| asked.contains(removal))
    })
    .await;
}

async fn eventually_async(is: impl Fn() -> bool) {
    let wait = async {
        while !is() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), wait)
        .await
        .expect("in time");
}
