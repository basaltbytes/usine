//! What a script asks of the app, once it has returned.

use std::rc::Rc;

use rune::Tx;
use rune_psychoscript::LogLevel;
use tracing::warn;

use super::api::{Failure, Request, TOO_MANY_REQUESTS, answer, read_call};
use super::draw;
use super::engine::{Cause, Engine};
use super::faults::{describe, notice};
use super::{CommandLimit, HostedScript, ScriptState, Wanted};
use crate::commands::{CommandCall, CommandId, ids};
use crate::state::AppState;

/// How many commands of scripts can run inside one another.
const MAX_DEPTH: usize = 8;
/// How many commands a script can ask for in one frame. The depth alone doesn't limit commands that
/// each run several others.
const MAX_RUNS: usize = 32;
const MAX_TOASTS: usize = 3;
const TOASTS_WITHIN_SECS: f64 = 10.0;

impl AppState {
    /// Runs a command of a script, and starts the script first when it doesn't run yet.
    pub(super) fn run_script_command(&mut self, id: &str, command: &str, tx: &mut Tx) -> bool {
        let host = &self.desktop_plugins;
        let wanted = Wanted {
            command: command.to_owned(),
            title: host.command_title(id, command),
            limit: if host.depth > 0 {
                CommandLimit::InFrame
            } else {
                CommandLimit::Alone
            },
        };
        self.run_wanted(id, wanted, tx)
    }

    pub(super) fn run_wanted(&mut self, id: &str, mut wanted: Wanted, tx: &mut Tx) -> bool {
        self.update_snapshots();
        let compiler = self.compiler();
        let host = &mut self.desktop_plugins;
        let Some(script) = host.get_mut(id) else {
            return false;
        };
        let engine = match &script.state {
            ScriptState::Running(running) => running.engine.clone(),
            ScriptState::Waiting(..) | ScriptState::Starting => {
                if script.wanted.len() >= MAX_RUNS {
                    let reason = format!(
                        "{id}.{} can't run: {MAX_RUNS} commands wait for the script to start",
                        wanted.command
                    );
                    self.note_refusal(id, &reason);
                    return false;
                }
                if matches!(wanted.limit, CommandLimit::Alone) {
                    wanted.limit = CommandLimit::Waited;
                }
                script.wanted.push(wanted);
                if let ScriptState::Waiting(version, _) = &script.state {
                    let version = Rc::clone(version);
                    // If it doesn't start, the error of the command says why.
                    host.begin(id, version, Cause::Needed, &compiler);
                }
                tx.wake_after(std::time::Duration::ZERO);
                return true;
            }
            ScriptState::Off | ScriptState::Refused(_) | ScriptState::Stopped(_) => return false,
        };
        let mut run = |engine: &Engine| engine.run(&wanted.command, &wanted.title, tx);
        let ran = match wanted.limit {
            CommandLimit::Alone => run(&engine),
            CommandLimit::Waited => host.call_counted(id, &engine, |spent| &mut spent.waited, run),
            CommandLimit::InFrame => host.call_in_frame(id, &engine, run),
        };
        match ran {
            Ok(()) => {
                self.serve_script(id, tx);
            }
            Err(limit) => self.stop_script(id, limit, tx),
        }
        true
    }

    /// Runs `press`, which calls the script `id` for a press on a control in one of its cards.
    pub(super) fn press_in_script(
        &mut self,
        id: &str,
        tx: &mut Tx,
        press: &mut dyn FnMut(Option<&mut Tx>),
    ) {
        self.update_snapshots();
        let Some(engine) = self.desktop_plugins.engine(id) else {
            return;
        };
        match engine.press(|| press(Some(tx))) {
            Ok(()) => {
                self.serve_script(id, tx);
            }
            Err(limit) => self.stop_script(id, limit, tx),
        }
        // The view draws the card again in this frame.
        self.update_snapshots();
    }

    /// Does what the script `id` asked for since the last time. Returns whether there was
    /// anything, because the window then can look different.
    pub(super) fn serve_script(&mut self, id: &str, tx: &mut Tx) -> bool {
        if let Some(engine) = self.desktop_plugins.engine(id) {
            // Before the commands, which can have the script ask for more.
            self.take_fetches(id, &engine, tx);
        }
        let served = self.serve_requests(id, tx);
        self.show_failed_commands(tx);
        served
    }

    /// Shows the errors of commands once no command of a script runs. They are then newer than the
    /// toasts of everything else that the scripts asked for, and none of those hides them.
    pub(super) fn show_failed_commands(&mut self, tx: &mut Tx) {
        if self.desktop_plugins.depth > 0 {
            return;
        }
        for words in std::mem::take(&mut self.desktop_plugins.failed) {
            self.push_toast_tx(words, true, tx);
        }
    }

    fn serve_requests(&mut self, id: &str, tx: &mut Tx) -> bool {
        let Some(engine) = self.desktop_plugins.engine(id) else {
            return false;
        };
        let mut served = false;
        loop {
            if engine.shared().changed.take() {
                served = true;
                self.list_script(id, &engine, tx);
            }
            if engine.shared().asked_too_much.take() {
                self.note_refusal(id, TOO_MANY_REQUESTS);
            }
            // Before the requests, because one of those can stop the script.
            for failure in engine.shared().take_failures() {
                served = true;
                self.script_command_failed(id, &engine, failure);
            }
            let requests = engine.shared().take_requests();
            if requests.is_empty() {
                return served;
            }
            served = true;
            for request in requests {
                if !self.desktop_plugins.runs_in(id, &engine) {
                    return true;
                }
                match request {
                    Request::Run { call, done } => {
                        let refusal = self.run_for_script(id, call, tx).err();
                        done.complete(answer(refusal));
                    }
                    Request::Toast { text, tone } => self.toast_for_script(id, &text, &tone, tx),
                }
            }
        }
    }

    /// Registers what `init.js` has added and removed since the last time. When it can't say, what
    /// it had registered before stays.
    fn list_script(&mut self, id: &str, engine: &Engine, tx: &mut Tx) {
        let host = &mut self.desktop_plugins;
        let listed = match host.call_in_frame(id, engine, Engine::listed) {
            Ok(listed) => listed,
            Err(limit) => return self.stop_script(id, limit, tx),
        };
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        let ScriptState::Running(running) = &mut script.state else {
            return;
        };
        match listed {
            Ok(listed) => {
                running.listed = listed;
                running.unlisted = None;
            }
            Err(error) => {
                let problem = describe(&error, running.version.code());
                warn!(plugin = %id, %problem, "What a script registered can't be read");
                running.unlisted = Some(problem);
            }
        }
        self.register_scripts();
    }

    /// Runs a command that a script asked for. The error says why it didn't run.
    fn run_for_script(
        &mut self,
        id: &str,
        call: Result<CommandCall, String>,
        tx: &mut Tx,
    ) -> Result<(), String> {
        if let Some(script) = self.desktop_plugins.get_mut(id) {
            script.spent.runs += 1;
            if script.spent.runs > MAX_RUNS {
                let reason = format!("A script runs at most {MAX_RUNS} commands in one frame");
                // One line says as much as one for each.
                if script.spent.runs == MAX_RUNS + 1 {
                    self.note_refusal(id, &reason);
                }
                return Err(reason);
            }
        }
        let call = &call.inspect_err(|refusal| self.note_refusal(id, refusal))?;
        let host = &self.desktop_plugins;
        let refusal = if let Some(refusal) = self.refuses_script(id, call) {
            Some(refusal)
        } else if !self.commands.can_run(call, self) {
            Some(format!("{call} can't run now"))
        } else if host.depth >= MAX_DEPTH && host.get(call.id.area()).is_some() {
            Some(format!(
                "{call} can't run: too many commands run inside one another"
            ))
        } else {
            self.desktop_plugins.depth += 1;
            let ran = self.run_command(call.clone(), tx);
            self.desktop_plugins.depth -= 1;
            (!ran).then(|| format!("{call} did nothing"))
        };
        match refusal {
            Some(reason) => {
                self.note_refusal(id, &reason);
                Err(reason)
            }
            None => Ok(()),
        }
    }

    /// Writes why the app didn't do what the script `id` asked for to its log, and to the app's.
    pub(crate) fn note_refusal(&self, id: &str, reason: &str) {
        if let Some(script) = self.desktop_plugins.get(id) {
            script.note(LogLevel::Warn, reason);
        }
        warn!(plugin = %id, reason, "Refused what a script asked for");
    }

    /// Why the script `id` can't run `call` whatever the app shows, or `None` when it can.
    /// `init.js` runs every command, and a plugin its own and those that only open or arrange
    /// something. Neither runs one of an experimental feature that is off.
    pub(super) fn refuses_script(&self, id: &str, call: &CommandCall) -> Option<String> {
        let refusal = self.refuses_command(id, &call.id);
        let opens_tab = [ids::TAB_OPEN, ids::TAB_OPEN_BEHIND];
        if refusal.is_some() || !opens_tab.contains(&call.id) {
            return refusal;
        }
        // These run the command in their target, which the script names too.
        let page = match read_call(call.target.as_deref()?, None) {
            Ok(page) => page.id,
            Err(refusal) => return Some(refusal),
        };
        if opens_tab.contains(&page) {
            return Some(format!(
                "{} can't run {page}: name a command that opens a page",
                call.id
            ));
        }
        self.refuses_command(id, &page)
    }

    fn refuses_command(&self, id: &str, command: &CommandId) -> Option<String> {
        if let Some(reason) = self.commands.refusal(command) {
            return Some(reason.to_owned());
        }
        match self.commands.is_open_to_plugins(command) {
            None => Some(format!("There is no command {command}")),
            Some(open) if open || self.is_users(id) || command.area() == id => None,
            Some(_) => Some(format!("A plugin can't run {command}")),
        }
    }

    fn is_users(&self, id: &str) -> bool {
        let script = self.desktop_plugins.get(id);
        script.is_some_and(HostedScript::is_users)
    }

    fn toast_for_script(&mut self, id: &str, text: &str, tone: &str, tx: &mut Tx) {
        let now = tx.clock();
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        script.toasts.retain(|at| now - at < TOASTS_WITHIN_SECS);
        if script.toasts.len() == MAX_TOASTS {
            let reason = "Toast left out: at most three show in ten seconds";
            return self.note_refusal(id, reason);
        }
        script.toasts.push(now);
        let words = format!("{}: {text}", script.name());
        // `host.js` has checked the tone.
        let tone = draw::tone(tone).unwrap_or_default();
        self.push_script_toast_tx(notice(&words), tone, tx);
    }

    fn script_command_failed(&mut self, id: &str, engine: &Engine, failure: Failure) {
        let Failure {
            command,
            title,
            message,
        } = failure;
        if let Some(script) = self.desktop_plugins.get(id) {
            script.note(LogLevel::Error, &message);
        }
        let error =
            rune_psychoscript::ScriptError::new(rune_psychoscript::ErrorKind::Runtime, message);
        let problem = describe(&error, engine.code());
        warn!(plugin = %id, command, %problem, "Command of a script failed");
        let words = notice(&format!("{title} failed: {problem}"));
        self.desktop_plugins.failed.push(words);
    }
}
