//! The paused clock of a test that uses the loopback network.

use std::sync::mpsc;
use std::time::Duration;

use tokio::sync::oneshot;
use tokio::time::error::Elapsed;

use crate::EVENT_WAIT;

/// Keeps the paused clock of a test still until the returned value drops, so that only `advance`
/// moves it.
///
/// Tokio moves a paused clock to the next timer when only the network has work left, except while
/// a blocking task runs. Without the hold, a test that waits for a loopback reply can skip seconds.
/// After `EVENT_WAIT`, the clock may move, so that a stuck wait ends.
#[must_use]
pub(crate) fn hold_clock() -> mpsc::Sender<()> {
    let (clock, held) = mpsc::channel();
    tokio::task::spawn_blocking(move || held.recv_timeout(EVENT_WAIT));
    clock
}

/// Waits for `work` while a paused clock stands still. Fails if `work` never completes.
pub(crate) async fn wait_with_held_clock<T>(work: impl Future<Output = T>) -> Result<T, Elapsed> {
    let _clock = hold_clock();
    tokio::time::timeout(EVENT_WAIT, work).await
}

/// Makes a mock server answer late, as the loopback network of macOS can, so that a test that
/// doesn't hold its paused clock fails on every platform.
///
/// The delay comes from a thread of its own, because a Tokio timer would follow the paused clock,
/// and a blocking task would hold it.
pub(crate) async fn loopback_delay() {
    let (arrived, arrival) = oneshot::channel();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(3));
        arrived.send(())
    });
    arrival.await.expect("loopback delay");
}

/// Catches a hold that never ends or outlasts the limit of the test runner, and a wait without a
/// timeout. With any of them, a test whose event never comes hangs until the runner stops it.
///
/// This takes the whole `EVENT_WAIT` of real time, because every other test relies on that limit.
#[test]
fn a_wait_for_work_that_never_completes_fails_once_the_hold_ends() {
    /// Leaves time after `EVENT_WAIT` for a slow machine, and ends before the runner's 180 seconds.
    const WATCHDOG: Duration = Duration::from_secs(90);

    let (ended, outcome) = mpsc::channel();
    // The paused clock can't time out a wait that holds it, so this thread watches the real time.
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .start_paused(true)
            .build()
            .expect("runtime");
        let waited = runtime.block_on(wait_with_held_clock(std::future::pending::<()>()));
        ended.send(waited.is_err())
    });
    assert_eq!(outcome.recv_timeout(WATCHDOG), Ok(true));
}
