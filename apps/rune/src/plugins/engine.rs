//! One script's engine: how a version of a script gets compiled and starts, and each call into it.

use std::cell::{Cell, RefCell};
use std::io;
use std::rc::Rc;
use std::sync::{Arc, mpsc};
use std::time::Duration;

use rune::{Provided, Tx, Waker};
use rune_psychoscript::{
    Compiled, Data, ErrorKind, JsError, LogLevel, Script, ScriptError, ScriptOptions, Sources, Val,
};
use usine_rune_core::plugins::ScriptCode;

use super::api::{self, Calls, Reading, Shared};
use super::cards::Cards;
use super::draw::{Drawn, Status};
use super::faults::Limit;
use super::fetch::{Asked, Fetches};
use super::imports::Reach;
use super::log::ScriptLog;
use super::nodes::{Clocks, Look, host_nodes};
use super::pages::CardSlot;
use super::sections::Section;
use super::snapshots::{Snapshots, View};
use super::trial::try_script;
use super::values::{States, Values};
use super::version::{Accepted, UnknownFields};
use super::watchdog::{Entered, Watchdog};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::live_clock::LiveClockStore;

/// The time that a script can use in one go, that its calls in one frame share, and that its cards
/// do.
pub(super) const TIME_LIMIT: Duration = Duration::from_millis(100);
const MEMORY_LIMIT: usize = 32 << 20;
/// The weights of the app's text styles.
const WEIGHTS: [f32; 4] = [400.0, 500.0, 600.0, 700.0];

/// A version of a script that gets compiled, most often to start.
pub(super) struct Job {
    pub id: u64,
    pub version: Rc<Accepted>,
    pub cause: Cause,
    /// Its code, once compiled.
    pub ready: Option<Ready>,
}

/// Why a version gets compiled, and starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Cause {
    /// The app needs it: it is `init.js`, or one of its entries shows or its commands runs.
    Needed,
    /// The user saved it or asked for a reload, so a toast says why it doesn't start.
    Saved,
    /// The user saved it or asked for a reload, but nothing needs it yet. It doesn't start, and a
    /// toast says why it doesn't compile.
    Checked,
    /// It ran before, and a limit, a newer version that failed, or another connection ended it.
    Again,
}

/// Where code gets compiled.
#[derive(Clone)]
pub(super) enum Compiler {
    /// Beside the window's thread, so that the window goes on.
    Beside {
        spawn: Rc<dyn Fn(Work) -> io::Result<()>>,
        trial: Trial,
    },
    /// Within the frame, for a scene, which has only one.
    InFrame,
    /// Never, for a scene of a script that starts.
    Held,
}

pub(super) type Work = Box<dyn FnOnce() + Send>;

/// Returns what a script reaches, or says why its code would end the process that compiles it.
pub(super) type Trial = fn(&ScriptCode) -> Result<Reach, String>;

impl Default for Compiler {
    fn default() -> Self {
        Self::Beside {
            spawn: Rc::new(|work| rune::task::spawn("compile-script", work)),
            trial: try_script,
        }
    }
}

/// Code that is compiled and can start.
pub(super) struct Ready {
    sources: Sources,
    compiled: Compiled,
}

/// What became of the job `job`.
pub(super) struct Built {
    pub job: u64,
    pub outcome: Outcome,
}

pub(super) enum Outcome {
    /// The code didn't get as far as the compiler, so nothing knows what it reaches.
    Untried(ScriptError),
    Tried {
        reach: Reach,
        compiled: Result<Ready, ScriptError>,
    },
}

impl Job {
    /// Compiles the code, and sends the result also when that can't even begin.
    pub fn compile(
        &self,
        compiler: &Compiler,
        results: &mpsc::Sender<Built>,
        waker: Option<&Waker>,
    ) {
        let job = self.id;
        let finish = {
            let (results, waker) = (results.clone(), waker.cloned());
            move |outcome| {
                // Without a window, nobody waits for the result.
                results.send(Built { job, outcome }).ok();
                if let Some(waker) = waker {
                    waker();
                }
            }
        };
        match compiler {
            Compiler::Held => {}
            Compiler::InFrame => {
                let code = self.version.code();
                finish(compile(code, Reach::of(code, |_, _| {})));
            }
            Compiler::Beside { spawn, trial } => {
                let (script, tried) = (Arc::clone(self.version.script()), finish.clone());
                let trial = *trial;
                let work = move || {
                    tried(match trial(script.code()) {
                        Ok(reach) => compile(script.code(), reach),
                        Err(problem) => {
                            Outcome::Untried(ScriptError::new(ErrorKind::Syntax, problem))
                        }
                    });
                };
                if let Err(error) = spawn(Box::new(work)) {
                    let problem = format!("The script can't be compiled now: {error}");
                    finish(Outcome::Untried(ScriptError::new(
                        ErrorKind::Missing,
                        problem,
                    )));
                }
            }
        }
    }
}

/// Compiles the files of `code` that it reaches, so that an error in another one stops nothing.
fn compile(code: &ScriptCode, reach: Reach) -> Outcome {
    let mut sources = Sources::new();
    for path in reach.paths() {
        if let Some(text) = code.files().get(path) {
            sources.insert(path, text.as_str());
        }
    }
    let sources = sources.entry(code.entry());
    let compiled = sources.compile_parallel();
    Outcome::Tried {
        reach,
        compiled: compiled.map(|compiled| Ready { sources, compiled }),
    }
}

/// What every engine of the app shares.
#[derive(Clone)]
pub(super) struct Kit {
    pub snapshots: Rc<Snapshots>,
    pub clocks: Rc<LiveClockStore>,
    /// Another number for each start of a script. The window can keep nodes of a version that ended,
    /// whose clocks then aren't those of the next one.
    pub run: u64,
    pub waker: Option<Waker>,
    pub watchdog: Option<Rc<Watchdog>>,
    pub theme: Provided<UsineTheme>,
}

/// A script that runs.
pub(crate) struct Running {
    pub(super) version: Rc<Accepted>,
    pub(super) engine: Rc<Engine>,
    /// What `init.js` had registered when it last changed that. A plugin has its manifest.
    pub(super) listed: Listed,
    /// The keys of `listed` that its log already names, because their command doesn't exist.
    pub(super) unbound: Vec<String>,
    /// Why `listed` isn't what `init.js` has registered since.
    pub(super) unlisted: Option<String>,
    /// What its status bar entries showed last, by the script's own IDs.
    pub(super) status: Vec<(String, Drawn<Status>)>,
    /// What its sidebar sections showed last, by the script's own IDs.
    pub(super) sections: Vec<(String, Drawn<Section>)>,
    /// The requests to other services that it waits for.
    pub(super) fetches: Fetches,
    /// The revisions that its listeners know.
    pub(super) told: [u64; View::ALL.len()],
}

pub(super) struct Engine {
    pub(super) script: Script,
    version: Rc<Accepted>,
    shared: Rc<Shared>,
    pub(super) calls: Calls,
    watchdog: Option<Rc<Watchdog>>,
    waker: Option<Waker>,
    pub(super) cards: Cards,
    /// See [`Kit::run`].
    pub(super) run: u64,
}

/// What `init.js` registered.
#[derive(Default, serde::Deserialize)]
pub(super) struct Listed {
    pub commands: Vec<ListedCommand>,
    pub entries: Vec<ListedEntry>,
    pub sections: Vec<ListedSection>,
    pub cards: Vec<ListedCard>,
    pub keys: Vec<ListedKey>,
}

#[derive(Clone, serde::Deserialize)]
pub(super) struct ListedCommand {
    pub id: String,
    pub title: String,
}

#[derive(Clone, serde::Deserialize)]
pub(super) struct ListedEntry {
    pub id: String,
    pub position: Option<u16>,
}

#[derive(Clone, serde::Deserialize)]
pub(super) struct ListedSection {
    pub id: String,
    pub title: String,
    pub position: Option<u16>,
}

#[derive(Clone, serde::Deserialize)]
pub(super) struct ListedCard {
    pub slot: CardSlot,
    pub id: String,
    pub title: String,
    /// Only a page has one.
    #[serde(default)]
    pub icon: Option<String>,
    pub position: Option<u16>,
    /// Another one than that of every card before it, also of one with the same ID.
    pub number: u64,
}

#[derive(Clone, serde::Deserialize)]
pub(super) struct ListedKey {
    pub chord: String,
    /// `None` frees the chord.
    pub command: Option<String>,
}

impl Engine {
    /// Starts `ready`, the code of `version`, in an engine of its own, and returns what it
    /// registered. On an error, nothing of it stays.
    pub fn start(
        version: &Rc<Accepted>,
        ready: Ready,
        kit: &Kit,
        log: &Rc<RefCell<ScriptLog>>,
        values: &Rc<Values>,
        tx: &mut Tx,
    ) -> Result<(Self, Listed), ScriptError> {
        let id = version.id().as_str();
        let is_users = version.declared().is_none();
        let look = Look::new(kit.theme.clone());
        let asked = Asked::new(version.id().clone(), Rc::clone(log));
        let snapshots = Rc::clone(&kit.snapshots);
        let states = Rc::new(States::new(Rc::clone(values), kit.run, Rc::clone(log)));
        let shared = Shared::new(snapshots, look.clone(), asked, Rc::clone(&states));
        let shared = Rc::new(shared);
        let speaks = Rc::new(Cell::new(false));
        let unknown = version.unknown_fields();
        let clocks = Clocks {
            store: Rc::clone(&kit.clocks),
            snapshots: Rc::clone(&kit.snapshots),
            run: kit.run,
            waker: kit.waker.clone(),
        };
        let options =
            host_nodes(&look, clocks, states).fold(ScriptOptions::new(), ScriptOptions::node);
        let options = options
            .palette(look.palette())
            .text(kit.theme.body_sm(), WEIGHTS)
            .around({
                let id = id.to_owned();
                move |state, tx, press| {
                    if let (Some(state), Some(tx)) = (state.downcast_mut::<AppState>(), tx) {
                        state.press_in_script(&id, tx, press);
                    }
                }
            })
            .around_read({
                let (id, watchdog) = (id.to_owned(), kit.watchdog.clone());
                let (shared, waker) = (Rc::clone(&shared), kit.waker.clone());
                move |_, read| {
                    if shared.has_time() {
                        let entered = enter(watchdog.as_deref(), &id);
                        shared.while_drawing(read);
                        drop(entered);
                    }
                    let news = shared.has_news() || !shared.has_time();
                    if let Some(waker) = waker.as_ref().filter(|_| news) {
                        waker();
                    }
                }
            })
            .time_limit(TIME_LIMIT)
            .memory_limit(MEMORY_LIMIT)
            .strict_props(unknown == UnknownFields::Refuse)
            .on_log({
                let (log, speaks) = (Rc::clone(log), Rc::clone(&speaks));
                let shared = Rc::clone(&shared);
                move |level, text| {
                    if !speaks.get() {
                        return;
                    }
                    let is_ours = !shared.prints.get();
                    if is_ours && level == LogLevel::Error && shared.fail_open_row(text) {
                        return;
                    }
                    let mut log = log.borrow_mut();
                    if shared.prints.get() {
                        log.print(level, text);
                    } else {
                        log.push(level, text);
                    }
                }
            })
            .setup({
                let shared = Rc::clone(&shared);
                move |host| api::install(host, &shared, is_users, unknown)
            })
            .start(adopt(version, &shared));

        // `Script::with_compiled` starts the script with a clock at zero, so its first timers would
        // all be due in the next frame. An engine without files gets the clock first.
        let script = Script::with_options(id, Sources::new(), options);
        if let Some(waker) = &kit.waker {
            script.set_waker(waker.clone());
        }
        script.poll(tx.clock(), tx);
        speaks.set(true);
        let entered = enter(kit.watchdog.as_deref(), id);
        script.reload_compiled(ready.sources, ready.compiled, Duration::ZERO)?;
        drop(entered);

        let calls = shared.calls().ok_or_else(|| {
            ScriptError::new(
                ErrorKind::Missing,
                "the engine has no functions of the host",
            )
        })?;
        let engine = Self {
            script,
            version: Rc::clone(version),
            shared,
            calls,
            watchdog: kit.watchdog.clone(),
            waker: kit.waker.clone(),
            cards: Cards::default(),
            run: kit.run,
        };
        let listed = if engine.shared.changed.take() {
            let listed = engine.listed();
            listed.map_err(|limit| ScriptError::new(limit.kind(), limit.words()))??
        } else {
            Listed::default()
        };
        engine.shared.states.start();
        Ok((engine, listed))
    }

    pub fn shared(&self) -> &Shared {
        &self.shared
    }

    pub fn code(&self) -> &ScriptCode {
        self.version.code()
    }

    /// Changes whenever code of the script ran, but not when it drew an entry.
    pub fn version(&self) -> u64 {
        self.script.version()
    }

    /// How long the script ran since it started.
    pub fn time_used(&self) -> Duration {
        self.script.metrics().vm_time
    }

    pub fn collect_garbage(&self) {
        self.watched(|| self.script.collect_garbage());
    }

    #[cfg(test)]
    pub fn calls_made(&self) -> u64 {
        self.script.metrics().vm_calls
    }

    /// Asks `init.js` what it has registered.
    pub fn listed(&self) -> Result<Result<Listed, ScriptError>, Limit> {
        let listed = self.eval(&self.calls.listed, &[])?;
        Ok(listed.and_then(|data| {
            data.decode().map_err(|error| {
                let problem = format!("What it registered can't be read: {error}");
                ScriptError::new(ErrorKind::Runtime, problem)
            })
        }))
    }

    /// Runs a command of the script. An error that it throws comes back as a [`Failure`] with
    /// `title`.
    ///
    /// [`Failure`]: super::api::Failure
    pub fn run(&self, command: &str, title: &str, tx: &mut Tx) -> Result<(), Limit> {
        let args = [Data::from(command), Data::from(title)];
        self.spawn(&self.calls.run, &args, tx)
    }

    /// Calls one of the script's listeners for `view`.
    pub fn notify(&self, view: View, listener: u32, tx: &mut Tx) -> Result<(), Limit> {
        let args = [Data::from(view.name()), Data::Integer(listener.into())];
        self.spawn(&self.calls.notify, &args, tx)
    }

    /// Asks an entry of `slot` what it shows, and notes what it read.
    pub fn show(
        &self,
        slot: &str,
        entry: &str,
    ) -> Result<(Result<Data, ScriptError>, Reading), Limit> {
        self.shared.start_reading();
        let args = [Data::from(slot), Data::from(entry)];
        let shown = self.eval(&self.calls.show, &args);
        let reading = self.shared.end_reading();
        Ok((shown?, reading))
    }

    /// Runs the timers and promises that are due. Returns whether there were any.
    ///
    /// RUNE-PIN: the engine limits each callback, and its `PollBudget` for a whole poll only puts
    /// off the callbacks that are left. The caller ends a script that takes too long, with
    /// [`PluginHost::call_in_frame`](super::PluginHost::call_in_frame).
    pub fn poll(&self, now: f64, tx: &mut Tx) -> Result<bool, Limit> {
        let ran = self.watched(|| self.script.poll(now, tx));
        self.check()?;
        Ok(ran)
    }

    /// Runs `press`, which calls the script for a press on one of its controls.
    pub fn press(&self, press: impl FnOnce()) -> Result<(), Limit> {
        self.watched(press);
        self.check()
    }

    /// Makes a call that the watchdog knows as one into this script.
    pub(super) fn watched<T>(&self, call: impl FnOnce() -> T) -> T {
        let _entered = enter(self.watchdog.as_deref(), self.version.id().as_str());
        call()
    }

    /// Asks for another frame.
    pub(super) fn wake(&self) {
        if let Some(waker) = &self.waker {
            waker();
        }
    }

    fn eval(
        &self,
        call: &rune_psychoscript::JsFn,
        args: &[Data],
    ) -> Result<Result<Data, ScriptError>, Limit> {
        let result = self.watched(|| self.script.eval_fn(call, args));
        self.check()?;
        Ok(result)
    }

    fn spawn(
        &self,
        call: &rune_psychoscript::JsFn,
        args: &[Data],
        tx: &mut Tx,
    ) -> Result<(), Limit> {
        let result = self.watched(|| self.script.spawn_fn(call, args, Some(tx)));
        match result.map_err(|error| Limit::of(error.kind)) {
            Err(Some(limit)) => Err(limit),
            _ => self.check(),
        }
    }

    /// Whether a limit ended the engine. Every later call then fails with the reason.
    pub(super) fn check(&self) -> Result<(), Limit> {
        if self.script.with_session(|session| session.is_fatal()) != Some(true) {
            return Ok(());
        }
        let reason = self.script.eval_fn(&self.calls.listed, &[]).err();
        Err(reason
            .and_then(|error| Limit::of(error.kind))
            .unwrap_or(Limit::Time))
    }
}

fn enter(watchdog: Option<&Watchdog>, id: &str) -> Entered {
    watchdog.map_or_else(Entered::unwatched, |watchdog| watchdog.enter(id))
}

/// Pairs what `plugin.json` declares with the handlers that the script exports.
fn adopt(
    version: &Accepted,
    shared: &Rc<Shared>,
) -> impl Fn(&mut rune_psychoscript::HostCtx<'_>, Val, u64) -> Result<(), JsError> + 'static {
    let declared = version.declared().map(|declared| {
        let commands = declared.commands.iter().map(|command| &command.id);
        let entries = declared.entries.iter().map(|entry| &entry.id);
        let sections = declared.sections.iter().map(|section| &section.id);
        let mut slots = serde_json::json!({
            "sidebar": sections.collect::<Vec<_>>(),
            "status_bar": entries.collect::<Vec<_>>(),
        });
        for slot in CardSlot::ALL {
            let cards = declared.cards.iter().filter(|card| card.slot == slot);
            slots[slot.name()] = cards.map(|card| card.id).collect();
        }
        serde_json::json!({ "commands": commands.collect::<Vec<_>>(), "slots": slots })
    });
    let (entry, shared) = (version.code().entry().to_owned(), Rc::clone(shared));
    move |ctx, module, _| {
        let (Some(declared), Some(calls)) = (&declared, shared.calls()) else {
            return Ok(());
        };
        let entry = ctx.new_str(&entry);
        let declared = Data::from_json(declared).to_val(ctx);
        let adopt = calls.adopt.val(ctx);
        ctx.call_fn_val(adopt, Val::UNDEFINED, &[entry, declared, module])
            .map(drop)
            .map_err(|error| JsError::runtime(ctx.format_val(error)))
    }
}
