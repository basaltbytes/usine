//! Real-time Server-Sent Events (SSE) parser and reconnecting change stream for `GET /api/changes`.

use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::watch;
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::types::ChangeNotice;

const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
const MAX_BACKOFF: Duration = Duration::from_secs(5);
const READ_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
/// Hard cap on buffered unread line bytes to guard against malformed streams without newlines.
const MAX_SSE_BUFFER_BYTES: usize = 4 * 1024 * 1024;

/// A single decoded SSE event emitted at a blank-line boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SseEvent {
    pub id: Option<String>,
    pub event: Option<String>,
    pub data: String,
}

/// Frames surfaced by [`SseParser`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SseFrame {
    Event(SseEvent),
    Comment(String),
}

/// Configuration for the reconnecting SSE change stream (`GET /api/changes`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SseConfig {
    /// Optional `x-usine-api-version` header override. When `None`, the client's configured
    /// `client_version` is used.
    pub client_version: Option<String>,
}

/// Lifecycle, notice, and terminal error events emitted by [`run_change_stream_with_events`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChangeStreamEvent {
    Connected(bool),
    Notice(ChangeNotice),
    Unauthorized {
        message: String,
    },
    VersionMismatch {
        server: String,
        client: String,
        message: String,
    },
}

/// Incremental UTF-8 SSE parser safe across arbitrary TCP chunk boundaries.
#[derive(Default)]
pub struct SseParser {
    buffer: Vec<u8>,
    event_name: Option<String>,
    last_id: Option<String>,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds raw response bytes and returns every complete SSE frame parsed so far.
    pub fn push_chunk(&mut self, chunk: &[u8]) -> Vec<SseFrame> {
        if self.buffer.len().saturating_add(chunk.len()) > MAX_SSE_BUFFER_BYTES {
            warn!(
                buffered_bytes = self.buffer.len(),
                incoming_bytes = chunk.len(),
                "SSE line buffer exceeded limit; discarding incomplete frame"
            );
            self.buffer.clear();
            self.data_lines.clear();
            self.event_name = None;
            return Vec::new();
        }
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();

        while let Some(newline_pos) = self.buffer.iter().position(|&b| b == b'\n') {
            let mut line_bytes: Vec<u8> = self.buffer.drain(..=newline_pos).collect();
            // Pop '\n' and optional preceding '\r'.
            line_bytes.pop();
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8_lossy(&line_bytes);
            if let Some(frame) = self.process_line(&line) {
                frames.push(frame);
            }
        }

        frames
    }

    fn process_line(&mut self, line: &str) -> Option<SseFrame> {
        if line.is_empty() {
            if self.data_lines.is_empty() {
                self.event_name = None;
                return None;
            }
            let data = self.data_lines.join("\n");
            self.data_lines.clear();
            let event = self.event_name.take();
            return Some(SseFrame::Event(SseEvent {
                id: self.last_id.clone(),
                event,
                data,
            }));
        }

        if let Some(comment) = line.strip_prefix(':') {
            return Some(SseFrame::Comment(
                comment.strip_prefix(' ').unwrap_or(comment).to_owned(),
            ));
        }

        let (field, raw_value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };

        match field {
            "id" => {
                if !raw_value.contains('\0') {
                    self.last_id = Some(raw_value.to_owned());
                }
            }
            "event" => {
                self.event_name = Some(raw_value.to_owned());
            }
            "data" => {
                self.data_lines.push(raw_value.to_owned());
            }
            _ => {}
        }

        None
    }
}

/// Decodes a `change` SSE event into a [`ChangeNotice`].
pub fn decode_change_notice(event: &SseEvent) -> Result<Option<ChangeNotice>, serde_json::Error> {
    match event.event.as_deref() {
        None | Some("change") => serde_json::from_str::<ChangeNotice>(&event.data).map(Some),
        Some(_) => Ok(None),
    }
}

fn next_backoff(current: Duration) -> Duration {
    current.saturating_mul(2).min(MAX_BACKOFF)
}

/// Runs the reconnecting SSE change stream until `shutdown` transitions to `true` or the server
/// returns a terminal `401` (unauthorized) or `426` (`api.version_mismatch`).
pub async fn run_change_stream<F, S>(
    client: Arc<UsineClient>,
    shutdown: watch::Receiver<bool>,
    mut on_notice: F,
    mut on_connection: S,
) where
    F: FnMut(ChangeNotice) + Send,
    S: FnMut(bool) + Send,
{
    run_change_stream_with_events(
        client,
        SseConfig::default(),
        shutdown,
        move |event| match event {
            ChangeStreamEvent::Connected(connected) => on_connection(connected),
            ChangeStreamEvent::Notice(notice) => on_notice(notice),
            ChangeStreamEvent::Unauthorized { .. } | ChangeStreamEvent::VersionMismatch { .. } => {}
        },
    )
    .await;
}

/// Runs the reconnecting SSE change stream and reports notices, connection toggles, and terminal
/// `401 Unauthorized` / `426 api.version_mismatch` outcomes via `on_event`.
pub async fn run_change_stream_with_events<F>(
    client: Arc<UsineClient>,
    config: SseConfig,
    mut shutdown: watch::Receiver<bool>,
    mut on_event: F,
) where
    F: FnMut(ChangeStreamEvent) + Send,
{
    let mut last_event_id: Option<String> = None;
    let mut backoff = INITIAL_BACKOFF;
    let mut is_connected = false;

    let set_connected = |connected: bool, current: &mut bool, cb: &mut F| {
        if *current != connected {
            *current = connected;
            cb(ChangeStreamEvent::Connected(connected));
        }
    };

    loop {
        if *shutdown.borrow() {
            set_connected(false, &mut is_connected, &mut on_event);
            debug!("SSE change stream stopping on shutdown");
            return;
        }

        let version_override = config.client_version.as_deref();
        let had_local_member = client.is_local_admin_mode() && client.member_login().is_some();
        let connect_fut =
            client.open_changes_stream_with_version(last_event_id.as_deref(), version_override);
        let response = tokio::select! {
            res = connect_fut => res,
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    set_connected(false, &mut is_connected, &mut on_event);
                    return;
                }
                continue;
            }
        };

        let response = match response {
            Err(ApiError::Http { status: 401, .. }) if had_local_member => {
                debug!(
                    "SSE /api/changes returned 401 for upgraded local member; refreshing session"
                );
                client.clear_member_session();
                if let Err(err) = client.upgrade_to_member_session().await {
                    debug!(
                        error = %err,
                        "Re-upgrading local member session for SSE failed; retrying with admin token"
                    );
                }
                let retry_fut = client
                    .open_changes_stream_with_version(last_event_id.as_deref(), version_override);
                tokio::select! {
                    res = retry_fut => res,
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            set_connected(false, &mut is_connected, &mut on_event);
                            return;
                        }
                        continue;
                    }
                }
            }
            other => other,
        };

        match response {
            Ok(resp) => {
                info!(
                    resume = last_event_id.as_deref().unwrap_or("initial"),
                    "Connected to SSE /api/changes"
                );
                set_connected(true, &mut is_connected, &mut on_event);
                backoff = INITIAL_BACKOFF;

                let mut parser = SseParser::new();
                let mut stream = resp.bytes_stream();

                loop {
                    let next_chunk = tokio::select! {
                        item = tokio::time::timeout(READ_IDLE_TIMEOUT, stream.next()) => item,
                        changed = shutdown.changed() => {
                            if changed.is_err() || *shutdown.borrow() {
                                set_connected(false, &mut is_connected, &mut on_event);
                                debug!("SSE change stream closed cleanly on shutdown");
                                return;
                            }
                            continue;
                        }
                    };

                    match next_chunk {
                        Ok(Some(Ok(bytes))) => {
                            for frame in parser.push_chunk(&bytes) {
                                match frame {
                                    SseFrame::Comment(comment) => {
                                        debug!(comment = %comment, "SSE heartbeat/comment");
                                    }
                                    SseFrame::Event(event) => {
                                        if let Some(id) = &event.id {
                                            last_event_id = Some(id.clone());
                                        }
                                        match decode_change_notice(&event) {
                                            Ok(Some(notice)) => {
                                                if last_event_id.is_none() {
                                                    last_event_id =
                                                        Some(notice.revision.to_string());
                                                }
                                                on_event(ChangeStreamEvent::Notice(notice));
                                            }
                                            Ok(None) => {
                                                debug!(event = ?event.event, "Ignoring non-change SSE event");
                                            }
                                            Err(err) => {
                                                warn!(error = %err, "Failed to decode SSE ChangeNotice");
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Ok(Some(Err(err))) => {
                            warn!(error = %err, "SSE stream chunk read error; reconnecting");
                            break;
                        }
                        Ok(None) => {
                            info!("SSE stream ended by server; reconnecting");
                            break;
                        }
                        Err(_) => {
                            warn!(
                                timeout_secs = READ_IDLE_TIMEOUT.as_secs(),
                                "SSE stream read timed out without heartbeat; reconnecting"
                            );
                            break;
                        }
                    }
                }

                set_connected(false, &mut is_connected, &mut on_event);
            }
            Err(ApiError::Http {
                status: 401,
                message,
                ..
            }) => {
                set_connected(false, &mut is_connected, &mut on_event);
                warn!(message = %message, "SSE /api/changes returned 401; stopping reconnects");
                on_event(ChangeStreamEvent::Unauthorized { message });
                return;
            }
            Err(ApiError::VersionMismatch {
                server,
                client: client_ver,
                message,
            }) => {
                set_connected(false, &mut is_connected, &mut on_event);
                warn!(
                    server = %server,
                    client = %client_ver,
                    "SSE /api/changes returned 426 version mismatch; stopping reconnects"
                );
                on_event(ChangeStreamEvent::VersionMismatch {
                    server,
                    client: client_ver,
                    message,
                });
                return;
            }
            Err(err) => {
                set_connected(false, &mut is_connected, &mut on_event);
                warn!(
                    error = %err,
                    retry_ms = backoff.as_millis() as u64,
                    "Failed to connect to SSE /api/changes; backing off"
                );
            }
        }

        if *shutdown.borrow() {
            return;
        }

        tokio::select! {
            () = tokio::time::sleep(backoff) => {
                backoff = next_backoff(backoff);
            }
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
            }
        }
    }
}

/// Connects to `GET /api/changes` and awaits the first decoded [`ChangeNotice`] within `timeout`.
pub async fn wait_for_initial_change_notice(
    client: &UsineClient,
    timeout: Duration,
) -> Result<ChangeNotice, ApiError> {
    tokio::time::timeout(timeout, async {
        let resp = client.open_changes_stream(None).await?;
        let mut parser = SseParser::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk?;
            for frame in parser.push_chunk(&bytes) {
                if let SseFrame::Event(event) = frame
                    && let Some(notice) = decode_change_notice(&event)?
                {
                    return Ok(notice);
                }
            }
        }
        Err(ApiError::Protocol(
            "SSE /api/changes ended before delivering initial notice".to_owned(),
        ))
    })
    .await
    .map_err(|_| ApiError::Protocol("timed out waiting for initial SSE frame".to_owned()))?
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::Mutex;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    #[test]
    fn parses_split_chunks_crlf_comments_and_change_notice() {
        let mut parser = SseParser::new();
        let payload = concat!(
            ": heartbeat\r\n\r\n",
            "id: 42\r\n",
            "event: change\r\n",
            "data: {\"revision\":42,\"reset\":false,",
            "\"changes\":[{\"kind\":\"run\",\"id\":\"run-9\"}]}\r\n\r\n",
            "id: 43\n",
            "data: {\"revision\":43,\n",
            "data: \"reset\":true,\"changes\":[]}\n\n"
        );

        // Feed byte-by-byte to stress chunk boundary buffering (including CRLF & UTF-8 splits).
        let mut frames = Vec::new();
        for b in payload.as_bytes().chunks(3) {
            frames.extend(parser.push_chunk(b));
        }

        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0], SseFrame::Comment("heartbeat".to_owned()));

        let SseFrame::Event(ev1) = &frames[1] else {
            panic!("expected event 1");
        };
        assert_eq!(ev1.id.as_deref(), Some("42"));
        assert_eq!(ev1.event.as_deref(), Some("change"));
        let n1 = decode_change_notice(ev1).expect("decode").expect("notice");
        assert_eq!(n1.revision, 42);
        assert!(!n1.reset);
        assert_eq!(n1.changes.len(), 1);
        assert_eq!(n1.changes[0].kind, "run");
        assert_eq!(n1.changes[0].id, "run-9");

        let SseFrame::Event(ev2) = &frames[2] else {
            panic!("expected event 2");
        };
        let n2 = decode_change_notice(ev2).expect("decode").expect("notice");
        assert_eq!(n2.revision, 43);
        assert!(n2.reset);
    }

    #[test]
    fn backoff_doubles_and_caps_at_five_seconds() {
        let b1 = INITIAL_BACKOFF;
        let b2 = next_backoff(b1);
        let b3 = next_backoff(b2);
        let b4 = next_backoff(b3);
        let b5 = next_backoff(b4);
        assert_eq!(b1, Duration::from_millis(500));
        assert_eq!(b2, Duration::from_secs(1));
        assert_eq!(b3, Duration::from_secs(2));
        assert_eq!(b4, Duration::from_secs(4));
        assert_eq!(b5, Duration::from_secs(5));
    }

    #[tokio::test]
    async fn reconnects_with_last_event_id_and_stops_on_shutdown() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let seen_last_ids: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen_last_ids);

        tokio::spawn(async move {
            for attempt in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]);
                let last_id = head.lines().find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("last-event-id")
                        .then(|| v.trim().to_owned())
                });
                seen_clone.lock().expect("lock").push(last_id);

                let frame = if attempt == 0 {
                    "id: 100\nevent: change\ndata: {\"revision\":100,\"reset\":true,\"changes\":[]}\n\n: heartbeat\n\n"
                } else {
                    "id: 101\nevent: change\ndata: {\"revision\":101,\"reset\":false,\"changes\":[{\"kind\":\"attention\",\"id\":\"a1\"}]}\n\n"
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{frame}"
                );
                if socket.write_all(resp.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let client =
            Arc::new(UsineClient::new(format!("http://127.0.0.1:{port}"), "tok").expect("client"));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let notices: Arc<Mutex<Vec<ChangeNotice>>> = Arc::new(Mutex::new(Vec::new()));
        let notices_clone = Arc::clone(&notices);
        let states: Arc<Mutex<Vec<bool>>> = Arc::new(Mutex::new(Vec::new()));
        let states_clone = Arc::clone(&states);
        let tx_for_cb = shutdown_tx.clone();

        let task = tokio::spawn(run_change_stream(
            client,
            shutdown_rx,
            move |notice| {
                let mut guard = notices_clone.lock().expect("lock");
                guard.push(notice);
                if guard.len() >= 2 && tx_for_cb.send(true).is_err() {
                    debug!("Shutdown receiver already dropped");
                }
            },
            move |connected| {
                states_clone.lock().expect("lock").push(connected);
            },
        ));

        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("stream finishes cleanly")
            .expect("task join");

        let received = notices.lock().expect("lock").clone();
        assert_eq!(received.len(), 2);
        assert_eq!(received[0].revision, 100);
        assert_eq!(received[1].revision, 101);

        let headers = seen_last_ids.lock().expect("lock").clone();
        assert_eq!(headers, vec![None, Some("100".to_owned())]);

        let conn_states = states.lock().expect("lock").clone();
        assert!(conn_states.contains(&true));
        assert_eq!(conn_states.last(), Some(&false));
    }

    #[tokio::test]
    async fn stops_reconnecting_on_401_and_sends_version_header() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let seen_versions: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen_versions);

        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]);
                let ver = head.lines().find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("x-usine-api-version")
                        .then(|| v.trim().to_owned())
                });
                seen_clone.lock().expect("lock").push(ver);
                let body = r#"{"code":"auth.unauthenticated","data":{},"message":"Token revoked"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                if socket.write_all(resp.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let client = Arc::new(
            UsineClient::new_remote(format!("http://127.0.0.1:{port}"), "revoked-tok")
                .expect("client")
                .with_client_version(Some("0.14.0".to_owned())),
        );
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let events: Arc<Mutex<Vec<ChangeStreamEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);

        let task = tokio::spawn(run_change_stream_with_events(
            client,
            SseConfig::default(),
            shutdown_rx,
            move |ev| {
                events_clone.lock().expect("lock").push(ev);
            },
        ));

        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("stream exits immediately on 401")
            .expect("task join");

        let versions = seen_versions.lock().expect("lock").clone();
        assert_eq!(versions, vec![Some("0.14.0".to_owned())]);

        let recorded = events.lock().expect("lock").clone();
        assert_eq!(
            recorded,
            vec![ChangeStreamEvent::Unauthorized {
                message: "Token revoked".to_owned(),
            }]
        );
    }

    #[tokio::test]
    async fn stops_reconnecting_on_426_version_mismatch_with_config_override() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let seen_versions: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen_versions);

        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]);
                let ver = head.lines().find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("x-usine-api-version")
                        .then(|| v.trim().to_owned())
                });
                seen_clone.lock().expect("lock").push(ver);
                let body = r#"{"code":"api.version_mismatch","data":{"server":"0.15.0","client":"0.14.0"},"message":"Version mismatch"}"#;
                let resp = format!(
                    "HTTP/1.1 426 Upgrade Required\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                if socket.write_all(resp.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let client = Arc::new(
            UsineClient::new_remote(format!("http://127.0.0.1:{port}"), "tok").expect("client"),
        );
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let events: Arc<Mutex<Vec<ChangeStreamEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);

        let task = tokio::spawn(run_change_stream_with_events(
            client,
            SseConfig {
                client_version: Some("0.14.0".to_owned()),
            },
            shutdown_rx,
            move |ev| {
                events_clone.lock().expect("lock").push(ev);
            },
        ));

        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("stream exits immediately on 426")
            .expect("task join");

        let versions = seen_versions.lock().expect("lock").clone();
        assert_eq!(versions, vec![Some("0.14.0".to_owned())]);

        let recorded = events.lock().expect("lock").clone();
        assert_eq!(
            recorded,
            vec![ChangeStreamEvent::VersionMismatch {
                server: "0.15.0".to_owned(),
                client: "0.14.0".to_owned(),
                message: "Version mismatch".to_owned(),
            }]
        );
    }
}
