//! How an updated app waits for the app that it replaces, which can hand its server over first.

use std::io;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Duration;

use crate::env::{SUCCESSOR_ENV, is_successor};
use crate::runtime::QUIT_LIMIT;
use crate::updater::platform::helper::ApplyHelper;

/// How long an update waits at most for the app to quit.
pub(super) const EXIT_WAIT: Duration = QUIT_LIMIT.saturating_add(Duration::from_secs(25));

/// Waits for the app with the process ID `pid` to end. If no check can tell that it ended, returns
/// an error, because the update must not replace an app that still runs.
pub(super) fn wait_for_app_exit(pid: u32, helper: &ApplyHelper) -> Result<(), String> {
    helper.log(&format!("Waiting for the app, process {pid}, to quit"));
    let limit = EXIT_WAIT.as_secs();
    helper
        .watch(EXIT_WAIT, || {
            Ok((!is_process_alive(pid, helper)?).then_some(()))
        })
        .map_err(|err| {
            format!("can't tell after {limit}s whether parent pid {pid} still runs: {err}")
        })?
        .ok_or_else(|| format!("timed out after {limit}s waiting for parent pid {pid} to exit"))?;
    helper.log("The app quit");
    Ok(())
}

fn is_process_alive(pid: u32, helper: &ApplyHelper) -> Result<bool, String> {
    #[cfg(unix)]
    {
        let pid = pid.to_string();
        let signal = |program: &str| helper.output(Command::new(program).args(["-0", &pid]));
        let output = match signal("/bin/kill") {
            Err(err) if err.kind() == io::ErrorKind::NotFound => signal("kill"),
            output => output,
        }
        .map_err(|err| format!("kill -0 {pid} didn't run: {err}"))?;
        match output.status.code() {
            Some(0) => Ok(true),
            // `kill` found no process of this user with the ID.
            Some(1) => Ok(false),
            // For example, the loader couldn't start `kill`.
            _ => Err(format!(
                "kill -0 {pid} failed with {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            )),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, helper);
        Ok(false)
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

    /// Catches an update that takes a failed check for the end of an app that still runs.
    #[cfg(unix)]
    #[test]
    fn an_update_waits_until_a_check_shows_that_the_app_quit() {
        use crate::updater::platform::helper::tests::{Answer, FakeSystem};

        let quit = Duration::from_secs(20);
        let cannot_spawn = Answer {
            spawn_error: Some(io::ErrorKind::OutOfMemory),
            ..Answer::default()
        };
        let cannot_load = Answer {
            code: 127,
            stderr: "error while loading shared libraries",
            ..Answer::default()
        };
        let failures = [
            (cannot_spawn, "out of memory"),
            (cannot_load, "error while loading shared libraries"),
        ];
        for (failure, error) in failures {
            for (failing_for, waited) in
                [(Duration::from_secs(5), quit), (Duration::MAX, EXIT_WAIT)]
            {
                let tmp = tempfile::TempDir::new().expect("temp dir");
                let log_file = tmp.path().join("apply.log");
                let failure = failure.clone();
                let system = FakeSystem::new(move |system, _| {
                    if system.elapsed() < failing_for {
                        return failure.clone();
                    }
                    Answer {
                        code: i32::from(system.elapsed() >= quit),
                        ..Answer::default()
                    }
                });

                let result = wait_for_app_exit(40, &system.helper(&log_file));

                assert_eq!(system.elapsed(), waited);
                let log = std::fs::read_to_string(log_file).expect("read the log");
                assert_eq!(log.matches(error).count(), 1, "{log}");
                assert_eq!(log.contains("The app quit"), waited == quit, "{log}");
                match result {
                    Ok(()) => assert_eq!(waited, quit),
                    Err(err) => assert!(err.contains(error), "{err}"),
                }
            }
        }
    }
}
