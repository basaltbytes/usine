//! The app and a remote instance that restarts.

use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use super::reconnect::{CONNECTION_READS, INITIAL_READS, configure, loopback, reconnect};
use super::*;
use crate::commands::ServerSnapshot;
use crate::config::PersistedConfig;
use crate::keychain::SecretStoreError;
use crate::runtime::actor::run_actor;
use crate::server::HandoverSkip;
use crate::test_clock::{hold_clock, loopback_delay};

/// Records the items that the app reads, each of which can ask the user on macOS.
struct RecordingStore {
    items: Arc<MemorySecretStore>,
    reads: Mutex<Vec<String>>,
}

impl SecretStore for RecordingStore {
    fn status(&self) -> KeychainStatus {
        self.items.status()
    }

    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        self.reads.lock().unwrap().push(key.to_owned());
        self.items.get(key)
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretStoreError> {
        self.items.set(key, secret)
    }

    fn delete(&self, key: &str) -> Result<(), SecretStoreError> {
        self.items.delete(key)
    }
}

/// An app on the paused clock of its test, which moves only when the test calls `advance`.
pub(super) struct ClockedApp {
    pub(super) commands: mpsc::UnboundedSender<AppCommand>,
    pub(super) sink: Arc<EventRecorder>,
    store: Arc<RecordingStore>,
    /// The saved connections, in the order of the origins.
    pub(super) connections: Vec<String>,
    _tmp: TempDir,
    _clock: std::sync::mpsc::Sender<()>,
}

impl ClockedApp {
    /// Launches the app with the connections of `configure_signed_in`.
    pub(super) fn launch(origins: &[&str]) -> Self {
        Self::launch_with(origins, LaunchOptions::default())
    }

    pub(super) fn launch_with(origins: &[&str], options: LaunchOptions) -> Self {
        let SignedIn {
            mut cfg,
            sink,
            items,
            connections,
            tmp,
        } = configure_signed_in(origins, options);
        let store = Arc::new(RecordingStore {
            items,
            reads: Mutex::default(),
        });
        cfg.secret_store = store.clone();
        cfg.headless = true;

        let clock = hold_clock();
        let (commands, received) = mpsc::unbounded_channel();
        tokio::spawn(run_actor(
            cfg,
            received,
            Arc::default(),
            HandoverSkip::default(),
        ));
        Self {
            commands,
            sink,
            store,
            connections,
            _tmp: tmp,
            _clock: clock,
        }
    }

    /// Moves the clock, and lets the app start what is due.
    pub(super) async fn advance(&self, seconds: u64) {
        tokio::time::advance(Duration::from_secs(seconds)).await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }

    /// Returns the item of the saved token of connection `index`.
    pub(super) fn saved_item(&self, index: usize) -> Option<String> {
        let key = format!("connection:{}", self.connections[index]);
        self.store.items.get(&key).unwrap()
    }

    /// Returns how many times the app read the saved token of the first connection.
    fn token_reads(&self) -> usize {
        let item = format!("connection:{}", self.connections[0]);
        let reads = self.store.reads.lock().unwrap();
        reads.iter().filter(|key| **key == item).count()
    }

    pub(super) async fn wait_for_phase(&self, from: usize, phase: ServerPhase) -> ServerSnapshot {
        wait_for_status(&self.sink, from, |snap| snap.phase == phase).await
    }

    /// Waits until attempt `next - 1` failed, and the app waits to start attempt `next`.
    async fn wait_for_schedule(&self, from: usize, next: u32) {
        wait_for_status(&self.sink, from, |snap| {
            snap.phase == ServerPhase::Reconnecting && snap.restart_attempt == next
        })
        .await;
    }

    /// Returns the seconds after which each attempt started, from the first failure to the error.
    /// The events of the series start at `from`.
    async fn attempts_until_error(&self, from: usize) -> Vec<u64> {
        self.wait_for_schedule(from, 1).await;
        let first = Instant::now();
        let mut attempts = Vec::new();
        loop {
            let seen = self.sink.len();
            self.advance(1).await;
            if statuses(&self.sink, seen).is_empty() {
                continue;
            }
            attempts.push(first.elapsed().as_secs());
            let next = attempts.len() as u32 + 1;
            let ended = wait_for_status(&self.sink, seen, |snap| {
                snap.phase == ServerPhase::Error || snap.restart_attempt == next
            })
            .await;
            if ended.phase == ServerPhase::Error {
                return attempts;
            }
        }
    }
}

/// What an app with saved connections starts from.
pub(super) struct SignedIn {
    pub(super) cfg: ActorStartConfig,
    pub(super) sink: Arc<EventRecorder>,
    items: Arc<MemorySecretStore>,
    /// The saved connections, in the order of the origins.
    pub(super) connections: Vec<String>,
    pub(super) tmp: TempDir,
}

/// Saves a connection to each of `origins`, signed in with its `token`. The first connection is the
/// active one.
pub(super) fn configure_signed_in(origins: &[&str], options: LaunchOptions) -> SignedIn {
    let mut config = PersistedConfig::default();
    let connections: Vec<_> = origins
        .iter()
        .map(|origin| config.upsert_remote_connection((*origin).to_owned(), None))
        .collect();
    config.set_active_connection(&connections[0]);
    let (cfg, sink, items, tmp) = configure(&config, options, None);
    for (index, (id, origin)) in connections.iter().zip(origins).enumerate() {
        let item = token_item(origin, &token(index));
        items.set(&format!("connection:{id}"), &item).unwrap();
    }
    SignedIn {
        cfg,
        sink,
        items,
        connections,
        tmp,
    }
}

/// The saved token of the connection to origin `index`.
pub(super) fn token(index: usize) -> String {
    format!("saved-{index}")
}

async fn wait_for_status(
    sink: &EventRecorder,
    from: usize,
    wanted: impl Fn(&ServerSnapshot) -> bool,
) -> ServerSnapshot {
    sink.wait_for(from, |event| match event {
        BackendEvent::ServerStatusChanged(snap) if wanted(snap) => Some(snap.clone()),
        _ => None,
    })
    .await
}

fn statuses(sink: &EventRecorder, from: usize) -> Vec<ServerPhase> {
    let events = sink.snapshot().into_iter().skip(from);
    events
        .filter_map(|event| match event {
            BackendEvent::ServerStatusChanged(snap) => Some(snap.phase),
            _ => None,
        })
        .collect()
}

/// An instance behind a proxy that answers 502 to each request.
///
/// An attempt to connect sends its requests at the same time, and fails with the answer to the one
/// for the version. The others reach this instance late: only once the test calls `receive_all`.
struct RestartingInstance {
    origin: String,
    received: Arc<Mutex<Vec<String>>>,
    late: watch::Sender<bool>,
}

impl RestartingInstance {
    async fn start() -> Self {
        let (origin, listener) = loopback().await;
        let received = Arc::new(Mutex::new(Vec::new()));
        let (late, arrival) = watch::channel(false);
        let targets = received.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let targets = targets.clone();
                let mut arrival = arrival.clone();
                tokio::spawn(async move {
                    let Some(req) = read_request(&mut socket).await else {
                        return;
                    };
                    if req.target != "/api/versions"
                        && arrival.wait_for(|late| *late).await.is_err()
                    {
                        return;
                    }
                    targets.lock().unwrap().push(req.target);
                    loopback_delay().await;
                    send_reply(&mut socket, answer(502)).await;
                });
            }
        });
        Self {
            origin,
            received,
            late,
        }
    }

    /// Returns how many attempts to connect arrived, by their request for the version.
    fn attempts(&self) -> usize {
        let received = self.received.lock().unwrap();
        let versions = received.iter().filter(|target| *target == "/api/versions");
        versions.count()
    }

    /// Waits until the requests that the app sent before this call arrived, the late ones too.
    ///
    /// The instance accepts connections in order and records a request before the delay of its
    /// answer, so the answer to a request of the test comes after the requests of the app.
    async fn receive_all(&self) {
        self.late.send_replace(true);
        let address = self.origin.strip_prefix("http://").unwrap();
        let mut socket = TcpStream::connect(address).await.unwrap();
        socket
            .write_all(b"GET /last HTTP/1.1\r\n\r\n")
            .await
            .unwrap();
        let mut reply = Vec::new();
        socket.read_to_end(&mut reply).await.unwrap();
        assert!(reply.starts_with(b"HTTP/1.1 502"));
    }
}

/// Waits until an instance that records its requests in `received` has those to `targets`.
///
/// The app shows a phase before the connections of its requests open. A test that moves the clock
/// past `REMOTE_CONNECT_TIMEOUT` at that phase can end them.
async fn wait_for_requests(received: &Mutex<Vec<RecordedReq>>, targets: &[&str]) {
    let missing = || {
        let received = received.lock().unwrap();
        let mut targets = targets.to_vec();
        targets.retain(|target| received.iter().all(|req| req.target != *target));
        targets
    };
    let arrived = async {
        while !missing().is_empty() {
            loopback_delay().await;
        }
    };
    let waited = tokio::time::timeout(EVENT_WAIT, arrived).await;
    assert!(waited.is_ok(), "missing requests {:?}", missing());
}

fn answer(status: u16) -> MockReply {
    MockReply::json(status, json!("No"))
}

/// The seconds after the first failure at which the attempts of a whole series start.
fn whole_series() -> Vec<u64> {
    [1, 3, 7, 15]
        .into_iter()
        .chain((25..=305).step_by(10))
        .collect()
}

/// Catches a launch that stops at a failure of the version check or of the session check that a
/// restart explains, and one that reads the saved token on each attempt.
#[tokio::test(start_paused = true)]
async fn launch_reaches_an_instance_whose_proxy_answers_for_it() {
    for (path, failing) in [
        ("/api/versions", vec![502, 502]),
        ("/api/versions", vec![502, 503, 504]),
        ("/api/auth/session", vec![502, 503, 504]),
    ] {
        let state = default_remote_state("0.14.0", &token(0));
        let delays = [(1, 1), (2, 2), (3, 4)];
        let attempts = &delays[..failing.len()];
        let failures = Mutex::new(failing.into_iter());
        let (origin, _) = spawn_mock_server(move |req| {
            if req.target == path
                && let Some(status) = failures.lock().unwrap().next()
            {
                return answer(status);
            }
            handle_remote_request(&state, req)
        })
        .await;

        let app = ClockedApp::launch(&[&origin]);
        for &(attempt, delay) in attempts {
            app.wait_for_schedule(0, attempt).await;
            app.advance(delay).await;
        }
        let ready = app.wait_for_phase(0, ServerPhase::Ready).await;
        assert_eq!(ready.url, Some(origin));
        assert_eq!(ready.restart_attempt, 0);
        let phases = statuses(&app.sink, 0);
        assert!(!phases.contains(&ServerPhase::Error), "{path}: {phases:?}");
        assert_eq!(app.token_reads(), 1, "{path}");
    }
}

/// Catches a launch that keeps the user waiting on an answer that no restart gives.
#[tokio::test]
async fn launch_shows_at_once_an_error_that_a_restart_cannot_explain() {
    let mut origins = Vec::new();
    for status in [401, 404, 500, 501, 505] {
        let (origin, _) = spawn_mock_server(move |_| answer(status)).await;
        origins.push((origin, format!("HTTP {status}")));
    }
    // The address answers, but the TLS handshake fails, as it does for a bad certificate.
    let (plain, listener) = loopback().await;
    tokio::spawn(async move {
        let mut sockets = Vec::new();
        while let Ok((mut socket, _)) = listener.accept().await {
            drop(socket.read(&mut [0; 4096]).await);
            drop(socket.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await);
            sockets.push(socket);
        }
    });
    origins.push((plain.replace("http:", "https:"), "HTTP request".to_owned()));

    for (origin, expected) in origins {
        let app = reconnect(origin);
        let failed = wait_for_status(&app.sink, 0, |snap| snap.phase == ServerPhase::Error).await;
        app.handle.shutdown_and_wait();
        let error = failed.error.unwrap();
        assert!(error.contains(&expected), "{error}");
        let phases = statuses(&app.sink, 0);
        assert!(!phases.contains(&ServerPhase::Reconnecting), "{phases:?}");
    }
}

/// Catches a launch that stops, or never tries again, when nothing listens on the address yet.
#[tokio::test(start_paused = true)]
async fn launch_reaches_an_instance_that_refused_the_connection() {
    // A closed listener refuses connections. A socket that is bound but doesn't listen refuses them
    // on Linux, but leaves them without an answer on macOS.
    let (origin, listener) = loopback().await;
    let address = listener.local_addr().unwrap();
    // While this connection is open, Linux doesn't give the port to another test.
    let _client = TcpStream::connect(address).await.unwrap();
    let _accepted = listener.accept().await.unwrap();
    drop(listener);
    let app = ClockedApp::launch(&[&origin]);
    app.wait_for_schedule(0, 1).await;

    let state = default_remote_state("0.14.0", &token(0));
    let listener = TcpListener::bind(address).await.unwrap();
    serve_mock(listener, move |req| {
        std::future::ready(handle_remote_request(&state, &req))
    });
    app.advance(1).await;
    app.wait_for_phase(0, ServerPhase::Ready).await;
}

/// Catches a launch that stops, or never tries again, when the instance closes the connection
/// before it answers the request, as one that shuts down does.
#[tokio::test(start_paused = true)]
async fn launch_reaches_an_instance_that_closed_the_connection() {
    let (origin, listener) = loopback().await;
    let app = ClockedApp::launch(&[&origin]);
    let close_each_request = async {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert!(read_request(&mut socket).await.is_some());
        }
    };
    tokio::select! {
        () = close_each_request => {}
        () = app.wait_for_schedule(0, 1) => {}
    }

    let state = default_remote_state("0.14.0", &token(0));
    serve_mock(listener, move |req| {
        std::future::ready(handle_remote_request(&state, &req))
    });
    app.advance(1).await;
    app.wait_for_phase(0, ServerPhase::Ready).await;
}

/// Catches a launch that stops, or never tries again, when the instance takes the request and
/// doesn't answer it.
#[tokio::test(start_paused = true)]
async fn launch_reaches_an_instance_that_did_not_answer_in_time() {
    let state = default_remote_state("0.14.0", &token(0));
    let silent = Arc::new(AtomicBool::new(true));
    let (origin, received) = spawn_async_mock_server({
        let silent = silent.clone();
        move |req| {
            let reply =
                (!silent.load(Ordering::SeqCst)).then(|| handle_remote_request(&state, &req));
            async move {
                match reply {
                    Some(reply) => reply,
                    None => std::future::pending().await,
                }
            }
        }
    })
    .await;
    let app = ClockedApp::launch(&[&origin]);
    wait_for_requests(&received, &CONNECTION_READS).await;
    app.advance(29).await;
    let phases = statuses(&app.sink, 0);
    assert!(!phases.contains(&ServerPhase::Reconnecting), "{phases:?}");
    app.advance(1).await;
    app.wait_for_schedule(0, 1).await;

    silent.store(false, Ordering::SeqCst);
    app.advance(1).await;
    app.wait_for_phase(0, ServerPhase::Ready).await;
}

/// Catches attempts that stop before an upgrade can end, that never end, or that load the server
/// with a request each second, and a **Retry connection** that gets no five minutes of its own.
#[tokio::test(start_paused = true)]
async fn attempts_last_five_minutes_and_retry_starts_over() {
    let (origin, _) = spawn_mock_server(|_| answer(502)).await;
    let app = ClockedApp::launch(&[&origin]);
    assert_eq!(app.attempts_until_error(0).await, whole_series());
    let failed = app.wait_for_phase(0, ServerPhase::Error).await;
    assert!(failed.error.unwrap().contains(&origin));

    let retried = app.sink.len();
    app.commands.send(AppCommand::RetryServer).unwrap();
    assert_eq!(app.attempts_until_error(retried).await, whole_series());
}

/// Catches a retry between two attempts that goes on with the old series and its token, so that it
/// ends early and doesn't use a token that was saved since.
#[tokio::test(start_paused = true)]
async fn a_retry_between_two_attempts_starts_over_and_reads_the_token_again() {
    let (origin, _) = spawn_mock_server(|_| answer(502)).await;
    let app = ClockedApp::launch(&[&origin]);
    app.wait_for_schedule(0, 1).await;
    app.advance(1).await;
    app.wait_for_schedule(0, 2).await;
    assert_eq!(app.token_reads(), 1);

    let retried = app.sink.len();
    app.commands.send(AppCommand::RetryServer).unwrap();
    assert_eq!(app.attempts_until_error(retried).await, whole_series());
    assert_eq!(app.token_reads(), 2);
}

/// Catches an attempt that connects again after the user signed out.
#[tokio::test(start_paused = true)]
async fn sign_out_stops_the_attempts_to_connect_again() {
    let instance = RestartingInstance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    app.wait_for_schedule(0, 1).await;
    assert_eq!(instance.attempts(), 1);
    app.commands
        .send(AppCommand::SignOut {
            revoke_remote: false,
        })
        .unwrap();
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::SignedOut { .. }).then_some(())
        })
        .await;
    let signed_out = app.sink.len();
    app.advance(10).await;
    instance.receive_all().await;
    assert_eq!(statuses(&app.sink, signed_out), []);
    assert_eq!(instance.attempts(), 1);
}

/// Catches an attempt that starts after the user removed the last connection.
#[tokio::test(start_paused = true)]
async fn removing_the_last_connection_stops_the_attempts() {
    let instance = RestartingInstance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    app.wait_for_schedule(0, 1).await;
    assert_eq!(instance.attempts(), 1);
    let scheduled = app.sink.len();
    let id = app.connections[0].clone();
    app.commands
        .send(AppCommand::RemoveConnection { id })
        .unwrap();
    app.wait_for_phase(scheduled, ServerPhase::Idle).await;

    let removed = app.sink.len();
    app.advance(10).await;
    instance.receive_all().await;
    assert_eq!(statuses(&app.sink, removed), []);
    assert_eq!(instance.attempts(), 1);
}

/// Catches a switch between two attempts that sends the token of the first instance to the second,
/// and an attempt to reach the first one after it.
#[tokio::test(start_paused = true)]
async fn another_connection_gets_its_own_token_and_ends_the_attempts() {
    let restarting = RestartingInstance::start().await;
    let state = default_remote_state("0.14.0", &token(1));
    let (other, second) = spawn_mock_server(move |req| handle_remote_request(&state, req)).await;
    let app = ClockedApp::launch(&[&restarting.origin, &other]);
    app.wait_for_schedule(0, 1).await;
    assert_eq!(restarting.attempts(), 1);
    let id = app.connections[1].clone();
    app.commands
        .send(AppCommand::SelectConnection { id })
        .unwrap();
    app.wait_for_phase(0, ServerPhase::Ready).await;
    wait_for_requests(&second, &INITIAL_READS).await;

    let switched = app.sink.len();
    app.advance(10).await;
    restarting.receive_all().await;
    assert_eq!(statuses(&app.sink, switched), []);
    assert_eq!(restarting.attempts(), 1);
    let tokens: std::collections::HashSet<_> = second
        .lock()
        .unwrap()
        .iter()
        .filter_map(|req| req.headers.get("authorization").cloned())
        .collect();
    assert_eq!(tokens, [format!("Bearer {}", token(1))].into());
}

/// Catches an open app that a restart sends back to the boot screen, or that keeps showing what it
/// read before the restart.
#[tokio::test]
async fn an_open_app_stays_open_through_a_restart_and_reads_its_page_again() {
    let state = default_remote_state("0.14.0", "saved");
    let streams = Mutex::new(0);
    let (origin, _) = spawn_mock_server(move |req| {
        let reply = handle_remote_request(&state, req);
        let MockReply::Sse { body, .. } = reply else {
            return reply;
        };
        let mut streams = streams.lock().unwrap();
        *streams += 1;
        match *streams {
            1 => MockReply::Sse {
                body,
                keep_open: false,
            },
            2 => answer(502),
            _ => MockReply::Sse {
                body,
                keep_open: true,
            },
        }
    })
    .await;

    let app = reconnect(origin);
    let mut reset = false;
    app.sink
        .wait_for(0, |event| {
            reset |= matches!(event, BackendEvent::DetailsReset);
            (reset && matches!(event, BackendEvent::OverviewLoaded(_))).then_some(())
        })
        .await;
    let phases = statuses(&app.sink, 0);
    app.handle.shutdown_and_wait();
    let opened = phases.iter().position(|phase| *phase == ServerPhase::Ready);
    let rest = &phases[opened.unwrap()..];
    assert!(
        rest.iter().all(|phase| *phase == ServerPhase::Ready),
        "{phases:?}"
    );
}
