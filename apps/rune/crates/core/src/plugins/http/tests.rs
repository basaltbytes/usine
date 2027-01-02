use std::collections::BTreeMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

use reqwest::{Certificate, Proxy};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tracing::instrument::WithSubscriber;

use super::*;
use crate::api::client::tests::{
    MockResponse, RecordedRequest, read_http_request, spawn_mock_http,
};
use crate::commands::{AppCommand, BackendEvent};
use crate::plugins::contract;

type Recorded = Arc<Mutex<Vec<RecordedRequest>>>;

fn get(url: &str) -> GivenRequest {
    GivenRequest {
        url: Some(url.to_owned()),
        method: Some("GET".to_owned()),
        headers: Some(Vec::new()),
        body: GivenBody::Nothing,
    }
}

fn post(url: &str, body: &str) -> GivenRequest {
    GivenRequest {
        method: Some("post".to_owned()),
        headers: with_headers(&[("Content-Type", "text/plain"), ("X-Build", "12")]),
        body: GivenBody::Text(body.to_owned()),
        ..get(url)
    }
}

fn with_headers(headers: &[(&str, &str)]) -> Option<Vec<(String, Option<String>)>> {
    let headers = headers.iter();
    let owned = headers.map(|(name, value)| ((*name).to_owned(), Some((*value).to_owned())));
    Some(owned.collect())
}

fn clients() -> PluginHttp {
    PluginHttp::from_base(Client::builder).expect("the clients")
}

/// Sends `given` as the runtime does, with the instances at `instances`.
async fn fetch_beside(
    given: GivenRequest,
    instances: &[&str],
) -> Result<PluginResponse, HttpError> {
    fetch_with(&clients(), given, instances).await
}

async fn fetch_with(
    http: &PluginHttp,
    given: GivenRequest,
    instances: &[&str],
) -> Result<PluginResponse, HttpError> {
    let instances: Vec<Url> = instances
        .iter()
        .map(|url| url.parse().expect("an address"))
        .collect();
    let (wanted, request) = (Arc::new(()), PluginRequest::new(given)?);
    http.fetch(
        "user",
        request,
        &Arc::downgrade(&wanted),
        &instances,
        TIME_LIMIT,
    )
    .await
}

async fn fetch(given: GivenRequest) -> Result<PluginResponse, HttpError> {
    fetch_beside(given, &[]).await
}

fn refusal<T: fmt::Debug>(result: Result<T, HttpError>) -> (HttpErrorCode, String) {
    let error = result.expect_err("an error");
    (error.code, error.message)
}

fn redirect(status: u16, to: &str) -> MockResponse {
    let mut response = MockResponse::json(status, &json!("moved"));
    response
        .headers
        .push(("Location".to_owned(), to.to_owned()));
    response
}

fn requests(recorded: &Recorded) -> Vec<RecordedRequest> {
    recorded.lock().expect("the requests").clone()
}

fn port_of(origin: &str) -> &str {
    origin.rsplit_once(':').expect("a port").1
}

/// Answers every request with `bytes`, and then closes the connection unless it `stays`.
async fn spawn_raw(bytes: Vec<u8>, stays: bool) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("address").port();
    tokio::spawn(async move {
        let mut open = Vec::new();
        while let Ok((mut socket, _)) = listener.accept().await {
            if read_http_request(&mut socket).await.is_none() {
                continue;
            }
            // The app stops reading at its limit, and the rest then has nowhere to go.
            socket.write_all(&bytes).await.ok();
            if stays {
                open.push(socket);
            }
        }
    });
    format!("http://127.0.0.1:{port}")
}

/// Catches a code that the types offer and the app never gives, or the reverse.
#[test]
fn every_code_is_one_of_the_contract() {
    let codes = [
        HttpErrorCode::NotAllowed,
        HttpErrorCode::InvalidRequest,
        HttpErrorCode::HeaderNotAllowed,
        HttpErrorCode::RequestTooLarge,
        HttpErrorCode::TooManyRequests,
        HttpErrorCode::NotSecure,
        HttpErrorCode::InstanceNotAllowed,
        HttpErrorCode::TooManyRedirects,
        HttpErrorCode::Timeout,
        HttpErrorCode::ResponseTooLarge,
        HttpErrorCode::ConnectionFailed,
    ];
    let names = codes.map(|code| format!("    | \"{}\"", code.name()));
    let declared = format!("type HttpErrorCode =\n{};", names.join("\n"));
    // Git checks the file out with `\r\n` on Windows.
    let types = contract::TYPES.replace("\r\n", "\n");
    assert!(types.contains(&declared), "{declared}");
}

/// Catches a request that leaves the computer without encryption.
#[tokio::test]
async fn http_works_only_for_this_computer() {
    let (origin, _) = spawn_mock_http(|_| MockResponse::json(404, &json!({ "a": 1 }))).await;
    for host in ["127.0.0.1", "localhost"] {
        let url = format!("http://{host}:{}/status", port_of(&origin));
        let response = fetch(get(&url)).await.expect("a response");
        assert_eq!(
            (response.status, response.text.as_str()),
            (404, r#"{"a":1}"#)
        );
        assert_eq!(response.headers["content-type"], "application/json");
    }
    for (url, host) in [
        ("http://ci.example.com/a", "ci.example.com"),
        (
            "http://localhost.example.com:81/a",
            "localhost.example.com:81",
        ),
        ("http://127.0.0.2/a", "127.0.0.2"),
    ] {
        let words = format!("http isn't allowed for {host}. Use https.");
        assert_eq!(
            refusal(fetch(get(url)).await),
            (HttpErrorCode::NotSecure, words)
        );
    }
}

/// Catches a request to another computer that leaves without the proxy, and one to this computer
/// that the proxy gets.
#[tokio::test]
async fn only_requests_to_other_computers_use_the_proxy() {
    let (proxy, asked) = spawn_mock_http(|_| MockResponse::json(502, &json!("down"))).await;
    let (local, reached) = spawn_mock_http(|_| MockResponse::no_content()).await;
    let proxy = Proxy::all(&proxy).expect("a proxy");
    let base = || Client::builder().proxy(proxy.clone());
    let http = PluginHttp::from_base(base).expect("the clients");

    let response = fetch_with(&http, get(&local), &[]).await;
    assert_eq!(response.expect("a response").status, 204);
    assert_eq!(requests(&reached).len(), 1);
    assert!(requests(&asked).is_empty());

    let failed = fetch_with(&http, get("https://ci.example.com/private"), &[]).await;
    assert_eq!(refusal(failed).0, HttpErrorCode::ConnectionFailed);
    let asked = requests(&asked).into_iter();
    let asked: Vec<_> = asked.map(|sent| (sent.method, sent.target)).collect();
    let tunnel = ("CONNECT".to_owned(), "ci.example.com:443".to_owned());
    assert_eq!(asked, [tunnel]);
}

/// The certificate of `localhost`, which signs itself, and its key.
const LOCALHOST: &[u8] = include_bytes!("tests/localhost.pem");

/// Answers `http` and `https` on one port, and records the scheme and the request. The path
/// `/to/<origin>` leads to `/end` of this origin with the same port.
async fn spawn_both() -> (u16, Arc<Mutex<Vec<(&'static str, RecordedRequest)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("address").port();
    let certificate = CertificateDer::from_pem_slice(LOCALHOST).expect("a certificate");
    let key = PrivateKeyDer::from_pem_slice(LOCALHOST).expect("a key");
    let config = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], key);
    let acceptor = TlsAcceptor::from(Arc::new(config.expect("the certificate")));
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let records = Arc::clone(&recorded);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut first = [0];
            // A handshake of TLS starts with this byte, and no method does.
            let is_secure = socket.peek(&mut first).await.is_ok() && first == [0x16];
            let (scheme, request) = if is_secure {
                let Ok(mut socket) = acceptor.accept(socket).await else {
                    continue;
                };
                ("https", answer_redirect(&mut socket, port).await)
            } else {
                ("http", answer_redirect(&mut socket, port).await)
            };
            if let Some(request) = request {
                records.lock().expect("lock").push((scheme, request));
            }
        }
    });
    (port, recorded)
}

async fn answer_redirect(
    socket: &mut (impl AsyncReadExt + AsyncWriteExt + Unpin),
    port: u16,
) -> Option<RecordedRequest> {
    let request = read_http_request(socket).await?;
    let head = match request.target.strip_prefix("/to/") {
        Some(origin) => format!("302 Found\r\nLocation: {origin}:{port}/end"),
        None => "204 No Content".to_owned(),
    };
    let answer = format!("HTTP/1.1 {head}\r\nConnection: close\r\n\r\n");
    socket.write_all(answer.as_bytes()).await.ok()?;
    socket.shutdown().await.ok()?;
    Some(request)
}

/// Catches a redirect from `https` that goes on without encryption, and a token that goes along
/// when only the host or only the scheme changes.
#[tokio::test]
async fn a_redirect_on_the_same_port_can_lead_to_another_origin() {
    let (port, recorded) = spawn_both().await;
    let trusted = Certificate::from_pem(LOCALHOST).expect("a certificate");
    let base = || Client::builder().add_root_certificate(trusted.clone());
    let http = PluginHttp::from_base(base).expect("the clients");
    let sent = async |from: &str, to: &str| {
        let given = GivenRequest {
            headers: with_headers(&[("Authorization", "secret")]),
            ..get(&format!("{from}:{port}/to/{to}"))
        };
        let result = fetch_with(&http, given, &[]).await;
        let requests = std::mem::take(&mut *recorded.lock().expect("lock"));
        let requests = requests.into_iter().map(|(scheme, mut request)| {
            let has_token = request.headers.remove("authorization").is_some();
            (scheme, request.headers["host"].clone(), has_token)
        });
        (result, requests.collect::<Vec<_>>())
    };
    let (localhost, address) = (format!("localhost:{port}"), format!("127.0.0.1:{port}"));

    let (result, requests) = sent("https://localhost", "http://localhost").await;
    let words = "A redirect from https to http isn't allowed".to_owned();
    assert_eq!(refusal(result), (HttpErrorCode::NotSecure, words));
    assert_eq!(requests, [("https", localhost.clone(), true)]);

    for (from, to, first, second) in [
        ("http://localhost", "https://localhost", &localhost, "https"),
        ("http://127.0.0.1", "http://localhost", &address, "http"),
    ] {
        let (result, requests) = sent(from, to).await;
        assert_eq!(result.expect("a response").status, 204, "{from} to {to}");
        let expected = [
            ("http", first.clone(), true),
            (second, localhost.clone(), false),
        ];
        assert_eq!(requests, expected, "{from} to {to}");
    }
}

/// Catches the mark that some services put before their text, which `JSON.parse` refuses.
#[tokio::test]
async fn the_text_has_no_byte_order_mark() {
    let answer = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n\u{feff}{}";
    let origin = spawn_raw(answer.into(), false).await;
    assert_eq!(fetch(get(&origin)).await.expect("a response").text, "{}");
}

/// Catches a script that reaches an instance of usine, directly, by another name of the computer, or
/// through a redirect.
#[tokio::test]
async fn no_request_reaches_an_instance() {
    let (instance, reached) = spawn_mock_http(|_| MockResponse::no_content()).await;
    let port = port_of(&instance).to_owned();
    let to = format!("http://localhost:{port}/api");
    let (other, asked) = spawn_mock_http(move |_| redirect(307, &to)).await;
    let known = ["https://usine.example.com", instance.as_str()];

    for (url, host) in [
        (format!("{instance}/api"), format!("127.0.0.1:{port}")),
        (
            format!("http://localhost:{port}/"),
            format!("localhost:{port}"),
        ),
        (
            format!("http://LOCALHOST.:{port}/"),
            format!("localhost.:{port}"),
        ),
        (format!("http://[::1]:{port}/"), format!("[::1]:{port}")),
        (format!("{other}/a"), format!("localhost:{port}")),
        (
            "https://usine.example.com:443/a".to_owned(),
            "usine.example.com".to_owned(),
        ),
        (
            "https://Usine.example.com./a".to_owned(),
            "usine.example.com.".to_owned(),
        ),
    ] {
        let words = format!("{host} is a usine instance. Scripts can't send requests to it.");
        assert_eq!(
            refusal(fetch_beside(get(&url), &known).await),
            (HttpErrorCode::InstanceNotAllowed, words),
            "{url}"
        );
    }
    assert!(requests(&reached).is_empty());
    assert_eq!(requests(&asked).len(), 1);
}

/// Catches a token in a header that a redirect takes to another service, and one that comes back with
/// a later redirect.
#[tokio::test]
async fn the_headers_of_a_script_stay_with_their_origin() {
    let first = Arc::new(Mutex::new(String::new()));
    let back = Arc::clone(&first);
    let (other, there) = spawn_mock_http(move |_| {
        let back = back.lock().expect("the address").clone();
        redirect(302, &format!("{back}/end"))
    })
    .await;
    let (origin, here) = spawn_mock_http(move |request| match request.target.as_str() {
        "/start" => redirect(302, "/same"),
        "/same" => redirect(302, &format!("{other}/other")),
        _ => MockResponse::no_content(),
    })
    .await;
    first.lock().expect("the address").clone_from(&origin);

    let given = GivenRequest {
        headers: with_headers(&[("Authorization", "secret"), ("User-Agent", "builds")]),
        ..get(&format!("{origin}/start"))
    };
    assert_eq!(fetch(given).await.expect("a response").status, 204);

    let sent = |recorded: &Recorded| -> Vec<(String, Option<String>, String)> {
        let sent = requests(recorded).into_iter();
        sent.map(|mut request| {
            for added in ["referer", "origin", "cookie"] {
                assert!(!request.headers.contains_key(added), "{added}");
            }
            let token = request.headers.remove("authorization");
            let agent = request.headers.remove("user-agent");
            (request.target, token, agent.expect("a user agent"))
        })
        .collect()
    };
    let with = |target: &str| {
        let token = Some("secret".to_owned());
        (target.to_owned(), token, "builds".to_owned())
    };
    let without = |target: &str| (target.to_owned(), None, "usine-desktop".to_owned());
    assert_eq!(
        sent(&here),
        [with("/start"), with("/same"), without("/end")]
    );
    assert_eq!(sent(&there), [without("/other")]);
}

/// Catches a redirect that sends a form twice, one that loses it, and one without an end.
#[tokio::test]
async fn a_redirect_keeps_the_body_only_with_307_and_308() {
    let (origin, recorded) = spawn_mock_http(|request| match request.target.as_str() {
        "/loop" => redirect(302, "/loop"),
        "/end" => MockResponse::no_content(),
        status => redirect(status[1..].parse().expect("a status"), "/end"),
    })
    .await;
    for (status, method, kept) in [
        (301, "GET", false),
        (302, "GET", false),
        (303, "GET", false),
        (307, "POST", true),
        (308, "POST", true),
    ] {
        let given = post(&format!("{origin}/{status}"), "build=12");
        fetch(given).await.expect("a response");
        let last = requests(&recorded).pop().expect("a request");
        assert_eq!(
            (last.target.as_str(), last.method.as_str()),
            ("/end", method)
        );
        assert_eq!(last.body, if kept { "build=12" } else { "" }, "{status}");
        let typed = last.headers.contains_key("content-type");
        assert_eq!(typed, kept, "{status}");
        assert_eq!(last.headers["x-build"], "12", "{status}");
    }
    let head = GivenRequest {
        method: Some("HEAD".to_owned()),
        ..get(&format!("{origin}/303"))
    };
    fetch(head).await.expect("a response");
    assert_eq!(requests(&recorded).pop().expect("a request").method, "HEAD");

    let before = requests(&recorded).len();
    let host = origin.trim_start_matches("http://");
    assert_eq!(
        refusal(fetch(get(&format!("{origin}/loop"))).await),
        (
            HttpErrorCode::TooManyRedirects,
            format!("More than 10 redirects from {host}")
        )
    );
    assert_eq!(requests(&recorded).len() - before, 11);
}

/// Catches a redirect that the app follows for a script that is gone.
#[tokio::test]
async fn a_request_that_nobody_waits_for_follows_no_redirect() {
    let wanted = Arc::new(Mutex::new(Some(Arc::new(()))));
    let gone = Arc::clone(&wanted);
    let (origin, recorded) = spawn_mock_http(move |_| {
        gone.lock().expect("the script").take();
        redirect(307, "/next")
    })
    .await;
    let holds = wanted
        .lock()
        .expect("the script")
        .as_ref()
        .map(Arc::downgrade);
    let request = PluginRequest::new(get(&origin)).expect("a request");
    let http = clients();
    let holds = holds.expect("the script");
    let sent = http.fetch("user", request, &holds, &[], TIME_LIMIT);
    assert_eq!(sent.await.expect("a response").status, 307);
    assert_eq!(requests(&recorded).len(), 1);
}

/// Catches an answer that fills the memory, although it is small on its way.
#[tokio::test]
async fn an_answer_is_cut_off_at_its_size_after_decompression() {
    let sent = async |length: usize| {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&vec![b'a'; length]).expect("compress");
        let body = encoder.finish().expect("compress");
        assert!(body.len() < 100_000);
        let head = "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length";
        let mut bytes = format!("{head}: {}\r\n\r\n", body.len()).into_bytes();
        bytes.extend(body);
        fetch(get(&spawn_raw(bytes, false).await)).await
    };
    let whole = sent(MAX_RESPONSE).await.expect("a response");
    assert_eq!(whole.text.len(), MAX_RESPONSE);
    assert_eq!(
        refusal(sent(MAX_RESPONSE + 1).await),
        (
            HttpErrorCode::ResponseTooLarge,
            "The answer is over 2 MiB".to_owned()
        )
    );
}

/// Catches a time limit that ends with the connection or the headers.
#[tokio::test]
async fn the_time_limit_covers_the_body() {
    let head = "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc";
    let origin = spawn_raw(head.into(), true).await;
    let request = PluginRequest::new(get(&origin)).expect("a request");
    let (http, wanted) = (clients(), Arc::new(()));
    let wanted = Arc::downgrade(&wanted);
    let limit = Duration::from_secs(1);
    let sent = http.fetch("user", request, &wanted, &[], limit);
    let host = origin.trim_start_matches("http://");
    assert_eq!(
        refusal(sent.await),
        (
            HttpErrorCode::Timeout,
            format!("No answer from {host} in 1 seconds")
        )
    );
}

/// Catches an answer that ends early and passes for a whole one, and a failure that doesn't name its
/// cause, or that names the address.
#[tokio::test]
async fn a_connection_that_fails_names_the_host_and_the_cause() {
    let head = "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc";
    let early = spawn_raw(head.into(), false).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let closed = format!("http://{}", listener.local_addr().expect("address"));
    drop(listener);
    for (origin, cause) in [(early, "end of file"), (closed, "refused")] {
        let given = get(&format!("{origin}/private?token=secret"));
        let (code, message) = refusal(fetch(given).await);
        assert_eq!(code, HttpErrorCode::ConnectionFailed);
        let start = format!(
            "No connection to {}: ",
            origin.trim_start_matches("http://")
        );
        assert!(message.starts_with(&start), "{message}");
        assert!(message.contains(cause), "{message}");
        assert!(!message.contains("private") && !message.contains("secret"));
    }
}

/// Catches a request that the app should refuse before it leaves, and a refusal that says something
/// else.
#[tokio::test]
async fn a_request_that_breaks_a_rule_never_leaves() {
    let (origin, recorded) = spawn_mock_http(|_| MockResponse::no_content()).await;
    let address = "The address isn't valid. Start it with https://.";
    let login = "The address can't have a user name or a password";
    let host = origin.trim_start_matches("http://");
    let invalid = |given: GivenRequest, message: &str| {
        (given, HttpErrorCode::InvalidRequest, message.to_owned())
    };
    let header = |name: &str, value: Option<&str>| GivenRequest {
        headers: Some(vec![(name.to_owned(), value.map(str::to_owned))]),
        ..get(&origin)
    };
    let method = |method: &str| GivenRequest {
        method: Some(method.to_owned()),
        ..get(&origin)
    };
    let mut cases = vec![
        invalid(
            GivenRequest {
                url: None,
                ..get("")
            },
            address,
        ),
        invalid(get(""), address),
        invalid(get("/status"), address),
        invalid(get(host), address),
        invalid(get(&format!("ftp://{host}")), address),
        invalid(get(&format!("http://me@{host}")), login),
        invalid(get(&format!("http://:secret@{host}")), login),
        invalid(
            GivenRequest {
                method: None,
                ..get(&origin)
            },
            "The method must be text",
        ),
        invalid(method("TRACE"), "The method TRACE isn't allowed"),
        invalid(method("connect"), "The method connect isn't allowed"),
        invalid(
            GivenRequest {
                body: GivenBody::Other,
                ..post(&origin, "")
            },
            "The body must be text. Use JSON.stringify.",
        ),
        invalid(
            GivenRequest {
                body: GivenBody::Text(String::new()),
                ..method("get")
            },
            "A GET request can't have a body",
        ),
        invalid(
            GivenRequest {
                body: GivenBody::Text("a".to_owned()),
                ..method("HEAD")
            },
            "A HEAD request can't have a body",
        ),
        invalid(
            header("X Build", Some("1")),
            "The header X Build isn't valid",
        ),
        invalid(header("X-Build", None), "The header X-Build isn't valid"),
        invalid(
            header("X-Build", Some("1\r\nCookie: a")),
            "The header X-Build isn't valid",
        ),
        invalid(
            GivenRequest {
                headers: None,
                ..get(&origin)
            },
            "The headers must be an object",
        ),
    ];
    for name in [
        "Host",
        "Cookie",
        "Connection",
        "Content-Length",
        "Transfer-Encoding",
        "Upgrade",
        "Proxy-Authorization",
        "X-Usine-Api-Version",
    ] {
        for name in [name.to_ascii_lowercase(), name.to_ascii_uppercase()] {
            let message = format!("The header {name} isn't allowed");
            let given = header(&name, Some("1"));
            cases.push((given, HttpErrorCode::HeaderNotAllowed, message));
        }
    }
    let over = || "The request is over 1 MiB".to_owned();
    let rest = post(&origin, "").headers.into_iter().flatten();
    let rest = rest.map(|(name, value)| name.len() + value.map_or(0, |value| value.len()));
    // The address has a slash after its port.
    let rest = origin.len() + 1 + rest.sum::<usize>();
    let largest = "a".repeat(MAX_REQUEST - rest);
    let larger = post(&origin, &format!("{largest}a"));
    cases.push((larger, HttpErrorCode::RequestTooLarge, over()));
    let many = |count: usize| {
        let headers = (0..count).map(|at| (format!("a{at}"), Some(String::new())));
        GivenRequest {
            headers: Some(headers.collect()),
            ..get(&origin)
        }
    };
    // The first is over by one. A `HeaderMap` takes the second, and panics at the next header.
    for count in [MAX_HEADERS + 1, 24_576] {
        let message = "The request has more than 1000 headers".to_owned();
        cases.push((many(count), HttpErrorCode::RequestTooLarge, message));
    }

    for (given, code, message) in cases {
        assert_eq!(refusal(fetch(given).await), (code, message));
    }
    assert!(requests(&recorded).is_empty());
    fetch(post(&origin, &largest)).await.expect("a response");
    fetch(many(MAX_HEADERS)).await.expect("a response");
    assert_eq!(requests(&recorded).len(), 2);
}

/// Catches a cookie that the app keeps, or shows to a script.
#[tokio::test]
async fn cookies_are_neither_kept_nor_shown() {
    let (origin, recorded) = spawn_mock_http(|_| {
        let mut response = MockResponse::json(200, &json!(1));
        for (name, value) in [("Set-Cookie", "a=1"), ("X-Tag", "a"), ("x-tag", "b")] {
            response.headers.push((name.to_owned(), value.to_owned()));
        }
        response
    })
    .await;
    let http = clients();
    let holds = Arc::new(());
    let wanted = Arc::downgrade(&holds);
    for _ in 0..2 {
        let request = PluginRequest::new(get(&origin)).expect("a request");
        let sent = http.fetch("user", request, &wanted, &[], TIME_LIMIT);
        let headers = sent.await.expect("a response").headers;
        assert!(!headers.contains_key("set-cookie"), "{headers:?}");
        assert_eq!(headers["x-tag"], "a, b");
    }
    let sent = requests(&recorded);
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(|sent| !sent.headers.contains_key("cookie")));
}

/// Catches a secret in the log of the app, and a request that leaves no line there.
#[tokio::test]
async fn the_log_has_no_secret_of_a_request() {
    let (origin, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/private/start?key=hidden" => redirect(307, "/private/end"),
        _ => MockResponse::json(200, &json!("classified")),
    })
    .await;
    let given = || GivenRequest {
        headers: with_headers(&[("Authorization", "secret")]),
        ..post(&format!("{origin}/private/start?key=hidden"), "payload")
    };
    let folder = tempfile::tempdir().expect("a folder");
    let file = folder.path().join("usine.log");
    let writer = std::fs::File::create(&file).expect("a file");
    let subscriber = tracing_subscriber::fmt()
        .with_writer(Mutex::new(writer))
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .finish();
    // With one subscriber alone, another test can decide that nobody listens to a line.
    let second = tracing::Dispatch::new(tracing_subscriber::registry());
    let refused = [origin.as_str()];
    let results = async { (fetch(given()).await, fetch_beside(given(), &refused).await) };
    let (answered, refused) = results.with_subscriber(subscriber).await;
    drop(second);
    assert!(refused.is_err());

    let written = std::fs::read_to_string(&file).expect("the log");
    let lines: Vec<&str> = written.lines().collect();
    let host = origin.trim_start_matches("http://");
    let about = format!("plugin=user host={host} method=POST answer=");
    assert_eq!(lines.len(), 2, "{written}");
    assert!(lines[0].contains(&format!("{about}200 redirects=1 milliseconds=")));
    assert!(lines[1].contains(&format!("{about}instance_not_allowed redirects=0")));

    let command = AppCommand::PluginFetch {
        plugin: "user".to_owned(),
        request: 1,
        what: Box::new(PluginRequest::new(given()).expect("a request")),
        wanted: Weak::new(),
    };
    let response = answered.expect("a response");
    assert_eq!(response.text, r#""classified""#);
    let response = PluginResponse {
        headers: BTreeMap::from([("x-key".to_owned(), "secret".to_owned())]),
        ..response
    };
    let event = BackendEvent::PluginFetched {
        plugin: "user".to_owned(),
        request: 1,
        result: Ok(response),
    };
    let shown = format!("{written}{command:?}{event:?}{refused:?}");
    for secret in [
        "private",
        "hidden",
        "secret",
        "payload",
        "classified",
        "authorization",
        "x-build",
    ] {
        assert!(!shown.to_lowercase().contains(secret), "{secret}: {shown}");
    }
}
