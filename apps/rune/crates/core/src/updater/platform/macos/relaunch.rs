//! Opens the updated bundle, and checks that a new process of it runs.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::updater::platform::helper::{ATTEMPT_WATCH, ApplyHelper, RELAUNCH_ATTEMPTS};

/// Finds the processes that run the executables of a bundle.
pub(super) struct BundleProcesses {
    executable_dirs: [PathBuf; 2],
    /// The process IDs from before the swap, if a check worked. The processes of the old bundle
    /// have the same path as those of the new one.
    earlier: Option<Vec<u32>>,
}

impl BundleProcesses {
    /// Lists the processes of `bundle` before the update replaces it.
    pub(super) fn before_swap(bundle: &Path, helper: &ApplyHelper) -> Self {
        // LaunchServices starts an app from its path without symbolic links.
        let resolved = fs::canonicalize(bundle).unwrap_or_else(|_| bundle.to_path_buf());
        let mut app = Self {
            executable_dirs: [bundle, &resolved].map(|path| path.join("Contents").join("MacOS")),
            earlier: None,
        };
        app.earlier = helper
            .watch(ATTEMPT_WATCH, || app.list(helper).map(Some))
            .unwrap_or_default();
        if let Some(earlier) = &mut app.earlier {
            // This process also runs from the old bundle.
            earlier.push(std::process::id());
        }
        app
    }

    /// Returns the process IDs that belong to this user.
    fn list(&self, helper: &ApplyHelper) -> Result<Vec<u32>, String> {
        // `-ww` keeps `ps` from cutting long paths.
        let processes =
            helper.run(Command::new("/bin/ps").args(["-x", "-ww", "-o", "pid=", "-o", "comm="]))?;
        Ok(processes
            .lines()
            .filter_map(|line| {
                let (pid, executable) = line.trim().split_once(' ')?;
                let executable = Path::new(executable.trim_start());
                self.executable_dirs
                    .iter()
                    .any(|dir| executable.starts_with(dir))
                    .then(|| pid.parse().ok())?
            })
            .collect())
    }

    /// Returns a process of the new bundle, if one runs.
    fn find_new(&self, helper: &ApplyHelper) -> Result<Option<u32>, String> {
        let earlier = self
            .earlier
            .as_ref()
            .ok_or("the processes from before the update aren't known")?;
        Ok(self
            .list(helper)?
            .into_iter()
            .find(|pid| !earlier.contains(pid)))
    }
}

/// Opens `bundle` and checks that a new process of `app` runs.
pub(super) fn open_macos_bundle(
    bundle: &Path,
    attempt: u32,
    app: &BundleProcesses,
    helper: &ApplyHelper,
) -> Result<(), String> {
    // An app that took longer than the last attempt watched for would run twice after `open -n`.
    let is_absent = match app.find_new(helper) {
        Ok(Some(pid)) => {
            helper.log(&format!(
                "The app already runs as process {pid}, so this attempt doesn't open it"
            ));
            return Ok(());
        }
        Ok(None) => true,
        Err(err) => {
            helper.log(&format!("Failed to check the app before opening it: {err}"));
            false
        }
    };

    let mut open = Command::new("/usr/bin/open");
    // Without `-n`, LaunchServices reuses the Dock registration. But it can take the app that quit
    // for a running one, and then starts nothing.
    if is_absent && attempt + 1 >= RELAUNCH_ATTEMPTS {
        helper.log("Opening a new instance of the app with open -n");
        open.arg("-n");
    } else {
        helper.log("Opening the app without open -n");
    }
    if let Err(err) = helper.run(open.arg("-a").arg(bundle)) {
        helper.log(&err);
    }

    match helper.watch(ATTEMPT_WATCH, || app.find_new(helper)) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err("no process of the app shows".to_owned()),
        Err(err) => Err(format!("can't tell whether the app runs: {err}")),
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests;
