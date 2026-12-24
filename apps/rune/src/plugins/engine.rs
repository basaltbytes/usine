//! One script's engine: how a version of a script gets compiled and starts, and each call into it.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::mpsc;
use std::time::Duration;

use rune::{Tx, Waker};
use rune_psychoscript::{
    Compiled, Data, ErrorKind, JsError, Script, ScriptError, ScriptOptions, Sources, Val,
};
use usine_rune_core::plugins::contract::Manifest;
use usine_rune_core::plugins::{ScriptCode, ScriptFiles, USER};

use super::ScriptLog;
use super::api::{self, Calls, Reading, Shared};
use super::draw::Drawn;
use super::faults::{Limit, log_line};
use super::snapshots::{Snapshots, View};
use super::watchdog::{Entered, Watchdog};

/// The processor time that a script can use in one go.
const TIME_LIMIT: Duration = Duration::from_millis(100);
const MEMORY_LIMIT: usize = 32 << 20;

/// A version of a script on its way to start.
pub(super) struct Job {
    pub id: u64,
    pub manifest: Option<Manifest>,
    pub code: ScriptCode,
    pub from_option: bool,
    /// Whether the user waits for this version, so that a toast says why it doesn't start.
    pub awaited: bool,
    /// Its code, once compiled.
    pub ready: Option<Ready>,
}

/// Code that is compiled and can start.
pub(super) struct Ready {
    sources: Sources,
    compiled: Compiled,
}

/// What the compiler made of the job `job`.
pub(super) struct Built {
    pub job: u64,
    pub result: Result<Ready, ScriptError>,
}

impl Job {
    pub fn new(id: u64, files: &ScriptFiles, code: ScriptCode, awaited: bool) -> Self {
        Self {
            id,
            manifest: files.manifest.clone(),
            code,
            from_option: files.from_option,
            awaited,
            ready: None,
        }
    }

    /// Compiles the code beside the window's thread. With `inline`, on this one.
    pub fn compile(&self, results: mpsc::Sender<Built>, waker: Option<Waker>, inline: bool) {
        let (job, code) = (self.id, self.code.clone());
        let work = move || {
            let result = compile(&code);
            // Without a window, nobody waits for the result.
            results.send(Built { job, result }).ok();
            if let Some(waker) = waker {
                waker();
            }
        };
        if inline {
            work();
        } else if let Err(error) = rune::task::spawn("compile-script", work) {
            tracing::error!(%error, "A script can't be compiled");
        }
    }
}

fn compile(code: &ScriptCode) -> Result<Ready, ScriptError> {
    let mut sources = Sources::new();
    for (path, text) in &code.files {
        sources.insert(path, text.as_str());
    }
    let sources = sources.entry(&code.entry);
    let compiled = sources.compile_parallel()?;
    Ok(Ready { sources, compiled })
}

/// What every engine of the app shares.
#[derive(Clone)]
pub(super) struct Kit {
    pub snapshots: Rc<Snapshots>,
    pub waker: Option<Waker>,
    pub watchdog: Option<Rc<Watchdog>>,
}

/// A script that runs.
pub(crate) struct Running {
    /// The version that runs. `None` for `init.js`.
    pub(super) manifest: Option<Manifest>,
    pub(super) code: ScriptCode,
    pub(super) from_option: bool,
    pub(super) engine: Rc<Engine>,
    /// What `init.js` had registered when it last changed that. A plugin has its manifest.
    pub(super) listed: Listed,
    /// What its entries showed last, by the script's own IDs.
    pub(super) drawn: Vec<(String, Drawn)>,
    /// The revisions that its listeners know.
    pub(super) told: [u64; View::ALL.len()],
}

pub(super) struct Engine {
    script: Script,
    id: String,
    shared: Rc<Shared>,
    calls: Calls,
    watchdog: Option<Rc<Watchdog>>,
}

/// What `init.js` registered.
#[derive(Default, serde::Deserialize)]
pub(super) struct Listed {
    pub commands: Vec<ListedCommand>,
    pub entries: Vec<ListedEntry>,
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
pub(super) struct ListedKey {
    pub chord: String,
    /// `None` frees the chord.
    pub command: Option<String>,
}

impl Engine {
    /// Starts `ready` in an engine of its own. On an error, nothing of it stays.
    pub fn start(
        id: &str,
        job: &Job,
        ready: Ready,
        kit: &Kit,
        log: &Rc<RefCell<ScriptLog>>,
        tx: &mut Tx,
    ) -> Result<Self, ScriptError> {
        let shared = Rc::new(Shared::new(Rc::clone(&kit.snapshots)));
        let speaks = Rc::new(Cell::new(false));
        let options = ScriptOptions::new()
            .with_ui(false)
            .time_limit(TIME_LIMIT)
            .memory_limit(MEMORY_LIMIT)
            .strict_props(job.from_option)
            .on_log({
                let (log, speaks) = (Rc::clone(log), Rc::clone(&speaks));
                move |level, text| {
                    if let Some(text) = log_line(level, text).filter(|_| speaks.get()) {
                        log.borrow_mut().push(level, &text);
                    }
                }
            })
            .setup({
                let (shared, is_users) = (Rc::clone(&shared), id == USER);
                move |host| api::install(host, &shared, is_users)
            })
            .start(adopt(job, &shared));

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
        Ok(Self {
            script,
            id: id.to_owned(),
            shared,
            calls,
            watchdog: kit.watchdog.clone(),
        })
    }

    pub fn shared(&self) -> &Shared {
        &self.shared
    }

    /// Changes whenever code of the script ran, but not when it drew an entry.
    pub fn version(&self) -> u64 {
        self.script.version()
    }

    #[cfg(test)]
    pub fn calls_made(&self) -> u64 {
        self.script.metrics().vm_calls
    }

    pub fn listed(&self) -> Result<Listed, Limit> {
        let listed = self.eval(&self.calls.listed, &[])?;
        Ok(listed
            .ok()
            .and_then(|data| data.decode().ok())
            .unwrap_or_default())
    }

    /// Runs a command of the script. An error that it throws comes back as a request.
    pub fn run(&self, command: &str, tx: &mut Tx) -> Result<(), Limit> {
        self.spawn(&self.calls.run, command, tx)
    }

    /// Calls the script's listeners for `view`.
    pub fn notify(&self, view: View, tx: &mut Tx) -> Result<(), Limit> {
        self.spawn(&self.calls.notify, view.name(), tx)
    }

    /// Asks an entry what it shows, and notes what it read.
    pub fn show(&self, entry: &str) -> Result<(Result<Data, ScriptError>, Reading), Limit> {
        self.shared.start_reading();
        let shown = self.eval(&self.calls.show, &[Data::from(entry)]);
        let reading = self.shared.end_reading();
        Ok((shown?, reading))
    }

    /// Runs the timers and promises that are due.
    pub fn poll(&self, now: f64, tx: &mut Tx) -> Result<(), Limit> {
        let before = self.script.metrics().vm_time;
        let entered = enter(self.watchdog.as_deref(), &self.id);
        self.script.poll(now, tx);
        drop(entered);
        self.check()?;
        // RUNE-PIN: the engine limits each callback, and not the whole poll.
        if self.script.metrics().vm_time.saturating_sub(before) > TIME_LIMIT {
            return Err(Limit::Time);
        }
        Ok(())
    }

    fn eval(
        &self,
        call: &rune_psychoscript::JsFn,
        args: &[Data],
    ) -> Result<Result<Data, ScriptError>, Limit> {
        let entered = enter(self.watchdog.as_deref(), &self.id);
        let result = self.script.eval_fn(call, args);
        drop(entered);
        self.check()?;
        Ok(result)
    }

    fn spawn(&self, call: &rune_psychoscript::JsFn, arg: &str, tx: &mut Tx) -> Result<(), Limit> {
        let entered = enter(self.watchdog.as_deref(), &self.id);
        let result = self.script.spawn_fn(call, &[Data::from(arg)], Some(tx));
        drop(entered);
        match result.map_err(|error| Limit::of(error.kind)) {
            Err(Some(limit)) => Err(limit),
            _ => self.check(),
        }
    }

    /// Whether a limit ended the engine. Every later call then fails with the reason.
    fn check(&self) -> Result<(), Limit> {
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
    job: &Job,
    shared: &Rc<Shared>,
) -> impl Fn(&mut rune_psychoscript::HostCtx<'_>, Val, u64) -> Result<(), JsError> + 'static {
    let declared = job.manifest.as_ref().map(|manifest| {
        let added = &manifest.contributes;
        serde_json::json!({
            "commands": added.commands.iter().map(|command| &command.id).collect::<Vec<_>>(),
            "status_bar": added.slots.status_bar.iter().map(|entry| &entry.id).collect::<Vec<_>>(),
        })
    });
    let (entry, shared) = (job.code.entry.clone(), Rc::clone(shared));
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
