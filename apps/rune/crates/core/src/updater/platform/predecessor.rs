//! How an updated app waits for the app that it replaces, which can hand its server over first.

use std::io;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Duration;

use crate::env::{SUCCESSOR_ENV, is_successor};
use crate::runtime::QUIT_LIMIT;
use crate::updater::platform::helper::ApplyHelper;

/// How long an update waits at most for the app to quit.
const EXIT_WAIT: Duration = QUIT_LIMIT.saturating_add(Duration::from_secs(25));

/// Waits for the app with the process ID `pid` to end.
pub(super) fn wait_for_app_exit(pid: u32, helper: &ApplyHelper) -> Result<(), String> {
    helper.log(&format!("Waiting for the app, process {pid}, to quit"));
    helper
        .poll(EXIT_WAIT, || (!is_process_alive(pid, helper)).then_some(()))
        .ok_or_else(|| {
            format!(
                "timed out after {}s waiting for parent pid {pid} to exit",
                EXIT_WAIT.as_secs()
            )
        })?;
    helper.log("The app quit");
    Ok(())
}

fn is_process_alive(pid: u32, helper: &ApplyHelper) -> bool {
    #[cfg(unix)]
    {
        let pid = pid.to_string();
        let signal = |program: &str| helper.output(Command::new(program).args(["-0", &pid]));
        match signal("/bin/kill") {
            Err(err) if err.kind() == io::ErrorKind::NotFound => signal("kill"),
            output => output,
        }
        .is_ok_and(|output| output.status.success())
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, helper);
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

    /// Waits for an app that quits after `runs_for`. Returns the result and how long it waited.
    #[cfg(unix)]
    fn wait_for_app_that_runs_for(runs_for: Duration) -> (Result<(), String>, Duration) {
        use crate::updater::platform::helper::tests::{Answer, FakeSystem};

        let tmp = tempfile::TempDir::new().expect("temp dir");
        let system = FakeSystem::new(move |system, _| Answer {
            code: i32::from(system.elapsed() >= runs_for),
            ..Answer::default()
        });
        let result = wait_for_app_exit(40, &system.helper(&tmp.path().join("apply.log")));
        (result, system.elapsed())
    }

    /// Catches an update that replaces an app which still runs, or that waits forever for one that
    /// hangs.
    #[cfg(unix)]
    #[test]
    fn an_update_waits_for_the_app_to_quit_until_the_limit() {
        let quit = Duration::from_secs(20);
        assert_eq!(wait_for_app_that_runs_for(quit), (Ok(()), quit));

        let (result, waited) = wait_for_app_that_runs_for(Duration::MAX);
        assert!(result.is_err_and(|err| err.contains("timed out")));
        assert_eq!(waited, EXIT_WAIT);
    }
}
