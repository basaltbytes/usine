//! How an updated app waits for the app that it replaces, which can hand its server over first.

use std::io;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::env::{SUCCESSOR_ENV, is_successor};
use crate::runtime::QUIT_LIMIT;

/// How long an update waits at most for the app to quit.
const EXIT_WAIT: Duration = QUIT_LIMIT.saturating_add(Duration::from_secs(25));
const PID_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Waits for the app with the process ID `pid` to end.
pub(super) fn wait_for_app_exit(pid: u32) -> Result<(), String> {
    let deadline = Instant::now() + EXIT_WAIT;
    while is_process_alive(pid) {
        if Instant::now() >= deadline {
            return Err(format!(
                "timed out after {}s waiting for parent pid {pid} to exit",
                EXIT_WAIT.as_secs()
            ));
        }
        thread::sleep(PID_POLL_INTERVAL);
    }
    Ok(())
}

fn is_process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let pid_str = pid.to_string();
        match Command::new("/bin/kill")
            .args(["-0", &pid_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
        {
            Ok(status) => status.success(),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Command::new("kill")
                .args(["-0", &pid_str])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success()),
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// Spawns the app that `command` runs, which starts once the returned input closes. The end of
/// this process closes it too.
pub fn spawn_successor(command: &mut Command) -> io::Result<(Child, Option<ChildStdin>)> {
    let mut child = command
        .env(SUCCESSOR_ENV, "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let input = child.stdin.take();
    Ok((child, input))
}

/// Waits for the end of the app that started this one with [`spawn_successor`], if one did. It
/// still holds the instance folder and the claim on the single window until then.
pub fn wait_for_predecessor() -> io::Result<()> {
    if is_successor() {
        io::copy(&mut io::stdin().lock(), &mut io::sink())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::StopGrace;

    /// Catches an update that gives up on an app which still hands its server over, and leaves the
    /// operator without an app.
    #[test]
    fn an_update_outwaits_the_longest_quit() {
        assert!(QUIT_LIMIT > StopGrace::HANDOVER.total());
        assert!(EXIT_WAIT > QUIT_LIMIT);
    }
}
