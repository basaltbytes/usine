//! From the files of a script to a version that can start.

use std::rc::Rc;

use rune::{Chord, Tx};
use rune_psychoscript::{LogLevel, ScriptError};
use tracing::{info, warn};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::plugins::{PluginFiles, ScriptCode, ScriptFiles, contract};

use super::engine::{Built, Engine, Job, Kit, Listed, Running};
use super::faults::{Limit, describe};
use super::snapshots::View;
use super::watchdog::Watchdog;
use super::{HostedScript, PluginHost, Refusal, ScriptState, Stop};
use crate::state::AppState;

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
        let awaited = files.restart || !files.complete;
        if files.complete {
            let found = |id: &str| files.scripts.iter().any(|script| script.id == id);
            host.scripts.retain(|script| found(script.id()));
            host.loaded = true;
        }
        let mut changed = Vec::new();
        for script in files.scripts {
            let id = script.id.clone();
            match host.get_mut(&id) {
                Some(known) if known.files == script && !files.restart => continue,
                Some(known) => known.files = script,
                None => host.scripts.push(HostedScript::new(script)),
            }
            changed.push((id, awaited));
        }
        host.scripts
            .sort_by(|a, b| (a.is_users(), a.id()).cmp(&(b.is_users(), b.id())));
        let switched = host.scripts.iter().filter(|script| {
            script.is_on() == host.disabled.contains(script.id())
                && !changed.iter().any(|(id, _)| id == script.id())
        });
        let switched: Vec<_> = switched.map(|s| (s.id().to_owned(), false)).collect();
        for (id, awaited) in changed.into_iter().chain(switched) {
            self.load_script(&id, awaited);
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
        let name = host.get(&id).map_or(id.as_str(), HostedScript::name);
        let notice = format!("{name} is off because usine stopped responding while it ran");
        self.push_toast(notice, true);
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
        self.load_script(id, false);
        self.register_scripts();
        self.send(AppCommand::SetPluginEnabled {
            id: id.to_owned(),
            enabled,
        });
        true
    }

    /// Prepares the files of `id` to run, unless it is off. When the files can't run, a version
    /// that runs goes on. `awaited` has a toast say why.
    fn load_script(&mut self, id: &str, awaited: bool) {
        let inline = self.is_scene_fixture;
        let host = &mut self.desktop_plugins;
        let off = host.disabled.contains(id);
        let Some(script) = host.get_mut(id) else {
            return;
        };
        script.next = None;
        script.not_reloaded = None;
        script.stops.clear();
        if off {
            script.wanted.clear();
            script.state = ScriptState::Off;
            return;
        }
        for note in &script.files.notes {
            script.log.borrow_mut().push(LogLevel::Warn, note);
        }
        let code = match usable(&script.files) {
            Ok(code) => code,
            Err(refusal) => {
                let problem = refusal.words(script.name());
                warn!(plugin = %id, %problem, "Script refused");
                script.log.borrow_mut().push(LogLevel::Error, &problem);
                let name = script.name().to_owned();
                if script.running().is_some() {
                    script.not_reloaded = Some(problem.clone());
                } else {
                    script.state = ScriptState::Refused(refusal);
                }
                if awaited {
                    self.push_toast(format!("Couldn't reload {name}: {problem}"), true);
                }
                return;
            }
        };
        // A plugin starts when it is needed.
        let idle = matches!(
            script.state,
            ScriptState::Off | ScriptState::Refused(_) | ScriptState::Waiting
        );
        if idle && !script.is_users() {
            script.state = ScriptState::Waiting;
        } else {
            host.begin(id, code, awaited, inline);
        }
    }

    /// Starts every script again that runs, because what they read is gone.
    pub(crate) fn restart_scripts(&mut self) {
        let inline = self.is_scene_fixture;
        let host = &mut self.desktop_plugins;
        host.stale = true;
        let running = host.scripts.iter().filter_map(|script| {
            let running = script.running()?;
            // A version that is about to start reads the new data anyway.
            let code = script.next.is_none().then(|| running.code.clone())?;
            Some((script.id().to_owned(), code))
        });
        for (id, code) in running.collect::<Vec<_>>() {
            host.begin(&id, code, false, inline);
        }
    }

    /// Starts the version of `id` that is ready. Until then, the one before it goes on.
    pub(super) fn start_script(&mut self, id: &str, tx: &mut Tx) {
        let host = &mut self.desktop_plugins;
        let kit = host.kit();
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
        let engine = match Engine::start(id, &job, ready, &kit, &script.log, tx) {
            Ok(engine) => engine,
            Err(error) => return self.script_not_started(id, &job, &error, tx),
        };
        let reloaded = script.running().is_some();
        info!(plugin = %id, reloaded, "Script started");
        script.not_reloaded = None;
        script.state = ScriptState::Running(Box::new(Running {
            manifest: job.manifest,
            code: job.code,
            from_option: job.from_option,
            engine: Rc::new(engine),
            listed: Listed::default(),
            drawn: Vec::new(),
            told: View::ALL.map(|view| kit.snapshots.revision(view)),
        }));
        let wanted = std::mem::take(&mut script.wanted);
        self.register_scripts();
        self.serve_script(id, tx);
        for command in wanted {
            self.run_script_command(id, &command, tx);
        }
    }

    /// Says why a version of `id` didn't start.
    pub(super) fn script_not_started(
        &mut self,
        id: &str,
        job: &Job,
        error: &ScriptError,
        tx: &mut Tx,
    ) {
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        let problem = describe(error, &job.code);
        warn!(plugin = %id, %problem, "Script not started");
        let name = script.name().to_owned();
        let wanted = std::mem::take(&mut script.wanted);
        if script.running().is_some() {
            script.not_reloaded = Some(problem.clone());
        } else if let Some(limit) = Limit::of(error.kind) {
            return self.stop_script(id, limit, tx);
        } else {
            script.state = ScriptState::Stopped(Stop {
                error: problem.clone(),
                again_at: None,
            });
            self.register_scripts();
        }
        if job.awaited {
            self.push_toast_tx(format!("Couldn't reload {name}: {problem}"), true, tx);
        } else if let Some(command) = wanted.first() {
            let title = self.desktop_plugins.command_title(id, command);
            self.push_toast_tx(format!("{title} failed: {problem}"), true, tx);
        }
    }

    /// Ends a script that went over a limit. It starts again by itself, unless this happens again
    /// and again.
    pub(super) fn stop_script(&mut self, id: &str, limit: Limit, tx: &mut Tx) {
        let now = tx.clock();
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        script.stops.retain(|at| now - at < STOPS_WITHIN_SECS);
        script.stops.push(now);
        let again_at = (script.stops.len() < 2).then_some(now + PAUSE_SECS);
        let reason = limit.words();
        warn!(plugin = %id, reason, starts_again = again_at.is_some(), "Script stopped");
        script.wanted.clear();
        script.state = ScriptState::Stopped(Stop {
            error: format!("Stopped: {reason}"),
            again_at,
        });
        let notice = format!("{} stopped: {reason}", script.name());
        self.push_toast_tx(notice, true, tx);
        self.register_scripts();
        tx.wake_after(std::time::Duration::ZERO);
    }
}

impl PluginHost {
    pub(super) fn kit(&mut self) -> Kit {
        let watchdog = &mut self.watchdog;
        if watchdog.is_none() {
            *watchdog = self.blocked_file.clone().map(Watchdog::new).map(Rc::new);
        }
        Kit {
            snapshots: Rc::clone(&self.snapshots),
            waker: self.waker.clone(),
            watchdog: watchdog.clone(),
        }
    }

    /// Compiles `code`, which starts once it is ready.
    pub(super) fn begin(&mut self, id: &str, code: ScriptCode, awaited: bool, inline: bool) {
        self.last_job += 1;
        let (job, results) = (self.last_job, self.built.0.clone());
        let waker = self.waker.clone();
        let Some(script) = self.get_mut(id) else {
            return;
        };
        let job = Job::new(job, &script.files, code, awaited);
        job.compile(results, waker, inline);
        script.next = Some(job);
        if script.running().is_none() {
            script.state = ScriptState::Starting;
        }
    }

    /// Takes what the compiler finished. Returns the jobs that failed.
    pub(super) fn take_built(&mut self) -> Vec<(String, Job, ScriptError)> {
        let mut failed = Vec::new();
        while let Ok(Built { job, result }) = self.built.1.try_recv() {
            let mut scripts = self.scripts.iter_mut();
            // A newer version of the files can have replaced the job.
            let script = scripts.find(|s| s.next.as_ref().is_some_and(|next| next.id == job));
            let Some(script) = script else {
                continue;
            };
            match (result, &mut script.next) {
                (Ok(ready), Some(next)) => next.ready = Some(ready),
                (Err(error), next) => {
                    script
                        .log
                        .borrow_mut()
                        .push(LogLevel::Error, &error.message);
                    failed.extend(next.take().map(|job| (script.files.id.clone(), job, error)));
                }
                (Ok(_), None) => {}
            }
        }
        failed
    }
}

impl Refusal {
    pub(super) fn words(&self, name: &str) -> String {
        match self {
            Self::Files(problem) => problem.clone(),
            Self::Contract(theirs) => format!(
                "{name} requires contract {theirs}. This version of usine has {}.",
                contract::VERSION
            ),
        }
    }
}

/// Returns the code of a script that this version of the app can run.
fn usable(files: &ScriptFiles) -> Result<ScriptCode, Refusal> {
    if let Some(manifest) = &files.manifest {
        if manifest.contract != contract::VERSION {
            return Err(Refusal::Contract(manifest.contract.clone()));
        }
        for (index, command) in manifest.contributes.commands.iter().enumerate() {
            let key = command.key.as_deref();
            if key.is_some_and(|key| key.parse::<Chord>().is_err()) {
                let problem = format!("contributes.commands[{index}].key isn't a key chord");
                return Err(Refusal::Files(problem));
            }
        }
    }
    files.code.clone().map_err(Refusal::Files)
}
