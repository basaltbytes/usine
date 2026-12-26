use std::fs;
use std::path::PathBuf;

use super::*;
use crate::runtime::{RuntimeHandle, start_isolated_runtime};
use crate::server::stop_tests::{signals, write_server};

fn phase_of(event: &BackendEvent, phase: ServerPhase) -> Option<()> {
    matches!(event, BackendEvent::ServerStatusChanged(snap) if snap.phase == phase).then_some(())
}

/// Runs the app over the server at `entry` until the server is ready.
async fn start(
    tmp: &TempDir,
    entry: PathBuf,
    instance_dir: &Path,
) -> (Arc<EventRecorder>, RuntimeHandle) {
    let sink = Arc::new(EventRecorder::new());
    let handle = start_isolated_runtime(
        LaunchOptions {
            instance_dir: Some(instance_dir.to_path_buf()),
            server_entry: Some(entry),
            // The default port can belong to the server of a test that runs at the same time.
            preferred_port: 0,
            allow_version_mismatch: true,
            ..LaunchOptions::default()
        },
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
        temp_paths(tmp),
    );
    sink.wait_for(0, |ev| phase_of(ev, ServerPhase::Ready))
        .await;
    (sink, handle)
}

/// Catches a quit that keeps the operator waiting without a word, and a skip that doesn't reach
/// the server while the runtime waits for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_quit_tells_of_a_long_handover_and_the_operator_skips_it() {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), "until the second signal");
    let (sink, handle) = start(&tmp, entry, &instance_dir).await;

    let skip = handle.handover_skip();
    let quitting = tokio::task::spawn_blocking(move || handle.shutdown_and_wait());
    sink.wait_for(0, |ev| phase_of(ev, ServerPhase::Stopping))
        .await;
    assert_eq!(signals(&instance_dir), "1");
    skip.skip();
    tokio::time::timeout(EVENT_WAIT, quitting)
        .await
        .expect("the skip ends the wait")
        .expect("shutdown");
    assert_eq!(signals(&instance_dir), "2");
}

/// Catches a wait that counts the runs whose agent runs, keeps a number that changed, or shows
/// before its number is known.
#[tokio::test(flavor = "multi_thread")]
async fn a_long_handover_tells_how_many_runs_finish_a_step() {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), "until the second signal");
    let steps = instance_dir.join("short-steps");
    fs::write(&steps, "2").expect("steps");
    let (sink, handle) = start(&tmp, entry, &instance_dir).await;

    let skip = handle.handover_skip();
    let quitting = tokio::task::spawn_blocking(move || handle.shutdown_and_wait());
    sink.wait_for(0, |ev| phase_of(ev, ServerPhase::Stopping))
        .await;
    let told = |ev: &BackendEvent| match ev {
        BackendEvent::StopWaitsForRuns(runs) => Some(*runs),
        _ => None,
    };
    let before: Vec<_> = sink.snapshot().iter().filter_map(told).collect();
    assert_eq!(before, [Some(2)]);

    fs::write(&steps, "0").expect("steps");
    sink.wait_for(0, |ev| (told(ev) == Some(Some(0))).then_some(()))
        .await;
    skip.skip();
    tokio::time::timeout(EVENT_WAIT, quitting)
        .await
        .expect("the skip ends the wait")
        .expect("shutdown");
}
