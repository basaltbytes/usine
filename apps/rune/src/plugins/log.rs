//! What a script wrote, and what the app says about it, for **Desktop plugins**.

use std::collections::VecDeque;
use std::hash::{DefaultHasher, Hash, Hasher};

use chrono::{DateTime, Local, Utc};
use rune_psychoscript::LogLevel;

use super::faults::{log_line, without_own_frames};

/// How many entries stay, and how long each can be.
const MAX_LINES: usize = 200;
const MAX_CHARS: usize = 2_000;

pub(super) type Clock = fn() -> DateTime<Utc>;

pub(crate) struct ScriptLog {
    lines: VecDeque<ScriptLine>,
    /// The time of an entry that comes now. A test can set another clock.
    pub(super) clock: Clock,
}

impl Default for ScriptLog {
    fn default() -> Self {
        Self {
            lines: VecDeque::new(),
            clock: || rune::time::system_now().into(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct ScriptLine {
    pub level: LogLevel,
    /// The start of what was written.
    pub text: String,
    /// Tells apart entries that differ only behind the end of `text`.
    fingerprint: u64,
    /// How many times in a row the script or the app wrote this.
    pub count: usize,
    /// When that was last.
    last: DateTime<Utc>,
}

impl ScriptLine {
    /// Says how often the entry came and when it last did, such as `×89, last at 14:05:09`.
    /// Returns `None` for an entry that came once.
    pub(crate) fn repeats(&self) -> Option<String> {
        let last = self.last.with_timezone(&Local).format("%H:%M:%S");
        (self.count > 1).then(|| format!("×{}, last at {last}", self.count))
    }
}

impl ScriptLog {
    /// Adds what the engine or the app says, or counts it when the last entry says the same. Returns
    /// whether the log has a new entry.
    pub(super) fn push(&mut self, level: LogLevel, text: &str) -> bool {
        log_line(level, text).is_some_and(|text| self.add(level, &text))
    }

    /// Adds what the script writes, in its own words, or counts it as [`Self::push`] does.
    pub(super) fn print(&mut self, level: LogLevel, text: &str) {
        let text = without_own_frames(text);
        self.add(level, &text);
    }

    /// Adds what the app can say again in every frame.
    pub(super) fn push_once(&mut self, level: LogLevel, text: &str) {
        let Some(text) = log_line(level, text) else {
            return;
        };
        let fingerprint = fingerprint(&text);
        if !self.lines.iter().any(|l| l.fingerprint == fingerprint) {
            self.add(level, &text);
        }
    }

    fn add(&mut self, level: LogLevel, text: &str) -> bool {
        let at = (self.clock)();
        let fingerprint = fingerprint(text);
        if let Some(line) = self.lines.back_mut()
            && line.level == level
            && line.fingerprint == fingerprint
        {
            line.count += 1;
            line.last = at;
            return false;
        }
        if self.lines.len() == MAX_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(ScriptLine {
            level,
            text: text.chars().take(MAX_CHARS).collect(),
            fingerprint,
            count: 1,
            last: at,
        });
        true
    }

    pub(super) fn lines(&self) -> Vec<ScriptLine> {
        self.lines.iter().cloned().collect()
    }

    pub(super) fn clear(&mut self) {
        self.lines.clear();
    }
}

fn fingerprint(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}
