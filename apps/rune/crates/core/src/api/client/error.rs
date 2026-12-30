//! Why a request to the server failed.

use std::error::Error as _;
use std::io;

use thiserror::Error;

use crate::api::types::{ConfigurationEntityKey, EntityConfigProblem, ReloadPreflightCause};

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("invalid server URL `{url}`: {reason}")]
    InvalidBaseUrl { url: String, reason: String },
    #[error("invalid API parameter: {0}")]
    InvalidParameter(String),
    #[error("HTTP request failed: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("HTTP {status}{}: {message}", code.as_deref().map(|c| format!(" ({c})")).unwrap_or_default())]
    Http {
        status: u16,
        code: Option<String>,
        message: String,
    },
    #[error("API version mismatch (server {server}, client {client}): {message}")]
    VersionMismatch {
        server: String,
        client: String,
        message: String,
    },
    #[error("configuration changed (expected revision {expected}, current {current}): {message}")]
    StaleRevision {
        expected: u64,
        current: u64,
        message: String,
    },
    #[error("invalid configuration: {message}")]
    ConfigurationInvalid {
        message: String,
        problems: Vec<EntityConfigProblem>,
    },
    #[error("cannot revert configuration: {message}")]
    ConfigurationRevertBlocked {
        message: String,
        entities: Vec<ConfigurationEntityKey>,
    },
    #[error("restart required ({}): {message}", fields.join(", "))]
    RestartRequired {
        message: String,
        blocks: Vec<String>,
        fields: Vec<String>,
    },
    #[error("worker preflight refused configuration reload: {message}")]
    ReloadPreflight {
        message: String,
        agents: Vec<String>,
        workers: Vec<String>,
        cause: Box<ReloadPreflightCause>,
    },
    #[error("configuration file `{file}` failed at {stage}: {message}")]
    FactoryConfig {
        message: String,
        file: String,
        stage: String,
    },
    #[error("failed to decode response JSON: {0}")]
    Decode(#[from] serde_json::Error),
    #[error("protocol error: {0}")]
    Protocol(String),
}

impl ApiError {
    /// Whether the server can have acted on the request although it failed: the answer didn't
    /// arrive, wasn't readable, or is a server error that doesn't say otherwise. A proxy can answer
    /// with one after the server took the request.
    pub(crate) fn leaves_request_in_doubt(&self) -> bool {
        match self {
            Self::Transport(error) => !(error.is_connect() || error.is_builder()),
            Self::Decode(_) => true,
            Self::Http { status, code, .. } => {
                *status >= 500 && !refused_unhandled(*status, code.as_deref())
            }
            _ => false,
        }
    }

    /// Whether a restart of the instance can explain the failure: a proxy answered for a server
    /// that isn't up, the address refused or dropped the connection, or no answer came in time.
    pub(crate) fn restart_explains(&self) -> bool {
        match self {
            Self::Http { status, .. } => matches!(status, 502..=504),
            Self::Transport(error) if error.is_timeout() => true,
            // A connection also fails for a name that doesn't resolve or a bad certificate.
            Self::Transport(error) if error.is_connect() => io_kind(error).is_some_and(|kind| {
                matches!(
                    kind,
                    io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::ConnectionReset
                        | io::ErrorKind::ConnectionAborted
                        | io::ErrorKind::UnexpectedEof
                )
            }),
            Self::Transport(error) => error.is_request() || error.is_body(),
            _ => false,
        }
    }
}

/// The kind of the I/O error that caused `error`.
fn io_kind(error: &reqwest::Error) -> Option<io::ErrorKind> {
    let mut source = error.source();
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<io::Error>() {
            return Some(io.kind());
        }
        source = cause.source();
    }
    None
}

/// Whether the usine server refused a request before it did anything: while it starts, or because
/// the part that the request needs doesn't run.
fn refused_unhandled(status: u16, code: Option<&str>) -> bool {
    status == 503 && matches!(code, Some("Starting" | "usine.unavailable"))
}
