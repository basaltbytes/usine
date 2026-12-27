//! What a script wrote, and what the app says about it, for **Desktop plugins**.

use std::collections::VecDeque;

use chrono::{DateTime, Local, Utc};
use rune_psychoscript::LogLevel;

use super::faults::log_line;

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
    pub text: String,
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
    /// Adds `text`, or counts it when it is what the last entry says.
    pub(super) fn push(&mut self, level: LogLevel, text: &str) {
        let Some(text) = log_line(level, text) else {
            return;
        };
        let text: String = text.chars().take(MAX_CHARS).collect();
        let last = rune::time::system_now().into();
        if let Some(line) = self.lines.back_mut()
            && line.level == level
            && line.text == text
        {
            line.count += 1;
            line.last = last;
            return;
        }
        if self.lines.len() == MAX_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(ScriptLine {
            level,
            text,
            count: 1,
            last,
        });
    }

    /// Adds an entry that can come back in every frame.
    pub(super) fn push_once(&mut self, level: LogLevel, text: &str) {
        if !self.lines.iter().any(|line| line.text == text) {
            self.push(level, text);
        }
    }

    pub(super) fn lines(&self) -> Vec<ScriptLine> {
        self.lines.iter().cloned().collect()
    }

    pub(super) fn clear(&mut self) {
        self.lines.clear();
    }
}
