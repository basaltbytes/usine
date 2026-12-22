//! Which server gets the token of a connection when `config.json` changes by hand.

use super::preferences::{App, full_config};
use super::*;

type Requests = Arc<Mutex<Vec<RecordedReq>>>;

/// A server that accepts only `token`, and what it receives.
async fn server(token: &str) -> (String, Requests) {
    let state = default_remote_state("0.14.0", token);
    spawn_mock_server(move |request| handle_remote_request(&state, request)).await
}

fn credentials(requests: &Requests) -> Vec<String> {
    let requests = requests.lock().expect("lock");
    let sent = requests
        .iter()
        .filter_map(|r| r.headers.get("authorization"));
    sent.cloned().collect()
}

/// The saved connections `(id, origin)`, the first one active.
fn config(connections: &[(&str, &str)]) -> String {
    let entries = connections
        .iter()
        .map(|(id, origin)| json!({ "id": id, "name": id, "kind": "remote", "origin": origin }));
    let mut config = full_config();
    config["connections"] = entries.collect();
    config["active_connection_id"] = json!(connections[0].0);
    config.to_string()
}

impl App {
    fn open(tmp: &TempDir, config: &str) -> Self {
        let options = LaunchOptions {
            allow_version_mismatch: true,
            ..LaunchOptions::default()
        };
        Self::launch_with(tmp, config, options)
    }

    /// Waits for the end of the launch, whose last event `readable` could otherwise take for its own.
    async fn started(&self) {
        let loaded = self.sink.wait_for(0, |event| {
            matches!(event, BackendEvent::OperatorConfigLoaded(_)).then_some(())
        });
        loaded.await;
    }

    fn select(&self, id: &str) -> usize {
        let from = self.sink.len();
        self.handle
            .send(AppCommand::SelectConnection { id: id.to_owned() });
        from
    }

    async fn signed_out(&self, from: usize) {
        let signed_out =
            |event: &BackendEvent| matches!(event, BackendEvent::SignedOut { .. }).then_some(());
        self.sink.wait_for(from, signed_out).await;
    }
}

/// Catches the token of one server sent to another one, because the origin of its connection was
/// changed by hand, and a sign-in that is gone when the origin is changed back.
#[tokio::test]
async fn a_connection_with_another_origin_has_no_token() {
    let ((x, _), (y, sent_to_y)) = (server("secret").await, server("other").await);
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("a", &x)]));
    app.browser_sign_in("a", || ()).await;
    app.ready(0).await;

    app.edit(&config(&[("a", &y)]));
    app.readable(true).await;
    app.signed_out(app.select("a")).await;
    assert_eq!(credentials(&sent_to_y), [""; 0]);

    app.edit(&config(&[("a", &x)]));
    app.readable(true).await;
    app.ready(app.select("a")).await;
}

/// Catches a token that an earlier version stored without its server and that the app sends to the
/// server that the file names now, and a connection that such an item keeps signed out.
#[tokio::test]
async fn a_token_without_its_server_is_never_sent() {
    for item in ["secret", r#"{"token":"secret"}"#] {
        let (x, sent_to_x) = server("secret").await;
        let tmp = TempDir::new().expect("temp dir");
        let app = App::open(&tmp, &config(&[("run", "http://127.0.0.1:2"), ("a", &x)]));
        app.started().await;
        app.store_item("a", item);
        app.signed_out(app.select("a")).await;
        assert_eq!(credentials(&sent_to_x), [""; 0]);

        let from = app.sink.len();
        app.browser_sign_in("a", || ()).await;
        app.ready(from).await;
        assert_eq!(app.token("a").as_deref(), Some("secret"));
    }
}

/// Catches a read that writes: a keychain that can be read but not written then signs every
/// connection out until the app quits.
#[tokio::test]
async fn reading_tokens_writes_nothing() {
    let ((x, _), (y, _)) = (server("for x").await, server("for y").await);
    let run = ("run", "http://127.0.0.1:2");
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[run, ("a", &x), ("b", &y)]));
    app.started().await;
    app.store_item("a", "for x");
    app.store_token("b", &y, "for y");
    let written = app.store.writes();

    app.ready(app.select("b")).await;
    app.edit(&config(&[run, ("a", &y), ("b", &y)]));
    app.readable(true).await;
    app.signed_out(app.select("a")).await;
    assert_eq!(app.store.writes(), written);
}

/// Catches a sign-in stored for another server than the one that the browser signed in to, because
/// the file changed before it ended.
#[tokio::test]
async fn a_sign_in_belongs_to_the_server_it_started_with() {
    let ((x, _), (y, sent_to_y)) = (server("secret").await, server("other").await);
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("a", &x)]));
    app.browser_sign_in("a", || app.edit(&config(&[("a", &y)])))
        .await;
    let failed = app.sink.wait_for(0, |event| match event {
        BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Failed { message, .. }) => {
            Some(message.clone())
        }
        BackendEvent::ServerStatusChanged(server) if server.phase == ServerPhase::Ready => {
            Some("signed in".to_owned())
        }
        _ => None,
    });
    let message = failed.await;
    assert!(message.contains("wasn't saved"), "{message}");
    assert_eq!(app.token("a"), None);
    app.signed_out(app.select("a")).await;
    assert_eq!(credentials(&sent_to_y), [""; 0]);

    // The server now has a connection under another ID, and the token goes there.
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("a", &x)]));
    let edited = config(&[("a", &y), ("c", &x)]);
    app.browser_sign_in("a", || app.edit(&edited)).await;
    app.ready(0).await;
    assert_eq!(app.last_running().as_deref(), Some("c"));
    assert_eq!(app.token("c").as_deref(), Some("secret"));
    assert_eq!(app.token("a"), None);
}

/// Catches a connection that takes the server of a removed one, and sends it the token of its own
/// earlier server.
#[tokio::test]
async fn a_connection_pointed_at_the_server_of_a_removed_one_takes_its_token() {
    let ((one, sent_to_one), (two, _)) = (server("first").await, server("second").await);
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("a", &one), ("b", &two)]));
    app.store_token("a", &one, "first");
    app.store_token("b", &two, "second");
    app.ready(app.select("a")).await;

    app.edit(&config(&[("b", &one)]));
    app.readable(true).await;
    app.ready(app.select("b")).await;
    assert!(
        credentials(&sent_to_one)
            .iter()
            .all(|c| c == "Bearer first")
    );
    assert_eq!(app.token("a"), None);
}

/// Catches a saved connection that is signed out by a new ID, a token left under the old one, and
/// tokens that change places when two connections do.
#[tokio::test]
async fn tokens_follow_the_ids_of_connections_that_do_not_run() {
    let [x, y, z] = [11, 12, 13].map(|port| format!("http://127.0.0.1:{port}"));
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("run", &z), ("a", &x), ("b", &y)]));
    app.started().await;
    app.store_token("a", &x, "for x");
    app.store_token("b", &y, "for y");
    let tokens = |ids: [&str; 3]| ids.map(|id| app.token(id));
    let saved = |token: &str| Some(token.to_owned());

    app.edit(&config(&[("run", &z), ("a2", &x), ("b", &y)]));
    app.readable(true).await;
    assert_eq!(
        tokens(["a", "a2", "b"]),
        [None, saved("for x"), saved("for y")]
    );

    app.edit(&config(&[("run", &z), ("a2", &y), ("b", &x)]));
    app.readable(true).await;
    assert_eq!(
        tokens(["a", "a2", "b"]),
        [None, saved("for y"), saved("for x")]
    );

    // A new ID with another origin is another connection.
    app.edit(&config(&[
        ("run", &z),
        ("c", "http://127.0.0.1:14"),
        ("b", &x),
    ]));
    app.readable(true).await;
    assert_eq!(tokens(["a", "c", "b"]), [None, None, saved("for x")]);
}

/// Catches a rejected token that stays in the keychain because its connection got another ID while
/// the server checked it.
#[tokio::test]
async fn a_token_rejected_after_a_new_id_is_deleted() {
    let (asked, answer) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let state = default_remote_state("0.14.0", "good");
    let gates = (asked.clone(), answer.clone());
    let (origin, _requests) = spawn_async_mock_server(move |request| {
        let ((asked, answer), state) = (gates.clone(), state.clone());
        async move {
            if request.target == "/api/auth/session" {
                asked.notify_one();
                answer.notified().await;
            }
            handle_remote_request(&state, &request)
        }
    })
    .await;
    let tmp = TempDir::new().expect("temp dir");
    let idle = ("idle", "http://127.0.0.1:2");
    let app = App::open(&tmp, &config(&[idle, ("a", &origin)]));
    app.started().await;
    app.store_token("a", &origin, "rejected");
    let from = app.select("a");
    let reached = tokio::time::timeout(EVENT_WAIT, asked.notified()).await;
    reached.expect("the app checks its token");

    app.edit(&config(&[("a2", &origin), idle]));
    app.readable(true).await;
    answer.notify_one();
    app.signed_out(from).await;
    assert_eq!(app.last_running().as_deref(), Some("a2"));
    assert_eq!([app.token("a"), app.token("a2")], [None, None]);
}

/// Catches a session that is linked to one connection while its token goes to another: signing out
/// then deletes the token of the wrong one.
#[tokio::test]
async fn a_session_follows_its_token_to_the_new_id() {
    let (x, _) = server("mine").await;
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(
        &tmp,
        &config(&[("run", "http://127.0.0.1:2"), ("a", &x), ("c", &x)]),
    );
    app.started().await;
    app.store_token("a", &x, "mine");
    app.store_token("c", &x, "other");
    app.ready(app.select("a")).await;

    app.edit(&config(&[("c", &x), ("a2", &x)]));
    app.readable(true).await;
    assert_eq!(app.last_running().as_deref(), Some("a2"));
    let from = app.sink.len();
    app.handle.send(AppCommand::SignOut {
        revoke_remote: false,
    });
    app.signed_out(from).await;
    assert_eq!(app.token("a2"), None);
    assert_eq!(app.token("c").as_deref(), Some("other"));
}

/// Catches a sign-in that reports a failure, and still makes the next launch open its connection.
#[tokio::test]
async fn a_sign_in_that_cannot_be_stored_leaves_the_file_as_it_was() {
    let (x, _) = server("secret").await;
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("run", "http://127.0.0.1:2"), ("a", &x)]));
    app.started().await;
    app.store.refuse("connection:a");
    app.browser_sign_in("a", || ()).await;
    let failed = app.sink.wait_for(0, |event| {
        matches!(
            event,
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Failed { .. })
        )
        .then_some(())
    });
    failed.await;
    let file = app.quit();
    assert_eq!(file["active_connection_id"], "run");
    assert_eq!(file["connections"][1].get("device_token_name"), None);
}

/// Catches a sign-in that is lost without a message, because two connections change places and the
/// keychain takes only the first token.
#[tokio::test]
async fn a_token_that_cannot_be_moved_is_reported() {
    let [x, y, z] = [11, 12, 13].map(|port| format!("http://127.0.0.1:{port}"));
    let tmp = TempDir::new().expect("temp dir");
    let app = App::open(&tmp, &config(&[("run", &z), ("a", &x), ("b", &y)]));
    app.started().await;
    app.store_token("a", &x, "for x");
    app.store_token("b", &y, "for y");
    app.store.refuse("connection:a");
    let from = app.sink.len();
    app.edit(&config(&[("run", &z), ("a", &y), ("b", &x)]));
    app.readable(true).await;
    let error = app.sink.wait_for(from, |event| match event {
        BackendEvent::ActionFinished { error, .. } => error.clone(),
        _ => None,
    });
    assert!(error.await.contains("Sign in again"));
    assert_eq!(app.token("b").as_deref(), Some("for x"));
}
