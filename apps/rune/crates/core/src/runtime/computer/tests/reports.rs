use std::slice;

use super::*;

const CHECKS: &str = "/api/computers/";

/// Longer than the app takes to send a request that a test doesn't expect.
const SETTLE: Duration = Duration::from_millis(500);

/// What has the app ask an instance again.
type Trigger<'a> = &'a dyn Fn(&App, &Instance);

/// The token, the method, and the path of each request to have the agents checked.
fn checks(instance: &Instance) -> Vec<(String, String)> {
    let requests = instance.requests.lock().expect("requests");
    let asked = requests.iter();
    let asked = asked.filter(|request| request.target.starts_with(CHECKS));
    asked
        .map(|request| {
            let token = request.headers.get("authorization").cloned();
            let request = format!("{} {}", request.method, request.target);
            (token.unwrap_or_default(), request)
        })
        .collect()
}

/// Launches the app with a link that starts again soon after it ended.
fn launch(folder: TempDir, instance: &Instance) -> App {
    let restart = Duration::from_millis(100);
    let launch = Launch {
        restart: Restart {
            first: restart,
            most: restart,
        },
        ..on(instance)
    };
    App::launch(folder, launch)
}

/// Catches an instance that keeps an old report because its connection isn't the open one, or
/// because the app already knew the result when the member opened it, and one that gets the token or
/// the computer of another instance.
#[tokio::test(flavor = "multi_thread")]
async fn check_again_reaches_the_instance_of_every_connection() {
    const AT_HOME: &str = "00000000-0000-4000-8000-000000000044";
    let work = Instance::start("tok-work").await;
    let home = Instance::start("tok-home").await;
    let launch = Launch {
        connections: json!([
            connection("work", &work.origin, true),
            connection("home", &home.origin, true),
        ]),
        ..Launch::default()
    };
    let folder = TempDir::new().expect("temp dir");
    let data = paths_in(folder.path()).data_dir;
    fs::create_dir_all(&data).expect("data dir");
    let ids = json!({ "home": AT_HOME }).to_string();
    fs::write(data.join("computer-ids.json"), ids).expect("write");
    let app = App::launch(folder, launch);
    let at_work = app.wait("the first check", |computer| {
        computer.check.reports.is_some() && computer.link == LinkState::Connected
    });
    assert_ne!(at_work.id, AT_HOME);
    app.pid(&home.origin);
    app.write("signed-in", "");
    let again = || app.checked(ComputerCommand::Check { again: true });
    let checked = again();
    assert!(checked.is_signed_in());
    assert!(checked.reporting, "the instance has an older report");
    let asked = |token: &str, id: &str| {
        let request = format!("POST /api/computers/{id}/check");
        (format!("Bearer {token}"), request)
    };
    let of_work = asked("tok-work", &at_work.id);
    let of_home = asked("tok-home", AT_HOME);
    work.wait_for(CHECKS, 1);
    home.wait_for(CHECKS, 1);
    assert_eq!(checks(&work), slice::from_ref(&of_work));
    assert_eq!(checks(&home), slice::from_ref(&of_home));
    app.wait("the answer", |computer| !computer.reporting);

    let open = AppCommand::SelectConnection {
        id: "home".to_owned(),
    };
    assert!(app.handle.send(open));
    app.wait("the other connection", |computer| {
        computer.connection_id.as_deref() == Some("home") && computer.link == LinkState::Connected
    });
    again();
    app.wait("the next answer", |computer| !computer.reporting);
    work.wait_for(CHECKS, 2);
    assert_eq!(checks(&work), [of_work.clone(), of_work]);
    assert_eq!(
        checks(&home),
        [of_home.clone(), of_home],
        "the result is the same"
    );
}

/// Catches an older answer that hides the newer refusal, so that the app offers a computer that can't
/// run the member's conversations, and a wait that ends before the app has read the new report.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_answer_does_not_replace_a_newer_report() {
    let instance = Instance::start("tok-work").await;
    let app = App::launch(TempDir::new().expect("temp dir"), on(&instance));
    app.wait("the first check", |computer| {
        computer.check.reports.is_some() && computer.link == LinkState::Connected
    });
    let shown = || app.lists.lock().expect("lists").last().cloned();
    eventually("the first list", shown);

    let late = instance.held_checks.add();
    instance.says("Codex · ChatGPT Plus");
    app.write("signed-in", "");
    app.checked(ComputerCommand::Check { again: true });
    instance.wait_for(CHECKS, 1);
    instance.says("Not signed in");
    app.forget("signed-in");
    app.checked(ComputerCommand::Check { again: true });
    instance.wait_for(CHECKS, 2);
    eventually("the newer report", || {
        shown().filter(|line| line == "Not signed in")
    });

    let list = instance.held_lists.add();
    while app.changes.try_recv().is_ok() {}
    late.add_permits(1);
    let answered = app.wait("both answers", |_| true);
    assert!(answered.reporting, "the app still reads the list");
    list.add_permits(1);
    app.wait("the list", |computer| !computer.reporting);
    assert_eq!(shown().as_deref(), Some("Not signed in"));
    tokio::time::sleep(SETTLE).await;
    assert_eq!(shown().as_deref(), Some("Not signed in"));
}

/// Catches an answer about a link that was replaced, which ends the wait for the report of the new
/// link.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_about_an_earlier_link_leaves_the_request_of_the_new_one_open() {
    let instance = Instance::start("tok-work").await;
    let app = App::launch(TempDir::new().expect("temp dir"), on(&instance));
    let connected =
        |computer: &ThisComputer| !computer.check.running && computer.link == LinkState::Connected;
    app.wait("the link", |computer| {
        connected(computer) && computer.check.reports.is_some()
    });
    let of_earlier = instance.held_checks.add();
    let of_new = instance.held_checks.add();
    app.checked(ComputerCommand::Check { again: true });
    instance.wait_for(CHECKS, 1);

    app.send(ComputerCommand::SetEnabled(false));
    app.wait("no link", |computer| computer.link == LinkState::Off);
    app.send(ComputerCommand::SetEnabled(true));
    app.wait("the new link", connected);
    app.checked(ComputerCommand::Check { again: true });
    instance.wait_for(CHECKS, 2);
    while app.changes.try_recv().is_ok() {}

    of_earlier.add_permits(1);
    let after = app.wait("the earlier answer", |_| true);
    assert!(after.reporting, "the new link has no answer yet");
    of_new.add_permits(1);
    app.wait("the answer", |computer| !computer.reporting);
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
        assert_eq!(instance.wait_for(CHECKS, 1).len(), 1);
    }
}

/// Catches a result that is lost because the computer wasn't connected when the member asked, and a
/// request that the instance refuses because the link is down, or that has it take an older result
/// than the one that the app is about to have.
#[tokio::test(flavor = "multi_thread")]
async fn check_again_reaches_the_instance_once_the_link_connects_and_the_check_ends() {
    let instance = Instance::start("tok-work").await;
    let folder = TempDir::new().expect("temp dir");
    fs::write(folder.path().join("fails"), "").expect("write");
    let app = launch(folder, &instance);
    app.wait("the failed link", |computer| {
        !computer.check.running && computer.link == LinkState::Failed(CommandFailure::Ended)
    });
    app.checked(ComputerCommand::Check { again: true });
    tokio::time::sleep(SETTLE).await;
    assert!(checks(&instance).is_empty(), "the link is down");

    app.write("check-waits", "");
    app.send(ComputerCommand::Check { again: true });
    app.wait("the slow check", |computer| computer.check.running);
    app.forget("fails");
    let connected = app.wait("the link", |computer| computer.link == LinkState::Connected);
    assert!(connected.check.running);
    tokio::time::sleep(SETTLE).await;
    assert!(checks(&instance).is_empty(), "the check still runs");

    app.forget("check-waits");
    instance.wait_for(CHECKS, 1);
    tokio::time::sleep(SETTLE).await;
    assert_eq!(checks(&instance).len(), 1);
}

/// Catches an instance that keeps an old report because it didn't take a check once: neither the next
/// result, which is the same, nor the next connection has it asked again.
#[tokio::test(flavor = "multi_thread")]
async fn an_instance_that_did_not_take_a_check_is_asked_after_the_next_check_or_connection() {
    // The sign-in of an agent that changes nothing in the reports of the stub.
    let sign_in = |app: &App, _: &Instance| {
        app.write("browser", "ok");
        app.checked(ComputerCommand::SignIn {
            harness: "claude".to_owned(),
        });
    };
    let reconnect = |app: &App, instance: &Instance| {
        let mut kill = std::process::Command::new("/bin/kill");
        let killed = kill.arg(app.pid(&instance.origin).trim()).status();
        assert!(killed.expect("kill").success());
    };
    let triggers: [Trigger; 2] = [&sign_in, &reconnect];
    for trigger in triggers {
        let instance = Instance::start("tok-work").await;
        instance.refuses_checks.store(true, Ordering::SeqCst);
        let folder = TempDir::new().expect("temp dir");
        fs::write(folder.path().join("signed-in"), "").expect("write");
        let app = launch(folder, &instance);
        app.wait("the first check", |computer| {
            computer.check.reports.is_some() && computer.link == LinkState::Connected
        });
        app.checked(ComputerCommand::Check { again: true });
        app.wait("the refusal", |computer| !computer.reporting);
        assert_eq!(checks(&instance).len(), 1);

        instance.refuses_checks.store(false, Ordering::SeqCst);
        trigger(&app, &instance);
        assert_eq!(instance.wait_for(CHECKS, 2).len(), 2);
    }
}
