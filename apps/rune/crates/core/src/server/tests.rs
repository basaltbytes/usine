use std::collections::HashMap;
#[cfg(unix)]
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use tempfile::TempDir;

use super::*;
use crate::config::pick_loopback_port;
use crate::shell_env::resolve_node_binary;

#[test]
fn sanitize_log_line_redacts_secrets_without_touching_plain_text() {
    let line = "Sign in at http://127.0.0.1:17332/sign-in#link=superSecretToken123 then cookie usine_session=sessSecret999; Path=/ with Bearer bearerTok";
    let clean = sanitize_log_line(line);
    assert!(!clean.contains("superSecretToken123"));
    assert!(!clean.contains("sessSecret999"));
    assert!(!clean.contains("bearerTok"));
    assert!(clean.contains("#link=[REDACTED]"));
    assert!(clean.contains("usine_session=[REDACTED];"));
    assert!(clean.contains("Bearer [REDACTED]"));
}

#[test]
fn crash_window_backs_off_then_exhausts_and_expires_old_crashes() {
    let mut cw = CrashWindow::new(Duration::from_secs(60), 3);
    let t0 = Instant::now();

    assert_eq!(
        cw.record_crash(t0),
        CrashDecision::Restart {
            attempt: 1,
            backoff: Duration::from_secs(1)
        }
    );
    assert_eq!(
        cw.record_crash(t0 + Duration::from_secs(5)),
        CrashDecision::Restart {
            attempt: 2,
            backoff: Duration::from_secs(2)
        }
    );
    assert_eq!(
        cw.record_crash(t0 + Duration::from_secs(10)),
        CrashDecision::Exhausted { recent_crashes: 3 }
    );

    // Once the rolling window expires, restarts recover automatically.
    assert_eq!(
        cw.record_crash(t0 + Duration::from_secs(75)),
        CrashDecision::Restart {
            attempt: 1,
            backoff: Duration::from_secs(1)
        }
    );
}

#[tokio::test]
async fn early_exit_captures_stderr_detail() {
    let env = std::env::vars().collect();
    let node = resolve_node_binary(&env).expect("node binary available for test");
    let tmp = TempDir::new().expect("temp dir");
    let port = pick_loopback_port(0).expect("port");
    let spec = ServerLaunchSpec {
        program: node,
        args: vec![
            "-e".to_owned(),
            "console.error('fatal: bad config line 4'); process.exitCode = 2".to_owned(),
        ],
        instance_dir: tmp.path().to_path_buf(),
        port,
        env,
        log_file: tmp.path().join("logs/server.log"),
        timing: ServerTiming {
            poll_interval: Duration::from_millis(50),
            ready_timeout: Duration::from_secs(5),
            stderr_drain_timeout: Duration::from_millis(300),
            failed_start: StopGrace::FAILED_START,
            stop: StopGrace::HANDOVER,
            token_read_timeout: Duration::from_secs(1),
        },
        handover_skip: None,
        stop_channel: StopChannel::PLATFORM,
    };

    let err = ManagedServer::start(spec, None)
        .await
        .expect_err("must fail on early exit");
    match err {
        ServerError::ExitedEarly { detail, .. } => {
            assert!(
                detail.contains("fatal: bad config line 4"),
                "unexpected detail: {detail}"
            );
        }
        other => panic!("expected ExitedEarly, got {other:?}"),
    }
}

#[cfg(unix)]
#[tokio::test]
async fn readiness_probe_token_load_and_sigterm_shutdown() {
    let env: HashMap<String, String> = std::env::vars().collect();
    let node = resolve_node_binary(&env).expect("node binary available for test");
    let tmp = TempDir::new().expect("temp dir");
    let port = pick_loopback_port(0).expect("free port");
    let marker_file = tmp.path().join("sigterm-received");

    let script = r#"
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const port = Number(process.argv[1]);
const marker = process.argv[2];
fs.mkdirSync(path.join(process.cwd(), '.usine'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), '.usine', 'admin-token'), 'mock-admin-token-43chars\n');
const server = http.createServer((req, res) => {
  if (req.url === '/api/ready') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/api/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify('0.99.0-test'));
    return;
  }
  res.writeHead(404);
  res.end();
});
process.on('SIGTERM', () => {
  fs.writeFileSync(marker, 'clean-sigterm');
  server.close(() => process.exit(0));
});
server.listen(port, '127.0.0.1', () => {
  console.log('mock server ready on ' + port);
});
"#;

    let spec = ServerLaunchSpec {
        program: node,
        args: vec![
            "-e".to_owned(),
            script.to_owned(),
            port.to_string(),
            marker_file.to_string_lossy().into_owned(),
        ],
        instance_dir: tmp.path().to_path_buf(),
        port,
        env,
        log_file: tmp.path().join("logs/server.log"),
        timing: ServerTiming {
            poll_interval: Duration::from_millis(50),
            ready_timeout: Duration::from_secs(10),
            stderr_drain_timeout: Duration::from_millis(200),
            failed_start: StopGrace::FAILED_START,
            stop: StopGrace::HANDOVER,
            token_read_timeout: Duration::from_secs(2),
        },
        handover_skip: None,
        stop_channel: StopChannel::PLATFORM,
    };

    let server = ManagedServer::start(spec, None)
        .await
        .expect("mock server starts");
    assert_eq!(server.port(), port);
    assert_eq!(server.admin_token(), "mock-admin-token-43chars");
    assert_eq!(server.version(), Some("0.99.0-test"));
    assert!(server.pid().is_some());

    let status = server.stop_with_status().await;
    assert!(status.is_some());
    assert_eq!(
        fs::read_to_string(&marker_file).expect("sigterm marker"),
        "clean-sigterm"
    );
}

#[test]
fn append_node_dir_to_path_appends_without_shadowing_or_duplicating() {
    let mut env = HashMap::from([(
        "PATH".to_owned(),
        std::env::join_paths(["/usr/bin", "/bin"])
            .unwrap()
            .into_string()
            .unwrap(),
    )]);
    append_node_dir_to_path(&mut env, Path::new("/opt/usine/resources/node/bin/node"));
    let dirs: Vec<PathBuf> = std::env::split_paths(env.get("PATH").expect("PATH")).collect();
    assert_eq!(
        dirs,
        vec![
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/opt/usine/resources/node/bin"),
        ]
    );

    // Second call must not duplicate an already-present directory.
    append_node_dir_to_path(&mut env, Path::new("/opt/usine/resources/node/bin/node"));
    let dirs_again: Vec<PathBuf> = std::env::split_paths(env.get("PATH").expect("PATH")).collect();
    assert_eq!(dirs_again, dirs);
}
