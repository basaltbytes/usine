//! Per-run reader preferences. Only identifiers and positions belong in this file.

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use tracing::warn;

use super::{ConfigError, atomic_write};

const MAX_RUNS: usize = 20;
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DisclosureState {
    Closed,
    Open,
    Raw,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReadingAnchor {
    pub attempt_id: String,
    pub sequence: u64,
    /// Distance in points from the viewport's top to the row's top.
    pub offset: f32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ReaderBookmark {
    pub anchor: Option<ReadingAnchor>,
    pub disclosures: HashMap<String, DisclosureState>,
    pub read_through: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SavedRun {
    id: String,
    saved_at: SystemTime,
    bookmark: ReaderBookmark,
}

impl SavedRun {
    fn fresh(&self, now: SystemTime) -> bool {
        now.duration_since(self.saved_at)
            .is_ok_and(|age| age < MAX_AGE)
    }
}

/// Newest first, including when multiple saves share a timestamp.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ReaderMemory(Vec<SavedRun>);

impl ReaderMemory {
    pub fn get(&self, id: &str, now: SystemTime) -> Option<&ReaderBookmark> {
        self.0
            .iter()
            .find(|r| r.id == id && r.fresh(now))
            .map(|r| &r.bookmark)
    }

    pub fn remember(&mut self, id: String, bookmark: ReaderBookmark, now: SystemTime) {
        self.0.retain(|r| r.id != id && r.fresh(now));
        self.0.insert(
            0,
            SavedRun {
                id,
                saved_at: now,
                bookmark,
            },
        );
        self.0.truncate(MAX_RUNS);
    }

    pub(crate) fn load(data_dir: &Path) -> Self {
        let path = data_dir.join("reader.json");
        let mut memory = match fs::read(&path)
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).map_err(Into::into))
        {
            Ok(memory) => memory,
            Err(error) if error.kind() == ErrorKind::NotFound => return Self::default(),
            Err(error) => {
                warn!(path = %path.display(), %error, "Ignoring unreadable run reading positions");
                return Self::default();
            }
        };
        let now = SystemTime::now();
        memory.0.retain(|r| r.fresh(now));
        memory.0.truncate(MAX_RUNS);
        memory
    }

    pub(crate) fn save(&self, data_dir: &Path) -> Result<(), ConfigError> {
        let path = data_dir.join("reader.json");
        let bytes = serde_json::to_vec(self).map_err(|source| ConfigError::Json {
            path: path.clone(),
            source,
        })?;
        atomic_write(&path, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saving_again_keeps_the_run_when_the_twenty_first_run_evicts_the_oldest() {
        let dir = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let mut memory = ReaderMemory::default();
        for n in 1..=20 {
            memory.remember(n.to_string(), ReaderBookmark::default(), now);
        }
        memory.remember(
            "1".into(),
            ReaderBookmark {
                read_through: Some(140),
                ..Default::default()
            },
            now,
        );
        memory.remember("21".into(), ReaderBookmark::default(), now);
        memory.save(dir.path()).unwrap();
        let loaded = ReaderMemory::load(dir.path());
        assert_eq!(loaded.get("1", now).unwrap().read_through, Some(140));
        assert!(loaded.get("2", now).is_none());
        for n in 3..=21 {
            assert!(loaded.get(&n.to_string(), now).is_some());
        }
    }

    #[test]
    fn forgets_a_run_after_thirty_days_even_while_the_app_stays_open() {
        let now = SystemTime::now();
        let mut memory = ReaderMemory::default();
        memory.remember("run".into(), ReaderBookmark::default(), now);
        assert!(
            memory
                .get("run", now + Duration::from_secs(29 * 86400))
                .is_some()
        );
        assert!(
            memory
                .get("run", now + Duration::from_secs(31 * 86400))
                .is_none()
        );
    }

    #[test]
    fn missing_or_corrupt_reader_file_starts_empty() {
        let dir = tempfile::tempdir().unwrap();
        assert!(ReaderMemory::load(dir.path()).0.is_empty());
        fs::write(dir.path().join("reader.json"), b"[{").unwrap();
        assert!(ReaderMemory::load(dir.path()).0.is_empty());
    }
}
