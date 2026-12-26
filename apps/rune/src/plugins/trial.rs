//! Compiles a script in another process before the app does.
//!
//! RUNE-PIN: the engine's parser for TypeScript, JSX, and modules calls itself for each level that
//! the code nests, without a limit. A thread that runs out of stack ends its process, and nothing
//! in that process can prevent it. Only the parser knows how deep code nests, so the app has it
//! read each file in a process that can end, on a smaller stack than the app's own.

use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use rune_psychoscript::Sources;
use tracing::{info, warn};
use usine_rune_core::plugins::ScriptCode;

/// Has the app compile the files that it gets as its input, and end.
const TRIAL_FLAG: &str = "--try-script";

/// The stack for one file. The app compiles on threads with 2 MiB or more, so what fits here fits
/// there. A level needs up to 3 KiB, and less than 1 KiB in an optimized build.
const STACK: usize = 1 << 20;
/// How long all files together can take.
const LONGEST: Duration = Duration::from_secs(10);

const FAILED: u8 = 1;
const TOO_LONG: u8 = 3;

/// Compiles `code` in another process of this app. The error says why the app can't compile it.
/// Code that is only wrong passes, because the app itself then names the place.
pub(super) fn try_script(code: &ScriptCode) -> Result<(), String> {
    let program = this_program().map_err(|error| cant_check(&error))?;
    try_files(&program, code.files())
}

/// Compiles `files`, the text of each under its path, in a process of `program`, which is a build
/// of this app.
pub fn try_files(program: &Path, files: &BTreeMap<String, String>) -> Result<(), String> {
    let mut trial = Command::new(program)
        .arg(TRIAL_FLAG)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| cant_check(&error))?;
    // The other process reads all of it before it writes, so neither waits for the other.
    let sent = match trial.stdin.take() {
        Some(input) => serde_json::to_writer(io::BufWriter::new(input), files),
        None => Ok(()),
    };
    let ended = trial
        .wait_with_output()
        .map_err(|error| cant_check(&error))?;
    if ended.status.success() {
        return sent.map_err(|error| cant_check(&error.into()));
    }
    let tried = String::from_utf8_lossy(&ended.stdout);
    let Some(file) = tried.lines().next_back() else {
        let ended = format!("its process ended early ({})", ended.status);
        return Err(cant_check(&io::Error::other(ended)));
    };
    let problem = match ended.status.code().map(u8::try_from) {
        Some(Ok(TOO_LONG)) => format!("{file} takes too long to compile"),
        Some(Ok(FAILED)) => format!("{file} can't be compiled"),
        _ => format!("{file} nests its code too deeply"),
    };
    warn!(status = %ended.status, %problem, "Script not compiled: its trial failed");
    Err(problem)
}

fn cant_check(error: &io::Error) -> String {
    format!("The script can't be checked: {error}")
}

/// An update replaces the file of an app that runs. On Linux, this path leads to the old one.
fn this_program() -> io::Result<PathBuf> {
    if cfg!(target_os = "linux") {
        Ok(PathBuf::from("/proc/self/exe"))
    } else {
        std::env::current_exe()
    }
}

/// Compiles the files on the input when `args` ask for that. Returns `None` for any other start of
/// the app.
pub fn run_trial(args: &[String]) -> Option<ExitCode> {
    if args.first()? != TRIAL_FLAG {
        return None;
    }
    let ended = compile_input().unwrap_or_else(|error| {
        warn!(%error, "The script can't be tried");
        FAILED
    });
    Some(ExitCode::from(ended))
}

/// Writes the path of each file before it compiles it, so that the last one is at fault.
fn compile_input() -> io::Result<u8> {
    let files: BTreeMap<String, String> = serde_json::from_reader(io::stdin().lock())?;
    let (done, ended) = mpsc::channel();
    let compile = move || {
        for (path, text) in files {
            if writeln!(io::stdout(), "{path}").is_err() {
                return;
            }
            let mut file = Sources::new();
            file.insert(&path, text);
            if let Err(error) = file.entry(&path).compile() {
                info!(file = %path, problem = %error.message, "The file is wrong");
            }
        }
        // The process ends when nobody waits.
        done.send(()).ok();
    };
    std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(compile)?;
    Ok(match ended.recv_timeout(LONGEST) {
        Ok(()) => 0,
        Err(RecvTimeoutError::Timeout) => TOO_LONG,
        Err(RecvTimeoutError::Disconnected) => FAILED,
    })
}
