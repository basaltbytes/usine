//! What a script asks of the app, once it has returned.

use rune::Tx;
use rune_psychoscript::{Data, LogLevel};
use tracing::warn;
use usine_rune_core::plugins::USER;

use super::api::Request;
use super::faults::{describe, log_line};
use super::{HostedScript, ScriptState};
use crate::commands::CommandCall;
use crate::state::AppState;

/// How many commands of scripts can run inside one another.
const MAX_DEPTH: usize = 8;
const MAX_TOASTS: usize = 3;
const TOASTS_WITHIN_SECS: f64 = 10.0;

impl AppState {
    /// Runs a command of a script, and starts the script first when it doesn't run yet.
    pub(super) fn run_script_command(&mut self, id: &str, command: &str, tx: &mut Tx) -> bool {
        self.update_snapshots();
        let inline = self.is_scene_fixture;
        let host = &mut self.desktop_plugins;
        let nested = host.depth;
        let Some(script) = host.get_mut(id) else {
            return false;
        };
        let engine = match &script.state {
            ScriptState::Running(running) => running.engine.clone(),
            ScriptState::Waiting | ScriptState::Starting => {
                script.wanted.push(command.to_owned());
                if matches!(script.state, ScriptState::Waiting)
                    && let Ok(code) = script.files.code.clone()
                {
                    host.begin(id, code, false, inline);
                }
                tx.wake_after(std::time::Duration::ZERO);
                return true;
            }
            ScriptState::Off | ScriptState::Refused(_) | ScriptState::Stopped(_) => return false,
        };
        if nested == MAX_DEPTH {
            script.note(LogLevel::Error, "Too many commands run inside one another");
            return false;
        }
        host.depth += 1;
        match engine.run(command, tx) {
            Ok(()) => self.serve_script(id, tx),
            Err(limit) => self.stop_script(id, limit, tx),
        }
        self.desktop_plugins.depth -= 1;
        true
    }

    /// Does what the script `id` asked for since the last time.
    pub(super) fn serve_script(&mut self, id: &str, tx: &mut Tx) {
        loop {
            let running = self.desktop_plugins.get(id).and_then(HostedScript::running);
            let Some(engine) = running.map(|running| running.engine.clone()) else {
                return;
            };
            if engine.shared().changed.take() {
                self.register_scripts();
            }
            let requests = engine.shared().requests.take();
            if requests.is_empty() {
                return;
            }
            for request in requests {
                match request {
                    Request::Run { call, done } => {
                        let refusal = self.run_for_script(id, &call, tx).err();
                        done.complete(Data::Map(
                            [
                                ("ran".to_owned(), Data::Bool(refusal.is_none())),
                                ("reason".to_owned(), refusal.map_or(Data::Nil, Data::String)),
                            ]
                            .into(),
                        ));
                    }
                    Request::Toast { text, tone } => self.toast_for_script(id, &text, &tone, tx),
                    Request::Failed {
                        id: command,
                        message,
                    } => {
                        self.script_command_failed(id, &command, message, tx);
                    }
                }
            }
        }
    }

    /// Runs a command that a script asked for. The error says why it didn't run.
    fn run_for_script(&mut self, id: &str, call: &CommandCall, tx: &mut Tx) -> Result<(), String> {
        if let Some(refusal) = self.refuses_script(id, call) {
            if let Some(script) = self.desktop_plugins.get(id) {
                script.note(LogLevel::Warn, &refusal);
            }
            warn!(plugin = %id, command = %call, reason = %refusal, "Command of a script refused");
            return Err(refusal);
        }
        if !self.commands.can_run(call, self) {
            return Err(format!("{call} can't run now"));
        }
        if self.run_command(call.clone(), tx) {
            Ok(())
        } else {
            Err(format!("{call} did nothing"))
        }
    }

    /// Why the script `id` can never run `call`, or `None` when it can. `init.js` runs every
    /// command, and a plugin its own and those that only open or arrange something.
    pub(super) fn refuses_script(&self, id: &str, call: &CommandCall) -> Option<String> {
        match self.commands.is_open_to_plugins(&call.id) {
            None => Some(format!("There is no command {}", call.id)),
            Some(open) if open || id == USER || call.id.area() == id => None,
            Some(_) => Some(format!("A plugin can't run {}", call.id)),
        }
    }

    fn toast_for_script(&mut self, id: &str, text: &str, tone: &str, tx: &mut Tx) {
        let now = tx.clock();
        let Some(script) = self.desktop_plugins.get_mut(id) else {
            return;
        };
        script.toasts.retain(|at| now - at < TOASTS_WITHIN_SECS);
        if script.toasts.len() == MAX_TOASTS {
            script.note(
                LogLevel::Warn,
                "Toast left out: at most three show in ten seconds",
            );
            return;
        }
        script.toasts.push(now);
        let text = format!("{}: {}", script.name(), text.trim());
        self.push_toast_tx(text, tone == "bad", tx);
    }

    fn script_command_failed(&mut self, id: &str, command: &str, message: String, tx: &mut Tx) {
        let host = &self.desktop_plugins;
        let Some(script) = host.get(id) else {
            return;
        };
        if let Some(line) = log_line(LogLevel::Error, &message) {
            script.note(LogLevel::Error, &line);
        }
        let Some(running) = script.running() else {
            return;
        };
        let error =
            rune_psychoscript::ScriptError::new(rune_psychoscript::ErrorKind::Runtime, message);
        let problem = describe(&error, &running.code);
        let title = host.command_title(id, command);
        warn!(plugin = %id, command, %problem, "Command of a script failed");
        self.push_toast_tx(format!("{title} failed: {problem}"), true, tx);
    }
}
