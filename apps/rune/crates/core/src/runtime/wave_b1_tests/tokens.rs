//! Which server gets the token of a connection when `config.json` changes by hand.

use super::hand_edits::running;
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

/// Catches the same with a token that an earlier version stored without its server, whether or not
/// this version used it before the edit.
#[tokio::test]
async fn a_token_of_an_earlier_version_stays_with_its_server() {
    for used in [true, false] {
        let ((x, _), (y, sent_to_y)) = (server("secret").await, server("other").await);
        let tmp = TempDir::new().expect("temp dir");
        let app = App::open(&tmp, &config(&[("b", "http://127.0.0.1:2"), ("a", &x)]));
        app.sink.wait_for(0, running).await;
        app.store_token("a", "secret");
        if used {
            app.ready(app.select("a")).await;
        }

        app.edit(&config(&[("a", &y)]));
        app.readable(true).await;
        app.signed_out(app.select("a")).await;
        assert_eq!(credentials(&sent_to_y), [""; 0], "used: {used}");
    }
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
    app.store_token("a", "first");
    app.store_token("b", "second");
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
    app.sink.wait_for(0, running).await;
    app.store_token("a", "for x");
    app.store_token("b", "for y");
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
    app.sink.wait_for(0, running).await;
    app.store_token("a", "rejected");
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
