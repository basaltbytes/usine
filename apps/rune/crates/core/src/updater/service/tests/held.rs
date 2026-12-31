//! Updates that wait for an upgrade of the connected instance.

use std::sync::OnceLock;

use serde_json::json;
use tokio::sync::Notify;

use super::*;
use crate::version_gate::ApiContract;

const OLD_API: &str = "0123456789abcdef";
const NEW_API: &str = "fedcba9876543210";
const ARCHIVE: &[u8] = b"usine-archive";
const SIGNATURE: &[u8] = b"signature";

/// Next offers [`NEXT_VERSION`], which speaks [`NEW_API`].
fn manifest(required: bool) -> Vec<u8> {
    let target = |url: &str, bytes: &[u8]| json!({ "url": url, "size": bytes.len(), "sha256": sha256_hex(bytes) });
    json!({
        "schema": 1,
        "app": "usine",
        "artifact": "desktop",
        "channel": "next",
        "release": {
            "version": NEXT_VERSION,
            "api_contract": NEW_API,
            "required": required,
            "targets": {
                "macos-arm64": target("usine.zip", ARCHIVE),
                "macos-arm64-sig": target("usine.zip.sig", SIGNATURE),
            }
        }
    })
    .to_string()
    .into_bytes()
}

async fn spawn_releases(required: bool) -> String {
    let reply = |body: Vec<u8>| (200, "application/octet-stream".to_owned(), body);
    let routes = HashMap::from([
        ("/next.json".to_owned(), reply(manifest(required))),
        ("/usine.zip".to_owned(), reply(ARCHIVE.to_vec())),
    ]);
    spawn_mock_release_server(Arc::new(Mutex::new(routes)))
        .await
        .0
}

fn config(base_url: &str, tmp: &TempDir) -> UpdaterConfig {
    UpdaterConfig {
        initial_channel: UpdateChannel::Next,
        ..test_config(
            base_url.to_owned(),
            tmp.path().to_owned(),
            STABLE_VERSION,
            UpdateChannel::Stable,
        )
    }
}

fn start(base_url: &str, tmp: &TempDir, backend: &Arc<RecordingStageBackend>) -> UpdaterService {
    UpdaterService::with_backend(config(base_url, tmp), backend.clone()).expect("service")
}

fn connect(
    service: &Arc<UpdaterService>,
    contract: &str,
) -> impl Future<Output = UpdaterSnapshot> + Send + 'static {
    let contract = ApiContract::parse(contract);
    Arc::clone(service).follow_instance(Some(ConnectedInstance { contract }))
}

/// Catches a relaunch that asks for a restart into an update that waits for the instance, because
/// the receipt lost the API that the update needs.
#[tokio::test]
async fn a_staged_update_still_waits_for_the_instance_after_a_relaunch() {
    let tmp = TempDir::new().expect("tempdir");
    let base_url = spawn_releases(false).await;
    let backend = Arc::new(RecordingStageBackend::new());
    let staged = start(&base_url, &tmp, &backend).check_background().await;
    assert_eq!(ready(&staged), Some(NEXT_VERSION));
    let receipt = load_staged_receipt(tmp.path()).expect("receipt");
    assert_eq!(receipt.needed_contract, ApiContract::parse(NEW_API));

    let relaunched = Arc::new(start(&base_url, &tmp, &backend));
    assert!(!relaunched.snapshot().held);
    let snapshot = connect(&relaunched, OLD_API).await;
    assert_eq!(ready(&snapshot), Some(NEXT_VERSION));
    assert!(snapshot.held);
}

/// Catches a required release that waits for the instance.
#[tokio::test]
async fn only_an_optional_release_of_the_manifest_waits() {
    for required in [false, true] {
        let tmp = TempDir::new().expect("tempdir");
        let base_url = spawn_releases(required).await;
        let backend = Arc::new(RecordingStageBackend::new());
        let service = Arc::new(start(&base_url, &tmp, &backend));
        connect(&service, OLD_API).await;
        let snapshot = service.check_background().await;
        assert_eq!(snapshot.held, !required);
        assert_eq!(ready(&snapshot).is_some(), required);
    }
}

/// Catches an installation that the app doesn't update itself, and that offers the new version
/// without a word about the instance, or still warns after the upgrade.
#[tokio::test]
async fn an_update_that_the_operator_installs_waits_too() {
    let base_url = spawn_releases(false).await;
    for install_source in [
        InstallSource::DownloadOnly {
            reason: "The app is on a read-only volume.".to_owned(),
        },
        InstallSource::PackageManager {
            kind: "brew".to_owned(),
            display_name: "Homebrew".to_owned(),
            update_command: None,
        },
    ] {
        let tmp = TempDir::new().expect("tempdir");
        let config = UpdaterConfig {
            install_source: install_source.clone(),
            ..config(&base_url, &tmp)
        };
        let backend = Arc::new(RecordingStageBackend::new());
        let service = Arc::new(UpdaterService::with_backend(config, backend).expect("service"));
        connect(&service, OLD_API).await;
        let offer = service.check_background().await;
        assert!(offer.status.is_actionable(), "{:?}", offer.status);
        assert!(offer.held, "{install_source:?}");

        let released = connect(&service, NEW_API).await;
        assert!(!released.held, "{install_source:?}");
        assert_eq!(released.status, offer.status);
    }
}

/// When the instance connects while the app installs an update by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Moment {
    /// In the middle of the archive, whose end never arrives.
    Archive,
    /// After the last byte of the archive.
    ArchiveEnd,
    /// Before the signature arrives.
    Signature,
}

#[derive(Default)]
struct Gate {
    reached: Notify,
    connected: Notify,
    requests: Mutex<Vec<String>>,
}

impl Gate {
    async fn wait(&self) {
        self.reached.notify_one();
        self.connected.notified().await;
    }

    async fn serve(self: Arc<Self>, listener: TcpListener, moment: Moment) {
        while let Ok((mut socket, _)) = listener.accept().await {
            let gate = Arc::clone(&self);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let read = socket.read(&mut buf).await.expect("request");
                let request = String::from_utf8_lossy(&buf[..read]).into_owned();
                let path = request.split_whitespace().nth(1).unwrap_or_default();
                gate.requests.lock().expect("lock").push(path.to_owned());
                let body = match path {
                    "/next.json" => manifest(false),
                    "/usine.zip" => ARCHIVE.to_vec(),
                    _ => SIGNATURE.to_vec(),
                };
                let length = body.len();
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
                );
                socket.write_all(head.as_bytes()).await.expect("head");
                if path == "/usine.zip" && moment == Moment::Archive {
                    socket.write_all(&body[..4]).await.expect("start");
                    gate.wait().await;
                    socket.write_all(&body[4..5]).await.expect("next byte");
                    std::future::pending::<()>().await;
                }
                if path == "/usine.zip.sig" && moment == Moment::Signature {
                    gate.wait().await;
                }
                socket.write_all(&body).await.expect("body");
            });
        }
    }
}

/// Catches an app that goes on with an update after an instance that can't talk to it connected:
/// one that waits for the rest of the archive, asks for the signature, or stages the update.
#[tokio::test]
async fn an_instance_that_connects_ends_the_installation_at_each_step() {
    for moment in [Moment::Archive, Moment::ArchiveEnd, Moment::Signature] {
        let tmp = TempDir::new().expect("tempdir");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://{}", listener.local_addr().expect("local addr"));
        let gate = Arc::new(Gate::default());
        let server = tokio::spawn(Arc::clone(&gate).serve(listener, moment));
        let backend = Arc::new(RecordingStageBackend::new());

        let itself = Arc::new(OnceLock::<std::sync::Weak<UpdaterService>>::new());
        let in_callback = Arc::clone(&itself);
        let mut service = start(&base_url, &tmp, &backend).with_on_snapshot(move |snapshot| {
            let UpdaterStatus::Downloading {
                downloaded_bytes,
                total_bytes,
                ..
            } = snapshot.status
            else {
                return;
            };
            if moment == Moment::ArchiveEnd && downloaded_bytes == total_bytes {
                let service = in_callback.get().and_then(std::sync::Weak::upgrade);
                // The instance counts from the call on.
                drop(connect(&service.expect("service"), OLD_API));
            }
        });
        service.config.signature_target = Some("macos-arm64-sig".to_owned());
        let service = Arc::new(service);
        itself.set(Arc::downgrade(&service)).expect("set once");

        let installs = Arc::clone(&service);
        let installs = async move { installs.check_background().await };
        let mut installs = tokio::spawn(tokio::time::timeout(EVENT_WAIT, installs));
        if moment != Moment::ArchiveEnd {
            tokio::select! {
                () = gate.reached.notified() => {}
                ended = &mut installs => panic!("{moment:?}: ended before: {ended:?}"),
            }
            assert!(connect(&service, OLD_API).await.held, "{moment:?}");
            gate.connected.notify_one();
        }
        let ended = installs.await.expect("check");
        let snapshot = ended.unwrap_or_else(|_| panic!("{moment:?}: still waits"));

        assert!(snapshot.held, "{moment:?}");
        let is_offered = matches!(snapshot.status, UpdaterStatus::UpdateAvailable { .. });
        assert!(is_offered, "{moment:?}: {:?}", snapshot.status);
        let requests = gate.requests.lock().expect("lock").clone();
        let asked = requests.iter().any(|path| path == "/usine.zip.sig");
        assert_eq!(asked, moment == Moment::Signature, "{moment:?}");
        assert_eq!(backend.staged_calls.load(Ordering::SeqCst), 0, "{moment:?}");
        assert_eq!(load_staged_receipt(tmp.path()), None, "{moment:?}");
        server.abort();
    }
}
