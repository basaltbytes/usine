//! What a managed server gets when the app stops it, against a real process that hands over.

use std::fs;
use std::path::Path;
use std::time::Duration;

use tempfile::TempDir;
use tokio::time::Instant;

use super::*;
use crate::config::pick_loopback_port;

/// Counts its `SIGTERM`s in `signals`. A number in `handover` is how many milliseconds it hands
/// over before it exits. With anything else, only the second signal ends it.
const SERVER: &str = r#"
const fs = require('node:fs');
const http = require('node:http');
fs.mkdirSync('.usine', { recursive: true });
fs.writeFileSync('.usine/admin-token', 'mock-admin-token');
let signals = 0;
process.on('SIGTERM', () => {
  signals += 1;
  fs.writeFileSync('signals', String(signals));
  if (signals === 2) process.exit(0);
  const handover = Number(fs.readFileSync('handover', 'utf8'));
  if (!Number.isNaN(handover)) setTimeout(() => process.exit(0), handover);
});
const versions = { release: '0.14.0', api: '0.14.0', major: null, revision: null, minimumClientRevision: null };
http.createServer((req, res) => {
  const body = { '/api/ready': { ok: true }, '/api/versions': versions }[req.url];
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body ?? {}));
}).listen(Number(process.argv[process.argv.indexOf('--port') + 1]), '127.0.0.1');
"#;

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

/// Stops such a server, and returns the signals that it got and how long it took.
async fn stop_after(handover: &str, grace: StopGrace, skip: bool) -> (String, Duration) {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), handover);
    let mut spec = ServerLaunchSpec::for_server_entry(
        ServerEntry::NodeScript(entry),
        instance_dir.clone(),
        pick_loopback_port(0).expect("free port"),
        std::env::vars().collect(),
        tmp.path().join("server.log"),
    )
    .expect("node for the test");
    spec.timing.stop = grace;
    let handover_skip = HandoverSkip::default();
    spec.handover_skip = Some(handover_skip.subscribe());
    let server = ManagedServer::start(spec, None, None)
        .await
        .expect("server starts");

    let started = Instant::now();
    let press = async {
        while skip && !instance_dir.join("signals").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if skip {
            handover_skip.skip();
        }
    };
    let (status, ()) = tokio::join!(server.stop_with_status(), press);
    assert!(status.is_some_and(|status| status.success()), "{status:?}");
    (signals(&instance_dir), started.elapsed())
}

/// Catches a second signal, or a kill, that cuts a handover the server still has time for. The app
/// once sent it after 4 seconds.
#[tokio::test]
async fn a_server_that_hands_over_gets_one_signal() {
    let (signals, took) = stop_after("5000", StopGrace::HANDOVER, false).await;
    assert_eq!(signals, "1");
    assert!(took >= Duration::from_secs(5), "{took:?}");
}

/// Catches a skip that the operator has to wait for.
#[tokio::test]
async fn a_skip_sends_the_second_signal_at_once() {
    let (signals, took) = stop_after("until the second signal", StopGrace::HANDOVER, true).await;
    assert_eq!(signals, "2");
    assert!(took < Duration::from_secs(20), "{took:?}");
}

#[tokio::test]
async fn a_handover_over_its_limit_ends_with_the_second_signal() {
    let grace = StopGrace {
        handover: Duration::from_millis(300),
        ..StopGrace::HANDOVER
    };
    let (signals, _) = stop_after("until the second signal", grace, false).await;
    assert_eq!(signals, "2");
}

/// The server hands over for 5 minutes at most, and then closes.
#[test]
fn a_stop_leaves_the_server_its_whole_handover() {
    let timing = ServerTiming::default();
    assert!(timing.stop.handover > Duration::from_secs(5 * 60));
    assert!(timing.failed_start.total() < Duration::from_secs(10));
}
