use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

use super::*;
use crate::api::client::tests::{MockResponse, read_http_request, spawn_mock_http};
use crate::plugins::{
    GivenBody, GivenRequest, HttpError, HttpErrorCode, PluginRequest, PluginResponse,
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
