use std::io::Write;

use super::*;

/// Keeps every connection open, and reports each request with the number of its connection.
/// `reply` returns extra header lines, each with its CRLF, and the body.
/// A connection ends when its client closes it or the test drops the receiver.
pub(crate) async fn serve(
    reply: impl Fn(&RecordedRequest) -> (&'static str, Vec<u8>) + Send + Sync + 'static,
) -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<(usize, RecordedRequest)>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let reply = Arc::new(reply);
    tokio::spawn(async move {
        let mut connections = 0;
        while let Ok((mut socket, _)) = listener.accept().await {
            connections += 1;
            let tx = tx.clone();
            let reply = Arc::clone(&reply);
            tokio::spawn(async move {
                while let Some(request) = read_http_request(&mut socket).await {
                    let (encoding, body) = reply(&request);
                    if tx.send((connections, request)).is_err() {
                        return;
                    }
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{encoding}\r\n",
                        body.len()
                    );
                    if socket.write_all(head.as_bytes()).await.is_err()
                        || socket.write_all(&body).await.is_err()
                    {
                        return;
                    }
                }
            });
        }
    });
    (origin, rx)
}

#[tokio::test]
async fn json_reads_advertise_and_decode_brotli_and_gzip() {
    for encoding in ["", "br", "gzip"] {
        let (origin, mut requests) = serve(move |_| {
            let json = br#""0.14.0""#;
            match encoding {
                "br" => {
                    let mut encoder = brotli::CompressorWriter::new(Vec::new(), 4096, 4, 22);
                    encoder.write_all(json).unwrap();
                    ("Content-Encoding: br\r\n", encoder.into_inner())
                }
                "gzip" => {
                    let mut encoder =
                        flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                    encoder.write_all(json).unwrap();
                    ("Content-Encoding: gzip\r\n", encoder.finish().unwrap())
                }
                _ => ("", json.to_vec()),
            }
        })
        .await;
        let version = UsineClient::new_public(origin)
            .unwrap()
            .version()
            .await
            .unwrap();
        assert_eq!(version, "0.14.0");
        let (_, request) = requests.recv().await.unwrap();
        let encodings: Vec<_> = request.headers["accept-encoding"]
            .split(',')
            .map(str::trim)
            .collect();
        assert!(encodings.contains(&"br") && encodings.contains(&"gzip"));
    }
}

#[tokio::test]
async fn switching_origins_discards_the_previous_connection_pool() {
    let reply = |_: &RecordedRequest| ("", br#"{"ok":true}"#.to_vec());
    let (a, mut requests_a) = serve(reply).await;
    let (b, mut requests_b) = serve(reply).await;
    let mut pool = RemotePool::default();

    for origin in [&a, &b, &a] {
        pool.public_client(origin).unwrap().ready().await.unwrap();
    }

    assert_eq!(requests_a.recv().await.unwrap().0, 1);
    assert_eq!(requests_b.recv().await.unwrap().0, 1);
    assert_eq!(requests_a.recv().await.unwrap().0, 2);
}

#[tokio::test]
async fn session_reuses_public_connection_without_sharing_credentials() {
    let (origin, mut requests) = serve(|_| ("", br#"{"ok":true,"member":null}"#.to_vec())).await;
    let mut pool = RemotePool::default();
    let public = pool.public_client(&origin).unwrap();
    public.ready().await.unwrap();
    let device = pool
        .public_client(&origin)
        .unwrap()
        .with_device_token("device")
        .unwrap();
    device.verify_session().await.unwrap();
    public.ready().await.unwrap();

    for expected in [None, Some("Bearer device"), None] {
        let (connection, request) = requests.recv().await.unwrap();
        assert_eq!(connection, 1);
        assert_eq!(
            request.headers.get("authorization").map(String::as_str),
            expected
        );
    }
}

/// Catches live updates that wait without end on a server that went away after it took the request.
#[tokio::test]
async fn opening_the_change_stream_ends_when_no_answer_comes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let client = UsineClient::new(&origin, "token").unwrap();
    let opening = tokio::spawn(async move { client.open_changes_stream(None).await });
    let (mut socket, _) = listener.accept().await.unwrap();
    read_http_request(&mut socket).await.unwrap();

    tokio::time::pause();
    let opened = tokio::time::timeout(Duration::from_secs(60), opening).await;
    assert!(opened.expect("no answer in a minute").unwrap().is_err());
}

/// Catches an upgrade request that ends at the limit of the other requests, while the server still
/// checks the release.
#[tokio::test]
async fn an_upgrade_request_waits_for_an_answer_after_40_seconds() {
    #[derive(Debug)]
    enum Request {
        Check,
        Start,
        StartFromGate,
    }
    for request in [Request::Check, Request::Start, Request::StartFromGate] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = UsineClient::new(&origin, "token").unwrap();
        let name = format!("{request:?}");
        let answered = tokio::spawn(async move {
            let now = crate::api::types::UpgradeRequest {
                timing: "now".to_owned(),
                version: None,
            };
            match request {
                Request::Check => client.check_upgrade().await.map(drop),
                Request::Start => client.start_upgrade(&now).await.map(drop),
                Request::StartFromGate => client.upgrade_to_available().await,
            }
        });
        let (mut socket, _) = listener.accept().await.unwrap();
        read_http_request(&mut socket).await.unwrap();

        tokio::time::pause();
        tokio::time::sleep(Duration::from_secs(40)).await;
        // The answer goes through the network, which a paused clock doesn't wait for.
        tokio::time::resume();
        let body = json!({
            "ok": true, "running": "1.0", "channel": "latest", "mode": "manual",
            "supported": true, "phase": "idle",
        })
        .to_string();
        let answer = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        // The write fails if the client gave up, which the result of the request shows.
        let _ = socket.write_all(answer.as_bytes()).await.ok();
        let result = answered.await.unwrap();
        assert!(result.is_ok(), "{name}: {result:?}");
    }
}
