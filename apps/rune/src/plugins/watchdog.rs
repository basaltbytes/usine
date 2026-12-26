//! Notes a script that blocks the window.
//!
//! RUNE-PIN: the engine can't interrupt a regular expression, so no limit of the engine ends such
//! a script and the window stays blocked. The next launch reads the note and leaves the script off.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread::{self, Thread};
use std::time::{Duration, Instant};

use tracing::{error, warn};
use usine_rune_core::plugins::blocked;

/// How long a script can hold the window before the app leaves it off at the next launch.
const BLOCKED_AFTER: Duration = Duration::from_secs(5);

/// What the thread of the window tells the other one.
struct Entry {
    /// The script that runs, by its place in the list of names.
    script: AtomicUsize,
    /// When it was entered, in milliseconds since `clock`. Zero while no script runs.
    since: AtomicU64,
    clock: Instant,
}

impl Entry {
    fn now(&self) -> u64 {
        u64::try_from(self.clock.elapsed().as_millis()).unwrap_or(u64::MAX - 1) + 1
    }
}

pub(super) struct Watchdog {
    entry: Arc<Entry>,
    /// The names, as the thread gets them.
    known: RefCell<Vec<String>>,
    names: mpsc::Sender<String>,
    thread: Option<Thread>,
}

/// Ends the entry when it is dropped.
pub(super) struct Entered(Option<Arc<Entry>>);

impl Drop for Entered {
    fn drop(&mut self) {
        if let Some(entry) = &self.0 {
            entry.since.store(0, Ordering::Release);
        }
    }
}

impl Entered {
    /// An entry that nobody watches.
    pub(super) fn unwatched() -> Self {
        Self(None)
    }
}

impl Watchdog {
    pub(super) fn new(file: PathBuf) -> Self {
        Self::with_limit(file, BLOCKED_AFTER)
    }

    pub(super) fn with_limit(file: PathBuf, limit: Duration) -> Self {
        let entry = Arc::new(Entry {
            script: AtomicUsize::new(0),
            since: AtomicU64::new(0),
            clock: Instant::now(),
        });
        let (names, received) = mpsc::channel();
        let watched = Arc::clone(&entry);
        let thread = thread::Builder::new()
            .name("plugin-watchdog".to_owned())
            .spawn(move || watch(&watched, &received, &file, limit));
        let thread = thread
            .inspect_err(|error| warn!(%error, "No thread watches for scripts that block"))
            .ok();
        Self {
            entry,
            known: RefCell::default(),
            names,
            thread: thread.map(|thread| thread.thread().clone()),
        }
    }

    /// Notes that `script` runs until the result is dropped.
    pub(super) fn enter(&self, script: &str) -> Entered {
        let Some(thread) = &self.thread else {
            return Entered::unwatched();
        };
        let mut known = self.known.borrow_mut();
        let place = known.iter().position(|name| name == script);
        let place = place.unwrap_or_else(|| {
            known.push(script.to_owned());
            // The thread lives as long as the app.
            self.names.send(script.to_owned()).ok();
            known.len() - 1
        });
        self.entry.script.store(place, Ordering::Relaxed);
        self.entry.since.store(self.entry.now(), Ordering::Release);
        // It sleeps through the entries that end in time, so this costs next to nothing.
        thread.unpark();
        Entered(Some(Arc::clone(&self.entry)))
    }
}

fn watch(entry: &Entry, names: &mpsc::Receiver<String>, file: &std::path::Path, limit: Duration) {
    let mut known: Vec<String> = Vec::new();
    let limit = u64::try_from(limit.as_millis()).unwrap_or(u64::MAX);
    let mut noted = 0;
    loop {
        let since = entry.since.load(Ordering::Acquire);
        if since == 0 || since == noted {
            thread::park();
            continue;
        }
        let left = (since + limit).saturating_sub(entry.now());
        if left > 0 {
            thread::sleep(Duration::from_millis(left));
            continue;
        }
        noted = since;
        known.extend(names.try_iter());
        let Some(script) = known.get(entry.script.load(Ordering::Relaxed)) else {
            continue;
        };
        error!(plugin = %script, "The script blocks the window. It is off at the next launch.");
        if let Err(error) = blocked::note(file, script) {
            error!(%error, "The blocked window can't be noted");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a script that blocks the window again after each launch, and one that is turned off
    /// although it gave the window back in time.
    #[test]
    fn only_an_entry_over_the_limit_leaves_a_note() {
        let folder = tempfile::tempdir().expect("a folder");
        let file = folder.path().join("plugins/blocked.json");
        let watchdog = Watchdog::with_limit(file.clone(), Duration::from_millis(100));
        for _ in 0..20 {
            drop(watchdog.enter("quick"));
            thread::sleep(Duration::from_millis(10));
        }
        // An entry that never ended would be over the limit by the end of this.
        thread::sleep(Duration::from_millis(300));
        assert!(!file.exists());

        let entered = watchdog.enter("slow");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !file.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        drop(entered);
        let note = std::fs::read_to_string(&file).expect("the note");
        assert_eq!(note, r#"{"id":"slow"}"#);
    }

    /// Catches an entry that writes its note over and over, also after the app has taken it.
    #[test]
    fn an_entry_leaves_one_note_however_long_it_blocks() {
        let folder = tempfile::tempdir().expect("a folder");
        let file = folder.path().join("blocked.json");
        let watchdog = Watchdog::with_limit(file.clone(), Duration::from_millis(50));
        let take_note = || {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                // The app replaces the file at once, so it is whole when it is there.
                if let Ok(note) = std::fs::read_to_string(&file) {
                    std::fs::remove_file(&file).expect("the note goes");
                    return note;
                }
                assert!(Instant::now() < deadline, "no note in time");
                thread::sleep(Duration::from_millis(5));
            }
        };
        let entered = watchdog.enter("slow");
        assert_eq!(take_note(), r#"{"id":"slow"}"#);
        thread::sleep(Duration::from_millis(300));
        assert!(!file.exists(), "the same entry left a second note");
        drop(entered);

        let entered = watchdog.enter("slower");
        assert_eq!(take_note(), r#"{"id":"slower"}"#);
        drop(entered);
    }
}
