//! From the files of a script to a version that can start.

use std::rc::Rc;

use rune::{Provided, Tx};
use rune_psychoscript::{LogLevel, ScriptError};
use tracing::{info, warn};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::{PluginFiles, USER, USER_NAME};

use super::engine::{Built, Cause, Compiler, Engine, Job, Kit, Outcome, Running};
use super::faults::{Limit, describe, notice};
use super::fetch::Fetches;
use super::snapshots::View;
use super::version::Accepted;
use super::watchdog::Watchdog;
use super::{AfterStop, HostedScript, PluginHost, ScriptState, Stop};
use crate::state::AppState;
use crate::theme::UsineTheme;

/// How long a script that a limit stopped stays stopped.
const PAUSE_SECS: f64 = 2.0;
/// A second stop within this time is final.
const STOPS_WITHIN_SECS: f64 = 300.0;

impl AppState {
    pub(crate) fn remove_script(&mut self, id: &str) {
        info!(plugin = %id, "Script removed");
        self.desktop_plugins
            .scripts
            .retain(|script| script.id() != id);
        self.register_scripts();
    }

    /// Applies what the runtime read about the scripts.
    pub(crate) fn take_plugin_files(&mut self, files: PluginFiles) {
        let host = &mut self.desktop_plugins;
        host.blocked = files.blocked.or(host.blocked.take());
        if let Some(disabled) = files.disabled {
            host.disabled = disabled;
        }
        // A file that changes after the launch is one that the user saved.
        let cause = if files.restart || !files.complete {
            Cause::Saved
        } else {
            Cause::Needed
        };
        if files.complete {
            let found = |id: &str| files.scripts.iter().any(|script| script.id() == id);
            host.scripts.retain(|script| found(script.id()));
            host.loaded = true;
        }
        let mut changed = Vec::new();
        for script in files.scripts {
            let id = script.id().to_owned();
            match host.get_mut(&id) {
                Some(known) if !files.restart && known.is_same_in(&script) => {
                    info!(plugin = %id, "Script not restarted: no file that it uses changed");
                    continue;
                }
                Some(known) => known.set_files(script),
                None => host.scripts.push(HostedScript::new(script)),
            }
            changed.push((id, cause));
        }
        host.scripts
            .sort_by(|a, b| (a.is_users(), a.id()).cmp(&(b.is_users(), b.id())));
        let switched = host.scripts.iter().filter(|script| {
            script.is_on() == host.disabled.contains(script.id())
                && !changed.iter().any(|(id, _)| id == script.id())
        });
        let switched: Vec<_> = switched
            .map(|s| (s.id().to_owned(), Cause::Needed))
            .collect();
        for (id, cause) in changed.into_iter().chain(switched) {
            self.load_script(&id, cause);
        }
        self.name_blocked_script();
        self.register_scripts();
    }

    fn name_blocked_script(&mut self) {
        let host = &mut self.desktop_plugins;
        if !host.loaded {
            return;
        }
        let Some(id) = host.blocked.take() else {
            return;
        };
        // With `--no-plugins`, the host has no scripts.
        let name = match host.get(&id) {
            Some(script) => script.name(),
            None if id == USER => USER_NAME,
            None => &id,
        };
        let words = format!("{name} is off because usine stopped responding while it ran");
        self.push_toast(notice(&words), true);
    }

    /// Turns a script off or on at once, and saves it.
    pub(crate) fn toggle_script(&mut self, id: &str) -> bool {
        let Some(script) = self.desktop_plugins.get(id) else {
            return false;
        };
        let enabled = !script.is_on();
        if enabled {
            self.desktop_plugins.disabled.remove(id);
        } else {
            self.desktop_plugins.disabled.insert(id.to_owned());
        }
        info!(plugin = %id, enabled, "Script switched");
        self.load_script(id, Cause::Needed);
        self.register_scripts();
        self.send(AppCommand::SetPluginEnabled {
            id: id.to_owned(),
            enabled,
        });
        true
    }

    /// Turns on a plugin that the app created. `config.json` can have its ID from an earlier plugin
    /// that was off when its folder was removed.
    pub(crate) fn turn_on_new_script(&mut self, id: &str) {
        if !self.desktop_plugins.disabled.contains(id) || self.toggle_script(id) {
            return;
        }
        info!(plugin = %id, "New plugin turned on");
        self.desktop_plugins.disabled.remove(id);
        self.send(AppCommand::SetPluginEnabled {
            id: id.to_owned(),
            enabled: true,
        });
    }

    /// Prepares the version of `id` on disk to run, unless the script is off. When the app can't
    /// run it, the version that ran goes on.
    fn load_script(&mut self, id: &str, cause: Cause) {
        let compiler = self.compiler();
        let host = &mut self.desktop_plugins;
        let off = host.disabled.contains(id);
        let Some(script) = host.get_mut(id) else {
            return;
        };
        if off {
            script.next = None;
            script.last = None;
            script.not_reloaded = None;
            script.stops.clear();
            script.wanted.clear();
            script.values.clear();
            script.state = ScriptState::Off;
            return;
        }
        for note in script.files.notes() {
            script.log.borrow_mut().push(LogLevel::Warn, note);
        }
        let refusal = match &script.on_disk {
            Ok(version) => {
                let version = Rc::clone(version);
                script.not_reloaded = None;
                // A plugin starts when it is needed.
                let idle = match &script.state {
                    ScriptState::Off | ScriptState::Refused(_) | ScriptState::Waiting(..) => true,
                    ScriptState::Stopped(stop) => stop.then == AfterStop::WaitsForNeed,
                    ScriptState::Starting | ScriptState::Running(_) => false,
                };
                if idle && !script.is_users() {
                    script.next = None;
                    script.state = ScriptState::Waiting(Rc::clone(&version), cause);
                    if cause == Cause::Saved {
                        host.begin(id, version, Cause::Checked, &compiler);
                    }
                } else {
                    host.begin(id, version, cause, &compiler);
                }
                return;
            }
            Err(refusal) => refusal.clone(),
        };
        // The version that goes on can have another name.
        let name = script.files.name().to_owned();
        let problem = refusal.words(&name);
        warn!(plugin = %id, %problem, "Script refused");
        script.note(LogLevel::Error, &problem);
        // What still compiles is a version that these files replaced.
        script.next = None;
        if !host.keep_last(id, &problem, &compiler)
            && let Some(script) = host.get_mut(id)
        {
            script.state = ScriptState::Refused(refusal);
        }
        if cause == Cause::Saved {
            self.push_toast(notice(&format!("Couldn't reload {name}: {problem}")), true);
        }
    }

    /// Starts every script again that ran, because what they read is gone. Their engines end now,
    /// so that nothing which an instance showed reaches a script that the next one has data for.
    pub(crate) fn restart_scripts(&mut self) {
        let compiler = self.compiler();
        let host = &mut self.desktop_plugins;
        host.stale = true;
        let mut ended = Vec::new();
        for script in &mut host.scripts {
            script.wanted.clear();
            script.values.clear();
            let ScriptState::Running(running) = &script.state else {
                continue;
            };
            let version = Rc::clone(&running.version);
            script.state = ScriptState::Starting;
            // A version that is about to start takes its place, and falls back to this one.
            if script.next.is_none() {
                ended.push((script.id().to_owned(), version));
            }
        }
        for (id, version) in ended {
            host.begin(&id, version, Cause::Again, &compiler);
        }
        self.register_scripts();
    }

    /// Where the scripts of this window get compiled.
    pub(super) fn compiler(&self) -> Compiler {
        match &self.desktop_plugins.compiler {
            Compiler::Beside { .. } if self.is_scene_fixture => Compiler::InFrame,
            compiler => compiler.clone(),
        }
    }

    /// Starts the version of `id` that is ready. Until then, the one before it goes on.
    pub(super) fn start_script(&mut self, id: &str, tx: &mut Tx) {
        let host = &mut self.desktop_plugins;
        let kit = host.kit(self.theme.clone());
        let Some(script) = host.get_mut(id) else {
            return;
        };
        let Some(mut job) = script.next.take() else {
            return;
        };
        let Some(ready) = job.ready.take() else {
            script.next = Some(job);
            return;
        };
        let held = script.values.held();
        let (log, values) = (&script.log, &script.values);
        let (engine, listed) = match Engine::start(&job.version, ready, &kit, log, values, tx) {
            Ok(started) => started,
            Err(error) => {
                // The version that goes on has the values as they were.
                values.restore(held);
                return self.script_not_started(id, &job, &error, tx);
            }
        };
        if job.cause != Cause::Again {
            // The stops were those of the version that this one replaces.
            script.stops.clear();
        }
        let reloaded = script.running().is_some();
        info!(plugin = %id, reloaded, cause = ?job.cause, "Script started");
        script.last = Some(Rc::clone(&job.version));
        script.state = ScriptState::Running(Box::new(Running {
            version: job.version,
            engine: Rc::new(engine),
            listed,
            unbound: Vec::new(),
            unlisted: None,
            status: Vec::new(),
            sections: Vec::new(),
            fetches: Fetches::default(),
            told: View::ALL.map(|view| kit.snapshots.revision(view)),
        }));
        let wanted = std::mem::take(&mut script.wanted);
        self.register_scripts();
        self.serve_script(id, tx);
        // Their errors show after the toasts of all of them.
        self.desktop_plugins.depth += 1;
        for command in wanted {
            self.run_wanted(id, command, tx);
        }
        self.desktop_plugins.depth -= 1;
        self.show_failed_commands(tx);
    }

    /// Says why a version of `id` didn't start. The one that ran before goes on.
    pub(super) fn script_not_started(
        &mut self,
        id: &str,
        job: &Job,
        error: &ScriptError,
        tx: &mut Tx,
    ) {
        let compiler = self.compiler();
        let host = &mut self.desktop_plugins;
        let Some(script) = host.get_mut(id) else {
            return;
        };
        let problem = describe(error, job.version.code());
        warn!(plugin = %id, %problem, cause = ?job.cause, "Script not started");
        let mut wanted = Vec::new();
        let was_last = script.last.as_ref();
        if was_last.is_some_and(|last| Rc::ptr_eq(last, &job.version)) {
            script.last = None;
        }
        if !host.keep_last(id, &problem, &compiler) {
            if let Some(limit) = Limit::of(error.kind) {
                return self.stop_version(id, &job.version, limit, tx);
            }
            if let Some(script) = host.get_mut(id) {
                wanted = std::mem::take(&mut script.wanted);
                script.state = ScriptState::Stopped(Stop {
                    version: Rc::clone(&job.version),
                    error: problem.clone(),
                    then: match job.cause {
                        Cause::Checked => AfterStop::WaitsForNeed,
                        Cause::Needed | Cause::Saved | Cause::Again => AfterStop::Stays,
                    },
                });
            }
            self.register_scripts();
        }
        if matches!(job.cause, Cause::Saved | Cause::Checked) {
            let words = format!("Couldn't reload {}: {problem}", job.version.name());
            self.push_toast_tx(notice(&words), true, tx);
        } else if let Some(command) = wanted.first() {
            let words = format!("{} failed: {problem}", command.title);
            self.push_toast_tx(notice(&words), true, tx);
        }
    }

    /// Ends a script that went over a limit while it ran.
    pub(super) fn stop_script(&mut self, id: &str, limit: Limit, tx: &mut Tx) {
        let running = self.desktop_plugins.get(id).and_then(HostedScript::running);
        if let Some(version) = running.map(|running| Rc::clone(&running.version)) {
            self.stop_version(id, &version, limit, tx);
        }
    }

    /// Ends `version` of a script, which went over a limit. It starts again by itself, unless this
    /// happens again and again.
    fn stop_version(&mut self, id: &str, version: &Rc<Accepted>, limit: Limit, tx: &mut Tx) {
        let now = tx.clock();
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        script.stops.retain(|at| now - at < STOPS_WITHIN_SECS);
        script.stops.push(now);
        let then = if script.stops.len() < 2 {
            AfterStop::StartsAt(now + PAUSE_SECS)
        } else {
            script.last = None;
            AfterStop::Stays
        };
        let reason = limit.words();
        warn!(plugin = %id, reason, ?then, "Script stopped");
        script.wanted.clear();
        script.state = ScriptState::Stopped(Stop {
            version: Rc::clone(version),
            error: format!("Stopped: {reason}"),
            then,
        });
        let words = format!("{} stopped: {reason}", version.name());
        self.push_toast_tx(notice(&words), true, tx);
        self.register_scripts();
        tx.wake_after(std::time::Duration::ZERO);
    }
}

impl PluginHost {
    /// What the next start of a script needs.
    pub(super) fn kit(&mut self, theme: Provided<UsineTheme>) -> Kit {
        self.runs += 1;
        let watchdog = &mut self.watchdog;
        if watchdog.is_none() {
            *watchdog = self.blocked_file.clone().map(Watchdog::new).map(Rc::new);
        }
        Kit {
            snapshots: Rc::clone(&self.snapshots),
            clocks: Rc::clone(&self.clocks),
            run: self.runs,
            waker: self.waker.clone(),
            watchdog: watchdog.clone(),
            theme,
        }
    }

    /// Compiles `version`, which starts once it is ready, unless it is only checked.
    pub(super) fn begin(
        &mut self,
        id: &str,
        version: Rc<Accepted>,
        cause: Cause,
        compiler: &Compiler,
    ) {
        self.last_job += 1;
        let job = Job {
            id: self.last_job,
            version,
            cause,
            ready: None,
        };
        job.compile(compiler, &self.built.0, self.waker.as_ref());
        let Some(script) = self.get_mut(id) else {
            return;
        };
        script.next = Some(job);
        // In a pause, the version that ran keeps its time to start again, should this one fail.
        if cause != Cause::Checked && !script.goes_on() {
            script.state = ScriptState::Starting;
        }
    }

    /// Has the version of `id` that ran go on after a newer one failed with `problem`. Returns
    /// `false` when there is none.
    fn keep_last(&mut self, id: &str, problem: &str, compiler: &Compiler) -> bool {
        let Some(script) = self.get_mut(id) else {
            return false;
        };
        if !script.goes_on() {
            // Its engine ended with the connection, or with the start of the newer version.
            let Some(last) = script.last.clone() else {
                return false;
            };
            self.begin(id, last, Cause::Again, compiler);
        }
        if let Some(script) = self.get_mut(id) {
            script.not_reloaded = Some(problem.to_owned());
        }
        true
    }

    /// Takes what the compiler finished. Returns the jobs that failed.
    pub(super) fn take_built(&mut self) -> Vec<(String, Job, ScriptError)> {
        let mut failed = Vec::new();
        while let Ok(Built { job, outcome }) = self.built.1.try_recv() {
            let mut scripts = self.scripts.iter_mut();
            // A newer version of the files can have replaced the job.
            let script = scripts.find(|s| s.next.as_ref().is_some_and(|next| next.id == job));
            let Some(script) = script else {
                continue;
            };
            let compiled = match outcome {
                Outcome::Untried(error) => Err(error),
                Outcome::Tried { reach, compiled } => {
                    if let Some(next) = &script.next {
                        next.version.set_reach(reach);
                    }
                    compiled
                }
            };
            match (compiled, &mut script.next) {
                (Ok(_), next) if next.as_ref().is_some_and(|n| n.cause == Cause::Checked) => {
                    info!(plugin = %script.files.id(), "Script checked: it starts when it is needed");
                    *next = None;
                }
                (Ok(ready), Some(next)) => next.ready = Some(ready),
                (Err(error), next) => {
                    script
                        .log
                        .borrow_mut()
                        .push(LogLevel::Error, &error.message);
                    failed.extend(next.take().map(|job| (script.id().to_owned(), job, error)));
                }
                (Ok(_), None) => {}
            }
        }
        failed
    }
}
