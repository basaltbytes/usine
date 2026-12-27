//! What a script wrote, and what the app says about it, for **Desktop plugins**.

use std::collections::VecDeque;
use std::hash::{DefaultHasher, Hash, Hasher};

use chrono::{DateTime, Local, Utc};
use rune_psychoscript::LogLevel;

use super::faults::{log_line, without_own_frames};

/// How many entries stay, and how long each can be.
const MAX_LINES: usize = 200;
const MAX_CHARS: usize = 2_000;

#[derive(Default)]
pub(crate) struct ScriptLog {
    lines: VecDeque<ScriptLine>,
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
    /// Adds what the engine or the app says, or counts it when the last entry says the same.
    pub(super) fn push(&mut self, level: LogLevel, text: &str) {
        if let Some(text) = log_line(level, text) {
            self.add(level, &text, rune::time::system_now().into());
        }
    }

    /// Adds what the script writes, in its own words, or counts it as [`Self::push`] does.
    pub(super) fn print(&mut self, level: LogLevel, text: &str) {
        let text = without_own_frames(text);
        self.add(level, &text, rune::time::system_now().into());
    }

    /// Adds what the app can say again in every frame.
    pub(super) fn push_once(&mut self, level: LogLevel, text: &str) {
        let Some(text) = log_line(level, text) else {
            return;
        };
        let fingerprint = fingerprint(&text);
        if !self.lines.iter().any(|l| l.fingerprint == fingerprint) {
            self.add(level, &text, rune::time::system_now().into());
        }
    }

    fn add(&mut self, level: LogLevel, text: &str, at: DateTime<Utc>) {
        let fingerprint = fingerprint(text);
        if let Some(line) = self.lines.back_mut()
            && line.level == level
            && line.fingerprint == fingerprint
        {
            line.count += 1;
            line.last = at;
            return;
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

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn at(second: u32) -> DateTime<Utc> {
        let time = Local.with_ymd_and_hms(2026, 1, 5, 14, 5, second);
        time.single().expect("a time").to_utc()
    }

    /// Catches a count with the time of the first entry, and entries that become one although their
    /// level or the end of a long text differs.
    #[test]
    fn only_equal_entries_in_a_row_share_a_count_and_the_last_time() {
        let mut log = ScriptLog::default();
        for second in [1, 2, 9] {
            log.add(LogLevel::Warn, "slow", at(second));
        }
        log.add(LogLevel::Error, "slow", at(10));
        let long = "x".repeat(MAX_CHARS);
        for (end, second) in [("1", 11), ("2", 12), ("2", 13)] {
            log.add(LogLevel::Info, &format!("{long}{end}"), at(second));
        }
        let lines = log.lines();
        let repeats: Vec<_> = lines.iter().map(ScriptLine::repeats).collect();
        let last = |repeats: &str| Some(repeats.to_owned());
        let expected = [
            last("×3, last at 14:05:09"),
            None,
            None,
            last("×2, last at 14:05:13"),
        ];
        assert_eq!(repeats, expected);
        assert!(lines[2..].iter().all(|line| line.text == long));
    }

    /// Catches a log that grows for as long as a script writes, and one that drops its new entries.
    #[test]
    fn the_newest_entries_push_out_the_oldest() {
        let mut log = ScriptLog::default();
        for entry in 0..=MAX_LINES {
            log.add(LogLevel::Info, &entry.to_string(), at(0));
        }
        let lines = log.lines();
        assert_eq!(lines.len(), MAX_LINES);
        assert_eq!(lines[0].text, "1");
        assert_eq!(lines[MAX_LINES - 1].text, MAX_LINES.to_string());
    }
}
