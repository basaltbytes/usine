//! What a managed server gets when the app stops it, against a real process that hands over.

use std::fs;
use std::path::Path;
use std::time::Duration;

use tempfile::TempDir;
use tokio::time::Instant;

use super::*;
use crate::config::pick_loopback_port;

/// Every way that this platform can ask a server to stop.
const CHANNELS: &[StopChannel] = &[
    #[cfg(unix)]
    StopChannel::Signal,
    StopChannel::Input,
];

/// `handover` and `startup` in the instance folder say how it behaves.
const SERVER: &str = include_str!("../../../../tests/fixtures/stopping-server.cjs");

/// Writes the server above beside an instance folder, whose servers hand over as `handover` says.
pub(crate) fn write_server(root: &Path, handover: &str) -> (PathBuf, PathBuf) {
    let entry = root.join("server.cjs");
    fs::write(&entry, SERVER).expect("server script");
    let instance_dir = root.join("instance");
    fs::create_dir_all(&instance_dir).expect("instance folder");
    fs::write(instance_dir.join("handover"), handover).expect("handover");
    (entry, instance_dir)
}

pub(crate) fn signals(instance_dir: &Path) -> String {
    fs::read_to_string(instance_dir.join("signals")).expect("a signal")
}

/// Waits until the server got its first request, and fails before the test's own limit does.
async fn first_signal(instance_dir: &Path) {
    let arrived = async {
        while !instance_dir.join("signals").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), arrived)
        .await
        .expect("the server gets a stop request");
}

fn launch(root: &Path, entry: PathBuf, instance_dir: PathBuf) -> ServerLaunchSpec {
    ServerLaunchSpec::for_server_entry(
        ServerEntry::NodeScript(entry),
        instance_dir,
        pick_loopback_port(0).expect("free port"),
        std::env::vars().collect(),
        root.join("server.log"),
    )
    .expect("node for the test")
}

struct Stopped {
    status: Option<ExitStatus>,
    signals: Option<String>,
    took: Duration,
}

/// When the operator skips the handover.
#[derive(Clone, Copy)]
enum Skip {
    Never,
    OnceAsked,
    After(Duration),
}

/// Stops such a server over `channel`, and returns how it ended.
async fn stop_after(channel: StopChannel, handover: &str, grace: StopGrace, skip: Skip) -> Stopped {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), handover);
    let mut spec = launch(tmp.path(), entry, instance_dir.clone());
    spec.stop_channel = channel;
    spec.timing.stop = grace;
    let handover_skip = HandoverSkip::default();
    spec.handover_skip = Some(handover_skip.subscribe());
    let server = ManagedServer::start(spec, None)
        .await
        .expect("server starts");

    let started = Instant::now();
    let press = async {
        match skip {
            Skip::Never => return,
            Skip::OnceAsked => first_signal(&instance_dir).await,
            Skip::After(wait) => tokio::time::sleep(wait).await,
        }
        handover_skip.skip();
    };
    let (status, ()) = tokio::join!(server.stop_with_status(), press);
    Stopped {
        status,
        signals: fs::read_to_string(instance_dir.join("signals")).ok(),
        took: started.elapsed(),
    }
}

/// Catches a second request, or a kill, that cuts a handover the server still has time for. The
/// app once sent it after 4 seconds, and on Windows it never asked.
#[tokio::test]
async fn a_server_that_hands_over_gets_one_signal() {
    for &channel in CHANNELS {
        let stopped = stop_after(channel, "5000", StopGrace::HANDOVER, Skip::Never).await;
        assert!(
            stopped.status.is_some_and(|s| s.success()),
            "{channel:?}: {:?}",
            stopped.status
        );
        assert_eq!(stopped.signals.as_deref(), Some("1"), "{channel:?}");
        assert!(stopped.took >= Duration::from_secs(5), "{:?}", stopped.took);
    }
}

/// Catches a skip that the operator has to wait for.
#[tokio::test]
async fn a_skip_sends_the_second_signal_at_once() {
    for &channel in CHANNELS {
        let stopped = stop_after(
            channel,
            "until the second",
            StopGrace::HANDOVER,
            Skip::OnceAsked,
        )
        .await;
        assert!(stopped.status.is_some_and(|s| s.success()), "{channel:?}");
        assert_eq!(stopped.signals.as_deref(), Some("2"), "{channel:?}");
        assert!(stopped.took < Duration::from_secs(20), "{:?}", stopped.took);
    }
}

#[cfg(unix)]
async fn send(signal: &str, pid: u32) {
    let sent = Command::new("/bin/kill")
        .args([signal, &pid.to_string()])
        .status()
        .await;
    assert!(sent.expect("kill").success(), "{signal}");
}

/// Catches a second signal that the server never gets, because the system merged it into the first
/// one while the server had no time to take that.
#[cfg(unix)]
#[tokio::test]
async fn a_skip_reaches_a_server_that_takes_the_first_signal_late() {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), "until the second");
    let mut spec = launch(tmp.path(), entry, instance_dir.clone());
    spec.stop_channel = StopChannel::Signal;
    spec.timing.stop = StopGrace {
        close: Duration::from_secs(10),
        ..StopGrace::HANDOVER
    };
    let handover_skip = HandoverSkip::default();
    spec.handover_skip = Some(handover_skip.subscribe());
    let server = ManagedServer::start(spec, None)
        .await
        .expect("server starts");
    let pid = server.pid().expect("a process");

    send("-STOP", pid).await;
    handover_skip.skip();
    let resume = async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        send("-CONT", pid).await;
    };
    let (status, ()) = tokio::join!(server.stop_with_status(), resume);
    assert_eq!(signals(&instance_dir), "2");
    assert!(status.is_some_and(|s| s.success()), "{status:?}");
}

#[tokio::test]
async fn a_handover_over_its_limit_ends_with_the_second_signal() {
    let grace = StopGrace {
        handover: Duration::from_millis(300),
        ..StopGrace::HANDOVER
    };
    for &channel in CHANNELS {
        let stopped = stop_after(channel, "until the second", grace, Skip::Never).await;
        assert!(stopped.status.is_some_and(|s| s.success()), "{channel:?}");
        assert_eq!(stopped.signals.as_deref(), Some("2"), "{channel:?}");
    }
}

/// Catches a server that outlives the app, or that stays behind as a zombie, because it answers no
/// request.
#[tokio::test]
async fn a_server_that_ignores_both_signals_is_killed_and_reaped() {
    let grace = StopGrace {
        handover: Duration::from_millis(300),
        close: Duration::from_millis(500),
    };
    for &channel in CHANNELS {
        let limit = Duration::from_secs(20);
        let stopped =
            tokio::time::timeout(limit, stop_after(channel, "ignore", grace, Skip::Never))
                .await
                .expect("the kill ends the stop");
        let status = stopped.status.expect("a reaped process");
        assert!(!status.success(), "{channel:?}: {status}");
        assert_eq!(stopped.signals.as_deref(), Some("2"), "{channel:?}");
    }
}

/// Catches a quit that waits 7 minutes for a release that reads no stop requests.
#[tokio::test]
async fn a_server_that_takes_no_requests_from_its_input_is_killed_soon() {
    let stop = stop_after(StopChannel::Input, "deaf", StopGrace::HANDOVER, Skip::Never);
    let stopped = tokio::time::timeout(Duration::from_secs(40), stop)
        .await
        .expect("the stop doesn't wait for a handover");
    assert!(stopped.status.is_some_and(|status| !status.success()));
    assert_eq!(stopped.signals, None);
}

/// Catches a skip that makes such a release take longer to stop than without one.
#[tokio::test]
async fn a_skip_leaves_a_server_that_takes_no_requests_no_extra_time() {
    let skip = Skip::After(Duration::from_secs(2));
    let stop = stop_after(StopChannel::Input, "deaf", StopGrace::HANDOVER, skip);
    let stopped = tokio::time::timeout(Duration::from_secs(40), stop)
        .await
        .expect("the skip doesn't extend the wait");
    assert!(stopped.status.is_some_and(|status| !status.success()));
    assert_eq!(stopped.signals, None);
}

/// Catches a kill of a server that recorded its request, and still hands over when the time that it
/// had to do so is up.
#[tokio::test]
async fn a_recorded_handover_outlasts_the_time_to_record_it() {
    let grace = StopGrace::HANDOVER;
    let stopped = stop_after(StopChannel::Input, "11500", grace, Skip::Never).await;
    assert!(
        stopped.status.is_some_and(|s| s.success()),
        "{:?}",
        stopped.status
    );
    assert_eq!(stopped.signals.as_deref(), Some("1"));
    assert!(stopped.took > Duration::from_secs(10), "{:?}", stopped.took);
}

/// Starts a server that `prepare` keeps from starting, and returns the error and its signals.
async fn failed_start(
    prepare: impl FnOnce(&Path),
    timing: ServerTiming,
) -> (ServerError, String, Duration) {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), "5000");
    prepare(&instance_dir);
    let mut spec = launch(tmp.path(), entry, instance_dir.clone());
    spec.timing = timing;
    let mut server = ManagedServer::spawn(spec, None).expect("spawn");
    let error = server.become_ready().await.expect_err("no start");
    let started = Instant::now();
    server.stop().await;
    (error, signals(&instance_dir), started.elapsed())
}

/// Catches a stop that cuts the work of a server that was ready, because the app couldn't read its
/// token.
#[tokio::test]
async fn a_ready_server_without_a_token_hands_over() {
    let timing = ServerTiming {
        token_read_timeout: Duration::from_millis(100),
        ..ServerTiming::default()
    };
    let no_token = |dir: &Path| fs::write(dir.join("no-token"), "").expect("no token");
    let (error, signals, took) = failed_start(no_token, timing).await;
    assert!(matches!(error, ServerError::AdminTokenUnavailable { .. }));
    assert_eq!(signals, "1");
    assert!(took >= Duration::from_secs(5), "{took:?}");
}

/// Catches a stop that cuts the attempts which a slow start already recovers, and one that waits
/// minutes for a start that never reached them.
#[tokio::test]
async fn a_start_that_takes_too_long_hands_over_once_it_can_have_work() {
    let timing = ServerTiming {
        ready_timeout: Duration::from_secs(5),
        failed_start: StopGrace {
            handover: Duration::from_millis(300),
            ..StopGrace::FAILED_START
        },
        ..ServerTiming::default()
    };
    for (startup, expected) in [("recovers", "1"), ("busy", "1"), ("migrates", "2")] {
        let starts = |dir: &Path| fs::write(dir.join("startup"), startup).expect("startup");
        let (error, signals, _) = failed_start(starts, timing).await;
        assert!(matches!(error, ServerError::ReadyTimeout { .. }), "{error}");
        assert_eq!(signals, expected, "{startup}");
    }
}

/// The server hands over for 5 minutes at most, and then closes, for which `usine stop` gives it a
/// minute.
#[test]
fn a_stop_leaves_the_server_its_whole_handover() {
    let timing = ServerTiming::default();
    assert!(timing.stop.handover > Duration::from_secs(5 * 60));
    assert!(timing.stop.close >= Duration::from_secs(60));
    assert!(timing.failed_start.total() < Duration::from_secs(10));
}
