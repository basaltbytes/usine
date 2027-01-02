//! Runs the user's scripts: `init.js` and the plugin folders.
//!
//! `usine_rune_core::plugins` reads the files. This module compiles and starts them, registers
//! what they add to the app, and draws their status bar entries, sidebar sections, cards, inspector
//! sections, and pages. A script never gets a reference to `AppState`: it reads copies
//! ([`snapshots`]), and what it asks for waits in a queue that the host empties once the script has
//! returned ([`requests`]).

mod api;
mod cards;
mod checks;
mod draw;
mod engine;
mod faults;
mod fetch;
mod files;
mod frame;
mod imports;
mod log;
mod nodes;
mod pages;
mod register;
mod requests;
mod sections;
mod snapshots;
#[cfg(test)]
mod tests;
pub mod trial;
mod values;
mod version;
mod watchdog;

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::Waker;
pub(crate) use rune_psychoscript::LogLevel;
use usine_rune_core::plugins::{Refusal, ScriptFiles, is_app_area};

use crate::state::Route;
use crate::ui::desktop_plugins::create::Form;
use crate::ui::live_clock::LiveClockStore;

pub(crate) use cards::ShownPage;
use engine::{Built, Cause, Compiler, Engine, Job, Running, TIME_LIMIT};
use faults::{Limit, cut_problem};
pub(crate) use fetch::Answers;
use fetch::Usage;
use log::{ScriptLine, ScriptLog};
pub(crate) use register::AddedCommand;
pub(crate) use sections::SectionItem;
use snapshots::Snapshots;
use values::Values;
use version::Accepted;
use watchdog::Watchdog;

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
    /// The times that count in the cards of the scripts.
    clocks: Rc<LiveClockStore>,
    /// How often the host tried to start a script.
    runs: u64,
    /// Whether the app's data can differ from `snapshots`.
    stale: bool,
    /// The page of `snapshots`.
    route: Option<Route>,
    built: (mpsc::Sender<Built>, mpsc::Receiver<Built>),
    last_job: u64,
    /// The number of the last request to another service.
    last_fetch: u64,
    /// Answers the requests to other services in place of the runtime, for a scene.
    answers: Option<Answers>,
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
    /// The dialog **New desktop plugin**, while it is open.
    pub(crate) new_plugin: Option<Form>,
    /// The number of the last request to create a plugin.
    pub(crate) last_creation: u64,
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
            clocks: Rc::default(),
            runs: 0,
            stale: true,
            route: None,
            built: mpsc::channel(),
            last_job: 0,
            last_fetch: 0,
            answers: None,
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
            new_plugin: None,
            last_creation: 0,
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
    /// The version that gets compiled, and starts next unless it is only checked. A script that
    /// runs goes on until then.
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
    /// What it used of the limits of `http.fetch`.
    fetched: Usage,
    /// What it keeps with `state`.
    values: Rc<Values>,
    spent: Spent,
}

/// A command of a script that the user or a script ran, with the title that it had then. The
/// script can change or remove the command while it runs.
pub(crate) struct Wanted {
    command: String,
    title: String,
    limit: CommandLimit,
}

/// The time limit that a command of a script counts toward.
#[derive(Clone, Copy)]
enum CommandLimit {
    /// The user ran it, and it has the limit for itself.
    Alone,
    /// The user ran it before the script had started. Such commands then run in one frame, so they
    /// share a limit of their own.
    Waited,
    /// A script ran it, so it shares the limit of the script's calls in the frame.
    InFrame,
}

/// What a script used of the current frame, which begins when the scripts are done with the one
/// before it.
#[derive(Default)]
struct Spent {
    /// How many commands it asked for.
    runs: usize,
    /// Whether its log says that it asked for too many requests to other services.
    fetched_too_much: bool,
    /// How long its calls ran, except its start and the commands that the user ran.
    time: Duration,
    /// How long the user's commands ran that had waited for its start.
    waited: Duration,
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
    /// The version that `error` is about. The files on disk can be a newer one.
    version: Rc<Accepted>,
    error: String,
    then: AfterStop,
}

/// What follows the stop of a version.
#[derive(Clone, Copy, Debug, PartialEq)]
enum AfterStop {
    /// Nothing needed the version that failed, so the next one also waits until something does.
    WaitsForNeed,
    /// Only the user starts the script again.
    Stays,
    /// The version starts again by itself at this clock.
    StartsAt(f64),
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
            fetched: Usage::default(),
            values: Rc::default(),
            spent: Spent::default(),
        }
    }

    fn set_files(&mut self, files: ScriptFiles) {
        self.on_disk = Accepted::new(&files);
        self.files = files;
    }

    /// Whether `files` are the ones that the app knows, but for files that the script doesn't use.
    fn is_same_in(&self, files: &ScriptFiles) -> bool {
        let on_disk = self.on_disk.as_ref();
        self.files == *files || on_disk.is_ok_and(|version| version.is_same_in(files))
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

    /// The version that runs, that stopped, or that would run.
    fn current(&self) -> Option<&Rc<Accepted>> {
        match &self.state {
            ScriptState::Running(running) => Some(&running.version),
            ScriptState::Waiting(version, _) => Some(version),
            ScriptState::Starting => self.next.as_ref().map(|job| &job.version),
            ScriptState::Stopped(stop) => Some(&stop.version),
            ScriptState::Off | ScriptState::Refused(_) => self.on_disk.as_ref().ok(),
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
                let status = running.status.iter();
                let mut status = status.filter_map(|(_, drawn)| drawn.item.as_ref().err());
                let sections = running.sections.iter();
                let mut sections = sections.filter_map(|(_, drawn)| drawn.item.as_ref().err());
                let undrawn = status.next().or_else(|| sections.next()).cloned();
                let problem = self.not_reloaded.as_ref().or(running.unlisted.as_ref());
                let card = || running.engine.cards.problem();
                problem.cloned().or(undrawn).or_else(card)
            }
            ScriptState::Off | ScriptState::Waiting(..) | ScriptState::Starting => None,
        };
        problem.map(|problem| cut_problem(&problem))
    }

    /// `problem` with the name of the script, unless it starts with it.
    fn names(&self, problem: &str) -> String {
        if problem.starts_with(self.name()) {
            return problem.to_owned();
        }
        format!("{}: {problem}", self.name())
    }

    pub(crate) fn log(&self) -> Vec<ScriptLine> {
        self.log.borrow().lines()
    }

    fn note(&self, level: LogLevel, text: &str) {
        self.log.borrow_mut().push(level, text);
    }

    /// Whether the version that ran still does, or starts again after its pause.
    fn goes_on(&self) -> bool {
        match &self.state {
            ScriptState::Running(_) => true,
            ScriptState::Stopped(stop) => matches!(stop.then, AfterStop::StartsAt(_)),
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

    /// Whether one of the dialogs about plugins is open.
    pub(crate) fn has_dialog(&self) -> bool {
        self.dialog_open || self.new_plugin.is_some()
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

    /// Leaves every script at its start, for a scene.
    pub(crate) fn hold_starts(&mut self) {
        self.compiler = Compiler::Held;
    }

    /// Has `answers` answer every request to another service, for a scene.
    pub(crate) fn answer_with(&mut self, answers: Answers) {
        self.answers = Some(answers);
    }

    /// Asks for a frame, in which the requests go out that waited for the window to show.
    pub(crate) fn window_shows(&self) {
        if let Some(waker) = &self.waker {
            waker();
        }
    }

    /// Stops the time that the nodes and the ages of scripts show at `now`, for a scene.
    pub(crate) fn stop_clock(&mut self, now: DateTime<Utc>) {
        let mut snapshots = Snapshots::default();
        snapshots.clock = Rc::new(move || now);
        self.snapshots = Rc::new(snapshots);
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

    /// Makes a call into the script `id`, whose calls in one frame share the time limit. The engine
    /// limits each of them, but together they hold the window.
    fn call_in_frame<T>(
        &mut self,
        id: &str,
        engine: &Engine,
        call: impl FnOnce(&Engine) -> Result<T, Limit>,
    ) -> Result<T, Limit> {
        self.call_counted(id, engine, |spent| &mut spent.time, call)
    }

    /// Makes a call into the script `id`, and adds its time to `total`, which has the time limit.
    fn call_counted<T>(
        &mut self,
        id: &str,
        engine: &Engine,
        total: impl FnOnce(&mut Spent) -> &mut Duration,
        call: impl FnOnce(&Engine) -> Result<T, Limit>,
    ) -> Result<T, Limit> {
        let before = engine.time_used();
        let result = call(engine);
        let Some(script) = self.get_mut(id) else {
            return result;
        };
        let total = total(&mut script.spent);
        *total += engine.time_used().saturating_sub(before);
        if *total > TIME_LIMIT {
            return result.and(Err(Limit::Time));
        }
        result
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut HostedScript> {
        self.scripts.iter_mut().find(|script| script.id() == id)
    }

    fn running_mut(&mut self, id: &str) -> Option<&mut Running> {
        match &mut self.get_mut(id)?.state {
            ScriptState::Running(running) => Some(running),
            _ => None,
        }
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
            script.log.borrow_mut().clear();
        }
    }

    /// Has the states of the script `id`, or of every script, start from their initial values again.
    pub(crate) fn clear_values(&self, id: Option<&str>) {
        let scripts = self.scripts.iter();
        for script in scripts.filter(|script| id.is_none_or(|id| script.id() == id)) {
            script.values.clear();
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
