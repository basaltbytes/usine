//! Managed local `@usine/server` child process lifecycle, log streaming, and crash supervision.

mod logs;
#[cfg(unix)]
#[cfg(test)]
pub(crate) mod stop_tests;
mod supervise;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use thiserror::Error;
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::commands::{EventSink, LogLine, LogStream};
use crate::config::ServerEntry;
use crate::server::logs::{
    drain_readers, open_rotated_log_file, spawn_log_reader, summarize_error_logs,
};
use crate::shell_env::{EnvError, resolve_node_binary};

pub use logs::{LOG_RING_CAPACITY, MAX_LOG_FILE_BYTES, sanitize_log_line};
pub use supervise::{
    CrashDecision, CrashWindow, DEFAULT_CRASH_WINDOW, DEFAULT_MAX_CRASHES, HandoverSkip, StopGrace,
    stop_child_gracefully, terminate_pid_sync,
};

#[derive(Debug, Error)]
pub enum ServerError {
    #[error("failed to prepare server log file at {}: {source}", path.display())]
    LogIo {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to spawn `{program}`: {source}", program = program.display())]
    SpawnFailed {
        program: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("local server exited before becoming ready ({status}): {detail}")]
    ExitedEarly { status: String, detail: String },
    #[error("local server did not become ready on port {port} in time: {detail}")]
    ReadyTimeout { port: u16, detail: String },
    #[error("failed to read local admin token at {}: {reason}", path.display())]
    AdminTokenUnavailable { path: PathBuf, reason: String },
    #[error("failed to build loopback probe HTTP client: {0}")]
    ProbeClient(#[source] reqwest::Error),
    #[error("server startup cancelled")]
    Cancelled,
}

/// Timing knobs for readiness polling, log draining, and graceful shutdown.
#[derive(Clone, Copy, Debug)]
pub struct ServerTiming {
    pub poll_interval: Duration,
    pub ready_timeout: Duration,
    pub stderr_drain_timeout: Duration,
    /// For a server that didn't start.
    pub failed_start: StopGrace,
    /// For a server that may run attempts.
    pub stop: StopGrace,
    pub token_read_timeout: Duration,
}

impl Default for ServerTiming {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_millis(150),
            ready_timeout: Duration::from_secs(30),
            stderr_drain_timeout: Duration::from_millis(150),
            failed_start: StopGrace::FAILED_START,
            stop: StopGrace::HANDOVER,
            token_read_timeout: Duration::from_secs(2),
        }
    }
}

/// Complete launch specification for spawning a local server process.
#[derive(Clone)]
pub struct ServerLaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub instance_dir: PathBuf,
    pub port: u16,
    pub env: HashMap<String, String>,
    pub log_file: PathBuf,
    pub timing: ServerTiming,
    /// Lets the operator skip the handover when this server stops.
    pub handover_skip: Option<watch::Receiver<()>>,
}

impl fmt::Debug for ServerLaunchSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServerLaunchSpec")
            .field("program", &self.program)
            .field("args", &self.args)
            .field("instance_dir", &self.instance_dir)
            .field("port", &self.port)
            .field("env_keys", &self.env.len())
            .field("log_file", &self.log_file)
            .field("timing", &self.timing)
            .finish()
    }
}

impl ServerLaunchSpec {
    /// Builds the standard `node <server_entry> up --port <port>` launch specification.
    pub fn for_usine_server(
        node_bin: PathBuf,
        server_entry: PathBuf,
        instance_dir: PathBuf,
        port: u16,
        env: HashMap<String, String>,
        log_file: PathBuf,
    ) -> Self {
        Self {
            program: node_bin,
            args: vec![
                server_entry.to_string_lossy().into_owned(),
                "up".to_owned(),
                "--port".to_owned(),
                port.to_string(),
            ],
            instance_dir,
            port,
            env,
            log_file,
            timing: ServerTiming::default(),
            handover_skip: None,
        }
    }

    /// Builds a direct `<executable> up --port <port>` launch specification for an external
    /// `usine` CLI executable or wrapper script.
    pub fn for_usine_executable(
        executable: PathBuf,
        instance_dir: PathBuf,
        port: u16,
        env: HashMap<String, String>,
        log_file: PathBuf,
    ) -> Self {
        Self {
            program: executable,
            args: vec!["up".to_owned(), "--port".to_owned(), port.to_string()],
            instance_dir,
            port,
            env,
            log_file,
            timing: ServerTiming::default(),
            handover_skip: None,
        }
    }

    /// Builds a launch specification for a discovered [`ServerEntry`], resolving `node` when needed.
    pub fn for_server_entry(
        entry: ServerEntry,
        instance_dir: PathBuf,
        port: u16,
        mut env: HashMap<String, String>,
        log_file: PathBuf,
    ) -> Result<Self, EnvError> {
        match entry {
            ServerEntry::NodeScript(script) => {
                let node_bin = resolve_node_binary(&env)?;
                append_node_dir_to_path(&mut env, &node_bin);
                Ok(Self::for_usine_server(
                    node_bin,
                    script,
                    instance_dir,
                    port,
                    env,
                    log_file,
                ))
            }
            ServerEntry::Executable(executable) => Ok(Self::for_usine_executable(
                executable,
                instance_dir,
                port,
                env,
                log_file,
            )),
        }
    }

    /// Enables `--allow-volatile-instance` for temporary or smoke-test directories under `/tmp`.
    pub fn with_allow_volatile_instance(mut self) -> Self {
        if !self
            .args
            .iter()
            .any(|arg| arg == "--allow-volatile-instance")
        {
            self.args.push("--allow-volatile-instance".to_owned());
        }
        self
    }
}

/// Appends the resolved Node.js directory to the end of `PATH` when absent so child processes on
/// machines without a system Node.js can still resolve `node` without shadowing a user's `PATH`.
fn append_node_dir_to_path(env: &mut HashMap<String, String>, node_bin: &Path) {
    let Some(node_dir) = node_bin.parent() else {
        return;
    };
    let current = env.get("PATH").map(String::as_str).unwrap_or("");
    let mut dirs: Vec<PathBuf> = std::env::split_paths(current)
        .filter(|dir| !dir.as_os_str().is_empty())
        .collect();
    if dirs.iter().any(|dir| dir == node_dir) {
        return;
    }
    dirs.push(node_dir.to_path_buf());
    if let Ok(joined) = std::env::join_paths(dirs)
        && let Ok(joined_str) = joined.into_string()
    {
        env.insert("PATH".to_owned(), joined_str);
    }
}

/// Running local `@usine/server` child process with captured logs and verified loopback readiness.
pub struct ManagedServer {
    child: Child,
    pid: Option<u32>,
    port: u16,
    base_url: String,
    admin_token: String,
    version: Option<String>,
    log_file: PathBuf,
    log_buffer: Arc<Mutex<VecDeque<LogLine>>>,
    reader_tasks: Vec<JoinHandle<()>>,
    stop_grace: StopGrace,
    handover_skip: Option<watch::Receiver<()>>,
}

impl fmt::Debug for ManagedServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ManagedServer")
            .field("pid", &self.pid)
            .field("port", &self.port)
            .field("base_url", &self.base_url)
            .field("admin_token", &"[REDACTED]")
            .field("version", &self.version)
            .field("log_file", &self.log_file)
            .finish()
    }
}

impl Drop for ManagedServer {
    fn drop(&mut self) {
        if let Some(pid) = self.pid.take() {
            terminate_pid_sync(pid);
        }
        for handle in self.reader_tasks.drain(..) {
            handle.abort();
        }
    }
}

impl ManagedServer {
    /// Spawns the server process, streams logs, waits for `/api/ready`, and reads the admin token.
    pub async fn start(
        mut spec: ServerLaunchSpec,
        sink: Option<Arc<dyn EventSink>>,
        mut cancel: Option<watch::Receiver<bool>>,
    ) -> Result<Self, ServerError> {
        let log_writer = open_rotated_log_file(&spec.log_file)?;
        let log_buffer = Arc::new(Mutex::new(VecDeque::with_capacity(LOG_RING_CAPACITY)));

        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.instance_dir)
            .env_clear()
            .envs(&spec.env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        info!(
            program = %spec.program.display(),
            port = spec.port,
            instance_dir = %spec.instance_dir.display(),
            "Spawning local @usine/server process"
        );

        let mut child = cmd.spawn().map_err(|source| ServerError::SpawnFailed {
            program: spec.program.clone(),
            source,
        })?;
        let pid = child.id();

        let mut reader_tasks = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            reader_tasks.push(spawn_log_reader(
                stdout,
                LogStream::Stdout,
                Arc::clone(&log_buffer),
                Arc::clone(&log_writer),
                sink.clone(),
            ));
        }
        if let Some(stderr) = child.stderr.take() {
            reader_tasks.push(spawn_log_reader(
                stderr,
                LogStream::Stderr,
                Arc::clone(&log_buffer),
                Arc::clone(&log_writer),
                sink.clone(),
            ));
        }

        let probe_client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(2))
            .build()
            .map_err(ServerError::ProbeClient)?;

        let base_url = format!("http://127.0.0.1:{}", spec.port);
        let ready_url = format!("{base_url}/api/ready");
        let deadline = tokio::time::Instant::now() + spec.timing.ready_timeout;

        loop {
            if cancel.as_ref().is_some_and(|rx| *rx.borrow()) {
                stop_child_gracefully(&mut child, spec.timing.stop, spec.handover_skip.as_mut())
                    .await;
                drain_readers(&mut reader_tasks, spec.timing.stderr_drain_timeout).await;
                return Err(ServerError::Cancelled);
            }

            let probe_ok = match probe_client.get(&ready_url).send().await {
                Ok(resp) => resp.status().is_success(),
                Err(_) => false,
            };
            if probe_ok {
                info!(pid = ?pid, port = spec.port, "Local @usine/server reported ready");
                break;
            }

            if tokio::time::Instant::now() >= deadline {
                stop_child_gracefully(&mut child, spec.timing.failed_start, None).await;
                drain_readers(&mut reader_tasks, spec.timing.stderr_drain_timeout).await;
                return Err(ServerError::ReadyTimeout {
                    port: spec.port,
                    detail: summarize_error_logs(&log_buffer),
                });
            }

            let sleep = tokio::time::sleep(spec.timing.poll_interval);
            tokio::select! {
                exit = child.wait() => {
                    drain_readers(&mut reader_tasks, spec.timing.stderr_drain_timeout).await;
                    let status = match exit {
                        Ok(s) => s.to_string(),
                        Err(e) => format!("wait error: {e}"),
                    };
                    let detail = summarize_error_logs(&log_buffer);
                    warn!(pid = ?pid, status = %status, detail = %detail, "Local server exited during startup");
                    return Err(ServerError::ExitedEarly { status, detail });
                }
                () = async {
                    if let Some(rx) = cancel.as_mut() {
                        if rx.changed().await.is_err() {
                            debug!("Server startup cancel channel closed");
                        }
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    stop_child_gracefully(&mut child, spec.timing.stop, spec.handover_skip.as_mut()).await;
                    drain_readers(&mut reader_tasks, spec.timing.stderr_drain_timeout).await;
                    return Err(ServerError::Cancelled);
                }
                () = sleep => {}
            }
        }

        let version = fetch_version_best_effort(&probe_client, &base_url).await;
        let token_path = spec.instance_dir.join(".usine").join("admin-token");
        let admin_token = match read_admin_token(&token_path, spec.timing.token_read_timeout).await
        {
            Ok(token) => token,
            Err(err) => {
                stop_child_gracefully(&mut child, spec.timing.failed_start, None).await;
                drain_readers(&mut reader_tasks, spec.timing.stderr_drain_timeout).await;
                return Err(err);
            }
        };

        Ok(Self {
            child,
            pid,
            port: spec.port,
            base_url,
            admin_token,
            version,
            log_file: spec.log_file,
            log_buffer,
            reader_tasks,
            stop_grace: spec.timing.stop,
            handover_skip: spec.handover_skip,
        })
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn admin_token(&self) -> &str {
        &self.admin_token
    }

    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }

    pub fn log_file(&self) -> &Path {
        &self.log_file
    }

    /// Awaits unexpected exit of the running server process.
    pub async fn wait_for_exit(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait().await?;
        self.pid = None;
        Ok(status)
    }

    /// Drains pending stdout/stderr reader tasks up to `timeout` after an exit.
    pub async fn drain_logs(&mut self, timeout: Duration) {
        drain_readers(&mut self.reader_tasks, timeout).await;
    }

    /// Returns a concise summary of recent stderr/stdout lines for operator display.
    pub fn last_error_summary(&self) -> String {
        summarize_error_logs(&self.log_buffer)
    }

    /// Gracefully stops the server via `SIGTERM`, waiting up to the configured [`StopGrace`].
    pub async fn stop(self) {
        let _ = self.stop_with_status().await;
    }

    /// Gracefully stops the server via `SIGTERM` and returns the observed process exit status.
    pub async fn stop_with_status(mut self) -> Option<ExitStatus> {
        let status = stop_child_gracefully(
            &mut self.child,
            self.stop_grace,
            self.handover_skip.as_mut(),
        )
        .await;
        self.pid = None;
        drain_readers(&mut self.reader_tasks, Duration::from_millis(150)).await;
        status
    }
}

async fn fetch_version_best_effort(client: &reqwest::Client, base_url: &str) -> Option<String> {
    let url = format!("{base_url}/api/version");
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    serde_json::from_str::<String>(&text).ok().or_else(|| {
        let trimmed = text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}

async fn read_admin_token(path: &Path, timeout: Duration) -> Result<String, ServerError> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        match tokio::fs::read_to_string(path).await {
            Ok(raw) => {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    debug!(path = %path.display(), "Loaded local admin token");
                    return Ok(trimmed.to_owned());
                }
            }
            Err(err) if err.kind() != io::ErrorKind::NotFound => {
                return Err(ServerError::AdminTokenUnavailable {
                    path: path.to_path_buf(),
                    reason: err.to_string(),
                });
            }
            Err(_) => {}
        }

        if tokio::time::Instant::now() >= deadline {
            return Err(ServerError::AdminTokenUnavailable {
                path: path.to_path_buf(),
                reason: "file missing or empty after server became ready".to_owned(),
            });
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[cfg(test)]
mod launch_spec_tests {
    use super::*;

    #[test]
    fn for_usine_executable_spawns_cli_directly_without_node() {
        let exe = PathBuf::from("/opt/homebrew/bin/usine");
        let spec = ServerLaunchSpec::for_server_entry(
            ServerEntry::Executable(exe.clone()),
            PathBuf::from("/tmp/instance"),
            17332,
            HashMap::new(),
            PathBuf::from("/tmp/server.log"),
        )
        .expect("executable spec does not require node on PATH")
        .with_allow_volatile_instance();

        assert_eq!(spec.program, exe);
        assert_eq!(
            spec.args,
            vec!["up", "--port", "17332", "--allow-volatile-instance"]
        );
    }
}
