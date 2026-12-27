//! Compiles a script in another process before the app does.
//!
//! RUNE-PIN: the engine's parser for TypeScript, JSX, and modules calls itself for each level that
//! the code nests, without a limit. A thread that runs out of stack ends its process, and nothing
//! in that process can prevent it. Only the parser knows how deep code nests, so the app has it
//! read each file that the script reaches in a process that can end, on a smaller stack than the
//! app's own. That process also says which files those are.

use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use rune_psychoscript::Sources;
use tracing::{info, warn};
use usine_rune_core::plugins::ScriptCode;

use super::imports::Reach;

/// Has the app compile the script that it gets as its input, and end. The next argument is how long
/// that can take, in milliseconds.
const TRIAL_FLAG: &str = "--try-script";

/// The stack for one file. The app compiles on threads with 2 MiB or more, so what fits here fits
/// there. A level needs up to 3 KiB, and less than 1 KiB in an optimized build.
const STACK: usize = 1 << 20;
/// How long all files of a script together can take.
pub const LONGEST: Duration = Duration::from_secs(10);

const FAILED: u8 = 1;
const TOO_LONG: u8 = 3;

/// Compiles the files that `code` reaches in another process of this app, and returns which ones
/// those are. The error says why the app can't compile it. Code that is only wrong passes, because
/// the app itself then names the place.
pub(super) fn try_script(code: &ScriptCode) -> Result<Reach, String> {
    let program = this_program().map_err(|error| cant_check(&error))?;
    try_code(&program, code, LONGEST)
}

/// Does what the app does before it compiles `code`, in a process of `program`, which is a build of
/// this app. That process ends after `longest`.
pub fn try_code(program: &Path, code: &ScriptCode, longest: Duration) -> Result<Reach, String> {
    let mut trial = Command::new(program)
        .arg(TRIAL_FLAG)
        .arg(longest.as_millis().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| cant_check(&error))?;
    // The other process reads all of it before it writes, so neither waits for the other.
    let sent = match trial.stdin.take() {
        Some(input) => {
            let script = (code.entry(), code.files());
            serde_json::to_writer(io::BufWriter::new(input), &script)
        }
        None => Ok(()),
    };
    let ended = trial
        .wait_with_output()
        .map_err(|error| cant_check(&error))?;
    let tried = String::from_utf8_lossy(&ended.stdout);
    let exit = ended.status.code().map(u8::try_from);
    let last = match tried.lines().next_back() {
        Some(last) => last,
        // The time was over before the first file.
        None if exit == Some(Ok(TOO_LONG)) => code.entry(),
        None => {
            let ended = format!("its process ended early ({})", ended.status);
            return Err(cant_check(&io::Error::other(ended)));
        }
    };
    if ended.status.success() {
        let reach = sent.and_then(|()| serde_json::from_str(last));
        return reach.map_err(|error| cant_check(&error.into()));
    }
    let file = last;
    let problem = match exit {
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

/// Compiles the script on the input when `args` ask for that. Returns `None` for any other start of
/// the app.
pub fn run_trial(args: &[String]) -> Option<ExitCode> {
    if args.first()? != TRIAL_FLAG {
        return None;
    }
    let ended = compile_input(args.get(1)).unwrap_or_else(|error| {
        warn!(%error, "The script can't be tried");
        FAILED
    });
    Some(ExitCode::from(ended))
}

/// Writes the path of each file before it reads it, so that the last one is at fault, and at the
/// end what the script reaches.
fn compile_input(longest: Option<&String>) -> io::Result<u8> {
    let longest = longest.and_then(|longest| longest.parse().ok());
    let longest =
        longest.ok_or_else(|| io::Error::other("the time that it can take is missing"))?;
    let (entry, files): (String, BTreeMap<String, String>) =
        serde_json::from_reader(io::stdin().lock())?;
    let code = ScriptCode::new(&[&entry], files)
        .map_err(|refusal| io::Error::other(refusal.words(&entry)))?;
    let (done, ended) = mpsc::channel();
    let compile = move || {
        let reach = Reach::of(&code, |path, text| {
            // When nobody reads this, nobody waits for the end either.
            writeln!(io::stdout(), "{path}").ok();
            let mut file = Sources::new();
            file.insert(path, text);
            if let Err(error) = file.entry(path).compile() {
                info!(file = %path, problem = %error.message, "The file is wrong");
            }
        });
        // The process ends when nobody waits.
        done.send(reach).ok();
    };
    std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(compile)?;
    Ok(match ended.recv_timeout(Duration::from_millis(longest)) {
        Ok(reach) => {
            writeln!(io::stdout(), "{}", serde_json::to_string(&reach)?)?;
            0
        }
        Err(RecvTimeoutError::Timeout) => TOO_LONG,
        Err(RecvTimeoutError::Disconnected) => FAILED,
    })
}
