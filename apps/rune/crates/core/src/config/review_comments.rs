//! The comments on diff lines that the operator hasn't sent, and the lines that a run received.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Deserializer, Serialize};
use thiserror::Error;
use tracing::info;
use uuid::Uuid;

use super::connections::server_origin;
use super::{ConfigError, atomic_write};

const MAX_SENT_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// The most lines that a comment can quote.
pub const MAX_QUOTED_LINES: u32 = 200;
/// The characters of the commit that a message shows.
pub const SHORT_COMMIT: usize = 12;

/// The folder of a local instance, or the origin of a remote one. Unlike the ID of a connection, it
/// also names an instance that no saved connection has.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct InstanceRef(String);

impl InstanceRef {
    /// `None` for a path that is empty or isn't Unicode.
    pub fn local(dir: &Path) -> Option<Self> {
        let dir = dir.to_str().filter(|dir| !dir.is_empty())?;
        Some(Self(dir.to_owned()))
    }

    /// `None` for a text that isn't the URL of a server.
    pub fn remote(url: &str) -> Option<Self> {
        server_origin(url).map(|origin| Self(origin.ascii_serialization()))
    }
}

/// A task that a member reviews on an instance.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewedTask {
    pub instance: InstanceRef,
    pub member: u64,
    pub project: String,
    pub repository: String,
    pub number: u64,
}

/// The pull request of a task that comments belong to.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewKey {
    pub task: ReviewedTask,
    pub pull: u64,
}

/// Who a comment goes to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Destination {
    Supervisor,
    /// The name stays with the comment, for when the task no longer lists the run.
    Run {
        id: String,
        name: String,
    },
}

/// `Q` is how a quote is kept: on disk or in the app.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CommentState<Q = SavedQuote> {
    Pending,
    /// A message has it with its current quote. The server can also have it with these quotes, from
    /// earlier messages.
    Sending(Vec<Q>),
    Failed(String),
    /// The server can have it with any of these quotes, one for each message whose answer didn't
    /// arrive. The comment itself moves on with its lines.
    Unconfirmed(Vec<Q>),
    /// A run received it. The supervisor's conversation holds the ones that the supervisor received.
    Sent(SystemTime),
}

impl<Q> CommentState<Q> {
    /// Whether it still belongs on screen at `now`.
    pub fn fresh(&self, now: SystemTime) -> bool {
        match self {
            Self::Sent(at) => now
                .duration_since(*at)
                .map_or(true, |age| age < MAX_SENT_AGE),
            _ => true,
        }
    }

    fn unanswered(&self) -> &[Q] {
        match self {
            Self::Sending(quotes) | Self::Unconfirmed(quotes) => quotes,
            Self::Pending | Self::Failed(_) | Self::Sent(_) => &[],
        }
    }
}

impl<Q: Clone + PartialEq> CommentState<Q> {
    /// The state once a message takes the comment along.
    pub fn sending(&self) -> Self {
        Self::Sending(self.unanswered().to_vec())
    }

    /// The state once the answer to a message with `quote` is lost.
    pub fn unconfirmed(&self, quote: &Q) -> Self {
        let mut quotes = self.unanswered().to_vec();
        if !quotes.contains(quote) {
            quotes.push(quote.clone());
        }
        Self::Unconfirmed(quotes)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiffSide {
    Old,
    New,
}

/// Why a quote or its lines can't exist.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
pub enum InvalidQuote {
    #[error("the quoted lines have no file")]
    Path,
    #[error("the quoted lines are out of order")]
    Range,
    #[error("the quote has more than {MAX_QUOTED_LINES} lines")]
    Length,
    #[error("the commit of the quote is too short")]
    Commit,
    #[error("the text of the quote doesn't have a line for each number")]
    Text,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawLines {
    path: String,
    side: DiffSide,
    from: u32,
    to: u32,
}

/// Lines on one side of a file, whether or not they can be quoted.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "RawLines")]
pub struct SavedLines {
    path: String,
    side: DiffSide,
    from: u32,
    to: u32,
}

impl SavedLines {
    pub fn new(path: String, side: DiffSide, from: u32, to: u32) -> Result<Self, InvalidQuote> {
        if path.is_empty() {
            return Err(InvalidQuote::Path);
        }
        if from == 0 || from > to {
            return Err(InvalidQuote::Range);
        }
        Ok(Self {
            path,
            side,
            from,
            to,
        })
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn side(&self) -> DiffSide {
        self.side
    }

    pub fn from(&self) -> u32 {
        self.from
    }

    pub fn to(&self) -> u32 {
        self.to
    }
}

impl TryFrom<RawLines> for SavedLines {
    type Error = InvalidQuote;

    fn try_from(raw: RawLines) -> Result<Self, InvalidQuote> {
        Self::new(raw.path, raw.side, raw.from, raw.to)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawQuote {
    lines: SavedLines,
    commit: String,
    text: String,
}

/// Lines with their text at a commit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "RawQuote")]
pub struct SavedQuote {
    lines: SavedLines,
    commit: String,
    text: String,
}

impl SavedQuote {
    pub fn new(lines: SavedLines, commit: String, text: String) -> Result<Self, InvalidQuote> {
        let count = lines.to - lines.from;
        if count >= MAX_QUOTED_LINES {
            return Err(InvalidQuote::Length);
        }
        if commit.chars().count() < SHORT_COMMIT {
            return Err(InvalidQuote::Commit);
        }
        if text.split('\n').count() != count as usize + 1 {
            return Err(InvalidQuote::Text);
        }
        Ok(Self {
            lines,
            commit,
            text,
        })
    }

    pub fn lines(&self) -> &SavedLines {
        &self.lines
    }

    pub fn commit(&self) -> &str {
        &self.commit
    }

    pub fn text(&self) -> &str {
        &self.text
    }
}

impl TryFrom<RawQuote> for SavedQuote {
    type Error = InvalidQuote;

    fn try_from(raw: RawQuote) -> Result<Self, InvalidQuote> {
        Self::new(raw.lines, raw.commit, raw.text)
    }
}

fn not_blank<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let text = String::deserialize(deserializer)?;
    if text.trim().is_empty() {
        return Err(serde::de::Error::custom("the comment has no text"));
    }
    Ok(text)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawComment {
    id: Uuid,
    destination: Destination,
    quote: SavedQuote,
    #[serde(deserialize_with = "not_blank")]
    text: String,
    state: CommentState,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "RawComment")]
pub struct SavedComment {
    pub id: Uuid,
    pub destination: Destination,
    pub quote: SavedQuote,
    pub text: String,
    pub state: CommentState,
}

impl TryFrom<RawComment> for SavedComment {
    type Error = InvalidReview;

    fn try_from(raw: RawComment) -> Result<Self, InvalidReview> {
        let sent = matches!(raw.state, CommentState::Sent(_));
        if sent && raw.destination == Destination::Supervisor {
            return Err(InvalidReview::SentToSupervisor(raw.id));
        }
        if matches!(&raw.state, CommentState::Unconfirmed(quotes) if quotes.is_empty()) {
            return Err(InvalidReview::NoMessage(raw.id));
        }
        Ok(Self {
            id: raw.id,
            destination: raw.destination,
            quote: raw.quote,
            text: raw.text,
            state: raw.state,
        })
    }
}

/// Why the selected lines can't have a comment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LinesProblem {
    TooMany,
    /// The diff leaves out lines between the first and the last one.
    Gap,
    UnknownCommit,
}

/// What an open box is for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum SavedTarget {
    Lines(SavedQuote),
    /// Lines that can't have a comment. The text waits for other ones.
    Refused {
        lines: SavedLines,
        problem: LinesProblem,
    },
    Comment(Uuid),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedDraft {
    pub target: SavedTarget,
    #[serde(deserialize_with = "not_blank")]
    pub text: String,
    pub destination: Destination,
}

#[derive(Debug, Error)]
pub enum InvalidReview {
    #[error("two comments have the ID {0}")]
    Twice(Uuid),
    #[error("the open box edits the comment {0}, which doesn't exist or went out")]
    NoComment(Uuid),
    #[error("the comment {0} is a line sent to a run, but it's for the supervisor")]
    SentToSupervisor(Uuid),
    #[error("the comment {0} is unconfirmed, but no message had it")]
    NoMessage(Uuid),
    #[error("the comments on pull request {0} of a task are there twice")]
    SamePull(u64),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawReview {
    key: ReviewKey,
    comments: Vec<SavedComment>,
    draft: Option<SavedDraft>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "RawReview")]
pub struct SavedReview {
    pub key: ReviewKey,
    pub comments: Vec<SavedComment>,
    pub draft: Option<SavedDraft>,
}

impl TryFrom<RawReview> for SavedReview {
    type Error = InvalidReview;

    fn try_from(raw: RawReview) -> Result<Self, InvalidReview> {
        let mut ids = HashSet::new();
        for SavedComment { id, .. } in &raw.comments {
            if !ids.insert(*id) {
                return Err(InvalidReview::Twice(*id));
            }
        }
        if let Some(SavedTarget::Comment(id)) = raw.draft.as_ref().map(|draft| &draft.target)
            && !raw.comments.iter().any(|comment| {
                let went_out = matches!(
                    comment.state,
                    CommentState::Sending(_) | CommentState::Sent(_)
                );
                comment.id == *id && !went_out
            })
        {
            return Err(InvalidReview::NoComment(*id));
        }
        Ok(Self {
            key: raw.key,
            comments: raw.comments,
            draft: raw.draft,
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<SavedReview>")]
pub struct ReviewComments(pub Vec<SavedReview>);

impl TryFrom<Vec<SavedReview>> for ReviewComments {
    type Error = InvalidReview;

    fn try_from(reviews: Vec<SavedReview>) -> Result<Self, InvalidReview> {
        let mut keys = HashSet::new();
        for SavedReview { key, .. } in &reviews {
            if !keys.insert(key) {
                return Err(InvalidReview::SamePull(key.pull));
            }
        }
        Ok(Self(reviews))
    }
}

/// The file of the comments.
pub(crate) struct ReviewCommentsFile {
    path: PathBuf,
    /// The file holds what the operator typed, but the app couldn't load it.
    unread: bool,
}

impl ReviewCommentsFile {
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            path: data_dir.join("review-comments.json"),
            unread: false,
        }
    }

    fn io_error(&self, source: std::io::Error) -> ConfigError {
        let path = self.path.clone();
        ConfigError::Io { path, source }
    }

    fn json_error(&self, source: serde_json::Error) -> ConfigError {
        let path = self.path.clone();
        ConfigError::Json { path, source }
    }

    pub(crate) fn load(&mut self) -> Result<ReviewComments, ConfigError> {
        let read = match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| self.json_error(error)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(ReviewComments::default()),
            Err(error) => Err(self.io_error(error)),
        };
        self.unread = read.is_err();
        let mut reviews: ReviewComments = read?;
        let now = SystemTime::now();
        let (mut expired, mut unconfirmed) = (0, 0);
        for review in &mut reviews.0 {
            let before = review.comments.len();
            review.comments.retain(|comment| comment.state.fresh(now));
            expired += before - review.comments.len();
            for comment in &mut review.comments {
                if matches!(comment.state, CommentState::Sending(_)) {
                    comment.state = comment.state.unconfirmed(&comment.quote);
                    unconfirmed += 1;
                }
            }
        }
        if expired > 0 {
            info!(expired, "Dropped old lines sent to runs");
        }
        if unconfirmed > 0 {
            info!(
                unconfirmed,
                "The app closed while it sent comments on diff lines"
            );
        }
        Ok(reviews)
    }

    /// Writes the comments. A file that didn't load is set aside first, also when it can be read by
    /// now, because `comments` doesn't hold what is in it.
    pub(crate) fn save(&mut self, comments: &ReviewComments) -> Result<(), ConfigError> {
        let bytes = serde_json::to_vec(comments).map_err(|error| self.json_error(error))?;
        if self.unread {
            self.set_aside()?;
            self.unread = false;
        }
        atomic_write(&self.path, &bytes)
    }

    fn set_aside(&self) -> Result<(), ConfigError> {
        let mut aside = self.path.with_extension("json.bad");
        let mut copies = 1;
        while fs::symlink_metadata(&aside).is_ok() {
            aside = self.path.with_extension(format!("json.bad-{copies}"));
            copies += 1;
        }
        match fs::rename(&self.path, &aside) {
            Ok(()) => {
                info!(path = %aside.display(), "Set aside the comments that didn't load");
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(self.io_error(error)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn quote() -> SavedQuote {
        let lines = SavedLines::new("src/a.rs".into(), DiffSide::New, 12, 13).unwrap();
        let text = "let a = 1;\nlet b = 2;".to_owned();
        SavedQuote::new(lines, "a91f4c82d1b20e31".into(), text).unwrap()
    }

    fn comment(state: CommentState) -> SavedComment {
        SavedComment {
            id: Uuid::new_v4(),
            destination: Destination::Run {
                id: "run-1".into(),
                name: "implement #142".into(),
            },
            quote: quote(),
            text: "Why two?".into(),
            state,
        }
    }

    fn saved(comments: Vec<SavedComment>, draft: Option<SavedDraft>) -> ReviewComments {
        ReviewComments(vec![SavedReview {
            key: ReviewKey {
                task: ReviewedTask {
                    instance: InstanceRef::remote("https://usine.example").unwrap(),
                    member: 1,
                    project: "core".into(),
                    repository: "acme/core".into(),
                    number: 142,
                },
                pull: 188,
            },
            comments,
            draft,
        }])
    }

    fn load(dir: &tempfile::TempDir) -> Result<ReviewComments, ConfigError> {
        ReviewCommentsFile::new(dir.path()).load()
    }

    fn save(dir: &tempfile::TempDir, comments: &ReviewComments) {
        let mut file = ReviewCommentsFile::new(dir.path());
        file.save(comments).unwrap();
    }

    /// Without the reset, a comment of the last run of the app shows `Sending…` for ever.
    /// Without the earlier quote, the note of an earlier message doesn't replace the comment.
    /// Without the draft, a restart loses what the operator was typing.
    #[test]
    fn a_restart_keeps_typed_work_and_doubts_a_comment_that_was_being_sent() {
        let dir = tempfile::tempdir().unwrap();
        let pending = comment(CommentState::Pending);
        let lines = SavedLines::new("src/a.rs".into(), DiffSide::New, 9, 10).unwrap();
        let text = quote().text().to_owned();
        let earlier = SavedQuote::new(lines, "0c5d7e9fa1b2".into(), text).unwrap();
        let sending = comment(CommentState::Sending(vec![earlier.clone()]));
        let draft = SavedDraft {
            target: SavedTarget::Comment(pending.id),
            text: "Why two of th".into(),
            destination: Destination::Supervisor,
        };
        let before = saved(vec![pending.clone(), sending.clone()], Some(draft.clone()));
        save(&dir, &before);
        let unconfirmed = SavedComment {
            state: CommentState::Unconfirmed(vec![earlier, sending.quote.clone()]),
            ..sending
        };
        assert_eq!(
            load(&dir).unwrap(),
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
        save(
            &dir,
            &saved(vec![recent.clone(), pending.clone(), old], None),
        );
        assert_eq!(load(&dir).unwrap(), saved(vec![recent, pending], None));
    }

    /// Catches a save that overwrites the comments of a file that didn't load, also when the file
    /// can be read again by then, or when it can't be set aside.
    #[test]
    fn a_file_that_did_not_load_is_set_aside_before_the_next_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("review-comments.json");
        let before = saved(vec![comment(CommentState::Pending)], None);
        let bytes = serde_json::to_vec(&before).unwrap();
        // A folder in its place is a file that can't be read, also for the superuser.
        fs::create_dir(&path).unwrap();
        let mut file = ReviewCommentsFile::new(dir.path());
        assert!(file.load().is_err());
        fs::remove_dir(&path).unwrap();
        fs::write(&path, &bytes).unwrap();

        let after = saved(vec![comment(CommentState::Pending)], None);
        file.save(&after).unwrap();
        file.save(&after).unwrap();
        let aside = |name: &str| fs::read(dir.path().join(name)).unwrap();
        assert_eq!(aside("review-comments.json.bad"), bytes);
        assert_eq!(load(&dir).unwrap(), after);

        fs::write(&path, b"[{").unwrap();
        assert!(file.load().is_err());
        file.save(&after).unwrap();
        assert_eq!(aside("review-comments.json.bad"), bytes);
        assert_eq!(aside("review-comments.json.bad-1"), b"[{");
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_set_aside_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("review-comments.json");
        fs::write(&path, b"[{").unwrap();
        let mut file = ReviewCommentsFile::new(dir.path());
        assert!(file.load().is_err());
        file.path = dir.path().join("review-comments.json").join("moved");
        assert!(file.save(&ReviewComments::default()).is_err());
        file.path = path.clone();
        assert_eq!(fs::read(&path).unwrap(), b"[{");
        file.save(&ReviewComments::default()).unwrap();
        assert!(dir.path().join("review-comments.json.bad").exists());
    }

    /// Catches a file that puts a comment on lines that no diff has, or that hides a mistake.
    #[test]
    fn a_file_with_an_impossible_comment_does_not_load() {
        let draft = SavedDraft {
            target: SavedTarget::Lines(quote()),
            text: "Why".into(),
            destination: Destination::Supervisor,
        };
        let valid = saved(vec![comment(CommentState::Pending)], Some(draft));
        let valid = serde_json::to_value(valid).unwrap();
        let reads = |file: &Value| serde_json::from_value::<ReviewComments>(file.clone()).is_ok();
        assert!(reads(&valid));
        let once = &valid[0]["comments"][0];
        let twice = json!([once, once]);
        let mut sent = valid[0].clone();
        sent["comments"][0]["state"] = json!(CommentState::<SavedQuote>::Sent(SystemTime::now()));
        assert!(reads(&json!([sent])));
        let mut to_supervisor = sent.clone();
        to_supervisor["comments"][0]["destination"] = json!("Supervisor");
        sent["draft"]["target"] = json!({"Comment": sent["comments"][0]["id"]});
        let line_zero = json!({"path": "a", "side": "New", "from": 0, "to": 1});
        let changes: [(&str, Value); 15] = [
            ("", json!([valid[0], valid[0]])),
            ("/0", to_supervisor),
            ("/0", sent),
            ("/0/comments", twice),
            ("/0/comments/0/quote/lines/from", json!(14)),
            ("/0/comments/0/quote/lines", line_zero),
            ("/0/comments/0/quote/lines/to", json!(14)),
            ("/0/comments/0/quote/lines/path", json!("")),
            ("/0/comments/0/quote/commit", json!("")),
            ("/0/comments/0/text", json!(" ")),
            ("/0/draft/target/Lines/text", json!("")),
            ("/0/draft/target", json!({"Comment": Uuid::new_v4()})),
            (
                "/0/draft/target",
                json!({"Refused": {"problem": "TooMany",
                    "lines": {"path": "a", "side": "New", "from": 9, "to": 1}}}),
            ),
            ("/0/comments/0/state", json!("Held")),
            ("/0/comments/0/state", json!({"Unconfirmed": []})),
        ];
        for (at, value) in changes {
            let mut file = valid.clone();
            *file.pointer_mut(at).unwrap() = value.clone();
            assert!(!reads(&file), "{at} = {value}");
        }
        let objects = [
            "/0",
            "/0/key",
            "/0/key/task",
            "/0/comments/0",
            "/0/comments/0/destination/Run",
            "/0/comments/0/quote",
            "/0/comments/0/quote/lines",
            "/0/draft",
        ];
        for at in objects {
            let mut file = valid.clone();
            file.pointer_mut(at).unwrap()["extra"] = json!(1);
            assert!(!reads(&file), "an unknown field in {at}");
        }
        let long = SavedLines::new("a".into(), DiffSide::New, 1, 201).unwrap();
        let text = "\n".repeat(200);
        assert_eq!(
            SavedQuote::new(long, "a91f4c82d1b2".into(), text),
            Err(InvalidQuote::Length)
        );
    }

    /// Catches an instance that gets another member's comments because two addresses look alike, or
    /// that loses its own because the address is spelled another way.
    #[test]
    fn an_instance_is_its_folder_or_its_origin() {
        let remote = |url: &str| InstanceRef::remote(url);
        assert_eq!(
            remote("https://Usine.example/"),
            remote("https://usine.example:443")
        );
        assert_ne!(
            remote("https://usine.example"),
            remote("http://usine.example")
        );
        assert_eq!(remote("usine.example"), None);
        assert_eq!(InstanceRef::local(Path::new("")), None);
        assert_ne!(
            InstanceRef::local(Path::new("/a")),
            InstanceRef::local(Path::new("/b"))
        );
    }
}
