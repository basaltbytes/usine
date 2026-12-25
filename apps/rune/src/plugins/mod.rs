//! Runs the user's scripts: `init.js` and the plugin folders.
//!
//! `usine_rune_core::plugins` reads the files. This module compiles and starts them, registers
//! what they add to the app, and draws their status bar entries. A script never gets a reference
//! to `AppState`: it reads copies ([`snapshots`]), and what it asks for waits in a queue that
//! the host empties once the script has returned ([`requests`]).

mod api;
mod draw;
mod engine;
mod faults;
mod files;
mod frame;
mod register;
mod requests;
mod snapshots;
#[cfg(test)]
mod tests;
pub mod trial;
mod version;
mod watchdog;

use std::cell::RefCell;
use std::collections::{BTreeSet, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc;
use std::time::Duration;

use rune::Waker;
pub(crate) use rune_psychoscript::LogLevel;
use usine_rune_core::plugins::{Refusal, ScriptFiles, is_app_area};

use crate::state::Route;

use engine::{Built, Cause, Compiler, Engine, Job, Running};
use faults::cut_problem;
use snapshots::Snapshots;
use version::Accepted;
use watchdog::Watchdog;

/// How many lines of a script's log stay, and how long each can be.
const MAX_LOG_LINES: usize = 200;
const MAX_LOG_CHARS: usize = 2_000;

/// What [`AppState`](crate::state::AppState) holds about scripts.
pub struct PluginHost {
    /// The plugins by ID, then `init.js`. They register in this order.
    scripts: Vec<HostedScript>,
    /// Whether the app knows which scripts there are.
    loaded: bool,
    /// Whether the app named the unknown IDs of `config.json`, once the scripts had registered.
    reported: bool,
    /// The scripts that `config.json` turns off.
    disabled: BTreeSet<String>,
    /// The script to name in the notice about a blocked window, until its files are read.
    blocked: Option<String>,
    /// The scripts whose entries are registered now.
    registered: Vec<String>,
    snapshots: Rc<Snapshots>,
    /// Whether the app's data can differ from `snapshots`.
    stale: bool,
    /// The page of `snapshots`.
    route: Option<Route>,
    built: (mpsc::Sender<Built>, mpsc::Receiver<Built>),
    last_job: u64,
    compiler: Compiler,
    waker: Option<Waker>,
    /// Where the watchdog notes a script that blocks the window.
    blocked_file: Option<PathBuf>,
    watchdog: Option<Rc<Watchdog>>,
    /// Whether the window has drawn its first frame.
    shown: bool,
    /// The clock of the frame that started a script.
    started_at: Option<f64>,
    /// How many commands run inside one another now, besides the first when the user ran it.
    depth: usize,
    /// What to say about the commands that failed, once the scripts have what they asked for.
    failed: Vec<String>,
    /// Whether the scripts were left out on purpose, with `--no-plugins`.
    left_out: bool,
    pub(crate) dialog_open: bool,
    /// The script whose details the dialog shows.
    pub(crate) detail: Option<String>,
}

impl Default for PluginHost {
    fn default() -> Self {
        Self {
            scripts: Vec::new(),
            loaded: false,
            reported: false,
            disabled: BTreeSet::new(),
            blocked: None,
            registered: Vec::new(),
            snapshots: Rc::default(),
            stale: true,
            route: None,
            built: mpsc::channel(),
            last_job: 0,
            compiler: Compiler::default(),
            waker: None,
            blocked_file: None,
            watchdog: None,
            shown: false,
            started_at: None,
            depth: 0,
            failed: Vec::new(),
            left_out: false,
            dialog_open: false,
            detail: None,
        }
    }
}

/// One script, and what the app does with it.
pub(crate) struct HostedScript {
    /// What is on disk. A script that runs can be an earlier version.
    files: ScriptFiles,
    /// The version that `files` are, or why the app can't run them.
    on_disk: Result<Rc<Accepted>, Refusal>,
    state: ScriptState,
    /// The version that starts next. A script that runs goes on until then.
    next: Option<Job>,
    /// The version that ran last. It starts again after a pause, for another connection, and when
    /// a newer one fails.
    last: Option<Rc<Accepted>>,
    /// Why the version on disk doesn't run, while an earlier one does.
    not_reloaded: Option<String>,
    log: Rc<RefCell<ScriptLog>>,
    /// When a limit stopped the script lately.
    stops: Vec<f64>,
    /// The commands that wait for the script to start.
    wanted: Vec<Wanted>,
    /// When the script showed its latest toasts.
    toasts: Vec<f64>,
    spent: Spent,
}

/// A command of a script that the user or a script ran, with the title that it had then. The
/// script can change or remove the command while it runs.
pub(crate) struct Wanted {
    command: String,
    title: String,
}

/// What a script used of the current frame through the commands that scripts run.
#[derive(Default)]
struct Spent {
    /// How many commands it asked for.
    runs: usize,
    /// How long its own commands ran, except those that the user ran.
    time: Duration,
}

pub(crate) enum ScriptState {
    /// The app can't run these files.
    Refused(Refusal),
    Off,
    /// Its commands and entries are known. It starts when one is needed. The cause is why the app
    /// loaded this version, for the entry that starts it.
    Waiting(Rc<Accepted>, Cause),
    Starting,
    Running(Box<Running>),
    Stopped(Stop),
}

pub(crate) struct Stop {
    error: String,
    again: Option<StartAgain>,
}

/// The version that a limit stopped, which starts again by itself.
struct StartAgain {
    /// The clock at which it does.
    at: f64,
    version: Rc<Accepted>,
}

/// The state of a script in **Desktop plugins**.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Status {
    On,
    Off,
    Loading,
    Error,
    NotCompatible,
}

impl Status {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::On => "On",
            Self::Off => "Off",
            Self::Loading => "Loading",
            Self::Error => "Error",
            Self::NotCompatible => "Not compatible",
        }
    }
}

#[derive(Default)]
pub(crate) struct ScriptLog {
    lines: VecDeque<ScriptLine>,
}

#[derive(Clone, Debug)]
pub(crate) struct ScriptLine {
    pub level: LogLevel,
    pub text: String,
}

impl ScriptLog {
    fn push(&mut self, level: LogLevel, text: &str) {
        if self.lines.len() == MAX_LOG_LINES {
            self.lines.pop_front();
        }
        let text = text.chars().take(MAX_LOG_CHARS).collect();
        self.lines.push_back(ScriptLine { level, text });
    }

    /// Adds a line that can come back in every frame.
    fn push_once(&mut self, level: LogLevel, text: &str) {
        if !self.lines.iter().any(|line| line.text == text) {
            self.push(level, text);
        }
    }
}

impl HostedScript {
    fn new(files: ScriptFiles) -> Self {
        Self {
            on_disk: Accepted::new(&files),
            files,
            state: ScriptState::Off,
            next: None,
            last: None,
            not_reloaded: None,
            log: Rc::default(),
            stops: Vec::new(),
            wanted: Vec::new(),
            toasts: Vec::new(),
            spent: Spent::default(),
        }
    }

    fn set_files(&mut self, files: ScriptFiles) {
        self.on_disk = Accepted::new(&files);
        self.files = files;
    }

    pub(crate) fn id(&self) -> &str {
        self.files.id()
    }

    /// The name of the current version, which can differ from the one on disk.
    pub(crate) fn name(&self) -> &str {
        self.current()
            .map_or_else(|| self.files.name(), |version| version.name())
    }

    /// The number of the version that [`Self::name`] names.
    pub(crate) fn version(&self) -> Option<&str> {
        self.current()
            .map_or_else(|| self.files.number(), |version| version.number())
    }

    pub(crate) fn is_users(&self) -> bool {
        self.files.is_users()
    }

    pub(crate) fn is_on(&self) -> bool {
        !matches!(self.state, ScriptState::Off)
    }

    /// The version that runs, or that would.
    fn current(&self) -> Option<&Rc<Accepted>> {
        match &self.state {
            ScriptState::Running(running) => Some(&running.version),
            ScriptState::Waiting(version, _) => Some(version),
            ScriptState::Starting => self.next.as_ref().map(|job| &job.version),
            ScriptState::Stopped(Stop {
                again: Some(again), ..
            }) => Some(&again.version),
            _ => self.on_disk.as_ref().ok(),
        }
    }

    pub(crate) fn status(&self) -> Status {
        match &self.state {
            ScriptState::Off => Status::Off,
            ScriptState::Starting => Status::Loading,
            ScriptState::Refused(Refusal::Contract(_)) => Status::NotCompatible,
            _ if self.problem().is_some() => Status::Error,
            _ => Status::On,
        }
    }

    /// Why the script doesn't work as it should.
    pub(crate) fn problem(&self) -> Option<String> {
        let problem = match &self.state {
            ScriptState::Refused(refusal) => Some(refusal.words(self.name())),
            ScriptState::Stopped(stop) => Some(stop.error.clone()),
            ScriptState::Running(running) => {
                let mut drawn = running.drawn.iter();
                let undrawn = drawn.find_map(|(_, drawn)| drawn.item.as_ref().err().cloned());
                let problem = self.not_reloaded.as_ref().or(running.unlisted.as_ref());
                problem.cloned().or(undrawn)
            }
            ScriptState::Off | ScriptState::Waiting(..) | ScriptState::Starting => None,
        };
        problem.map(|problem| cut_problem(&problem))
    }

    pub(crate) fn log(&self) -> Vec<ScriptLine> {
        self.log.borrow().lines.iter().cloned().collect()
    }

    fn note(&self, level: LogLevel, text: &str) {
        self.log.borrow_mut().push(level, text);
    }

    /// Whether the version that ran still does, or starts again after its pause.
    fn goes_on(&self) -> bool {
        match &self.state {
            ScriptState::Running(_) => true,
            ScriptState::Stopped(stop) => stop.again.is_some(),
            _ => false,
        }
    }

    fn running(&self) -> Option<&Running> {
        match &self.state {
            ScriptState::Running(running) => Some(running.as_ref()),
            _ => None,
        }
    }
}

impl PluginHost {
    /// Lets the host wake the window, and note in `blocked_file` which script blocks it.
    pub fn attach(&mut self, waker: Waker, blocked_file: Option<PathBuf>) {
        self.waker = Some(waker);
        self.blocked_file = blocked_file;
    }

    /// Marks the scripts as left out by `--no-plugins`, so that their IDs in `config.json` aren't
    /// reported as unknown.
    pub fn leave_out(&mut self) {
        self.left_out = true;
    }

    /// Whether every script had its chance to register what it adds.
    pub(crate) fn is_settled(&self) -> bool {
        self.reported
    }

    /// Skips the wait for the scripts, for a test without any.
    #[cfg(test)]
    pub(crate) fn settle(&mut self) {
        self.loaded = true;
        self.reported = true;
    }

    /// Tells the host that what scripts read can have changed.
    pub fn data_changed(&mut self) {
        self.stale = true;
    }

    /// `init.js`, then the plugins by name.
    pub(crate) fn listed(&self) -> Vec<&HostedScript> {
        let mut scripts: Vec<_> = self.scripts.iter().collect();
        scripts.sort_by_cached_key(|script| (!script.is_users(), script.name().to_lowercase()));
        scripts
    }

    pub(crate) fn is_loaded(&self) -> bool {
        self.loaded
    }

    pub(crate) fn get(&self, id: &str) -> Option<&HostedScript> {
        self.scripts.iter().find(|script| script.id() == id)
    }

    /// The engine of a script that runs.
    fn engine(&self, id: &str) -> Option<Rc<Engine>> {
        let running = self.get(id)?.running()?;
        Some(Rc::clone(&running.engine))
    }

    /// Whether `id` still runs in `engine`. A request of a script can stop it or start it again.
    fn runs_in(&self, id: &str, engine: &Rc<Engine>) -> bool {
        self.engine(id).is_some_and(|now| Rc::ptr_eq(&now, engine))
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut HostedScript> {
        self.scripts.iter_mut().find(|script| script.id() == id)
    }

    /// How many scripts need the user.
    pub(crate) fn problems(&self) -> usize {
        let needs = |script: &&HostedScript| {
            matches!(script.status(), Status::Error | Status::NotCompatible)
        };
        self.scripts.iter().filter(needs).count()
    }

    pub(crate) fn clear_log(&mut self, id: &str) {
        if let Some(script) = self.get(id) {
            script.log.borrow_mut().lines.clear();
        }
    }

    /// Whether an unknown ID in `config.json` belongs to a script that has nothing registered now,
    /// so that it isn't a mistake.
    pub(crate) fn explains(&self, id: &str) -> bool {
        let Some((script, _)) = id.split_once('.') else {
            return false;
        };
        match self.get(script) {
            Some(script) => !matches!(script.status(), Status::On),
            None => self.left_out && !is_app_area(script),
        }
    }
}
