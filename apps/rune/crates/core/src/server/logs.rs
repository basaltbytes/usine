//! Server log file rotation, secret redaction, ring buffer streaming, and error summaries.

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::commands::{BackendEvent, EventSink, LogLine, LogStream};
use crate::server::ServerError;

/// Maximum number of recent server log lines kept in memory.
pub const LOG_RING_CAPACITY: usize = 400;

/// Maximum `server.log` size in bytes before startup rotation (`5 MiB`).
pub const MAX_LOG_FILE_BYTES: u64 = 5 * 1024 * 1024;

/// Sanitizes secret fragments (`#link=`, `usine_session=`, `Bearer ` case-insensitively)
/// before logging or display.
pub fn sanitize_log_line(line: &str) -> String {
    let step1 = redact_after_marker(line, "#link=", false, |c| {
        c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '>' | ']' | '&')
    });
    let step2 = redact_after_marker(&step1, "usine_session=", false, |c| {
        c.is_whitespace() || matches!(c, ';' | '"' | '\'' | ',' | ')')
    });
    redact_after_marker(&step2, "Bearer ", true, |c| {
        c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';')
    })
}

/// Sanitizes a line of a command that signs an agent in: also removes web addresses, which carry the
/// state of the sign-in, and its parameters outside an address.
pub(crate) fn hide_sign_in(line: &str) -> String {
    let ends = |c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '&' | ',' | ')' | '>');
    let address = |c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '>');
    let line = ["https://", "http://"]
        .iter()
        .fold(sanitize_log_line(line), |line, marker| {
            redact_after_marker(&line, marker, true, address)
        });
    ["state=", "challenge=", "verifier=", "code=", "token="]
        .iter()
        .fold(line, |line, marker| {
            redact_after_marker(&line, marker, true, ends)
        })
}

fn find_ascii_marker(haystack: &str, needle: &str, ignore_ascii_case: bool) -> Option<usize> {
    if !ignore_ascii_case {
        return haystack.find(needle);
    }
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    for idx in 0..=(h.len() - n.len()) {
        if haystack.is_char_boundary(idx)
            && haystack.is_char_boundary(idx + n.len())
            && h[idx..idx + n.len()].eq_ignore_ascii_case(n)
        {
            return Some(idx);
        }
    }
    None
}

fn redact_after_marker<F>(
    input: &str,
    marker: &str,
    ignore_ascii_case: bool,
    is_delimiter: F,
) -> String
where
    F: Fn(char) -> bool,
{
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = find_ascii_marker(rest, marker, ignore_ascii_case) {
        out.push_str(&rest[..pos + marker.len()]);
        let after = &rest[pos + marker.len()..];
        let token_len = after.find(&is_delimiter).unwrap_or(after.len());
        if token_len > 0 {
            out.push_str("[REDACTED]");
        }
        rest = &after[token_len..];
    }
    out.push_str(rest);
    out
}

pub(crate) struct RotatingLogFile {
    path: PathBuf,
    file: Option<File>,
    written_bytes: u64,
}

impl RotatingLogFile {
    fn write_line(&mut self, prefix: &str, clean: &str) {
        let entry = format!("[{prefix}] {clean}\n");
        let entry_len = entry.len() as u64;
        if self.written_bytes.saturating_add(entry_len) > MAX_LOG_FILE_BYTES {
            self.rotate();
        }
        if let Some(file) = self.file.as_mut() {
            if let Err(err) = file.write_all(entry.as_bytes()) {
                debug!(error = %err, "Failed to append line to server.log");
            } else {
                self.written_bytes = self.written_bytes.saturating_add(entry_len);
            }
        }
    }

    fn rotate(&mut self) {
        self.file = None;
        let rotated = self.path.with_extension("log.1");
        if let Err(err) = fs::rename(&self.path, &rotated) {
            warn!(
                path = %self.path.display(),
                error = %err,
                "Failed to rotate oversized server.log; truncating instead"
            );
            if let Err(trunc_err) = fs::write(&self.path, b"") {
                warn!(
                    path = %self.path.display(),
                    error = %trunc_err,
                    "Failed to truncate server.log"
                );
            }
        }
        match OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            Ok(file) => {
                self.file = Some(file);
                self.written_bytes = 0;
            }
            Err(err) => {
                warn!(
                    path = %self.path.display(),
                    error = %err,
                    "Failed to reopen rotated server.log"
                );
            }
        }
    }
}

pub(crate) fn open_rotated_log_file(
    path: &Path,
) -> Result<Arc<Mutex<RotatingLogFile>>, ServerError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| ServerError::LogIo {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    let mut initial_bytes = 0u64;
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > MAX_LOG_FILE_BYTES {
            let rotated = path.with_extension("log.1");
            if let Err(err) = fs::rename(path, &rotated) {
                warn!(
                    path = %path.display(),
                    error = %err,
                    "Failed to rotate oversized server.log; truncating instead"
                );
                if let Err(trunc_err) = fs::write(path, b"") {
                    warn!(path = %path.display(), error = %trunc_err, "Failed to truncate server.log");
                }
            } else {
                info!(
                    rotated = %rotated.display(),
                    previous_bytes = meta.len(),
                    "Rotated oversized server.log"
                );
            }
        } else {
            initial_bytes = meta.len();
        }
    }

    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|source| ServerError::LogIo {
            path: path.to_path_buf(),
            source,
        })?;
    Ok(Arc::new(Mutex::new(RotatingLogFile {
        path: path.to_path_buf(),
        file: Some(file),
        written_bytes: initial_bytes,
    })))
}

pub(crate) fn spawn_log_reader<R>(
    stream: R,
    kind: LogStream,
    buffer: Arc<Mutex<VecDeque<LogLine>>>,
    log_file: Arc<Mutex<RotatingLogFile>>,
    sink: Option<Arc<dyn EventSink>>,
    clean: fn(&str) -> String,
) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(raw_line)) = lines.next_line().await {
            let clean = clean(&raw_line);
            let entry = LogLine {
                stream: kind,
                text: clean.clone(),
            };

            if let Ok(mut guard) = buffer.lock() {
                if guard.len() >= LOG_RING_CAPACITY {
                    guard.pop_front();
                }
                guard.push_back(entry.clone());
            }

            if let Ok(mut file_guard) = log_file.lock() {
                let prefix = match kind {
                    LogStream::Stdout => "OUT",
                    LogStream::Stderr => "ERR",
                    LogStream::System => "SYS",
                };
                file_guard.write_line(prefix, &clean);
            }

            if let Some(sink) = &sink {
                sink.emit(BackendEvent::ServerLogLine(entry));
            }
        }
    })
}

pub(crate) async fn drain_readers(handles: &mut Vec<JoinHandle<()>>, timeout: Duration) {
    let mut drained = std::mem::take(handles);
    if drained.is_empty() {
        return;
    }
    let deadline = tokio::time::Instant::now() + timeout;
    for handle in &mut drained {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            handle.abort();
            continue;
        }
        match tokio::time::timeout(remaining, handle).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => debug!(error = %err, "Log reader task ended with join error"),
            Err(_) => {
                debug!("Timed out draining remaining server log output; aborting reader tasks");
            }
        }
    }
    for handle in drained {
        if !handle.is_finished() {
            handle.abort();
        }
    }
}

pub(crate) fn summarize_error_logs(buffer: &Arc<Mutex<VecDeque<LogLine>>>) -> String {
    let lines: Vec<LogLine> = match buffer.lock() {
        Ok(guard) => guard.iter().cloned().collect(),
        Err(poisoned) => poisoned.into_inner().iter().cloned().collect(),
    };

    let stderr_tail: Vec<&str> = lines
        .iter()
        .rev()
        .filter(|line| line.stream == LogStream::Stderr && !line.text.trim().is_empty())
        .take(3)
        .map(|line| line.text.trim())
        .collect();

    let chosen = if !stderr_tail.is_empty() {
        stderr_tail
    } else {
        lines
            .iter()
            .rev()
            .filter(|line| !line.text.trim().is_empty())
            .take(3)
            .map(|line| line.text.trim())
            .collect()
    };

    if chosen.is_empty() {
        return "no output captured".to_owned();
    }

    let joined: String = chosen.into_iter().rev().collect::<Vec<_>>().join(" | ");
    if joined.len() > 360 {
        let mut end = 360;
        while !joined.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &joined[..end])
    } else {
        joined
    }
}
