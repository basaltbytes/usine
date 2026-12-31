//! What a user reads when a script fails.

use rune_psychoscript::{ErrorKind, LogLevel, ScriptError};
use usine_rune_core::plugins::{ScriptCode, one_line};

/// The name of the host's own code in the engine's traces.
pub(super) const HOST_FILE: &str = "usine:host";

/// The name of the engine's own code there.
const ENGINE_FILE: &str = "=rune-psychoscript";

const TRACE: &str = "\n    at ";
const FIRST_FRAME: &str = "    at ";

/// The longest text of a toast about a script, and of an error in **Desktop plugins**. The window
/// lays out the whole of both.
const MAX_NOTICE: usize = 200;
const MAX_PROBLEM: usize = 500;

/// A limit that ends a script's engine for good.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Limit {
    Time,
    Memory,
}

impl Limit {
    pub fn of(kind: ErrorKind) -> Option<Self> {
        match kind {
            ErrorKind::Timeout => Some(Self::Time),
            ErrorKind::Memory => Some(Self::Memory),
            _ => None,
        }
    }

    pub fn kind(self) -> ErrorKind {
        match self {
            Self::Time => ErrorKind::Timeout,
            Self::Memory => ErrorKind::Memory,
        }
    }

    pub fn words(self) -> &'static str {
        match self {
            Self::Time => "it ran for too long",
            Self::Memory => "out of memory",
        }
    }
}

/// What a toast about a script says. A script can supply any part of it.
pub(super) fn notice(text: &str) -> String {
    one_line(text, MAX_NOTICE)
}

/// What **Desktop plugins** says about a script that fails, with its place. A script, a manifest,
/// or a path can supply any part of it.
pub(super) fn cut_problem(text: &str) -> String {
    one_line(text, MAX_PROBLEM)
}

/// What a script threw while it drew a card or a row.
pub(super) enum Thrown {
    /// An `Error`, with its class and its message as `text`. `header` is what the engine writes for
    /// them before the frames in `stack`, and differs when the one or the other has a getter.
    Error {
        header: String,
        text: String,
        stack: String,
    },
    /// The text of any other value.
    Value(String),
}

impl Thrown {
    /// The words of the script, with the place in it that the stack of an `Error` names.
    pub fn describe(&self, code: &ScriptCode) -> String {
        let (header, text, stack) = match self {
            Self::Error {
                header,
                text,
                stack,
            } => (header, text, stack),
            Self::Value(text) => return cut_problem(text),
        };
        let place = own_trace(header, stack).and_then(|trace| place_in(trace, code));
        let message = plain(text);
        cut_problem(&match place {
            Some((file, line)) => format!("{file}:{line}: {message}"),
            None => message,
        })
    }
}

/// The error with its place in the script, such as `init.js:12: total is not defined`.
pub(super) fn describe(error: &ScriptError, code: &ScriptCode) -> String {
    if let Some(limit) = Limit::of(error.kind) {
        return limit.words().to_owned();
    }
    let text = error.message.trim();
    let (message, trace) = match text.split_once(TRACE) {
        Some((message, trace)) => (message, Some(trace)),
        None => (text, None),
    };
    // A file that doesn't compile starts its message with its path.
    let own_file = code.files().keys().find_map(|file| {
        Some((
            file.as_str(),
            message.strip_prefix(file)?.strip_prefix(':')?,
        ))
    });
    let (file, message) = own_file.map_or((None, message), |(file, rest)| (Some(file), rest));
    let (message, line) = split_place(message.trim());

    let in_trace = trace.and_then(|trace| place_in(trace, code));
    let message = message
        .split_once(". Code must be")
        .map_or(message, |(message, _)| message);
    let message = plain(message);
    cut_problem(&match in_trace.or(file.zip(line)) {
        Some((file, line)) => format!("{file}:{line}: {message}"),
        None => match file {
            Some(file) => format!("{file}: {message}"),
            None => message,
        },
    })
}

/// The frames of an `Error` that has `header` as its class and message.
///
/// The header comes first in the stack, and can quote the stack of another error. Once the script
/// changed the one or the other, nothing tells the quoted frames from those of the error, so this
/// returns `None`. A script can still leave out the header, as long as that quotes no stack.
fn own_trace<'a>(header: &str, stack: &'a str) -> Option<&'a str> {
    match stack.strip_prefix(header) {
        Some(trace) => trace.strip_prefix(TRACE),
        None if header.contains(TRACE) => None,
        None => stack.strip_prefix(FIRST_FRAME),
    }
}

/// The first place of `trace` that is in the script.
fn place_in<'a>(trace: &str, code: &'a ScriptCode) -> Option<(&'a str, u32)> {
    let mut frames = trace.split(TRACE).filter_map(Frame::read);
    frames.find_map(|frame| {
        let files = code.files().keys().map(String::as_str);
        // The names of the function and of the file can both have parentheses.
        let file = files
            .filter(|file| frame.is_in(file))
            .max_by_key(|f| f.len());
        Some((file?, frame.line))
    })
}

/// One line of a trace, such as `total (init.js:12:3)`, or `init.js:12:3` outside a function.
struct Frame<'a> {
    /// What is before the line, such as `total (init.js`.
    head: &'a str,
    has_function: bool,
    line: u32,
}

impl<'a> Frame<'a> {
    /// The lines of the source can follow the last frame.
    fn read(frame: &'a str) -> Option<Self> {
        let frame = frame.trim().lines().next()?;
        let frame = frame.strip_prefix("async ").unwrap_or(frame);
        let place = frame.strip_suffix(')');
        let (head, _column) = place.unwrap_or(frame).rsplit_once(':')?;
        let (head, line) = head.rsplit_once(':')?;
        Some(Self {
            head,
            has_function: place.is_some(),
            line: line.parse().ok()?,
        })
    }

    fn is_in(&self, file: &str) -> bool {
        if self.has_function {
            let function = self.head.strip_suffix(file);
            function.is_some_and(|function| function.ends_with(" ("))
        } else {
            self.head == file
        }
    }
}

/// Splits the place from `Unexpected token (12:3)`, or from `12:3: Unexpected token`.
fn split_place(message: &str) -> (&str, Option<u32>) {
    let line_of = |place: &str| {
        let (line, column) = place.split_once(':')?;
        column.parse::<u32>().ok()?;
        line.parse::<u32>().ok()
    };
    let behind = message
        .strip_suffix(')')
        .and_then(|rest| rest.rsplit_once(" ("))
        .and_then(|(message, place)| Some((message, line_of(place)?)));
    let place = behind.or_else(|| {
        let (place, message) = message.split_once(": ")?;
        Some((message, line_of(place)?))
    });
    place.map_or((message, None), |(message, line)| (message, Some(line)))
}

/// The message without the name of its class, in the words that other engines use.
fn plain(message: &str) -> String {
    let message = name_unknown(message);
    let message = match message.split_once(": ") {
        Some((class, rest)) if is_class(class) => rest,
        _ => &message,
    };
    message.strip_suffix('.').unwrap_or(message).to_owned()
}

/// Writes the engine's `ReferenceError: Unknown identifier 'total'.` as `ReferenceError: total is
/// not defined`. Any other text stays, also one that quotes such an error.
fn name_unknown(text: &str) -> String {
    const REJECTED: &str = "Unhandled promise rejection: ";
    let (rejected, error) = match text.strip_prefix(REJECTED) {
        Some(error) => (REJECTED, error),
        None => ("", text),
    };
    let unknown = error.strip_prefix("ReferenceError: Unknown identifier '");
    match unknown.and_then(|unknown| unknown.split_once("'.")) {
        Some((name, rest)) => format!("{rejected}ReferenceError: {name} is not defined{rest}"),
        None => text.to_owned(),
    }
}

fn is_class(name: &str) -> bool {
    name.ends_with("Error") && name.chars().all(|c| c.is_ascii_alphanumeric())
}

/// What the engine or the app says, as an entry of the log in the words of the toasts, or `None`
/// when the user has no use for it.
pub(super) fn log_line(level: LogLevel, text: &str) -> Option<String> {
    let is_reload = level == LogLevel::Info && text.starts_with("reloaded in ");
    (!is_reload).then(|| name_unknown(&without_own_frames(text)))
}

/// Leaves out the frames of the engine and the host, also in a group of the console, which indents
/// them.
pub(super) fn without_own_frames(text: &str) -> String {
    let is_ours = |line: &str| {
        let place = line.trim_start().strip_prefix("at ").and_then(Frame::read);
        place.is_some_and(|frame| {
            [HOST_FILE, ENGINE_FILE]
                .iter()
                .any(|file| frame.is_in(file))
        })
    };
    let lines = text.split('\n').filter(|line| !is_ours(line));
    lines.collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches an error that names a file of the host, or no file at all.
    #[test]
    fn an_error_names_the_file_and_the_line_of_the_script() {
        let files = ["init.js", "views/a.tsx"].map(|file| (file.to_owned(), String::new()));
        let code = ScriptCode::new(&["init.js"], files.into()).expect("the script");
        let runtime = ErrorKind::Runtime;
        for (kind, message, expected) in [
            (
                runtime,
                "ReferenceError: Unknown identifier 'total'.\n    at f (init.js:3:23)\n    at <anonymous> (init.js:4:1)",
                "init.js:3: total is not defined",
            ),
            (
                runtime,
                "TypeError: There is no slot \"menu\"\n    at check (usine:host:5:1)\n    at <anonymous> (init.js:7:1)",
                "init.js:7: There is no slot \"menu\"",
            ),
            (
                ErrorKind::Syntax,
                "init.js: SyntaxError: Unexpected token '='. Code must be plain JavaScript written as a program body.\n    at init.js:2:7\n\n  1 | const one = 1;\n> 2 | const = 2;\n    |       ^",
                "init.js:2: Unexpected token '='",
            ),
            (
                ErrorKind::Syntax,
                "views/a.tsx: unclosed tag (9:4)",
                "views/a.tsx:9: unclosed tag",
            ),
            (
                ErrorKind::Syntax,
                "init.js: 6:1: Unexpected token",
                "init.js:6: Unexpected token",
            ),
            (
                runtime,
                "Error: init.js has no handler for the command open\n    at adopt (usine:host:5:1)",
                "init.js has no handler for the command open",
            ),
            (ErrorKind::Timeout, "The program ran", "it ran for too long"),
        ] {
            let error = ScriptError::new(kind, message);
            assert_eq!(describe(&error, &code), expected);
        }
    }
}
