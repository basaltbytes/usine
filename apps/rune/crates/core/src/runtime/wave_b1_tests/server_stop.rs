use super::*;
use crate::runtime::start_isolated_runtime;
use crate::server::stop_tests::{signals, write_server};

fn phase_of(event: &BackendEvent, phase: ServerPhase) -> Option<()> {
    matches!(event, BackendEvent::ServerStatusChanged(snap) if snap.phase == phase).then_some(())
}

/// Catches a quit that keeps the operator waiting without a word, and a skip that doesn't reach
/// the server while the runtime waits for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_quit_tells_of_a_long_handover_and_the_operator_skips_it() {
    let tmp = TempDir::new().expect("temp dir");
    let (entry, instance_dir) = write_server(tmp.path(), "until the second signal");
    let sink = Arc::new(EventRecorder::new());
    let handle = start_isolated_runtime(
        LaunchOptions {
            instance_dir: Some(instance_dir.clone()),
            server_entry: Some(entry),
            // The default port can belong to the server of a test that runs at the same time.
            preferred_port: 0,
            allow_version_mismatch: true,
            ..LaunchOptions::default()
        },
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
        temp_paths(&tmp),
    );
    sink.wait_for(0, |ev| phase_of(ev, ServerPhase::Ready))
        .await;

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
