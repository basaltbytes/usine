//! The comments on diff lines that the operator hasn't sent, and the lines that a run received.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{ConfigError, atomic_write};

const MAX_SENT_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// The pull request of a task that comments belong to.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ReviewKey {
    pub connection: String,
    pub project: String,
    pub repository: String,
    pub task: u64,
    pub pull: u64,
}

/// Who a comment goes to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Destination {
    Supervisor,
    /// The name stays with the comment, for when the task no longer lists the run.
    Run {
        id: String,
        name: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CommentState {
    Pending,
    Sending,
    Failed(String),
    /// The connection closed before the server answered.
    Unconfirmed,
    /// A run received it. The supervisor's conversation holds the ones that the supervisor received.
    Sent(SystemTime),
}

impl CommentState {
    /// Whether it still belongs on screen at `now`.
    pub fn fresh(&self, now: SystemTime) -> bool {
        match self {
            Self::Sent(at) => now
                .duration_since(*at)
                .map_or(true, |age| age < MAX_SENT_AGE),
            _ => true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiffSide {
    Old,
    New,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedQuote {
    pub path: String,
    pub side: DiffSide,
    pub from: u32,
    pub to: u32,
    pub commit: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedComment {
    pub id: Uuid,
    pub destination: Destination,
    pub quote: SavedQuote,
    pub text: String,
    pub state: CommentState,
}

/// What an open box is for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SavedTarget {
    Lines(SavedQuote),
    Comment(Uuid),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedDraft {
    pub target: SavedTarget,
    pub text: String,
    pub destination: Destination,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedReview {
    pub key: ReviewKey,
    pub comments: Vec<SavedComment>,
    pub draft: Option<SavedDraft>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewComments(pub Vec<SavedReview>);

impl ReviewComments {
    fn path(data_dir: &Path) -> PathBuf {
        data_dir.join("review-comments.json")
    }

    fn read(path: &Path) -> Result<Self, ConfigError> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Self::default()),
            Err(source) => {
                let path = path.to_path_buf();
                return Err(ConfigError::Io { path, source });
            }
        };
        serde_json::from_slice(&bytes).map_err(|source| ConfigError::Json {
            path: path.to_path_buf(),
            source,
        })
    }

    pub(crate) fn load(data_dir: &Path) -> Result<Self, ConfigError> {
        let mut reviews = Self::read(&Self::path(data_dir))?;
        let now = SystemTime::now();
        for review in &mut reviews.0 {
            review.comments.retain(|comment| comment.state.fresh(now));
            for comment in &mut review.comments {
                if comment.state == CommentState::Sending {
                    comment.state = CommentState::Unconfirmed;
                }
            }
        }
        Ok(reviews)
    }

    /// Sets a file that can't be read aside before it writes: the operator typed what it holds.
    pub(crate) fn save(&self, data_dir: &Path) -> Result<(), ConfigError> {
        let path = Self::path(data_dir);
        if Self::read(&path).is_err() {
            fs::rename(&path, data_dir.join("review-comments.json.bad")).map_err(|source| {
                ConfigError::Io {
                    path: path.clone(),
                    source,
                }
            })?;
        }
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

    fn comment(state: CommentState) -> SavedComment {
        SavedComment {
            id: Uuid::new_v4(),
            destination: Destination::Run {
                id: "run-1".into(),
                name: "implement #142".into(),
            },
            quote: SavedQuote {
                path: "src/a.rs".into(),
                side: DiffSide::New,
                from: 12,
                to: 13,
                commit: "a91f4c82d1b20e31".into(),
                text: "let a = 1;\nlet b = 2;".into(),
            },
            text: "Why two?".into(),
            state,
        }
    }

    fn saved(comments: Vec<SavedComment>, draft: Option<SavedDraft>) -> ReviewComments {
        ReviewComments(vec![SavedReview {
            key: ReviewKey {
                connection: "local".into(),
                project: "core".into(),
                repository: "acme/core".into(),
                task: 142,
                pull: 188,
            },
            comments,
            draft,
        }])
    }

    /// Without the reset, a comment of the last run of the app shows `Sending…` for ever.
    /// Without the draft, a restart loses what the operator was typing.
    #[test]
    fn a_restart_keeps_typed_work_and_doubts_a_comment_that_was_being_sent() {
        let dir = tempfile::tempdir().unwrap();
        let pending = comment(CommentState::Pending);
        let sending = comment(CommentState::Sending);
        let draft = SavedDraft {
            target: SavedTarget::Comment(pending.id),
            text: "Why two of th".into(),
            destination: Destination::Supervisor,
        };
        saved(vec![pending.clone(), sending.clone()], Some(draft.clone()))
            .save(dir.path())
            .unwrap();
        let unconfirmed = SavedComment {
            state: CommentState::Unconfirmed,
            ..sending
        };
        assert_eq!(
            ReviewComments::load(dir.path()).unwrap(),
            saved(vec![pending, unconfirmed], Some(draft))
        );
    }

    #[test]
    fn only_a_line_sent_to_a_run_expires() {
        let dir = tempfile::tempdir().unwrap();
        let day = Duration::from_secs(24 * 60 * 60);
        let now = SystemTime::now();
        let recent = comment(CommentState::Sent(now - 29 * day));
        let pending = comment(CommentState::Pending);
        let old = comment(CommentState::Sent(now - 31 * day));
        saved(vec![recent.clone(), pending.clone(), old], None)
            .save(dir.path())
            .unwrap();
        assert_eq!(
            ReviewComments::load(dir.path()).unwrap(),
            saved(vec![recent, pending], None)
        );
    }

    /// Catches a first save that overwrites the comments of a file that didn't load.
    #[test]
    fn an_unreadable_file_is_set_aside_before_the_first_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("review-comments.json");
        fs::write(&path, b"[{\"key\":").unwrap();
        assert!(ReviewComments::load(dir.path()).is_err());

        let comments = saved(vec![comment(CommentState::Pending)], None);
        comments.save(dir.path()).unwrap();
        comments.save(dir.path()).unwrap();
        assert_eq!(
            fs::read(dir.path().join("review-comments.json.bad")).unwrap(),
            b"[{\"key\":"
        );
        assert_eq!(ReviewComments::load(dir.path()).unwrap(), comments);
    }
}
